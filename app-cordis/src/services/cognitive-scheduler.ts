import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { AttentionItem } from '../types/attention.js'
import type { CognitiveSchedulerService, CognitiveRequest } from '../types/cognition.js'

type Category = NonNullable<CognitiveRequest['priority']>
type Entry = { attention: AttentionItem; arrivedAt: number; sequence: number; category: Category; request?: CognitiveRequest }

const MERGE_MS = 300
const MAX_WAIT_MS = 1000
const AGE_MS = 5000
const RANK: Record<Category, number> = { user: 0, 'action-result': 1, proactive: 2, observation: 3 }

function categoryOf(attention: AttentionItem): Category {
  if (attention.ruleId === 'internal-action-result') return 'action-result'
  if (attention.source === 'intention' || attention.metadata?.intentionId || attention.metadata?.intentionIds?.length) return 'proactive'
  if (attention.source === 'dashboard' || attention.source === 'feishu' || attention.source === 'im.qq' || attention.ruleId === 'conversation' || attention.ruleId === 'message' || attention.ruleId === 'qq-message') return 'user'
  return 'observation'
}

function correlated(attention: AttentionItem): boolean {
  return !!attention.metadata?.intentionId || !!attention.metadata?.intentionIds?.length
}

export function createCognitiveScheduler(ctx: Context, options: { mergeMs?: number; maxWaitMs?: number; agingMs?: number } = {}): CognitiveSchedulerService {
  const mergeMs = Math.max(0, options.mergeMs ?? MERGE_MS)
  const maxWaitMs = Math.max(mergeMs, options.maxWaitMs ?? MAX_WAIT_MS)
  const agingMs = Math.max(1, options.agingMs ?? AGE_MS)
  const pending = new Map<string, Entry>()
  const generations = new Map<string, number>()
  let sequence = 0
  let requeueSequence = 0
  let activeCognitionId: string | null = null
  let dispatching = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let destroyed = false

  function schedule(delay: number): void {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => { timer = undefined; evaluate() }, Math.max(0, delay))
  }

  function evaluate(): void {
    if (destroyed || activeCognitionId !== null || dispatching || pending.size === 0) return
    const now = Date.now()
    const entries = [...pending.values()]
    const candidates = entries.filter((entry) => {
      if (entry.category !== 'user' || entry.request || entry.attention.priority === 'urgent') return true
      const same = entries.filter((other) => other.category === 'user' && !other.request && other.attention.sessionId === entry.attention.sessionId && !correlated(other.attention))
      const first = Math.min(...same.map((other) => other.arrivedAt))
      const last = Math.max(...same.map((other) => other.arrivedAt))
      return now >= Math.min(first + maxWaitMs, last + mergeMs)
    })
    if (!candidates.length) {
      const due = entries.map((entry) => {
        const same = entries.filter((other) => other.category === 'user' && !other.request && other.attention.sessionId === entry.attention.sessionId && !correlated(other.attention))
        return Math.min(Math.min(...same.map((other) => other.arrivedAt)) + maxWaitMs, Math.max(...same.map((other) => other.arrivedAt)) + mergeMs)
      })
      schedule(Math.min(...due) - now)
      return
    }
    candidates.sort((a, b) => {
      const priority = (entry: Entry) => {
        const urgency = entry.attention.priority === 'urgent' ? 0 : entry.attention.priority === 'high' ? 1 : entry.attention.priority === 'low' ? 3 : 2
        return Math.max(0, urgency * 4 + RANK[entry.category] - Math.floor((now - entry.arrivedAt) / agingMs))
      }
      return priority(a) - priority(b) || a.arrivedAt - b.arrivedAt || a.sequence - b.sequence
    })
    const first = candidates[0]!
    const batch = first.request || correlated(first.attention)
      ? [first]
      : entries.filter((entry) => !entry.request && !correlated(entry.attention) && entry.category === first.category && entry.attention.sessionId === first.attention.sessionId)
    batch.sort((a, b) => a.sequence - b.sequence)
    for (const entry of batch) pending.delete(entry.attention.id)
    const attentions = batch.map((entry) => entry.attention)
    const sessionId = first.attention.sessionId
    const key = sessionId ?? 'runtime'
    const generation = (generations.get(key) ?? 0) + 1
    generations.set(key, generation)
    const taskService = ctx.get('taskState')
    const taskId = taskService?.getActive('orca-main')?.taskId ?? taskService?.create('orca-main', attentions.map((a) => a.reason).join(' ').slice(0, 500)).taskId ?? randomUUID()
    const request: CognitiveRequest = {
      ...first.request,
      id: randomUUID(), attentions, createdAt: now,
      trigger: first.request?.trigger ?? `pending=${batch.length} items`,
      sessionId, conversationId: first.request?.conversationId ?? 'orca-main',
      generation, taskId, priority: first.category,
    }
    dispatching = true
    ctx.logger.info('[cognitive-scheduler] dispatch id=%s category=%s attentions=%d pending=%d', request.id, first.category, batch.length, pending.size)
    try { ctx.emit('orca/cognition-request', request) } finally { dispatching = false }
    if (activeCognitionId === null && pending.size) schedule(0)
  }

  const unsubStarted = ctx.on('cognition/started', (id: string) => { activeCognitionId = id })
  const finish = (id: string) => {
    if (activeCognitionId !== id) return
    activeCognitionId = null
    schedule(0)
  }
  const unsubCompleted = ctx.on('cognition/completed', finish)
  const unsubFailed = ctx.on('cognition/failed', finish)

  function add(attention: AttentionItem, request?: CognitiveRequest, advance = true): void {
    if (destroyed || pending.has(attention.id)) return
    if (advance) ctx.get('workingMemoryVersions')?.advance(attention.sessionId ?? 'runtime')
    pending.set(attention.id, { attention, arrivedAt: Date.now(), sequence: sequence++, category: request?.priority ?? categoryOf(attention), request })
    evaluate()
  }

  return {
    enqueue(attention) { add(attention) },
    enqueueContinuation(request) {
      for (const attention of request.attentions) add(attention, request, false)
    },
    requeue(request) {
      for (const attention of [...request.attentions].reverse()) {
        if (pending.has(attention.id)) continue
        pending.set(attention.id, { attention, arrivedAt: request.createdAt, sequence: --requeueSequence, category: categoryOf(attention) })
      }
      evaluate()
    },
    preemptActive() {
      if (!activeCognitionId) return false
      return ctx.get('cognitionCore')?.preempt(activeCognitionId) ?? false
    },
    getPendingCount() { return pending.size },
    isCognitionRunning() { return activeCognitionId !== null || dispatching },
    getActiveSessionId() { return activeCognitionId },
    destroy() {
      destroyed = true
      if (timer) clearTimeout(timer)
      unsubStarted(); unsubCompleted(); unsubFailed()
    },
  }
}
