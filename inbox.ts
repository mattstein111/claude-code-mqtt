import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { BufferedMessage } from './message'

interface Limits { bufferMaxAge: number, bufferMaxPerTopic: number }

export function inboxId(broker: string, topic: string) {
  const url = new URL(broker)
  // Exclude credentials so rotating a password doesn't orphan the session.
  const identity = JSON.stringify([url.protocol, url.host, url.pathname, topic])
  return 'inbox-' + createHash('sha256').update(identity).digest('hex').slice(0, 17)
}

export function openInbox(state: string, id: string, limits: Limits) {
  const dir = join(state, 'inboxes')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const path = join(dir, id + '.sqlite')
  const db = new Database(path)
  chmodSync(path, 0o600)
  db.exec(`PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY, topic TEXT NOT NULL, sender TEXT NOT NULL,
      received INTEGER NOT NULL, body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS by_topic ON messages(topic, id);
    CREATE INDEX IF NOT EXISTS by_time ON messages(received);`)

  function expire() {
    db.run('DELETE FROM messages WHERE received < ?', [Date.now() - limits.bufferMaxAge * 1000])
  }
  function trim(topic: string) {
    db.run(`DELETE FROM messages WHERE topic=? AND id <=
      (SELECT id FROM messages WHERE topic=? ORDER BY id DESC LIMIT 1 OFFSET ?)`,
    [topic, topic, limits.bufferMaxPerTopic])
  }
  const prune = db.transaction(() => {
    expire()
    for (const row of db.query<{topic: string}, []>('SELECT DISTINCT topic FROM messages').all()) trim(row.topic)
  })
  prune()
  const store = db.transaction((msg: BufferedMessage) => {
    expire()
    db.run('INSERT INTO messages(topic,sender,received,body) VALUES (?,?,?,?)',
      [msg.topic, msg.sender, Date.now(), JSON.stringify(msg)])
    trim(msg.topic)
    // Bound total rows even when a wildcard matches many different topics.
    db.run('DELETE FROM messages WHERE id <= (SELECT id FROM messages ORDER BY id DESC LIMIT 1 OFFSET 10000)')
  })
  const read = db.transaction((topic: string, clear: boolean): BufferedMessage[] => {
    expire()
    const rows = db.query<{body: string}, [string]>('SELECT body FROM messages WHERE topic=? ORDER BY id').all(topic)
    const messages = rows.map(row => JSON.parse(row.body))
    if (clear) db.run('DELETE FROM messages WHERE topic=?', [topic])
    return messages
  })
  function summary() {
    expire()
    const result = new Map<string, { count: number, senders: string[] }>()
    const rows = db.query<{topic: string, sender: string, n: number}, []>(
      'SELECT topic, sender, count(*) AS n FROM messages GROUP BY topic, sender').all()
    for (const { topic, sender, n } of rows) {
      const entry = result.get(topic) ?? { count: 0, senders: [] }
      entry.count += n
      entry.senders.push(sender)
      result.set(topic, entry)
    }
    return result
  }
  const remove = db.transaction((matches: (sender: string, topic: string) => boolean) => {
    for (const {topic, sender} of db.query<{topic: string, sender: string}, []>(
      'SELECT DISTINCT topic,sender FROM messages').all()) {
      if (matches(sender, topic)) db.run('DELETE FROM messages WHERE sender=? AND topic=?', [sender, topic])
    }
  })
  return { store, read, summary, remove, prune, close: () => db.close() }
}

// An ordered QoS 1 echo marks the end of broker catch-up. Never open on a timer.
export class CatchUp {
  private marker: Buffer | undefined
  private count = 0

  begin(sender: string) {
    this.count = 0
    this.marker = Buffer.from(JSON.stringify({ sender, sync: randomUUID() }))
    return this.marker
  }

  get pending() { return this.marker !== undefined }

  bufferOnly(packet: { dup: boolean, retain: boolean }) {
    return this.pending || packet.dup || packet.retain
  }

  finish(payload: Buffer, retained: boolean) {
    if (retained || !this.marker?.equals(payload)) return
    this.marker = undefined
    return this.count
  }

  record() { this.count++ }
}
