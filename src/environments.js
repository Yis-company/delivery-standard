import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { parse, parseAllDocuments, stringify } from 'yaml'
import { mapping } from './multi.js'

const template = name => readFileSync(new URL('../templates/' + name, import.meta.url), 'utf8')
const server = 'https://kubernetes.default.svc'
const finalizers = ['resources-finalizer.argocd.argoproj.io']
const syncPolicy = { automated: { prune: true, selfHeal: true }, retry: { limit: 8, backoff: { duration: '5s', factor: 2, maxDuration: '2m' } } }
const gate = '{{ if has (printf "r%s-%s" .number .head_sha) .labels }}[{"ready":"yes"}]{{ else }}[]{{ end }}'

function previewSet(project, repo, appRepo, images) {
  const [, owner, name] = appRepo.match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?$/)
  const namespace = project + '-pr-{{ .number }}'
  return {
    apiVersion: 'argoproj.io/v1alpha1', kind: 'ApplicationSet',
    metadata: { name: project + '-previews', namespace: 'argocd' },
    spec: {
      goTemplate: true, goTemplateOptions: ['missingkey=error'],
      generators: [{ matrix: { generators: [
        { pullRequest: { github: { owner, repo: name, labels: ['preview'],
          tokenRef: { secretName: project + '-preview-reader', key: 'token' } }, requeueAfterSeconds: 60 } },
        { list: { elementsYaml: gate } },
      ] } }],
      template: {
        metadata: { name: namespace, finalizers, annotations: { 'preview.commit': '{{ .head_sha }}' } },
        spec: {
          project: project + '-previews',
          source: { repoURL: repo, targetRevision: 'main', path: `configs/${project}/optional/preview`,
            kustomize: { namespace, images: images.map(i => i + ':pr-{{ .number }}-{{ .head_sha }}') } },
          destination: { server, namespace }, syncPolicy,
        },
      },
    },
  }
}

function validate(options) {
  const { project, dev, previews, appRepo, repo } = options
  if (!dev && !previews) throw new Error('Enable dev or previews')
  const github = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/
  if (!github.test(appRepo) || !github.test(repo)) throw new Error('Use HTTPS GitHub repository URLs')
  const valid = value => typeof value === 'string' && /^[a-z][a-z0-9-]*[a-z0-9]$/.test(value)
  if (!valid(project) || project.length > 38 || ['project', 'namespace', 'kustomization'].includes(project)) throw new Error('Invalid project name')
  if (dev && (!valid(dev.name) || dev.name.length > 20 || /^(staging|production|previews?|delivery|pr-.*)$/.test(dev.name) ||
      !valid(dev.branch) || ['main', 'staging', 'production'].includes(dev.branch))) throw new Error('Invalid dev name or branch')
  if (previews !== undefined && typeof previews !== 'boolean') throw new Error('Invalid previews flag')
}

function devResources({ project, dev, appRepo, repo }, images) {
  const { name, branch } = dev
  const warehouse = project + '-dev-builds'
  const resource = (kind, id, spec) => ({ apiVersion: 'kargo.akuity.io/v1alpha1', kind, metadata: { name: id }, spec })
  const subscriptions = images.map(repoURL => ({ image: {
    repoURL, imageSelectionStrategy: 'Lexical', allowTagsRegexes: ['^dev-[0-9]{16}-[a-f0-9]{40}$'],
  } }))
  subscriptions.unshift({ git: { repoURL: appRepo, branch, commitSelectionStrategy: 'NewestFromBranch' } })
  const expression = images.map(i => `imageFrom('${i}').Tag[21:] == commitFrom('${appRepo}').ID`).join(' &&\n')
  const feed = resource('Warehouse', warehouse, { interval: '5m0s', freightCreationPolicy: 'Automatic',
    subscriptions, freightCreationCriteria: { expression } })
  const task = parse(template('staged/configs/configs/__PROJECT__/kargo/resources/staging-task.yaml')
    .replaceAll('__PROJECT__', project).replaceAll('__REPO__', repo).replaceAll('__IMAGE__', images[0])
    .replaceAll('kustomize/overlays/staging', 'optional/' + name).replaceAll(project + '-staging', project + '-' + name))
  task.metadata.name = name + '-build'
  const steps = task.spec.steps
  steps.find(s => s.uses === 'kustomize-set-image').config.images = images.map(mapping)
  steps.find(s => s.uses === 'git-commit').config.message = `Deploy ${project} ${name} ` + '${{ ctx.targetFreight.name }}'
  // On a clean checkout git-commit returns HEAD without creating a commit.
  steps.splice(steps.findIndex(s => s.uses === 'github-push'), 0,
    { uses: 'git-clone', config: { repoURL: appRepo, checkout: [{ branch, path: './source' }] } },
    { uses: 'git-commit', as: 'tip', config: { path: './source', message: 'Read branch tip' } },
    { uses: 'fail', if: "${{ task.outputs.tip.commit != commitFrom('" + appRepo + "').ID }}", config: { message: 'Branch advanced. Skip stale build.' } })
  const stage = resource('Stage', name, {
    requestedFreight: [{ origin: { kind: 'Warehouse', name: warehouse }, sources: { direct: true } }],
    promotionTemplate: { spec: { steps: [{ task: { name: task.metadata.name } }] } },
  })
  return [feed, task, stage]
}

const yaml = doc => stringify(doc, { lineWidth: 0 })
function optionalFiles(options, services) {
  validate(options)
  const { project, dev, previews, repo, appRepo } = options
  const files = new Map()
  const names = new Set(services.map(s => s.name))
  if (names.size !== services.length || services.some(s => typeof s.name !== 'string' ||
      !/^[a-z]([a-z0-9-]*[a-z0-9])?$/.test(s.name) || s.name.length > 63)) throw new Error('Invalid service names')
  const apps = `apps/applications/${project}`
  for (const env of [dev?.name, previews && 'preview'].filter(Boolean)) {
    const preview = env === 'preview'
    const images = services.map(s => s.image + (preview ? '-preview' : '-dev'))
    const released = new Set(services.map(service => service.image))
    if (images.some(image => released.has(image))) throw new Error('Optional image overlaps a release repository')
    const path = `configs/${project}/optional/${env}`
    const id = project + '-' + env
    const namespace = preview ? project + '-pr-*' : id
    const appProject = parse(template('configs/apps/applications/__PROJECT__/project.yaml').replaceAll('__PROJECT__', project).replaceAll('__REPO__', repo))
    appProject.metadata.name = preview ? project + '-previews' : id
    appProject.spec.destinations[0].namespace = namespace
    appProject.spec.namespaceResourceWhitelist = [
      ...['Service', 'ResourceQuota', 'LimitRange'].map(kind => ({ group: '', kind })),
      { group: 'apps', kind: 'Deployment' }, { group: 'networking.k8s.io', kind: 'NetworkPolicy' },
    ]
    files.set(`${apps}/optional-${env}-project.yaml`, yaml(appProject))
    const app = preview ? previewSet(project, repo, appRepo, images) : {
      apiVersion: 'argoproj.io/v1alpha1', kind: 'Application',
      metadata: { name: id, namespace: 'argocd', finalizers, annotations: { 'kargo.akuity.io/authorized-stage': project + '-delivery:' + env } },
      spec: { project: id, source: { repoURL: repo, targetRevision: 'main', path }, destination: { server, namespace: id }, syncPolicy },
    }
    files.set(`${apps}/optional-${env}.yaml`, yaml(app))
    const resources = ['namespace.yaml', 'limits.yaml']
    files.set(path + '/namespace.yaml', template('configs/configs/__PROJECT__/kustomize/base/namespace.yaml').replaceAll('__PROJECT__', id))
    files.set(path + '/limits.yaml', template('optional/limits.yaml').replaceAll('__COUNT__', String(services.length * 3)))
    for (const [index, service] of services.entries()) {
      const file = 'service-' + service.name + '.yaml'
      resources.push(file)
      const workload = template('configs/configs/__PROJECT__/kustomize/base/__APP__.yaml')
        .replaceAll('namespace: __PROJECT__', 'namespace: ' + id)
        .replaceAll('__PROJECT__', service.name).replaceAll('__APP__', service.name)
        .replaceAll('__IMAGE__', images[index]).replace(/@sha256:0{64}/, ':pending')
        .replace('      containers:', '      automountServiceAccountToken: false\n      containers:')
      files.set(path + '/' + file, workload)
    }
    const overlay = { apiVersion: 'kustomize.config.k8s.io/v1beta1', kind: 'Kustomization', resources }
    if (!preview) {
      overlay.images = images.map(name => ({ name, digest: 'sha256:' + '0'.repeat(64) }))
      files.set(`configs/${project}/kargo/resources/dev.yaml`, devResources(options, images).map(yaml).join('---\n'))
    }
    files.set(path + '/kustomization.yaml', yaml(overlay))
  }
  return files
}

function workflows(mode, services, dev) {
  const preview = mode === 'preview'
  const images = services.map(s => s.name + '=' + s.image + '-' + mode)
  const flow = parse(template('optional/build.yaml').replaceAll('__PATH__', mode)
    .replace('__IMAGES__', images.join(' ')).replace('__REGISTRY__', services[0].image.split('/')[0]))
  const { build, publish } = flow.jobs
  build.strategy.matrix.include = services.map(({ name, dockerfile }) => ({ name, dockerfile }))
  if (!preview) {
    flow.on = { push: { branches: [dev.branch] } }
    flow.concurrency = { group: 'dev-' + dev.branch, 'cancel-in-progress': true }
  } else {
    const { on, jobs } = parse(template('optional/preview.yaml'))
    const types = ['opened', 'reopened', 'synchronize', 'labeled']
    flow.on = { pull_request: { types } }
    delete flow.jobs.publish
    build.if = [
      'github.event.pull_request.head.repo.full_name == github.repository',
      "github.event.pull_request.head.ref != 'changeset-release/main'",
      "(github.event.action != 'labeled' || github.event.label.name == 'preview')",
      "contains(github.event.pull_request.labels.*.name, 'preview')",
    ].join(' && ')
    delete publish.needs
    publish.if = [
      "github.event_name == 'workflow_run'",
      "github.event.workflow_run.event == 'pull_request'",
      "github.event.workflow_run.conclusion == 'success'",
      'github.event.workflow_run.head_repository.full_name == github.repository',
      "github.event.workflow_run.path == '.github/workflows/build-preview.yaml'",
      'github.event.workflow_run.pull_requests[0].number > 0',
    ].join(' && ')
    publish.permissions = { actions: 'read', 'pull-requests': 'read' }
    publish.steps[0].with['run-id'] = '${{ github.event.workflow_run.id }}'
    publish.steps[0].with['github-token'] = '${{ github.token }}'
    const trusted = {
      name: 'Publish preview', on, permissions: {},
      env: { ...flow.env, PR: '${{ github.event.number || github.event.workflow_run.pull_requests[0].number }}',
        REVISION: '${{ github.event.pull_request.head.sha || github.event.workflow_run.head_sha }}' },
      jobs: { cleanup: jobs.cleanup, publish, ready: jobs.ready },
    }
    const guard = {
      name: 'Require the approved PR head and preview request',
      env: { GH_TOKEN: '${{ github.token }}' },
      shell: 'bash',
      run: `set -euo pipefail
gh api "repos/$GITHUB_REPOSITORY/pulls/$PR" | jq -e --arg sha "$REVISION" --arg repo "$GITHUB_REPOSITORY" '
  .state=="open" and .head.repo.full_name==$repo and .head.sha==$sha and
  .head.ref!="changeset-release/main" and any(.labels[]; .name=="preview")'`,
    }
    // Skipped builds also emit successful workflow_run events. Avoid asking
    // for deployment approval unless the run actually produced the full set.
    trusted.jobs.inspect = {
      if: publish.if, 'runs-on': 'ubuntu-latest', permissions: publish.permissions,
      outputs: { complete: '${{ steps.artifacts.outputs.complete }}' },
      steps: [{
        id: 'artifacts', shell: 'bash',
        env: { GH_TOKEN: '${{ github.token }}', RUN: '${{ github.event.workflow_run.id }}' },
        run: `set -euo pipefail
names=$(gh api --paginate "repos/$GITHUB_REPOSITORY/actions/runs/$RUN/artifacts?per_page=100" --jq '.artifacts[] | select(.expired == false) | .name')
for pair in $IMAGES; do
  grep -Fxq "build-\${pair%%=*}" <<< "$names" || exit 0
done
echo "complete=true" >> "$GITHUB_OUTPUT"`,
      }],
    }
    publish.needs = 'inspect'
    publish.if = "needs.inspect.outputs.complete == 'true'"
    publish.steps.unshift(guard)
    publish.steps.splice(-1, 0, guard)
    jobs.ready.steps.unshift(guard)
    return { 'build-preview': flow, 'publish-preview': trusted }
  }
  return { dev: flow }
}

export function addEnvironments(files, kind, options, services) {
  const { project, dev, previews } = options
  if (services.some(s => !/^[a-z0-9.-]+(:[0-9]+)?(\/[a-z0-9][a-z0-9._-]*)+$/.test(s.image))) throw new Error('Expected untagged registry images')
  const generated = optionalFiles(options, services)
  if (kind === 'app') {
    for (const mode of [dev && 'dev', previews && 'preview'].filter(Boolean)) {
      for (const [file, flow] of Object.entries(workflows(mode, services, dev))) {
        files.set(`.github/workflows/${file}.yaml`, stringify(flow, { lineWidth: 0, aliasDuplicateObjects: false }))
      }
    }
    return
  }
  const update = (file, edit) => {
    const doc = parse(files.get(file))
    edit(doc)
    files.set(file, yaml(doc))
  }
  update('delivery.yaml', doc => {
    doc.environments = { ...options, services: services.map(s => s.name) }
  })
  for (const [file, contents] of generated) {
    if (files.has(file)) throw new Error('Optional file collision: ' + file)
    files.set(file, contents)
  }
  if (dev) {
    const base = `configs/${project}/kargo`
    update(base + '/resources/kustomization.yaml', doc => doc.resources.push('dev.yaml'))
    update(base + '/resources/project-config.yaml', doc => doc.spec.promotionPolicies.push({
      stageSelector: { name: dev.name }, autoPromotionEnabled: true,
    }))
    update(base + '/credentials/kustomization.yaml', doc => {
      for (const service of services) doc.resources.push(`${project}-dev-${service.name}.yaml`)
    })
  }
  const ci = '.github/workflows/delivery-check.yaml'
  files.set(ci, files.get(ci).replace('#v1 check', '#main check'))
}

// Compare generated policy, allowing workload tuning and Kargo-owned digest changes.
export function checkEnvironments(root, delivery, images, gap) {
  const options = delivery.environments
  const { project } = delivery
  if (options.project !== project || !Array.isArray(options.services) || options.services.length !== images.length) {
    gap('delivery.yaml', 'environment project and services must match the release')
    return
  }
  const services = images.map((image, i) => ({ image, name: options.services[i] }))
  const docs = text => parseAllDocuments(text).map(d => d.toJS())
  try {
    for (const [file, expected] of optionalFiles(options, services)) {
      if (!existsSync(join(root, file))) {
        gap(file, 'missing optional resource')
        continue
      }
      const actual = docs(readFileSync(join(root, file), 'utf8'))
      const reference = docs(expected)
      if (file.includes('/optional/') && file.includes('/service-')) {
        const containers = actual[0]?.spec?.template?.spec?.containers
        const expectedImage = reference[0].spec.template.spec.containers[0].image
        if (containers?.length !== 1 || containers[0].image !== expectedImage ||
            actual[0].spec.template.spec.automountServiceAccountToken !== false) gap(file, 'unexpected optional workload')
        continue
      }
      if (file.endsWith('/kustomization.yaml') && reference[0].images) {
        for (const entry of actual[0].images ?? []) {
          if (/^sha256:[a-f0-9]{64}$/.test(entry.digest)) entry.digest = reference[0].images[0].digest
        }
      }
      if (!isDeepStrictEqual(actual, reference)) gap(file, 'optional policy differs from generated configuration')
    }
    if (options.dev) {
      const file = `configs/${project}/kargo/resources/kustomization.yaml`
      if (!parse(readFileSync(join(root, file), 'utf8')).resources.includes('dev.yaml')) gap(file, 'dev resources are disabled')
    }
  } catch (error) {
    gap('delivery.yaml', error.message)
  }
}
