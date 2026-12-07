import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createScreenAnalyzer, downscaleScreenshotForVision } from '../dist/services/screenAnalyzer.js'
import { windowsMcpActions } from '../dist/plugins/windows-mcp-actions.js'
import { getConfig } from '../dist/config.js'
import { CONTROLLED_CATEGORIES, normalizeCategory } from '../dist/types/category.js'

const imageSentinel = Buffer.from('screen-secret-image-bytes').toString('base64')
const snapshot = JSON.stringify([
  { control_type: 'Button', text: 'Save', bounds: { left: 10, top: 20, right: 90, bottom: 50 }, windowTitle: 'Editor' },
  { control_type: 'Edit', text: 'Search', bounds: { left: 100, top: 20, right: 260, bottom: 48 }, windowTitle: 'Browser' },
])
let vlPayload = JSON.stringify({
  description: '编辑器窗口显示保存操作。', activeWindow: 'Editor',
  elements: [
    { type: 'button', label: 'Save', bounds: { x: 11, y: 21, w: 80, h: 30 }, confidence: 'high', interactive: true },
    { type: 'button', label: 'Canvas action', bounds: { x: 300, y: 80, w: 100, h: 36 }, confidence: 'medium', interactive: true },
  ],
})
const calls = { snapshot: 0, screenshot: 0, vision: 0, model: '', format: undefined }
let snapshotFails = false
let visionFails = false
const windows = {
  async readUiSnapshot() { calls.snapshot++; if (snapshotFails) throw new Error('snapshot offline'); return snapshot },
  async readScreenshot() { calls.screenshot++; return { mimeType: 'image/png', base64: imageSentinel } },
}
const vision = {
  async describe(image, prompt, options) {
    calls.vision++
    calls.model = options.model
    calls.format = options.format
    assert.equal(image.dataUrl, `data:image/png;base64,${imageSentinel}`)
    assert.match(prompt, /absolute pixel bounds/u)
    if (visionFails) throw new Error(`vision offline ${imageSentinel}`)
    return vlPayload
  },
}
const logLines = []
const silentLogger = { warn: (...args) => logLines.push(args.join(' ')), info: (...args) => logLines.push(args.join(' ')) }
const identityDownscale = async image => image
const analyzer = createScreenAnalyzer({ windows, vision, defaultVlModel: 'mock-vl', vlEnabled: true, downscale: identityDownscale, logger: silentLogger })

const uiOnly = await analyzer.analyze({ mode: 'ui-only' })
assert.equal(uiOnly.elements.length, 2)
assert.ok(uiOnly.elements.every(element => element.source === 'ui-automation' && element.confidence === undefined))

const textualSnapshot = 'metadata\\nUI Tree:\\ndesktop\\n  window "Editor"\\n    └── [#0] (120, 240) Button "Save"  [action: click]'
const wrappedTreeSnapshot = JSON.stringify(['metadata\nUI Tree:\ndesktop\n  window "Editor"\n    └── [#0] (120, 240) Button "Save"  [action: click]'])
const wrappedTreeAnalyzer = createScreenAnalyzer({ windows: { ...windows, async readUiSnapshot() { return wrappedTreeSnapshot } }, vision, defaultVlModel: 'mock-vl', vlEnabled: false })
const wrappedTreeResult = await wrappedTreeAnalyzer.analyze({ mode: 'ui-only', windowTitle: 'Editor' })
assert.equal(wrappedTreeResult.elements.length, 1)
assert.equal(wrappedTreeResult.elements[0].label, 'Save')
assert.deepEqual(wrappedTreeResult.elements[0].bounds, { x: 120, y: 240, w: 1, h: 1 })
assert.equal(wrappedTreeResult.elements[0].boundsKind, 'center-point')
const realFormatSnapshot = JSON.stringify(['metadata\nFocused Window:\nGrand Theft Auto V\n\nUI Tree:\n    ������ [#21] (792,1559) ��ť "��ʼ"  [action: click]  [toggle:off]'])
const realFormatAnalyzer = createScreenAnalyzer({ windows: { ...windows, async readUiSnapshot() { return realFormatSnapshot } }, vision, defaultVlModel: 'mock-vl', vlEnabled: false })
const realFormatResult = await realFormatAnalyzer.analyze({ mode: 'ui-only' })
assert.ok(realFormatResult.elements.length > 0, 'SA-2 real Snapshot tree syntax yields UIA elements')
assert.ok(['button', 'other'].includes(realFormatResult.elements[0].type))
assert.equal(realFormatResult.elements[0].bounds.x, 792)
assert.equal(realFormatResult.elements[0].bounds.y, 1559)
const textWindows = { ...windows, async readUiSnapshot() { return textualSnapshot } }
const textAnalyzer = createScreenAnalyzer({ windows: textWindows, vision, defaultVlModel: 'mock-vl', vlEnabled: false })
const textResult = await textAnalyzer.analyze({ mode: 'ui-only', windowTitle: 'Editor' })
assert.equal(textResult.elements.length, 1)
assert.equal(textResult.elements[0].label, 'Save')
assert.equal(textResult.elements[0].source, 'ui-automation')

const vlOnly = await analyzer.analyze({ mode: 'vl-only' })
assert.equal(typeof calls.format, 'object')
assert.equal(calls.format.properties.elements.type, 'array')
assert.equal(vlOnly.elements.length, 2)
assert.ok(vlOnly.elements.every(element => element.source === 'vl-inference' && ['high', 'medium', 'low'].includes(element.confidence)))

const combined = await analyzer.analyze({ mode: 'combined', vlModel: 'override-vl' })
assert.ok(combined.sources.includes('ui-automation') && combined.sources.includes('vl-inference'))
assert.equal(combined.elements.filter(element => element.label === 'Save').length, 1)
assert.equal(calls.model, 'override-vl')

const filtered = await analyzer.analyze({ mode: 'combined', windowTitle: 'Editor' })
assert.deepEqual(filtered.elements.map(item => item.label), ['Save'])
assert.equal(filtered.scope.screenshot, 'desktop')
assert.equal(filtered.scope.titleFilterMatched, true)
assert.equal(filtered.paths.vl, 'ok')
assert.equal((await analyzer.analyze({ mode: 'ui-only', windowTitle: 'Search' })).elements.length, 0)
const priorPayload = vlPayload
vlPayload = JSON.stringify({ description: '未知窗口', elements: [{ type: 'button', label: 'Maybe other window', bounds: { x: 1, y: 1, w: 10, h: 10 }, confidence: 'medium' }] })
const unknownWindow = await analyzer.analyze({ mode: 'vl-only', windowTitle: 'Editor' })
assert.equal(unknownWindow.elements.length, 0)
assert.match(unknownWindow.description, /未返回可归属于该标题/)
vlPayload = priorPayload

const autoNative = await analyzer.analyze({ mode: 'auto' })
assert.ok(autoNative.elements.length === 2 && autoNative.sources.includes('ui-automation'))
const beforeAutoVision = calls.vision
snapshotFails = true
const autoFallback = await analyzer.analyze({ mode: 'auto' })
assert.equal(calls.vision, beforeAutoVision + 1)
assert.ok(autoFallback.elements.every(element => element.source === 'vl-inference'))
snapshotFails = false
visionFails = true
const autoUiFallback = await analyzer.analyze({ mode: 'auto' })
assert.ok(autoUiFallback.elements.every(element => element.source === 'ui-automation'))
await assert.rejects(() => analyzer.analyze({ mode: 'vl-only' }), /vl-failed/u)
visionFails = false

const safeResult = await analyzer.analyze({ mode: 'vl-only' })
const serializedResult = JSON.stringify(safeResult)
assert.equal(serializedResult.includes(imageSentinel), false)
assert.equal(logLines.join('\n').includes(imageSentinel), false)
// Analyzer has no MemoryStore dependency; only structured descriptions/elements are returned.
assert.equal(Object.keys(safeResult).some(key => /image|base64|memory/iu.test(key)), false)

const config = getConfig()
assert.equal(typeof config.screenAnalyze.enabled, 'boolean')
assert.equal(typeof config.screenAnalyze.vlEnabled, 'boolean')
assert.equal(CONTROLLED_CATEGORIES.some(item => item.domain === 'basic-control' && item.subdomain === 'screen' && item.function === 'analyze'), true)
assert.deepEqual(normalizeCategory({ domain: 'basic-control', subdomain: 'screen', function: 'analyze' }), { domain: 'basic-control', subdomain: 'screen', function: 'analyze' })

function createPluginFixture(screenEnabled) {
  const registered = []
  const pluginCtx = new Context()
  pluginCtx.logger.exporter({ colors: 0, levels: { default: 0 }, export() {} })
  pluginCtx.provide('actionExecutor', { registry: { register: handler => registered.push(handler) } })
  pluginCtx.provide('vision', vision)
  const fakeWindowsService = {
    initialize: async () => {}, availableActions: () => ['windows.desktop.snapshot', 'windows.desktop.screenshot'],
    describeActions: () => [], execute: async () => ({ message: '' }),
    readUiSnapshot: windows.readUiSnapshot, readScreenshot: windows.readScreenshot, dispose() {},
  }
  const pluginConfig = { windowsMcp: { enabled: true, endpoint: 'http://mock', token: 'mock', timeoutMs: 100, protocolVersion: '2025-06-18' }, screenAnalyze: { enabled: screenEnabled, vlEnabled: true, vlModel: '' }, qwen: { apiKey: '', baseUrl: '', model: 'mock-vl' } }
  const dispose = windowsMcpActions(pluginCtx, pluginConfig, { createService: () => fakeWindowsService, downscale: identityDownscale })
  return { registered, dispose }
}
const disabledFixture = createPluginFixture(false)
await new Promise(resolve => setTimeout(resolve, 0))
assert.equal(disabledFixture.registered.some(handler => handler.action === 'screen.analyze'), false)
disabledFixture.dispose()
const enabledFixture = createPluginFixture(true)
await new Promise(resolve => setTimeout(resolve, 0))
const screenHandler = enabledFixture.registered.find(handler => handler.action === 'screen.analyze')
assert.ok(screenHandler)
assert.equal(screenHandler.requiresConfirmation, false)
assert.ok(screenHandler.parameters.properties.mode)
const handlerResult = await screenHandler.execute({ action: 'screen.analyze', actionExecutionId: 'sa-test', arguments: { mode: 'vl-only' }, reason: '{}', decisionId: 'sa-decision', eventId: 'sa-event' })
assert.equal(handlerResult.success, true)
assert.equal(handlerResult.metadata.elements.every(element => element.source === 'vl-inference' && element.confidence), true)
visionFails = true
const failedHandlerResult = await screenHandler.execute({ action: 'screen.analyze', actionExecutionId: 'sa-fail', arguments: { mode: 'vl-only' }, reason: '{}', decisionId: 'sa-fail', eventId: 'sa-event' })
assert.equal(failedHandlerResult.success, false)
assert.equal(failedHandlerResult.metadata.paths.vlStage, 'inference')
assert.match(failedHandlerResult.message, /inference/)
assert.equal(JSON.stringify(failedHandlerResult).includes(imageSentinel), false)
assert.equal(logLines.join('\n').includes(imageSentinel), false)
visionFails = false
enabledFixture.dispose()
const { spawn } = await import('node:child_process')
const fixture = await new Promise((resolve, reject) => {
  const child = spawn('magick.exe', ['-size', '2560x1600', 'xc:white', 'png:-'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  const chunks = []
  child.stdout.on('data', chunk => chunks.push(chunk))
  child.once('error', reject)
  child.once('close', code => code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error('ImageMagick fixture failed')))
})
const resized = await downscaleScreenshotForVision({ mimeType: 'image/png', base64: fixture.toString('base64') })
const dims = await new Promise((resolve, reject) => {
  const child = spawn('magick.exe', ['identify', '-format', '%w %h', 'png:-'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  let output = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
  child.once('error', reject)
  child.once('close', code => code === 0 ? resolve(output.trim().split(/\s+/u).map(Number)) : reject(new Error('ImageMagick identify failed')))
  child.stdin.end(Buffer.from(resized.base64, 'base64'))
})
assert.ok(dims[0] <= 1280 && dims[1] <= 720, 'SA-3 downscaled dimensions are capped at 1280x720')
console.log('smoke-screen-analyze: SA-1..SA-9 PASS')
