import { spawn } from 'node:child_process'
import type { WindowsMcpService } from './windowsMcp.js'
import type { VisionClient } from './vision.js'
import type { ElementBounds, ScreenAnalyzeInput, ScreenAnalyzeMode, ScreenAnalyzeResult, ScreenConfidence, ScreenElement, ScreenElementType, ScreenVisionFailure } from '../types/screen.js'

export class ScreenAnalyzeError extends Error {
  constructor(code: string, readonly paths: ScreenAnalyzeResult['paths'], readonly durationMs: number) { super(code) }
}

const MAX_VL_IMAGE_BYTES = 2 * 1024 * 1024
const SCREEN_ANALYSIS_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['description', 'activeWindow', 'elements'],
  properties: {
    description: { type: 'string' }, activeWindow: { type: 'string' },
    elements: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['type', 'label', 'bounds', 'confidence', 'interactive'], properties: {
      type: { type: 'string', enum: ['button', 'input', 'menu', 'menuitem', 'checkbox', 'link', 'text', 'image', 'list', 'listitem', 'other'] },
      label: { type: 'string' },
      bounds: { type: 'object', additionalProperties: false, required: ['x', 'y', 'w', 'h'], properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } } },
      confidence: { type: 'string', enum: ['high', 'medium', 'low'] }, interactive: { type: 'boolean' },
    } } },
  },
} satisfies Record<string, unknown>

async function downscaleScreenshot(image: { mimeType: string; base64: string }): Promise<{ mimeType: string; base64: string }> {
  const input = Buffer.from(image.base64, 'base64')
  if (!input.length || input.length > MAX_VL_IMAGE_BYTES) throw new Error('屏幕截图为空或超过 2 MiB 限制')
  const executable = process.env.CARAPACE_IMAGE_MAGICK_PATH?.trim() || 'magick.exe'
  const args = ['-', '-auto-orient', '-resize', '1280x720>', '-strip', 'png:-']
  const child = spawn(executable, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const chunks: Buffer[] = []
  let outputBytes = 0
  let stderr = ''
  child.stdout.on('data', (chunk: Buffer) => {
    outputBytes += chunk.length
    if (outputBytes <= MAX_VL_IMAGE_BYTES) chunks.push(chunk)
    else child.kill()
  })
  child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-500) })
  const completion = new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(new Error(outputBytes > MAX_VL_IMAGE_BYTES ? '缩放后的屏幕截图超过 2 MiB 限制' : `屏幕截图缩放失败 (${code ?? 'terminated'}): ${stderr.slice(0, 200)}`)))
  })
  const timer = setTimeout(() => child.kill(), 10_000)
  try {
    child.stdin.end(input)
    await completion
  } finally {
    clearTimeout(timer)
  }
  if (!chunks.length) throw new Error('屏幕截图缩放返回空图片')
  return { mimeType: 'image/png', base64: Buffer.concat(chunks).toString('base64') }
}

export async function downscaleScreenshotForVision(image: { mimeType: string; base64: string }): Promise<{ mimeType: string; base64: string }> {
  return downscaleScreenshot(image)
}

const SCREEN_ANALYSIS_PROMPT = `Analyze this screenshot. Return only a JSON object with description (string), activeWindow (title string, empty if unknown), and elements (array of objects with type, label, bounds {x,y,w,h}, confidence, interactive). List visible UI elements with absolute pixel bounds relative to the screenshot's top-left corner. Use confidence low when uncertain. Do not invent obscured elements.`

const ELEMENT_TYPES = new Set<ScreenElementType>(['button', 'input', 'menu', 'menuitem', 'checkbox', 'link', 'text', 'image', 'list', 'listitem', 'other'])
const CONFIDENCE = new Set<ScreenConfidence>(['high', 'medium', 'low'])

function parseBounds(value: unknown): ElementBounds | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const bounds = value as Record<string, unknown>
  const { x, y, w, h } = bounds
  if (![x, y, w, h].every(item => typeof item === 'number' && Number.isFinite(item)) || (w as number) <= 0 || (h as number) <= 0) return undefined
  return { x: x as number, y: y as number, w: w as number, h: h as number }
}

function normalizeSnapshot(text: string, windowTitle?: string): ScreenElement[] {
  const elements: ScreenElement[] = []
  const records: Record<string, unknown>[] = []
  let snapshotText = text
  try {
    const parsed: unknown = JSON.parse(text)
    const values = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : []
    for (const item of values) {
      if (item && typeof item === 'object' && !Array.isArray(item)) records.push(item as Record<string, unknown>)
      else if (typeof item === 'string') snapshotText += `\n${item}`
    }
  } catch {
    for (const rawLine of text.split(/\r?\n/u).slice(0, 500)) {
      try {
        const item: unknown = JSON.parse(rawLine)
        if (item && typeof item === 'object' && !Array.isArray(item)) records.push(item as Record<string, unknown>)
        else if (typeof item === 'string') snapshotText += `\n${item}`
      } catch { /* Parse supported textual snapshot rows below. */ }
    }
  }
  const appendRecord = (record: Record<string, unknown>, contextText = '') => {
    const labelValue = record.label ?? record.name ?? record.text ?? record.Name ?? record.Text
    const label = typeof labelValue === 'string' ? labelValue.trim() : ''
    const typeValue = String(record.type ?? record.control_type ?? record.controlType ?? record.ControlType ?? 'other').toLocaleLowerCase().replace(/^uia_?/u, '') as ScreenElementType
    const rawBounds = record.bounds ?? record.BoundingRectangle ?? record.boundingRectangle
    let bounds = parseBounds(rawBounds)
    if (!bounds && rawBounds && typeof rawBounds === 'object' && !Array.isArray(rawBounds)) {
      const rectangle = rawBounds as Record<string, unknown>
      const left = rectangle.left ?? rectangle.x
      const top = rectangle.top ?? rectangle.y
      const right = rectangle.right
      const bottom = rectangle.bottom
      if ([left, top, right, bottom].every(value => typeof value === 'number' && Number.isFinite(value))) {
        const width = (right as number) - (left as number)
        const height = (bottom as number) - (top as number)
        bounds = parseBounds({ x: left, y: top, w: width, h: height })
      }
    }
    const context = `${contextText} ${String(record.windowTitle ?? record.window ?? record.window_title ?? '')}`
    if (!label || !bounds || (windowTitle && !context.toLocaleLowerCase().includes(windowTitle.toLocaleLowerCase()))) return
    elements.push({
      type: ELEMENT_TYPES.has(typeValue) ? typeValue : 'other', label: label.slice(0, 200), bounds,
      source: 'ui-automation',
      ...(typeof record.focused === 'boolean' ? { focused: record.focused } : {}),
      ...(typeof record.interactive === 'boolean' ? { interactive: record.interactive } : {}),
    })
  }
  for (const record of records.slice(0, 500)) {
    appendRecord(record)
    const children = record.children ?? record.elements
    if (Array.isArray(children)) for (const child of children.slice(0, 500)) {
      if (child && typeof child === 'object' && !Array.isArray(child)) appendRecord(child as Record<string, unknown>, String(record.title ?? record.windowTitle ?? ''))
    }
  }
  const normalized = snapshotText.replace(/\\r\\n/gu, '\n').replace(/\\n/gu, '\n').replace(/\\r/gu, '\n').replace(/\\t/gu, '\t')
  const lines = normalized.split(/\r?\n/u).slice(0, 500)
  let currentWindow = ''
  for (const line of lines) {
    const trimmed = line.trim()
    const windowMatch = /^[\s│├└─]*window\s+["'](?<title>.*)["']\s*$/iu.exec(trimmed)
    if (windowMatch?.groups) { currentWindow = windowMatch.groups.title ?? ''; continue }
    const match = /^(?:[^()]{0,80}?)?(?:\[#\d+\]\s*)?\((?<x>-?\d+)\s*,\s*(?<y>-?\d+)\)\s+(?<type>[^"'\[\]()]{1,40}?)\s+["'](?<label>.*?)["']\s+\[action:/u.exec(trimmed)
    if (!match?.groups) continue
    const label = match.groups.label!.trim()
    const bounds = parseBounds({ x: Number(match.groups.x), y: Number(match.groups.y), w: 1, h: 1 })
    if (!label || !bounds || (windowTitle && !currentWindow.toLocaleLowerCase().includes(windowTitle.toLocaleLowerCase()))) continue
    const typeName = match.groups.type!.trim().toLocaleLowerCase()
    const type: ScreenElementType = /button|按钮/u.test(typeName) ? 'button' : /edit|input|文本框|编辑/u.test(typeName) ? 'input' : /text|文本|文字/u.test(typeName) ? 'text' : /checkbox|复选框/u.test(typeName) ? 'checkbox' : /link|链接/u.test(typeName) ? 'link' : /menuitem|菜单项/u.test(typeName) ? 'menuitem' : /menu|菜单/u.test(typeName) ? 'menu' : /listitem|列表项/u.test(typeName) ? 'listitem' : /list|列表/u.test(typeName) ? 'list' : 'other'
    elements.push({ type, label: label.slice(0, 200), bounds, boundsKind: 'center-point', source: 'ui-automation', interactive: !['text', 'other'].includes(type) })
  }
  return elements.slice(0, 250)
}

function parseVlResult(raw: string): { description: string; activeWindow?: NonNullable<ScreenAnalyzeResult['activeWindow']>; elements: ScreenElement[] } {
  let value: unknown
  try { value = JSON.parse(raw) } catch { throw new Error('VL 返回的屏幕分析不是合法 JSON') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('VL 返回的屏幕分析结构无效')
  const record = value as Record<string, unknown>
  if (typeof record.description !== 'string' || !Array.isArray(record.elements)) throw new Error('VL 屏幕分析缺少 description 或 elements')
  const rawWindow = record.activeWindow
  const windowRecord = rawWindow && typeof rawWindow === 'object' && !Array.isArray(rawWindow) ? rawWindow as Record<string, unknown> : undefined
  const activeWindow = typeof rawWindow === 'string' && rawWindow.trim()
    ? { title: rawWindow.trim().slice(0, 200) }
    : windowRecord && typeof windowRecord.title === 'string' && windowRecord.title.trim() && parseBounds(windowRecord.bounds)
      ? { title: windowRecord.title.trim().slice(0, 200), bounds: parseBounds(windowRecord.bounds)! }
      : undefined
  const elements: ScreenElement[] = []
  for (const item of record.elements.slice(0, 150)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const element = item as Record<string, unknown>
    const label = typeof element.label === 'string' ? element.label.trim() : ''
    const bounds = parseBounds(element.bounds)
    const confidence = typeof element.confidence === 'string' ? element.confidence as ScreenConfidence : 'low'
    if (!label || !bounds || !CONFIDENCE.has(confidence)) continue
    const type = typeof element.type === 'string' ? element.type.toLocaleLowerCase() as ScreenElementType : 'other'
    elements.push({ type: ELEMENT_TYPES.has(type) ? type : 'other', label: label.slice(0, 200), bounds, source: 'vl-inference', confidence, interactive: typeof element.interactive === 'boolean' ? element.interactive : false })
  }
  return { description: record.description.slice(0, 1000), ...(activeWindow ? { activeWindow } : {}), elements }
}

function mergeElements(primary: ScreenElement[], supplemental: ScreenElement[]): ScreenElement[] {
  const merged = [...primary]
  for (const candidate of supplemental) {
    const duplicate = merged.some(existing => existing.label.toLocaleLowerCase() === candidate.label.toLocaleLowerCase()
      && Math.abs(existing.bounds.x - candidate.bounds.x) < Math.max(existing.bounds.w, candidate.bounds.w)
      && Math.abs(existing.bounds.y - candidate.bounds.y) < Math.max(existing.bounds.h, candidate.bounds.h))
    if (!duplicate) merged.push(candidate)
  }
  return merged.slice(0, 250)
}

export function createScreenAnalyzer(deps: { windows: WindowsMcpService; vision: VisionClient; defaultVlModel: string; vlEnabled: boolean; downscale?: typeof downscaleScreenshotForVision; logger?: { warn(msg: string, ...args: unknown[]): void } }) {
  return {
    async analyze(input: ScreenAnalyzeInput = {}, signal?: AbortSignal): Promise<ScreenAnalyzeResult> {
      const startedAt = Date.now()
      const mode: ScreenAnalyzeMode = input.mode ?? 'auto'
      if (!['auto', 'ui-only', 'vl-only', 'combined'].includes(mode)) throw new Error('screen.analyze mode 无效')
      const windowTitle = input.windowTitle?.trim() || undefined
      const wantsUi = mode !== 'vl-only'
      const wantsVl = mode === 'vl-only' || mode === 'combined' || (mode === 'auto' && deps.vlEnabled)
      const paths: ScreenAnalyzeResult['paths'] = { ui: 'not-run', vl: 'not-run' }
      const fail = (code: string) => new ScreenAnalyzeError(code, paths, Date.now() - startedAt)
      if (wantsVl && !deps.vlEnabled) throw fail('VL 屏幕分析未启用')
      let uiElements: ScreenElement[] = []
      if (wantsUi) {
        try { uiElements = normalizeSnapshot(await deps.windows.readUiSnapshot(), windowTitle); paths.ui = 'ok' }
        catch { paths.ui = 'failed'; deps.logger?.warn('[screen.analyze] UI Automation path failed') }
      }
      let vl: ReturnType<typeof parseVlResult> | undefined
      let screenshot: ScreenAnalyzeResult['scope']['screenshot'] = 'not-requested'
      if (wantsVl && (mode !== 'auto' || uiElements.length === 0)) {
        let stage: ScreenVisionFailure = 'screenshot'
        paths.vlModel = input.vlModel?.trim() || deps.defaultVlModel
        const deadline = AbortSignal.timeout(30_000)
        const vlSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
        try {
          screenshot = 'desktop'
          const capture = await deps.windows.readScreenshot()
          stage = 'resize'
          const image = await (deps.downscale ?? downscaleScreenshotForVision)(capture)
          stage = 'inference'
          vlSignal.throwIfAborted()
          const raw = await deps.vision.describe({ dataUrl: `data:${image.mimeType};base64,${image.base64}` }, SCREEN_ANALYSIS_PROMPT, { maxTokens: 2048, model: paths.vlModel, signal: vlSignal, format: SCREEN_ANALYSIS_SCHEMA })
          stage = 'response-format'
          vl = parseVlResult(raw)
          paths.vl = 'ok'
        } catch {
          paths.vl = 'failed'
          paths.vlStage = deadline.aborted ? 'timeout' : stage
          deps.logger?.warn('[screen.analyze] VL path failed stage=%s', paths.vlStage)
        }
      }
      if (paths.ui === 'failed' && paths.vl === 'failed') throw fail('both-paths-failed')
      if (paths.ui === 'failed' && paths.vl === 'not-run') throw fail('ui-failed')
      if (paths.vl === 'failed' && paths.ui === 'not-run') throw fail('vl-failed')
      const titleFilterMatched = windowTitle && paths.ui === 'ok' ? uiElements.length > 0 : null
      // The desktop screenshot has no per-element window ownership. Never attach its elements to a requested window.
      const elements = mergeElements(uiElements, windowTitle ? [] : vl?.elements ?? [])
      const sources = [...new Set(elements.map(element => element.source))]
      const description = [
        windowTitle ? '窗口标题仅过滤 UI Automation 结果，不会切换窗口或裁剪截图。' : vl?.description,
        uiElements.length ? `UI Automation 识别到 ${uiElements.length} 个原生控件。` : undefined,
        windowTitle && !uiElements.length ? '未返回可归属于该标题的控件；不代表窗口不存在。' : undefined,
        paths.ui === 'failed' ? 'UI Automation 快照失败。' : undefined,
        paths.vl === 'failed' ? `视觉分析未完成（${paths.vlStage}）。` : undefined,
      ].filter(Boolean).join(' ') || '未识别到可描述的界面元素。'
      return { mode, scope: { windowTitleFilter: windowTitle, screenshot, titleFilterMatched }, paths, description, ...(vl?.activeWindow ? { activeWindow: vl.activeWindow } : {}), elements, sources, durationMs: Date.now() - startedAt }
    },
  }
}
