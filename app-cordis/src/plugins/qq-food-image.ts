import type { Context } from '@deepseek-ai/cordis'
import type { CarapaceConfig } from '../config.js'
import type { MessageEnvelope } from '../types/im.js'
import type { CarapaceEvent } from '../types/event.js'
import { processFoodImage } from './food-image.js'

const ALLOWED_HOSTS = new Set(['multimedia.nt.qq.com', 'gchat.qpic.cn', 'c2cpicdw.qpic.cn'])
const MAX_BYTES = 10 * 1024 * 1024
const trustedEnvelopes = new WeakSet<object>()

export function markTrustedQQEnvelope(envelope: MessageEnvelope): void {
  trustedEnvelopes.add(envelope)
}

export async function downloadQQImage(ref: string, fetcher: typeof fetch = fetch, signal = AbortSignal.timeout(30_000)): Promise<{ bytes: Buffer; extension: 'jpg' | 'png' | 'webp' | 'gif' }> {
  const url = new URL(ref)
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !ALLOWED_HOSTS.has(url.hostname)) throw new Error('QQ image host not allowed')
  const response = await fetcher(url, { signal, redirect: 'error' })
  if (!response.ok || !response.body) throw new Error('QQ image download failed')
  const length = Number(response.headers.get('content-length'))
  if (Number.isFinite(length) && length > MAX_BYTES) throw new Error('QQ image exceeds size limit')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > MAX_BYTES) { await reader.cancel(); throw new Error('QQ image exceeds size limit') }
    chunks.push(value)
  }
  const bytes = Buffer.concat(chunks, size)
  const extension = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff ? 'jpg'
    : bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'png'
    : bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'webp'
    : bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6)) ? 'gif' : undefined
  if (!extension) throw new Error('QQ image format not supported')
  return { bytes, extension }
}

export function createQQFoodImageHandler(config: Pick<CarapaceConfig, 'chatBindings'>, processImage: (ref: string) => Promise<void>, logger: { warn(msg: string, ...args: unknown[]): void }) {
  const seen = new Map<string, number>()
  return async (event: CarapaceEvent): Promise<void> => {
    if (event.source !== 'im.qq' || event.type !== 'im.message.received') return
    const envelope = event.data.envelope as MessageEnvelope | undefined
    if (!envelope || !trustedEnvelopes.has(envelope) || envelope.direction !== 'in' || !envelope.metadata?.isGroup || !envelope.conversationId || !envelope.messageId || event.sessionId !== `qq:${envelope.conversationId}`) return
    if (config.chatBindings[envelope.conversationId] !== 'food-agent' && config.chatBindings[`qq:${envelope.conversationId}`] !== 'food-agent') return
    if (!Array.isArray(envelope.metadata.attachments)) return
    const images = envelope.metadata.attachments.filter(item => item && item.kind === 'image' && typeof item.ref === 'string' && item.ref.length <= 2048).slice(0, 3)
    const now = Date.now()
    for (const [key, timestamp] of seen) if (now - timestamp > 30 * 60_000) seen.delete(key)
    for (let index = 0; index < images.length; index++) {
      const key = JSON.stringify([envelope.conversationId, envelope.messageId, index])
      if (seen.has(key)) continue
      if (seen.size >= 2000) seen.delete(seen.keys().next().value as string)
      seen.set(key, now)
      try { await processImage(images[index]!.ref) } catch { logger.warn('[qq-food-image] image processing failed') }
    }
  }
}

export function qqFoodImage(ctx: Context, config: CarapaceConfig) {
  const handler = createQQFoodImageHandler(config, async ref => {
    const image = await downloadQQImage(ref)
    await processFoodImage(image.bytes, { vision: ctx.vision, store: ctx.infoStore, logger: ctx.logger, imagesDir: config.imagesDir, signal: AbortSignal.timeout(90_000), imageExtension: image.extension })
  }, ctx.logger)
  const unsubscribe = ctx.eventBus.subscribe({ source: 'im.qq', type: 'im.message.received' }, handler)
  return () => { unsubscribe() }
}
qqFoodImage.inject = ['eventBus', 'vision', 'infoStore']
