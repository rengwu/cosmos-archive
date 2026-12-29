import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, readdirSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { check, digest } from './store.js'

export function idOf(v) {
  check(
    (typeof v === 'string' || Number.isSafeInteger(v)) && /^\d{1,40}$/.test(v),
    'Invalid Cosmos identifier',
  )
  return String(v)
}
export function complete(pages, expected, allowEmpty = false) {
  const rows = new Map(),
    cursors = new Set()
  check(pages.length, 'Missing Cosmos response')
  for (const [i, page] of pages.entries()) {
    const { items, meta } = page
    check(
      Array.isArray(items) && meta && Object.hasOwn(meta, 'nextPageCursor'),
      'Incomplete Cosmos response',
    )
    const cursor = meta.nextPageCursor
    check(
      (cursor === null || (typeof cursor === 'string' && cursor.length > 0)) &&
        !!cursor === i < pages.length - 1 &&
        !cursors.has(cursor),
      'Unfinished or repeated Cosmos page',
    )
    cursors.add(cursor)
    if (meta.count != null) {
      check(
        Number.isSafeInteger(meta.count) && (expected == null || expected === meta.count),
        'Cosmos count changed',
      )
      expected = meta.count
    }
    for (const row of items) {
      const id = idOf((row?.element || row)?.id)
      check(!rows.has(id), 'Repeated Cosmos element')
      rows.set(id, row)
    }
  }
  check(
    (expected == null || expected === rows.size) && (rows.size || (allowEmpty && expected === 0)),
    'Unverified Cosmos total',
  )
  return rows
}
const safeLink = (s) => {
  try {
    const u = new URL(s)
    return ['http:', 'https:'].includes(u.protocol) ? u.href : ''
  } catch {
    return ''
  }
}
function assetURL(s) {
  const u = new URL(s)
  check(
    u.protocol === 'https:' &&
      !u.username &&
      !u.password &&
      !u.port &&
      ['cdn.cosmos.so', 'video.cosmos.so', 'images.cosmos.so'].includes(u.hostname),
    'Unsupported Cosmos media host',
  )
  return u
}
async function download(url, file, max) {
  const response = await fetch(assetURL(url), { redirect: 'error', signal: AbortSignal.timeout(180000) })
  check(response.status === 200 && response.body, 'Media unavailable')
  let size = 0
  async function* chunks() {
    for await (const chunk of response.body) {
      size += chunk.length
      check(size <= max, 'Media size limit exceeded')
      yield chunk
    }
  }
  try {
    await pipeline(chunks(), createWriteStream(file + '.part', { mode: 0o600 }))
    check(size, 'Empty media')
    renameSync(file + '.part', file)
    return response.headers.get('content-type')?.split(';')[0]
  } finally {
    rmSync(file + '.part', { force: true })
  }
}
export function pathFor(s, key, preview = false) {
  check(/^[a-f0-9]{64}$/.test(key), 'Invalid file')
  return join(s.dir, 'media', key + (preview ? '.jpg' : ''))
}
export async function cache(s, m, prior) {
  const u = assetURL(m.url)
  const key = digest(u.origin + u.pathname + ':' + (m.mediaId || ''))
  const file = pathFor(s, key),
    thumb = pathFor(s, key, true)
  if (prior?.key === key && existsSync(file) && existsSync(thumb)) return prior
  const video = m.__typename === 'Video'
  const mime = await download(u, file, video ? 2 ** 30 : 150 * 1024 ** 2)
  try {
    const input = video ? file + '.poster' : file
    if (video) {
      check(['video/mp4', 'video/webm'].includes(mime), 'Unsupported video type')
      await download(m.thumbnail?.url || m.thumbnail, input, 30 * 1024 ** 2)
    }
    const img = sharp(input, { limitInputPixels: 150000000 })
    const info = await img.metadata()
    check(
      ['jpeg', 'png', 'gif', 'webp', 'avif', 'heif', 'tiff'].includes(info.format),
      'Unsupported image type',
    )
    await img
      .rotate()
      .resize(960, 960, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 84 })
      .toFile(thumb + '.part')
    renameSync(thumb + '.part', thumb)
    return {
      key,
      type: video ? 'video' : 'image',
      mime: video ? mime : 'image/' + (info.format === 'heif' ? 'avif' : info.format),
      width: m.width || info.width,
      height: m.height || info.height,
      preview: true,
      original: true,
    }
  } finally {
    rmSync(file + '.poster', { force: true })
    rmSync(thumb + '.part', { force: true })
  }
}
export async function archive(s, snapshot, saveMedia = cache) {
  const { account, groups, library } = snapshot
  check(
    snapshot.complete === true && account && (!s.get('account') || s.get('account') === account),
    'Unverified Cosmos account or library',
  )
  const excluded = new Set(s.get('excluded', []))
  const membership = new Map()
  for (const group of groups) {
    for (const id of group.members) {
      if (!membership.has(id)) membership.set(id, [])
      membership.get(id).push(group)
    }
  }
  const mediaDir = join(s.dir, 'media')
  mkdirSync(mediaDir, { recursive: true })
  const records = [],
    keep = new Set(),
    now = new Date().toISOString()
  for (const [id, row] of library) {
    const e = row.element || row
    check(id === idOf(e.id), 'Invalid Cosmos element')
    const all = membership.get(id) || []
    const selected = all.filter((c) => !excluded.has(c.id)).sort((a, b) => a.id.localeCompare(b.id))
    if (all.length && !selected.length) continue
    const old = s.item(id)
    // Cosmos sends { text } with names wrapped in <n> tags. Older responses used a plain string.
    const generated = e.generatedCaption?.text ?? e.generatedCaption
    const caption = typeof generated === 'string' ? generated.replace(/<\/?n>/g, '') : ''
    const title = String(
      e.title || e.source?.title || caption.split(/(?<=\.)\s/)[0] || 'Cosmos save ' + id,
    ).slice(0, 150)
    const media = [],
      seen = new Set()
    for (const m of [e.media, e.multipleMedia, e.secondaryMedia].flat().filter(Boolean)) {
      check(m.url, 'Incomplete attachment')
      if (seen.has(m.mediaId || m.url)) continue
      seen.add(m.mediaId || m.url)
      const asset = await saveMedia(s, m, old?.media[media.length])
      keep.add(asset.key)
      media.push({ ...asset, alt: caption || title })
    }
    check(media.length || e.source?.url, 'Missing Cosmos media')
    records.push({
      id,
      title,
      text: caption,
      url: 'https://www.cosmos.so/e/' + id,
      link: safeLink(e.source?.url),
      savedAt: old?.savedAt || now,
      collections: selected.map((c) => c.id),
      tags: selected.map((c) => c.name),
      kinds: ['save'],
      media,
    })
  }
  const result = s.publish(account, groups, records)
  for (const name of readdirSync(mediaDir)) {
    if (/^[a-f0-9]{64}(\.jpg)?$/.test(name) && !keep.has(name.slice(0, 64)))
      rmSync(join(mediaDir, name), { force: true })
  }
  return result
}
