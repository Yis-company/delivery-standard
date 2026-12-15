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
  const { standard, project, image } = delivery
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
  if (warehouses.length !== 1) {
    gap(`${kargo}/resources`, `expected one Warehouse watching ${image}, found ${warehouses.length}`)
  } else {
    const subscription = watching(warehouses[0])
    if (subscription.imageSelectionStrategy !== 'SemVer') {
      gap(`${kargo}/resources`, 'Warehouse must pick the newest version: imageSelectionStrategy: SemVer')
    }
    if (JSON.stringify(subscription.allowTagsRegexes) !== JSON.stringify([RELEASE_TAGS])) {
      gap(`${kargo}/resources`, `Warehouse must watch release tags only: allowTagsRegexes: ['${RELEASE_TAGS}']`)
    }
  }

  const stage = ofKind(resources, 'Stage').find((s) => s.metadata?.name === 'production')
  if (!stage) {
    gap(`${kargo}/resources`, 'no Stage named production')
  } else {
    const direct = (stage.spec?.requestedFreight ?? []).some(
      (r) => r.origin?.kind === 'Warehouse' && r.origin.name === warehouses[0]?.metadata?.name && r.sources?.direct === true,
    )
    if (!direct) gap(`${kargo}/resources`, 'Stage production must take releases straight from the Warehouse (sources.direct: true)')

    const tasks = ofKind(resources, 'PromotionTask')
    const steps = (stage.spec?.promotionTemplate?.spec?.steps ?? []).flatMap((step) =>
      step.task ? (tasks.find((t) => t.metadata?.name === step.task.name)?.spec?.steps ?? []) : [step],
    )
    const uses = (...names) => steps.some((step) => names.includes(step.uses))
    if (!JSON.stringify(steps).includes('.Digest')) {
      gap(`${kargo}/resources`, 'promotion must write the image fingerprint, for example imageFrom(vars.image).Digest')
    }
    if (!uses('git-push', 'github-push')) gap(`${kargo}/resources`, 'promotion must push its change to the configs repo')
    if (!uses('argocd-update')) gap(`${kargo}/resources`, 'promotion must tell Argo to sync (argocd-update)')
  }

  const automatic = ofKind(resources, 'ProjectConfig').some((config) =>
    (config.spec?.promotionPolicies ?? []).some((p) => p.stageSelector?.name === 'production' && p.autoPromotionEnabled === true),
  )
  if (!automatic) gap(`${kargo}/resources`, 'ProjectConfig must set autoPromotionEnabled: true for stage production')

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
  const workload = applicationFor(production)
  if (!workload) {
    gap(apps, `no Application for ${production}`)
  } else {
    const allowed = workload.doc.metadata?.annotations?.['kargo.akuity.io/authorized-stage']
    if (allowed !== `${delivers}:production`) {
      gap(workload.file, `annotation kargo.akuity.io/authorized-stage must be ${delivers}:production`)
    }
    if (!workload.doc.spec?.syncPolicy?.automated) gap(workload.file, 'syncPolicy.automated is missing, so Argo will not sync by itself')
  }

  // Manifests: the released image is always pinned by fingerprint, never by tag.
  for (const { file, doc } of documents(root, manifests)) {
    if (doc.kind === 'Kustomization') {
      for (const entry of doc.images ?? []) {
        if (entry.name === image && !entry.digest) gap(file, `images entry for ${image} must set digest, not a tag`)
      }
      continue
    }
    strings(doc, (key, value) => {
      const released = value === image || value.startsWith(`${image}:`) || value.startsWith(`${image}@`)
      if (key === 'image' && released && !FINGERPRINT.test(value)) gap(file, `${value} is not pinned by fingerprint (@sha256:...)`)
    })
  }

  return gaps
}
