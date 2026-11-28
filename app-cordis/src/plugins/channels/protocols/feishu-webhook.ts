import type { MessageEnvelope } from '../../../types/im.js'
import type { ChannelCapabilities, ChannelProtocol, OutboundMessage, SendReceipt } from '../../../types/channel.js'

interface FeishuRaw {
  eventId?: string
  event_id?: string
  messageId?: string
  message_id?: string
  chatId?: string
  chat_id?: string
  openId?: string
  open_id?: string
  text?: string
  content?: string
  senderName?: string
  isGroup?: boolean
  identityVerified?: boolean
}

/** Protocol translator after Feishu webhook verification/decryption. */
export const feishuWebhookProtocol: ChannelProtocol = {
  name: 'feishu-webhook',
  capabilities: {
    receiveText: true,
    sendText: true,
    receiveMedia: true,
    sendMedia: true,
    groups: true,
    receipts: true,
    reply: true,
    senderIdentity: 'verified',
  },
  normalize(raw: unknown): MessageEnvelope | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const value = raw as FeishuRaw
    const conversationId = value.chatId ?? value.chat_id ?? ''
    const senderId = value.openId ?? value.open_id ?? ''
    const messageId = value.messageId ?? value.message_id ?? value.eventId ?? value.event_id ?? ''
    const content = value.text ?? value.content ?? ''
    if (!conversationId || !senderId || !messageId || !content) return null
    return {
      messageId,
      source: 'im.feishu',
      direction: 'in',
      trustedSender: value.identityVerified === true,
      senderId,
      conversationId,
      timestamp: Date.now(),
      content,
      metadata: { senderName: value.senderName, isGroup: value.isGroup === true },
    }
  },
  buildOutbound(message: OutboundMessage): unknown {
    return { receive_id: message.conversationId, msg_type: 'text', content: JSON.stringify({ text: message.content }), ...message.metadata }
  },
  parseReceipt(raw: unknown): SendReceipt | null {
    if (!raw || typeof raw !== 'object') return null
    const value = raw as { code?: unknown; msg?: unknown; data?: { message_id?: unknown } }
    if (value.code === 0 && value.data?.message_id !== undefined) return { ok: true, messageId: String(value.data.message_id) }
    if (typeof value.code === 'number' && value.code !== 0) return { ok: false, error: typeof value.msg === 'string' ? value.msg : `Feishu error ${value.code}` }
    return null
  },
}

export default feishuWebhookProtocol
