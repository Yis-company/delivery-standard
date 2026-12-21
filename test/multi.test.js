import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parse, stringify } from 'yaml'
import { init } from '../src/init.js'
import { check } from '../src/check.js'
import { manifest, validImages } from '../templates/multi/app/scripts/manifest.mjs'

const example = 'examples/release.yaml'
const spec = manifest(example)
const options = { project: 'demo', staged: true, manifest: spec,
  repo: 'https://github.com/example/demo-configs.git', appRepo: 'https://github.com/example/demo.git' }
const read = file => readFileSync(file, 'utf8')
const temp = () => mkdtempSync(join(tmpdir(), 'multi-'))
const [api, web] = spec.services.map(s => s.image)
const root = 'configs/demo'
const resources = root + '/kargo/resources/'
const overlay = root + '/kustomize/overlays/staging/kustomization.yaml'

function configs() {
  const dir = temp()
  init('configs', dir, options)
  writeFileSync(join(dir, root, 'kargo/credentials/demo-config-git.yaml'),
    'kind: SealedSecret\nspec: {template: {metadata: {labels: {kargo.akuity.io/cred-type: git}}}}')
  return dir
}

test('generated set conforms and init preserves existing files', () => {
  const dir = configs()
  assert.deepEqual(check(dir), [])
  assert.deepEqual(init('configs', dir, options).wrote, [])
  const credentials = read(join(dir, root, 'kargo/credentials/kustomization.yaml'))
  for (const service of spec.services) assert.ok(credentials.includes('registry-' + service.name + '.yaml'))
  assert.ok(validImages([api, web, 'registry.example.com/team/jobs']))
  for (const images of [[api], [api, api], [api, web + ':tag'], [api, 'other/web']]) assert.ok(!validImages(images))
})

for (const [name, file, change, error] of [
  ['mixed schema', 'delivery.yaml', d => d.image = api, /images requires/],
  ['production only', 'delivery.yaml', d => d.stages = ['production'], /images requires/],
  ['missing pin', overlay, d => d.images.pop(), /missing image digest/],
  ['duplicate pin', overlay, d => d.images.push({ ...d.images[0] }), /duplicate/],
  ['unused pin', root + '/kustomize/base/kustomization.yaml', d => d.resources.pop(), /unused image/],
  ['missing revision', resources + 'candidates.yaml', d => d.spec.freightCreationCriteria.expression = 'true', /matching revisions/],
  ['mixed tags', resources + 'warehouse.yaml', d => delete d.spec.freightCreationCriteria, /release tags/],
  ['missing feed', resources + 'warehouse.yaml', d => d.spec.subscriptions.pop(), /missing subscription/],
  ['swapped digest', resources + 'promotion-task.yaml', d => {
    const images = d.spec.steps.find(s => s.uses === 'kustomize-set-image').config.images
    images[1].digest = images[0].digest
  }, /digest mapping/],
]) {
  test('reject ' + name, () => {
    const dir = configs()
    const path = join(dir, file)
    const doc = parse(read(path))
    change(doc)
    writeFileSync(path, stringify(doc))
    assert.match(check(dir).join('\n'), error)
  })
}

function app() {
  const dir = temp()
  init('app', dir, options)
  copyFileSync(example, join(dir, 'release.yaml'))
  symlinkSync(join(import.meta.dirname, '../node_modules'), join(dir, 'node_modules'), 'dir')
  for (const [name, path] of Object.entries(spec.packages)) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), JSON.stringify({ name, version: '1.0.0' }))
  }
  for (const s of spec.services) writeFileSync(join(dir, s.dockerfile), 'FROM scratch')
  return dir
}

test('workspace release without a root version checks every fixed package', () => {
  const cwd = app()
  const run = (...args) => execFileSync('node', ['scripts/release-plan.mjs', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' })
  const { jobs } = parse(read(join(cwd, '.github/workflows/release.yaml')))
  assert.equal(jobs.candidate.strategy['max-parallel'], 4)
  assert.equal(jobs.candidate.strategy['fail-fast'], false)
  assert.deepEqual(JSON.parse(run('matrix').slice(9)).map(s => s.image), [api, web])
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, stdio: 'pipe' })
  git('init', '-b', 'main')
  git('add', 'apps', 'packages')
  git('commit', '-m', 'base')
  git('checkout', '-b', 'version')
  for (const path of Object.values(spec.packages)) {
    const file = join(cwd, path)
    writeFileSync(file, read(file).replace('1.0.0', '1.1.0'))
    if (path === spec.versionSource) assert.throws(() => run('matrix'), /Expected/)
  }
  git('commit', '-am', 'bump')
  git('checkout', 'main')
  git('merge', '--no-ff', 'version', '-m', 'release')
  assert.match(run(), /version=1.1.0/)
})

test('partial publication, staging drift and retry after all tags exist', () => {
  const cwd = app()
  const a = 'sha256:' + 'a'.repeat(64)
  const b = 'sha256:' + 'b'.repeat(64)
  const staging = (first, second) => writeFileSync(join(cwd, 'staging.yaml'),
    stringify({ images: [{ digest: second, name: web }, { name: api, digest: first }] }))
  const fake = (name, body) => writeFileSync(join(cwd, name), '#!/bin/bash\nset -eu\n' + body, { mode: 0o755 })
  fake('git', 'exit 0')
  fake('gh', 'if [[ "$2" == view ]]; then test -f published || { echo "release not found" >&2; exit 1; }; elif [[ -n "$GH_FAIL" ]]; then echo "release unavailable" >&2; exit 1; else echo published >> published; fi')
  fake('docker', `
    if [[ "$3" == create ]]; then
      if [[ "$6" == */web:v* && -n "$FAIL" ]]; then exit 1; fi
      echo "$6" >> writes
      echo "\${7##*@}" > "\${6##*/}"
    elif [[ "$4" == */api:candidate-* ]]; then echo '"${a}"'
    elif [[ "$4" == */web:candidate-* ]]; then echo '"${b}"'
    elif [[ -f "\${4##*/}" ]]; then printf '"%s"' "$(cat "\${4##*/}")"
    elif [[ -n "$DENY" ]]; then echo unauthorized >&2; exit 1
    else echo 'manifest unknown' >&2; exit 1; fi
  `)
  const run = (extra = {}) => execFileSync('node', ['scripts/release-images.mjs'], {
    cwd, stdio: 'pipe', env: { ...process.env, RUNNER_TEMP: cwd, PATH: cwd + ':' + process.env.PATH,
      HEAD_SHA: 'abc', VERSION: '1.1.0', FAIL: '', DENY: '', GH_FAIL: '', ...extra },
  })
  staging(b, a)
  assert.throws(run, /stale staging/)
  staging(a, b)
  assert.throws(() => run({ DENY: '1' }), /unauthorized/)
  assert.throws(() => run({ FAIL: '1' }))
  const writes = () => read(join(cwd, 'writes')).trim().split('\n').filter(line => line.includes(':v'))
  assert.deepEqual(writes(), [api + ':v1.1.0'])
  staging(b, a)
  assert.throws(run, /stale staging/)
  staging(a, b)
  assert.throws(() => run({ GH_FAIL: '1' }), /release unavailable/)
  staging(b, a)
  run()
  run()
  assert.deepEqual(writes(), [api + ':v1.1.0', web + ':v1.1.0'])
  assert.equal(read(join(cwd, 'published')), 'published\n')
  writeFileSync(join(cwd, 'web:v1.1.0'), a)
  assert.throws(run, /Conflicting version/)
})
