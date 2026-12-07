/**
 * Feishu Input Adapter —— 飞书事件 → CarapaceEvent 翻译层
 *
 * 职责：
 * - 订阅现有 'feishu/message' 与 'feishu/image' 事件
 * - 翻译为 CarapaceEvent 并发布到 EventBus
 *
 * 设计原则：
 * - **不修改** feishu-channel.ts（零侵入；现有 agent / image-router / dashboard 订阅完全不受影响）
 * - feishu-adapter 只是"新增订阅者"，旁路接入
 * - 如果 EventBus 未注入（Runtime 未启用），adapter 是 no-op + warn log
 */

import type { Context } from '@deepseek-ai/cordis'
import type { CarapaceConfig } from '../../config.js'
import type { EventBus } from '../../services/eventBus.js'
import type { FeishuImageEvent, FeishuMessageEvent } from '../feishu-channel.js'
import type { ConversationStore } from '../../types/carapace-domain.js'
import { channelIdentity, trustChannelMessage } from '../../services/channelIdentity.js'

import { feishuWebhookProtocol } from '../channels/protocols/feishu-webhook.js'
/**
 * 翻译飞书消息事件为 CarapaceEvent（priority=1 normal）
 */
function feishuMessageToEvent(msg: FeishuMessageEvent) {
  const envelope = feishuWebhookProtocol.normalize(msg)
  if (!envelope) throw new Error('invalid Feishu message envelope')
  return {
    id: msg.eventId || undefined, // feishu eventId 可作幂等键；空时由 EventBus 生成
    source: 'feishu' as const,
    type: 'message' as const,
    timestamp: Date.now(),
    data: {
      text: msg.text,
      openId: msg.openId,
      chatId: msg.chatId,
      messageId: msg.messageId,
      envelope,
      trustedSender: envelope.trustedSender,
      actor: 'user',
      messageKind: 'user_message',
      device: 'unknown',
    },
    priority: 1 as const,
    // chatId 是通道内真正的对话边界；保留 openId/sessionId 作为无 chatId 时的回退。
    sessionId: `feishu:${msg.chatId || msg.sessionId || msg.openId}`,
    meta: { eventId: msg.eventId, kind: 'user_message', actor: 'user', device: 'unknown' },
  }
}

/**
 * 翻译飞书图片事件为 CarapaceEvent（priority=1 normal，type=notification）
 */
function feishuImageToEvent(img: FeishuImageEvent) {
  return {
    id: img.eventId || undefined,
    source: 'feishu' as const,
    type: 'notification' as const,
    timestamp: Date.now(),
    data: {
      imageKey: img.imageKey,
      openId: img.openId,
      chatId: img.chatId,
      messageId: img.messageId,
    },
    priority: 1 as const,
    sessionId: `feishu:${img.chatId || img.sessionId || img.openId}`,
    meta: { eventId: img.eventId, kind: 'image' },
  }
}

export function feishuAdapter(ctx: Context, _config: CarapaceConfig) {
  const bus = ctx.eventBus
  if (!bus) {
    ctx.logger.warn('[feishu-adapter] eventBus 未注入，跳过（Carapace Runtime 未启用？）')
    return
  }

  // 监听器必须 try/catch（cordis quirk：async 监听器 reject → unhandledRejection 崩进程）
  ctx.on('feishu/message', (msg: FeishuMessageEvent) => {
    try {
      const event = feishuMessageToEvent(msg)
      const identity = channelIdentity(msg)
      if (identity) trustChannelMessage(event.data, identity)
      const store = ctx.get('conversationStore') as ConversationStore | undefined
      store?.append({ messageId: msg.messageId || msg.eventId, conversationId: 'carapace-main', channelSessionId: event.sessionId, direction: 'user', text: msg.text, source: 'feishu', visibility: 'channel', deliveryStatus: 'received', timestamp: Date.now() })
      ctx.logger.info('[feishu-adapter] input received channel=feishu sessionId=%s requestId=%s', event.sessionId, msg.eventId || msg.messageId)
      bus.publish(event)
      ctx.logger.debug('[feishu-adapter] event published channel=feishu sessionId=%s requestId=%s', event.sessionId, event.id)
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      ctx.logger.warn('[feishu-adapter] publish message 失败: %s', detail)
    }
  })

  ctx.on('feishu/image', (img: FeishuImageEvent) => {
    try {
      const event = feishuImageToEvent(img)
      bus.publish(event)
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      ctx.logger.warn('[feishu-adapter] publish image 失败: %s', detail)
    }
  })

  ctx.logger.info('[feishu-adapter] 已订阅 feishu/message + feishu/image → publish 到 EventBus')
}
