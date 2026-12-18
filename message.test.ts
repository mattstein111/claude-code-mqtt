import { expect, test } from 'bun:test'
import { acceptsReply, addSender, gateSender, parseEnvelope, requestTimeoutMessage, senderFromTopic, topicFits, verifiedSender } from './message'

test('only string fields have envelope semantics', () => {
  const message = { sender: 'peer', content: 'hello', correlation_id: '123', reply_to: 'test/peer' }
  expect(parseEnvelope(JSON.stringify(message))).toEqual({ sender: 'peer', content: message.content,
    correlationId: '123', replyTo: 'test/peer' })
  for (const raw of ['ON', 'null', '{"content":7,"sender":true,"correlation_id":[],"reply_to":{}}']) {
    expect(parseEnvelope(raw)).toEqual({ sender: 'unknown', content: raw, correlationId: undefined, replyTo: undefined })
  }
})

test('other sessions ignore sync markers but retain ordinary payloads containing sync', () => {
  const marker = { sender: 'peer', sync: crypto.randomUUID() }
  expect(parseEnvelope(JSON.stringify(marker))).toBeNull()
  expect(parseEnvelope(JSON.stringify({ ...marker, content: 'actual message' }))?.content).toBe('actual message')
  expect(parseEnvelope('{"sender":"peer","sync":"on"}')?.sender).toBe('peer')
})

test('sender topics name the sender in the last level only', () => {
  const inbox = 'claude/sessions/me/inbox'
  expect(senderFromTopic(inbox, inbox)).toBeUndefined()
  expect(senderFromTopic(inbox, 'claude/sessions/other/inbox/peer')).toBeUndefined()
  expect(senderFromTopic(inbox, inbox + '/peer')).toBe('peer')
  expect(senderFromTopic(inbox, inbox + '/peer/extra')).toBeNull()
  expect(senderFromTopic(inbox, inbox + '/')).toBeNull()
})

test('only exact session inboxes gain the sender level', () => {
  expect(addSender('claude/sessions/peer/inbox', 'claude', 'me')).toBe('claude/sessions/peer/inbox/me')
  expect(addSender('claude/sessions/peer/inbox/me', 'claude', 'me')).toBe('claude/sessions/peer/inbox/me')
  expect(addSender('claude/sessions/a/b/inbox', 'claude', 'me')).toBe('claude/sessions/a/b/inbox')
  expect(addSender('claude/sessions//inbox', 'claude', 'me')).toBe('claude/sessions//inbox')
  expect(addSender('other/sessions/peer/inbox', 'claude', 'me')).toBe('other/sessions/peer/inbox')
  expect(addSender('ha/tts/speak', 'claude', 'me')).toBe('ha/tts/speak')
})

test('with sender topics on, only verified senders keep their name for gating', () => {
  expect(gateSender('peer', true, true)).toBe('peer')
  expect(gateSender('peer', false, true)).toBe('')
  expect(gateSender('peer', undefined, true)).toBe('peer')
  expect(gateSender('peer', false, false)).toBe('peer')
})

test('with sender topics on, a correlated reply must come verified from the target', () => {
  expect(acceptsReply('peer', 'peer', true, true)).toBe(true)
  expect(acceptsReply('peer', 'peer', false, true)).toBe(false)
  expect(acceptsReply('peer', 'other', true, true)).toBe(false)
  expect(acceptsReply('peer', 'other', false, false)).toBe(true)
})

test('without the flag a sender topic claims nothing', () => {
  expect(verifiedSender('peer', false)).toBeUndefined()
  expect(verifiedSender(undefined, false)).toBeUndefined()
  expect(verifiedSender('peer', true)).toBe(true)
  expect(verifiedSender(undefined, true)).toBe(false)
})

test('a request timeout names the unverified reply it dropped', () => {
  const plain = requestTimeoutMessage('b', 6, 'id', 'claude/sessions/a/inbox')
  expect(plain).toBe('Request to b timed out after 6s (correlation_id=id). Outcome unknown. Check claude/sessions/a/inbox for updates before retrying.')
  const dropped = requestTimeoutMessage('b', 6, 'id', 'claude/sessions/a/inbox', 'b')
  expect(dropped).toContain('An unverified reply from "b" was dropped')
  expect(dropped).toContain('MQTT_SENDER_TOPICS=true')
})

test('topics must fit the two-byte MQTT length', () => {
  expect(topicFits('a'.repeat(65535))).toBe(true)
  expect(topicFits('a'.repeat(65536))).toBe(false)
  // Counted in UTF-8 bytes, not characters
  expect(topicFits('é'.repeat(32767))).toBe(true)
  expect(topicFits('é'.repeat(32768))).toBe(false)
})
