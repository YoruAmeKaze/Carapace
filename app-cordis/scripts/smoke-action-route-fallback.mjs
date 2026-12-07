import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { EventBus } from '../dist/services/eventBus.js'
import { actionExecutor } from '../dist/plugins/action-executor.js'

const ctx = new Context()
ctx.logger.exporter({ colors: 0, levels: { default: 0 }, export() {} })
const bus = new EventBus()
ctx.provide('eventBus', bus)
const dispose = actionExecutor(ctx, { dryRun: false, filesystem: { readRoot: '', allowedPaths: [] }, runtime: {} })
try {
  let published
  const unsubscribe = bus.subscribe({ source: 'internal', type: 'action-result' }, event => { published = event })
  const source = { id: 'dashboard-input-1', text: '写入 test.txt', sessionId: 'dashboard:auth-test' }
  bus.publish({ id: source.id, source: 'dashboard', type: 'message', sessionId: source.sessionId, data: source })
  await new Promise(resolve => setImmediate(resolve))
  ctx.emit('carapace/action-result', {
    success: true, action: 'fs.write', decisionId: 'decision-1', executedAt: Date.now(),
    conversationId: 'carapace-main', channelSessionId: source.sessionId, actionExecutionId: 'execution-1',
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(published.sessionId, source.sessionId)
  assert.equal(published.data.dashboardMessageId, source.id)
  unsubscribe()
  console.log('PASS confirmed ActionResult reuses same channel session and recent Dashboard route')
} finally { dispose(); bus.dispose() }
