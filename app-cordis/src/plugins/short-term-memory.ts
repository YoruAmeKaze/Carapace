import type { Context } from '@deepseek-ai/cordis'
import type { OrcaConfig } from '../config.js'
import type { OrcaEvent } from '../types/event.js'
import { createShortTermMemory } from '../services/shortTermMemory.js'

export function shortTermMemoryPlugin(ctx: Context, _config: OrcaConfig) {
  const memory = createShortTermMemory()
  ctx.provide('shortTermMemory', memory)
  const bus = ctx.eventBus
  if (!bus) return () => memory.destroy()
  const unsubscribe = bus.subscribe({ minPriority: 0 }, (event: OrcaEvent) => memory.ingest(event))
  ctx.logger.info('[short-term-memory] 已启动，事件驱动更新，maxAgeMs=%d', 7 * 24 * 60 * 60 * 1000)
  return () => { unsubscribe(); memory.destroy(); ctx.logger.info('[short-term-memory] 已关闭') }
}

shortTermMemoryPlugin.inject = ['eventBus']
