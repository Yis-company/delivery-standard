// Decides whether a release commit may ship the image that staging ran.
//
// The image was built from the Version PR's last commit. It is the release
// only if merging that PR was the single thing that happened to main: main
// went from the commit the PR was built on straight to the PR's content.
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

function gitIn(directory) {
  return (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim()
}

/** Returns { headSha, version } for a `Version PR` release ref, or throws with the reason. */
export function versionMerge(ref, directory = process.cwd(), source = 'package.json') {
  const git = gitIn(directory)
  const [commit, ...parents] = git('rev-list', '--parents', '-n', '1', `${ref}^{commit}`).split(' ')
  if (parents.length !== 2) {
    throw new Error(`${commit} is not a merge commit, so it is not a merged Version PR`)
  }
  const [before, headSha] = parents
  if (git('rev-list', '--parents', '-n', '1', headSha) !== `${headSha} ${before}`) {
    throw new Error('main moved after the Version PR was built, so staging never ran this code')
  }
  if (git('rev-parse', `${commit}^{tree}`) !== git('rev-parse', `${headSha}^{tree}`)) {
    throw new Error('the merge changed files, so staging never ran this code')
  }
  const waiting = git('ls-tree', '--name-only', commit, '.changeset/')
    .split('\n')
    .filter((name) => name.endsWith('.md') && name !== '.changeset/README.md')
  if (waiting.length) {
    throw new Error(`unreleased changesets remain: ${waiting.join(', ')}`)
  }
  const { version } = JSON.parse(git('show', `${commit}:${source}`))
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) throw new Error('expected a stable version')
  return { headSha, version }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { headSha, version } = versionMerge('HEAD')
  console.log(`head_sha=${headSha}\nversion=${version}`)
}
