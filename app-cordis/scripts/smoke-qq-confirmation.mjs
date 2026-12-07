import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { EventBus } from '../dist/services/eventBus.js'
import { createIntentionStore } from '../dist/services/intentionStore.js'
import { trustQQEnvelope } from '../dist/services/channelIdentity.js'
import { actionExecutor } from '../dist/plugins/action-executor.js'

const previous = process.env.CARAPACE_IM_QQ_USER_ID
process.env.CARAPACE_IM_QQ_USER_ID = '12345'
const ctx = new Context()
ctx.logger.exporter({ colors: 0, levels: { default: 0 }, export() {} })
const bus = new EventBus()
ctx.provide('eventBus', bus)
ctx.provide('intentionStore', createIntentionStore({ dataDir: await mkdtemp(join(tmpdir(), 'carapace-qq-confirm-')) }))
let prompt = ''
ctx.provide('qqReplySender', { async sendReply(session, key, text) { assert.equal(session, 'qq:group'); assert.equal(key, 'route'); prompt = text; return { status: 'sent' } } })
const dispose = actionExecutor(ctx, { dryRun: false, filesystem: { readRoot: '' }, runtime: {} })
let executed = 0
ctx.actionExecutor.registry.register({ name: 'test.write', action: 'test.write', requiresConfirmation: true, async execute(input) { executed++; return { success: true, action: input.action, decisionId: input.decisionId, executedAt: Date.now() } } })
const publish = (id, senderId, text, trusted = true) => {
  const envelope = { direction: 'in', senderId, conversationId: 'group', messageId: id, content: text }
  if (trusted) trustQQEnvelope(envelope, 'route')
  bus.publish({ id, source: 'im.qq', type: 'im.message.received', data: { envelope }, sessionId: 'qq:group' })
}
const input = id => ({ action: 'test.write', actionExecutionId: `ax-${id}`, arguments: {}, reason: '', conversationId: 'carapace-main', channelSessionId: 'qq:group', sourceEventId: id, decisionId: id, attentionId: id, ruleId: 'test', priority: 'normal', decidedAt: Date.now() })
const pause = () => new Promise(resolve => setTimeout(resolve, 30))
try {
  publish('external', '54321', 'execute')
  assert.equal((await ctx.actionExecutor.executeAction(input('external'))).error, 'CONFIRMATION_IDENTITY_UNAVAILABLE')
  publish('forged', '12345', 'execute', false)
  assert.equal((await ctx.actionExecutor.executeAction(input('forged'))).error, 'CONFIRMATION_IDENTITY_UNAVAILABLE')
  publish('owner', '12345', 'execute')
  delete process.env.CARAPACE_IM_QQ_USER_ID
  assert.equal((await ctx.actionExecutor.executeAction(input('owner'))).error, 'CONFIRMATION_IDENTITY_UNAVAILABLE')
  process.env.CARAPACE_IM_QQ_USER_ID = '12345'
  assert.equal((await ctx.actionExecutor.executeAction(input('owner'))).error, 'CONFIRMATION_PENDING')
  const token = prompt.match(/确认 ([a-f0-9]{24})$/)?.[1]
  assert.ok(token)
  publish('external-reply', '54321', `确认 ${token}`)
  publish('forged-reply', '12345', `确认 ${token}`, false)
  await pause()
  assert.equal(executed, 0)
  delete process.env.CARAPACE_IM_QQ_USER_ID
  publish('owner-disabled', '12345', `确认 ${token}`)
  await pause()
  assert.equal(executed, 0)
  process.env.CARAPACE_IM_QQ_USER_ID = '12345'
  publish('owner-reply', '12345', `确认 ${token}`)
  await pause()
  assert.equal(executed, 1)
  publish('owner-replay', '12345', `确认 ${token}`)
  await pause()
  assert.equal(executed, 1)
  console.log('PASS QQ confirmation requires the configured owner and rejects forged or replayed approvals')
} finally {
  dispose?.()
  bus.dispose()
  if (previous === undefined) delete process.env.CARAPACE_IM_QQ_USER_ID
  else process.env.CARAPACE_IM_QQ_USER_ID = previous
}
