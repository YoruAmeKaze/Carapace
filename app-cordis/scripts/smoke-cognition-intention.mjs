import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createCognitionCore } from '../dist/services/cognition-core.js'

const secret = 'PRIVATE raw user message'
const message = (text, next = 'done') => JSON.stringify({ type: 'message', text, next })

async function run(response, { metadata, store = true, throwStore = false } = {}) {
  const ctx = new Context()
  ctx.logger.exporter({ colors: 0, levels: { default: 3 }, export() {} })
  const created = []
  const resolved = []
  const outputs = []
  if (store) ctx.provide('intentionStore', {
    create(input) { if (throwStore) throw Error('store unavailable'); created.push(input) },
    resolve(id) { if (throwStore) throw Error('store unavailable'); resolved.push(id) },
  })
  ctx.provide('llm', { chat: async () => { if (response instanceof Error) throw response; return response } })
  ctx.on('carapace/cognition-output', (output) => outputs.push(output))
  createCognitionCore(ctx).onCognitionRequest({
    id: 'request', trigger: secret, createdAt: Date.now(), sessionId: 'dashboard:test',
    attentions: [{ id: 'attention', ruleId: 'test', priority: 'high', reason: secret, action: 'no_action', source: 'dashboard', evaluatedAt: Date.now(), metadata }],
  })
  await new Promise((resolve) => setTimeout(resolve, 40))
  return { created, resolved, outputs }
}

const wait = await run(message(`Tomorrow: ${secret}`, 'wait'))
assert.equal(wait.created.length, 0)
const timedWait = await run(message('我会在 10 分钟后检查日程', 'wait'))
assert.equal(timedWait.created.length, 1)
assert.equal(timedWait.created[0].status, 'deferred')
assert(timedWait.created[0].deferUntil > Date.now() + 9 * 60_000)
assert.equal((await run(message('Waiting for your response', 'wait'))).created.length, 0)
assert.equal((await run(message('Tomorrow', 'done'))).created.length, 0)

const until = Date.now() + 60_000
const deferred = await run(JSON.stringify({ action: 'defer', reason: secret, arguments: { deferUntil: until, summary: 'Check upcoming appointment' } }))
assert.equal(deferred.created[0].status, 'deferred')
assert.equal(deferred.created[0].deferUntil, until)
assert(!JSON.stringify(deferred.created).includes(secret))
assert.equal((await run(JSON.stringify({ action: 'defer', reason: 'test', arguments: { deferUntil: 1 } }))).created.length, 0)
assert.deepEqual((await run(message('done'), { metadata: { intentionId: 'i-1' } })).resolved, ['i-1'])
assert.deepEqual((await run(message('Tomorrow', 'wait'), { metadata: { intentionId: 'i-1' } })).resolved, [])
assert.deepEqual((await run(message('More', 'continue'), { metadata: { intentionId: 'i-1' } })).resolved, [])
assert.deepEqual((await run(JSON.stringify({ action: 'test', reason: 'test' }), { metadata: { intentionId: 'i-1' } })).resolved, [])
assert.deepEqual((await run(new Error('llm failure'), { metadata: { intentionId: 'i-1' } })).resolved, [])
assert.deepEqual((await run('invalid', { metadata: { intentionId: 'i-1' } })).resolved, [])
assert.equal((await run(message('Tomorrow', 'wait'), { store: false })).outputs[0].outputType, 'text/reply')
assert.equal((await run(message('Tomorrow', 'wait'), { metadata: { intentionId: 'i-1' }, throwStore: true })).outputs[0].outputType, 'text/reply')
console.log('smoke-cognition-intention: PASS')
