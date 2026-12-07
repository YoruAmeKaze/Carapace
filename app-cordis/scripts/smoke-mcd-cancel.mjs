import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createOrderMcpService } from '../dist/services/orderMcp.js'

const calls = []
const tools = ['query-nearby-stores', 'query-meals', 'query-meal-detail', 'calculate-price', 'query-order', 'query-store-coupons', 'now-time-info', 'cancel-order']
let outcome = { success: true, code: 200, data: { cancelResult: true, orderId: '' } }
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString())
  if (method === 'notifications/initialized') return res.writeHead(202).end()
  let result
  if (method === 'initialize') result = { protocolVersion: '2025-03-26' }
  else if (method === 'tools/list') result = { tools: tools.map(name => ({ name, inputSchema: name === 'cancel-order' ? {
    type: 'object', required: ['orderId', 'cancelReasonCode'], properties: { orderId: { type: 'string' }, cancelReasonCode: { type: 'string' } },
  } : { type: 'object' } })) }
  else if (method === 'tools/call') {
    calls.push(params)
    result = { content: [{ type: 'text', text: JSON.stringify(outcome) }] }
  }
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }))
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const endpoint = `http://127.0.0.1:${server.address().port}`
const service = createOrderMcpService({ luckin: { enabled: false, endpoint, token: '' }, mcd: { enabled: true, endpoint, token: 'fixture' } })
try {
  await service.initialize()
  assert.equal(service.luckinCancellationHandler(), undefined)
  assert.equal(service.availableActions().includes('order.mcd.cancel'), false)
  await assert.rejects(service.execute('order.mcd.cancel', {}), /未知点餐 Action/)
  const handler = service.mcdCancellationHandler()
  assert.equal(handler?.requiresConfirmation, true)
  const input = { arguments: { orderId: 'ORDER123' }, decisionId: 'test' }
  const identity = { senderId: 'owner', sessionId: 'dashboard:auth', text: '取消麦当劳订单 ORDER123' }
  assert.equal((await handler.execute(input)).error, 'CONFIRMATION_REQUIRED')
  await assert.rejects(handler.prepareConfirmation(input, { ...identity, text: '取消瑞幸订单 ORDER123' }))
  await assert.rejects(handler.prepareConfirmation({ ...input, arguments: { ...input.arguments, cancelReasonCode: '2' } }, identity))
  const preview = await handler.prepareConfirmation(input, identity)
  assert.match(preview.summary, /麦当劳非商城订单 ORDER123.*改主意了/)
  assert.equal(calls.length, 0)
  assert.equal((await preview.execute()).success, true)
  assert.equal((await preview.execute()).error, 'CONFIRMATION_REQUIRED')
  assert.deepEqual(calls, [{ name: 'cancel-order', arguments: { orderId: 'ORDER123', cancelReasonCode: '1' } }])
  outcome = { success: true, code: 200, data: { cancelResult: false } }
  assert.equal((await (await handler.prepareConfirmation(input, identity)).execute()).error, 'ORDER_CANCEL_REJECTED')
  outcome = { success: true, code: 200, data: { cancelResult: true, orderId: 'OTHER' } }
  assert.equal((await (await handler.prepareConfirmation(input, identity)).execute()).error, 'ORDER_STATUS_UNKNOWN')
  outcome = { success: true }
  const unknown = await (await handler.prepareConfirmation(input, identity)).execute()
  assert.equal(unknown.error, 'ORDER_STATUS_UNKNOWN')
  assert.equal(unknown.errorInfo.retryable, false)
  assert.equal(calls.length, 4)
  console.log('PASS McDonald’s cancellation binds provider, reason and business result')
} finally {
  service.dispose()
  await new Promise(resolve => server.close(resolve))
}
