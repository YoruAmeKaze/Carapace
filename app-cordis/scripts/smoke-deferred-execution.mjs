import { createDeferredActionStore } from '../dist/services/action.js'
import { executeTick } from '../dist/plugins/deferred-scheduler.js'

const execution = (action = 'defer') => ({ actionExecutionId: 'ax-deferred', action, arguments: {}, reason: 'later', conversationId: 'carapace-main', decisionId: 'ax-deferred', attentionId: 'att', ruleId: 'smoke', priority: 'normal', decidedAt: Date.now() })
const store = createDeferredActionStore()
const pendingId = store.enqueue(execution())
const emitted = []
const world = { getState: () => ({ user: { status: 'awake' } }) }
const consumed = executeTick(store, world, value => emitted.push(value), () => false)
const ok = consumed === 1 && emitted.length === 1 && emitted[0].action === 'no_action' && store.get(pendingId) === undefined
console.log(`${ok ? 'PASS' : 'FAIL'} DeferredScheduler consumes and emits ActionExecution`)
console.log(`smoke-deferred-execution: ${ok ? '1/1 PASS' : '0/1 FAIL'}`)
if (!ok) process.exitCode = 1
