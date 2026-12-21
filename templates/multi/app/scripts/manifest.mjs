import { readFileSync } from 'node:fs'
import { parse } from 'yaml'

export function validImages(images) {
  return Array.isArray(images) && images.length >= 2 && new Set(images).size === images.length &&
    images.every(image => typeof image === 'string' && /^[a-z0-9.-]+(:[0-9]+)?(\/[a-z0-9][a-z0-9._-]*)+$/.test(image)) &&
    new Set(images.map(image => image.split('/')[0])).size === 1
}

export function manifest(file) {
  const { services, packages, versionSource } = parse(readFileSync(file, 'utf8'))
  const relative = path => typeof path === 'string' && /^[\w.-]+(\/[\w.-]+)*$/.test(path) && !path.split('/').includes('..')
  if (!Array.isArray(services) || !validImages(services.map(s => s.image)) ||
      new Set(services.map(s => s.name)).size !== services.length ||
      services.some(s => typeof s.name !== 'string' || !/^[a-z]([a-z0-9-]*[a-z0-9])?$/.test(s.name) || !relative(s.dockerfile))) {
    throw new Error('Expected unique services with Dockerfiles and distinct untagged images in one registry')
  }
  const paths = Object.values(packages ?? {})
  if (!paths.includes(versionSource) || new Set(paths).size !== paths.length ||
      paths.some(path => !relative(path) || !path.endsWith('/package.json'))) {
    throw new Error('versionSource must name a workspace package.json in packages')
  }
  return { services, packages, versionSource }
}
