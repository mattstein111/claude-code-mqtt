import { expect, test } from 'bun:test'
import { capabilities, formatPullInbox } from './delivery'

const message = { topic: 'test', sender: 'peer', timestamp: 'now', content: 'line\nbreak',
  correlation_id: '123', reply_to: 'test/peer' }

test('only Claude advertises Channels', () => {
  expect(capabilities(true)).toEqual({ tools: {} })
  expect(capabilities(false).experimental).toEqual({ 'claude/channel': {} })
})

test('JSON lines preserve newlines and request routing metadata', () => {
  expect(formatPullInbox([message, message]).split('\n').map(line => JSON.parse(line)))
    .toEqual([message, message])
})
