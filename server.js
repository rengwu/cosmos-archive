import express from 'express'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { openStore, check, digest, secret } from './store.js'
import { pathFor } from './archive.js'
import { scheduler } from './jobs.js'
import { display } from './remote.js'

const equal = (a, b) =>
  typeof a === 'string' &&
  typeof b === 'string' &&
  timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)))
export function create(env, reader) {
  const origin = env.PUBLIC_URL
  check(
    origin && new URL(origin).origin === origin && /^https?:/.test(origin),
    'Set PUBLIC_URL without a trailing slash',
  )
  const proxy = env.AUTH_MODE === 'proxy'
  check(
    proxy ? env.PROXY_SECRET?.length >= 32 : env.ARCHIVE_PASSWORD?.length >= 12,
    'Configure ARCHIVE_PASSWORD (12+ characters) or proxy mode with PROXY_SECRET (32+ characters)',
  )
  const s = openStore(resolve(env.DATA_DIR || 'data'))
  const remote = env.REMOTE_BROWSER === '1' ? display() : null
  const jobs = scheduler(s, env, remote, reader)
  const app = express(),
    server = createServer(app)
  const publicDir = resolve(import.meta.dirname, 'public')
  const html = readFileSync(resolve(publicDir, 'index.html'), 'utf8')
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((m) => "'sha256-" + Buffer.from(digest(m[1]), 'hex').toString('base64') + "'")
    .join(' ')
  const sessions = new Map(),
    attempts = new Map()
  const cookie = 'cosmos_session'
  function issue(res) {
    const value = secret(),
      maxAge = 7 * 86400000
    sessions.set(digest(value), Date.now() + maxAge)
    res.cookie(cookie, value, {
      httpOnly: true,
      sameSite: 'strict',
      secure: origin.startsWith('https:'),
      maxAge,
    })
    return digest(value)
  }
  function session(req) {
    if (proxy) check(equal(req.headers['x-archive-proxy'], env.PROXY_SECRET), 'Unauthorized', 401)
    const value = req.headers.cookie
      ?.split(/; */)
      .find((c) => c.startsWith(cookie + '='))
      ?.split('=')[1]
    const key = digest(value || '')
    return sessions.get(key) > Date.now() ? key : null
  }
  app.disable('x-powered-by')
  app.use((req, res, next) => {
    res.set({
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self' " +
        scripts +
        "; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' " +
        origin.replace(/^http/, 'ws') +
        "; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    })
    if (req.headers.origin && req.headers.origin !== origin) return res.sendStatus(403)
    if (req.method === 'POST') {
      check(
        req.headers.origin === origin && req.is('application/json'),
        'Invalid origin or content type',
        403,
      )
    }
    next()
  })
  app.use(express.json({ limit: '64kb' }))
  app.get('/health', (_, res) => res.json({ ok: true }))
  app.use(express.static(publicDir))
  app.post('/api/login', (req, res) => {
    const now = Date.now()
    for (const [ip, row] of attempts) if (row.until <= now) attempts.delete(ip)
    const row = attempts.get(req.ip) || { until: now + 60000, n: 0 }
    attempts.set(req.ip, row)
    check(++row.n <= 12, 'Try again in a minute', 429)
    check(!proxy && equal(req.body?.password, env.ARCHIVE_PASSWORD), 'Invalid archive password', 401)
    attempts.delete(req.ip)
    for (const [id, t] of sessions) if (t <= now) sessions.delete(id)
    issue(res)
    res.json({})
  })
  app.use((req, res, next) => {
    if (req.headers.authorization) {
      const token = req.headers.authorization.match(/^Bearer (\S+)$/)?.[1]
      check(token && equal(digest(token), s.get('token')), 'Invalid token', 401)
      req.reader = true
    } else {
      req.sessionId = session(req) || (proxy ? issue(res) : null)
      check(req.sessionId, 'Please sign in', 401)
    }
    next()
  })
  app.get('/v1/changes', (req, res) => {
    check(req.reader, 'Read token required', 403)
    const cursor = Number(req.query.cursor || 0)
    check(
      Number.isSafeInteger(cursor) && cursor >= 0 && cursor <= s.get('sequence', 0),
      'Invalid cursor',
    )
    res.json(s.changes(cursor))
  })
  app.get('/api/items/:id/media/:index', (req, res) => {
    const { id, index } = req.params
    check(/^\d+$/.test(id) && /^\d+$/.test(index))
    const m = s.item(id)?.media[Number(index)]
    check(m && (!req.query.v || req.query.v === m.key), 'Unavailable', 404)
    const preview = req.query.preview === '1'
    res.type(preview ? 'image/jpeg' : m.mime).sendFile(pathFor(s, m.key, preview))
  })
  app.use((req, res, next) => {
    check(!req.reader, 'Read only', 403)
    next()
  })
  app.get('/api/state', (req, res) =>
    res.json({
      auth: proxy ? 'proxy' : 'password',
      connected: s.get('connected', false),
      expired: s.get('expired', false),
      busy: jobs.busy,
      remote: !!remote,
      ready: !!remote?.ready,
      last: s.get('last'),
      attempt: s.get('attempt'),
      message: s.get('message', ''),
      hours: s.get('hours', 6),
      webhook: !!env.WEBHOOK_URL,
      token: !!s.get('token'),
      collections: s.collections(),
      excluded: s.get('excluded', []),
      logs: s.get('logs', []),
      revision: s.get('revision', 0),
    }),
  )
  app.get('/api/library', (req, res) => res.json({ items: s.library() }))
  app.post('/api/logout', (req, res) => {
    sessions.delete(req.sessionId)
    jobs.cancel()
    res.clearCookie(cookie).json({})
  })
  app.post('/api/connect', (req, res) => {
    void jobs.start(true, req.sessionId)
    res.status(202).json({})
  })
  app.post('/api/cancel', (req, res) => {
    jobs.cancel()
    res.json({})
  })
  app.post('/api/sync', (req, res) => {
    void jobs.start()
    res.status(202).json({})
  })
  app.post('/api/settings', (req, res) => {
    check(!jobs.busy, 'Wait for sync to finish', 409)
    const { hours, excluded } = req.body
    const known = new Set([...s.collections().map((c) => c.id), ...s.get('excluded', [])])
    check(
      [0, 1, 6, 12, 24].includes(hours) &&
        Array.isArray(excluded) &&
        excluded.every((id) => known.has(id)),
    )
    s.transaction(() => {
      s.set('hours', hours)
      s.set('excluded', [...new Set(excluded)])
    })
    res.json({})
  })
  app.post('/api/token', (req, res) => {
    const token = req.body.revoke ? null : secret()
    s.set('token', token ? digest(token) : null)
    res.json({ token })
  })
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err)
    const status = err.status || 500
    res
      .status(status)
      .json({ error: status >= 500 ? 'Request failed' : err.code ? 'Unavailable' : err.message })
  })
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    try {
      check(req.url === '/browser' && req.headers.origin === origin && remote && jobs.busy === 'login')
      remote.attach(req, socket, head, session(req))
    } catch {
      socket.destroy()
    }
  })
  return { server, s, jobs }
}

if (import.meta.main) {
  process.umask(0o077)
  const env = process.env
  env.PUBLIC_URL ||= 'http://127.0.0.1:' + (env.PORT || 4326)
  const { server, s, jobs } = create(env)
  server.listen(Number(env.PORT || 4326), env.HOST || '127.0.0.1', () =>
    console.log('Cosmos Archive', env.PUBLIC_URL),
  )
  const timer = setInterval(jobs.tick, 30000)
  jobs.tick()
  async function stop() {
    clearInterval(timer)
    server.close()
    await jobs.close()
    s.db.close()
  }
  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, stop)
}
