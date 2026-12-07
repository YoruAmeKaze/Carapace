import { createScreenAnalyzer, ScreenAnalyzeError } from '../services/screenAnalyzer.js'
import type { VisionClient } from '../services/vision.js'
import type { ScreenAnalyzeInput } from '../types/screen.js'
import type { Context } from '@deepseek-ai/cordis'
import type { CarapaceConfig } from '../config.js'
import type { ActionExecutorService } from '../types/action.js'
import { createWindowsDesktopActionHandlers, createWindowsMcpService } from '../services/windowsMcp.js'

/** Optional Windows-MCP read-only integration. Disabled by default and fail-closed. */
export function windowsMcpActions(ctx: Context, config: CarapaceConfig, dependencies: { createService?: typeof createWindowsMcpService; downscale?: (image: { mimeType: string; base64: string }) => Promise<{ mimeType: string; base64: string }> } = {}) {
  const service = (dependencies.createService ?? createWindowsMcpService)(config.windowsMcp, ctx.logger)
  let disposed = false
  void service.initialize().then(() => {
    if (disposed) return
    const executor = ctx.get('actionExecutor') as ActionExecutorService | undefined
    if (!executor) {
      ctx.logger.warn('[windows-mcp] ActionExecutor 不可用；桌面 Action 未注册')
      return
    }
    for (const handler of createWindowsDesktopActionHandlers(service, ctx.logger)) executor.registry.register(handler)
    if (config.screenAnalyze.enabled && config.windowsMcp.enabled) {
      const vision = ctx.get('vision') as VisionClient | undefined
      if (!vision) ctx.logger.warn('[screen.analyze] VisionClient 不可用；screen.analyze 未注册')
      else {
        const analyzer = createScreenAnalyzer({ windows: service, vision, defaultVlModel: config.screenAnalyze.vlModel || config.qwen.model, vlEnabled: config.screenAnalyze.vlEnabled, downscale: dependencies.downscale, logger: ctx.logger })
        executor.registry.register({
          action: 'screen.analyze', name: 'screen-analyze-readonly', requiresConfirmation: false,
          llmDescription: '只读观察。整块屏幕的可见画面用 vl-only 或 combined；auto 有 UIA 元素时不截图，不能据此称为整屏视觉。windowTitle 仅筛选已有 UIA 窗口归属，不切换窗口、不裁剪截图；窗口控件查询用 ui-only。boundsKind=center-point 是中心点，不是控件尺寸。不要把空结果当作窗口不存在，也不要在失败后反复调用。无须指定 vlModel，除非用户明确要求。不会点击或输入。',
          parameters: { type: 'object', properties: { mode: { type: 'string', enum: ['auto', 'ui-only', 'vl-only', 'combined'] }, windowTitle: { type: 'string', minLength: 1, maxLength: 160 }, vlModel: { type: 'string', minLength: 1, maxLength: 120 } }, additionalProperties: false },
          async execute(input) {
            let args: ScreenAnalyzeInput = input.arguments ?? {}
            if (!Object.keys(args).length && input.reason.trim().startsWith('{')) {
              try { args = JSON.parse(input.reason) as ScreenAnalyzeInput } catch { return { success: false, action: input.action, decisionId: input.decisionId, error: 'INVALID_ARGUMENT', message: '屏幕分析参数不是有效 JSON。', executedAt: Date.now() } }
            }
            try {
              const result = await analyzer.analyze(args)
              return { success: true, action: input.action, decisionId: input.decisionId, sourceEventId: input.eventId, message: result.description, metadata: { ...result }, executedAt: Date.now() }
            } catch (error) {
              const details = error instanceof ScreenAnalyzeError ? { paths: error.paths, durationMs: error.durationMs } : {}
              const code = error instanceof ScreenAnalyzeError ? error.message : 'screen-failed'
              const stage = details.paths?.vlStage
              ctx.logger.warn('[screen.analyze] failed code=%s stage=%s', code, stage ?? '-')
              return { success: false, action: input.action, decisionId: input.decisionId, sourceEventId: input.eventId, error: 'SCREEN_ANALYZE_FAILED', message: stage ? `视觉分析未完成（${stage}），没有新的视觉结果。` : '当前屏幕分析未完成。', metadata: { code, ...details }, executedAt: Date.now() }
            }
          },
        })
        ctx.logger.info('[screen.analyze] 只读 Action 已注册 vlEnabled=%s', config.screenAnalyze.vlEnabled)
      }
    }
    ctx.logger.info('[windows-mcp] 只读桌面 Action 已注册，%d 项', service.availableActions().length)
  }).catch((error: unknown) => {
    ctx.logger.warn('[windows-mcp] 服务未启用：%s', error instanceof Error ? error.message : String(error))
  })
  return () => { disposed = true; service.dispose() }
}
