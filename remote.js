import { spawn } from 'node:child_process'
import { connect } from 'node:net'
import { WebSocketServer, createWebSocketStream } from 'ws'
import { once } from 'node:events'
import { check } from './store.js'

// Only the authenticated session that opened the temporary display can attach.
// The RFB listener never binds to the container's network interface.
export function display() {
  const sockets = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: 1024 * 1024,
  })
  let proc,
    owner,
    ready = false
  function stop() {
    ready = false
    owner = null
    for (const ws of sockets.clients) ws.terminate()
    proc?.kill()
    proc = null
  }
  async function start(session) {
    owner = session
    const child = spawn(
      'x11vnc',
      [
        '-display',
        process.env.DISPLAY,
        '-localhost',
        '-no6',
        '-rfbport',
        '5902',
        '-nopw',
        '-forever',
        '-noclipboard',
        '-noxdamage',
        '-quiet',
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    )
    proc = child
    child.on('exit', () => {
      if (proc === child) stop()
    })
    const timeout = setTimeout(() => child.kill(), 10000)
    try {
      const [line] = await Promise.race([once(child.stdout, 'data'), once(child, 'exit')])
      check(line?.toString().includes('PORT=5902') && child === proc, 'Temporary display unavailable')
      ready = true
    } finally {
      clearTimeout(timeout)
    }
  }
  function attach(req, socket, head, session) {
    check(ready && owner === session && !sockets.clients.size, 'Display unavailable', 403)
    sockets.handleUpgrade(req, socket, head, (ws) => {
      const vnc = connect(5902, '127.0.0.1')
      const stream = createWebSocketStream(ws)
      const close = () => {
        vnc.destroy()
        ws.terminate()
      }
      vnc.on('error', close).on('close', close)
      stream.on('error', close).on('close', close)
      stream.pipe(vnc).pipe(stream)
    })
  }
  return {
    start,
    stop,
    attach,
    get ready() {
      return ready
    },
  }
}
