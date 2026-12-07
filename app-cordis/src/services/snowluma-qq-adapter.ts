/**
 * SnowLuma OneBot WebSocket adapter.
 *
 * SnowLuma exposes a OneBot WebSocket server. This adapter keeps the
 * transport outside CARAPACE's core and publishes only normalized envelopes.
 * It also supports allowlisted plain-text replies over the same socket.
 */
import { randomUUID } from 'node:crypto'
import type { SendResult } from '../types/conversation.js'
import type { RuntimeAdapter } from '../types/runtime-adapter.js'
import type { MessageEnvelope } from '../types/im.js'
import { createOneBotV11Protocol } from '../plugins/channels/protocols/onebot-v11.js'

interface SnowLumaSocket {
  readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(event: string, listener: (payload: unknown) => void): void
}

interface SnowLumaSocketConstructor {
  new (url: string): SnowLumaSocket
  readonly OPEN?: number
}

export interface SnowLumaQQAdapterConfig {
  wsUrl: string
  accessToken?: string
  selfId?: string
  reconnectMinMs?: number
  reconnectMaxMs?: number
  reconnectMaxAttempts?: number
  platform?: string
  replyTargets?: ReadonlySet<string>
}

export interface QQReplySender {
  sendReply(sessionId: string, messageId: string, text: string): Promise<SendResult> | undefined
}

function withAccessToken(urlValue: string, accessToken?: string): string {
  if (!accessToken) return urlValue
  const url = new URL(urlValue)
  if (!url.searchParams.has('access_token')) url.searchParams.set('access_token', accessToken)
  return url.toString()
}

function socketConstructor(): SnowLumaSocketConstructor | undefined {
  return (globalThis as unknown as { WebSocket?: SnowLumaSocketConstructor }).WebSocket
}

export function createSnowLumaQQAdapter(
  handlers: { onEnvelope(envelope: MessageEnvelope, replyKey?: string): void },
  config: SnowLumaQQAdapterConfig,
  logger: { info(msg: string, ...args: unknown[]): void; warn(msg: string, ...args: unknown[]): void; error(msg: string, ...args: unknown[]): void },
): RuntimeAdapter & QQReplySender {
  const protocol = createOneBotV11Protocol(config.platform ?? 'im.qq')
  const routes = new Map<string, 'group' | 'private' | null>()
  const pending = new Map<string, (result: SendResult) => void>()
  const unknown: SendResult = { status: 'unknown', ok: false, error: 'QQ send not acknowledged', retryable: false }
  const clearPending = () => { for (const settle of pending.values()) settle(unknown) }
  let socket: SnowLumaSocket | null = null
  let stopped = false
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let reconnectAttempt = 0
  const seen = new Map<string, number>()
  const minDelay = config.reconnectMinMs ?? 1_000
  const maxDelay = config.reconnectMaxMs ?? 30_000
  const maxAttempts = Number.isSafeInteger(config.reconnectMaxAttempts) && config.reconnectMaxAttempts! >= 0
    ? Math.min(config.reconnectMaxAttempts!, 100) : 5

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return
    if (reconnectAttempt >= maxAttempts) {
      stopped = true
      logger.warn('[snowluma-qq] 已达到重连上限 %d 次，停止重试；重新启动适配器后可再次连接', maxAttempts)
      return
    }
    const delay = Math.min(maxDelay, minDelay * 2 ** reconnectAttempt++)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connect()
    }, delay)
    logger.warn('[snowluma-qq] WebSocket 将在 %dms 后重连', delay)
  }

  const onMessage = (payload: unknown) => {
    const raw = payload as { data?: unknown }
    const data = typeof raw?.data === 'string' ? raw.data : raw?.data instanceof ArrayBuffer ? new TextDecoder().decode(raw.data) : ''
    if (!data) return
    try {
      const parsed = JSON.parse(data) as Record<string, unknown> | Array<Record<string, unknown>>
      const events = Array.isArray(parsed) ? parsed : [parsed]
      for (const event of events) {
        if (!event || typeof event !== 'object') continue
        if (typeof event.echo === 'string' && pending.has(event.echo)) {
          const settle = pending.get(event.echo)!
          const id = (event.data as { message_id?: unknown } | undefined)?.message_id
          if (event.status === 'ok' && event.retcode === 0 && (typeof id === 'number' || typeof id === 'string') && String(id).length > 0) {
            settle({ status: 'sent', ok: true, externalMessageId: String(id) })
          } else if (event.status === 'failed') {
            settle({ status: 'failed', ok: false, error: 'QQ rejected send', retryable: false })
          } else settle(unknown)
          continue
        }
        const envelope = protocol.normalize(event)
        if (!envelope) continue
        if (envelope.direction === 'in' && config.selfId && envelope.senderId === config.selfId) continue
        const key = `${envelope.source}:${envelope.conversationId}:${envelope.messageId}:${envelope.direction}`
        if (seen.has(key)) continue
        seen.set(key, Date.now())
        if (seen.size > 2000) {
          const cutoff = Date.now() - 10 * 60 * 1000
          for (const [entry, at] of seen) if (at < cutoff) seen.delete(entry)
          while (seen.size > 2000) seen.delete(seen.keys().next().value!)
        }
        let replyKey: string | undefined
        const kind = event.message_type
        if (envelope.direction === 'in' && (kind === 'group' || kind === 'private') && config.replyTargets?.has(`${kind}:${envelope.conversationId}`)) {
          replyKey = randomUUID()
          if (routes.size >= 2000) routes.delete(routes.keys().next().value!)
          routes.set(JSON.stringify([`qq:${envelope.conversationId}`, replyKey]), kind)
        }
        handlers.onEnvelope(envelope, replyKey)
        logger.info('[snowluma-qq] message → senderId=%s content=%s', envelope.senderId, envelope.content.slice(0, 40))
      }
    } catch (error) {
      logger.warn('[snowluma-qq] WebSocket 事件解析失败: %s', error instanceof Error ? error.message : String(error))
    }
  }

  const connect = () => {
    if (stopped || socket) return
    const Ctor = socketConstructor()
    if (!Ctor) {
      logger.error('[snowluma-qq] 当前 Node 运行时没有 WebSocket；需要 Node 22+ 或显式安装兼容实现')
      return
    }
    try {
      const ws = new Ctor(withAccessToken(config.wsUrl, config.accessToken))
      socket = ws
      ws.addEventListener('open', () => {
        if (stopped || socket !== ws) return
        reconnectAttempt = 0
        logger.info('[snowluma-qq] SnowLuma WebSocket 已连接：%s', config.wsUrl)
      })
      ws.addEventListener('message', payload => { if (!stopped && socket === ws) onMessage(payload) })
      ws.addEventListener('error', (error) => {
        if (stopped || socket !== ws) return
        logger.warn('[snowluma-qq] WebSocket 错误: %s', String(error))
      })
      ws.addEventListener('close', () => {
        if (socket !== ws) return
        socket = null
        clearPending()
        if (stopped) return
        logger.warn('[snowluma-qq] SnowLuma WebSocket 已断开')
        scheduleReconnect()
      })
    } catch (error) {
      socket = null
      logger.warn('[snowluma-qq] WebSocket 连接失败: %s', error instanceof Error ? error.message : String(error))
      scheduleReconnect()
    }
  }

  return {
    sendReply(sessionId, messageId, text) {
      const kind = routes.get(JSON.stringify([sessionId, messageId]))
      const target = /^qq:([1-9]\d{0,14})$/.exec(sessionId)?.[1]
      if (!kind || !target || !config.replyTargets?.has(`${kind}:${target}`)) return undefined
      const ws = socket
      if (!ws || ws.readyState !== 1 || pending.size >= 100 || !text.trim()) {
        return Promise.resolve({ status: 'failed', ok: false, error: 'QQ sender unavailable or reply empty', retryable: false })
      }
      const echo = randomUUID()
      return new Promise<SendResult>(resolve => {
        const timer = setTimeout(() => settle(unknown), 10_000)
        const settle = (result: SendResult) => {
          clearTimeout(timer)
          pending.delete(echo)
          resolve(result)
        }
        pending.set(echo, settle)
        const params = { [kind === 'group' ? 'group_id' : 'user_id']: Number(target), message: text, auto_escape: true }
        try { ws.send(JSON.stringify({ action: kind === 'group' ? 'send_group_msg' : 'send_private_msg', params, echo })) }
        catch { settle(unknown) }
      })
    },
    start() {
      if (!stopped && (socket || reconnectTimer)) return
      stopped = false
      reconnectAttempt = 0
      connect()
    },
    stop() {
      stopped = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      reconnectTimer = null
      const active = socket
      socket = null
      routes.clear()
      clearPending()
      active?.close(1000, 'CARAPACE adapter stopped')
      logger.info('[snowluma-qq] Adapter 已停止')
    },
  }
}
