import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { manifest } from './manifest.mjs'
import { versionMerge } from './version-merge.mjs'

const { services, packages, versionSource } = manifest('release.yaml')
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const { fixed } = json('.changeset/config.json')
const names = Object.keys(packages)
if (fixed?.length !== 1 || JSON.stringify([...fixed[0]].sort()) !== JSON.stringify(names.sort())) {
  throw new Error('Declare exactly the release packages in one fixed Changesets group')
}
const { version } = json(versionSource)
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) throw new Error('Expected a stable version')
for (const [name, path] of Object.entries(packages)) {
  const pkg = json(path)
  if (pkg.name !== name || pkg.version !== version) throw new Error(`Expected ${name} at ${version} in ${path}`)
}
for (const service of services) {
  if (!statSync(service.dockerfile).isFile()) throw new Error('Invalid Dockerfile')
}

if (process.argv[2] === 'matrix') {
  console.log('services=' + JSON.stringify(services.map(({ image, dockerfile }) => ({ image, dockerfile }))))
} else {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
  const parent = git('rev-list', '--parents', '-1', 'HEAD').split(' ')[1]
  const before = parent && git('ls-tree', '--name-only', parent, versionSource)
    ? JSON.parse(git('show', parent + ':' + versionSource)).version : version
  if (before !== version) {
    const { headSha } = versionMerge('HEAD', process.cwd(), versionSource)
    const old = before.split('.').map(Number)
    const parts = version.split('.').map(Number)
    const changed = parts.findIndex((value, i) => value !== old[i])
    if (!(parts[changed] > old[changed])) throw new Error('Expected a version increase')
    console.log(`head_sha=${headSha}\nversion=${version}`)
  }
  const pending = readdirSync('.changeset').some(file =>
    file.endsWith('.md') && file !== 'README.md' &&
    /: *(major|minor|patch) *$/m.test(readFileSync('.changeset/' + file, 'utf8')))
  if (pending) console.log('pending=true')
}
