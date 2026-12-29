import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore, digest } from '../store.js'
import { complete, archive, pathFor } from '../archive.js'
import { scheduler } from '../jobs.js'

function store(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cosmos-test-'))
  const s = openStore(dir)
  t.after(() => {
    s.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return s
}
const page = (items, count, nextPageCursor = null) => ({ items, meta: { count, nextPageCursor } })
const item = (id) => ({ element: { id, media: { url: 'https://cdn.cosmos.so/' + id } } })
const snapshot = (ids = ['1', '2', '3']) => ({
  complete: true,
  account: 'tester',
  library: complete([page(ids.map(item), ids.length)], null, true),
  groups: [
    { id: '71', name: 'Private', private: true, members: new Set(['1', '2']) },
    { id: '72', name: 'Other', private: false, members: new Set(['2', '99']) },
  ],
})
async function media(s, m, old) {
  if (old) return old
  const key = digest(m.url)
  writeFileSync(pathFor(s, key), 'test')
  return { key, type: 'image', mime: 'image/jpeg', preview: true }
}

test('pagination verifies counts, end markers, empty proof, unique IDs and continuation', () => {
  const large = '9123456789012345678'
  assert.deepEqual(
    [...complete([page([item('1')], 2, 'next'), page([item(large)], 2)]).keys()],
    ['1', large],
  )
  for (const bad of [
    [],
    [page([], 0)],
    [page([item('1')], 2)],
    [page([item('1')], 1, 'more')],
    [page([item('1'), item('1')], 2)],
    [page([item(+large)], 1)],
    [{ items: [item('1')], meta: {} }],
    [page([item('1')], 2, 'a'), page([], 2, 'a'), page([item('2')], 2)],
  ])
    assert.throws(() => complete(bad))
  assert.equal(complete([page([], 0)], 0, true).size, 0)
})
test('captions accept text objects and strings, replace a stored bad value and otherwise use the title', async (t) => {
  const s = store(t)
  const save = async (generatedCaption) => {
    const shot = snapshot(['1'])
    Object.assign(shot.library.get('1').element, { title: 'Old radio', generatedCaption })
    await archive(s, shot, media)
    return s.item('1')
  }
  assert.equal((await save('[object Object]')).text, '[object Object]')
  const structured = await save({ text: 'A <n>radio</n>.', __typename: 'Caption' })
  assert.deepEqual([structured.text, structured.media[0].alt], ['A radio.', 'A radio.'])
  const fixed = await save({ other: 'unknown shape' })
  assert.deepEqual([fixed.title, fixed.text, fixed.media[0].alt], ['Old radio', '', 'Old radio'])
  const plain = await save('A radio on a desk.')
  assert.deepEqual([plain.text, plain.media[0].alt], ['A radio on a desk.', 'A radio on a desk.'])
})
test('excluded-only removed, included wins, unfiled stays, collaborators absent, idempotent feed', async (t) => {
  const s = store(t)
  await archive(s, snapshot(), media)
  const first = s.changes(0)
  assert.equal(first.items.length, 3)
  await archive(s, snapshot(), media)
  assert.deepEqual(s.changes(first.cursor).items, [])
  s.set('excluded', ['71'])
  const result = await archive(s, snapshot(), media)
  assert.equal(result.removed, 1)
  assert.deepEqual(s.item('2').collections, ['72'])
  assert.deepEqual(s.item('3').collections, [])
  assert.equal(s.item('99'), null)
  assert.equal(s.item('1'), null)
  assert.equal(existsSync(pathFor(s, first.items[0].payload.media[0].key)), false)
  assert.equal(s.changes(first.cursor).items.find((r) => r.id === '1').removed, true)
  assert.deepEqual(
    s.changes(0).collections.map((g) => g.name),
    ['Other'],
  )
})
test('media failure, account changes and incomplete reads never replace last good snapshot', async (t) => {
  const s = store(t)
  await archive(s, snapshot(), media)
  const before = s.library()
  await assert.rejects(archive(s, { ...snapshot(), account: 'other' }, media))
  await assert.rejects(archive(s, { ...snapshot(), complete: false }, media))
  await assert.rejects(
    archive(s, snapshot(['2', '4']), async () => {
      throw Error('offline')
    }),
  )
  assert.deepEqual(s.library(), before)
  s.set('connected', true)
  let n = 0
  const jobs = scheduler(s, {}, null, async () => (++n === 1 ? snapshot(['2']) : snapshot(['2', '3'])))
  await jobs.start()
  assert.deepEqual(s.library(), before)
  assert.equal(n, 2)
})
test('expiry pauses scheduler, cancelled login cannot sync, manual off, concurrency lock', async (t) => {
  const s = store(t)
  s.set('connected', true)
  const jobs = scheduler(s, {}, null, async (dir, login, ok, signal) => {
    if (login) return new Promise((resolve) => signal.addEventListener('abort', resolve))
    throw Object.assign(Error(), { expired: true })
  })
  s.set('hours', 0)
  jobs.tick()
  assert.equal(jobs.busy, null)
  const task = jobs.start(true)
  assert.throws(() => jobs.start())
  jobs.cancel()
  await task
  assert.equal(s.get('attempt'), null)
  await jobs.start()
  assert.equal(s.get('expired'), true)
  assert.throws(() => jobs.start())
})

test('expired session notifies once and emits a warning even without new items', async (t) => {
  const s = store(t)
  const { createServer } = await import('node:http')
  const { once } = await import('node:events')
  const sent = []
  const listener = createServer(async (req, res) => {
    let msg = ''
    for await (const chunk of req) msg += chunk
    sent.push(JSON.parse(msg))
    res.writeHead(204).end()
  })
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  t.after(() => listener.close())
  const jobs = scheduler(
    s,
    { WEBHOOK_URL: 'http://127.0.0.1:' + listener.address().port },
    null,
    async (dir, login) => {
      if (!login) throw Object.assign(new Error(), { expired: true })
    },
  )
  await jobs.start(true)
  await jobs.start(true)
  assert.equal(sent.length, 1)
  assert.match(sent[0].content, /session expired/)
  assert.equal(s.changes(0).expired, true)
})

test('the change cursor pages by revision and tombstones survive beyond the first page', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cosmos-pages-'))
  const s = openStore(dir)
  const rows = Array.from({ length: 105 }, (_, i) => ({ id: String(i), collections: [], media: [] }))
  try {
    s.publish('owner', [], rows)
    const a = s.changes(0)
    assert.equal(a.more, true)
    assert.equal(a.items.length, 100)
    s.publish('owner', [], rows.slice(1))
    const b = s.changes(a.cursor)
    assert.equal(b.more, false)
    assert.equal(b.items.length, 6)
    assert.deepEqual(b.items.at(-1), { id: '0', removed: true, payload: null })
  } finally {
    s.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
