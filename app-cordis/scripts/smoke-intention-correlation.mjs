import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { EventBus } from '../dist/services/eventBus.js'
import { createAttentionEngine } from '../dist/services/attention.js'
import { getInitialState } from '../dist/services/worldState.js'
import { createCognitiveScheduler } from '../dist/services/cognitive-scheduler.js'
import { createCognitionCore } from '../dist/services/cognition-core.js'
import { cognitionOutputPlugin } from '../dist/plugins/cognition-output-plugin.js'
import { actionExecutor } from '../dist/plugins/action-executor.js'

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const action = JSON.stringify({ action: 'test.action', reason: 'test', arguments: {} })
const done = JSON.stringify({ type: 'message', text: 'Finished', next: 'done' })

async function run(responses, success = true, { executor = true } = {}) {
  const ctx = new Context()
  ctx.logger.exporter({ colors: 0, levels: { default: 1 }, export() {} })
  const bus = new EventBus()
  const state = getInitialState(Date.now())
  const changes = []
  const outputs = []
  const results = []
  const executions = []
  ctx.provide('eventBus', bus)
  ctx.provide('feishu', { sendToChat: async () => undefined })
  ctx.provide('intentionStore', {
    resolve(id) { changes.push(['resolve', id]) },
    defer(id) { changes.push(['defer', id]) },
  })
  ctx.provide('llm', { chat: async () => responses.shift() ?? done })
  if (executor) {
    await ctx.plugin(actionExecutor, { filesystem: {}, location: { enabled: false }, dryRun: true })
    ctx.get('actionExecutor').registry.register({
      name: 'test', action: 'test.action',
      async execute(input) {
        executions.push(input)
        return { success, action: input.action, decisionId: input.decisionId, executedAt: Date.now(), ...(success ? {} : { error: 'failed' }), intentionIds: ['forged'] }
      },
    })
  }
  await ctx.plugin(cognitionOutputPlugin, { runtime: { enabled: true } })
  const scheduler = createCognitiveScheduler(ctx)
  const core = createCognitionCore(ctx)
  const attention = createAttentionEngine()
  ctx.on('carapace/cognition-request', (request) => core.onCognitionRequest(request))
  ctx.on('carapace/cognition-output', (output) => outputs.push(output))
  ctx.on('carapace/action-result', (result) => results.push(result))
  bus.subscribe({ source: 'internal', type: 'action-result' }, (event) => {
    for (const item of attention.evaluate({ event, state })) {
      if (item.ruleId === 'internal-action-result') scheduler.enqueue(item)
    }
  })
  scheduler.enqueue({ id: 'wake', ruleId: 'intention.wake', source: 'intention', priority: 'normal', reason: 'check', action: 'process_intention', metadata: { intentionId: 'intention-1' }, stateSnapshot: state, evaluatedAt: Date.now() })
  await wait(160)
  scheduler.destroy()
  return { changes, outputs, results, executions }
}

const success = await run([action, action, done])
assert.deepEqual(success.executions.map((input) => input.intentionIds), [['intention-1'], ['intention-1']])
assert.deepEqual(success.results.map((result) => result.intentionIds), [['intention-1'], ['intention-1']])
assert.deepEqual(success.changes, [['resolve', 'intention-1']])
const failure = await run([action, done], false)
assert.deepEqual(failure.changes, [['defer', 'intention-1']])
assert.equal(failure.executions.length, 1)
const unavailable = await run([action], true, { executor: false })
assert.deepEqual(unavailable.changes, [['defer', 'intention-1']])
assert.equal(unavailable.executions.length, 0)
const rejected = await run([JSON.stringify({ action: 'INVALID', reason: 'test' }), done])
assert.deepEqual(rejected.changes, [['defer', 'intention-1']])
assert.equal(rejected.executions.length, 0)
const noop = await run(['/act:no_action:nothing to do'])
assert.deepEqual(noop.changes, [['defer', 'intention-1']])
assert.equal(noop.results[0].action, 'no_action')

// Distinct intention wakeups queued during a running cognition must not share an action.
{
  const ctx = new Context()
  ctx.logger.exporter({ colors: 0, levels: { default: 1 }, export() {} })
  const scheduler = createCognitiveScheduler(ctx)
  const requests = []
  ctx.on('carapace/cognition-request', (request) => { requests.push(request); ctx.emit('cognition/started', request.id, request.id) })
  const make = (id) => ({ id, ruleId: 'intention.wake', reason: id, priority: 'normal', action: 'ignore', sessionId: 'same', metadata: { intentionId: id }, stateSnapshot: getInitialState(Date.now()), evaluatedAt: Date.now() })
  scheduler.enqueue(make('one'))
  scheduler.enqueue(make('two'))
  scheduler.enqueue(make('three'))
  ctx.emit('cognition/completed', requests[0].id, {})
  await wait(10)
  ctx.emit('cognition/completed', requests[1].id, {})
  await wait(10)
  assert.deepEqual(requests.map((r) => r.attentions.map((a) => a.id)), [['one'], ['two'], ['three']])
  scheduler.destroy()
}
console.log('PASS intention action correlation and completion')
