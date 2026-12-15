import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const templates = join(dirname(fileURLToPath(import.meta.url)), '..', 'templates')

// Writes the template files for `kind` ("configs" or "app") into `root`.
// Existing files are never touched, so a second run changes nothing.
export function init(kind, root, { project, image, repo }) {
  const values = {
    __PROJECT__: project,
    __IMAGE__: image,
    __REPO__: repo,
    __APP__: image.split('/').pop(),
    __REGISTRY__: image.split('/')[0],
    __SLUG__: repo.replace(/^.*github\.com[/:]/, '').replace(/\.git$/, ''),
  }
  const fill = (text) => text.replace(/__[A-Z]+__/g, (name) => values[name] ?? name)

  const from = join(templates, kind)
  const wrote = []
  const kept = []
  for (const name of readdirSync(from, { recursive: true }).sort()) {
    if (statSync(join(from, name)).isDirectory()) continue
    const file = fill(name)
    if (existsSync(join(root, file))) {
      kept.push(file)
      continue
    }
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), fill(readFileSync(join(from, name), 'utf8')))
    wrote.push(file)
  }
  return { wrote, kept }
}
