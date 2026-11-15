export interface RecentMemoryEvent {
  id: string
  source: string
  sessionId?: string
  text: string
  timestamp: number
}

export interface ShortTermTopic {
  key: string
  label: string
  mentions: number
  lastSeen: number
  sources: string[]
}

export interface ShortTermTask {
  key: string
  text: string
  status: 'open' | 'completed'
  lastSeen: number
  source: string
}

export interface ShortTermMemorySnapshot {
  recentEvents: RecentMemoryEvent[]
  activeTopics: ShortTermTopic[]
  activeTasks: ShortTermTask[]
  currentContext: string[]
  pendingAttention: string[]
  generatedAt: number
}

export interface ShortTermMemoryService {
  getVersion(sessionId: string): number
  getSnapshot(options?: { maxChars?: number; since?: number }): ShortTermMemorySnapshot
  ingest(event: { id: string; source: string; type: string; timestamp: number; sessionId?: string; data: Record<string, unknown> }): void
  prune(now?: number): void
  destroy(): void
}
