import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { create } from '../server.js'
import { secret } from '../store.js'

async function service(t, options = {}) {
  const env = {
    DATA_DIR: mkdtempSync(tmpdir() + '/cosmos-auth-'),
    PUBLIC_URL: 'http://localhost',
    ARCHIVE_PASSWORD: secret(),
    ...options,
  }
  const { s, jobs, server } = create(env)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.close()
    await jobs.close()
    s.db.close()
    rmSync(env.DATA_DIR, { recursive: true, force: true })
  })
  const base = 'http://127.0.0.1:' + server.address().port
  const get = (path, headers = {}) => fetch(base + path, { headers })
  const post = (path, body, headers = {}) =>
    fetch(base + '/api/' + path, {
      method: 'POST',
      headers: { origin: env.PUBLIC_URL, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
  return { get, post, env, s }
}
test('password, CSRF, settings, feed scope, token rotation, logout', async (t) => {
  const { get, post, env } = await service(t)
  assert.equal((await get('/api/state')).status, 401)
  assert.equal((await post('login', { password: 'bad' })).status, 401)
  const auth = await post('login', { password: env.ARCHIVE_PASSWORD })
  const cookie = auth.headers.get('set-cookie').split(';')[0]
  assert.equal((await get('/api/state', { cookie })).status, 200)
  assert.equal(
    (await post('settings', { hours: 0, excluded: [] }, { cookie, origin: 'https://untrusted.example' }))
      .status,
    403,
  )
  assert.equal((await post('settings', { hours: 0, excluded: [] }, { cookie })).status, 200)
  assert.equal((await (await get('/api/state', { cookie })).json()).hours, 0)
  assert.equal((await post('settings', { hours: 20, excluded: [] }, { cookie })).status, 400)
  const { token } = await (await post('token', { revoke: false }, { cookie })).json()
  const bearer = { authorization: 'Bearer ' + token }
  assert.equal((await get('/v1/changes', bearer)).status, 200)
  assert.equal((await get('/api/state', bearer)).status, 403)
  assert.equal((await post('connect', {}, bearer)).status, 403)
  await post('token', { revoke: true }, { cookie })
  assert.equal((await get('/v1/changes', bearer)).status, 401)
  await post('logout', {}, { cookie })
  assert.equal((await get('/api/library', { cookie })).status, 401)
})
test('reverse proxy must authenticate each request even when a session cookie is present', async (t) => {
  const proxy = secret()
  const { get } = await service(t, { AUTH_MODE: 'proxy', PROXY_SECRET: proxy })
  const r = await get('/api/state', { 'x-archive-proxy': proxy })
  assert.equal(r.status, 200)
  const cookie = r.headers.get('set-cookie').split(';')[0]
  assert.equal((await get('/api/state', { cookie })).status, 401)
})
