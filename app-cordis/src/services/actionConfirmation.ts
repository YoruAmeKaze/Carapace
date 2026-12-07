import { randomBytes } from 'node:crypto'
import type { ActionExecution, ActionHandler, ActionResult } from '../types/action.js'
import type { ChannelIdentity } from './channelIdentity.js'
import type { IntentionStore } from '../types/intention.js'

const TTL = 5 * 60_000
interface Pending {
  identity: Readonly<ChannelIdentity>
  action: ActionExecution
  handler: ActionHandler
  expiresAt: number
  execute: () => Promise<ActionResult>
  state: 'sending' | 'waiting' | 'executing'
  intentionId: string
  store: IntentionStore
  timer?: ReturnType<typeof setTimeout>
  cancelDelivery?: () => void
}
export interface ConfirmationDeps {
  identify(sourceEventId: string | undefined): Readonly<ChannelIdentity> | undefined
  request(identity: Readonly<ChannelIdentity>, text: string): Promise<boolean>
  publish(result: ActionResult): void
  isRegistered(handler: ActionHandler): boolean
  getStore(): IntentionStore | undefined
  onStoreError?(): void
}

export function createActionConfirmation(deps: ConfirmationDeps) {
  const pending = new Map<string, Pending>()
  const preparing = new Set<string>()
  let disposed = false
  function finish(token: string, entry: Pending, outcome: 'resolved' | 'cancelled', reason: string): void {
    pending.delete(token)
    clearTimeout(entry.timer)
    entry.cancelDelivery?.()
    try { entry.store.finishConfirmation(entry.intentionId, outcome, reason) }
    catch { deps.onStoreError?.() }
  }
  function prune(now = Date.now()): void {
    for (const [token, entry] of pending) {
      if (entry.expiresAt <= now && entry.state !== 'executing') finish(token, entry, 'cancelled', 'confirmation timed out')
    }
  }
  function failure(input: ActionExecution, error: string): ActionResult {
    return { action: input.action, decisionId: input.decisionId, sourceEventId: input.sourceEventId ?? input.eventId, executedAt: Date.now(), success: false, error }
  }
  return {
    async request(input: ActionExecution, handler: ActionHandler): Promise<ActionResult> {
      prune()
      const identity = deps.identify(input.sourceEventId ?? input.eventId)
      if (!identity || identity.sessionId !== input.channelSessionId || !identity.senderId || !identity.messageId || Date.now() - identity.receivedAt > TTL) return failure(input, 'CONFIRMATION_IDENTITY_UNAVAILABLE')
      const identityKey = JSON.stringify([identity.sessionId, identity.senderId])
      if (pending.size + preparing.size >= 100) return failure(input, 'CONFIRMATION_CAPACITY_EXCEEDED')
      if (preparing.has(identityKey) || [...pending.values()].some(entry => entry.identity.sessionId === identity.sessionId && entry.identity.senderId === identity.senderId)) return failure(input, 'CONFIRMATION_ALREADY_PENDING')
      let action: ActionExecution
      try {
        action = structuredClone(input)
        if (JSON.stringify(action.arguments).length > 4000) return failure(input, 'CONFIRMATION_ARGUMENTS_TOO_LARGE')
      } catch { return failure(input, 'CONFIRMATION_ARGUMENTS_INVALID') }
      if (disposed) return failure(input, 'CONFIRMATION_UNAVAILABLE')
      const store = deps.getStore()
      if (!store) return failure(input, 'CONFIRMATION_STORE_UNAVAILABLE')
      const prepare = handler.prepareConfirmation
      let prepared: Awaited<ReturnType<NonNullable<ActionHandler['prepareConfirmation']>>> | undefined
      const requestDeadline = Date.now() + TTL
      if (prepare) {
        preparing.add(identityKey)
        let timeout: ReturnType<typeof setTimeout> | undefined
        try {
          prepared = await Promise.race([
            Promise.resolve().then(() => prepare.call(handler, structuredClone(action), identity)),
            new Promise<never>((_resolve, reject) => {
              timeout = setTimeout(() => reject(new Error('confirmation preview timed out')), TTL)
              timeout.unref?.()
            }),
          ])
        } catch { return failure(input, 'CONFIRMATION_PREVIEW_UNAVAILABLE') }
        finally { clearTimeout(timeout); preparing.delete(identityKey) }
        if (!prepared || typeof prepared.summary !== 'string' || !prepared.summary.trim() || prepared.summary.length > 3500 || typeof prepared.execute !== 'function' || !Number.isFinite(prepared.expiresAt) || prepared.expiresAt <= Date.now()) return failure(input, 'CONFIRMATION_PREVIEW_UNAVAILABLE')
        if (disposed || !deps.isRegistered(handler) || Date.now() >= requestDeadline || Date.now() - identity.receivedAt > TTL) return failure(input, 'CONFIRMATION_UNAVAILABLE')
        prune()
        if (pending.size + preparing.size >= 100) return failure(input, 'CONFIRMATION_CAPACITY_EXCEEDED')
        if ([...pending.values()].some(entry => entry.identity.sessionId === identity.sessionId && entry.identity.senderId === identity.senderId)) return failure(input, 'CONFIRMATION_ALREADY_PENDING')
      }
      const token = randomBytes(12).toString('hex')
      const expiresAt = Math.min(requestDeadline, prepared?.expiresAt ?? requestDeadline)
      let intentionId: string
      try {
        intentionId = store.create({
          source: 'user_request',
          triggerId: `action-confirmation:${randomBytes(16).toString('hex')}`,
          priority: input.priority === 'urgent' ? 'urgent' : input.priority === 'high' ? 'high' : input.priority === 'low' ? 'low' : 'normal',
          status: 'pending_confirm',
          summary: `确认执行 ${action.action}`,
          channelSessionId: identity.sessionId,
          pendingAction: { action: action.action, arguments: {}, requiresConfirmation: true },
          expiresAt,
        }).intentionId
      } catch {
        deps.onStoreError?.()
        return failure(input, 'CONFIRMATION_STORE_UNAVAILABLE')
      }
      const entry: Pending = { identity, action, handler, expiresAt, execute: prepared ? () => prepared!.execute() : () => handler.execute(structuredClone(action)), state: 'sending', intentionId, store }
      pending.set(token, entry)
      let expireDelivery!: (sent: boolean) => void
      const deliveryDeadline = new Promise<boolean>(resolve => { expireDelivery = resolve })
      entry.cancelDelivery = () => expireDelivery(false)
      entry.timer = setTimeout(() => {
        expireDelivery(false)
        if (pending.get(token) === entry && entry.state !== 'executing') finish(token, entry, 'cancelled', 'confirmation timed out')
      }, Math.max(0, expiresAt - Date.now()))
      entry.timer.unref?.()
      const prompt = `请确认执行 ${action.action}，${prepared ? prepared.summary : `参数：${JSON.stringify(action.arguments)}`}。请在有效期内回复：确认 ${token}`
      let sent = false
      try { sent = await Promise.race([deliveryDeadline, deps.request(identity, prompt)]) } catch { /* delivery remains unconfirmed */ }
      if (!sent || pending.get(token) !== entry || entry.expiresAt <= Date.now()) {
        if (pending.get(token) === entry) finish(token, entry, 'cancelled', 'confirmation request failed or timed out')
        return failure(input, 'CONFIRMATION_REQUEST_FAILED')
      }
      try {
        if (store.get(intentionId)?.status !== 'pending_confirm') {
          finish(token, entry, 'cancelled', 'confirmation no longer pending')
          return failure(input, 'CONFIRMATION_REQUEST_FAILED')
        }
      } catch {
        finish(token, entry, 'cancelled', 'confirmation store unavailable')
        return failure(input, 'CONFIRMATION_STORE_UNAVAILABLE')
      }
      entry.state = 'waiting'
      return failure(input, 'CONFIRMATION_PENDING')
    },
    async accept(identity: Readonly<ChannelIdentity>): Promise<boolean> {
      prune()
      const match = /^确认\s+([a-f0-9]{24})$/u.exec(identity.text.trim())
      if (!match) return false
      const entry = pending.get(match[1]!)
      if (!entry || entry.state !== 'waiting' || entry.expiresAt <= Date.now() || identity.sessionId !== entry.identity.sessionId || identity.senderId !== entry.identity.senderId || identity.messageId === entry.identity.messageId || identity.receivedAt < entry.identity.receivedAt) return false
      try {
        const intention = entry.store.get(entry.intentionId)
        if (!intention || intention.status !== 'pending_confirm' || intention.expiresAt <= Date.now() || !entry.store.beginConfirmation(entry.intentionId)) {
          finish(match[1]!, entry, 'cancelled', 'confirmation no longer pending')
          return false
        }
      } catch {
        finish(match[1]!, entry, 'cancelled', 'confirmation store unavailable')
        return false
      }
      entry.state = 'executing'
      clearTimeout(entry.timer)
      let outcome: 'resolved' | 'cancelled' = 'cancelled'
      let reason = 'confirmed action failed'
      try {
        if (!deps.isRegistered(entry.handler)) {
          deps.publish(failure(entry.action, 'CONFIRMED_ACTION_UNAVAILABLE'))
          return true
        }
        const result = await entry.execute()
        if (result.success) { outcome = 'resolved'; reason = 'confirmed action completed' }
        deps.publish({ ...result, action: entry.action.action, decisionId: entry.action.decisionId, sourceEventId: entry.action.sourceEventId ?? entry.action.eventId, conversationId: entry.action.conversationId, channelSessionId: entry.action.channelSessionId, actionExecutionId: entry.action.actionExecutionId, requestId: entry.action.requestId, taskId: entry.action.taskId, cognitionId: entry.action.cognitionId, generation: entry.action.generation, intentionIds: entry.action.intentionIds })
      } catch {
        deps.publish(failure(entry.action, 'CONFIRMED_ACTION_FAILED'))
      } finally { finish(match[1]!, entry, outcome, reason) }
      return true
    },
    dispose() {
      disposed = true
      for (const [token, entry] of pending) if (entry.state !== 'executing') finish(token, entry, 'cancelled', 'confirmation service stopped')
    },
  }
}
