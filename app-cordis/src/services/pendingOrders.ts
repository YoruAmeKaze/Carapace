import { randomBytes } from 'node:crypto'

export type OrderProvider = 'luckin' | 'mcd'

export interface OrderPreview {
  provider: OrderProvider
  sessionId: string
  senderId: string
  store: string
  items: Array<{ name: string; specification: string; quantity: number }>
  totalMinorUnits: number
  currency: string
  fulfillment: string
  address?: string
  createArguments: Record<string, unknown>
  expiresAt: number
}

interface PendingOrder {
  preview: OrderPreview
}

const MAX_PREVIEW_AGE_MS = 5 * 60_000
const MAX_PENDING = 100

export function createPendingOrders(now: () => number = Date.now) {
  const entries = new Map<string, PendingOrder>()
  function prune(): void {
    const time = now()
    for (const [id, entry] of entries) if (entry.preview.expiresAt <= time) entries.delete(id)
  }
  return {
    create(input: OrderPreview): string {
      prune()
      const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= max
      if (!input || !['luckin', 'mcd'].includes(input.provider) || !text(input.sessionId, 256) || !text(input.senderId, 256) || !text(input.store, 256) || !text(input.fulfillment, 128) || !/^[A-Z]{3}$/.test(input.currency)) throw new Error('INVALID_ORDER_PREVIEW')
      if (input.address !== undefined && !text(input.address, 500)) throw new Error('INVALID_ORDER_PREVIEW')
      if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 50 || input.items.some(item => !item || !text(item.name, 256) || !text(item.specification, 256) || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 100)) throw new Error('INVALID_ORDER_PREVIEW')
      if (!Number.isSafeInteger(input.totalMinorUnits) || input.totalMinorUnits < 0 || !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now() || input.expiresAt > now() + MAX_PREVIEW_AGE_MS) throw new Error('INVALID_ORDER_PREVIEW')
      if (!input.createArguments || typeof input.createArguments !== 'object' || Array.isArray(input.createArguments)) throw new Error('INVALID_ORDER_PREVIEW')
      const validJson = (value: unknown, depth = 0): boolean => {
        if (depth > 30) return false
        if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
        if (typeof value === 'number') return Number.isFinite(value)
        if (Array.isArray(value)) return value.every(item => validJson(item, depth + 1))
        if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false
        return Object.entries(value).every(([, item]) => validJson(item, depth + 1))
      }
      if (!validJson(input)) throw new Error('INVALID_ORDER_PREVIEW')
      let preview: OrderPreview
      try {
        const serialized = JSON.stringify(input)
        if (!serialized || serialized.length > 32_000) throw new Error()
        preview = JSON.parse(serialized) as OrderPreview
      } catch { throw new Error('INVALID_ORDER_PREVIEW') }
      if (entries.size >= MAX_PENDING) throw new Error('ORDER_PREVIEW_CAPACITY_EXCEEDED')
      const id = randomBytes(24).toString('hex')
      entries.set(id, { preview })
      return id
    },
    get(id: string, sessionId: string, senderId: string): Omit<OrderPreview, 'createArguments' | 'sessionId' | 'senderId'> | undefined {
      prune()
      const entry = entries.get(id)
      if (!entry || entry.preview.sessionId !== sessionId || entry.preview.senderId !== senderId) return undefined
      const { createArguments: _args, sessionId: _session, senderId: _sender, ...summary } = entry.preview
      return structuredClone(summary)
    },
    consume(id: string, sessionId: string, senderId: string): OrderPreview | undefined {
      prune()
      const entry = entries.get(id)
      if (!entry || entry.preview.sessionId !== sessionId || entry.preview.senderId !== senderId) return undefined
      entries.delete(id)
      return structuredClone(entry.preview)
    },
    clear(): void { entries.clear() },
  }
}
