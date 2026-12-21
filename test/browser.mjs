import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { EventEmitter } from 'node:events'
import { scan, traverse } from '../cosmos.js'

const browser = await chromium.launch({ channel: 'chromium' })
try {
  const c = await browser.newContext()
  c.setDefaultTimeout(4000)
  const group = {
    id: '55',
    owner: { username: 'tester' },
    slug: 'design',
    isPrivate: true,
    name: 'Design',
    numberOfElements: 1,
    subClusters: { items: [], meta: { count: 0 } },
  }
  const list = (items) => ({ items, meta: { nextPageCursor: null, count: items.length } })
  const item = (id) => ({ element: { id, media: { url: 'https://cdn.cosmos.so/' + id } } })
  const responses = {
    home: { forYouElements: list([item('999')]), allElementsV2: { meta: { count: 2 } } },
    all: { allElementsV2: list([item('1'), item('2')]) },
    profile: { userClusters: list([group]) },
    design: { cluster: group, clusterConnections: list([item('2')]) },
  }
  const routes = {
    '/': `<button onclick="document.querySelector('a').hidden=false">Menu</button>
      <a role="menuitem" hidden onclick="history.pushState({},'', '/tester/elements');document.body.innerHTML='<h1>All elements</h1>';ask('home').then(()=>ask('all'))">All elements</a>`,
    '/tester': `<button role="tab" onclick="ask('profile')">Collections</button>`,
    '/tester/collections': `<a href="/tester/design" onclick="event.preventDefault();history.pushState({},'',this.href);ask('design')">Design</a>`,
  }
  await c.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.hostname === 'api.cosmos.so')
      return route.fulfill({
        json: { data: responses[url.pathname.slice(1)] },
        headers: { 'access-control-allow-origin': '*' },
      })
    if (routes[url.pathname])
      return route.fulfill({
        contentType: 'text/html',
        body:
          '<script>function ask(name){return fetch("https://api.cosmos.so/"+name)}</script>' +
          routes[url.pathname],
      })
    return route.abort()
  })
  const p = await c.newPage()
  await p.goto('https://www.cosmos.so/')
  const result = await scan(c, p)
  assert.equal(result.account, 'tester')
  assert.deepEqual([...result.library.keys()], ['1', '2'])
  assert.equal(result.groups[0].private, true)
  assert.deepEqual([...result.groups[0].members], ['2'])
  responses.home.allElementsV2.meta.count = 3
  await p.goto('https://www.cosmos.so/')
  await assert.rejects(scan(c, p), /Cosmos count changed/)
  const fake = Object.assign(new EventEmitter(), { mouse: { move() {}, wheel() {} } })
  const run = (meta) =>
    traverse(fake, 'allElementsV2', async () => {
      const reply = (json) =>
        fake.emit('response', {
          json,
          url: () => 'https://api.cosmos.so/',
          request: () => ({ resourceType: () => 'fetch' }),
          status: () => 200,
          ok: () => true,
        })
      reply(async () => {
        throw Error('Protocol error (Network.getResponseBody): No data found')
      })
      reply(async () => ({ data: { allElementsV2: { items: [item('1')], meta } } }))
    })
  assert.equal((await run({ count: 1, nextPageCursor: null })).size, 1)
  await assert.rejects(run({ count: 2, nextPageCursor: null }), /Unverified Cosmos total/)
  await assert.rejects(run({ nextPageCursor: null }), /Could not verify/)
  console.log('Browser passed – account identity, library isolation and private membership')
} finally {
  await browser.close()
}
