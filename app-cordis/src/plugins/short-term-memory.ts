import type { Context } from '@deepseek-ai/cordis'
import type { CarapaceConfig } from '../config.js'
import type { CarapaceEvent } from '../types/event.js'
import { createShortTermMemory } from '../services/shortTermMemory.js'

export function shortTermMemoryPlugin(ctx: Context, _config: CarapaceConfig) {
  const memory = createShortTermMemory()
  ctx.provide('shortTermMemory', memory)
  const bus = ctx.eventBus
  if (!bus) return () => memory.destroy()
  const unsubscribe = bus.subscribe({ minPriority: 0 }, (event: CarapaceEvent) => memory.ingest(event))
  ctx.logger.info('[short-term-memory] 已启动，事件驱动更新，maxAgeMs=%d', 7 * 24 * 60 * 60 * 1000)
  return () => { unsubscribe(); memory.destroy(); ctx.logger.info('[short-term-memory] 已关闭') }
}

shortTermMemoryPlugin.inject = ['eventBus']
