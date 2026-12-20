import { create } from '../server.js'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
const origin = 'http://127.0.0.1:39281'
const password = 'test-password'
const { server, s, jobs } = create(
  { PUBLIC_URL: origin, ARCHIVE_PASSWORD: password, DATA_DIR: '/tmp/display-test', REMOTE_BROWSER: '1' },
  async (dir, login, done, signal) =>
    new Promise((resolve) => signal.addEventListener('abort', resolve)),
)
server.listen(39281, '127.0.0.1')
await once(server, 'listening')
const post = (name, cookie = '') =>
  fetch(origin + '/api/' + name, {
    method: 'POST',
    headers: { origin, cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  })
try {
  const cookie = (await post('login')).headers.get('set-cookie').split(';')[0]
  assert.equal((await post('connect', cookie)).status, 202)
  for (let i = 0; i < 50; i++) {
    const state = await (await fetch(origin + '/api/state', { headers: { cookie } })).json()
    if (state.ready) break
    assert.equal(state.busy, 'login')
    await new Promise((r) => setTimeout(r, 150))
  }
  const open = (cookie) =>
    new WebSocket(origin.replace('http', 'ws') + '/browser', {
      origin,
      headers: { cookie },
      handshakeTimeout: 4000,
    })
  await assert.rejects(once(open(''), 'open'))
  const ws = open(cookie)
  const [data] = await once(ws, 'message', { signal: AbortSignal.timeout(5000) })
  assert.match(data.toString(), /^RFB /)
  ws.terminate()
  await post('cancel', cookie)
} finally {
  await jobs.close()
  server.close()
  s.db.close()
}
