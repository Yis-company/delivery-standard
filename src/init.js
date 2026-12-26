import { addEnvironments } from './environments.js'
import { expand } from './multi.js'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const templates = join(dirname(fileURLToPath(import.meta.url)), '..', 'templates')

// Writes the template files for `kind` ("configs" or "app") into `root`.
// Existing files are never touched, so a second run changes nothing.
export function init(kind, root, { project, image, repo, staged = false, appRepo, manifest, dev, previews }) {
  if (manifest) image = manifest.services[0].image
  const values = {
    __APPREPO__: appRepo,
    __PROJECT__: project,
    __IMAGE__: image,
    __REPO__: repo,
    __APP__: manifest ? project : image.split('/').pop(),
    __REGISTRY__: image.split('/')[0],
    __SLUG__: repo.replace(/^.*github\.com[/:]/, '').replace(/\.git$/, ''),
  }
  const fill = (text) => text.replace(/__[A-Z]+__/g, (name) => values[name] ?? name)

  // The staged variant replaces only the files that differ.
  const files = new Map()
  const folders = staged ? [kind, `staged/${kind}`] : [kind]
  if (manifest && kind === 'app') folders.push('multi/app')
  for (const folder of folders) {
    const from = join(templates, folder)
    for (const name of readdirSync(from, { recursive: true }).sort()) {
      const source = join(from, name)
      if (statSync(source).isDirectory()) continue
      files.set(fill(name), fill(readFileSync(source, 'utf8')))
    }
  }
  if (manifest) expand(files, project, manifest)
  if (dev || previews) {
    const services = manifest?.services ?? [{ name: 'app', image, dockerfile: 'Dockerfile' }]
    addEnvironments(files, kind, { project, dev, previews, appRepo: kind === 'app' ? repo : appRepo, repo }, services)
  }
  const wrote = []
  const kept = []
  for (const [file, content] of files) {
    if (existsSync(join(root, file))) {
      kept.push(file)
      continue
    }
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), content)
    wrote.push(file)
  }
  return { wrote, kept }
}
