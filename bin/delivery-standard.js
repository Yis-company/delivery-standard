#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { check } from '../src/check.js'
import { init } from '../src/init.js'

const usage = `Usage:
  delivery-standard check [folder]
      List every gap between a configs repo and the standard.

  delivery-standard init configs --project <name> --image <image> [--repo <url>] [--stages staging,production] [folder]
  delivery-standard init app     --project <name> --image <image> [--repo <url>] [--stages staging,production] [folder]
      Write the starting files. Files that already exist are left alone.

  Staged configs also take --app-repo <GitHub URL> for the Version PR branch.
  --repo defaults to the folder's Git remote "origin".`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { stages: { type: 'string' }, 'app-repo': { type: 'string' }, project: { type: 'string' }, image: { type: 'string' }, repo: { type: 'string' } },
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
  if (!project || !image) fail(usage)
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
  if (staged && rest[0] === 'configs' && appRepo === repo) fail('Pass --app-repo pointing at the app repository.')
  const { wrote, kept } = init(rest[0], folder, { project, image, repo, staged, appRepo })
  for (const file of wrote) console.log(`wrote ${file}`)
  for (const file of kept) console.log(`kept  ${file}`)
} else {
  fail(usage)
}
