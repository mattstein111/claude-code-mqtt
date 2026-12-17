export interface BufferedMessage {
  topic: string
  sender: string
  content: string
  timestamp: string
  correlation_id?: string
  reply_to?: string
  verified?: boolean
}

// The broker's ACL, not this plugin, makes a sender topic trustworthy: each login
// may publish only to <inbox>/<its own username>.
export function senderFromTopic(inbox: string, topic: string) {
  if (!topic.startsWith(inbox + '/')) return undefined
  const sender = topic.slice(inbox.length + 1)
  return /^[a-zA-Z0-9_-]+$/.test(sender) ? sender : null
}

// With sender topics on, a name in admit/watch/mute must not match a sender
// that is only claimed in the payload. An empty name matches no pattern, so
// unverified messages gate on their topic alone.
export function gateSender(sender: string, verified: boolean | undefined, senderTopics: boolean) {
  return senderTopics && verified === false ? '' : sender
}

export function acceptsReply(target: string, sender: string, verified: boolean | undefined, senderTopics: boolean) {
  return !senderTopics || (verified === true && sender === target)
}

export function addSender(topic: string, prefix: string, sender: string) {
  const name = topic.startsWith(prefix + '/sessions/') && topic.endsWith('/inbox')
    ? topic.slice(prefix.length + 10, -6) : ''
  return /^[a-zA-Z0-9_-]+$/.test(name) ? `${topic}/${sender}` : topic
}

export function parseEnvelope(raw: string) {
  let msg
  try { msg = JSON.parse(raw) } catch { /* Plain MQTT payload */ }
  // Only reserve the exact two-field control envelope emitted by CatchUp.begin.
  if (typeof msg?.sender === 'string' && typeof msg.sync === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(msg.sync)
    && Object.keys(msg).length === 2) return null
  return {
    sender: typeof msg?.sender === 'string' ? msg.sender : 'unknown',
    content: typeof msg?.content === 'string' ? msg.content : raw,
    correlationId: typeof msg?.correlation_id === 'string' ? msg.correlation_id : undefined,
    replyTo: typeof msg?.reply_to === 'string' ? msg.reply_to : undefined,
  }
}
