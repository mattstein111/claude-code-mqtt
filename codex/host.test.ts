import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { claim } from './host'
import { queueConfig, createQueue } from './queue'

test('only one local listener per inbox, independent names and clean takeover', () => {
  const state = mkdtempSync('/tmp/owner-')
  try {
    const lock = claim(state, 'first')
    expect(() => claim(state, 'first')).toThrow()
    claim(state, 'second').close()
    lock.close()
    claim(state, 'first').close()
  } finally {
    rmSync(state, { recursive: true })
  }
})

test('resume is opt-in and reports warnings without retrying an accepted queue item', async () => {
  const env = { MQTT_CODEX_CLI: '/bin/false', MQTT_CODEX_SENDERS: 'peer',
    MQTT_CODEX_THREAD: '11111111-1111-1111-1111-111111111111' }
  expect(queueConfig(env)?.resume).toBe(false)
  for (const reason of ['owned', 'warning'] as const) {
    const cfg = queueConfig({ ...env, MQTT_CODEX_RESUME: 'true' })!
    expect(cfg.resume).toBe(true)
    const q = createQueue(cfg, () => true, async () => reason)
    const timestamp = new Date().toISOString()
    q.stored({ timestamp, topic: 'in', sender: 'peer', content: 'test', verified: true }, timestamp)
    await Promise.resolve()
    expect(q.status.queued).toBe(1)
    expect(q.status.alreadyOwned).toBe(reason === 'owned' ? 1 : 0)
    expect(q.status.resumeWarnings).toBe(reason === 'warning' ? 1 : 0)
    q.close()
  }
})
