import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import { EventBus } from '../dist/services/eventBus.js'
import { createIntentionStore } from '../dist/services/intentionStore.js'
import { actionExecutor } from '../dist/plugins/action-executor.js'
import { dashboardAdapter } from '../dist/plugins/input-adapters/dashboard-adapter.js'

const probe = createServer()
await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
const port = process.env.CARAPACE_DASHBOARD_TEST_PORT ? Number(process.env.CARAPACE_DASHBOARD_TEST_PORT) : probe.address().port
await new Promise(resolve => probe.close(resolve))
process.env.DASHBOARD_PORT = String(port)
const localAuth = process.argv.includes('--local-auth')
process.env.CARAPACE_DASHBOARD_AUTH_TOKEN = localAuth ? '' : 'dashboard-test-token-12345678901234567890'
const { dashboard } = await import('../dist/plugins/dashboard.js')
const ctx = new Context()
ctx.logger.exporter({ colors: 0, levels: { default: 0 }, export() {} })
const bus = new EventBus()
ctx.provide('eventBus', bus)
ctx.provide('intentionStore', createIntentionStore({ dataDir: await mkdtemp(join(tmpdir(), 'carapace-dashboard-confirm-')) }))
const reminderQueue = []
const deliveredReminderIds = []
ctx.provide('reminderStore', { takeDashboardDeliveries(ownerId, sessionId) { return ownerId.startsWith('auth-') && sessionId === `dashboard:${ownerId}` ? reminderQueue.splice(0) : [] }, markDelivered(id) { deliveredReminderIds.push(id) } })
const config = { dryRun: false, port: 8100, infoReceiver: { port: 8101 }, filesystem: { readRoot: '' }, runtime: { scheduler: { enabled: true } } }
const disposeDashboard = dashboard(ctx, config)
const disposeAction = actionExecutor(ctx, config)
const disposeAdapter = dashboardAdapter(ctx, config)
let executed = 0
ctx.actionExecutor.registry.register({ name: 'test.write', action: 'test.write', requiresConfirmation: true, async execute(input) { executed++; return { success: true, action: input.action, decisionId: input.decisionId, executedAt: Date.now() } } })
bus.subscribe({ source: 'dashboard', type: 'message' }, async event => {
  await ctx.actionExecutor.executeAction({ action: 'test.write', actionExecutionId: event.id, arguments: { amount: 3 }, reason: '', conversationId: 'carapace-main', channelSessionId: event.sessionId, sourceEventId: event.id, decisionId: event.id, attentionId: event.id, ruleId: 'test', priority: 'normal', decidedAt: Date.now() })
})
ctx.on('carapace/action-result', result => {
  if (process.env.CARAPACE_DASHBOARD_TEST_SERVER === '1' && result.action === 'test.write' && result.success) console.log('Dashboard mock write executed')
})
const origin = `http://127.0.0.1:${port}`
const post = (path, body, extra = {}) => fetch(origin + path, { method: 'POST', headers: { origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', ...extra }, body: JSON.stringify(body) })
const pause = () => new Promise(resolve => setTimeout(resolve, 100))
await pause()
if (process.env.CARAPACE_DASHBOARD_TEST_SERVER === '1') {
  console.log(`Dashboard test server ${origin}/dashboard`)
  console.log('Test token: dashboard-test-token-12345678901234567890')
  process.on('SIGINT', () => { disposeAdapter(); disposeAction(); disposeDashboard(); bus.dispose(); process.exit(0) })
} else {
  try {
    const credentials = localAuth ? {} : { token: process.env.CARAPACE_DASHBOARD_AUTH_TOKEN }
    const html = await (await fetch(origin + '/dashboard')).text()
    assert.equal(html.includes('id="dashboardAuthToken"'), !localAuth)
    assert.equal((await post('/api/dashboard/auth', credentials, { origin: 'http://attacker.example' })).status, 403)
    if (localAuth) {
      assert.equal((await post('/api/dashboard/auth', {}, { 'sec-fetch-site': 'cross-site' })).status, 403)
      assert.equal((await post('/api/dashboard/auth', {}, { forwarded: 'for=example' })).status, 403)
    } else {
      assert.equal((await post('/api/dashboard/auth', {})).status, 401)
      assert.equal((await post('/api/dashboard/auth', { token: 'wrong' })).status, 401)
    }
    assert.equal((await post('/api/dashboard/confirmation', {})).status, 403)
    const login = await post('/api/dashboard/auth', credentials)
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const { csrf } = await login.json()
    const headers = { cookie, 'x-carapace-csrf': csrf }
    await post('/api/chat', { id: 'reminder-owner', text: 'test reminder' }, headers)
    await pause()
    const reminderEvent = bus.recent(20, { source: 'dashboard', type: 'message' }).find(item => item.data.id === 'reminder-owner')
    const reminderIdentity = (await import('../dist/services/channelIdentity.js')).channelIdentity(reminderEvent.data)
    reminderQueue.push({ id: 'reminder-private', ownerId: reminderIdentity.senderId, sessionId: reminderIdentity.sessionId, text: 'private reminder', dueAt: Date.now(), timeZone: 'UTC' })
    assert.equal((await fetch(origin + '/api/dashboard/reminders', { headers: { cookie, 'x-carapace-csrf': 'wrong', origin, 'sec-fetch-site': 'same-origin' } })).status, 403)
    const reminders = await (await fetch(origin + '/api/dashboard/reminders', { headers: { cookie, 'x-carapace-csrf': csrf, origin, 'sec-fetch-site': 'same-origin' } })).json()
    assert.equal(reminders.reminders.length, 1)
    assert.equal(reminders.reminders[0].text, 'private reminder')
    assert.deepEqual(deliveredReminderIds, ['reminder-private'])
    assert.equal((await post('/api/dashboard/confirmation', {}, { cookie, 'x-carapace-csrf': 'wrong' })).status, 403)
    assert.equal((await post('/api/runtime/commands', { id: 'authenticated', text: 'test', sessionId: 'forged' }, headers)).status, 202)
    await pause()
    const event = bus.recent(20, { source: 'dashboard', type: 'message' }).find(item => item.data.id === 'authenticated')
    assert.notEqual(event.sessionId, 'dashboard:forged')
    const prompt = (await (await post('/api/dashboard/confirmation', {}, headers)).json()).prompt

    assert.match(prompt, /确认 [a-f0-9]{24}$/)
    assert.equal((await post('/api/dashboard/confirmation', {}, headers)).status, 200)
    assert.equal(bus.recent(50).some(item => JSON.stringify(item).includes(prompt)), false)
    const approval = prompt.match(/确认 [a-f0-9]{24}$/)[0]
    assert.equal((await post('/api/dashboard/confirmation', { approval }, { cookie, 'x-carapace-csrf': 'wrong' })).status, 403)
    assert.equal(executed, 0)
    assert.equal((await post('/api/dashboard/confirmation', { approval }, headers)).status, 202)
    await pause()
    assert.equal(executed, 1)
    await post('/api/dashboard/confirmation', { approval }, headers)
    await pause()
    assert.equal(executed, 1)
    await post('/api/chat', { id: 'untrusted', text: 'test', sessionId: event.sessionId.slice(10) })
    await pause()
    assert.equal(executed, 1)
    console.log('PASS dashboard authenticated confirmation, origin, CSRF, spoof and replay checks')
  } finally { disposeAdapter(); disposeAction(); disposeDashboard(); bus.dispose() }
}
