// Synthetic markers only. No login, real account access, external requests or browser ports.
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { once } from 'node:events'
import assert from 'node:assert/strict'
const { chromium } = createRequire(import.meta.url)('playwright')
const mode = process.argv[2]
assert(['write', 'read', 'empty'].includes(mode))
const profile = process.env.PROBE_PROFILE || '/data/profile'
const server = createServer((req, res) => {
  if (mode === 'write' && req.url === '/seed') {
    res.setHeader('Set-Cookie', 'probe=synthetic; HttpOnly; SameSite=Lax; Max-Age=3600; Path=/')
  }
  res.setHeader('Content-Type', 'text/html')
  res.end(req.headers.cookie?.includes('probe=synthetic') ? 'present' : 'missing')
})
server.listen(28341, '127.0.0.1')
await once(server, 'listening')
try {
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: mode !== 'write',
    acceptDownloads: false,
  })
  try {
    const page = context.pages()[0] || (await context.newPage())
    const origin = 'http://127.0.0.1:28341'
    if (mode === 'write') {
      await page.goto(origin + '/seed')
      await page.evaluate(() => localStorage.setItem('probe', 'synthetic'))
    }
    await page.goto(origin + '/verify')
    const cookie = (await page.locator('body').innerText()) === 'present'
    const storage = await page.evaluate(() => localStorage.getItem('probe') === 'synthetic')
    console.log(mode, { cookie, storage })
    assert.equal(cookie, mode !== 'empty', 'Unexpected cookie state')
    assert.equal(storage, mode !== 'empty', 'Unexpected local storage state')
  } finally {
    await context.close()
  }
} finally {
  server.close()
}
