import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'

export const digest = (value) => createHash('sha256').update(value).digest('hex')
export const secret = () => randomBytes(32).toString('base64url')
export function check(ok, message = 'Invalid request', status = 400) {
  if (!ok) throw Object.assign(new Error(message), { status })
}
export function openStore(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(dir + '/archive.sqlite')
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS config (name TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS items (
      id TEXT PRIMARY KEY, payload TEXT, revision INTEGER UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS collections (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, private INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS membership (
      collection TEXT REFERENCES collections(id), item TEXT REFERENCES items(id),
      PRIMARY KEY(collection,item));
  `)
  const one = (sql, ...args) => db.prepare(sql).get(...args)
  const all = (sql, ...args) => db.prepare(sql).all(...args)
  const run = (sql, ...args) => db.prepare(sql).run(...args)
  const get = (name, fallback = null) => {
    const row = one('SELECT value FROM config WHERE name=?', name)
    return row ? JSON.parse(row.value) : fallback
  }
  const set = (name, v) => run('INSERT OR REPLACE INTO config VALUES (?,?)', name, JSON.stringify(v))
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      fn()
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
  const item = (id) => JSON.parse(one('SELECT payload FROM items WHERE id=?', id)?.payload || 'null')
  const library = () =>
    all(
      "SELECT payload FROM items WHERE payload IS NOT NULL ORDER BY json_extract(payload,'$.savedAt') DESC,rowid",
    ).map((r) => JSON.parse(r.payload))
  const collections = () =>
    all(`SELECT c.*,count(m.item) AS count FROM collections c
    LEFT JOIN membership m ON c.id=m.collection GROUP BY c.id ORDER BY c.name COLLATE NOCASE`).map(
      (c) => ({ ...c, private: !!c.private }),
    )
  function changes(cursor) {
    const rows = all('SELECT * FROM items WHERE revision>? ORDER BY revision LIMIT 101', cursor)
    const items = rows
      .slice(0, 100)
      .map((r) => ({ id: r.id, removed: !r.payload, payload: JSON.parse(r.payload) }))
    const excluded = get('excluded', [])
    return {
      items,
      more: rows.length > 100,
      cursor: rows.at(items.length - 1)?.revision ?? cursor,
      archive: get('archive'),
      expired: get('expired', false),
      collections: collections().filter((c) => !excluded.includes(c.id)),
    }
  }
  if (!get('archive')) set('archive', secret())
  // Only publish a verified, fully downloaded snapshot. Tombstones keep offline clients in sync.
  function publish(account, groups, records) {
    check(account && (!get('account') || get('account') === account), 'Different Cosmos account')
    let added = 0,
      updated = 0,
      removed = 0
    transaction(() => {
      let revision = get('sequence', 0)
      const put = (id, payload) =>
        run(
          `INSERT INTO items VALUES(?,?,?)
        ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,revision=excluded.revision`,
          id,
          payload,
          ++revision,
        )
      const old = new Map(
        all('SELECT id,payload FROM items WHERE payload IS NOT NULL').map((r) => [r.id, r.payload]),
      )
      db.exec('DELETE FROM membership; DELETE FROM collections;')
      for (const c of groups) run('INSERT INTO collections VALUES(?,?,?)', c.id, c.name, +c.private)
      for (const p of records) {
        const payload = JSON.stringify(p)
        if (old.get(p.id) !== payload) {
          if (old.has(p.id)) updated++
          else added++
          put(p.id, payload)
        }
        old.delete(p.id)
        for (const c of p.collections) run('INSERT INTO membership VALUES(?,?)', c, p.id)
      }
      for (const id of old.keys()) {
        put(id, null)
        removed++
      }
      set('account', account)
      set('sequence', revision)
      set('revision', get('revision', 0) + 1)
      set('last', Date.now())
      set('expired', false)
    })
    return { added, updated, removed }
  }
  return { db, dir, get, set, transaction, item, library, collections, changes, publish }
}
