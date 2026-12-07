import type { ActionExecution, ActionHandler, ActionResult } from '../types/action.js'
import { channelIdentity } from './channelIdentity.js'
import type { EventBus } from './eventBus.js'
import type { ReminderStore } from './reminderStore.js'

const MAX_TEXT = 500
const MAX_REMINDERS_PER_OWNER = 50
const MAX_FUTURE_MS = 24 * 60 * 60_000

export interface ReminderActionOptions {
  store: ReminderStore
  eventBus: EventBus
  enabled: boolean
}

function success(input: ActionExecution, values: Record<string, unknown>, message: string): ActionResult {
  return { success: true, action: input.action, decisionId: input.decisionId, sourceEventId: input.sourceEventId ?? input.eventId, executedAt: Date.now(), message, data: { kind: 'reminder', values } }
}
function failure(input: ActionExecution, error: string): ActionResult {
  return { success: false, action: input.action, decisionId: input.decisionId, sourceEventId: input.sourceEventId ?? input.eventId, executedAt: Date.now(), error }
}
function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  return undefined
}
function validZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || zone.length > 100) return false
  try { new Intl.DateTimeFormat('en', { timeZone: zone }); return true } catch { return false }
}
function parseDueAt(args: Record<string, unknown>): { dueAt: number; timeZone: string } | undefined {
  const now = Date.now()
  let dueAt: number
  let timeZone: string
  if (typeof args.dueAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/u.test(args.dueAt)) {
    dueAt = Date.parse(args.dueAt)
    timeZone = typeof args.timeZone === 'string' && validZone(args.timeZone) ? args.timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } else if (typeof args.local === 'string' && validZone(args.timeZone)) {
    const match = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)$/u.exec(args.local)
    if (!match) return undefined
    const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]), hour = Number(match[4]), minute = Number(match[5])
    const wallEpoch = Date.UTC(year, month - 1, day, hour, minute)
    const wallCheck = new Date(wallEpoch)
    if (wallCheck.getUTCFullYear() !== year || wallCheck.getUTCMonth() + 1 !== month || wallCheck.getUTCDate() !== day || hour > 23 || minute > 59) return undefined
    const formatter = new Intl.DateTimeFormat('en', { timeZone: args.timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    const offsets = new Set<number>()
    for (let delta = -36; delta <= 36; delta += 3) {
      const probe = new Date(wallEpoch + delta * 3_600_000)
      const parts = Object.fromEntries(formatter.formatToParts(probe).filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)])) as Record<string, number>
      if (!['year', 'month', 'day', 'hour', 'minute', 'second'].every(key => Number.isFinite(parts[key]))) return undefined
      const localEpoch = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!)
      offsets.add(localEpoch - probe.getTime())
    }
    const matches = [...offsets].map(offset => wallEpoch - offset).filter(candidate => {
      const parts = formatter.formatToParts(new Date(candidate))
      const values = Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, part.value]))
      return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}` === args.local
    })
    if (matches.length !== 1) return undefined
    dueAt = matches[0]!
    timeZone = args.timeZone
  } else return undefined
  if (!Number.isSafeInteger(dueAt) || dueAt <= now || dueAt > now + MAX_FUTURE_MS) return undefined
  return { dueAt, timeZone }
}
function identityFor(input: ActionExecution, eventBus: EventBus) {
  const event = input.sourceEventId || input.eventId ? eventBus.get((input.sourceEventId ?? input.eventId)!) : undefined
  if (!event || event.sessionId !== input.channelSessionId || event.source !== 'dashboard' && event.source !== 'feishu') return undefined
  const identity = channelIdentity(event.data)
  if (!identity || identity.sessionId !== input.channelSessionId || identity.senderId.length === 0 || identity.receivedAt > Date.now() || Date.now() - identity.receivedAt > 5 * 60_000) return undefined
  if (event.source === 'feishu' && !identity.directMessage) return undefined
  if (event.source === 'dashboard' && !identity.sessionId.startsWith('dashboard:auth-')) return undefined
  return { identity, channel: event.source, target: event.source === 'feishu' ? event.sessionId!.slice('feishu:'.length) : identity.sessionId.slice('dashboard:'.length) }
}

export function createReminderActions(options: ReminderActionOptions): ActionHandler[] {
  if (!options.enabled) return []
  const create: ActionHandler = {
    name: 'reminder.create', action: 'reminder.create',
    llmDescription: '为当前已认证 Dashboard 会话或可信飞书私聊创建一次性文本提醒。参数：{"text":"提醒内容","dueAt":"ISO 时间（须带 Z 或 UTC 偏移）"}，或 {"text":"提醒内容","local":"YYYY-MM-DDTHH:mm","timeZone":"IANA 时区"}。仅未来 24 小时内；不执行 Action。',
    parameters: { type: 'object', properties: { text: { type: 'string' }, dueAt: { type: 'string' }, local: { type: 'string' }, timeZone: { type: 'string' } }, required: ['text'], additionalProperties: false },
    async execute(input) {
      const args = object(input.arguments) ?? object(safeJson(input.reason))
      if (!args || typeof args.text !== 'string' || !args.text.trim() || args.text.trim().length > MAX_TEXT) return failure(input, 'INVALID_REMINDER_TEXT')
      const due = parseDueAt(args)
      if (!due) return failure(input, 'INVALID_REMINDER_TIME')
      const trusted = identityFor(input, options.eventBus)
      if (!trusted) return failure(input, 'REMINDER_TRUSTED_DIRECT_SESSION_REQUIRED')
      if (trusted.channel === 'dashboard' && (!trusted.identity.expiresAt || due.dueAt > trusted.identity.expiresAt)) return failure(input, 'REMINDER_EXCEEDS_AUTH_SESSION')
      const reminder = options.store.create({
        ownerId: trusted.identity.senderId, sessionId: trusted.identity.sessionId,
        channel: trusted.channel as 'dashboard' | 'feishu', target: trusted.target, dueAt: due.dueAt, timeZone: due.timeZone,
        text: args.text.trim(),
        ...(trusted.identity.expiresAt ? { ownerExpiresAt: trusted.identity.expiresAt } : {}),
      })
      return success(input, { id: reminder.id, dueAt: reminder.dueAt, timeZone: reminder.timeZone, status: reminder.status }, `提醒已创建，将于 ${new Date(reminder.dueAt).toISOString()} 送达。`)
    },
  }
  const list: ActionHandler = {
    name: 'reminder.list', action: 'reminder.list',
    llmDescription: '列出当前已认证用户和会话的待执行提醒。参数为 {}。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(input) {
      const trusted = identityFor(input, options.eventBus)
      if (!trusted) return failure(input, 'REMINDER_TRUSTED_DIRECT_SESSION_REQUIRED')
      const items = options.store.list(trusted.identity.senderId, trusted.identity.sessionId).map(item => ({ id: item.id, text: item.text, dueAt: item.dueAt, timeZone: item.timeZone, status: item.status }))
      return success(input, { reminders: items }, `当前有 ${items.length} 条待执行提醒。`)
    },
  }
  const cancel: ActionHandler = {
    name: 'reminder.cancel', action: 'reminder.cancel',
    llmDescription: '取消当前已认证用户和会话的一条待执行提醒。参数：{"id":"reminder id"}。只能取消创建者自己的 pending 提醒。',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
    async execute(input) {
      const trusted = identityFor(input, options.eventBus)
      if (!trusted) return failure(input, 'REMINDER_TRUSTED_DIRECT_SESSION_REQUIRED')
      const args = object(input.arguments) ?? object(safeJson(input.reason))
      if (!args || typeof args.id !== 'string') return failure(input, 'INVALID_REMINDER_ID')
      const reminder = options.store.cancel(args.id, trusted.identity.senderId, trusted.identity.sessionId)
      return reminder ? success(input, { id: reminder.id, status: reminder.status }, '提醒已取消。') : failure(input, 'REMINDER_NOT_FOUND_OR_NOT_PENDING')
    },
  }
  return [create, list, cancel]
}

function safeJson(value: string): unknown { try { return JSON.parse(value) } catch { return undefined } }
