import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOrderMcpService } from '../dist/services/orderMcp.js'
import { createActionConfirmation } from '../dist/services/actionConfirmation.js'
import { createActionExecutor } from '../dist/services/action.js'
import { createIntentionStore } from '../dist/services/intentionStore.js'

const names = ['queryShopList', 'searchProductForMcp', 'queryProductDetailInfo', 'previewOrder', 'queryOrderDetailInfo', 'cancelOrder']
let calls = 0
let changed = false
let disconnect = false
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const input = JSON.parse(Buffer.concat(chunks).toString())
  if (input.method === 'notifications/initialized') { res.writeHead(202).end(); return }
  let result
  if (input.method === 'initialize') result = { protocolVersion: '2025-03-26' }
  else if (input.method === 'tools/list') result = { tools: names.map(name => ({ name, inputSchema: name === 'cancelOrder' ? { type: 'object', properties: { orderId: { type: changed ? 'number' : 'string' } }, required: ['orderId'], additionalProperties: false } : name === 'queryShopList' ? { type: 'object', properties: { deptName: { type: 'string' }, longitude: { type: 'number' }, latitude: { type: 'number' } }, required: ['longitude', 'latitude'], additionalProperties: false } : { type: 'object', properties: {}, additionalProperties: true } })) }
  else if (input.method === 'tools/call' && input.params.name === 'cancelOrder') {
    calls++
    assert.deepEqual(input.params.arguments, { orderId: 'ORDER123' })
    if (disconnect) { req.socket.destroy(); return }
    result = { content: [{ type: 'text', text: JSON.stringify({ success: true }) }] }
  } else { res.writeHead(400).end(); return }
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: input.id, result }))
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const endpoint = `http://127.0.0.1:${server.address().port}`
const service = createOrderMcpService({ luckin: { enabled: true, endpoint, token: 'test' }, mcd: { enabled: false, endpoint, token: '' } })
const store = createIntentionStore({ dataDir: await mkdtemp(join(tmpdir(), 'carapace-order-cancel-')) })
try {
  await service.initialize()
  const handler = service.luckinCancellationHandler()
  assert.ok(handler)
  const identity = { senderId: 'owner', sessionId: 'qq:group', messageId: 'request', text: '请取消瑞幸订单 ORDER123', receivedAt: Date.now() }
  let prompt = ''
  const results = []
  const confirmation = createActionConfirmation({ getStore: () => store, identify: () => identity, request: async (_, text) => { prompt = text; return true }, publish: result => results.push(result), isRegistered: h => h === handler })
  const executor = createActionExecutor({ confirm: confirmation.request })
  executor.registry.register(handler)
  const input = { action: handler.action, actionExecutionId: 'ax', arguments: { orderId: 'ORDER123' }, reason: '', conversationId: 'carapace-main', channelSessionId: identity.sessionId, sourceEventId: 'event', decisionId: 'd', attentionId: 'a', ruleId: 'test', priority: 'normal', decidedAt: Date.now() }
  assert.equal((await handler.execute(input)).error, 'CONFIRMATION_REQUIRED')
  assert.equal((await executor.executeAction({ ...input, arguments: { orderId: 'OTHER' } })).error, 'CONFIRMATION_PREVIEW_UNAVAILABLE')
  identity.text = '不要帮我取消瑞幸订单 ORDER123'
  assert.equal((await executor.executeAction(input)).error, 'CONFIRMATION_PREVIEW_UNAVAILABLE')
  identity.text = '请取消瑞幸订单 ORDER1234'
  assert.equal((await executor.executeAction(input)).error, 'CONFIRMATION_PREVIEW_UNAVAILABLE')
  identity.text = '请取消瑞幸订单 ORDER123'
  await assert.rejects(() => handler.prepareConfirmation(input, { ...identity, sessionId: 'feishu:chat' }), /owner channel required/)
  identity.text = '怎么取消瑞幸订单 ORDER123？'
  assert.equal((await executor.executeAction(input)).error, 'CONFIRMATION_PREVIEW_UNAVAILABLE')
  identity.text = '请取消瑞幸订单 ORDER123'
  assert.equal(calls, 0)
  assert.equal((await executor.executeAction(input)).error, 'CONFIRMATION_PENDING')
  assert.match(prompt, /ORDER123/)
  const token = prompt.match(/确认 ([a-f0-9]{24})$/)[1]
  const reply = { ...identity, messageId: 'reply', text: `确认 ${token}`, receivedAt: Date.now() }
  assert.equal(await confirmation.accept({ ...reply, senderId: 'attacker' }), false)
  assert.equal(calls, 0)
  assert.equal(await confirmation.accept(reply), true)
  assert.equal(results.at(-1).success, true)
  assert.equal(await confirmation.accept(reply), false)
  assert.equal(calls, 1)
  assert.equal((await executor.executeAction(input)).error, 'CONFIRMATION_PENDING')
  const second = prompt.match(/确认 ([a-f0-9]{24})$/)[1]
  changed = true
  assert.equal(await confirmation.accept({ ...reply, messageId: 'reply2', text: `确认 ${second}` }), true)
  assert.equal(results.at(-1).error, 'CANCEL_TOOL_UNAVAILABLE')
  assert.equal(calls, 1)
  changed = false
  assert.equal((await executor.executeAction(input)).error, 'CONFIRMATION_PENDING')
  const third = prompt.match(/确认 ([a-f0-9]{24})$/)[1]
  disconnect = true
  assert.equal(await confirmation.accept({ ...reply, messageId: 'reply3', text: `确认 ${third}` }), true)
  assert.equal(results.at(-1).error, 'ORDER_STATUS_UNKNOWN')
  assert.equal(results.at(-1).errorInfo.retryable, false)
  assert.equal(calls, 2)
  confirmation.dispose()
  console.log('PASS Luckin cancellation requires confirmation and never retries unknown outcomes')
} finally {
  service.dispose()
  await new Promise(resolve => server.close(resolve))
}
