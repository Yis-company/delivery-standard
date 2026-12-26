#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { manifest as readManifest } from '../templates/multi/app/scripts/manifest.mjs'
import { check } from '../src/check.js'
import { init } from '../src/init.js'

const usage = `Usage:
  delivery-standard check [folder]
      List every gap between a configs repo and the standard.

  delivery-standard init configs --project <name> (--image <image> | --manifest <release.yaml>) [--repo <url>] [--stages staging,production] [folder]
  delivery-standard init app     --project <name> (--image <image> | --manifest <release.yaml>) [--repo <url>] [--stages staging,production] [folder]
      Write the starting files. Files that already exist are left alone.

  Optional: --dev-branch develop [--dev-name pre-dev] and/or --previews
  Staged configs also take --app-repo <GitHub URL> for the Version PR branch.
  --repo defaults to the folder's Git remote "origin".`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'dev-branch': { type: 'string' },
    'dev-name': { type: 'string' },
    previews: { type: 'boolean' },
    manifest: { type: 'string' },
    stages: { type: 'string' },
    'app-repo': { type: 'string' },
    project: { type: 'string' },
    image: { type: 'string' },
    repo: { type: 'string' },
  },
})
const [command, ...rest] = positionals

function fail(message) {
  console.error(message)
  process.exit(2)
}

if (command === 'check') {
  const gaps = check(rest[0] ?? '.')
  for (const line of gaps) console.log(line)
  console.log(gaps.length ? `\n${gaps.length} gap(s).` : 'Conforms to delivery standard 1.')
  process.exit(gaps.length ? 1 : 0)
} else if (command === 'init' && ['configs', 'app'].includes(rest[0])) {
  const folder = rest[1] ?? '.'
  let { project, image, repo } = values
  if (!project || Boolean(image) === Boolean(values.manifest)) fail(usage)
  let manifest
  if (values.manifest) {
    if (values.stages !== 'staging,production' || !/^[a-z][a-z0-9-]*$/.test(project)) fail(usage)
    try { manifest = readManifest(values.manifest) } catch (error) { fail(error.message) }
  }
  if (!repo) {
    try {
      repo = execFileSync('git', ['-C', folder, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
      fail('No Git remote "origin" here. Pass --repo https://github.com/<owner>/<repo>.git')
    }
  }
  const staged = values.stages === 'staging,production'
  if (values.stages !== undefined && !staged && values.stages !== 'production') fail(usage)
  const appRepo = values['app-repo'] ?? repo.replace(/-configs(\.git)?$/, '$1')
  if (values['dev-name'] && !values['dev-branch']) fail(usage)
  const dev = values['dev-branch'] && { branch: values['dev-branch'], name: values['dev-name'] ?? 'dev' }
  const previews = values.previews
  if ((staged || dev || previews) && rest[0] === 'configs' && appRepo === repo) fail('Pass --app-repo pointing at the app repository.')
  let result
  try {
    result = init(rest[0], folder, { project, image, repo, staged, appRepo, manifest, dev, previews })
  } catch (error) {
    fail(error.message)
  }
  const { wrote, kept } = result
  for (const file of wrote) console.log(`wrote ${file}`)
  for (const file of kept) console.log(`kept  ${file}`)
} else {
  fail(usage)
}
