/**
 * Orca Action Executor Plugin — Cordis integration (Phase 4.B + Phase 4.C)
 *
 * 职责：
 * - 创建 ActionExecutor 实例（含 ActionHandlerRegistry + DeferredActionStore）
 * - 注册内置 handler：noop / remember(store-dep) / defer / act-stub（默认）
 * - Phase 4.C 注册真实 notify handler（依赖 feishu + eventBus；缺失则保留 notify-stub）
 * - 订阅 'orca/decision'（decision-engine emit 的产物）
 * - 每个 Decision → executor.execute() → ctx.emit('orca/action-result')
 * - 提供 ctx.actionExecutor service（便于外部直接调用）
 * - 返回 dispose 钩子（unsubscribe）
 *
 * 关键设计（严格分层）：
 * - **不阻塞原始 Decision publisher**（ctx.on 是 listener；不影响 orca/decision emit）
 * - **不重新评估 Attention 规则 / priority / Decision**
 * - **不修改 Decision / AttentionItem / WorldState**
 * - **handler 异常隔离**：handler.execute 抛错被 catch 转化为 ActionResult.success=false
 *
 * 安全约束（用户决策，2026-08-27）：
 * - act handler 默认 stub（success=false + "action handler not configured"）
 * - 不允许任意 shell / 任意 JS / 任意插件调用
 * - 不允许 fake shell executor
 *
 * Cordis quirk 防护：
 * - listener try/catch（handler 异常不崩服务、不阻塞其他 listener）
 * - emit 使用 ctx.emit（与现有事件机制一致）
 *
 * 挂载时序：
 * - ActionExecutor 必须在 DecisionEngine 之后挂载（依赖 orca/decision emit）
 * - remember handler 需要 infoStore；infoAgents plugin 已先挂（infoStore 已 provide）
 * - notify handler 需要 feishu + eventBus；index.ts 已先 provide feishu（line 45）+ orcaRuntime provide eventBus
 *
 * 配置：
 * - ORCA_ACTION_ENABLED 默认 false（用户决策：默认安全）
 * - 启用时挂载 plugin；不启用时跳过整个 executor
 */

import type { Context } from '@deepseek-ai/cordis'
import type { OrcaConfig } from '../config.js'
import type { Decision } from '../types/decision.js'
import type { ActionExecutorService } from '../types/action.js'
import { createCurrentLocationHandler, createLocationService } from '../services/location.js'
import { createSkillCatalog, createSkillLoader, defaultSkillsRoot } from '../services/skillCatalog.js'
import {
  createActionExecutor,
  createFilesystemReadHandler,
  createSystemInfoHandler,
  createMemoryForgetHandler,
  createMemoryRememberHandler,
  createNotifyHandler,
  createRememberHandler,
  createActHandler,
} from '../services/action.js'
import { actionFingerprint, createContinuationStateService } from '../services/continuationState.js'
import { createCapabilityHandlers } from '../services/capability-actions.js'

function logActionResultDebug(ctx: Context, result: import('../types/action.js').ActionResult): void {
  if (process.env.ORCA_COGNITION_DEBUG !== '1') return
  ctx.logger.info(
    '[cognition-debug] action-result action=%s decisionId=%s success=%s\n%s',
    result.action,
    result.decisionId,
    String(result.success),
    JSON.stringify(result, null, 2),
  )
}

/**
 * ActionExecutor Cordis plugin
 *
 * EventBus 是 ActionResult 回流 CognitionCore 的必需依赖，使用 Cordis inject
 * 门控确保插件激活时已处于正确的 runtime fiber。其他服务仍按需获取。
 * 订阅 ctx.on('orca/decision') 不阻塞 emit（ctx.on 注册的是 listener；emit 是 sync 派发所有 listener）。
 */
export function actionExecutor(ctx: Context, _config: OrcaConfig) {
  // 1. 创建 ActionExecutor（含 registry + deferred store）
  const executor: ActionExecutorService = createActionExecutor()
  ctx.provide('actionExecutor', executor)
  const continuation = createContinuationStateService()
  ctx.provide('continuationState', continuation)
  const skillCatalog = createSkillCatalog(() => executor.registry.list())
  ctx.provide('skillCatalog', skillCatalog)
  ctx.provide('skillLoader', createSkillLoader(defaultSkillsRoot(), skillCatalog))

  const locationService = _config.location?.enabled
    ? createLocationService(_config.location)
    : undefined
  if (locationService) {
    ctx.provide('location', locationService)
    executor.registry.register(createCurrentLocationHandler(locationService))
    ctx.logger.info('[action-executor] location.current 已启用，系统授权定位；坐标仅短期保存在内存')
  } else {
    ctx.logger.info('[action-executor] location.current 未启用，设置 ORCA_LOCATION_ENABLED=1 并授予系统定位权限后可用')
  }

  ctx.provide('actionDescriptions', () => [
    ...(locationService ? [
      '- location.current: 获取本机当前定位，并在逆地理服务可用时返回人类可读地址，供需要当前位置的附近查询使用。仅在相关请求需要当前位置时调用；参数 JSON 为 {}。精确坐标不会返回给对话或写入日志。',
    ] : []),
  ])

  // 2. 注入 remember handler（依赖 infoStore）
  // infoStore 在 infoAgents plugin 中 provide；这里用 ctx.get 软获取（未启用时跳过）
  const store = ctx.get('infoStore') as
    | Parameters<typeof createRememberHandler>[0]['store']
    | undefined
  if (store) {
    executor.registry.register(createRememberHandler({
      store,
      logger: ctx.logger,
    }))
    ctx.logger.info('[action-executor] remember handler 已挂载，infoStore 依赖')
  } else {
    ctx.logger.info(
      '[action-executor] infoStore 未提供；remember handler 未挂载（其他 handler 不受影响）',
    )
  }

  // 2.5 注入 notify handler（Phase 4.C 真实通知；依赖 feishu + eventBus）
  // 任一缺失则保留默认 notify-stub（failResult）。注意 Last-Write-Wins：override stub。
  const feishu = ctx.get('feishu') as
    | Parameters<typeof createNotifyHandler>[0]['feishu']
    | undefined
  const eventBus = ctx.eventBus as
    | Parameters<typeof createNotifyHandler>[0]['eventBus']
    | undefined
  if (feishu && eventBus) {
    executor.registry.register(createNotifyHandler({
      feishu,
      eventBus,
      dryRun: _config.dryRun,
      urgency2Enabled: process.env.ORCA_URGENCY2_ENABLED === '1',
      logger: ctx.logger,
    }))
    ctx.logger.info(
      '[action-executor] notify handler 已挂载，真实通知；feishu + eventBus；dryRun=%s',
      _config.dryRun,
    )
  } else {
    ctx.logger.info(
      '[action-executor] feishu 或 eventBus 未提供；notify-stub 保留（failResult）',
    )
  }

  // 2.6 注入 memory.remember / memory.forget handler（Phase 5.2；依赖 ctx.memory）
  const memory = ctx.get('memory') as
    | Parameters<typeof createMemoryRememberHandler>[0]['memory']
    | undefined
  if (memory) {
    executor.registry.register(createMemoryRememberHandler({ memory, logger: ctx.logger }))
    executor.registry.register(createMemoryForgetHandler({ memory, logger: ctx.logger }))
    ctx.logger.info('[action-executor] memory.remember + memory.forget handler 已挂载')
  } else {
    ctx.logger.info(
      '[action-executor] memory 未提供；memory.remember/forget handler 未挂载',
    )
  }

  // 基础能力 Action：Skill 只描述能力，实际执行仍统一走 ActionHandlerRegistry。
  const filesystemRoot = _config.filesystem?.readRoot || process.env.ORCA_WORKSPACE_ROOT || process.cwd()
  const capabilityHandlers = createCapabilityHandlers({
    workspaceRoot: filesystemRoot,
    logger: ctx.logger,
  })
  for (const handler of capabilityHandlers) executor.registry.register(handler)

  // Real act is opt-in and can only dispatch the explicitly allowlisted
  // capability handlers. No shell, eval, or dynamic plugin lookup is exposed.
  if (process.env.ORCA_ACT_ENABLED === '1') {
    const allowlist = new Set((process.env.ORCA_ACT_ALLOWLIST ?? '')
      .split(',').map((value) => value.trim()).filter(Boolean))
    const capabilities = capabilityHandlers
      .filter((handler) => allowlist.has(handler.action))
      .map((handler) => ({
        name: handler.action,
        execute: async (payload: unknown) => {
          const result = await handler.execute({
            decisionId: `act-capability-${Date.now()}`,
            attentionId: 'act-capability',
            ruleId: 'act-capability',
            action: handler.action,
            priority: 'normal',
            reason: JSON.stringify(payload ?? {}),
            decidedAt: Date.now(),
          })
          if (!result.success) throw new Error(result.error ?? 'capability failed')
          return result.data?.values ?? result.metadata ?? {}
        },
      }))
    if (capabilities.length > 0) {
      executor.registry.register(createActHandler({ capabilities, logger: ctx.logger }))
      ctx.logger.info('[action-executor] real act handler 已启用，allowlist=%s', [...allowlist].join(','))
    } else {
      ctx.logger.warn('[action-executor] ORCA_ACT_ENABLED=1 但 ORCA_ACT_ALLOWLIST 为空；act-stub 保留')
    }
  }

  // 2.8 注入 system.info handler（Phase E；只读系统环境）
  if (_config.filesystem?.readRoot) {
    executor.registry.register(createSystemInfoHandler({ diskPath: _config.filesystem.readRoot, logger: ctx.logger }))
    ctx.logger.info('[action-executor] system.info handler 已挂载，只读系统快照')
  }

  // 2.7 注入 filesystem.read handler（Phase D；依赖 config.filesystem.readRoot）
  if (_config.filesystem?.readRoot) {
    executor.registry.register(createFilesystemReadHandler({
      allowedRoot: _config.filesystem.readRoot,
      logger: ctx.logger,
    }))
    ctx.logger.info('[action-executor] filesystem.read handler 已挂载，readRoot=%s', _config.filesystem.readRoot)
  } else {
    ctx.logger.info(
      '[action-executor] filesystem.readRoot 未配置；filesystem.read handler 未挂载',
    )
  }

  ctx.logger.info(
    '[action-executor] 已启动，handlers: %s',
    executor.registry.list().map((h) => `${h.action}=${h.name}`).join(', '),
  )

  // 3. 订阅 'orca/decision'：每个 Decision → execute → emit 'orca/action-result'
  // - listener try/catch 包裹（异常不崩其他 listener；cordis quirk 防护）
  // - handler.execute 是 async（Promise）；fire-and-forget 不阻塞 emit
  // - disposed 闸门（Phase 4.B Review 修复）：dispose 后 in-flight execute 完成时
  //   不再 emit / 不再 logger.warn（避免 disposed ctx 仍被回调）
  let disposed = false
  const unsubscribe = ctx.on('orca/decision', (decision: Decision) => {
    try {
      const source = decision.eventId ? ctx.eventBus.get(decision.eventId) : undefined
      const sessionId = source?.sessionId
      if (sessionId && decision.reason.trim().startsWith('{')) {
        let args: Record<string, unknown> = {}
        try { args = JSON.parse(decision.reason) as Record<string, unknown> } catch { /* handler reports malformed args */ }
        const task = continuation.get(sessionId)
        const matching = task?.completedActions.filter((entry) => entry.argsFingerprint === actionFingerprint(task.id, decision.action, args)) ?? []
        const duplicate = matching.some((entry) => entry.success) || matching.length >= 2
        if (duplicate) {
          ctx.logger.info('[action-executor] 跳过已完成或达到重试上限的重复 Action action=%s decisionId=%s sessionId=%s', decision.action, decision.decisionId, sessionId)
          const duplicateResult = {
            success: matching.some((entry) => entry.success), action: decision.action, decisionId: decision.decisionId, sourceEventId: decision.eventId,
            message: matching.some((entry) => entry.success) ? '该查询已完成，复用之前的结果。' : '该查询此前失败且已达到重试上限。',
            error: matching.some((entry) => entry.success) ? undefined : '同一参数的 Action 已达到重试上限',
            errorInfo: matching.some((entry) => entry.success) ? undefined : { code: 'REMOTE_BUSINESS_ERROR', retryable: false, message: '同一参数的 Action 已达到重试上限' },
            metadata: { duplicate: true, argumentsJson: decision.reason }, executedAt: Date.now(),
          } satisfies import('../types/action.js').ActionResult
          logActionResultDebug(ctx, duplicateResult)
          ctx.emit('orca/action-result', duplicateResult)
          return
        }
      }
      // 异步执行；结果通过 emit 派发
      void executor.execute(decision)
        .then((result) => {
          if (disposed) return
          if (!result.metadata && decision.reason.trim().startsWith('{')) {
            result.metadata = { argumentsJson: decision.reason }
          }
          logActionResultDebug(ctx, result)
          ctx.emit('orca/action-result', result)
        })
        .catch((err: unknown) => {
          if (disposed) return
          // executor.execute 内部已 try/catch，这里只是兜底；不应触发
          const detail = err instanceof Error ? err.message : String(err)
          ctx.logger.warn('[action-executor] 兜底捕获异常 (decisionId=%s): %s',
            decision?.decisionId ?? '?', detail)
          const fallbackResult = {
            success: false,
            action: decision?.action ?? 'unknown',
            decisionId: decision?.decisionId ?? 'unknown',
            sourceEventId: decision?.eventId,
            error: `executor threw (unexpected): ${detail}`,
            executedAt: Date.now(),
          } satisfies import('../types/action.js').ActionResult
          logActionResultDebug(ctx, fallbackResult)
          ctx.emit('orca/action-result', fallbackResult)
        })
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      ctx.logger.warn('[action-executor] listener 异常 (decisionId=%s): %s',
        decision?.decisionId ?? '?', detail)
    }
  })

  // 4. ActionResult → EventBus bridge（Phase D）
  // 末端分发：所有 ActionResult 都进入 EventBus，但不修改 WorldState。
  // bridge 不参与调度/重试/路由，只负责事件分发。
  const actionResultBus = ctx.eventBus as
    | {
        get(id: string): { source: string; sessionId?: string; data: Record<string, unknown> } | undefined
        publish(input: {
          id?: string
          source: string
          type: string
          timestamp?: number
          data?: Record<string, unknown>
          priority?: number
          sessionId?: string
        }): void
      }
    | undefined
  const unsubscribeActionResult = actionResultBus
      ? ctx.on('orca/action-result', (result: import('../types/action.js').ActionResult) => {
        if (disposed) return
        // no_action 是 Attention/Decision 的无副作用终点：保留 orca/action-result
        // 供执行审计观察，但不把它伪装成需要 Cognition 继续处理的工具结果。
        if (result.action === 'no_action') {
          ctx.logger.debug(
            '[action-executor] 跳过 no_action 的 ActionResult→EventBus 回流 decisionId=%s sourceEventId=%s',
            result.decisionId, result.sourceEventId ?? '(none)',
          )
          return
        }
        // 工具结果作为内部事件进入 EventBus；Attention → Scheduler → CognitionCore
        // 负责把结果转成 Orca 回复。这里不直接把函数结果展示到 Dashboard/Feishu。
        const sourceEvent = result.sourceEventId ? actionResultBus.get(result.sourceEventId) : undefined
        const sessionId = sourceEvent?.sessionId
        if (sessionId) {
          let args: Record<string, unknown> = {}
          try { args = JSON.parse(result.metadata?.argumentsJson as string ?? '{}') as Record<string, unknown> } catch { /* metadata is optional */ }
          const recorded = continuation.recordAction({ channelSessionId: sessionId, action: result.action, args, success: result.success, resultRef: result.decisionId, resultSummary: result.message ?? result.error })
          if (!result.success && result.errorInfo && !result.errorInfo.retryable) recorded.state.status = 'failed'
          if (result.success && result.data) {
            for (const [name, value] of Object.entries(result.data.values)) {
              continuation.setSlot(sessionId, name, { value, sourceAction: result.action, sourceEventId: result.sourceEventId })
            }
          }
        }
        // A follow-up Action is triggered by the previous internal
        // action-result event. Preserve the original channel route carried
        // in that event instead of requiring every Decision to point directly
        // at the first dashboard/Feishu message.
        const dashboardMessageId = sourceEvent?.source === 'dashboard' && typeof sourceEvent.data.id === 'string'
          ? sourceEvent.data.id
          : typeof sourceEvent?.data.dashboardMessageId === 'string'
            ? sourceEvent.data.dashboardMessageId
            : undefined
        const chatId = sourceEvent?.source === 'feishu' && typeof sourceEvent.data.chatId === 'string'
          ? sourceEvent.data.chatId
          : typeof sourceEvent?.data.chatId === 'string'
            ? sourceEvent.data.chatId
            : undefined
        if (!sourceEvent || (!dashboardMessageId && !chatId)) {
          ctx.logger.warn(
            '[action-executor] ActionResult 缺少原会话路由信息；结果事件无法触发用户回复 action=%s decisionId=%s sourceEventFound=%s',
            result.action, result.decisionId, String(Boolean(sourceEvent)),
          )
        }
        actionResultBus.publish({
          source: 'internal',
          type: 'action-result',
          data: {
            action: result.action,
            success: result.success,
            decisionId: result.decisionId,
            message: result.message,
            error: result.error,
            errorInfo: result.errorInfo,
            resultData: result.data,
            sourceEventId: result.sourceEventId,
            dashboardMessageId,
            chatId,
            metadata: result.metadata,
          },
          priority: 1,
          sessionId,
        })
        ctx.logger.info(
          '[action-executor] ActionResult 已发布到 EventBus action=%s decisionId=%s sourceEventFound=%s replyTarget=%s',
          result.action, result.decisionId, String(Boolean(sourceEvent)),
          dashboardMessageId ? 'dashboard' : chatId ? 'feishu' : 'none',
        )
      })
    : () => {}
  if (actionResultBus) {
    ctx.logger.info('[action-executor] ActionResult→EventBus bridge 已挂载')
  } else {
    ctx.logger.info('[action-executor] eventBus 未提供；ActionResult→EventBus bridge 未挂载')
  }

  // 5. dispose 钩子
  return () => {
    ctx.logger.info('[action-executor] 关闭，disposed=true + unsubscribe + registry.clear + deferredStore.clear')
    disposed = true  // 必须在 unsubscribe 之前置位（in-flight .then/.catch 才会短路）
    unsubscribe()
    unsubscribeActionResult()
    executor.registry.clear()
    executor.deferredStore.clear()
    locationService?.clear()
  }
}

// ActionResult bridge 必须存在，否则工具执行结果会停在 action-executor，
// 无法经 EventBus 重新触发 CognitionCore 回复用户。
actionExecutor.inject = ['eventBus']
