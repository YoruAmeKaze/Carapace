/** Phase 4.F ActionPlan / allowlisted act / notify channel smoke test. */
import assert from 'node:assert/strict'
import { createActHandler, createNotifyHandler } from '../dist/services/action.js'

const base = { decisionId: 'd4f', attentionId: 'a4f', ruleId: 'r4f', priority: 'high', eventId: 'e4f', source: 'feishu', decidedAt: Date.now() }
const decision = (extra = {}) => ({ ...base, action: 'act', reason: 'act', ...extra })

let invoked = 0
const act = createActHandler({ capabilities: [{ name: 'demo.read', execute: async (args) => { invoked++; return args } }] })
const ok = await act.execute(decision({ plan: { payload: { operation: 'demo.read', args: { value: 7 } } } }))
assert.equal(ok.success, true)
assert.equal(invoked, 1)
const denied = await act.execute(decision({ plan: { payload: { operation: 'shell.exec', args: { command: 'whoami' } } } }))
assert.equal(denied.success, false)

const sent = []
const notify = createNotifyHandler({
  feishu: { sendToChat: async (target, text) => sent.push({ target, text }) },
  eventBus: { get: () => ({ id: 'e4f', source: 'feishu', type: 'message', timestamp: Date.now(), data: { chatId: 'chat-1', text: 'hello' } }) },
  dryRun: false,
  urgency2Enabled: false,
})
const blocked = await notify.execute({ ...base, action: 'notify', reason: 'urgent', plan: { urgency: 2 } })
assert.equal(blocked.success, false)
const delivered = await notify.execute({ ...base, action: 'notify', reason: 'bark', plan: { channel: 'bark', target: 'device-1' }, eventId: 'e4f' })
assert.equal(delivered.success, false)
assert.equal(sent.length, 0)
console.log('PASS  Phase 4.F smoke (ActionPlan / act allowlist / urgency gate / channel fail-closed)')
