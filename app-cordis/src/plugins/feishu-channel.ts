import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { trustChannelMessage } from '../services/channelIdentity.js'
import type { Context } from '@deepseek-ai/cordis'
import type { CarapaceConfig } from '../config.js'

/** 飞书消息到达事件（agent 插件订阅） */
export interface FeishuMessageEvent {
  eventId: string
  sessionId: string
  openId: string
  messageId: string
  chatId: string
  text: string
  /** Internal validation result set by feishu-channel after signature verification. */
  identityVerified?: boolean
  directMessage?: boolean
}

/** 飞书图片消息事件（image-router 订阅，D-AGENT-13 通道① + D-AGENT-15 会话绑定路由） */
export interface FeishuImageEvent {
  eventId: string
  sessionId: string
  openId: string
  messageId: string
  chatId: string
  imageKey: string
}

interface FeishuPayload {
  type?: string
  challenge?: string
  header?: { event_type?: string; event_id?: string; app_id?: string; token?: string }
  token?: string
  event?: {
    sender?: { sender_type?: string; sender_id?: { open_id?: string } }
    message?: {
      message_id?: string
      message_type?: string
      chat_type?: string
      chat_id?: string
      content?: string
    }
  }
}

/**
 * 飞书 webhook 通道插件（纯 Cordis 自写，对应 Python 版 router/feishu.py）。
 * 职责：challenge 验证、event_id 60s 去重、支持 p2p 与群聊（chat_type 不设限，D-AGENT-15 工位路由）、
 * fire-and-forget 立即回 200。事件统一带 chatId，供上层按 chat_id → agent 绑定表路由。
 * text 消息 → 'feishu/message'；image 消息 → 'feishu/image'（D-AGENT-13 通道①）。
 */
function verifySignature(headers: IncomingMessage['headers'], body: Buffer, key: string): boolean {
  const timestamp = headers['x-lark-request-timestamp']
  const nonce = headers['x-lark-request-nonce']
  const signature = headers['x-lark-signature']
  if (typeof timestamp !== 'string' || !/^\d{10}$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp) * 1000) > 300_000) return false
  if (typeof nonce !== 'string' || !nonce || typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature)) return false
  const digest = createHash('sha256').update(timestamp + nonce + key).update(body).digest()
  return timingSafeEqual(digest, Buffer.from(signature, 'hex'))
}

function tokenMatches(value: unknown, token: string): boolean {
  if (typeof value !== 'string') return false
  const received = Buffer.from(value)
  const expected = Buffer.from(token)
  return received.length === expected.length && timingSafeEqual(received, expected)
}

function decodePayload(body: Buffer, key?: string): { payload: FeishuPayload; encrypted: boolean } {
  const outer = JSON.parse(body.toString('utf8')) as FeishuPayload & { encrypt?: unknown }
  if (!outer || typeof outer !== 'object' || Array.isArray(outer)) throw new Error('invalid payload')
  if (!Object.hasOwn(outer, 'encrypt')) return { payload: outer, encrypted: false }
  if (!key || typeof outer.encrypt !== 'string') throw new Error('invalid encrypted payload')
  const bytes = Buffer.from(outer.encrypt, 'base64')
  if (bytes.length < 32 || bytes.length % 16 !== 0) throw new Error('invalid ciphertext')
  const decipher = createDecipheriv('aes-256-cbc', createHash('sha256').update(key).digest(), bytes.subarray(0, 16))
  const payload = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(16)), decipher.final()]).toString('utf8')) as FeishuPayload
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('invalid payload')
  return { payload, encrypted: true }
}

export function feishuChannel(ctx: Context, config: CarapaceConfig) {
  if (!config.feishuEnabled) {
    ctx.logger.info('[feishu-channel] 已关闭，CARAPACE_FEISHU_ENABLED=0')
    return
  }
  const encryptKey = process.env.FEISHU_ENCRYPT_KEY?.trim() || undefined
  const verificationToken = process.env.FEISHU_VERIFICATION_TOKEN?.trim() || undefined
  const recentEvents = new Map<string, number>()

  const isDuplicate = (id: string): boolean => {
    const now = Date.now()
    for (const [key, ts] of recentEvents) {
      if (now - ts > (encryptKey ? 600_000 : 60_000)) recentEvents.delete(key)
    }
    if (recentEvents.has(id) || recentEvents.size >= 10_000) return true
    recentEvents.set(id, now)
    return false
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((err: unknown) => {
      ctx.logger.warn('webhook error: %s', err instanceof Error ? err.message : String(err))
      sendJson(res, 500, { ok: false })
    })
  })

  // 端口被占用等启动错误：记录清晰日志而非裸崩溃
  server.on('error', (err: Error) => {
    ctx.logger.error('HTTP server 错误: %s', err.message)
  })

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)

    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, { ok: true })
    }
    if (req.method !== 'POST' || url.pathname !== '/feishu/webhook') {
      return sendJson(res, 404, { ok: false, error: 'not found' })
    }

    const body = await readBody(req)
    const signed = encryptKey ? verifySignature(req.headers, body, encryptKey) : false
    let decoded: ReturnType<typeof decodePayload>
    try {
      decoded = decodePayload(body, encryptKey)
    } catch {
      return sendJson(res, encryptKey ? 401 : 400, { ok: false })
    }
    const { payload, encrypted } = decoded
    if (payload.type === 'url_verification') {
      if (verificationToken && !tokenMatches(payload.token, verificationToken) && !(encrypted && signed)) return sendJson(res, 401, { ok: false })
      if (encryptKey && !signed && !(encrypted && verificationToken)) return sendJson(res, 401, { ok: false })
      if (typeof payload.challenge !== 'string') return sendJson(res, 400, { ok: false })
      return sendJson(res, 200, { challenge: payload.challenge })
    }
    if (encryptKey && (!signed || !encrypted)) return sendJson(res, 401, { ok: false })
    if (verificationToken && !tokenMatches(payload.header?.token, verificationToken)) return sendJson(res, 401, { ok: false })

    if (payload.header?.event_type !== 'im.message.receive_v1') {
      return sendJson(res, 200, { ok: true })
    }

    const eventId = payload.header.event_id
    if (typeof eventId !== 'string' || !eventId || (encryptKey && (!config.feishu.appId || payload.header.app_id !== config.feishu.appId))) {
      return sendJson(res, 400, { ok: false })
    }
    if (isDuplicate(eventId)) {
      ctx.logger.info('[feishu-channel] 重复事件跳过: %s', eventId)
      return sendJson(res, 200, { ok: true, skipped: 'duplicate' })
    }

    const sender = payload.event?.sender
    const message = payload.event?.message
    if (!message) {
      ctx.logger.warn('[feishu-channel] 事件缺 message 字段: %s', eventId)
      return sendJson(res, 200, { ok: true, skipped: 'no-message' })
    }

    const openId = sender?.sender_id?.open_id ?? ''
    const chatId = message.chat_id ?? ''
    const chatType = message.chat_type ?? '(空)'
    // 事件到达即记录（含群聊），便于排查"群消息没反应"（D-AGENT-15 工位路由）
    ctx.logger.info(
      '[feishu-channel] 收到事件 chat=%s chatType=%s msgType=%s msgId=%s',
      chatId,
      chatType,
      message.message_type ?? '(空)',
      message.message_id ?? '(空)',
    )
    // D-AGENT-15：事件带 chat_id（群聊/单聊工位），上层按 chat_id → agent 绑定表路由
    const base = {
      eventId,
      sessionId: openId,
      openId,
      messageId: message.message_id ?? '',
      chatId,
    }

    // 文本消息 → feishu/message（主 agent 走 R0 查档 + LLM 回复）
    if (message.message_type === 'text') {
      let text = ''
      try {
        text = (JSON.parse(message.content ?? '{}') as { text?: string }).text ?? ''
      } catch {
        // 保留空文本
      }
      if (typeof text !== 'string' || !text.trim()) {
        ctx.logger.info('[feishu-channel] 空文本跳过: %s', eventId)
        return sendJson(res, 200, { ok: true, skipped: 'empty-text' })
      }
      const msg: FeishuMessageEvent = { ...base, text: text.trim(), identityVerified: signed && encrypted && sender?.sender_type === 'user', directMessage: message.chat_type === 'p2p' }
      if (msg.identityVerified && sender?.sender_type === 'user' && typeof openId === 'string' && openId && typeof chatId === 'string' && chatId && typeof msg.messageId === 'string' && msg.messageId) {
        trustChannelMessage(msg, { senderId: openId, sessionId: `feishu:${chatId}`, messageId: msg.messageId, text: msg.text, receivedAt: Date.now(), directMessage: msg.directMessage === true })
      }
      sendJson(res, 200, { ok: true })
      if (/^确认\s+[a-f0-9]{24}$/u.test(msg.text)) {
        ctx.emit('feishu/action-confirmation', msg)
      } else {
        ctx.emit('feishu/message', msg)
      }
      return
    }

    // 图片消息 → feishu/image（food 识别闭环）
    if (message.message_type === 'image') {
      let imageKey = ''
      try {
        imageKey = (JSON.parse(message.content ?? '{}') as { image_key?: string }).image_key ?? ''
      } catch {
        // 保留空 key
      }
      if (!imageKey) {
        ctx.logger.warn('[feishu-channel] image 消息缺 image_key: %s', eventId)
        return sendJson(res, 200, { ok: true, skipped: 'empty-image-key' })
      }
      sendJson(res, 200, { ok: true })
      ctx.emit('feishu/image', { ...base, imageKey } satisfies FeishuImageEvent)
      return
    }

    // 其他消息类型暂不处理
    ctx.logger.info('[feishu-channel] 暂不处理的消息类型: %s', message.message_type ?? '(空)')
    return sendJson(res, 200, { ok: true, skipped: 'unsupported-type' })
  }

  server.listen(config.port, config.host, () => {
    ctx.logger.info('feishu channel listening on http://%s:%d', config.host, config.port)
  })

  return () => {
    server.close()
  }
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > 1_000_000) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolveBody(Buffer.concat(chunks, size)))
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, obj: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(obj))
}
