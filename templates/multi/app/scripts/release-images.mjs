import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { manifest } from './manifest.mjs'

const { HEAD_SHA, VERSION, GITHUB_SHA, RUNNER_TEMP } = process.env
const tag = 'v' + VERSION
const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe' }).trim()
const tools = (...args) => run('docker', 'buildx', 'imagetools', ...args)

function digest(ref, optional = false) {
  try {
    const value = JSON.parse(tools('inspect', ref, '--format', '{{json .Manifest.Digest}}'))
    if (!/^sha256:[a-f0-9]{64}$/.test(value)) throw new Error('Invalid digest for ' + ref)
    return value
  } catch (error) {
    const message = String(error.stderr).trim()
    if (optional && (/manifest unknown|manifest_unknown/i.test(message) || message.endsWith(ref + ': not found'))) return null
    throw error
  }
}

function copy(image, pin, suffix) {
  const ref = image + ':' + suffix
  tools('create', '--prefer-index=false', '-t', ref, image + '@' + pin)
  if (digest(ref) !== pin) throw new Error('Copy changed digest for ' + ref)
}

const refs = run('git', 'tag', '--list', tag)
if (refs && run('git', 'rev-parse', 'refs/tags/' + tag + '^{commit}') !== GITHUB_SHA) {
  throw new Error('Conflicting Git tag ' + tag)
}
const { services } = manifest('release.yaml')
const pending = []
const pins = new Map()
for (const { image } of services) {
  const pin = digest(image + ':candidate-' + HEAD_SHA)
  const existing = digest(image + ':' + tag, true)
  if (existing && existing !== pin) throw new Error('Conflicting version for ' + image)
  if (!existing) pending.push(image)
  pins.set(image, pin)
}

// A completed immutable set may only need its GitHub release after staging moves.
if (pending.length) {
  const staging = parse(readFileSync(RUNNER_TEMP + '/staging.yaml', 'utf8'))
  const remaining = new Set(pins.keys())
  for (const { name, digest, newTag, newName } of staging.images) {
    if (!remaining.delete(name) || newTag || newName || digest !== pins.get(name)) {
      throw new Error('Unexpected or stale staging image ' + name)
    }
  }
  if (remaining.size) throw new Error('Missing staging images: ' + [...remaining].join(', '))
  for (const image of pending) copy(image, pins.get(image), 'release-check')
  for (const image of pending) copy(image, pins.get(image), tag)
}
try {
  run('gh', 'release', 'view', tag)
} catch (error) {
  if (!/release not found/i.test(error.stderr)) throw error
  run('gh', 'release', 'create', tag, '--target', GITHUB_SHA, '--title', tag, '--generate-notes')
}
