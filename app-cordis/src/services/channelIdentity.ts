import type { MessageEnvelope } from '../types/im.js'

export interface ChannelIdentity {
  senderId: string
  sessionId: string
  messageId: string
  text: string
  receivedAt: number
  qqReplyKey?: string
  expiresAt?: number
  directMessage?: boolean
  attachments?: ReadonlyArray<Readonly<{ kind: string; ref: string }>>
}

// Object identity prevents JSON ingress from manufacturing authentication evidence.
const identities = new WeakMap<object, Readonly<ChannelIdentity>>()
export function trustChannelMessage(object: object, identity: ChannelIdentity): void {
  identities.set(object, Object.freeze({ ...identity }))
}
export function channelIdentity(object: unknown): Readonly<ChannelIdentity> | undefined {
  return object && typeof object === 'object' ? identities.get(object) : undefined
}
export function isQQOwner(identity: Readonly<ChannelIdentity> | undefined): identity is Readonly<ChannelIdentity> {
  const configured = (process.env.CARAPACE_IM_QQ_USER_ID ?? '').trim()
  return /^[1-9]\d{0,14}$/.test(configured) && identity?.senderId === configured && identity.sessionId.startsWith('qq:')
}

export function trustQQEnvelope(envelope: MessageEnvelope, qqReplyKey?: string): void {
  if (envelope.direction !== 'in' || !envelope.senderId || envelope.senderId === '0') return
  const attachments = Object.freeze((envelope.metadata?.attachments ?? []).slice(0, 20).filter(item => item && typeof item.kind === 'string' && typeof item.ref === 'string').map(item => Object.freeze({ kind: item.kind, ref: item.ref })))
  trustChannelMessage(envelope, { senderId: envelope.senderId, sessionId: `qq:${envelope.conversationId}`, messageId: envelope.messageId, text: envelope.content, receivedAt: Date.now(), qqReplyKey, attachments })
}
