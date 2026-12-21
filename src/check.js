import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parse, parseAllDocuments } from 'yaml'

const FINGERPRINT = /@sha256:[a-f0-9]{64}$/
const RELEASE_TAGS = '^v[0-9]+\\.[0-9]+\\.[0-9]+$'
const NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/

// Every YAML document under a folder, as { file, doc }. A missing folder is empty.
function documents(root, folder) {
  const start = join(root, folder)
  if (!existsSync(start) || !statSync(start).isDirectory()) return []
  return readdirSync(start, { recursive: true })
    .filter((name) => /\.ya?ml$/.test(name))
    .sort()
    .flatMap((name) => {
      const file = join(folder, name)
      return parseAllDocuments(readFileSync(join(root, file), 'utf8'))
        .map((document) => ({ file, doc: document.toJS() }))
        .filter(({ doc }) => doc && typeof doc === 'object')
    })
}

// Calls visit(key, value) for every string value in a document.
function strings(value, visit, key) {
  if (typeof value === 'string') visit(key, value)
  else if (Array.isArray(value)) value.forEach((item) => strings(item, visit, key))
  else if (value && typeof value === 'object') {
    for (const [name, item] of Object.entries(value)) strings(item, visit, name)
  }
}

// Returns one line per gap between a configs repo and the standard. Empty means it conforms.
export function check(root) {
  const gaps = []
  const gap = (where, message) => gaps.push(`${where}: ${message}`)

  if (!existsSync(join(root, 'delivery.yaml'))) {
    return ['delivery.yaml: missing. See "Convert an existing project" in the README.']
  }
  const delivery = parse(readFileSync(join(root, 'delivery.yaml'), 'utf8')) ?? {}
  const { standard, project, image, stages = ['production'] } = delivery
  if (!['["production"]', '["staging","production"]'].includes(JSON.stringify(stages))) {
    gap('delivery.yaml', 'stages must be [production] or [staging, production]')
  }
  if (standard !== 1) gap('delivery.yaml', `standard must be 1, found ${JSON.stringify(standard)}`)
  if (typeof project !== 'string' || !NAME.test(project)) {
    gap('delivery.yaml', 'project must be a lowercase name such as my-app')
  }
  if (typeof image !== 'string' || !image.includes('/') || /[:@]/.test(image.split('/').pop())) {
    gap('delivery.yaml', 'image must be the image name without a tag, such as registry.example.com/my-app/web')
  }
  if (gaps.length) return gaps

  const apps = `apps/applications/${project}`
  const kargo = `configs/${project}/kargo`
  const manifests = `configs/${project}/kustomize`
  const production = `${manifests}/overlays/production`
  for (const folder of [apps, `${kargo}/project`, `${kargo}/resources`, `${kargo}/credentials`, production]) {
    if (!existsSync(join(root, folder))) gap(folder, 'folder missing')
  }

  // Kargo
  const ofKind = (list, kind) => list.filter(({ doc }) => doc.kind === kind).map(({ doc }) => doc)
  const resources = documents(root, `${kargo}/resources`)
  const delivers = `${project}-delivery`
  if (!ofKind(documents(root, `${kargo}/project`), 'Project').some((p) => p.metadata?.name === delivers)) {
    gap(`${kargo}/project`, `no Kargo Project named ${delivers}`)
  }

  const watching = (warehouse) =>
    (warehouse.spec?.subscriptions ?? []).map((s) => s.image).find((i) => i?.repoURL === image)
  const warehouses = ofKind(resources, 'Warehouse').filter(watching)
  const tasks = ofKind(resources, 'PromotionTask')
  const policies = ofKind(resources, 'ProjectConfig').flatMap((config) => config.spec?.promotionPolicies ?? [])
  if (warehouses.length !== stages.length) gap(kargo, `expected ${stages.length} Warehouse(s) watching ${image}`)
  for (const name of stages) {
    const where = `${kargo}/resources (${name})`
    if (!policies.some((p) => p.stageSelector?.name === name && p.autoPromotionEnabled === true)) {
      gap(where, 'ProjectConfig must set autoPromotionEnabled: true')
    }
    const stage = ofKind(resources, 'Stage').find((s) => s.metadata?.name === name)
    const requests = stage?.spec?.requestedFreight ?? []
    const [request] = requests
    const warehouse = warehouses.find((w) => w.metadata?.name === request?.origin?.name)
    if (!stage) gap(where, `no Stage named ${name}`)
    if (requests.length !== 1 || request.origin?.kind !== 'Warehouse' || request.sources?.direct !== true || !warehouse) {
      gap(where, 'Stage must take freight straight from the Warehouse (sources.direct: true)')
      continue
    }
    if (warehouse.spec.subscriptions.filter((s) => s.image).length !== 1) {
      gap(where, 'expected a single image subscription')
    }
    const subscription = watching(warehouse)
    const productionStage = name === 'production'
    const strategy = productionStage ? 'SemVer' : 'NewestBuild'
    const tags = productionStage ? RELEASE_TAGS : '^candidate-[a-f0-9]{40}$'
    if (subscription.imageSelectionStrategy !== strategy) gap(where, `expected imageSelectionStrategy: ${strategy}`)
    if (JSON.stringify(subscription.allowTagsRegexes) !== JSON.stringify([tags])) {
      gap(where, `Warehouse must watch ${productionStage ? 'release' : 'candidate'} tags only: ${tags}`)
    }
    if (!productionStage) {
      const git = warehouse.spec.subscriptions.find((s) => s.git)?.git
      const expression = warehouse.spec.freightCreationCriteria?.expression ?? ''
      if (git?.branch !== 'changeset-release/main' || !expression.includes('org.opencontainers.image.revision')) {
        gap(where, 'match the candidate revision to the Version PR branch')
      }
    }
    const steps = (stage.spec?.promotionTemplate?.spec?.steps ?? []).flatMap((step) =>
      step.task ? (tasks.find((t) => t.metadata?.name === step.task.name)?.spec?.steps ?? []) : [step],
    )
    const uses = (...names) => steps.some((step) => names.includes(step.uses))
    if (!JSON.stringify(steps).includes('.Digest')) {
      gap(where, 'promotion must write the image fingerprint, for example imageFrom(vars.image).Digest')
    }
    if (stages.length === 2) {
      const expected = `${manifests}/overlays/${name}`
      const path = steps.find((s) => s.uses === 'kustomize-set-image')?.config?.path
      if (!path?.endsWith('/' + expected)) gap(where, `promotion must update ${expected}`)
      const apps = steps.find((s) => s.uses === 'argocd-update')?.config?.apps ?? []
      if (!apps.some((app) => app.sources?.some((source) => source.desiredRevision?.includes('commit')))) {
        gap(where, 'Argo must sync the pushed commit')
      }
    }
    if (!uses('git-push', 'github-push')) gap(where, 'promotion must push its change to the configs repo')
    if (!uses('argocd-update')) gap(where, 'promotion must tell Argo to sync (argocd-update)')
  }

  const gitCredential = documents(root, `${kargo}/credentials`).some(
    ({ doc }) => doc.kind === 'SealedSecret' && doc.spec?.template?.metadata?.labels?.['kargo.akuity.io/cred-type'] === 'git',
  )
  if (!gitCredential) {
    gap(`${kargo}/credentials`, 'no sealed Git credential, so Kargo cannot push. See "Credentials" in the README.')
  }

  // Argo
  const argo = documents(root, apps)
  for (const { file, doc } of argo) {
    if (!['Application', 'AppProject'].includes(doc.kind)) gap(file, `only Application and AppProject belong here, found ${doc.kind}`)
  }
  const applicationFor = (path) => argo.find(({ doc }) => doc.kind === 'Application' && doc.spec?.source?.path === path)
  for (const part of ['project', 'resources', 'credentials']) {
    if (!applicationFor(`${kargo}/${part}`)) gap(apps, `no Application for ${kargo}/${part}`)
  }
  for (const name of stages) {
    const path = `${manifests}/overlays/${name}`
    const workload = applicationFor(path)
    if (!workload) {
      gap(apps, `no Application for ${path}`)
      continue
    }
    const allowed = workload.doc.metadata?.annotations?.['kargo.akuity.io/authorized-stage']
    if (allowed !== `${delivers}:${name}`) {
      gap(workload.file, `annotation kargo.akuity.io/authorized-stage must be ${delivers}:${name}`)
    }
    if (!workload.doc.spec?.syncPolicy?.automated) gap(workload.file, 'syncPolicy.automated is missing, so Argo will not sync by itself')
  }

  const pins = new Set()
  // Manifests: the released image is always pinned by fingerprint, never by tag.
  for (const { file, doc } of documents(root, manifests)) {
    if (doc.kind === 'Kustomization') {
      for (const entry of doc.images ?? []) {
        if (entry.name !== image) continue
        if (entry.newTag || !FINGERPRINT.test(`@${entry.digest}`)) gap(file, `images entry for ${image} must set digest, not a tag`)
        pins.add(file)
      }
      continue
    }
    strings(doc, (key, value) => {
      const released = value === image || value.startsWith(`${image}:`) || value.startsWith(`${image}@`)
      if (key === 'image' && released && !FINGERPRINT.test(value)) gap(file, `${value} is not pinned by fingerprint (@sha256:...)`)
    })
  }

  if (stages.length === 2) {
    for (const stage of stages) {
      const file = `${manifests}/overlays/${stage}/kustomization.yaml`
      if (!pins.has(file)) gap(file, `missing image digest for ${image}`)
    }
  }
  return gaps
}
