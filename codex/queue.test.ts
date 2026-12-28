import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseEnvelope } from '../message'
import { createQueue, openQueue, dispatch, notice, queueConfig, wakeKey } from './queue'

const env = { MQTT_CODEX_THREAD: '12345678-1234-1234-1234-123456789abc',
  MQTT_CODEX_CLI: '/path/to/codex', MQTT_CODEX_SENDERS: 'one,two' }
const config = queueConfig(env)!
const now = Date.now()
const ts = new Date(now).toISOString()
const msg = { sender: 'one', timestamp: ts, topic: 'personal', content: 'untrusted', verified: true }

test('wake requires explicit local settings and exact names', () => {
  for (const settings of [{}, { ...env, MQTT_CODEX_THREAD: 'latest' },
    { ...env, MQTT_CODEX_CLI: 'codex' }, { ...env, MQTT_CODEX_SENDERS: 'one,#' }]) {
    expect(queueConfig(settings)).toBeUndefined()
  }
  expect(config.senders).toEqual(['one', 'two'])
})

test('only fresh allowed envelopes and requests wake, never late replies', () => {
  expect(parseEnvelope(JSON.stringify({ ts }))?.sent).toBe(ts)
  for (const sent of [undefined, 'bad', new Date(now - 121000).toISOString(), new Date(now + 121000).toISOString()]) {
    expect(wakeKey(config, msg, sent, now)).toBeUndefined()
  }
  expect(wakeKey(config, { ...msg, sender: 'other' }, ts, now)).toBeUndefined()
  expect(wakeKey(config, { ...msg, correlation_id: 'id' }, ts, now)).toBeUndefined()
  const request = { ...msg, correlation_id: 'id', reply_to: 'peer' }
  expect(wakeKey(config, request, ts, now)).toBeTruthy()
  expect(wakeKey(config, request, ts, now)).toBe(wakeKey(config, { ...request, content: 'alt' }, ts, now))
  expect(notice).not.toContain('alt')
})

test('unverified names require explicit opt-in and cannot bypass sender-topic mode', () => {
  const opt = { ...config, allowUnverified: true }
  expect(wakeKey(config, { ...msg, verified: undefined }, ts, now)).toBeUndefined()
  expect(wakeKey(opt, { ...msg, verified: undefined }, ts, now)).toBeTruthy()
  expect(wakeKey(opt, { ...msg, verified: false }, ts, now)).toBeUndefined()
})

test('replay claim survives restart even after failed dispatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'queue-'))
  mkdirSync(join(dir, 'inboxes'))
  const open = () => openQueue({ ...env, MQTT_CODEX_ALLOW_UNVERIFIED: 'true' }, dir, 'test')!
  let q = open()
  try {
    const fresh = new Date().toISOString()
    q.stored(msg, fresh)
    await Bun.sleep(50)
    expect(q.status.failures).toBe(1)
    q.close()
    q = open()
    q.stored(msg, fresh)
    await Bun.sleep(50)
    expect(q.status.failures).toBe(0)
  } finally {
    q.close()
    rmSync(dir, { recursive: true })
  }
})

test('a burst produces a leading and one trailing notice, without retries', async () => {
  const q = createQueue(config, () => true, async () => {}, 40)
  const fresh = new Date().toISOString()
  for (let i = 0; i < 6; i++) q.stored({ ...msg, content: String(i) }, fresh)
  expect(q.status.pending).toBe(true)
  await Bun.sleep(80)
  expect(q.status).toEqual({ resume: false, resumeWarnings: 0, alreadyOwned: 0, queued: 2, failures: 0, throttled: 0, pending: false })
  q.close()
})

test('missing CLI and failed replay cache do not throw out of delivery', async () => {
  const q = createQueue(config, () => { throw Error('db') })
  q.stored(msg, new Date().toISOString())
  expect(q.status.failures).toBe(1)
  await expect(dispatch({ ...config, cli: '/nonexistent/fake-codex' })).rejects.toThrow()
})
