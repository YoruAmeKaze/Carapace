import { appendFileSync, existsSync, readFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ConversationMessage, ConversationQuery, ConversationStore } from '../types/carapace-domain.js'

/** Canonical recent conversation store. EventBus is deliberately not used as history. */
export function createConversationStore(maxMessages = 2000, filePath?: string): ConversationStore {
  const messages: ConversationMessage[] = []
  const byId = new Map<string, ConversationMessage>()
  const byKey = new Map<string, ConversationMessage>()
  if (filePath && existsSync(filePath)) {
    try {
      for (const line of readFileSync(filePath, 'utf8').split(/\r?\n/u)) {
        if (!line.trim()) continue
        try { const message = JSON.parse(line) as ConversationMessage; if (message.messageId && message.deliveryStatus) { messages.push(message); byId.set(message.messageId, message); if (message.idempotencyKey) byKey.set(message.idempotencyKey, message) } } catch { /* skip malformed record */ }
      }
      while (messages.length > maxMessages) messages.shift()
    } catch { /* safe empty-store fallback */ }
  }
  return {
    append(message) {
      const existing = byId.get(message.messageId) ?? (message.idempotencyKey ? byKey.get(message.idempotencyKey) : undefined)
      if (existing) return existing
      const stored = { ...message }
      messages.push(stored); byId.set(stored.messageId, stored)
      if (stored.idempotencyKey) byKey.set(stored.idempotencyKey, stored)
      if (filePath) { try { mkdirSync(dirname(filePath), { recursive: true }); appendFileSync(filePath, `${JSON.stringify(stored)}\n`, 'utf8') } catch { /* runtime remains available in memory */ } }
      while (messages.length > maxMessages) { const old = messages.shift()!; byId.delete(old.messageId); if (old.idempotencyKey) byKey.delete(old.idempotencyKey) }
      return stored
    },
    get(query: ConversationQuery) {
      let result = messages.filter((m) => (!query.conversationId || m.conversationId === query.conversationId) && (!query.channelSessionId || m.channelSessionId === query.channelSessionId) && (!query.taskId || m.taskId === query.taskId) && (!query.messageId || m.messageId === query.messageId) && (!query.since || m.timestamp >= query.since))
      if (query.limit !== undefined) result = result.slice(-Math.max(0, query.limit))
      return result.map((m) => ({ ...m }))
    },
    getByMessageId(messageId) { const m = byId.get(messageId); return m && { ...m } },
    hasIdempotencyKey(key) { return byKey.has(key) },
    removeExpired(before) { const keep = messages.filter((m) => m.timestamp >= before); const removed = messages.length - keep.length; messages.length = 0; byId.clear(); byKey.clear(); for (const m of keep) { messages.push(m); byId.set(m.messageId, m); if (m.idempotencyKey) byKey.set(m.idempotencyKey, m) } return removed },
  }
}
