import type { Context } from '@deepseek-ai/cordis'
import type { CarapaceConfig } from '../config.js'
import { createOrderActionHandlers, createOrderMcpService } from '../services/orderMcp.js'
import type { ActionExecutorService } from '../types/action.js'
import type { LocationService } from '../services/location.js'

/** 默认装配只读 ActionHandler；订单取消需按供应商显式启用。 */
export function orderMcpActions(ctx: Context, config: CarapaceConfig) {
  const location = ctx.get('location') as LocationService | undefined
  const service = createOrderMcpService(config.orderMcp, ctx.logger, location)
  const allowLuckinCancel = !config.dryRun && process.env.CARAPACE_LUCKIN_CANCEL_ENABLED === '1'
  const allowMcdCancel = !config.dryRun && process.env.CARAPACE_MCD_CANCEL_ENABLED === '1'
  ctx.provide('orderMcp', service)
  let disposed = false

  void service.initialize().then(() => {
    if (disposed) return
    const executor = ctx.get('actionExecutor') as ActionExecutorService | undefined
    if (!executor) {
      ctx.logger.warn('[order-mcp] ActionExecutor 不可用；点餐只读 Action 未注册')
      return
    }
    for (const handler of createOrderActionHandlers({ service, logger: ctx.logger })) {
      executor.registry.register(handler)
    }
    if (allowLuckinCancel) {
      const cancellation = service.luckinCancellationHandler()
      if (cancellation) executor.registry.register(cancellation)
      else ctx.logger.warn('[order-mcp] 瑞幸取消工具不可用，未注册取消 Action')
    }
    if (allowMcdCancel) {
      const cancellation = service.mcdCancellationHandler()
      if (cancellation) executor.registry.register(cancellation)
      else ctx.logger.warn('[order-mcp] 麦当劳取消工具不可用，未注册取消 Action')
    }
    ctx.logger.info('[order-mcp] 只读 Action 已注册，%d 项', service.availableActions().length)
  }).catch((err: unknown) => {
    const detail = err instanceof Error ? err.message : 'MCP discovery failed'
    ctx.logger.warn('[order-mcp] 初始化失败；相关 Action 保持关闭：%s', detail.slice(0, 160))
  })

  return () => {
    disposed = true
    service.dispose()
  }
}
orderMcpActions.inject = ['actionExecutor', 'location']
