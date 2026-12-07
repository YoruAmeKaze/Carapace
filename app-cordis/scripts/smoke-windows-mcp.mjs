import assert from 'node:assert/strict'
import { createWindowsDesktopActionHandlers, createWindowsMcpService } from '../dist/services/windowsMcp.js'

const imageSentinel = Buffer.from('secret-base64-image').toString('base64')
const snapshotText = JSON.stringify({ type: 'button', label: 'Save', bounds: { x: 1, y: 2, w: 3, h: 4 } })
const calls = []
const transport = {
  async request(method, params) {
    calls.push({ method, params })
    if (method === 'initialize') return { protocolVersion: '2025-06-18' }
    if (method === 'notifications/initialized') return undefined
    if (method === 'tools/list') {
      const schema = { type: 'object', properties: {}, additionalProperties: false }
      return { tools: [
        { name: 'Screenshot', inputSchema: schema, annotations: { readOnlyHint: true } },
        { name: 'Snapshot', inputSchema: schema, annotations: { readOnlyHint: true } },
        { name: 'DisplayInventory', inputSchema: schema, annotations: { readOnlyHint: true } },
        { name: 'ControlStatus', inputSchema: schema, annotations: { readOnlyHint: true } },
        { name: 'PowerShell', inputSchema: schema, annotations: { readOnlyHint: false } },
        { name: 'Click', inputSchema: schema, annotations: { readOnlyHint: false } },
        { name: 'Type', inputSchema: schema, annotations: { readOnlyHint: false } },
      ] }
    }
    if (method === 'tools/call' && params.name === 'Snapshot') return { content: [{ type: 'text', text: snapshotText }] }
    if (method === 'tools/call' && params.name === 'Screenshot') return { content: [{ type: 'image', mimeType: 'image/png', data: imageSentinel }] }
    throw new Error(`unexpected method ${method}`)
  },
  dispose() {},
}

const service = createWindowsMcpService({ enabled: true, endpoint: 'https://windows.invalid/mcp', token: 'test-token', timeoutMs: 100, protocolVersion: '2025-06-18' }, undefined, transport)
await service.initialize()
assert.equal(service.availableActions().length, 4)
assert.equal(service.describeActions().length, 4)
const result = await service.execute('windows.desktop.screenshot', {})
assert.match(result.message, /已获取 1 张截图/)
assert.equal(result.message.includes(imageSentinel), false)
const uiSnapshot = await service.readUiSnapshot()
assert.equal(uiSnapshot, snapshotText)
const screenshot = await service.readScreenshot()
assert.equal(screenshot.base64, imageSentinel)
assert.equal(screenshot.mimeType, 'image/png')
await assert.rejects(() => service.execute('windows.desktop.screenshot', { shell: 'nope' }), /unexpected property/)
const handler = createWindowsDesktopActionHandlers(service)[0]
const actionResult = await handler.execute({ action: handler.action, decisionId: 'd1', attentionId: 'a1', ruleId: 'skill', priority: 'normal', reason: '{}', decidedAt: Date.now() })
assert.equal(actionResult.success, true)
assert.equal(JSON.stringify(actionResult).includes(imageSentinel), false)
assert.equal(calls.filter(call => call.method === 'tools/call' && call.params.name === 'Snapshot').length, 1)
assert.equal(calls.filter(call => call.method === 'tools/call' && call.params.name === 'Screenshot').length, 3)
service.dispose()
console.log('smoke-windows-mcp: PASS')
