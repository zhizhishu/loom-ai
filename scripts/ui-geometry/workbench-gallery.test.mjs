import test from 'node:test'
import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const read = name => readFile(resolve(here, name), 'utf8')

test('gallery browser entry names the .tsx fixture, not the Node driver', async () => {
  const renderer = await read('renderer.tsx')
  const browserSpecifiers = [...renderer.matchAll(/import\(\s*['"](\.\/workbench-gallery(?:\.[^'"]+)?)['"]\s*\)/g)]
    .map(match => match[1])
  // Vite tries .mjs before .tsx, so an extensionless import silently bundles the Node driver.
  assert.deepEqual(browserSpecifiers, ['./workbench-gallery.tsx'],
    'renderer must explicitly import ./workbench-gallery.tsx')
  assert.equal(renderer.includes('./workbench-gallery.mjs'), false,
    'the Node screenshot driver must not enter the browser bundle')
  await access(resolve(here, 'workbench-gallery.tsx'))

  const driver = await read('run.mjs')
  assert.match(driver, /import\s*\{\s*captureGallery\s*\}\s*from\s*['"]\.\/workbench-gallery\.mjs['"]/,
    'the Node driver keeps its explicit .mjs import')
})
