export type ScreenAnalyzeMode = 'auto' | 'ui-only' | 'vl-only' | 'combined'
export type ScreenElementType = 'button' | 'input' | 'menu' | 'menuitem' | 'checkbox' | 'link' | 'text' | 'image' | 'list' | 'listitem' | 'other'
export type ScreenElementSource = 'ui-automation' | 'vl-inference'
export type ScreenConfidence = 'high' | 'medium' | 'low'
export type ScreenVisionFailure = 'screenshot' | 'resize' | 'inference' | 'timeout' | 'response-format'
export type ScreenPathStatus = 'not-run' | 'ok' | 'failed'

export interface ScreenAnalyzeInput {
  mode?: ScreenAnalyzeMode
  windowTitle?: string
  vlModel?: string
}

export interface ElementBounds {
  x: number
  y: number
  w: number
  h: number
}

export interface ScreenElement {
  type: ScreenElementType
  /** UIA text snapshots provide a center point, represented by 1×1 bounds. */
  boundsKind?: 'center-point'
  label: string
  bounds: ElementBounds
  source: ScreenElementSource
  confidence?: ScreenConfidence
  focused?: boolean
  interactive?: boolean
}

export interface ScreenAnalyzeResult {
  mode: ScreenAnalyzeMode
  scope: { windowTitleFilter?: string; screenshot: 'desktop' | 'not-requested'; titleFilterMatched: boolean | null }
  paths: { ui: ScreenPathStatus; vl: ScreenPathStatus; vlStage?: ScreenVisionFailure; vlModel?: string }
  description: string
  activeWindow?: { title: string; processName?: string; bounds?: ElementBounds }
  elements: ScreenElement[]
  sources: ScreenElementSource[]
  durationMs: number
}
