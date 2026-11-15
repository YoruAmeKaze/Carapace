/**
 * QQ OneBot HTTP compatibility adapter —— IM-1.5C Phase
 *
 * 职责：
 * - 提供 HTTP webhook endpoint，接收兼容 OneBot v11 客户端的事件
 * - 将 OneBot event 转换为 MessageEnvelope
 * - 发布到 EventBus（im.message.received / im.message.sent）
 *
 * IM-1.5C 约束：
 * - 不调用 LLM
 * - 不访问 MemoryStore
 * - 不产生 Decision / Action
 * - 不调用 send API（只接收消息）
 * - 不暴露协议客户端专用字段到核心类型
 *
 * 数据流：
 *   OneBot HTTP client → HTTP POST → qqAdapter.handleHTTP() → MessageEnvelope → EventBus.publish()
 */

import http from 'node:http'
import type { ServerResponse } from 'node:http'
import type { IncomingMessage } from 'node:http'
import type { RuntimeAdapter } from '../types/runtime-adapter.js'
import type { MessageEnvelope } from '../types/im.js'

export interface QQAdapterConfig {
  httpHost: string
  httpPort: number
  accessToken?: string
  platform: string
  /** QQ 登录账号 ID；用于识别 @自己和过滤自发消息 */
  selfId?: string
  /** OneBot 反向 HTTP 推送路径；默认 /；仅兼容模式使用 */
  callbackPath?: string
  /** 单次 webhook 最大请求体，默认 256 KiB */
  maxBodyBytes?: number
}

// ── OneBot v11 类型 ─────────────────────────────────────────────────────

interface OneBotMessageEvent {
  post_type: 'message' | 'message_sent'
  sub_type?: string
  message_id: number
  message_seq?: number
  group_id?: number
  discuss_id?: number
  user_id: number
  message: Array<{ type: string; data: Record<string, unknown> }>
  raw_message?: string
  font?: number
  sender?: { user_id: number; nickname?: string; card?: string; role?: string }
  self_id: number
  time: number
  message_type: 'private' | 'group' | 'discuss'
}

type OneBotEvent = OneBotMessageEvent | Record<string, unknown>

// ── 辅助函数 ─────────────────────────────────────────────────────────────

function extractText(message: Array<{ type: string; data: Record<string, unknown> }>): string {
  return message
    .filter(seg => seg.type === 'text')
    .map(seg => String(seg.data['text'] ?? ''))
    .join('')
}

function extractAttachments(message: Array<{ type: string; data: Record<string, unknown> }>): Array<{ kind: string; ref: string; name?: string }> {
  return message
    .filter(seg => ['image', 'file', 'record', 'video'].includes(seg.type))
    .map(seg => ({
      kind: seg.type === 'record' ? 'audio' : seg.type,
      ref: String(seg.data['url'] ?? seg.data['file'] ?? seg.data['path'] ?? ''),
      ...(seg.data['name'] ? { name: String(seg.data['name']) } : {}),
    }))
    .filter(item => item.ref.length > 0)
}

function mentionsSelf(message: Array<{ type: string; data: Record<string, unknown> }>, selfId?: string): boolean {
  if (!selfId) return false
  return message.some(seg => seg.type === 'at' && String(seg.data['qq'] ?? seg.data['user_id'] ?? '') === selfId)
}

function isGroupEvent(event: OneBotMessageEvent): boolean {
  return event.message_type === 'group'
}

function buildConversationId(event: OneBotMessageEvent): string {
  if (event.group_id) return String(event.group_id)
  return String(event.user_id)
}

function isMessageEvent(e: OneBotEvent): e is OneBotMessageEvent {
  const postType = (e as OneBotMessageEvent).post_type
  return postType === 'message' || postType === 'message_sent'
}

// ── OneBot → MessageEnvelope ─────────────────────────────────────────────

export function normalizeQQEvent(event: OneBotEvent, platform: string, selfId?: string): MessageEnvelope | null {
  if (!isMessageEvent(event)) return null

  const msgEvent = event
  const dir: 'in' | 'out' = msgEvent.post_type === 'message' ? 'in' : 'out'
  const senderId = String(msgEvent.sender?.user_id ?? msgEvent.user_id ?? 0)
  const conversationId = buildConversationId(msgEvent)
  const text = extractText(msgEvent.message ?? [])

  const attachments = extractAttachments(msgEvent.message ?? [])
  return {
    messageId: String(msgEvent.message_id ?? `${platform}-${Date.now()}`),
    source: platform,
    direction: dir,
    senderId,
    conversationId,
    timestamp: (msgEvent.time ?? Math.floor(Date.now() / 1000)) * 1000,
    content: text,
    metadata: {
      senderName: msgEvent.sender?.nickname,
      isGroup: isGroupEvent(msgEvent),
      mentionedMe: mentionsSelf(msgEvent.message ?? [], selfId ?? String(msgEvent.self_id ?? '')),
      ...(attachments.length > 0 ? { attachments } : {}),
      selfId: String(msgEvent.self_id ?? ''),
    },
  }
}

// ── HTTP Server ─────────────────────────────────────────────────────────

export function createQQAdapter(
  handlers: {
    onEnvelope(envelope: MessageEnvelope): void
  },
  config: QQAdapterConfig,
  logger: { info(msg: string, ...args: unknown[]): void; warn(msg: string, ...args: unknown[]): void; error(msg: string, ...args: unknown[]): void },
): RuntimeAdapter {
  let disposed = false
  let server: ReturnType<typeof http.createServer> | null = null
  const seen = new Map<string, number>()
  const maxBodyBytes = config.maxBodyBytes ?? 256 * 1024
  const callbackPath = config.callbackPath ?? '/'

  function verifyToken(req: IncomingMessage): boolean {
    if (!config.accessToken) return true
    const token = req.headers['authorization']
    if (!token) return false
    const bearer = typeof token === 'string' && token.startsWith('Bearer ') ? token.slice(7) : token
    return bearer === config.accessToken
  }

  function handleRequest(req: IncomingMessage, res: ServerResponse): void {
    if (disposed) {
      res.writeHead(503)
      res.end('Adapter disposed')
      return
    }

    if (req.method !== 'POST') {
      res.writeHead(405)
      res.end('Method Not Allowed')
      return
    }

    if ((req.url ?? '/').split('?')[0] !== callbackPath) {
      res.writeHead(404)
      res.end('Not Found')
      return
    }

    if (!verifyToken(req)) {
      logger.warn('[qq-adapter] 未授权的请求')
      res.writeHead(401)
      res.end('Unauthorized')
      return
    }

    let body = ''
    let bodyBytes = 0
    let tooLarge = false
    req.on('data', chunk => {
      bodyBytes += Buffer.byteLength(chunk)
      if (bodyBytes > maxBodyBytes) {
        tooLarge = true
        return
      }
      if (!tooLarge) body += chunk
    })
    req.on('end', () => {
      if (tooLarge) {
        res.writeHead(413)
        res.end('Payload Too Large')
        return
      }
      try {
        const raw = JSON.parse(body)
        const events: OneBotEvent[] = Array.isArray(raw) ? raw : [raw]

        for (const rawEvent of events) {
          const envelope = normalizeQQEvent(rawEvent, config.platform, config.selfId)
          if (envelope) {
            // 某些桥接层会把自己的消息以 message 事件回放；接收链路必须丢弃，避免回环。
            if (envelope.direction === 'in' && config.selfId && envelope.senderId === config.selfId) continue
            const dedupKey = `${envelope.source}:${envelope.messageId}:${envelope.direction}`
            if (seen.has(dedupKey)) continue
            seen.set(dedupKey, Date.now())
            if (seen.size > 2000) {
              const cutoff = Date.now() - 10 * 60 * 1000
              for (const [key, at] of seen) if (at < cutoff) seen.delete(key)
            }
            handlers.onEnvelope(envelope)
            logger.info(
              '[qq-adapter] message → source=%s senderId=%s content=%s',
              envelope.source,
              envelope.senderId,
              envelope.content.slice(0, 40),
            )
          }
        }

        res.writeHead(200)
        res.end('{"status":"ok"}')
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        logger.warn('[qq-adapter] 解析失败: %s', detail)
        res.writeHead(400)
        res.end(JSON.stringify({ status: 'failed', retcode: -1, detail }))
      }
    })

    req.on('error', err => {
      const detail = err instanceof Error ? err.message : String(err)
      logger.warn('[qq-adapter] 请求错误: %s', detail)
      try { res.writeHead(500); res.end() } catch { /* ignore */ }
    })
  }

  return {
    start(): void {
      if (disposed) return
      if (server) return

      server = http.createServer(handleRequest)

      server.on('error', err => {
        const detail = err instanceof Error ? err.message : String(err)
        logger.error('[qq-adapter] HTTP server 错误: %s', detail)
      })

      server.listen(config.httpPort, config.httpHost, () => {
        logger.info('[qq-adapter] HTTP server 启动，mode=http，listen %s:%d', config.httpHost, config.httpPort)
      })
    },

    stop(): void {
      disposed = true
      if (server) {
        server.close()
        server = null
        logger.info('[qq-adapter] HTTP server 已关闭')
      }
    },
  }
}
