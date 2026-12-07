// Phase 8.B behavioral smoke test. Run after building: node scripts/smoke-working-memory-version.mjs
// Assumption: ingesting a relevant event advances the version for its session;
// unrelated sessions do not invalidate the current cognition. No new-message
// cancellation event is emitted, so these cases exercise version validation itself.
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createCognitionCore } from '../dist/services/cognition-core.js'
import { createShortTermMemory } from '../dist/services/shortTermMemory.js'
import { createWorkingMemoryVersions } from '../dist/services/workingMemoryVersions.js'
import { createCognitiveScheduler } from '../dist/services/cognitive-scheduler.js'
import { createTaskStateService } from '../dist/services/taskState.js'

const channel = 'dashboard:version-a'
const otherChannel = 'dashboard:version-b'
const message = JSON.stringify({ type: 'message', text: 'fresh reply', next: 'done' })
const action = '/act:no_action:valid action'
const tick = () => new Promise((resolve) => setImmediate(resolve))

async function until(predicate, description) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return
    await tick()
  }
  throw new Error(`Timed out waiting for ${description}`)
}

function harness() {
  const ctx = new Context()
  ctx.logger.exporter({ colors: 0, levels: { default: 3 }, export() {} })
  const memory = createShortTermMemory()
  const versions = createWorkingMemoryVersions()
  const tasks = createTaskStateService()
  ctx.provide('workingMemoryVersions', versions)
  ctx.provide('taskState', tasks)
  const calls = []
  const outputs = []
  const completed = []
  const failed = []
  ctx.provide('shortTermMemory', memory)
  ctx.provide('llm', { chat: () => new Promise((resolve, reject) => calls.push({ resolve, reject })) })
  ctx.on('carapace/cognition-output', (output) => outputs.push(output))
  ctx.on('cognition/completed', (id, result) => completed.push(result))
  ctx.on('cognition/failed', (id, error) => failed.push(error))
  const core = createCognitionCore(ctx)
  const request = {
    id: 'version-request', sessionId: channel, trigger: 'version smoke test', createdAt: Date.now(),
    attentions: [{ id: 'attention', ruleId: 'test', priority: 'normal', reason: 'test',
      action: 'no_action', eventId: 'event', source: 'dashboard', sessionId: channel, evaluatedAt: Date.now() }],
  }
  function ingest(sessionId) {
    memory.ingest({ id: `change-${sessionId}`, source: 'dashboard', type: 'dashboard.message',
      timestamp: Date.now(), sessionId, data: { text: 'new context' } })
  }
  core.onCognitionRequest(request)
  return { ctx, core, memory, versions, tasks, calls, outputs, completed, failed, ingest }
}

async function run(name, fn) {
  try {
    await fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    failures++
    console.error(`FAIL ${name}: ${error.stack ?? error}`)
  }
}

let failures = 0
for (const [kind, response] of [['message', message], ['action', action]]) {
  await run(`same-channel change drops stale ${kind}`, async () => {
    const h = harness()
    await until(() => h.calls.length === 1, 'initial LLM call')
    h.ingest(channel)
    h.calls[0].resolve(response)
    await until(() => h.core.getActiveSession() === null, 'cognition termination')
    await tick()
    assert.equal(h.outputs.length, 0, 'stale output must not be published')
    assert.equal(h.completed.length, 0, 'stale result must not complete successfully')
    assert.equal(h.failed.length, 1, 'stale cognition must terminate its lifecycle')
    h.memory.destroy()
  })
  await run(`other-channel change preserves ${kind}`, async () => {
    const h = harness()
    await until(() => h.calls.length === 1, 'initial LLM call')
    h.ingest(otherChannel)
    h.calls[0].resolve(response)
    await until(() => h.core.getActiveSession() === null, 'cognition termination')
    await tick()
    assert.equal(h.outputs.length, 1)
    assert.equal(h.outputs[0].outputType, kind === 'message' ? 'text/reply' : 'action')
    assert.equal(h.completed.length, 1)
    assert.equal(h.failed.length, 0)
    h.memory.destroy()
  })
}

for (const [kind, malformed, response] of [
  ['action', '/act:bad', action],
  ['conversation', 'not a conversation decision', message],
]) {
  await run(`same-channel change during ${kind} format retry drops stale output`, async () => {
    const h = harness()
    await until(() => h.calls.length === 1, 'initial LLM call')
    h.calls[0].resolve(malformed)
    await until(() => h.calls.length === 2, 'format retry')
    h.ingest(channel)
    h.calls[1].resolve(response)
    await until(() => h.core.getActiveSession() === null, 'cognition termination')
    await tick()
    assert.equal(h.calls.length, 2, 'stale retry must not trigger another LLM call')
    assert.equal(h.outputs.length, 0, 'stale retry must not publish output')
    assert.equal(h.completed.length, 0)
    assert.equal(h.failed.length, 1)
    h.memory.destroy()
  })
}

await run('same-channel change drops stale LLM error output', async () => {
  const h = harness()
  await until(() => h.calls.length === 1, 'initial LLM call')
  h.ingest(channel)
  h.calls[0].reject(new Error('late LLM failure'))
  await until(() => h.core.getActiveSession() === null, 'cognition termination')
  await tick()
  assert.equal(h.outputs.length, 0, 'stale errors must not cross the output boundary')
  assert.equal(h.completed.length, 0)
  assert.equal(h.failed.length, 1)
  h.memory.destroy()
})

await run('scheduler attention invalidates current snapshot', async () => {
  const h = harness()
  await until(() => h.calls.length === 1, 'initial LLM call')
  const scheduler = createCognitiveScheduler(h.ctx)
  scheduler.enqueue({ id: 'new-attention', ruleId: 'test', priority: 'normal', reason: 'new input', action: 'no_action', source: 'dashboard', sessionId: channel, evaluatedAt: Date.now() })
  h.calls[0].resolve(message)
  await until(() => h.core.getActiveSession() === null, 'cognition termination')
  assert.equal(h.outputs.length, 0)
  assert.equal(h.failed.length, 1)
  scheduler.destroy()
  h.memory.destroy()
})

await run('task replacement invalidates current snapshot', async () => {
  const h = harness()
  await until(() => h.calls.length === 1, 'initial LLM call')
  h.tasks.create('carapace-main', 'new task')
  h.calls[0].resolve(message)
  await until(() => h.core.getActiveSession() === null, 'cognition termination')
  assert.equal(h.outputs.length, 0)
  assert.equal(h.failed.length, 1)
  h.memory.destroy()
})

await run('late send cannot start a stale continuation', async () => {
  const h = harness()
  const requests = []
  h.ctx.on('carapace/cognition-request', request => requests.push(request))
  await until(() => h.calls.length === 1, 'initial LLM call')
  h.calls[0].resolve(JSON.stringify({ type: 'message', text: 'part one', next: 'continue' }))
  await until(() => h.outputs.length === 1, 'output')
  h.ingest(channel)
  h.ctx.emit('carapace/cognition-sent', h.outputs[0], { ok: true, status: 'sent' })
  await tick()
  assert.equal(requests.length, 0)
  h.memory.destroy()
})

await run('new input during completion suppresses stale output', async () => {
  const h = harness()
  h.ctx.on('cognition/completed', () => h.versions.advance(channel))
  await until(() => h.calls.length === 1, 'initial LLM call')
  h.calls[0].resolve(action)
  await until(() => h.core.getActiveSession() === null, 'cognition termination')
  await tick()
  assert.equal(h.outputs.length, 0)
  h.memory.destroy()
})

if (failures) process.exitCode = 1
