/**
 * IM Adapter Cordis Plugin（SnowLuma QQ WebSocket 主路径）
 *
 * 职责：
 * - 持有 MockIMAdapter、SnowLuma WebSocket Adapter 或兼容 HTTP Adapter
 * - start() 后：通过 EventBus 发布 im.message.received / im.message.sent 事件
 * - 严格遵守 RuntimeAdapter 接口 { start(), stop() }
 *
 * IM-1.5C 约束：
 * - 不调 LLM
 * - 不做决策
 * - 不直接回复（transportText 由 ActionExecutor 通过完整链路调用）
 * - 不直接写 Memory
 * - 不调用 AttentionEngine / DecisionEngine
 * - SnowLuma 模式不调用发送 API（只接收消息）
 *
 * 事件流向：
 *   外部消息 → adapter.normalize() → MessageEnvelope
 *     → EventBus.publish({ source:'im.qq', type:'im.message.received', data:{envelope} })
 *     → IMObservationAdapter
 */

import type { Context } from '@deepseek-ai/cordis'
import type { CarapaceConfig } from '../../config.js'
import type { EventBus } from '../../services/eventBus.js'
import type { CarapaceIMConfig } from '../../config.js'
import { createMockIMAdapter } from '../../services/mock-im-adapter.js'
import { createQQAdapter } from '../../services/qq-adapter.js'
import { createSnowLumaQQAdapter } from '../../services/snowluma-qq-adapter.js'
import { markTrustedQQEnvelope } from '../qq-food-image.js'
import { trustQQEnvelope } from '../../services/channelIdentity.js'
import type { RuntimeAdapter } from '../../types/runtime-adapter.js'
import type { MessageEnvelope } from '../../types/im.js'
import type { ConversationStore } from '../../types/carapace-domain.js'
import { onebotV11Protocol } from '../channels/protocols/onebot-v11.js'

/**
 * 创建 IM Adapter RuntimeAdapter（内部）
 * 根据 config.mode 选择 mock、SnowLuma WebSocket 或兼容 HTTP
 */
function trustedQQTransport(wsUrl: string, token?: string): boolean {
  try {
    const url = new URL(wsUrl)
    return (url.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) || (url.protocol === 'wss:' && !!token)
  } catch { return false }
}

function createIMRuntimeAdapter(
  bus: EventBus,
  config: CarapaceIMConfig,
  logger: Context['logger'],
  conversationStore?: ConversationStore,
): RuntimeAdapter {
  const mode = config.mode ?? 'mock'

  if (mode === 'snowluma' || mode === 'ws') {
    if (!config.qq?.wsUrl) {
      logger.warn('[im-adapter] mode=snowluma 但未配置 SnowLuma WebSocket URL')
      return { start() {}, stop() {} }
    }
    return createSnowLumaQQAdapter(
      {
        onEnvelope(envelope: MessageEnvelope, qqReplyKey?: string) {
          const trustedSender = onebotV11Protocol.capabilities.senderIdentity === 'provider-reported' && trustedQQTransport(config.qq!.wsUrl!, config.qq!.wsAccessToken)
          envelope.trustedSender = trustedSender
          if (trustedSender) {
            markTrustedQQEnvelope(envelope)
            trustQQEnvelope(envelope, qqReplyKey)
          }
          appendConversationMessage(conversationStore, envelope)
          bus.publish({
            source: envelope.source as 'im.qq' | 'im.wechat',
            type: envelope.direction === 'out' ? 'im.message.sent' : 'im.message.received',
            data: { envelope, qqReplyKey },
            sessionId: `${envelope.source === 'im.qq' ? 'qq' : 'wechat'}:${envelope.conversationId}`,
            priority: 1,
          })
        },
      },
      {
        wsUrl: config.qq.wsUrl,
        accessToken: config.qq.wsAccessToken,
        selfId: config.qq.selfId,
        reconnectMinMs: config.qq.reconnectMinMs,
        reconnectMaxMs: config.qq.reconnectMaxMs,
        reconnectMaxAttempts: config.qq.reconnectMaxAttempts,
        replyTargets: new Set((process.env.CARAPACE_QQ_REPLY_TARGETS ?? '').split(',').map(value => value.trim()).filter(Boolean)),
      },
      logger,
    )
  }

  if (mode === 'http') {
    if (!config.qq) {
      logger.warn('[im-adapter] mode=http 但未配置 qq，请检查 CARAPACE_IM_QQ_PORT')
      return { start() {}, stop() {} }
    }
    return createQQAdapter(
      {
        onEnvelope(envelope: MessageEnvelope) {
          envelope.trustedSender = Boolean(config.qq?.accessToken)
          appendConversationMessage(conversationStore, envelope)
          bus.publish({
            source: envelope.source as 'im.qq' | 'im.wechat',
            type: envelope.direction === 'out' ? 'im.message.sent' : 'im.message.received',
            data: { envelope },
            sessionId: `${envelope.source === 'im.qq' ? 'qq' : 'wechat'}:${envelope.conversationId}`,
            priority: 1,
          })
        },
      },
      {
        httpHost: config.qq.httpHost,
        httpPort: config.qq.httpPort,
        accessToken: config.qq.accessToken,
        platform: config.platform,
        selfId: config.qq.selfId,
        callbackPath: config.qq.callbackPath,
        maxBodyBytes: config.qq.maxBodyBytes,
      },
      logger,
    )
  }

  // mode=mock（默认）
  return createMockIMAdapter(bus, config, logger)
}

function appendConversationMessage(store: ConversationStore | undefined, envelope: MessageEnvelope): void {
  store?.append({
    messageId: envelope.messageId,
    conversationId: 'carapace-main',
    channelSessionId: `qq:${envelope.conversationId}`,
    direction: envelope.direction === 'in' ? 'user' : 'assistant',
    text: envelope.content,
    source: envelope.source,
    visibility: 'channel',
    deliveryStatus: envelope.direction === 'in' ? 'received' : 'sent',
    timestamp: envelope.timestamp,
    externalMessageId: envelope.messageId,
  })
}

/**
 * IM Adapter Cordis Plugin
 *
 * @param ctx Cordis Context
 * @param config CarapaceConfig
 * @returns RuntimeAdapter
 */
export function imAdapter(ctx: Context, config: CarapaceConfig): (() => void) | undefined {
  const imConfig: CarapaceIMConfig = {
    enabled: config.runtime.im?.enabled ?? false,
    platform: config.runtime.im?.platform ?? 'im.qq',
    mode: config.runtime.im?.mode ?? 'snowluma',
    mockIntervalMs: config.runtime.im?.mockIntervalMs ?? 5_000,
    qq: config.runtime.im?.qq,
  }

  const bus = ctx.eventBus
  const conversationStore = ctx.get('conversationStore') as ConversationStore | undefined
  if (!bus) {
    ctx.logger.warn('[im-adapter] eventBus 未注入，跳过（Carapace Runtime 未启用？）')
    return undefined
  }

  if (!imConfig.enabled) {
    ctx.logger.info('[im-adapter] 未启用，CARAPACE_IM_ENABLED=0 或未配置')
    return undefined
  }

  const mode = imConfig.mode ?? 'mock'
  if (mode === 'http') {
    ctx.logger.info(
      '[im-adapter] 已启动，mode=http，兼容 QQ HTTP adapter，listen %s:%d',
      imConfig.qq?.httpHost ?? '127.0.0.1',
      imConfig.qq?.httpPort ?? 3000,
    )
  } else if (mode === 'snowluma' || mode === 'ws') {
    ctx.logger.info(
      '[im-adapter] 已启动，mode=snowluma，SnowLuma WebSocket=%s',
      imConfig.qq?.wsUrl ?? 'ws://127.0.0.1:3001/',
    )
  } else {
    ctx.logger.info(
      '[im-adapter] 已启动，mode=mock，platform=%s，mockIntervalMs=%d',
      imConfig.platform,
      imConfig.mockIntervalMs,
    )
  }

  const adapter = createIMRuntimeAdapter(bus, imConfig, ctx.logger, conversationStore)
  if ('sendReply' in adapter) ctx.provide('qqReplySender', adapter as RuntimeAdapter & import('../../services/snowluma-qq-adapter.js').QQReplySender)
  adapter.start()
  return () => {
    adapter.stop()
    ctx.logger.info('[im-adapter] 已停止')
  }
}

// carapaceRuntime 先提供 eventBus，Cordis 再激活本插件，避免直接调用时序竞态。
imAdapter.inject = ['eventBus', 'conversationStore']
