import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReminderStore } from '../dist/services/reminderStore.js'
import { createReminderActions } from '../dist/services/reminderActions.js'
import { EventBus } from '../dist/services/eventBus.js'
import { trustChannelMessage } from '../dist/services/channelIdentity.js'
import { deliverDueReminders } from '../dist/plugins/scheduled-rule-registry.js'
const dir = await mkdtemp(join(tmpdir(), 'carapace-reminders-'))
try {
  let now = Date.now()
  const store = createReminderStore(dir)
  const bus = new EventBus()
  const source = { text: '创建提醒' }
  trustChannelMessage(source, { senderId: 'auth-owner-a', sessionId: 'dashboard:auth-a', messageId: 'm1', text: source.text, receivedAt: now, expiresAt: now + 60 * 60_000 })
  bus.publish({ id: 'source-dashboard', source: 'dashboard', type: 'message', sessionId: 'dashboard:auth-a', data: source })
  const actions = createReminderActions({ store, eventBus: bus, enabled: true })
  const byName = (name) => actions.find(item => item.action === name)
  const input = (action, arguments_) => ({ action, arguments: arguments_, reason: JSON.stringify(arguments_), sourceEventId: 'source-dashboard', eventId: 'source-dashboard', conversationId: 'carapace-main', channelSessionId: 'dashboard:auth-a', actionExecutionId: action, decisionId: action, attentionId: 'i', ruleId: 'test', priority: 'normal', decidedAt: now })

  const invalid = await byName('reminder.create').execute(input('reminder.create', { text: 'bad', dueAt: new Date(now + 60_000).toISOString().slice(0, 16) }))
  assert.equal(invalid.error, 'INVALID_REMINDER_TIME')
  const gap = await byName('reminder.create').execute(input('reminder.create', { text: 'gap', local: '2026-03-08T02:30', timeZone: 'America/New_York' }))
  assert.equal(gap.error, 'INVALID_REMINDER_TIME')
  const fold = await byName('reminder.create').execute(input('reminder.create', { text: 'fold', local: '2026-11-01T01:30', timeZone: 'America/New_York' }))
  assert.equal(fold.error, 'INVALID_REMINDER_TIME')
  const created = await byName('reminder.create').execute(input('reminder.create', { text: '测试提醒', dueAt: new Date(now + 30_000).toISOString(), timeZone: 'UTC' }))
  assert.equal(created.success, true)
  const id = created.data.values.id
  assert.equal((await byName('reminder.list').execute(input('reminder.list', {}))).data.values.reminders.length, 1)
  const beyondSession = await byName('reminder.create').execute(input('reminder.create', { text: 'late', dueAt: new Date(now + 2 * 60 * 60_000).toISOString(), timeZone: 'UTC' }))
  assert.equal(beyondSession.error, 'REMINDER_EXCEEDS_AUTH_SESSION')

  const otherSource = { text: 'other' }
  trustChannelMessage(otherSource, { senderId: 'auth-owner-b', sessionId: 'dashboard:auth-b', messageId: 'm2', text: 'other', receivedAt: now })
  bus.publish({ id: 'source-dashboard-b', source: 'dashboard', type: 'message', sessionId: 'dashboard:auth-b', data: otherSource })
  const otherInput = { ...input('reminder.cancel', { id }), sourceEventId: 'source-dashboard-b', eventId: 'source-dashboard-b', channelSessionId: 'dashboard:auth-b' }
  assert.equal((await byName('reminder.cancel').execute(otherInput)).success, false)
  const feishuSource = { text: 'schedule' }
  trustChannelMessage(feishuSource, { senderId: 'feishu-owner', sessionId: 'feishu:direct', messageId: 'fm1', text: 'schedule', receivedAt: now, directMessage: true })
  bus.publish({ id: 'source-feishu', source: 'feishu', type: 'message', sessionId: 'feishu:direct', data: feishuSource })
  const localTarget = new Date(now + 2 * 60_000)
  const localParts = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(localTarget)
  const halfHourZone = await byName('reminder.create').execute({ ...input('reminder.create', { text: 'India reminder', local: localParts.replace(' ', 'T'), timeZone: 'Asia/Kolkata' }), sourceEventId: 'source-feishu', eventId: 'source-feishu', channelSessionId: 'feishu:direct' })
  assert.equal(halfHourZone.success, true)

  now += 31_000
  const due = store.claimDue(now)
  assert.equal(due.length, 1)
  assert.equal(store.claimDue(now).length, 0, 'the same reminder must not be claimed twice')
  store.enqueueDashboardDelivery(due[0])
  assert.equal(store.takeDashboardDeliveries('auth-owner-b', 'dashboard:auth-b').length, 0)
  assert.equal(store.takeDashboardDeliveries('auth-owner-a', 'dashboard:auth-a')[0].id, id)
  store.markDelivered(id)

  const restarted = createReminderStore(dir)
  assert.equal(restarted.get(id).status, 'delivered')
  const second = restarted.create({ ownerId: 'owner', sessionId: 'feishu:chat', channel: 'feishu', target: 'chat', dueAt: now + 1_000, timeZone: 'UTC', text: 'persist me' })
  const afterRestart = createReminderStore(dir)
  assert.equal(afterRestart.get(second.id).status, 'pending')
  assert.equal(afterRestart.claimDue(now + 1_001).length, 1)
  const expiredOwner = store.create({ ownerId: 'expired-owner', sessionId: 'dashboard:expired', channel: 'dashboard', target: 'expired', dueAt: now + 60_000, ownerExpiresAt: now - 1, timeZone: 'UTC', text: 'must be cancelled' })
  assert.equal(store.claimDue(now).length, 0)
  assert.equal(store.get(expiredOwner.id).status, 'cancelled')

  const sendStore = createReminderStore(dir)
  const sendReminder = sendStore.create({ ownerId: 'feishu-owner', sessionId: 'feishu:direct', channel: 'feishu', target: 'chat-direct', dueAt: Date.now() - 1, timeZone: 'UTC', text: 'delivered once' })
  const sent = []
  const fakeContext = { get(name) { return name === 'reminderStore' ? sendStore : name === 'feishu' ? { async sendToChat(target, text) { sent.push({ target, text }); return 'message-id' } } : undefined }, logger: { warn() {} } }
  await deliverDueReminders(fakeContext, bus)
  await deliverDueReminders(fakeContext, bus)
  assert.deepEqual(sent, [{ target: 'chat-direct', text: '提醒：delivered once' }])
  assert.equal(sendStore.get(sendReminder.id).status, 'delivered')
  bus.dispose()
  console.log('PASS reminder auth isolation, timezone validation, claim-once, private Dashboard queue and JSONL recovery')
} finally { await rm(dir, { recursive: true, force: true }) }
