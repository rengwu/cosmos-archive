import { check } from './store.js'
import { readCosmos } from './cosmos.js'
import { archive } from './archive.js'

export function scheduler(s, env, remote, reader = readCosmos) {
  let busy = null,
    controller,
    task
  function log(message) {
    s.set('message', message)
    s.set('logs', [{ at: Date.now(), message }, ...s.get('logs', [])].slice(0, 15))
  }
  async function notify(message) {
    if (!env.WEBHOOK_URL) return
    try {
      const r = await fetch(env.WEBHOOK_URL, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        headers: { 'content-type': env.WEBHOOK_FORMAT === 'ntfy' ? 'text/plain' : 'application/json' },
        body: env.WEBHOOK_FORMAT === 'ntfy' ? message : JSON.stringify({ content: message }),
      })
      await r.body?.cancel()
      if (!r.ok) throw Error()
    } catch {
      log(message + ' · Webhook delivery failed')
    }
  }
  async function perform(login, owner) {
    const signal = controller.signal
    try {
      if (login) {
        if (remote) await remote.start(owner)
        await reader(s.dir, true, async () => remote?.stop(), signal)
        signal.throwIfAborted()
        busy = 'sync'
        s.set('connected', true)
      }
      s.set('attempt', Date.now())
      const read = () => reader(s.dir, false, null, signal)
      const snapshot = await read()
      signal.throwIfAborted()
      // Verify a shrinking library in a second independent browser before dropping files.
      if (s.library().some((p) => !snapshot.library.has(p.id))) {
        const confirm = await read()
        check(
          confirm.complete &&
            confirm.account === snapshot.account &&
            confirm.library.size === snapshot.library.size &&
            [...snapshot.library.keys()].every((id) => confirm.library.has(id)),
          'Cosmos changed during sync. Retry later',
        )
      }
      signal.throwIfAborted()
      const { added, updated, removed } = await archive(s, snapshot)
      log(added + ' added · ' + updated + ' updated · ' + removed + ' removed')
    } catch (e) {
      if (signal.aborted) log('Cancelled')
      else if (e.expired) {
        const first = !s.get('expired')
        s.set('expired', true)
        const message = 'Cosmos session expired. Reconnect in Cosmos Archive.'
        log(message)
        if (first) await notify(message)
      } else {
        const msg =
          e.status === 400
            ? e.message
            : busy === 'login'
              ? 'Could not complete sign-in'
              : 'Sync failed. Check Cosmos and retry'
        log(msg)
        console.error(
          'Cosmos Archive',
          e.name,
          msg,
          e.stack
            ?.split('\n')
            .find((l) => l.includes('file:'))
            ?.trim()
            .split('/')
            .pop() || '',
        )
      }
    } finally {
      remote?.stop()
      busy = null
    }
  }
  function start(login = false, owner) {
    check(!busy, 'Already working', 409)
    check(login || (s.get('connected') && !s.get('expired')), 'Connect Cosmos first', 409)
    busy = login ? 'login' : 'sync'
    controller = new AbortController()
    task = perform(login, owner)
    return task
  }
  function tick() {
    const hours = s.get('hours', 6)
    if (
      !busy &&
      s.get('connected') &&
      !s.get('expired') &&
      hours &&
      Date.now() - s.get('attempt', 0) >= hours * 3600000
    )
      void start()
  }
  return {
    get busy() {
      return busy
    },
    start,
    tick,
    cancel() {
      if (busy === 'login') controller.abort()
    },
    async close() {
      controller?.abort()
      await task
    },
  }
}
