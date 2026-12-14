import { expect, test } from 'bun:test'
import { parseEnvelope } from './message'

test('only string fields have envelope semantics', () => {
  const message = { sender: 'peer', content: 'hello', correlation_id: '123', reply_to: 'test/peer' }
  expect(parseEnvelope(JSON.stringify(message))).toEqual({ sender: 'peer', content: message.content,
    correlationId: '123', replyTo: 'test/peer' })
  for (const raw of ['ON', 'null', '{"content":7,"sender":true,"correlation_id":[],"reply_to":{}}']) {
    expect(parseEnvelope(raw)).toEqual({ sender: 'unknown', content: raw, correlationId: undefined, replyTo: undefined })
  }
})
