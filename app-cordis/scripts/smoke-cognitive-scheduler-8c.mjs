import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createCognitiveScheduler } from '../dist/services/cognitive-scheduler.js'
import { createWorkingMemoryVersions } from '../dist/services/workingMemoryVersions.js'
import { createTaskStateService } from '../dist/services/taskState.js'
import { createCognitionCore } from '../dist/services/cognition-core.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const attention = (id, sessionId, source = 'dashboard', extra = {}) => ({ id, sessionId, source, ruleId: 'message', priority: 'normal', action: 'ignore', reason: id, evaluatedAt: Date.now(), ...extra })
function fixture(options) {
  const ctx = new Context()
  ctx.logger.exporter({ colors: 0, levels: { default: 0 }, export() {} })
  ctx.provide('workingMemoryVersions', createWorkingMemoryVersions())
  const requests = []
  let active = 0
  ctx.on('carapace/cognition-request', request => {
    requests.push(request)
    active++
    ctx.emit('cognition/started', `session-${active}`, request.id)
  })
  const scheduler = createCognitiveScheduler(ctx, options)
  return { ctx, requests, scheduler, finish() { ctx.emit('cognition/completed', `session-${active}`, {}) } }
}

{
  const f = fixture()
  f.scheduler.enqueue(attention('a', 'dashboard:a'))
  await sleep(100)
  f.scheduler.enqueue(attention('b', 'dashboard:a'))
  await sleep(360)
  assert.deepEqual(f.requests.map(r => r.attentions.map(a => a.id)), [['a', 'b']])
  assert.equal(f.ctx.get('workingMemoryVersions').current('dashboard:a'), 2)
  f.scheduler.destroy()
  console.log('PASS burst merges in order and advances versions')
}
{
  const f = fixture()
  f.scheduler.enqueue(attention('running', 'dashboard:r', 'internal', { ruleId: 'internal-action-result' }))
  f.scheduler.enqueue(attention('legacy', undefined, 'pc', { ruleId: 'state' }))
  f.scheduler.enqueue(attention('a', 'dashboard:a'))
  f.scheduler.enqueue(attention('b', 'dashboard:b'))
  await sleep(350)
  f.finish()
  await sleep(20)
  assert.deepEqual(f.requests[1].attentions.map(a => a.id), ['a'])
  f.finish()
  await sleep(20)
  assert.deepEqual(f.requests[2].attentions.map(a => a.id), ['b'])
  f.finish()
  await sleep(20)
  assert.deepEqual(f.requests[3].attentions.map(a => a.id), ['legacy'])
  f.scheduler.destroy()
  console.log('PASS priority and strict session isolation')
}
{
  const f = fixture()
  const tasks = createTaskStateService()
  f.ctx.provide('taskState', tasks)
  f.scheduler.enqueue(attention('one', 'dashboard:a'))
  await sleep(350)
  const replacement = tasks.create('carapace-main', 'replacement')
  f.scheduler.enqueue(attention('two', 'dashboard:a'))
  await sleep(350)
  f.finish()
  await sleep(20)
  assert.equal(f.requests[1].taskId, replacement.taskId)
  f.scheduler.destroy()
  console.log('PASS task replacement refreshes request ownership')
}
{
  const f = fixture()
  f.scheduler.enqueue(attention('old', 'dashboard:a'))
  await sleep(350)
  f.scheduler.enqueue(attention('new', 'dashboard:a'))
  f.scheduler.requeue(f.requests[0])
  await sleep(350)
  f.finish()
  await sleep(20)
  assert.deepEqual(f.requests[1].attentions.map(a => a.id), ['old', 'new'])
  f.scheduler.destroy()
  console.log('PASS stale input returns ahead of new debt')
}
{
  const f = fixture({ mergeMs: 50, maxWaitMs: 120 })
  f.scheduler.enqueue(attention('m0', 'dashboard:a'))
  await sleep(40)
  f.scheduler.enqueue(attention('m1', 'dashboard:a'))
  await sleep(40)
  f.scheduler.enqueue(attention('m2', 'dashboard:a'))
  await sleep(55)
  assert.equal(f.requests.length, 1)
  assert.deepEqual(f.requests[0].attentions.map(a => a.id), ['m0', 'm1', 'm2'])
  f.scheduler.destroy()
  console.log('PASS sustained input respects maximum wait')
}
{
  const f = fixture({ mergeMs: 0, maxWaitMs: 0, agingMs: 5 })
  f.scheduler.enqueue(attention('running', 'r', 'internal', { ruleId: 'internal-action-result' }))
  f.scheduler.enqueue(attention('old-low', 'l', 'pc', { ruleId: 'state', priority: 'low' }))
  await sleep(80)
  f.scheduler.enqueue(attention('new-high', 'h', 'pc', { ruleId: 'state', priority: 'high' }))
  f.finish()
  await sleep(20)
  assert.equal(f.requests[1].attentions[0].id, 'old-low')
  f.scheduler.destroy()
  console.log('PASS aging prevents starvation')
}
{
  const f = fixture({ mergeMs: 0, maxWaitMs: 0 })
  const tasks = createTaskStateService()
  f.ctx.provide('taskState', tasks)
  const short = attention('short', 'dashboard:a')
  const long = attention('long', 'dashboard:a', 'dashboard', { reason: 'x'.repeat(1300), metadata: { pendingAction: { action: 'test' } } })
  assert.deepEqual(f.scheduler.estimateComplexity([short]), { estimatedRounds: 3, estimatedDurationMs: 30000 })
  assert.deepEqual(f.scheduler.estimateComplexity([long]), { estimatedRounds: 12, estimatedDurationMs: 180000 })
  f.scheduler.enqueue(long)
  assert.equal(tasks.getActive('carapace-main').continuationBudget.max, 12)
  for (let i = 0; i < 5; i++) {
    f.ctx.emit('cognition/completed', `session-${i + 1}`, { status: 'completed', durationMs: 31000 })
    if (i < 4) { await sleep(5); f.scheduler.enqueue(attention(`history-${i}`, 'dashboard:a')) }
  }
  assert.deepEqual(f.scheduler.estimateComplexity([long]), { estimatedRounds: 20, estimatedDurationMs: 300000 })
  assert.equal(tasks.getActive('carapace-main').continuationBudget.max, 12)
  f.scheduler.destroy()
  console.log('PASS dynamic estimate, history and stable task allocation')
}
