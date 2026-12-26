import { execFileSync } from 'node:child_process'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse, parseAllDocuments } from 'yaml'
import { init } from '../src/init.js'
import { check } from '../src/check.js'
import { manifest } from '../templates/multi/app/scripts/manifest.mjs'

const options = { project: 'demo', image: 'registry.example.org/team/web',
  repo: 'https://github.com/example/demo-configs.git', appRepo: 'https://github.com/example/demo.git' }
const dev = { name: 'pre-dev', branch: 'develop' }
const both = { dev, previews: true }
const read = (dir, file) => readFileSync(join(dir, file), 'utf8')
const apps = 'apps/applications/demo/'
const resources = 'configs/demo/kargo/resources/'
const flows = '.github/workflows/'
function generate(kind, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'env-'))
  init(kind, dir, { ...options, ...extra })
  if (kind === 'configs') writeFileSync(join(dir, 'configs/demo/kargo/credentials/demo-config-git.yaml'),
    'kind: SealedSecret\nspec: {template: {metadata: {labels: {kargo.akuity.io/cred-type: git}}}}')
  return dir
}

for (const shape of [{}, { staged: true }, { staged: true, manifest: manifest('examples/release.yaml') }]) {
  const count = shape.manifest?.services.length ?? 1
  test(`independent options preserve release files (staged=${!!shape.staged}, images=${count})`, () => {
    const baseline = generate('app', shape)
    for (const flags of [{}, { dev }, { previews: true }, both]) {
      const app = generate('app', { ...shape, ...flags })
      const configs = generate('configs', { ...shape, ...flags })
      assert.deepEqual(check(configs), [])
      assert.equal(read(app, flows + 'release.yaml'), read(baseline, flows + 'release.yaml'))
      assert.equal(existsSync(join(app, flows + 'dev.yaml')), !!flags.dev)
      assert.equal(existsSync(join(configs, apps + 'optional-preview.yaml')), !!flags.previews)
      if (flags.dev) {
        const flow = parse(read(app, flows + 'dev.yaml'))
        assert.deepEqual(flow.on, { push: { branches: ['develop'] } })
        assert.equal(flow.jobs.build.strategy.matrix.include.length, count)
        const [feed, task] = parseAllDocuments(read(configs, resources + 'dev.yaml')).map(doc => doc.toJS())
        const pattern = new RegExp(feed.spec.subscriptions[1].image.allowTagsRegexes[0])
        const tag = n => 'dev-' + String(n).padStart(16, '0') + '-' + 'a'.repeat(40)
        assert.ok(pattern.test(tag(10)) && tag(10) > tag(9) && !pattern.test('v1.0.0'))
        assert.equal(task.spec.steps.find(s => s.uses === 'kustomize-set-image').config.images.length, count)
      }
    }
  })
}

test('build never publishes and publisher never checks out PR source', () => {
  const dir = generate('app', both)
  const build = parse(read(dir, flows + 'build-preview.yaml'))
  const trusted = parse(read(dir, flows + 'publish-preview.yaml'))
  assert.deepEqual(Object.keys(build.jobs), ['build'])
  assert.deepEqual(build.jobs.build.permissions, { contents: 'read' })
  assert.doesNotMatch(JSON.stringify(build), /secrets\.|login-action/)
  assert.match(build.jobs.build.if, /label.name == 'preview'/)
  assert.match(build.jobs.build.if, /head.repo.full_name == github.repository/)
  assert.doesNotMatch(JSON.stringify(trusted), /actions\/checkout|bun run/)
  assert.equal(trusted.jobs.publish.environment, 'preview')
  assert.equal(trusted.jobs.ready.needs, 'publish')
  assert.match(trusted.jobs.ready.steps[0].run, /head.sha==\$sha/)
  assert.doesNotMatch(JSON.stringify(trusted.jobs.cleanup), /BUILD_PASSWORD/)
})

for (const [file, from, to] of [
  ['optional-preview.yaml', 'resources-finalizer.argocd.argoproj.io', 'wrong'],
  ['optional-preview.yaml', '.head_sha', '.branch'],
  ['optional-preview-project.yaml', 'demo-pr-*', "'*'"],
  ['optional-pre-dev.yaml', 'demo-delivery:pre-dev', 'demo-delivery:production'],
  [resources+'dev.yaml', 'Lexical', 'NewestBuild'],
  [resources+'dev.yaml', 'uses: fail', 'uses: echo'],
  ['configs/demo/optional/preview/limits.yaml', 'NetworkPolicy', 'ConfigMap'],
  ['configs/demo/optional/preview/kustomization.yaml', 'namespace.yaml', 'missing.yaml'],
]) {
  test('checker rejects changing ' + from, () => {
    const dir = generate('configs', both)
    const path = file.includes('/') ? file : apps + file
    const text = read(dir, path)
    assert.ok(text.includes(from))
    writeFileSync(join(dir, path), text.replace(from, to))
    assert.ok(check(dir).some(line => line.startsWith(path)))
  })
}
test('reserved dev names and branches fail before generation', () => {
  for (const change of [{ name: 'production' }, { branch: 'main' }, { name: 'pr-8' }]) {
    assert.throws(() => generate('configs', { dev: { ...dev, ...change } }), /Invalid dev/)
  }
})

test('trusted publisher rejects stale, closed, forked and unlabelled PRs and removes obsolete labels', () => {
  const cwd = generate('app', both)
  const { jobs } = parse(read(cwd, flows + 'publish-preview.yaml'))
  const sha = 'a'.repeat(40)
  const repo = 'example/demo'
  const head = { sha, ref: 'branch', repo: { full_name: repo } }
  const pr = { head, state: 'open', labels: ['preview', 'r7-' + sha, 'r7-' + 'b'.repeat(40), 'bug'].map(name => ({ name })) }
  const run = (step, changes = {}) => execFileSync('bash', ['-c', `
    gh() {
      if [[ "$2" == -X ]]; then echo "$4"; else echo "$DATA"; fi
    }
    ${step.run}
  `], { cwd, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, PR: '7', REVISION: sha,
    GITHUB_REPOSITORY: repo, DATA: JSON.stringify({ ...pr, ...changes }) } })
  const guard = jobs.ready.steps[0]
  assert.equal(run(guard).trim(), 'true')
  for (const bad of [{ head: { ...head, sha: 'b'.repeat(40) } }, { state: 'closed' },
    { head: { ...head, repo: { full_name: 'fork/demo' } } }, { labels: [] },
    { head: { ...head, ref: 'changeset-release/main' } }]) assert.throws(() => run(guard, bad))
  const clean = jobs.cleanup.steps[0]
  assert.equal(run(clean).trim(), 'repos/example/demo/labels/r7-' + 'b'.repeat(40))
  assert.equal(run(clean, { state: 'closed' }).trim().split('\n').length, 2)
  const inspect = jobs.inspect.steps[0]
  for (const names of ['build-api', 'build-api\nbuild-web']) {
    writeFileSync(join(cwd, 'result'), '')
    execFileSync('bash', ['-c', 'gh() { echo "$NAMES"; }\n' + inspect.run], { cwd, env: {
      ...process.env, RUN: '1', GITHUB_REPOSITORY: repo, GITHUB_OUTPUT: 'result', NAMES: names, IMAGES: 'api=x web=y',
    } })
    assert.equal(read(cwd, 'result').trim(), names.includes('web') ? 'complete=true' : '')
  }
})

test('retry skips an existing verified image and rejects a different revision', () => {
  const cwd = generate('app', { dev })
  const { jobs } = parse(read(cwd, flows + 'dev.yaml'))
  const run = stored => execFileSync('bash', ['-c', `
    skopeo() {
      if [[ "$1" == copy ]]; then echo "$4"; return; fi
      if [[ "$3" == docker:* ]]; then
        echo "$STORED"
      else
        echo "$SOURCE"
      fi
    }
    ${jobs.publish.steps.at(-1).run}
  `], { cwd, stdio: 'pipe', encoding: 'utf8', env: { ...process.env, GITHUB_RUN_NUMBER: '10', IMAGES: 'api=demo/api-dev',
    PR: '', REVISION: 'abc', STORED: JSON.stringify({ config: { Labels: { 'org.opencontainers.image.revision': stored } } }),
    SOURCE: '{"config":{"Labels":{"org.opencontainers.image.revision":"abc"}}}' } })
  assert.doesNotMatch(run('abc'), /docker:/)
  assert.throws(() => run('other'))
})
