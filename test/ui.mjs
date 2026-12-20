import { chromium } from 'playwright'
import { create } from '../server.js'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:net'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { secret, digest } from '../store.js'
import { setTimeout as wait } from 'node:timers/promises'

const free = createServer().listen(0, '127.0.0.1')
await once(free, 'listening')
const { port } = free.address()
free.close()
const origin = 'http://127.0.0.1:' + port,
  dir = mkdtempSync(tmpdir() + '/cosmos-ui-'),
  password = secret()
const { server, s, jobs } = create(
  { DATA_DIR: dir, PUBLIC_URL: origin, ARCHIVE_PASSWORD: password },
  async (d, login, done, signal) => {
    if (login) {
      await wait(500)
      await done()
      return
    }
    return { account: 'test', groups: [], library: new Map(), complete: true }
  },
)
server.listen(port, '127.0.0.1')
const b = await chromium.launch({ channel: 'chromium' })
try {
  const errors = []
  const page = async (width) => {
    const p = await b.newPage({ viewport: { width, height: 800 } })
    p.setDefaultTimeout(5000)
    p.on('pageerror', (e) => errors.push(e.message))
    p.on('console', (m) => {
      if (m.type() === 'error' && !m.text().includes('401')) errors.push(m.text().slice(0, 300))
    })
    await p.goto(origin)
    await p.fill('#pw', password)
    await p.click('#gate button')
    await p.waitForSelector('#gate', { state: 'hidden' })
    return p
  }
  const fresh = await page(1280)
  await fresh.click('[data-a=connect]')
  await fresh.waitForSelector('#browser[open]')
  await fresh.waitForSelector('#browser', { state: 'hidden' })
  assert.ok(s.get('connected'))
  await fresh.close()
  const key = digest('pic')
  mkdirSync(dir + '/media', { recursive: true })
  const buf = await sharp({ create: { width: 20, height: 30, channels: 3, background: '#e05000' } })
    .jpeg()
    .toBuffer()
  for (const ext of ['', '.jpg']) writeFileSync(dir + '/media/' + key + ext, buf)
  const asset = {
    key,
    mime: 'image/jpeg',
    width: 20,
    height: 30,
    type: 'image',
    preview: true,
    alt: 'Poster',
  }
  s.publish(
    'test',
    [{ id: '21', name: 'My collection', private: true }],
    [
      {
        id: '123',
        title: 'Orange poster',
        text: 'Patterns',
        url: 'https://www.cosmos.so/e/123',
        link: '',
        savedAt: new Date().toISOString(),
        collections: ['21'],
        media: [asset, asset],
      },
      {
        id: '456',
        title: 'Type',
        text: 'No image',
        url: 'https://www.cosmos.so/e/456',
        link: '',
        savedAt: new Date().toISOString(),
        collections: [],
        media: [],
      },
    ],
  )
  for (const width of [1280, 390, 320]) {
    s.set('expired', width === 390)
    const p = await page(width)
    await p.waitForSelector('.tile')
    if (width === 390) await p.getByText(/Your Cosmos session expired/).waitFor()
    assert.equal(await p.locator('.tile').count(), 2)
    await p.fill('#q', 'pattern')
    assert.equal(await p.locator('.tile').count(), 1)
    await p.locator('.tile').click()
    await p.locator('[data-a=att]').last().click()
    await p
      .locator('#item .pic img')
      .first()
      .evaluate((i) => i.decode())
    await p.keyboard.press('Escape')
    if (width <= 760) await p.click('#menu')
    await p.click('[data-v=settings]')
    await p.selectOption('[data-a=hours]', '12')
    await p.click('[data-a=mk]')
    await p.click('#ak')
    await p.waitForSelector('#tok')
    assert.ok(s.get('token'))
    assert.equal(s.get('hours'), 12)
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0)
    await p.click('[data-a=logout]')
    await p.waitForSelector('#gate')
    await p.close()
    console.log('UI passed', width)
  }
  assert.deepEqual(errors, [])
} finally {
  await b.close()
  await jobs.close()
  server.close()
  s.db.close()
  rmSync(dir, { recursive: true, force: true })
}
