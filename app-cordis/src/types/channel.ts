import type { MessageEnvelope } from './im.js'

/** Raw transport lifecycle and payload boundary. */
export interface ChannelTransport {
  start(): Promise<void>
  stop(): Promise<void>
  send(payload: unknown): Promise<void>
  onMessage(handler: (raw: unknown) => void): void
  onError(handler: (err: Error) => void): void
}

export interface ChannelCapabilities {
  receiveText: boolean
  sendText: boolean
  receiveMedia: boolean
  sendMedia: boolean
  groups: boolean
  receipts: boolean
  reply: boolean
  senderIdentity: 'verified' | 'provider-reported' | 'display-only' | 'none'
}

export interface OutboundMessage {
  conversationId: string
  content: string
  metadata?: Record<string, unknown>
}

export interface SendReceipt {
  ok: boolean
  messageId?: string
  error?: string
}

/** Protocol-specific translation boundary; it must not perform decisions or side effects. */
export interface ChannelProtocol {
  readonly name: string
  readonly capabilities: ChannelCapabilities
  normalize(raw: unknown): MessageEnvelope | null
  buildOutbound(msg: OutboundMessage): unknown
  parseReceipt(raw: unknown): SendReceipt | null
}
