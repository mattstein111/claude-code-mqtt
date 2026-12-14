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

export function openInbox(state: string, id: string, limits: Limits, personalTopic?: string) {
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

  // Mark catch-up rows so counts exclude older mail and reflect actual eviction.
  if (!db.query<{ name: string }, []>('PRAGMA table_info(messages)').all().some(row => row.name === 'batch')) {
    db.exec('ALTER TABLE messages ADD COLUMN batch TEXT')
  }
  function retained(batch: string) {
    expire()
    return db.query<{ n: number }, [string]>('SELECT count(*) AS n FROM messages WHERE batch=?').get(batch)!.n
  }
  function expire() {
    db.run('DELETE FROM messages WHERE received < ?', [Date.now() - limits.bufferMaxAge * 1000])
  }
  function trim(topic: string) {
    if (topic === personalTopic) return // protected even after restart or the next live message
    db.run(`DELETE FROM messages WHERE topic=? AND id <=
      (SELECT id FROM messages WHERE topic=? ORDER BY id DESC LIMIT 1 OFFSET ?)`,
    [topic, topic, limits.bufferMaxPerTopic])
  }
  let personalEvictions = 0
  function enforceLimit() {
    const excess = db.query<{ n: number }, []>('SELECT count(*) - 10000 AS n FROM messages').get()!.n
    if (excess <= 0) return 0
    // Expire the oldest non-personal rows first, even when personal mail is older.
    const removed = db.run(`DELETE FROM messages WHERE id IN
      (SELECT id FROM messages WHERE topic IS NOT ? ORDER BY id LIMIT ?)`,
    [personalTopic ?? null, excess]).changes
    if (removed === excess) return 0
    return db.run('DELETE FROM messages WHERE id IN (SELECT id FROM messages ORDER BY id LIMIT ?)',
      [excess - removed]).changes
  }
  const prune = db.transaction(() => {
    expire()
    for (const row of db.query<{topic: string}, []>('SELECT DISTINCT topic FROM messages').all()) trim(row.topic)
  })
  prune()
  const insert = db.transaction((msg: BufferedMessage, batch?: string) => {
    expire()
    db.run('INSERT INTO messages(topic,sender,received,body,batch) VALUES (?,?,?,?,?)',
      [msg.topic, msg.sender, Date.now(), JSON.stringify(msg), batch ?? null])
    trim(msg.topic)
    return enforceLimit()
  })
  function store(msg: BufferedMessage, batch?: string) {
    const lost = insert(msg, batch)
    personalEvictions += lost
    return lost
  }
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
  return { store, read, summary, remove, prune, retained, get personalEvictions() { return personalEvictions }, close: () => db.close() }
}

// An ordered QoS 1 echo marks the end of broker catch-up. Never open on a timer.
export class CatchUp {
  private marker: Buffer | undefined
  private count = 0
  subscriptionDenied = false
  warning?: string
  batch?: string

  begin(sender: string) {
    this.subscriptionDenied = false
    this.count = 0
    this.warning = undefined
    this.batch = randomUUID()
    this.marker = Buffer.from(JSON.stringify({ sender, sync: this.batch }))
    return this.marker
  }

  get pending() { return this.marker !== undefined }

  bufferOnly(packet: { dup: boolean, retain: boolean }) {
    return this.pending || packet.dup || packet.retain
  }

  finish(payload: Buffer, retained: boolean) {
    if (retained || !this.marker?.equals(payload)) return
    this.marker = undefined
    this.batch = undefined
    this.warning = undefined
    return this.count
  }

  denySubscription() {
    if (!this.pending || this.warning) return
    this.subscriptionDenied = true
    this.warning = 'Personal inbox subscription failed or QoS 1 was not granted. Check subscribe permissions. Other tools remain available. Retrying on reconnect.'
    return this.warning
  }

  warn(reasonCode?: number) {
    if (!this.pending || this.warning) return
    const refusal = reasonCode !== undefined && reasonCode >= 128
      ? ` Broker refused the sync publish (PUBACK ${reasonCode}).` : ''
    this.warning = 'Inbox sync not confirmed.' + refusal +
      ' Live inbox pushes are paused. Check that this session may subscribe to and publish on its own inbox.' +
      ' Messages that arrive in the meantime are stored. Call inbox to read them.'
    return this.warning
  }

  record() { if (this.pending) this.count++ }
}

export function catchUpNotice(arrived: number, stored: number) {
  return `Inbox catch-up: ${arrived} arrived, ${stored} stored, ${arrived - stored} dropped or already cleared. Call inbox to review.`
}

export function routeMessage(input: {
  muted: boolean, pending: boolean, backlog: boolean, pull: boolean, admitted: boolean, watched: boolean
}) {
  if (input.pending) return 'resolve'
  if (input.muted || !(input.admitted || input.watched)) return 'drop'
  if (input.backlog) return 'catch-up'
  if (input.pull || !input.admitted) return 'store'
  return 'push'
}
