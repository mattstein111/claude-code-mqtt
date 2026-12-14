import { expect, test } from 'bun:test'
import { capabilities, formatPullInbox, shouldBufferForPull } from './delivery'

const message = { topic: 'test', sender: 'peer', timestamp: 'now', content: 'line\nbreak',
  correlation_id: '123', reply_to: 'test/peer' }

test('only Claude advertises Channels', () => {
  expect(capabilities(true)).toEqual({ tools: {} })
  expect(capabilities(false).experimental).toEqual({ 'claude/channel': {} })
})

test('pull buffering requires pull mode and an admitted or watched message', () => {
  for (const admitted of [false, true]) for (const watched of [false, true]) {
    expect(shouldBufferForPull(false, admitted, watched)).toBe(false)
  }
  expect(shouldBufferForPull(true, false, false)).toBe(false)
  expect(shouldBufferForPull(true, true, false)).toBe(true)
  expect(shouldBufferForPull(true, false, true)).toBe(true)
  expect(shouldBufferForPull(true, true, true)).toBe(true)
})

test('JSON lines preserve newlines and request routing metadata', () => {
  expect(formatPullInbox([message, message]).split('\n').map(line => JSON.parse(line)))
    .toEqual([message, message])
})
