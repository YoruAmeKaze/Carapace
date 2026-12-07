import type { ShortTermMemoryService, ShortTermMemorySnapshot, RecentMemoryEvent, ShortTermTopic, ShortTermTask } from '../types/short-term-memory.js'

const MAX_EVENTS = 40
const MAX_TOPICS = 20
const MAX_TASKS = 20
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const STOP_WORDS = new Set(['这个', '那个', '我们', '你们', '现在', '可以', '一下', '关于', '最近', '今天', '觉得'])

function textOf(data: Record<string, unknown>): string {
  const value = data.text ?? data.content ?? data.message
  return typeof value === 'string' ? value.trim() : ''
}

function topicCandidates(text: string): string[] {
  const words = text.match(/[\p{Script=Han}]{2,12}|[A-Za-z][A-Za-z0-9_-]{2,30}/gu) ?? []
  return words.filter((word) => !STOP_WORDS.has(word)).slice(0, 5)
}

function taskText(text: string): string | undefined {
  const match = text.match(/(?:待办|TODO|todo|需要|要|计划|继续)(?:是|：|:)?(.{2,80})/u)
  return match?.[1]?.trim() || undefined
}

export function createShortTermMemory(): ShortTermMemoryService {
  const recentEvents: RecentMemoryEvent[] = []
  const topics = new Map<string, ShortTermTopic>()
  const tasks = new Map<string, ShortTermTask>()
  const context: string[] = []
  const attention: string[] = []
  const versions = new Map<string, number>()

  function prune(now = Date.now()): void {
    const cutoff = now - MAX_AGE_MS
    while (recentEvents.length && (recentEvents[0]?.timestamp ?? Infinity) < cutoff) recentEvents.shift()
    for (const [key, item] of topics) if (item.lastSeen < cutoff) topics.delete(key)
    for (const [key, item] of tasks) if (item.lastSeen < cutoff) tasks.delete(key)
    while (recentEvents.length > MAX_EVENTS) recentEvents.shift()
    while (topics.size > MAX_TOPICS) {
      const oldest = [...topics.values()].sort((a, b) => a.lastSeen - b.lastSeen)[0]
      if (oldest) topics.delete(oldest.key)
    }
    while (tasks.size > MAX_TASKS) {
      const oldest = [...tasks.values()].sort((a, b) => a.lastSeen - b.lastSeen)[0]
      if (oldest) tasks.delete(oldest.key)
    }
    while (context.length > 8) context.shift()
    while (attention.length > 8) attention.shift()
  }

  return {
    ingest(event) {
      if (event.type === 'im.message.sent' || (event.source === 'carapace' && (event.type === 'conversation-reply' || event.type === 'dashboard-reply'))) return
      const envelope = event.data.envelope
      const qqEnvelope = event.source === 'im.qq' && event.type === 'im.message.received' && envelope && typeof envelope === 'object'
        ? envelope as Record<string, unknown> : undefined
      const text = textOf(event.data) || (qqEnvelope ? textOf(qqEnvelope) : '')
      if (!text) return
      const key = event.sessionId ?? (typeof qqEnvelope?.conversationId === 'string' ? `qq:${qqEnvelope.conversationId}` : 'runtime')
      versions.set(key, (versions.get(key) ?? 0) + 1)
      recentEvents.push({ id: event.id, source: event.source, sessionId: key === 'runtime' ? event.sessionId : key, text, timestamp: event.timestamp })
      for (const label of topicCandidates(text)) {
        const key = label.toLowerCase()
        const existing = topics.get(key)
        topics.set(key, { key, label, mentions: (existing?.mentions ?? 0) + 1, lastSeen: event.timestamp, sources: [...new Set([...(existing?.sources ?? []), event.source])].slice(-4) })
      }
      const pending = taskText(text)
      if (pending) {
        const key = pending.toLowerCase()
        tasks.set(key, { key, text: pending, status: 'open', lastSeen: event.timestamp, source: event.source })
        attention.push(`待关注：${pending}`)
      }
      if (/完成|已解决|搞定|不用了/u.test(text)) {
        for (const task of tasks.values()) if (text.includes(task.text.slice(0, 8))) task.status = 'completed'
      }
      if (/累|疲惫|忙|休息|睡觉/u.test(text)) context.push(`用户状态：${text.slice(0, 80)}`)
      prune(event.timestamp)
    },
    getVersion(sessionId) { return versions.get(sessionId) ?? 0 },
    getSnapshot(options = {}): ShortTermMemorySnapshot {
      prune()
      const snapshot: ShortTermMemorySnapshot = {
        recentEvents: recentEvents.slice(-MAX_EVENTS).reverse(),
        activeTopics: [...topics.values()].filter((item) => item.lastSeen >= Date.now() - MAX_AGE_MS).sort((a, b) => b.lastSeen - a.lastSeen),
        activeTasks: [...tasks.values()].filter((item) => item.status === 'open').sort((a, b) => b.lastSeen - a.lastSeen),
        currentContext: context.slice(-8),
        pendingAttention: attention.slice(-8),
        generatedAt: Date.now(),
      }
      if (!options.maxChars) return snapshot
      let budget = options.maxChars
      const trim = <T>(items: T[], cost: (item: T) => number): T[] => items.filter((item) => { const n = cost(item); if (budget < n) return false; budget -= n; return true })
      snapshot.recentEvents = trim(snapshot.recentEvents, (item) => item.text.length + 40)
      snapshot.activeTopics = trim(snapshot.activeTopics, (item) => item.label.length + 30)
      snapshot.activeTasks = trim(snapshot.activeTasks, (item) => item.text.length + 30)
      snapshot.currentContext = trim(snapshot.currentContext, (item) => item.length + 4)
      snapshot.pendingAttention = trim(snapshot.pendingAttention, (item) => item.length + 4)
      return snapshot
    },
    prune,
    destroy() { recentEvents.length = 0; topics.clear(); tasks.clear(); context.length = 0; attention.length = 0; versions.clear() },
  }
}
