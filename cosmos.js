import { chromium } from 'playwright'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { complete, idOf } from './archive.js'
import { check } from './store.js'

const origin = 'https://www.cosmos.so'
const expired = () => Object.assign(new Error('Cosmos session expired'), { expired: true })
const pick = (page, name) => page.getByRole('menuitem', { name }).first()
async function locateMenu(page, interactive) {
  const deadline = Date.now() + (interactive ? 600000 : 22000)
  while (!page.isClosed() && Date.now() < deadline) {
    await wait(750)
    const u = new URL(page.url())
    if (u.origin !== origin || /login|signup|oauth|onboard|reset/.test(u.pathname)) {
      if (!interactive && u.origin === origin && /login|signup/.test(u.pathname)) throw expired()
      continue
    }
    const button = page.getByRole('button', { name: 'Menu', exact: true }).first()
    if (await button.isVisible()) {
      await button.click()
      const all = pick(page, /All elements/i)
      if (
        await all.waitFor({ timeout: 3500 }).then(
          () => true,
          () => false,
        )
      )
        return all
      await page.keyboard.press('Escape')
    }
    if (
      !interactive &&
      (await page
        .getByText(/^(log in|sign in|sign up)$/i)
        .first()
        .isVisible())
    )
      throw expired()
  }
  throw new Error('Could not open Cosmos library')
}
async function go(page, url) {
  const r = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 35000 })
  if (r?.status() === 401) throw expired()
  check(r?.ok(), 'Cosmos unavailable')
}

// Capture only the requested list during its own navigation. Home and related feeds
// can complete later than a click and must never enter the membership set.
export async function traverse(page, field, open, expected, allowEmpty = false, inspect = () => {}) {
  const pages = []
  let failure,
    missingBody = false,
    chain = Promise.resolve()
  const listen = (r) => {
    if (
      new URL(r.url()).hostname !== 'api.cosmos.so' ||
      !['fetch', 'xhr'].includes(r.request().resourceType())
    )
      return
    // Start reading immediately. Chromium can discard responses during navigation.
    // Process the results in arrival order, even when a later body resolves first.
    const result = r.ok()
      ? r.json().then(
          (body) => ({ body }),
          (error) => ({ error }),
        )
      : null
    chain = chain
      .then(async () => {
        if (r.status() === 401) throw expired()
        check(r.ok(), 'Cosmos request failed')
        const { body, error } = await result
        if (error) {
          if (!error.message.includes('Network.getResponseBody')) throw error
          missingBody = true
          return
        }
        for (const part of [].concat(body)) {
          if (part?.errors?.length) throw new Error('Cosmos response contained errors')
          const data = part?.data
          if (data) inspect(data)
          if (!data || !Object.hasOwn(data, field)) continue
          const list = data[field]
          // The account menu issues a count-only query under the same field as
          // the library. It may finish after navigation, before the first page.
          if (
            list?.meta &&
            !Object.hasOwn(list, 'items') &&
            !Object.hasOwn(list.meta, 'nextPageCursor')
          ) {
            const count = list.meta.count
            check(Number.isSafeInteger(count) && count >= 0, 'Invalid Cosmos count')
            check(expected == null || expected === count, 'Cosmos count changed')
            expected = count
          } else pages.push(list)
        }
      })
      .catch((e) => {
        failure = e
      })
  }
  page.on('response', listen)
  try {
    await open()
    let last = -1,
      stalled = 0
    await page.mouse.move(565, 485)
    while (stalled < 25 && pages.length <= 5000) {
      await wait(450)
      await chain
      if (failure) throw failure
      if (pages.length && !pages.at(-1)?.meta?.nextPageCursor) {
        await wait(250)
        await chain
        if (failure) throw failure
        // A discarded response may be unrelated, but we can only proceed if the
        // requested list independently proves its total and reaches its end.
        check(
          !missingBody || expected != null || pages.some((p) => p?.meta?.count != null),
          'Could not verify the full Cosmos list',
        )
        return complete(pages, expected, allowEmpty)
      }
      stalled = last === pages.length ? stalled + 1 : 0
      last = pages.length
      await page.mouse.wheel(0, 2150)
    }
    throw new Error('Incomplete Cosmos pagination')
  } finally {
    page.off('response', listen)
  }
}

export async function members(context, group) {
  const owner = group.owner?.username
  check(
    /^[\w.-]+$/.test(owner || '') && /^[\w.-]+$/.test(group.slug || ''),
    'Unknown collection address',
  )
  const target = '/' + owner + '/' + group.slug
  const page = await context.newPage()
  try {
    await go(page, origin + '/' + owner + '/collections')
    const link = page.locator('a[href$="' + target + '"]').first()
    for (let n = 0; n < 100 && !(await link.isVisible()); n++) {
      await page.waitForTimeout(300)
      if (n > 4) await page.mouse.wheel(0, 1800)
    }
    let identity
    const rows = await traverse(
      page,
      'clusterConnections',
      async () => {
        await link.click()
        await page.waitForURL((u) => u.origin === origin && u.pathname.replace(/\/$/, '') === target)
      },
      group.numberOfElements,
      true,
      (data) => {
        if (data.cluster) identity = idOf(data.cluster.id)
      },
    )
    check(identity === idOf(group.id), 'Collection identity changed')
    return new Set(rows.keys())
  } finally {
    await page.close()
  }
}
export async function collections(context, username) {
  check(/^[\w.-]+$/.test(username || ''), 'Cannot identify Cosmos profile')
  const page = await context.newPage()
  try {
    const rows = await traverse(
      page,
      'userClusters',
      async () => {
        await go(page, origin + '/' + username)
        await page
          .getByRole('tab', { name: /Collections/i })
          .first()
          .click()
      },
      null,
      true,
    )
    const groups = [],
      visited = new Set()
    async function read(group) {
      const id = idOf(group.id)
      if (visited.has(id) || group.isPublicElementsCluster) return
      visited.add(id)
      check(
        typeof group.name === 'string' && typeof group.isPrivate === 'boolean',
        'Incomplete collection',
      )
      const ids = group.numberOfElements === 0 ? new Set() : await members(context, group)
      groups.push({ id, name: group.name, private: group.isPrivate, members: ids })
      if (group.subClusters?.items) {
        const { items, meta } = group.subClusters
        check(meta?.count === items.length, 'Incomplete nested collections')
        const nested = complete([{ items, meta: { nextPageCursor: null, ...meta } }], null, true)
        for (const child of nested.values()) await read(child)
      }
    }
    for (const group of rows.values()) await read(group)
    return groups
  } finally {
    await page.close()
  }
}

export async function scan(context, page, all) {
  all ||= await locateMenu(page, false)
  const count = (await all.innerText()).match(/([0-9][0-9,]*)\s*$/)
  const expected = count ? Number(count[0].replaceAll(',', '')) : null
  const library = await traverse(
    page,
    'allElementsV2',
    async () => {
      await all.click()
      await page.getByRole('heading', { name: 'All elements', exact: true }).waitFor()
    },
    expected,
    true,
  )
  const location = new URL(page.url())
  const username = location.pathname.match(/^\/([\w.-]+)\/elements\/?$/)?.[1]
  check(location.origin === origin && username, 'Cannot confirm the library owner')
  const groups = await collections(context, username)
  return { account: username, library, groups, complete: true }
}

export async function readCosmos(dir, interactive, onSignedIn, signal) {
  const context = await chromium.launchPersistentContext(join(dir, 'profile'), {
    channel: 'chromium',
    headless: !interactive,
    acceptDownloads: false,
    locale: 'en-US',
    viewport: { width: 1120, height: 760 },
    args: interactive ? ['--window-size=1152,850'] : [],
  })
  const stop = () => void context.close().catch(() => {})
  signal.addEventListener('abort', stop, { once: true })
  try {
    signal.throwIfAborted()
    context.setDefaultTimeout(12000)
    const page = context.pages()[0] || (await context.newPage())
    await go(page, origin + (interactive ? '/login' : '/'))
    const all = await locateMenu(page, interactive)
    if (interactive) {
      await onSignedIn()
      return
    }
    return await scan(context, page, all)
  } finally {
    signal.removeEventListener('abort', stop)
    await context.close().catch(() => {})
  }
}
