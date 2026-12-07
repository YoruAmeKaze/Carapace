import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { EventBus } from '../dist/services/eventBus.js'
import { scheduledRuleRegistry } from '../dist/plugins/scheduled-rule-registry.js'

const ctx = new Context()
ctx.logger.exporter({ colors: 0, levels: { default: 2 }, export() {} })
const bus = new EventBus()
ctx.provide('eventBus', bus)
ctx.provide('worldState', { getState: () => ({ user: {}, device: {}, time: {}, extensions: {}, lastUpdated: 0 }) })
ctx.provide('cognitiveScheduler', {})
ctx.provide('cognitionCore', {})
const now = Date.now()
const make = (id, status, extra = {}) => ({ intentionId: id, status, source: 'cognition', priority: 'high', summary: id, createdAt: now, updatedAt: now, expiresAt: now + 600_000, ...extra })
const records = new Map([
  ['ordinary', make('ordinary', 'pending', { channelSessionId: 'qq:1' })],
  ['deferred', make('deferred', 'deferred', { deferUntil: now - 1 })],
  ['expired', make('expired', 'pending', { expiresAt: now - 1 })],
  ['write', make('write', 'pending', { pendingAction: { action: 'write', arguments: {}, requiresConfirmation: true } })],
  ['timeout', make('timeout', 'pending_confirm', { updatedAt: now - 301_000 })],
])
const store = {
  query: ({ status }) => [...records.values()].filter((i) => i.status === status),
  update(id, patch) { const i = records.get(id); Object.assign(i, patch, { updatedAt: Date.now() }); return i },
  activate(id) { return this.update(id, { status: 'active' }) },
  wakeDeferred(time) { for (const i of records.values()) if (i.status === 'deferred' && i.deferUntil <= time) this.update(i.intentionId, { status: 'pending' }) },
  expireStale(time) { for (const i of records.values()) if (['pending', 'deferred'].includes(i.status) && i.expiresAt <= time) this.update(i.intentionId, { status: 'expired' }) },
}
ctx.provide('intentionStore', store)
const attentions = []
ctx.on('carapace/attention', (item) => attentions.push(item))
ctx.plugin(scheduledRuleRegistry, {})
await new Promise((resolve) => setTimeout(resolve, 50))
const tick = async () => {
  bus.publish({ source: 'scheduler', type: 'scheduler:tick' })
  await new Promise((resolve) => setTimeout(resolve, 30))
}
await tick()
await tick()
assert.deepEqual(attentions.map((i) => i.id).sort(), ['intention:deferred', 'intention:ordinary'])
const ordinary = attentions.find((i) => i.id === 'intention:ordinary')
assert.equal(ordinary.metadata.intentionId, 'ordinary')
assert.equal(ordinary.sessionId, 'qq:1')
assert.equal(ordinary.priority, 'high')
assert.equal(records.get('expired').status, 'expired')
assert.equal(records.get('write').status, 'pending_confirm')
assert.equal(records.get('timeout').status, 'cancelled')
const requests = bus.recent(100, { source: 'intention', type: 'intention.confirmation.requested' })
assert.equal(requests.length, 1)
assert.equal(requests[0].data.intentionId, 'write')

const disconnected = new Context()
disconnected.logger.exporter({ colors: 0, levels: { default: 2 }, export() {} })
const disconnectedBus = new EventBus()
disconnected.provide('eventBus', disconnectedBus)
disconnected.provide('worldState', { getState: () => ({}) })
let activatedWithoutConsumer = false
const disconnectedItem = make('no-consumer', 'pending')
disconnected.provide('intentionStore', {
  wakeDeferred() {}, expireStale() {},
  query({ status }) { return status === 'pending' ? [disconnectedItem] : [] },
  activate() { activatedWithoutConsumer = true },
})
disconnected.plugin(scheduledRuleRegistry, {})
await new Promise((resolve) => setTimeout(resolve, 50))
disconnectedBus.publish({ source: 'scheduler', type: 'scheduler:tick' })
await new Promise((resolve) => setTimeout(resolve, 30))
assert.equal(activatedWithoutConsumer, false)
console.log('PASS intention scheduler wakeup, confirmation gate, timeout, and duplicate ticks')
