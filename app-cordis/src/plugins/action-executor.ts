/**
 * Carapace Action Executor Plugin — Cordis integration (Phase 4.B + Phase 4.C)
 *
 * 职责：
 * - 创建 ActionExecutor 实例（含 ActionHandlerRegistry + DeferredActionStore）
 * - 注册内置 handler：noop / remember(store-dep) / defer / act-stub（默认）
 * - Phase 4.C 注册真实 notify handler（依赖 feishu + eventBus；缺失则保留 notify-stub）
 * - 接收 CognitionOutput/DeferredScheduler 提交的 ActionExecution
 * - 提供 ctx.actionExecutor service（便于外部直接调用）
 * - 返回 dispose 钩子（unsubscribe）
 *
 * 关键设计（严格分层）：
 * - **不重新评估 Attention 规则 / priority**
 * - **不修改 AttentionItem / WorldState**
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
 * - ActionExecutor 只依赖 EventBus 和注册的 ActionHandler
 * - remember handler 需要 infoStore；infoAgents plugin 已先挂（infoStore 已 provide）
 * - notify handler 需要 feishu + eventBus；index.ts 已先 provide feishu（line 45）+ carapaceRuntime provide eventBus
 *
 * 配置：
 * - CARAPACE_ACTION_ENABLED 默认 false（用户决策：默认安全）
 * - 启用时挂载 plugin；不启用时跳过整个 executor
 */

import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import type { CarapaceConfig } from '../config.js'
import type { ActionExecutorService } from '../types/action.js'
import { createCurrentLocationHandler, createLocationService } from '../services/location.js'
import { createSkillCatalog } from '../services/skillCatalog.js'
import { createActionConfirmation } from '../services/actionConfirmation.js'
import { createFilesystemActions } from '../services/filesystemActions.js'
import { channelIdentity, isQQOwner } from '../services/channelIdentity.js'
import {
  createActionExecutor,
  createFilesystemReadHandler,
  createDocumentReadHandler,
  createQQFileDownloadHandler,
  createSystemInfoHandler,
  createMemoryForgetHandler,
  createMemoryRememberHandler,
  createNotifyHandler,
  createRememberHandler,
  createActHandler,
} from '../services/action.js'
import { createCapabilityHandlers } from '../services/capability-actions.js'
import { createListActionsHandler, createSelfPrinciplesHandler } from '../services/selfPrinciples.js'
import { createReminderActions } from '../services/reminderActions.js'

export function isQQFileDownloadAuthorized(event: { source: string; type: string; sessionId?: string; data: Record<string, unknown> } | undefined, sessionId: string | undefined, url: string): boolean {
  if (!event || event.source !== 'im.qq' || event.type !== 'im.message.received' || !sessionId || event.sessionId !== sessionId) return false
  const identity = channelIdentity(event.data.envelope)
  const now = Date.now()
  if (!isQQOwner(identity) || identity.sessionId !== sessionId || now - identity.receivedAt > 60_000 || identity.receivedAt > now) return false
  const text = identity.text.trim()
  const command = /^(?:(?:请帮我|麻烦帮我|帮我|请|麻烦)\s*)?(?:下载|保存)\s*(?:这(?:个|份))?\s*(?:文件|附件)[。！!]?$/u
  const englishCommand = /^(?:please\s+)?(?:download|save)\s+(?:(?:this|the)\s+)?(?:file|attachment)[.!]?$/iu
  if (!command.test(text) && !englishCommand.test(text)) return false
  const files = identity.attachments?.filter(item => item.kind === 'file')
  return files?.length === 1 && files[0]?.ref === url
}

function logActionResultDebug(ctx: Context, result: import('../types/action.js').ActionResult): void {
  if (process.env.CARAPACE_COGNITION_DEBUG !== '1') return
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
 * ActionExecution 由认知输出边界或 DeferredScheduler 直接提交，执行结果经 action-result 事件回流。
 */
export function actionExecutor(ctx: Context, _config: CarapaceConfig) {
  // 1. 创建 ActionExecutor（含 registry + deferred store）
  let executor: ActionExecutorService
  const confirmation = createActionConfirmation({
    identify(eventId) {
      const event = eventId ? ctx.eventBus.get(eventId) : undefined
      if (event?.source === 'im.qq' && event.type === 'im.message.received') {
        const identity = channelIdentity(event.data.envelope)
        return isQQOwner(identity) ? identity : undefined
      }
      if (event?.source === 'dashboard' && event.type === 'message') return channelIdentity(event.data)
      if (event?.source === 'feishu' && event.type === 'message') return channelIdentity(event.data)
      return undefined
    },
    async request(identity, text) {
      if (_config.dryRun) return false
      if (identity.sessionId.startsWith('dashboard:')) return ctx.get('dashboardConfirmation')?.send(identity.sessionId, text) ?? false
      if (identity.sessionId.startsWith('feishu:')) {
        const feishu = ctx.get('feishu') as import('../services/feishu.js').FeishuClient | undefined
        const messageId = await feishu?.sendToChat(identity.sessionId.slice('feishu:'.length), text)
        return typeof messageId === 'string' && messageId.length > 0
      }
      if (!identity.qqReplyKey) return false
      const sender = ctx.get('qqReplySender')
      const result = await sender?.sendReply(identity.sessionId, identity.qqReplyKey, text)
      return result?.status === 'sent'
    },
    publish(result) { ctx.emit('carapace/action-result', result) },
    getStore() { return ctx.get('intentionStore') },
    onStoreError() { ctx.logger.error('[action-executor] confirmation intention update failed') },
    isRegistered(handler) { return executor.registry.get(handler.action) === handler },
  })
  executor = createActionExecutor({ confirm: confirmation.request })
  const unsubscribeConfirmation = ctx.eventBus.subscribe({ source: 'im.qq', type: 'im.message.received' }, async event => {
    const identity = channelIdentity(event.data.envelope)
    if (isQQOwner(identity)) await confirmation.accept(identity)
  })
  const unsubscribeDashboardConfirmation = ctx.on('dashboard/action-confirmation', msg => {
    const identity = channelIdentity(msg)
    if (identity?.sessionId.startsWith('dashboard:')) void confirmation.accept(identity).catch(() => {
      ctx.logger.warn('[action-executor] Dashboard confirmation failed')
    })
  })
  const unsubscribeFeishuConfirmation = ctx.on('feishu/action-confirmation', msg => {
    const identity = channelIdentity(msg)
    if (identity?.sessionId.startsWith('feishu:')) void confirmation.accept(identity).catch(() => {
      ctx.logger.warn('[action-executor] Feishu confirmation failed')
    })
  })
  ctx.provide('actionExecutor', executor)
  const continuation = ctx.get('taskState') as any
  const skillCatalog = createSkillCatalog(() => executor.registry.list())
  ctx.provide('skillCatalog', skillCatalog)
  executor.registry.register(createSelfPrinciplesHandler())
  executor.registry.register(createListActionsHandler(() => executor.registry.list()))

  const locationService = _config.location
    ? createLocationService(_config.location)
    : undefined
  if (locationService) {
    ctx.provide('location', locationService)
    if (_config.location?.enabled) {
      executor.registry.register(createCurrentLocationHandler(locationService))
      ctx.logger.info('[action-executor] location.current 已启用，系统授权定位；坐标仅短期保存在内存')
    } else {
      ctx.logger.info('[action-executor] location.current 未启用；附近查询可使用显式坐标')
    }
  } else {
    ctx.logger.info('[action-executor] location.current 未启用，设置 CARAPACE_LOCATION_ENABLED=1 并授予系统定位权限后可用')
  }

  ctx.provide('actionDescriptions', () => [
    ...(_config.location?.enabled ? [
      '- location.current: 获取本机当前定位，并在逆地理服务可用时返回人类可读地址、纬度和经度，供需要当前位置的附近查询使用。仅在相关请求需要当前位置时调用；参数 JSON 为 {}。',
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
      urgency2Enabled: process.env.CARAPACE_URGENCY2_ENABLED === '1',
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
  const filesystemRoot = process.env.CARAPACE_WORKSPACE_ROOT || process.cwd()
  const capabilityHandlers = createCapabilityHandlers({
    workspaceRoot: filesystemRoot,
    logger: ctx.logger,
  })
  for (const handler of capabilityHandlers) executor.registry.register(handler)
  if (process.env.CARAPACE_REMINDERS_ENABLED !== '0' && _config.runtime?.scheduler?.enabled === true && ctx.reminderStore && !_config.dryRun) {
    for (const handler of createReminderActions({ store: ctx.reminderStore, eventBus: ctx.eventBus, enabled: true })) executor.registry.register(handler)
    ctx.logger.info('[action-executor] reminder.create/list/cancel 已启用，需可信 Dashboard 或 Feishu 私聊')
  } else {
    ctx.logger.info('[action-executor] 用户定时提醒未启用：需要 scheduler、ReminderStore 和非 dry-run')
  }

  // Real act is opt-in and can only dispatch the explicitly allowlisted
  // capability handlers. No shell, eval, or dynamic plugin lookup is exposed.
  if (process.env.CARAPACE_ACT_ENABLED === '1') {
    const allowlist = new Set((process.env.CARAPACE_ACT_ALLOWLIST ?? '')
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
            actionExecutionId: `act-capability-${Date.now()}`,
            arguments: payload && typeof payload === 'object' ? payload as Record<string, unknown> : {},
            conversationId: 'carapace-main',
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
      ctx.logger.warn('[action-executor] CARAPACE_ACT_ENABLED=1 但 CARAPACE_ACT_ALLOWLIST 为空；act-stub 保留')
    }
  }

  // 2.8 注入 system.info handler（Phase E；只读系统环境）
  if (_config.filesystem?.readRoot) {
    executor.registry.register(createSystemInfoHandler({ diskPath: _config.filesystem.readRoot, logger: ctx.logger }))
    ctx.logger.info('[action-executor] system.info handler 已挂载，只读系统快照')
  }

  // QQ file download is intentionally invisible to the model until explicitly enabled.
  if (!_config.dryRun && process.env.CARAPACE_QQ_FILE_ACTION_ENABLED === '1') {
    const downloadRoot = process.env.CARAPACE_QQ_FILE_DOWNLOAD_ROOT || `${_config.filesystem.readRoot}/data/qq-files`
    executor.registry.register(createQQFileDownloadHandler({
      downloadRoot,
      maxBytes: Number(process.env.CARAPACE_QQ_FILE_MAX_BYTES ?? 32 * 1024 * 1024),
      authorize(sourceEventId, sessionId, url) {
        return isQQFileDownloadAuthorized(sourceEventId ? ctx.eventBus.get(sourceEventId) : undefined, sessionId, url)
      },
      logger: ctx.logger,
    }))
    ctx.logger.info('[action-executor] qq.file.download 已启用，root=%s', downloadRoot)
  } else {
    ctx.logger.info('[action-executor] qq.file.download 未注册（已关闭或 dry-run）')
  }

  // 2.7 注入 filesystem.read handler（Phase D；依赖 config.filesystem.readRoot）
  if (_config.filesystem?.readRoot) {
    executor.registry.register(createFilesystemReadHandler({
      allowedRoot: _config.filesystem.readRoot,
      logger: ctx.logger,
    }))
    ctx.logger.info('[action-executor] filesystem.read handler 已挂载，readRoot=%s', _config.filesystem.readRoot)
    executor.registry.register(createDocumentReadHandler({
      allowedRoot: _config.filesystem.readRoot,
      logger: ctx.logger,
    }))
    ctx.logger.info('[action-executor] document.read handler 已挂载，readRoot=%s', _config.filesystem.readRoot)
    for (const handler of createFilesystemActions(
      JSON.stringify(_config.filesystem.allowedPaths ?? []),
      execution => {
        const source = execution.sourceEventId ? ctx.eventBus.get(execution.sourceEventId) : undefined
        return Boolean(source && source.source === 'dashboard' && source.sessionId && source.sessionId === execution.channelSessionId && channelIdentity(source.data))
      },
      _config.dryRun,
    )) executor.registry.register(handler)
  } else {
    ctx.logger.info(
      '[action-executor] filesystem.readRoot 未配置；filesystem.read handler 未挂载',
    )
  }

  ctx.logger.info(
    '[action-executor] 已启动，handlers: %s',
    executor.registry.list().map((h) => `${h.action}=${h.name}`).join(', '),
  )

  // ActionExecution is submitted directly by CognitionOutput and DeferredScheduler.
  let disposed = false
  // ActionResult → EventBus bridge
  // 末端分发：所有 ActionResult 都进入 EventBus，但不修改 WorldState。
  // bridge 不参与调度/重试/路由，只负责事件分发。
  const actionResultBus = ctx.eventBus as
    | {
        get(id: string): { source: string; type: string; sessionId?: string; data: Record<string, unknown> } | undefined
        recent(n: number, filter?: { source?: string }): Array<{ source: string; type: string; sessionId?: string; data: Record<string, unknown> }>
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
      ? ctx.on('carapace/action-result', (result: import('../types/action.js').ActionResult) => {
        if (disposed) return
        // no_action 是 Attention/Decision 的无副作用终点：保留 carapace/action-result
        // 供执行审计观察，但不把它伪装成需要 Cognition 继续处理的工具结果。
        if (result.action === 'no_action') {
          ctx.logger.debug(
            '[action-executor] 跳过 no_action 的 ActionResult→EventBus 回流 decisionId=%s sourceEventId=%s',
            result.decisionId, result.sourceEventId ?? '(none)',
          )
          return
        }
        // 工具结果作为内部事件进入 EventBus；Attention → Scheduler → CognitionCore
        // 负责把结果转成 Carapace 回复。这里不直接把函数结果展示到 Dashboard/Feishu。
        const sourceEvent = result.sourceEventId ? actionResultBus.get(result.sourceEventId) : undefined
        const sourceEventFallback = sourceEvent ?? (result.channelSessionId
          ? actionResultBus.recent(200).find(event =>
            event.sessionId === result.channelSessionId
            && (event.source === 'dashboard' && event.type === 'message'
              || event.source === 'feishu' && event.type === 'message'),
          )
          : undefined)
        const sessionId = sourceEventFallback?.sessionId ?? result.channelSessionId
        if (sessionId) {
          let args: Record<string, unknown> = {}
          try { args = JSON.parse(result.metadata?.argumentsJson as string ?? '{}') as Record<string, unknown> } catch { /* metadata is optional */ }
          const taskState = continuation?.getActive('carapace-main')
          const recorded = taskState ? continuation.recordAction(taskState.taskId, result.action, args, result.success, result.message ?? result.error) : undefined
          if (result.success && result.data) {
            for (const [name, value] of Object.entries(result.data.values)) {
              if (taskState) continuation.setSlot(taskState.taskId, name, value)
            }
          }
        }
        // A follow-up Action is triggered by the previous internal
        // action-result event. Preserve the original channel route carried
        // in that event instead of requiring every Decision to point directly
        // at the first dashboard/Feishu message.
        const dashboardMessageId = sourceEventFallback?.source === 'dashboard' && typeof sourceEventFallback.data.id === 'string'
          ? sourceEventFallback.data.id
          : typeof sourceEventFallback?.data.dashboardMessageId === 'string'
            ? sourceEventFallback.data.dashboardMessageId
            : undefined
        const chatId = sourceEventFallback?.source === 'feishu' && typeof sourceEventFallback.data.chatId === 'string'
          ? sourceEventFallback.data.chatId
          : typeof sourceEventFallback?.data.chatId === 'string'
            ? sourceEventFallback.data.chatId
            : undefined
        if (!sourceEventFallback || (!dashboardMessageId && !chatId)) {
          ctx.logger.warn(
            '[action-executor] ActionResult 缺少原会话路由信息；结果事件无法触发用户回复 action=%s decisionId=%s sourceEventFound=%s',
            result.action, result.decisionId, String(Boolean(sourceEventFallback)),
          )
        }
        actionResultBus.publish({
          source: 'internal',
          type: 'action-result',
          data: {
            action: result.action,
            intentionIds: result.intentionIds,
            success: result.success,
            decisionId: result.decisionId,
            message: result.message,
            error: result.error,
            errorInfo: result.errorInfo,
            resultData: result.data,
            sourceEventId: result.sourceEventId,
            dashboardMessageId,
            qqReplyKey: typeof sourceEventFallback?.data.qqReplyKey === 'string' ? sourceEventFallback.data.qqReplyKey : undefined,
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
    unsubscribeConfirmation()
    unsubscribeDashboardConfirmation()
    unsubscribeFeishuConfirmation()
    confirmation.dispose()
    unsubscribeActionResult()
    executor.registry.clear()
    executor.deferredStore.clear()
    locationService?.clear()
  }
}

// ActionResult bridge 必须存在，否则工具执行结果会停在 action-executor，
// 无法经 EventBus 重新触发 CognitionCore 回复用户。
actionExecutor.inject = ['eventBus']
