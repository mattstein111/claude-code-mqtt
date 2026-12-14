import { expect, test, setSystemTime } from 'bun:test'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CatchUp, inboxId, openInbox } from './inbox'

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
