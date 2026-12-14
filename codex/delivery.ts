import type { BufferedMessage } from '../message'

export function capabilities(pull: boolean) {
  return { ...(!pull && { experimental: { 'claude/channel': {} } }), tools: {} }
}

export function shouldBufferForPull(pull: boolean, admitted: boolean, watched: boolean) {
  return pull && (admitted || watched)
}

export function formatPullInbox(messages: BufferedMessage[]) {
  return messages.map(message => JSON.stringify(message)).join('\n')
}
