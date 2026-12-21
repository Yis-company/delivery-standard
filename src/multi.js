import { parse, parseAllDocuments, stringify } from 'yaml'

export function criteria(images, source) {
  const tag = image => `imageFrom('${image}').Tag`
  return (source ? images : images.slice(1)).map(image => source
    ? `commitFrom('${source}').ID == imageFrom('${image}').Annotations['org.opencontainers.image.revision']`
    : `${tag(images[0])} == ${tag(image)}`).join(' &&\n')
}

export function mapping(image) {
  return { image, digest: "${{ imageFrom('" + image + "').Digest }}" }
}

// Expand the staged templates in memory before applying the normal no-overwrite rule.
export function expand(files, project, { services, packages }) {
  const images = services.map(s => s.image)
  const update = (file, edit) => {
    const doc = parse(files.get(file))
    edit(doc)
    files.set(file, stringify(doc, { lineWidth: 0 }))
  }
  if (files.has('.changeset/config.json')) {
    files.delete('scripts/release-image.sh')
    update('.github/workflows/release.yaml', doc => workflow(doc, project))
    const config = JSON.parse(files.get('.changeset/config.json'))
    config.fixed = [Object.keys(packages)]
    files.set('.changeset/config.json', JSON.stringify(config, null, 2) + '\n')
    return
  }
  const root = `configs/${project}`
  const kargo = root + '/kargo/resources'
  const base = root + '/kustomize/base'
  update('delivery.yaml', doc => {
    delete doc.image
    doc.images = images
  })
  for (const file of ['warehouse', 'candidates']) {
    update(`${kargo}/${file}.yaml`, ({ spec }) => {
      const git = spec.subscriptions.find(s => s.git)
      const template = spec.subscriptions.find(s => s.image).image
      spec.subscriptions = images.map(repoURL => ({ image: { ...template, repoURL } }))
      if (git) spec.subscriptions.unshift(git)
      spec.freightCreationCriteria = { expression: criteria(images, git?.git.repoURL) }
    })
  }
  for (const stage of ['production', 'staging']) {
    const task = stage === 'production' ? 'promotion-task' : 'staging-task'
    update(`${kargo}/${task}.yaml`, ({ spec }) => {
      spec.steps.find(s => s.uses === 'kustomize-set-image').config.images = images.map(mapping)
    })
    update(`${root}/kustomize/overlays/${stage}/kustomization.yaml`, doc => {
      doc.images = images.map(name => ({ name, digest: doc.images[0].digest }))
    })
  }
  update(`${root}/kargo/credentials/kustomization.yaml`, doc => {
    doc.resources = [`${project}-config-git.yaml`, ...services.map(s => `${project}-registry-${s.name}.yaml`)]
  })
  const template = files.get(`${base}/${project}.yaml`)
  files.delete(`${base}/${project}.yaml`)
  update(`${base}/kustomization.yaml`, doc => {
    doc.resources = ['namespace.yaml', ...services.map(s => `service-${s.name}.yaml`)]
  })
  for (const { name, image } of services) {
    const [deployment, service] = parseAllDocuments(template).map(d => d.toJS())
    const id = `${project}-${name}`
    deployment.metadata.name = service.metadata.name = id
    const pod = deployment.spec.template
    const key = 'app.kubernetes.io/name'
    deployment.spec.selector.matchLabels[key] = pod.metadata.labels[key] = service.spec.selector[key] = id
    const container = pod.spec.containers[0]
    container.name = name
    container.image = image + '@sha256:' + '0'.repeat(64)
    files.set(`${base}/service-${name}.yaml`, stringify(deployment) + '---\n' + stringify(service))
  }
}

// Reuse the single-image workflow's permissions, pinned actions and release queue.
function workflow({ jobs }, project) {
  const { verify, candidate, release } = jobs
  verify.outputs = { services: '${{ steps.matrix.outputs.services }}' }
  verify.steps.push({ id: 'matrix', run: 'bun scripts/release-plan.mjs matrix >> "$GITHUB_OUTPUT"' })
  candidate.strategy = {
    'fail-fast': false, 'max-parallel': 4,
    matrix: { include: '${{ fromJSON(needs.verify.outputs.services) }}' },
  }
  const build = candidate.steps.find(step => step.uses.startsWith('docker/build-push-action'))
  build.with.file = '${{ matrix.dockerfile }}'
  build.with.tags = '${{ matrix.image }}:candidate-${{ github.event.pull_request.head.sha }}'
  delete release.env.IMAGE
  const plan = release.steps.find(step => step.id === 'plan')
  plan.run = 'node scripts/release-plan.mjs >> "$GITHUB_OUTPUT"'
  const read = release.steps.find(step => step.env?.CONFIGS)
  const path = `configs/${project}/kustomize/overlays/staging/kustomization.yaml`
  read.run = `gh api -H 'Accept: application/vnd.github.raw' "repos/$GITHUB_REPOSITORY_OWNER/$CONFIGS/contents/${path}?ref=main" > "$RUNNER_TEMP/staging.yaml"`
  release.steps.find(step => step.env?.HEAD_SHA).run = 'node scripts/release-images.mjs'
}
