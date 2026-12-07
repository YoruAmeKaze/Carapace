import { orderMcpActions } from '../dist/plugins/order-mcp-actions.js'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createOrderActionHandlers, createOrderMcpService } from '../dist/services/orderMcp.js'
assert.deepEqual(orderMcpActions.inject, ['actionExecutor', 'location'])

const luckinNames = ['queryShopList', 'searchProductForMcp', 'queryProductDetailInfo', 'previewOrder', 'queryOrderDetailInfo']
const mcdNames = ['query-nearby-stores', 'query-meals', 'query-meal-detail', 'calculate-price', 'query-order', 'query-store-coupons', 'now-time-info']
const writeNames = new Set(['createOrder', 'cancelOrder', 'create-order', 'cancel-order', 'auto-bind-coupons', 'delivery-create-address'])
const state = { luckinCalls: [], luckinArguments: [], mcdCalls: [], schemaChanged: false }

function schema(name) {
  if (name === 'queryShopList') return {
    type: 'object', properties: { deptName: { type: 'string' }, longitude: { type: state.schemaChanged ? 'string' : 'number' }, latitude: { type: 'number' } },
    required: ['longitude', 'latitude'], additionalProperties: false,
  }
  if (name === 'now-time-info') return { type: 'object', properties: {}, additionalProperties: false }
  return { type: 'object', properties: {}, additionalProperties: true }
}

function createMockServer(label, expectedToken, toolNames) {
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const request = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (req.headers.authorization !== `Bearer ${expectedToken}`) { res.writeHead(401).end(); return }
    if (request.method === 'notifications/initialized') { res.writeHead(202).end(); return }
    let result
    if (request.method === 'initialize') {
      result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: label, version: 'test' } }
    } else if (request.method === 'tools/list') {
      result = { tools: toolNames.map((name) => ({ name, inputSchema: schema(name) })) }
    } else if (request.method === 'tools/call') {
      const calls = label === 'luckin' ? state.luckinCalls : state.mcdCalls
      calls.push(request.params.name)
      if (label === 'luckin' && request.params.name === 'queryShopList') state.luckinArguments.push(request.params.arguments)
      if (writeNames.has(request.params.name)) { res.writeHead(403).end(); return }
      if (request.params.name === 'calculate-price') {
        result = {
          content: [{ type: 'text', text: 'Provider field: {code}.withOrder. Do not show this documentation.' }],
          ...(state.quoteMissingStructured ? {} : { structuredContent: { ...(state.quoteMissingSuccess ? {} : { success: !state.quoteFailure }), data: { price: state.quotePrice ?? (state.quoteInvalid ? '25.50' : 2550), productList: [{ productName: 'Test Burger', quantity: 1 }], privateField: 'not-for-display' } } }),
          isError: false,
        }
      } else result = { content: [{ type: 'text', text: JSON.stringify({ success: true, data: [{ storeName: 'CARAPACE Test Store' }] }) }], isError: false }
    } else { res.writeHead(400).end(); return }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, endpoint: `http://127.0.0.1:${server.address().port}` })))
}

const luckin = await createMockServer('luckin', 'luckin-test-secret', luckinNames)
const mcd = await createMockServer('mcd', 'mcd-test-secret', mcdNames)
try {
  let latestLocation = { latitude: 31, longitude: 121, accuracyMeters: 50, capturedAt: Date.now(), expiresAt: Date.now() + 60_000 }
  const location = { getLatest: () => latestLocation }
  const service = createOrderMcpService({
    luckin: { enabled: true, endpoint: luckin.endpoint, token: 'luckin-test-secret', longitude: 121, latitude: 31 },
    mcd: { enabled: true, endpoint: mcd.endpoint, token: 'mcd-test-secret' },
  }, undefined, location)
  await service.initialize()
  assert.ok(service.availableActions().includes('luckin.coffee.queryShopList'))
  assert.ok(service.availableActions().includes('mcdonalds.now-time-info'))
  const handlers = createOrderActionHandlers({ service })
  assert.ok(handlers.every(handler => handler.llmDescription && handler.llmDescription.includes('参数 JSON')))
  const luckinStoreHandler = handlers.find((handler) => handler.action === 'luckin.coffee.queryShopList')
  assert.ok(luckinStoreHandler)
  const decision = {
    decisionId: 'test-decision', attentionId: 'test-attention', ruleId: 'test',
    action: 'luckin.coffee.queryShopList', priority: 'normal', reason: JSON.stringify({ deptName: '上海' }),
    eventId: 'source-event', decidedAt: Date.now(),
  }
  const result = await luckinStoreHandler.execute(decision)
  assert.equal(result.success, true)
  assert.equal(result.sourceEventId, 'source-event')
  assert.match(result.message ?? '', /CARAPACE Test Store/)
  assert.deepEqual(state.luckinArguments[0], { deptName: '上海', longitude: 121, latitude: 31 })
  const explicitCoordinates = { latitude: 29.535826, longitude: 106.60136426101687 }
  await service.execute('luckin.coffee.queryShopList', explicitCoordinates)
  assert.deepEqual(state.luckinArguments[1], explicitCoordinates)

  const quoteArgs = { storeCode: 'test-store', beType: 1, orderType: 1, items: [{ productCode: 'test-burger', quantity: 1 }] }
  const quote = await service.execute('mcdonalds.calculate-price', quoteArgs)
  assert.match(quote.message, /¥25\.50/)
  assert.match(quote.message, /未下单/)
  assert.match(quote.message, /Test Burger/)
  assert.doesNotMatch(quote.message, /withOrder|not-for-display/)
  assert.deepEqual(quote.data.values, { totalMinorUnits: 2550, currency: 'CNY' })
  state.quoteMissingStructured = true
  await assert.rejects(() => service.execute('mcdonalds.calculate-price', quoteArgs), /未返回有效结构化结果/)
  state.quoteMissingStructured = false
  state.quoteInvalid = true
  await assert.rejects(() => service.execute('mcdonalds.calculate-price', quoteArgs), /未返回有效应付金额/)
  state.quoteInvalid = false
  for (const price of [-1, 25.5, Number.MAX_SAFE_INTEGER + 1]) {
    state.quotePrice = price
    await assert.rejects(() => service.execute('mcdonalds.calculate-price', quoteArgs), /未返回有效应付金额/)
  }
  state.quotePrice = 0
  assert.match((await service.execute('mcdonalds.calculate-price', quoteArgs)).message, /¥0\.00/)
  state.quotePrice = undefined
  state.quoteMissingSuccess = true
  await assert.rejects(() => service.execute('mcdonalds.calculate-price', quoteArgs), /未返回有效应付金额/)
  state.quoteMissingSuccess = false
  state.quoteFailure = true
  await assert.rejects(() => service.execute('mcdonalds.calculate-price', quoteArgs), /业务失败/)
  await service.execute('mcdonalds.now-time-info', {})
  state.schemaChanged = true
  await assert.rejects(() => service.execute('luckin.coffee.queryShopList', { deptName: '上海' }), /schema changed|未提供此只读工具/)
  await assert.rejects(() => service.execute('mcdonalds.create_order', {}), /此 Action 未注册|官方服务当前未提供此只读工具/)
  assert.deepEqual(state.luckinCalls, ['queryShopList', 'queryShopList'])
  assert.equal(state.mcdCalls.filter(name => name === 'calculate-price').length, 9)
  assert.equal(state.mcdCalls.at(-1), 'now-time-info')
  assert.ok(state.mcdCalls.every(name => mcdNames.includes(name) && !writeNames.has(name)))

  service.dispose()
  state.schemaChanged = false
  const noLocation = createOrderMcpService({
    luckin: { enabled: true, endpoint: luckin.endpoint, token: 'luckin-test-secret' },
    mcd: { enabled: false, endpoint: mcd.endpoint, token: '' },
  })
  await noLocation.initialize()
  assert.ok(noLocation.availableActions().includes('luckin.coffee.queryShopList'))
  await assert.rejects(() => noLocation.execute('luckin.coffee.queryShopList', { deptName: '上海' }), /没有有效的本机定位/)
  await noLocation.execute('luckin.coffee.queryShopList', { latitude: 29.535826, longitude: 106.60136426101687 })
  assert.deepEqual(state.luckinArguments.at(-1), { latitude: 29.535826, longitude: 106.60136426101687 })
  await assert.rejects(() => noLocation.execute('luckin.coffee.queryShopList', { latitude: 29.5 }), /必须同时提供/)
  noLocation.dispose()
  console.log('PASS order MCP readonly handlers: provider isolation, schemas, same-session result, no write tools, location gate')
} finally {
  await Promise.all([new Promise((resolve) => luckin.server.close(resolve)), new Promise((resolve) => mcd.server.close(resolve))])
}
