import type { Context } from '@deepseek-ai/cordis'
import type { InfoAgentRegistry } from '../agents/registry.js'
import type { InfoExecutor } from '../agents/executor.js'
import type { InfoRecordStore } from '../agents/types.js'
import type { EventBus } from '../services/eventBus.js'

const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })

export function createCampusNoticeSchedule(registry: InfoAgentRegistry, executor: InfoExecutor, store: InfoRecordStore, logger: { info(msg: string, ...args: unknown[]): void; warn(msg: string, ...args: unknown[]): void }) {
  let lastDay = ''
  let running = false
  return async (timestamp: number): Promise<void> => {
    if (!Number.isFinite(timestamp) || !Number.isFinite(new Date(timestamp).getTime()) || running) return
    const fields = Object.fromEntries(formatter.formatToParts(timestamp).map(part => [part.type, part.value]))
    const day = `${fields.year}-${fields.month}-${fields.day}`
    if (fields.hour !== '08' || lastDay === day) return
    const agent = registry.get('campus.notices')
    if (!agent) return
    lastDay = day
    running = true
    try {
      const result = await executor.execute(agent, { input: { limit: 10 }, sessionId: 'scheduler:campus-notices' }, { store, logger })
      if (!result.ok) logger.warn('[campus-schedule] fetch failed: %s', result.error.code)
      else logger.info('[campus-schedule] daily fetch completed')
    } catch {
      logger.warn('[campus-schedule] fetch failed')
    } finally { running = false }
  }
}

export function campusNoticeSchedule(ctx: Context) {
  if (process.env.CARAPACE_CAMPUS_DAILY_ENABLED !== '1') return
  const bus = ctx.get('eventBus') as EventBus
  const handle = createCampusNoticeSchedule(ctx.infoAgents, ctx.infoExecutor, ctx.infoStore, ctx.logger)
  const unsubscribe = bus.subscribe({ source: 'scheduler', type: 'scheduler:tick' }, event => handle(event.timestamp))
  return () => { unsubscribe() }
}
campusNoticeSchedule.inject = ['eventBus', 'infoAgents', 'infoExecutor', 'infoStore']
