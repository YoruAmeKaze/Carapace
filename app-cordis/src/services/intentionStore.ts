import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Intention, IntentionPriority, IntentionStore } from '../types/intention.js'

export interface IntentionStoreOptions {
  dataDir: string
  ttlMs?: number
  compactThreshold?: number
}

type Patch = Parameters<IntentionStore['update']>[1]
type LogEntry = { op: 'create', intention: Intention } | { op: 'update', intentionId: string, patch: Record<string, unknown> }
const fields: (keyof Patch)[] = ['status', 'priority', 'deferUntil', 'resolvedAt', 'reason', 'pendingAction', 'channelSessionId', 'summary']
const priority: Record<IntentionPriority, number> = { urgent: 0, high: 1, normal: 2, low: 3 }
const clone = <T>(value: T): T => structuredClone(value)

export function createIntentionStore({ dataDir, ttlMs = 86_400_000, compactThreshold = 1000 }: IntentionStoreOptions): IntentionStore {
  const logPath = join(dataDir, 'intentions.jsonl')
  const snapshotPath = join(dataDir, 'intentions.snapshot.json')
  const intentions = new Map<string, Intention>()
  const executingConfirmations = new Set<string>()
  let lineCount = 0
  const omitted = new Set<string>()

  function saveSnapshot(compact: boolean): void {
    mkdirSync(dataDir, { recursive: true })
    const snapshot = [...intentions.values()].filter(item => !compact || (item.status !== 'expired' && item.status !== 'cancelled'))
    const log = existsSync(logPath) ? readFileSync(logPath) : Buffer.alloc(0)
    const temporary = `${snapshotPath}.${randomUUID()}.tmp`
    writeFileSync(temporary, JSON.stringify({ intentions: snapshot, logBytes: log.length, logHash: createHash('sha256').update(log).digest('hex') }), 'utf8')
    renameSync(temporary, snapshotPath)
    omitted.clear()
    if (compact) {
      for (const item of intentions.values()) if (item.status === 'expired' || item.status === 'cancelled') omitted.add(item.intentionId)
      writeFileSync(logPath, '', 'utf8')
      lineCount = 0
    }
  }

  function compactIfNeeded(): void {
    if (lineCount > compactThreshold) saveSnapshot(true)
  }

  function append(entry: LogEntry): void {
    mkdirSync(dataDir, { recursive: true })
    let separator = ''
    if (existsSync(logPath)) {
      const fd = openSync(logPath, 'r')
      try {
        const size = fstatSync(fd).size
        if (size > 0) {
          const lastByte = Buffer.alloc(1)
          readSync(fd, lastByte, 0, 1, size - 1)
          if (lastByte[0] !== 10) separator = '\n'
        }
      } finally { closeSync(fd) }
    }
    appendFileSync(logPath, `${separator}${JSON.stringify(entry)}\n`, 'utf8')
    lineCount++
  }

  function update(id: string, patch: Patch, terminalConfirmation = false): Intention | undefined {
    const current = intentions.get(id)
    if (!current) return undefined
    if (!terminalConfirmation && executingConfirmations.has(id)) return undefined
    const nextStatus = patch.status ?? current.status
    const nextAction = Object.prototype.hasOwnProperty.call(patch, 'pendingAction') ? patch.pendingAction : current.pendingAction
    if (current.status === 'pending_confirm') {
      // A waiting request is immutable: edits could change what the user approved
      // or move the scheduler's timeout. Only cancellation is permitted.
      if (terminalConfirmation) {
        if (!['resolved', 'cancelled'].includes(nextStatus) || Object.keys(patch).some(key => !['status', 'reason', 'resolvedAt'].includes(key))) return undefined
      } else if (nextStatus !== 'cancelled' || Object.keys(patch).some(key => key !== 'status' && key !== 'reason')) return undefined
    }
    if (current.status !== 'pending_confirm' && nextStatus === 'pending_confirm' && Object.keys(patch).some(key => key !== 'status')) return undefined
    if (current.pendingAction?.requiresConfirmation && !nextAction?.requiresConfirmation) return undefined
    if (nextStatus === 'active' && (nextAction?.requiresConfirmation || current.expiresAt <= Date.now() || (current.status === 'deferred' && (current.deferUntil === undefined || current.deferUntil > Date.now())))) return undefined
    const changes: Record<string, unknown> = {}
    for (const key of fields) if (Object.prototype.hasOwnProperty.call(patch, key)) changes[key] = clone(patch[key])
    changes.updatedAt = Date.now()
    // Null in a log patch represents a cleared optional field.
    const logged = Object.fromEntries(Object.entries(changes).map(([key, value]) => [key, value === undefined ? null : value]))
    if (omitted.has(id)) {
      append({ op: 'create', intention: current })
      omitted.delete(id)
    }
    append({ op: 'update', intentionId: id, patch: logged })
    const next = { ...current, ...changes } as Intention
    intentions.set(id, next)
    compactIfNeeded()
    return clone(next)
  }

  return {
    create(input) {
      if (input.status === 'active' && input.pendingAction?.requiresConfirmation) throw new Error('Cannot activate an intention requiring confirmation')
      const now = Date.now()
      const intention: Intention = { ...clone(input), intentionId: randomUUID(), createdAt: now, updatedAt: now, expiresAt: input.expiresAt ?? now + ttlMs }
      append({ op: 'create', intention })
      intentions.set(intention.intentionId, intention)
      compactIfNeeded()
      return clone(intention)
    },
    beginConfirmation(id) {
      const item = intentions.get(id)
      if (!item || item.status !== 'pending_confirm' || !item.triggerId?.startsWith('action-confirmation:') || item.expiresAt <= Date.now() || executingConfirmations.has(id)) return false
      executingConfirmations.add(id)
      return true
    },
    finishConfirmation(id, outcome, reason) {
      const item = intentions.get(id)
      if (!item || item.status !== 'pending_confirm' || !item.triggerId?.startsWith('action-confirmation:')) return undefined
      if (outcome === 'resolved' && !executingConfirmations.has(id)) return undefined
      try {
        return outcome === 'resolved'
          ? update(id, { status: 'resolved', resolvedAt: Date.now(), reason }, true)
          : update(id, { status: 'cancelled', reason }, true)
      } finally { executingConfirmations.delete(id) }
    },
    get(id) { const item = intentions.get(id); return item && clone(item) },
    query(q) {
      const now = Date.now()
      const statuses = q.status === undefined ? undefined : Array.isArray(q.status) ? q.status : [q.status]
      const result = [...intentions.values()].filter(item =>
        (!statuses || statuses.includes(item.status)) &&
        (q.source === undefined || item.source === q.source) &&
        (q.priority === undefined || item.priority === q.priority) &&
        (q.channelSessionId === undefined || item.channelSessionId === q.channelSessionId) &&
        (!q.excludeExpired || item.expiresAt > now),
      ).sort((a, b) => priority[a.priority] - priority[b.priority] || a.createdAt - b.createdAt)
      return clone(q.limit === undefined ? result : result.slice(0, Math.max(0, q.limit)))
    },
    update(id, patch) { return update(id, patch) },
    activate(id) {
      const item = intentions.get(id)
      if (!item || !['pending', 'deferred'].includes(item.status) || item.pendingAction?.requiresConfirmation || item.expiresAt <= Date.now() || (item.status === 'deferred' && (item.deferUntil === undefined || item.deferUntil > Date.now()))) return undefined
      return update(id, { status: 'active', deferUntil: undefined })
    },
    resolve(id, reason) {
      if (intentions.get(id)?.status !== 'active') return undefined
      return update(id, { status: 'resolved', resolvedAt: Date.now(), ...(reason === undefined ? {} : { reason }) })
    },
    defer(id, deferUntil, reason) {
      const item = intentions.get(id)
      if (!item || !['pending', 'active', 'deferred'].includes(item.status)) return undefined
      return update(id, { status: 'deferred', deferUntil, ...(reason === undefined ? {} : { reason }) })
    },
    expireStale(now = Date.now()) {
      let count = 0
      for (const item of intentions.values()) {
        if (item.expiresAt > now) continue
        if (item.status === 'pending_confirm') {
          if (update(item.intentionId, { status: 'cancelled', reason: 'intention expired while awaiting confirmation' })) count++
        } else if (item.status === 'pending' || item.status === 'deferred') {
          if (update(item.intentionId, { status: 'expired', deferUntil: undefined })) count++
        }
      }
      return count
    },
    wakeDeferred(now = Date.now()) {
      let count = 0
      for (const item of intentions.values()) if (item.status === 'deferred' && item.deferUntil !== undefined && item.deferUntil <= now && item.expiresAt > now) {
        update(item.intentionId, { status: 'pending', deferUntil: undefined }); count++
      }
      return count
    },
    async load() {
      const loaded = new Map<string, Intention>()
      let offset = 0
      let prefixHash = ''
      if (existsSync(snapshotPath)) {
        const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as { intentions: Intention[], logBytes: number, logHash: string }
        for (const item of snapshot.intentions) loaded.set(item.intentionId, item)
        offset = snapshot.logBytes
        prefixHash = snapshot.logHash
      }
      let count = 0
      const log = existsSync(logPath) ? readFileSync(logPath) : Buffer.alloc(0)
      const prefixMatches = offset <= log.length && createHash('sha256').update(log.subarray(0, offset)).digest('hex') === prefixHash
      const replay = prefixMatches ? log.subarray(offset) : log
      if (prefixMatches) count = log.subarray(0, offset).toString('utf8').split(/\r?\n/u).filter(line => line.trim()).length
      for (const line of replay.toString('utf8').split(/\r?\n/u)) {
        if (!line.trim()) continue
        count++
        let entry: LogEntry
        try { entry = JSON.parse(line) as LogEntry } catch { continue }
        if (!entry || typeof entry !== 'object') continue
        if (entry.op === 'create' && entry.intention?.intentionId) loaded.set(entry.intention.intentionId, entry.intention)
        else if (entry.op === 'update' && entry.patch && loaded.has(entry.intentionId)) {
          const patch = Object.fromEntries(Object.entries(entry.patch).map(([key, value]) => [key, value === null ? undefined : value]))
          loaded.set(entry.intentionId, { ...loaded.get(entry.intentionId)!, ...patch })
        }
      }
      intentions.clear()
      executingConfirmations.clear()
      omitted.clear()
      for (const [id, item] of loaded) intentions.set(id, item)
      lineCount = count
      for (const item of intentions.values()) {
        if (item.status === 'active') update(item.intentionId, { status: 'pending' })
        else if (item.status === 'pending_confirm' && item.triggerId?.startsWith('action-confirmation:')) update(item.intentionId, { status: 'cancelled', reason: 'confirmation interrupted by restart' })
      }
    },
    async persist() {
      saveSnapshot(lineCount > compactThreshold)
    },
  }
}
