export interface BufferedMessage {
  topic: string
  sender: string
  content: string
  timestamp: string
  correlation_id?: string
  reply_to?: string
}

export function capabilities(pull: boolean) {
  return { ...(!pull && { experimental: { 'claude/channel': {} } }), tools: {} }
}

export function parseEnvelope(raw: string) {
  let msg
  try { msg = JSON.parse(raw) } catch { /* Plain MQTT payload */ }
  return {
    sender: typeof msg?.sender === 'string' ? msg.sender : 'unknown',
    content: typeof msg?.content === 'string' ? msg.content : raw,
    correlationId: typeof msg?.correlation_id === 'string' ? msg.correlation_id : undefined,
    replyTo: typeof msg?.reply_to === 'string' ? msg.reply_to : undefined,
  }
}

export function bufferForPull(pull: boolean, admitted: boolean, watched: boolean,
  message: BufferedMessage, store: (message: BufferedMessage) => void) {
  if (!pull || !(admitted || watched)) return false
  store(message)
  return true
}

export function formatInbox(messages: BufferedMessage[], pull: boolean) {
  return messages.map(m => pull ? JSON.stringify(m) : `[${m.timestamp}] ${m.sender}: ${m.content}`).join('\n')
}
