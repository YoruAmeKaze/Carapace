import assert from 'node:assert/strict'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import { EventBus } from '../dist/services/eventBus.js'
import { feishuChannel } from '../dist/plugins/feishu-channel.js'
import { feishuAdapter } from '../dist/plugins/input-adapters/feishu-adapter.js'
import { createIntentionStore } from '../dist/services/intentionStore.js'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { actionExecutor } from '../dist/plugins/action-executor.js'

const key = 'test-encryption-key'
const token = 'test-verification-token'
process.env.FEISHU_ENCRYPT_KEY = key
process.env.FEISHU_VERIFICATION_TOKEN = token
const probe = createServer()
await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
const port = probe.address().port
await new Promise(resolve => probe.close(resolve))
const ctx = new Context()
ctx.logger.exporter({ colors: 0, levels: { default: 0 }, export() {} })
const bus = new EventBus()
ctx.provide('eventBus', bus)
const store = createIntentionStore({ dataDir: await mkdtemp(join(tmpdir(), 'carapace-feishu-confirm-')) })
ctx.provide('intentionStore', store)
let prompt = ''
ctx.provide('feishu', { sendToChat: async (chat, text) => { assert.equal(chat, 'chat'); prompt = text; return 'sent-1' } })
const config = { feishuEnabled: true, host: '127.0.0.1', port, dryRun: false, feishu: { appId: 'app-test' }, filesystem: { readRoot: '' }, runtime: {} }
const disposeAction = actionExecutor(ctx, config)
const disposeFeishu = feishuChannel(ctx, config)
feishuAdapter(ctx, config)
await new Promise(resolve => setTimeout(resolve, 30))
const executed = []
ctx.actionExecutor.registry.register({ name: 'test.write', action: 'test.write', requiresConfirmation: true, async execute(input) { executed.push(input); return { success: true, action: input.action, decisionId: input.decisionId, executedAt: Date.now() } } })
const payload = (eventId, openId, text, appId = 'app-test') => ({ header: { event_type: 'im.message.receive_v1', event_id: eventId, app_id: appId, token }, event: { sender: { sender_type: 'user', sender_id: { open_id: openId } }, message: { message_id: `msg-${eventId}`, message_type: 'text', chat_id: 'chat', content: JSON.stringify({ text }) } } })
const makeRequest = (value, { encrypted = true, stale = false, badSignature = false } = {}) => {
  let body
  if (encrypted) {
    const iv = randomBytes(16)
    const cipher = createCipheriv('aes-256-cbc', createHash('sha256').update(key).digest(), iv)
    body = JSON.stringify({ encrypt: Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final()]).toString('base64') })
  } else body = JSON.stringify(value)
  const timestamp = String(Math.floor(Date.now() / 1000) - (stale ? 301 : 0))
  const nonce = randomBytes(12).toString('hex')
  const signature = createHash('sha256').update(timestamp + nonce + key).update(body).digest('hex')
  return { body, headers: { 'content-type': 'application/json', 'x-lark-request-timestamp': timestamp, 'x-lark-request-nonce': nonce, 'x-lark-signature': badSignature ? '0'.repeat(64) : signature } }
}
const send = async request => fetch(`http://127.0.0.1:${port}/feishu/webhook`, { method: 'POST', ...request })
const pause = () => new Promise(resolve => setTimeout(resolve, 35))
try {
  assert.equal((await send(makeRequest(payload('bad', 'owner', '执行'), { badSignature: true }))).status, 401)
  assert.equal((await send(makeRequest(payload('plain', 'owner', '执行'), { encrypted: false }))).status, 401)
  assert.equal((await send(makeRequest(payload('stale', 'owner', '执行'), { stale: true }))).status, 401)
  assert.equal((await send(makeRequest(payload('wrong-app', 'owner', '执行', 'other')))).status, 400)
  const original = makeRequest(payload('event-1', 'owner', '执行写操作'))
  assert.equal((await send(original)).status, 200)
  await pause()
  const input = { action: 'test.write', actionExecutionId: 'ax', arguments: { value: 5 }, reason: '', conversationId: 'carapace-main', channelSessionId: 'feishu:chat', sourceEventId: 'event-1', decisionId: 'd', attentionId: 'i', ruleId: 'test', priority: 'normal', decidedAt: Date.now() }
  assert.equal((await ctx.actionExecutor.executeAction(input)).error, 'CONFIRMATION_PENDING')
  const confirmation = prompt.match(/确认 ([a-f0-9]{24})$/)?.[1]
  assert.ok(confirmation)
  assert.equal((await send(makeRequest(payload('event-2', 'attacker', `确认 ${confirmation}`)))).status, 200)
  await pause()
  assert.equal(executed.length, 0)
  const approval = makeRequest(payload('event-3', 'owner', `确认 ${confirmation}`))
  assert.equal((await send(approval)).status, 200)
  await pause()
  assert.equal(executed.length, 1)
  assert.equal(executed[0].arguments.value, 5)
  assert.equal((await send(approval)).status, 200)
  await pause()
  assert.equal(executed.length, 1)
  console.log('PASS Feishu signed encrypted callbacks bind confirmation to sender and reject replay')
} finally {
  disposeAction?.()
  disposeFeishu?.()
  bus.dispose()
  delete process.env.FEISHU_ENCRYPT_KEY
  delete process.env.FEISHU_VERIFICATION_TOKEN
}
