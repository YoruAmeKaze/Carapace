import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createCognitiveScheduler } from '../dist/services/cognitive-scheduler.js'
import { createCognitionCore } from '../dist/services/cognition-core.js'
import { createShortTermMemory } from '../dist/services/shortTermMemory.js'
import { createWorkingMemoryVersions } from '../dist/services/workingMemoryVersions.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const ctx = new Context()
ctx.logger.exporter({ colors: 0, levels: { default: 0 }, export() {} })
ctx.provide('workingMemoryVersions', createWorkingMemoryVersions())
const calls = [], outputs = [], requests = []
ctx.provide('llm', { chat: (messages, signal) => new Promise(resolve => calls.push({ resolve, signal })) })
const scheduler = createCognitiveScheduler(ctx, { mergeMs: 10, maxWaitMs: 30 })
ctx.provide('cognitiveScheduler', scheduler)
const core = createCognitionCore(ctx)
ctx.on('carapace/cognition-request', request => { requests.push(request); core.onCognitionRequest(request) })
ctx.on('carapace/cognition-output', output => outputs.push(output))
const make = id => ({ id, sessionId: 'dashboard:test', source: 'dashboard', ruleId: 'message', priority: 'normal', action: 'ignore', reason: id, evaluatedAt: Date.now() })
scheduler.enqueue(make('first'))
await sleep(40)
assert.equal(calls.length, 1)
scheduler.enqueue(make('supplement'))
ctx.emit('dashboard/message', { sessionId: 'test' })
assert.equal(calls[0].signal.aborted, false)
calls[0].resolve(JSON.stringify({ type: 'message', text: 'stale', next: 'done' }))
await sleep(60)
assert.equal(outputs.length, 0)
assert.equal(calls.length, 2)
assert.deepEqual(requests[1].attentions.map(a => a.id), ['first', 'supplement'])
calls[1].resolve(JSON.stringify({ type: 'message', text: 'fresh', next: 'done' }))
await sleep(40)
assert.equal(outputs.length, 1)
assert.equal(outputs[0].output, 'fresh')
assert.equal(scheduler.isCognitionRunning(), false)
scheduler.destroy()
console.log('PASS ordinary supplement does not abort; stale input and debt are reconciled')

{
  const c = new Context()
  c.logger.exporter({ colors: 0, levels: { default: 0 }, export() {} })
  c.provide('workingMemoryVersions', createWorkingMemoryVersions())
  const pending = [], scheduled = []
  c.provide('llm', { chat: (messages, signal) => new Promise((resolve, reject) => {
    pending.push({ resolve, signal })
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  }) })
  const s = createCognitiveScheduler(c, { mergeMs: 5, maxWaitMs: 10 })
  c.provide('cognitiveScheduler', s)
  const engine = createCognitionCore(c)
  c.provide('cognitionCore', engine)
  c.on('carapace/cognition-request', request => { scheduled.push(request); engine.onCognitionRequest(request) })
  s.enqueue(make('preempted'))
  await sleep(30)
  assert.equal(pending.length, 1)
  s.enqueue({ ...make('urgent'), priority: 'urgent', sessionId: 'dashboard:other' })
  assert.equal(s.preemptActive(), true)
  await sleep(40)
  assert.equal(pending[0].signal.aborted, true)
  assert.equal(scheduled[1].attentions[0].id, 'urgent')
  pending[1].resolve(JSON.stringify({ type: 'message', text: 'urgent', next: 'done' }))
  await sleep(40)
  assert.equal(scheduled[2].attentions[0].id, 'preempted')
  pending[2].resolve(JSON.stringify({ type: 'message', text: 'retried', next: 'done' }))
  await sleep(30)
  s.destroy()
  console.log('PASS explicit preemption aborts and requeues original request')
}
{
  const memory = createShortTermMemory()
  memory.ingest({ id: 'qq-event', source: 'im.qq', type: 'im.message.received', timestamp: Date.now(), data: { envelope: { conversationId: 'chat', content: 'hello' } } })
  assert.equal(memory.getVersion('qq:chat'), 1)
  assert.equal(memory.getSnapshot().recentEvents[0].text, 'hello')
  memory.ingest({ id: 'reply', source: 'carapace', type: 'conversation-reply', sessionId: 'qq:chat', timestamp: Date.now(), data: { text: 'reply' } })
  assert.equal(memory.getVersion('qq:chat'), 1)
  memory.destroy()
  console.log('PASS QQ envelope memory and own reply isolation')
}
