import assert from 'node:assert/strict'
import { globSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parse } from 'yaml'
import { check } from '../src/check.js'
import { init } from '../src/init.js'

const values = {
  project: 'my-app',
  image: 'registry.example.com/my-app/web',
  repo: 'https://github.com/example/my-app-configs.git',
}
const kargo = 'configs/my-app/kargo'

// A new configs repo as `init` writes it, plus the one file only a person can add.
function conforming(staged = false) {
  const root = mkdtempSync(join(tmpdir(), 'delivery-standard-'))
  init('configs', root, { ...values, staged, appRepo: 'https://github.com/example/my-app.git' })
  writeFileSync(
    join(root, kargo, 'credentials/my-app-config-git.yaml'),
    'kind: SealedSecret\nspec:\n  template:\n    metadata:\n      labels:\n        kargo.akuity.io/cred-type: git\n',
  )
  return root
}

function edit(root, file, from, to) {
  const text = readFileSync(join(root, file), 'utf8')
  assert.ok(text.includes(from), `${file} should contain ${from}`)
  writeFileSync(join(root, file), text.replace(from, to))
}

test('a project written by init conforms once its Git credential is sealed', () => {
  const root = mkdtempSync(join(tmpdir(), 'delivery-standard-'))
  init('configs', root, values)
  assert.deepEqual(check(root), [
    `${kargo}/credentials: no sealed Git credential, so Kargo cannot push. See "Credentials" in the README.`,
  ])
  assert.deepEqual(check(conforming()), [])
})

test('a second init writes nothing and keeps edited files', () => {
  const root = conforming()
  edit(root, 'configs/my-app/kustomize/base/web.yaml', 'containerPort: 3000', 'containerPort: 8080')
  const { wrote } = init('configs', root, values)
  assert.deepEqual(wrote, [])
  assert.match(readFileSync(join(root, 'configs/my-app/kustomize/base/web.yaml'), 'utf8'), /containerPort: 8080/)
})

test('init app fills in the image, registry and repository', () => {
  const root = mkdtempSync(join(tmpdir(), 'delivery-standard-'))
  init('app', root, { ...values, repo: 'git@github.com:example/my-app.git' })
  const workflow = readFileSync(join(root, '.github/workflows/release.yaml'), 'utf8')
  assert.match(workflow, /tags: registry\.example\.com\/my-app\/web:\$\{\{ github\.sha \}\}/)
  assert.match(workflow, /registry: registry\.example\.com\n/)
  assert.doesNotMatch(workflow, /__[A-Z]+__/)
  assert.match(readFileSync(join(root, '.changeset/config.json'), 'utf8'), /"repo": "example\/my-app"/)
})

// Each case damages a conforming project in one way; check must name that gap.
const broken = [
  ['Kargo watching commit tags', /watch release tags only/, (root) =>
    edit(root, `${kargo}/resources/warehouse.yaml`, '^v[0-9]+\\.[0-9]+\\.[0-9]+$', '^[0-9a-f]{40}$')],
  ['automatic promotion missing', /autoPromotionEnabled: true/, (root) =>
    edit(root, `${kargo}/resources/project-config.yaml`, 'autoPromotionEnabled: true', 'autoPromotionEnabled: false')],
  ['image pinned by tag', /web:v1\.2\.3 is not pinned by fingerprint/, (root) =>
    edit(root, 'configs/my-app/kustomize/base/web.yaml', `@sha256:${'0'.repeat(64)}`, ':v1.2.3')],
  ['wrong folder name', /configs\/my-app\/kargo\/resources: folder missing/, (root) =>
    renameSync(join(root, 'configs/my-app'), join(root, 'configs/myapp'))],
  ['promotion writes a tag', /must write the image fingerprint/, (root) =>
    edit(root, `${kargo}/resources/promotion-task.yaml`, '"@" + imageFrom(vars.image).Digest', '":" + imageFrom(vars.image).Tag')],
  ['production waits behind another stage', /straight from the Warehouse/, (root) =>
    edit(root, `${kargo}/resources/stage.yaml`, 'direct: true', 'stages: [staging]')],
  ['Kargo not allowed to drive the Argo app', /authorized-stage must be my-app-delivery:production/, (root) =>
    edit(root, 'apps/applications/my-app/web.yaml', 'my-app-delivery:production', 'other:production')],
  ['no delivery.yaml', /delivery\.yaml: missing/, (root) =>
    renameSync(join(root, 'delivery.yaml'), join(root, 'delivery.txt'))],
]

for (const [name, expected, damage] of broken) {
  test(`check reports: ${name}`, () => {
    const root = conforming()
    damage(root)
    const gaps = check(root)
    assert.ok(gaps.some((line) => expected.test(line)), `expected ${expected} in:\n${gaps.join('\n')}`)
  })
}

test('published examples protect deployment expressions from Liquid', () => {
  const root = join(import.meta.dirname, '..')
  const errors = []
  const { exclude } = parse(readFileSync(join(root, '_config.yml'), 'utf8'))
  for (const file of globSync('**/*.md', { cwd: root, exclude })) {
    const markdown = readFileSync(join(root, file), 'utf8')
    let line = 1
    let opened = null
    for (const [token, tag] of markdown.matchAll(/\n|\$\{\{|\{%-?[ \t]*(raw|endraw)[ \t]*-?%\}/g)) {
      if (token === '\n') {
        line++
      } else if (tag === 'raw') {
        if (opened !== null) errors.push(`${file}:${line}: nested raw tag`)
        else opened = line
      } else if (tag === 'endraw') {
        if (opened === null) errors.push(`${file}:${line}: unmatched endraw tag`)
        opened = null
      } else if (opened === null) {
        errors.push(`${file}:${line}: wrap the deployment expression in {% raw %} and {% endraw %}`)
      }
    }
    if (opened !== null) errors.push(`${file}:${opened}: unmatched raw tag`)
  }
  assert.equal(errors.length, 0, errors.join('\n'))
})

test('a staged project conforms and each environment has its own image pin', () => {
  const root = conforming(true)
  assert.deepEqual(check(root), [])
  for (const stage of ['production', 'staging']) {
    const file = `configs/my-app/kustomize/overlays/${stage}/kustomization.yaml`
    edit(root, file, 'digest: sha256:', 'newTag: v')
    assert.ok(check(root).some((line) => line.startsWith(file)))
  }
})

test('staging must be automatic and production must only follow releases', () => {
  const root = conforming(true)
  edit(root, `${kargo}/resources/project-config.yaml`, 'staging\n    autoPromotionEnabled: true', 'staging\n    autoPromotionEnabled: false')
  edit(root, `${kargo}/resources/stage.yaml`, 'my-app-releases', 'my-app-candidates')
  const gaps = check(root).join('\n')
  assert.match(gaps, /staging.*autoPromotionEnabled/)
  assert.match(gaps, /production.*release tags only/)
})

test('a staging task cannot update the production overlay', () => {
  const root = conforming(true)
  edit(root, `${kargo}/resources/staging-task.yaml`, 'overlays/staging', 'overlays/production')
  assert.match(check(root).join('\n'), /staging.*must update .*overlays\/staging/)
})
