/**
 * SnowLuma OneBot WebSocket adapter.
 *
 * SnowLuma exposes a OneBot WebSocket server. This adapter keeps the
 * transport outside ORCA's core and publishes only normalized envelopes.
 * It deliberately does not send QQ messages yet; outbound proxying gets its
 * own reviewed ActionHandler later.
 */
import type { RuntimeAdapter } from '../types/runtime-adapter.js'
import type { MessageEnvelope } from '../types/im.js'
import { normalizeQQEvent } from './qq-adapter.js'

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
  handlers: { onEnvelope(envelope: MessageEnvelope): void },
  config: SnowLumaQQAdapterConfig,
  logger: { info(msg: string, ...args: unknown[]): void; warn(msg: string, ...args: unknown[]): void; error(msg: string, ...args: unknown[]): void },
): RuntimeAdapter {
  let socket: SnowLumaSocket | null = null
  let stopped = false
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let reconnectAttempt = 0
  const seen = new Map<string, number>()
  const minDelay = config.reconnectMinMs ?? 1_000
  const maxDelay = config.reconnectMaxMs ?? 30_000

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return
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
        const envelope = normalizeQQEvent(event, 'im.qq', config.selfId)
        if (!envelope) continue
        if (envelope.direction === 'in' && config.selfId && envelope.senderId === config.selfId) continue
        const key = `${envelope.source}:${envelope.messageId}:${envelope.direction}`
        if (seen.has(key)) continue
        seen.set(key, Date.now())
        if (seen.size > 2000) {
          const cutoff = Date.now() - 10 * 60 * 1000
          for (const [entry, at] of seen) if (at < cutoff) seen.delete(entry)
        }
        handlers.onEnvelope(envelope)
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
        reconnectAttempt = 0
        logger.info('[snowluma-qq] SnowLuma WebSocket 已连接：%s', config.wsUrl)
      })
      ws.addEventListener('message', onMessage)
      ws.addEventListener('error', (error) => {
        logger.warn('[snowluma-qq] WebSocket 错误: %s', String(error))
      })
      ws.addEventListener('close', () => {
        if (socket === ws) socket = null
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
    start() { stopped = false; connect() },
    stop() {
      stopped = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      reconnectTimer = null
      const active = socket
      socket = null
      active?.close(1000, 'ORCA adapter stopped')
      logger.info('[snowluma-qq] Adapter 已停止')
    },
  }
}
