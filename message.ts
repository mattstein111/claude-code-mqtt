export interface BufferedMessage {
  topic: string
  sender: string
  content: string
  timestamp: string
  correlation_id?: string
  reply_to?: string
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
