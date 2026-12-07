/**
 * Carapace EventBus —— 内存事件总线，按事件类型分级保留。
 * 内存窗口不持久化；发布同步返回，匹配的订阅者异步派发。
 */

import { randomUUID } from 'node:crypto'
import type {
  EventFilter,
  EventHandler,
  CarapaceEvent,
  CarapaceEventPriority,
  PublishEventInput,
} from '../types/event.js'

export type EventRetentionTier = 1 | 2 | 3

export interface EventRetentionPolicy {
  tier1Ms?: number
  tier2Ms?: number
  tier3Ms?: number
  typeTiers?: Record<string, EventRetentionTier>
}

export interface EventBusOptions {
  /** 滑动窗口容量，默认 200 */
  windowSize?: number
  retention?: EventRetentionPolicy
}

export interface EventBusLogger {
  info: (msg: string, ...args: unknown[]) => void
  warn: (msg: string, ...args: unknown[]) => void
}

interface Subscription {
  filter: EventFilter
  handler: EventHandler
}

const DEFAULT_WINDOW_SIZE = 200
const DEFAULT_PRIORITY: CarapaceEventPriority = 1
const DEFAULT_RETENTION_MS: Record<EventRetentionTier, number> = {
  1: 24 * 60 * 60_000,
  2: 6 * 60 * 60_000,
  3: 60 * 60_000,
}
const DEFAULT_TYPE_TIERS: Record<string, EventRetentionTier> = {
  message: 1,
  notification: 1,
  'im.message.received': 1,
  'im.notification.glimpsed': 1,
  state_changed: 2,
  calendar_event: 2,
  'scheduler:tick': 3,
  app_focus: 3,
  sensor: 3,
}

function tierFor(event: CarapaceEvent, typeTiers: Record<string, EventRetentionTier>): EventRetentionTier {
  return typeTiers[event.type] ?? 2
}

function retentionMs(tier: EventRetentionTier, policy: EventRetentionPolicy): number {
  const value = tier === 1 ? policy.tier1Ms : tier === 2 ? policy.tier2Ms : policy.tier3Ms
  return Number.isFinite(value) ? Math.max(0, value!) : DEFAULT_RETENTION_MS[tier]
}

export class EventBus {
  private readonly buffer: CarapaceEvent[] = []
  private readonly subscriptions = new Set<Subscription>()
  private readonly windowSize: number
  private readonly logger: EventBusLogger | undefined
  private readonly retention: EventRetentionPolicy
  private readonly typeTiers: Record<string, EventRetentionTier>
  private disposed = false

  constructor(opts: EventBusOptions = {}, logger?: EventBusLogger) {
    this.windowSize = opts.windowSize ?? DEFAULT_WINDOW_SIZE
    this.logger = logger
    this.retention = opts.retention ?? {}
    this.typeTiers = { ...DEFAULT_TYPE_TIERS, ...this.retention.typeTiers }
    this.logger?.info(
      '[event-bus] 已创建 windowSize=%d%s',
      this.windowSize,
      this.windowSize <= 0 ? '（禁用窗口）' : '',
    )
  }

  /** 发布事件，内部补默认 id / timestamp / priority。 */
  publish(input: PublishEventInput): void {
    if (this.disposed) {
      this.logger?.warn('[event-bus] 已 dispose，拒绝 publish: %s:%s', input.source, input.type)
      return
    }

    const event: CarapaceEvent = {
      id: input.id ?? randomUUID(),
      source: input.source,
      type: input.type,
      timestamp: input.timestamp ?? Date.now(),
      data: input.data ?? {},
      priority: input.priority ?? DEFAULT_PRIORITY,
      sessionId: input.sessionId,
      userId: input.userId,
      meta: input.meta,
    }

    if (this.windowSize > 0) {
      this.pruneExpired(Date.now())
      this.buffer.push(event)
      while (this.buffer.length > this.windowSize) {
        let dropIndex = 0
        for (let i = 1; i < this.buffer.length; i++) {
          const candidate = this.buffer[i]!
          const selected = this.buffer[dropIndex]!
          const tierDifference = tierFor(candidate, this.typeTiers) - tierFor(selected, this.typeTiers)
          if (tierDifference > 0 || (tierDifference === 0 && candidate.timestamp < selected.timestamp)) dropIndex = i
        }
        const [dropped] = this.buffer.splice(dropIndex, 1)
        if (dropped) this.logger?.warn('[event-bus] 窗口满，按 Tier 优先级淘汰 %s (%s:%s)', dropped.id, dropped.source, dropped.type)
      }
    }
    setImmediate(() => this.dispatch(event))
  }

  /** 订阅事件，返回 unsubscribe 函数。 */
  subscribe(filter: EventFilter, handler: EventHandler): () => boolean {
    if (this.disposed) {
      this.logger?.warn('[event-bus] 已 dispose，subscribe 无效')
      return () => false
    }
    const sub: Subscription = { filter, handler }
    this.subscriptions.add(sub)
    return () => this.subscriptions.delete(sub)
  }

  /** 最近 N 个事件，按时间倒序（最新在前）。 */
  recent(n: number, filter?: EventFilter): CarapaceEvent[] {
    this.pruneExpired(Date.now())
    const slice = n <= 0 ? [] : this.buffer.slice(-n).reverse()
    return filter ? slice.filter((event) => this.matchesFilter(event, filter)) : slice
  }

  /** 时间范围内事件 [from, to]，按时间正序。 */
  range(from: number, to: number, filter?: EventFilter): CarapaceEvent[] {
    this.pruneExpired(Date.now())
    return this.buffer.filter((event) => event.timestamp >= from && event.timestamp <= to
      && (!filter || this.matchesFilter(event, filter)))
  }

  /** 按 id 查找保留窗口中的事件。 */
  get(id: string): CarapaceEvent | undefined {
    this.pruneExpired(Date.now())
    return this.buffer.find((event) => event.id === id)
  }

  size(): number {
    this.pruneExpired(Date.now())
    return this.buffer.length
  }

  subscriberCount(): number {
    return this.subscriptions.size
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.logger?.info('[event-bus] dispose（bufferSize=%d subscribers=%d）', this.buffer.length, this.subscriptions.size)
    this.subscriptions.clear()
  }

  private pruneExpired(now: number): void {
    for (let i = this.buffer.length - 1; i >= 0; i--) {
      const event = this.buffer[i]!
      const tier = tierFor(event, this.typeTiers)
      if (event.timestamp + retentionMs(tier, this.retention) <= now) {
        this.buffer.splice(i, 1)
        this.logger?.info('[event-bus] Tier %d 保留期已到，淘汰 %s (%s:%s)', tier, event.id, event.source, event.type)
      }
    }
  }

  private dispatch(event: CarapaceEvent): void {
    for (const sub of this.subscriptions) {
      if (!this.matchesFilter(event, sub.filter)) continue
      Promise.resolve()
        .then(() => sub.handler(event))
        .catch((err: unknown) => {
          const detail = err instanceof Error ? err.message : String(err)
          this.logger?.warn('[event-bus] handler 异常 (source=%s type=%s): %s', event.source, event.type, detail)
        })
    }
  }

  private matchesFilter(event: CarapaceEvent, filter: EventFilter): boolean {
    if (filter.source !== undefined && event.source !== filter.source) return false
    if (filter.type !== undefined && event.type !== filter.type) return false
    if (filter.minPriority !== undefined && event.priority < filter.minPriority) return false
    return true
  }
}
