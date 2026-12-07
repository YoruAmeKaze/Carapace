import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const frontend = new URL('../../dashboard/', import.meta.url)
const threeBuild = new URL('./', pathToFileURL(require.resolve('three')))
const assets = new Map([
  ['/dashboard/assets/themes/carapace-prime/theme.css', [new URL('themes/carapace-prime/theme.css', frontend), 'text/css']],
  ['/dashboard/assets/themes/carapace-prime/effects.js', [new URL('themes/carapace-prime/effects.js', frontend), 'text/javascript']],
  ['/dashboard/assets/themes/underwater/theme.css', [new URL('themes/underwater/theme.css', frontend), 'text/css']],
  ['/dashboard/assets/themes/carapace-prime/shader.js', [new URL('themes/carapace-prime/shader.js', frontend), 'text/javascript']],
  ['/dashboard/assets/themes/underwater/shader.js', [new URL('themes/underwater/shader.js', frontend), 'text/javascript']],
  ['/dashboard/assets/themes/shared/renderer.js', [new URL('themes/shared/renderer.js', frontend), 'text/javascript']],
  ['/dashboard/assets/themes/y2k/theme.css', [new URL('themes/y2k/theme.css', frontend), 'text/css']],
  ['/dashboard/assets/themes/y2k/index.js', [new URL('themes/y2k/index.js', frontend), 'text/javascript']],
  ['/dashboard/assets/themes/y2k/crystal-burst.js', [new URL('themes/y2k/crystal-burst.js', frontend), 'text/javascript']],
  ['/dashboard/assets/three.module.js', [new URL('three.module.js', threeBuild), 'text/javascript']],
] as const)

export function serveDashboardAsset(path: string, req: IncomingMessage, res: ServerResponse): boolean {
  const asset = assets.get(path as Parameters<typeof assets.get>[0])
  if (!asset || (req.method !== 'GET' && req.method !== 'HEAD')) return false
  const [file, type] = asset
  void readFile(file).then((contents) => {
    res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Content-Length': contents.byteLength })
    res.end(req.method === 'HEAD' ? undefined : contents)
  }, () => {
    res.writeHead(404)
    res.end()
  })
  return true
}
