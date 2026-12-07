import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export type ReminderStatus = 'pending' | 'claimed' | 'triggered' | 'delivered' | 'failed' | 'cancelled'
export interface Reminder {
  id: string
  ownerId: string
  sessionId: string
  channel: 'dashboard' | 'feishu'
  target: string
  dueAt: number
  timeZone: string
  text: string
  status: ReminderStatus
  createdAt: number
  updatedAt: number
  deliveredAt?: number
  failure?: string
  ownerExpiresAt?: number
  intentionId?: string
}
export interface ReminderStore {
  create(input: Omit<Reminder, 'id' | 'status' | 'createdAt' | 'updatedAt'>): Reminder
  get(id: string): Reminder | undefined
  list(ownerId: string, sessionId: string, limit?: number): Reminder[]
  cancel(id: string, ownerId: string, sessionId: string): Reminder | undefined
  claimDue(now?: number, limit?: number): Reminder[]
  markDelivered(id: string): Reminder | undefined
  markFailed(id: string, failure: string): Reminder | undefined
  expireOwned(now?: number): number
  enqueueDashboardDelivery(reminder: Reminder, text?: string): boolean
  claimedDue(now?: number, limit?: number): Reminder[]
  findByIntentionId(intentionId: string): Reminder | undefined
  markTriggered(id: string, intentionId: string): Reminder | undefined
  takeDashboardDeliveries(ownerId: string, sessionId: string): Reminder[]
}

type Entry = { op: 'put'; reminder: Reminder }
const clone = <T>(value: T): T => structuredClone(value)

export function createReminderStore(dataDir: string): ReminderStore {
  const path = join(dataDir, 'reminders.jsonl')
  const dashboardQueue: Reminder[] = []
  const reminders = new Map<string, Reminder>()
  const append = (reminder: Reminder) => {
    mkdirSync(dataDir, { recursive: true })
    appendFileSync(path, `${JSON.stringify({ op: 'put', reminder } satisfies Entry)}\n`, 'utf8')
    reminders.set(reminder.id, reminder)
    return clone(reminder)
  }
  if (existsSync(path)) {
    for (const line of readFileSync(path, 'utf8').split(/\r?\n/u)) {
      try {
        const entry = JSON.parse(line) as Entry
        if (entry?.op === 'put' && entry.reminder?.id) reminders.set(entry.reminder.id, entry.reminder)
      } catch { /* ignore a torn final JSONL record */ }
    }
  }

  return {
    create(input) {
      const now = Date.now()
      const reminder: Reminder = { ...clone(input), id: randomUUID(), status: 'pending', createdAt: now, updatedAt: now }
      return append(reminder)
    },
    get(id) { const item = reminders.get(id); return item && clone(item) },
    list(ownerId, sessionId, limit = 50) {
      return [...reminders.values()]
        .filter(item => item.ownerId === ownerId && item.sessionId === sessionId && item.status === 'pending')
        .sort((a, b) => a.dueAt - b.dueAt || a.createdAt - b.createdAt)
        .slice(0, Math.max(0, Math.min(limit, 100)))
        .map(clone)
    },
    cancel(id, ownerId, sessionId) {
      const item = reminders.get(id)
      if (!item || item.ownerId !== ownerId || item.sessionId !== sessionId || item.status !== 'pending') return undefined
      return append({ ...item, status: 'cancelled', updatedAt: Date.now() })
    },
    expireOwned(now = Date.now()) {
      let count = 0
      for (const item of reminders.values()) if (item.status === 'pending' && item.ownerExpiresAt !== undefined && item.ownerExpiresAt <= now) {
        append({ ...item, status: 'cancelled', updatedAt: now, failure: 'owner session expired before reminder delivery' })
        count++
      }
      return count
    },
    claimDue(now = Date.now(), limit = 50) {
      this.expireOwned(now)
      const due = [...reminders.values()].filter(item => item.status === 'pending' && item.dueAt <= now)
        .sort((a, b) => a.dueAt - b.dueAt || a.createdAt - b.createdAt).slice(0, Math.max(0, Math.min(limit, 100)))
      return due.map(item => append({ ...item, status: 'claimed', updatedAt: now }))
    },
    markDelivered(id) {
      const item = reminders.get(id)
      if (!item || item.status !== 'claimed') return undefined
      const now = Date.now()
      return append({ ...item, status: 'delivered', updatedAt: now, deliveredAt: now })
    },
    markFailed(id, failure) {
      const item = reminders.get(id)
      if (!item || item.status !== 'claimed') return undefined
      return append({ ...item, status: 'failed', updatedAt: Date.now(), failure: failure.slice(0, 200) })
    },
    enqueueDashboardDelivery(reminder) {
      const current = reminders.get(reminder.id)
      if (current?.status !== 'claimed' || current.channel !== 'dashboard' || current.ownerId !== reminder.ownerId || current.sessionId !== reminder.sessionId || dashboardQueue.length >= 1000) return false
      dashboardQueue.push(clone(reminder))
      return true
    },
    claimedDue(now = Date.now(), limit = 50) {
      return [...reminders.values()].filter(item => item.status === 'claimed' && item.dueAt <= now)
        .sort((a, b) => a.dueAt - b.dueAt || a.createdAt - b.createdAt)
        .slice(0, Math.max(0, Math.min(limit, 100))).map(clone)
    },
    findByIntentionId(intentionId) {
      const item = [...reminders.values()].find(reminder => reminder.intentionId === intentionId)
      return item && clone(item)
    },
    markTriggered(id, intentionId) {
      const item = reminders.get(id)
      if (!item || (item.status !== 'pending' && item.status !== 'claimed')) return undefined
      return append({ ...item, status: 'triggered', intentionId, updatedAt: Date.now() })
    },
    takeDashboardDeliveries(ownerId, sessionId) {
      const matches: Reminder[] = []
      for (let i = dashboardQueue.length - 1; i >= 0; i--) {
        const item = dashboardQueue[i]!
        if (item.ownerId === ownerId && item.sessionId === sessionId) matches.push(...dashboardQueue.splice(i, 1))
      }
      return matches.reverse().map(clone)
    },
  }
}
