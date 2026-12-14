import type { BufferedMessage } from '../message'

export function capabilities(pull: boolean) {
  return { ...(!pull && { experimental: { 'claude/channel': {} } }), tools: {} }
}

export function formatPullInbox(messages: BufferedMessage[]) {
  return messages.map(message => JSON.stringify(message)).join('\n')
}
