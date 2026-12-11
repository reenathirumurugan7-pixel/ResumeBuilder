import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const CONFIG_URL = new URL('../../vercel.json', import.meta.url)

async function readConfig() {
  return JSON.parse(await readFile(CONFIG_URL, 'utf8'))
}

test('production routing keeps /api requests on serverless functions and sends the SPA fallback everywhere else', async () => {
  const config = await readConfig()

  assert.equal(config.framework, 'vite')
  assert.equal(config.outputDirectory, 'dist')
  assert.equal(config.buildCommand, 'npm run build')

  assert.equal(Array.isArray(config.rewrites), true)
  const spaRewrite = config.rewrites.find((entry) => entry.destination === '/index.html')
  assert.ok(spaRewrite, 'expected an index.html SPA fallback')
  // The negative lookahead is what stops the SPA catch-all from swallowing the
  // API function routes and returning index.html for /api/ai/*.
  assert.match(spaRewrite.source, /\(\?!api/)
})

test('serverless functions get enough execution time for bounded retries', async () => {
  const config = await readConfig()
  const fn = config.functions && config.functions['api/**/*.js']
  assert.ok(fn, 'expected api/**/*.js function configuration')
  assert.ok(Number(fn.maxDuration) >= 40, 'maxDuration must exceed the internal retry budget')
})

test('production config contains no localhost or dev-server dependency', async () => {
  const raw = await readFile(CONFIG_URL, 'utf8')
  assert.equal(/localhost|127\.0\.0\.1|:3001/.test(raw), false)
})
