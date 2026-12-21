import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { versionMerge } from '../templates/staged/app/scripts/version-merge.mjs'

// A repository with main, and a Version PR branch one commit ahead of it.
function repository() {
  const directory = mkdtempSync(join(tmpdir(), 'version-merge-'))
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: directory,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: directory,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim()
  const write = (file, text) => {
    mkdirSync(join(directory, file, '..'), { recursive: true })
    writeFileSync(join(directory, file), text)
  }
  const commit = (message) => {
    git('add', '-A')
    git('commit', '-q', '-m', message)
  }
  git('init', '-q', '-b', 'main')
  write('package.json', '{"name":"web","version":"1.0.0"}')
  write('.changeset/README.md', 'docs')
  write('.changeset/feature.md', "---\n'web': minor\n---\n")
  commit('feature')
  git('checkout', '-q', '-b', 'changeset-release/main')
  write('package.json', '{"name":"web","version":"1.1.0"}')
  rmSync(join(directory, '.changeset/feature.md'))
  commit('Version Packages')
  git('checkout', '-q', 'main')
  const merge = () => git('merge', '-q', '--no-ff', '-m', 'Merge Version PR', 'changeset-release/main')
  return { directory, git, write, commit, merge, head: git('rev-parse', 'changeset-release/main') }
}

test('an unchanged Version PR merge releases the staged commit', () => {
  const { directory, merge, head } = repository()
  merge()
  assert.deepEqual(versionMerge('HEAD', directory), { headSha: head, version: '1.1.0' })
})

test('a commit merged in between blocks the release', () => {
  const { directory, write, commit, merge } = repository()
  write('other.txt', 'late change')
  commit('late change')
  merge()
  assert.throws(() => versionMerge('HEAD', directory), /main moved after the Version PR was built/)
})

test('a commit merged and reverted in between still blocks the release', () => {
  const { directory, git, write, commit, merge } = repository()
  write('other.txt', 'late change')
  commit('late change')
  git('revert', '--no-edit', 'HEAD')
  merge()
  assert.throws(() => versionMerge('HEAD', directory), /main moved after the Version PR was built/)
})

test('a Version PR that leaves a changeset behind blocks the release', () => {
  const { directory, git, write, merge } = repository()
  git('checkout', '-q', 'changeset-release/main')
  write('.changeset/left.md', "---\n'web': patch\n---\n")
  git('add', '-A')
  git('commit', '-q', '--amend', '--no-edit')
  git('checkout', '-q', 'main')
  merge()
  assert.throws(() => versionMerge('HEAD', directory), /unreleased changesets remain: \.changeset\/left\.md/)
})

test('a direct push is not a release', () => {
  const { directory } = repository()
  assert.throws(() => versionMerge('HEAD', directory), /not a merge commit/)
})

test('publish once, refuse mismatches and registry errors, and skip completed writes on retry', () => {
  const { directory, git, merge } = repository()
  merge()
  const script = join(import.meta.dirname, '../templates/staged/app/scripts/release-image.sh')
  const digest = 'sha256:' + 'a'.repeat(64)
  const run = (overrides = {}) => execFileSync('bash', ['-c', `
    docker() {
      case "$3" in
        inspect)
          case "$4" in
            *:candidate-*|*:release-check) echo "$DIGEST" ;;
            *:v*) if [[ -f tagged ]]; then cat tagged; else echo "$ERROR" >&2; return 1; fi ;;
          esac ;;
        create) echo "$6"; echo "$DIGEST" > tagged ;;
        *) exit 2 ;;
      esac
    }
    gh() { if [[ "$2" == view ]]; then test -f published; else touch published; fi; }
    source "$1"
  `, 'test', script], {
    cwd: directory, encoding: 'utf8', stdio: 'pipe',
    env: { ...process.env, IMAGE: 'example/web', VERSION: '1.1.0', HEAD_SHA: git('rev-parse', 'HEAD^2'),
      GITHUB_SHA: git('rev-parse', 'HEAD'), STAGING_DIGEST: digest, DIGEST: digest, ERROR: 'manifest unknown', ...overrides },
  })
  assert.throws(() => run({ STAGING_DIGEST: 'sha256:' + 'b'.repeat(64) }), /Staging does not match/)
  assert.throws(() => run({ ERROR: 'unauthorized' }), /unauthorized/)
  assert.match(run(), /example\/web:v1.1.0/)
  assert.equal(run(), '')
  writeFileSync(join(directory, 'tagged'), 'sha256:' + 'c'.repeat(64))
  assert.throws(run, /Conflicting image/)
})
