import { Database } from 'bun:sqlite'
import { expect, test, setSystemTime } from 'bun:test'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CatchUp, catchUpNotice, inboxId, openInbox, routeMessage } from './inbox'

function withInbox(run: (state: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'mqtt-test-'))
  try { run(dir) } finally { rmSync(dir, { recursive: true }) }
}

const limits = { bufferMaxAge: 60, bufferMaxPerTopic: 2 }
const msg = { sender: 'peer', topic: 'personal', content: 'hello', timestamp: 'now',
  correlation_id: 'req-1', reply_to: 'other/inbox' }

test('stable ID scopes storage and broker queues by broker, prefix and session', () => {
  const id = inboxId('mqtt://example.invalid', 'a/sessions/b/inbox')
  expect(inboxId('mqtt://user:pass@example.invalid', 'a/sessions/b/inbox')).toBe(id)
  expect(inboxId('mqtt://other.invalid', 'a/sessions/b/inbox')).not.toBe(id)
  expect(inboxId('mqtt://example.invalid', 'b/sessions/b/inbox')).not.toBe(id)
  expect(inboxId('mqtt://example.invalid', 'a/sessions/c/inbox')).not.toBe(id)
})

test('private durable records preserve reply fields and clear only the returned topic', () => withInbox(state => {
  const original = openInbox(state, 'a', limits)
  original.store(msg)
  original.store({ ...msg, topic: 'watch' })
  original.close()
  expect(statSync(join(state, 'inboxes')).mode & 0o777).toBe(0o700)
  expect(statSync(join(state, 'inboxes/a.sqlite')).mode & 0o777).toBe(0o600)
  const reopened = openInbox(state, 'a', limits)
  expect(reopened.read('personal', false)).toEqual([msg])
  expect(reopened.read('personal', true)).toEqual([msg])
  expect(reopened.read('personal', false)).toEqual([])
  expect(reopened.summary().get('watch')).toEqual({ count: 1, senders: ['peer'] })
  reopened.close()
}))

test('topic eviction, unwatch filtering and expiry apply across restarts', () => withInbox(state => {
  const now = Date.now()
  try {
    const box = openInbox(state, 'a', limits)
    box.store(msg)
    box.store({ ...msg, sender: 'next' })
    box.store({ ...msg, sender: 'last' })
    expect(box.summary().get('personal')?.count).toBe(2)
    box.remove(sender => sender === 'next')
    expect(box.read('personal', false)).toEqual([{ ...msg, sender: 'last' }])
    box.close()
    setSystemTime(new Date(now + 120000))
    const reopened = openInbox(state, 'a', limits)
    expect(reopened.summary().size).toBe(0)
    reopened.close()
  } finally { setSystemTime() }
}))

test('only the current non-retained sync echo releases live delivery, once per connection', () => {
  const gate = new CatchUp()
  const live = { dup: false, retain: false }
  const stale = gate.begin('test')
  const marker = gate.begin('test')
  expect(gate.finish(stale, false)).toBeUndefined()
  expect(gate.finish(marker, true)).toBeUndefined()
  for (let i = 0; i < 240; i++) {
    expect(gate.bufferOnly(live)).toBe(true)
    gate.record()
  }
  expect(gate.finish(marker, false)).toBe(240)
  expect(gate.finish(marker, false)).toBeUndefined()
  expect(gate.bufferOnly(live)).toBe(false)
  expect(gate.bufferOnly({ ...live, dup: true })).toBe(true)
  expect(gate.bufferOnly({ ...live, retain: true })).toBe(true)
  const next = gate.begin('test')
  expect(gate.bufferOnly(live)).toBe(true)
  expect(gate.finish(next, false)).toBe(0)
})

test('routing keeps backlog out of chat, including admitted messages, and resolves pending requests', () => {
  const base = { muted: false, admitted: true, watched: false, backlog: true, pull: false, pending: false }
  for (const pull of [false, true]) {
    const input = { ...base, pull }
    expect(routeMessage(input)).toBe('catch-up')
    expect(routeMessage({ ...input, pending: true })).toBe('resolve')
    expect(routeMessage({ ...input, muted: true })).toBe('drop')
    expect(routeMessage({ ...input, admitted: false })).toBe('drop')
    expect(routeMessage({ ...input, admitted: false, watched: true })).toBe('catch-up')
    const live = { ...input, backlog: false }
    expect(routeMessage(live)).toBe(pull ? 'store' : 'push')
    expect(routeMessage({ ...live, admitted: false, watched: true })).toBe('store')
    expect(routeMessage({ ...live, muted: true })).toBe('drop')
    expect(routeMessage({ ...live, admitted: false })).toBe('drop')
  }
})

test('default 50-row topic trim never discards a 120-message personal catch-up', () => withInbox(state => {
  const config = { bufferMaxAge: 3600, bufferMaxPerTopic: 50 }
  const box = openInbox(state, 'a', config, msg.topic)
  box.store(msg)
  for (let i = 0; i < 120; i++) {
    box.store({ ...msg, content: String(i) }, 'burst')
    box.store({ ...msg, topic: 'sensor' })
  }
  expect(box.retained('burst')).toBe(120)
  expect(box.read('sensor', false)).toHaveLength(50)
  expect(catchUpNotice(120, box.retained('burst'))).toContain('120 arrived, 120 stored, 0 dropped')
  box.close()
  const reopened = openInbox(state, 'a', config, msg.topic)
  reopened.store(msg)
  expect(reopened.read(msg.topic, false)).toHaveLength(122)
  expect(reopened.retained('burst')).toBe(120)
  reopened.read(msg.topic, true)
  expect(catchUpNotice(120, reopened.retained('burst'))).toContain('0 stored, 120 dropped or already cleared')
  reopened.close()
}))

test('stalled sync warns once, stays closed and recovers on the current marker', () => {
  const gate = new CatchUp()
  const marker = gate.begin('fixture')
  expect(gate.warn()).toContain('Inbox sync not confirmed')
  expect(gate.warning).toContain('subscribe to and publish')
  expect(gate.warn()).toBeUndefined()
  expect(gate.bufferOnly({ dup: false, retain: false })).toBe(true)
  expect(gate.finish(marker, false)).toBe(0)
  expect(gate.warning).toBeUndefined()
  expect(gate.warn()).toBeUndefined()
  gate.begin('fixture')
  expect(gate.warn(135)).toContain('PUBACK 135')
  expect(gate.warn()).toBeUndefined()
})

test('global eviction is reflected in the catch-up count, excluding older mail', () => withInbox(state => {
  const box = openInbox(state, 'a', limits, msg.topic)
  box.store(msg, 'previous')
  const seed = new Database(join(state, 'inboxes/a.sqlite'))
  seed.run(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<10000)
    INSERT INTO messages(topic,sender,received,body,batch)
    SELECT 'personal','peer',?,?,'burst' FROM seq`, [Date.now(), JSON.stringify(msg)])
  seed.close()
  box.store(msg, 'burst')
  expect(box.personalEvictions).toBe(2)
  expect(box.retained('previous')).toBe(0)
  expect(box.retained('burst')).toBe(10000)
  expect(catchUpNotice(10001, box.retained('burst'))).toContain('10000 stored, 1 dropped')
  box.close()
}))

test('watched traffic cannot evict personal mail even across a wide wildcard', () => withInbox(state => {
  const box = openInbox(state, 'a', { bufferMaxAge: 3600, bufferMaxPerTopic: 50 }, msg.topic)
  for (let i = 0; i < 5; i++) box.store(msg)
  const seed = new Database(join(state, 'inboxes/a.sqlite'))
  seed.run(`WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM seq WHERE n<14999)
    INSERT INTO messages(topic,sender,received,body)
    SELECT 'sensor/' || (n/50),'peer',?,? FROM seq`, [Date.now(), JSON.stringify(msg)])
  seed.close()
  box.store({ ...msg, topic: 'sensor/new' })
  const counts = box.summary()
  expect(counts.get(msg.topic)?.count).toBe(5)
  expect(counts.has('sensor/0')).toBe(false)
  expect(counts.get('sensor/299')?.count).toBe(50)
  expect([...counts.values()].reduce((n, item) => n + item.count, 0)).toBe(10000)
  expect(box.personalEvictions).toBe(0)
  box.close()
}))

test('subscription failure warns once and a new connection retries normally', () => {
  const gate = new CatchUp()
  gate.begin('test')
  expect(gate.denySubscription()).toContain('QoS 1')
  expect(gate.subscriptionDenied).toBe(true)
  expect(gate.denySubscription()).toBeUndefined()
  expect(gate.warn()).toBeUndefined()
  const marker = gate.begin('test')
  expect(gate.warning).toBeUndefined()
  expect(gate.subscriptionDenied).toBe(false)
  expect(gate.finish(marker, false)).toBe(0)
})
