import type { ChannelCapabilities, ChannelProtocol, OutboundMessage, SendReceipt } from '../../../types/channel.js'
import type { MessageEnvelope } from '../../../types/im.js'

interface OneBotSegment { type: string; data: Record<string, unknown> }
interface OneBotMessageEvent extends Record<string, unknown> {
  post_type: 'message' | 'message_sent'
  message_id: number | string
  user_id: number | string
  self_id?: number | string
  group_id?: number | string
  message_type: 'private' | 'group' | 'discuss'
  message: OneBotSegment[]
  time?: number
  sender?: { user_id?: number | string; nickname?: string; card?: string; role?: string }
}

const capabilities: ChannelCapabilities = {
  receiveText: true,
  sendText: true,
  receiveMedia: true,
  sendMedia: true,
  groups: true,
  receipts: true,
  reply: true,
  senderIdentity: 'provider-reported',
}

function extractText(message: OneBotSegment[]): string {
  return message.filter(segment => segment.type === 'text').map(segment => String(segment.data.text ?? '')).join('')
}

function extractAttachments(message: OneBotSegment[]): Array<{ kind: string; ref: string; name?: string }> {
  return message.filter(segment => ['image', 'file', 'record', 'video'].includes(segment.type)).map(segment => ({
    kind: segment.type === 'record' ? 'audio' : segment.type,
    ref: String(segment.data.url ?? segment.data.file ?? segment.data.path ?? ''),
    ...(segment.data.name ? { name: String(segment.data.name) } : {}),
  })).filter(item => item.ref.length > 0)
}

/** Build a reusable OneBot v11 protocol for the selected Carapace platform source. */
export function createOneBotV11Protocol(platform = 'im.qq'): ChannelProtocol {
  return {
    name: 'onebot-v11',
    capabilities,
    normalize(raw: unknown): MessageEnvelope | null {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
      const event = raw as Partial<OneBotMessageEvent>
      if (event.post_type !== 'message' && event.post_type !== 'message_sent') return null
      if (!Array.isArray(event.message) || event.user_id === undefined || event.message_id === undefined) return null

      const message = event.message.filter((segment): segment is OneBotSegment =>
        !!segment && typeof segment === 'object' && !Array.isArray(segment)
          && typeof segment.type === 'string' && !!segment.data
          && typeof segment.data === 'object' && !Array.isArray(segment.data),
      )
      const senderId = String(event.sender?.user_id ?? event.user_id)
      const conversationId = event.group_id !== undefined ? String(event.group_id) : String(event.user_id)
      const attachments = extractAttachments(message)
      return {
        messageId: String(event.message_id),
        source: platform,
        direction: event.post_type === 'message' ? 'in' : 'out',
        trustedSender: true,
        senderId,
        conversationId,
        timestamp: (event.time ?? Math.floor(Date.now() / 1000)) * 1000,
        content: extractText(message),
        metadata: {
          senderName: event.sender?.nickname,
          isGroup: event.message_type === 'group',
          mentionedMe: message.some(segment => segment.type === 'at' && String(segment.data.qq ?? segment.data.user_id ?? '') === String(event.self_id ?? '')),
          ...(attachments.length > 0 ? { attachments } : {}),
          selfId: event.self_id === undefined ? '' : String(event.self_id),
        },
      }
    },
    buildOutbound(message: OutboundMessage): unknown {
      const isGroup = message.metadata?.isGroup === true
      const target = message.conversationId
      return {
        action: isGroup ? 'send_group_msg' : 'send_private_msg',
        params: { [isGroup ? 'group_id' : 'user_id']: /^\d+$/.test(target) ? Number(target) : target, message: message.content, auto_escape: true },
      }
    },
    parseReceipt(raw: unknown): SendReceipt | null {
      if (!raw || typeof raw !== 'object') return null
      const value = raw as { status?: unknown; retcode?: unknown; data?: { message_id?: unknown }; message?: unknown }
      const messageId = value.data?.message_id
      if (value.status === 'ok' && value.retcode === 0 && messageId !== undefined) return { ok: true, messageId: String(messageId) }
      if (value.status === 'failed') return { ok: false, error: typeof value.message === 'string' ? value.message : 'OneBot send failed' }
      return null
    },
  }
}

export const onebotV11Protocol = createOneBotV11Protocol()
export default onebotV11Protocol
