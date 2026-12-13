import { expect, test } from 'bun:test'
import { bufferForPull, capabilities, formatInbox, parseEnvelope, type BufferedMessage } from './delivery'

const message = { topic: 'test', sender: 'peer', timestamp: 'now', content: 'line\nbreak',
  correlation_id: '123', reply_to: 'test/peer' }

test('only Claude advertises Channels', () => {
  expect(capabilities(true)).toEqual({ tools: {} })
  expect(capabilities(false).experimental).toEqual({ 'claude/channel': {} })
})

test('pull mode buffers an admitted or watched message exactly once', () => {
  const stored: BufferedMessage[] = []
  for (const pull of [false, true]) for (const admitted of [false, true]) for (const watched of [false, true]) {
    expect(bufferForPull(pull, admitted, watched, message, m => stored.push(m)))
      .toBe(pull && (admitted || watched))
  }
  expect(stored).toEqual([message, message, message])
})

test('JSON lines preserve newlines and request routing metadata', () => {
  expect(formatInbox([message, message], true).split('\n').map(line => JSON.parse(line)))
    .toEqual([message, message])
  expect(formatInbox([message], false)).toBe('[now] peer: line\nbreak')
})

test('only string fields have envelope semantics', () => {
  expect(parseEnvelope(JSON.stringify(message))).toEqual({ sender: 'peer', content: message.content,
    correlationId: '123', replyTo: 'test/peer' })
  for (const raw of ['ON', 'null', '{"content":7,"sender":true,"correlation_id":[],"reply_to":{}}']) {
    expect(parseEnvelope(raw)).toEqual({ sender: 'unknown', content: raw, correlationId: undefined, replyTo: undefined })
  }
})
