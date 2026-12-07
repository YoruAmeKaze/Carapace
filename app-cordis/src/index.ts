import { Context, Logger, type Exporter } from '@deepseek-ai/cordis'
import './context.js'
import { getConfig, loadCarapaceEnv } from './config.js'
import { FeishuClient } from './services/feishu.js'
import { LlmClient } from './services/llm.js'
import { VisionClient } from './services/vision.js'
import { JsonlSessionStore } from './services/sessionStore.js'
import { feishuChannel } from './plugins/feishu-channel.js'
import { agent } from './plugins/agent.js'
import { infoAgents } from './plugins/info-agents.js'
import { stdioMcpPlugin } from './plugins/stdio-mcp-plugin.js'
import { infoAgentsCampus } from './plugins/info-agents-campus.js'
import { campusNoticesActionPlugin } from './plugins/campus-notices-action.js'
import { publicInformationActions } from './plugins/public-information-actions.js'
import { campusNoticeSchedule } from './plugins/campus-notice-schedule.js'
import { infoReceiver } from './plugins/info-receiver.js'
import { imageRouter } from './plugins/image-router.js'
import { qqFoodImage } from './plugins/qq-food-image.js'
import { dashboard } from './plugins/dashboard.js'
import { carapaceRuntime } from './plugins/carapace-runtime.js'
import { worldStateUpdater } from './plugins/world-state-updater.js'
import { attentionEngine } from './plugins/attention-engine.js'
import { cognitiveSchedulerPlugin } from './plugins/cognitive-scheduler-plugin.js'
import { cognitionCorePlugin } from './plugins/cognition-core-plugin.js'
import { cognitionOutputPlugin } from './plugins/cognition-output-plugin.js'
import { actionExecutor } from './plugins/action-executor.js'
import { orderMcpActions } from './plugins/order-mcp-actions.js'
import { windowsMcpActions } from './plugins/windows-mcp-actions.js'
import { deferredScheduler } from './plugins/deferred-scheduler.js'
import { pcAdapter } from './plugins/input-adapters/pc-adapter.js'
import { calendarAdapter } from './plugins/input-adapters/calendar-adapter.js'
import { phoneAdapter } from './plugins/input-adapters/phone-adapter.js'
import { schedulerAdapter } from './plugins/input-adapters/scheduler-adapter.js'
import { imAdapter } from './plugins/input-adapters/im-adapter.js'
import { windowsNotificationAdapter } from './plugins/windows-notification-adapter.js'
import { imObservationAdapter } from './plugins/im-observation-adapter.js'
import { scheduledRuleRegistry } from './plugins/scheduled-rule-registry.js'
import { createScheduledRulesFromConfig } from './rules/scheduled/factory.js'
import { createMemoryStore } from './services/memoryStore.js'
import { episodeEnginePlugin } from './plugins/episode-engine.js'
import { memoryAttentionAdapter } from './plugins/memory-attention-adapter.js'
import { reflectionEnginePlugin } from './plugins/reflection-engine.js'
import { contextAssemblerProvider } from './plugins/context-assembler-provider.js'
import { createConversationStore } from './services/conversationStore.js'
import { createTaskStateService } from './services/taskState.js'
import { createIntentionStore } from './services/intentionStore.js'
import { createWorkingMemoryVersions } from './services/workingMemoryVersions.js'
import { createReminderStore } from './services/reminderStore.js'
import { shortTermMemoryPlugin } from './plugins/short-term-memory.js'

loadCarapaceEnv()
const config = getConfig()

// ── 终端颜色（ANSI SGR）────────────────────────────────────────────
// 仅在交互式终端且未设置 NO_COLOR 时着色；重定向到日志文件时保持纯文本，避免污染日志。
const useColor = process.stdout.isTTY && !process.env.NO_COLOR
const c = (code: number, text: unknown): string =>
  useColor ? `\u001b[${code}m${text}\u001b[0m` : String(text)
const bold = (text: unknown) => c(1, text)
const dim = (text: unknown) => c(2, text)
const cyan = (text: unknown) => c(36, text)
const green = (text: unknown) => c(32, text)
const yellow = (text: unknown) => c(33, text)
const red = (text: unknown) => c(31, text)
const magenta = (text: unknown) => c(35, text)

console.log()
console.log(cyan('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'))
console.log('  ' + bold(magenta('CARAPACE')) + dim('  深海持续运行的个人 AI 实体'))
console.log('  ' + dim('Project Carapace · Cordis (TypeScript)'))
console.log(cyan('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'))
console.log()

// 仅 dashscope/backend 模式强制要求 apiKey；ollama 模式免 key
if (config.llm.backend === 'dashscope' && !config.llm.apiKey) {
  console.error('[carapace-cordis] 缺少 DEEPSEEK_API_KEY。请在仓库根 .env 或 app-cordis/.env 配置。dashscope 模式必需；ollama 模式请设 CARAPACE_LLM_BACKEND=ollama。')
  process.exit(1)
}

console.log(
  dim('LLM  ') +
  green(config.llm.backend) + '/' + green(config.llm.model) +
  dim('  →  ') + config.llm.baseUrl +
  (config.llm.backend === 'ollama' ? dim('（本地 Ollama）') : '') +
  (config.llm.fallback && config.llm.fallback.apiKey
    ? dim(`  备用: dashscope/${config.llm.fallback.model}`)
    : ''),
)

const ctx = new Context()

type StartupFiber = {
  await: () => Promise<unknown>
}

type StartupStage = 'core' | 'plugin'

type StartupEntry = {
  name: string
  stage: StartupStage
  detail?: string
  await: () => Promise<unknown>
}

const startupEntries: StartupEntry[] = []

/**
 * Keep plugin registration in one place so the CLI can report a reliable
 * startup summary after Cordis has settled each plugin's current lifecycle.
 *
 * `stage` splits the summary into two sections: `core` marks a service whose
 * startup failure should be reported against the runtime body rather than the
 * plugin layer; everything else is reported as a plugin.
 */
function registerPlugin(
  plugin: unknown,
  pluginConfig?: unknown,
  options?: { stage?: StartupStage; detail?: string },
): unknown {
  const candidate = plugin as { name?: string; apply?: { name?: string } }
  const name = candidate.name || candidate.apply?.name || 'anonymous-plugin'
  const fiber = ctx.plugin(plugin, pluginConfig) as unknown as StartupFiber
  startupEntries.push({
    name,
    stage: options?.stage ?? 'plugin',
    detail: options?.detail,
    await: fiber.await.bind(fiber),
  })
  return fiber
}

/** Record a synchronously-provided core service so it appears in the summary. */
function registerService(name: string, detail?: string): void {
  startupEntries.push({ name, stage: 'core', detail, await: () => Promise.resolve() })
}

const fmtName = (entry: StartupEntry): string =>
  entry.stage === 'core' ? magenta(entry.name) : entry.name

function statusIcon(ok: boolean): string {
  return ok ? green('✓') : red('✗')
}

function printStageHeading(stage: StartupStage): void {
  console.log()
  if (stage === 'core') {
    console.log(cyan('┌─ ') + bold('Cognition Core 启动阶段') + cyan(' ─────────────────────'))
  } else {
    console.log(cyan('┌─ ') + bold('插件启动阶段') + cyan(' ───────────────────────────'))
  }
}

function printEntryLine(entry: StartupEntry, ok: boolean, failure?: string): void {
  const suffix = failure !== undefined
    ? red(`  ✗ ${failure}`)
    : entry.detail ? dim(`  · ${entry.detail}`) : ''
  console.log(`${statusIcon(ok)} ${fmtName(entry)}${suffix}`)
}

function printStageStatus(stage: StartupStage, okCount: number, total: number, failures: string[]): void {
  if (failures.length === 0) {
    console.log(dim(`     ${okCount}/${total} 就绪`))
    return
  }
  console.log(yellow(`     ${okCount}/${total} 就绪，${failures.length} 个失败`))
  for (const failure of failures) console.log(red(`       ✗ ${failure}`))
}

async function printStartupSummary(): Promise<void> {
  const results = await Promise.all(startupEntries.map(async (entry) => {
    try {
      await entry.await()
      return { entry, failure: undefined as string | undefined }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return { entry, failure: detail }
    }
  }))

  const failuresByStage: Record<StartupStage, string[]> = { core: [], plugin: [] }
  for (const result of results) {
    if (result.failure !== undefined) {
      failuresByStage[result.entry.stage].push(`${result.entry.name}: ${result.failure}`)
    }
  }

  const count = (stage: StartupStage): number =>
    results.filter((r) => r.entry.stage === stage).length
  const okCount = (stage: StartupStage): number =>
    results.filter((r) => r.entry.stage === stage && r.failure === undefined).length

  console.log()
  console.log(cyan('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'))
  console.log(bold('启动摘要'))

  printStageHeading('core')
  for (const result of results.filter((r) => r.entry.stage === 'core')) {
    printEntryLine(result.entry, result.failure === undefined, result.failure)
  }
  printStageStatus('core', okCount('core'), count('core'), failuresByStage.core)

  printStageHeading('plugin')
  for (const result of results.filter((r) => r.entry.stage === 'plugin')) {
    printEntryLine(result.entry, result.failure === undefined, result.failure)
  }
  printStageStatus('plugin', okCount('plugin'), count('plugin'), failuresByStage.plugin)

  console.log(cyan('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'))
  console.log()
}

// 控制台日志 exporter（fork 版 LoggerService 默认只装内存缓冲 exporter，不打印到终端）
// 注意 fork 语义：exporter.levels 是导出阈值上限，level ≤ 阈值才导出（ERROR=0/INFO=1/WARN=2/DEBUG=3）。
// 用 default:2 放行 ERROR/INFO/WARN，隐藏 DEBUG；default:1 会把所有 WARN 静默丢弃（曾致 food-image 失败日志不可见）。
const logExporter: Exporter = {
  colors: 2,
  levels: { default: 2 },
  export(message) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(message.ts)
    const value = Object.fromEntries(parts.map(({ type, value }) => [type, value])) as Record<string, string>
    const timestamp = `${value.year}-${value.month}-${value.day}T${value.hour}:${value.minute}:${value.second}.${String(message.ts % 1000).padStart(3, '0')}+08:00`
    console.log(`[${timestamp}] ${Logger.format(logExporter, message)}`)
  },
}
ctx.logger.exporter(logExporter)

// 服务层（Cordis Service 注册）
ctx.provide('feishu', new FeishuClient(config.feishu))
registerService('feishu', '飞书通道服务')
ctx.provide('llm', new LlmClient(config.llm))
registerService('llm', `${config.llm.backend}/${config.llm.model}`)
ctx.provide('vision', new VisionClient(config.qwen))
registerService('vision', config.qwen.model)
ctx.provide('sessions', new JsonlSessionStore(config.historyTurns, config.sessionsDir))
registerService('sessions', config.sessionsDir)
// Canonical runtime domains: channel routing remains separate from the single Carapace conversation.
ctx.provide('conversationStore', createConversationStore(2000, `${config.sessionsDir}/conversation.jsonl`))
registerService('conversationStore')
ctx.provide('taskState', createTaskStateService())
registerService('taskState')
ctx.provide('workingMemoryVersions', createWorkingMemoryVersions())
registerService('workingMemoryVersions')
if (config.intention.enabled) {
  const intentionStore = createIntentionStore(config.intention)
  await intentionStore.load()
  ctx.provide('intentionStore', intentionStore)
  registerService('intentionStore', '已加载意图存储')
}
if (config.reminders.enabled) {
  const reminderStore = createReminderStore(config.reminders.dataDir)
  ctx.provide('reminderStore', reminderStore)
  ctx.logger.info('[carapace-cordis] ReminderStore 已加载，dataDir=%s', config.reminders.dataDir)
  registerService('reminderStore', config.reminders.dataDir)
} else {
  ctx.logger.info('[carapace-cordis] ReminderStore 未启用，CARAPACE_REMINDERS_ENABLED=0')
}
// Phase 5.0：MemoryStore（LongMemory mutation authority；所有写必须经过此接口）
if (config.memory.enabled) {
  // Phase 5.4.B: 将 ctx.emit 绑定为 memory_changed 事件发射器
  ctx.provide('memory', createMemoryStore({
    ...config.memory,
    eventEmitter: (event) => ctx.emit('memory_changed', event),
  }))
  ctx.logger.info('[carapace-cordis] MemoryStore 已启用，dataDir=%s', config.memory.dataDir)
  registerService('memory', config.memory.dataDir)
} else {
  ctx.logger.info('[carapace-cordis] MemoryStore 未启用，CARAPACE_MEMORY_ENABLED=0 关闭')
}

console.log()
console.log(cyan('┌─ ') + bold('Cognition Core 启动阶段') + cyan(' ─────────────────────'))
console.log(dim('  运行时本体与服务装配中…'))
console.log()

// 插件装配
if (config.feishuEnabled) {
  registerPlugin(feishuChannel, config, { detail: '飞书 webhook 通道' })
  ctx.logger.info('[carapace-cordis] 飞书 webhook 已启用')
} else {
  ctx.logger.info('[carapace-cordis] 飞书 webhook 已关闭，CARAPACE_FEISHU_ENABLED=0')
}
registerPlugin(stdioMcpPlugin, config, { detail: 'MCP 客户端管理器' })
registerPlugin(infoAgents, config, { detail: '信息获取框架（InfoAgent）' }) // 信息获取框架（InfoAgent 注册表 + 档案室；内部 provide infoAgents/infoExecutor/infoStore）
if (process.env.CARAPACE_CAMPUS_AGENT_ENABLED === '1' && process.env.CARAPACE_STDIO_MCP_ENABLED === '1') registerPlugin(infoAgentsCampus, config, { detail: '校园通知 Agent' })
registerPlugin(infoReceiver, config, { detail: '外部 App Push 通道' }) // 外部 App Push 通道（POST /info/records）

// Phase 6.A：ContextAssembler（CEO Context Assembly）
// 通过独立 plugin + inject[memory, infoStore] 依赖 Cordis DI 同步解析，
// 避免顶层 ctx.get('infoStore') 抢时机的异步问题（cordis v4 ctx.plugin() 是异步 Fiber 激活）
registerPlugin(contextAssemblerProvider, config, { detail: 'CEO Context Assembly' })

// Phase 7.1A：RuntimeAdapters 统一生命周期管理（GPT Review Phase 7.0）
// 在 if (runtime.enabled) 外部声明，以便在 shutdown handler 中引用
const runtimeAdapters: { stop(): void | Promise<void> }[] = []

registerPlugin(imageRouter, config, { detail: '图片事件路由层' }) // 图片事件路由层（D-AGENT-15：chat_id → agent 工位分配；food 管线由路由接收）
registerPlugin(dashboard, config, { detail: '状态监控仪表盘' })    // Carapace 仪表盘（状态监控 UI）
// Carapace Persistent Context Runtime（默认关闭；CARAPACE_RUNTIME_ENABLED=1 启用，挂载在 agent 之前以便订阅 feishu 事件）
if (config.runtime.enabled) {
  registerPlugin(carapaceRuntime, config, { detail: 'Persistent Context Runtime' })
  ctx.logger.info('[carapace-cordis] Persistent Context Runtime 已启用')
  registerPlugin(shortTermMemoryPlugin, config, { detail: '短期记忆' })
  // Phase 2.A：WorldStateUpdater 必须在 carapaceRuntime 之后（依赖 eventBus Service）
  if (config.runtime.worldState.enabled) {
    registerPlugin(worldStateUpdater, config, { detail: '世界状态派生' })
    ctx.logger.info('[carapace-cordis] WorldState 已启用')
  } else {
    ctx.logger.info('[carapace-cordis] WorldState 未启用，CARAPACE_WORLD_STATE_ENABLED=0 关闭')
  }
  // Phase 3：Attention Engine 必须在 WorldState 之后（依赖 worldState service）
  if (config.runtime.attention.enabled) {
    registerPlugin(attentionEngine, config, { detail: '纯规则注意力评估' })
    ctx.logger.info('[carapace-cordis] Attention Engine 已启用')
    // Phase A：Cognitive Scheduler 在 Attention 之后（订阅 carapace/attention，维护 pending 队列）
    registerPlugin(cognitiveSchedulerPlugin, config, { detail: '认知调度' })
    ctx.logger.info('[carapace-cordis] Cognitive Scheduler 已启用')
    // Phase B：CognitionCore 在 Scheduler 之后（消费 carapace/cognition-request）
    registerPlugin(cognitionCorePlugin, config, { detail: '认知执行核心' })
    ctx.logger.info('[carapace-cordis] CognitionCore 已启用')
    // Phase C：Cognition Output 在 CognitionCore 之后（消费 carapace/cognition-output，路由 text/reply → Feishu）
    registerPlugin(cognitionOutputPlugin, config, { detail: '认知输出路由' })
    ctx.logger.info('[carapace-cordis] Cognition Output Handler 已启用')
    // ActionExecutor is the sole Runtime Action boundary. Legacy DecisionEngine is not mounted.
      if (config.runtime.action.enabled) {
        registerPlugin(actionExecutor, config, { detail: 'Action 执行边界' })
        registerPlugin(publicInformationActions, config, { detail: '天气与搜索 Action' })
        if (process.env.CARAPACE_CAMPUS_AGENT_ENABLED === '1' && process.env.CARAPACE_STDIO_MCP_ENABLED === '1') registerPlugin(campusNoticesActionPlugin, config, { detail: '校园通知 Action' })
        ctx.logger.info('[carapace-cordis] Action Executor 已启用')
        if (config.orderMcp.luckin.enabled || config.orderMcp.mcd.enabled) {
          registerPlugin(orderMcpActions, config, { detail: '点餐 MCP Action' })
          ctx.logger.info('[carapace-cordis] 点餐 MCP 只读 Action 初始化中')
        }
        if (config.windowsMcp.enabled) {
          registerPlugin(windowsMcpActions, config, { detail: 'Windows-MCP Action' })
          ctx.logger.info('[carapace-cordis] Windows-MCP 只读 Action 初始化中')
        }
        // Phase 4.D：Deferred Scheduler 必须在 Action Executor 之后（依赖 ctx.actionExecutor.deferredStore）
        registerPlugin(deferredScheduler, config, { detail: '延迟执行调度' })
        ctx.logger.info('[carapace-cordis] Deferred Scheduler 已启用')
      } else {
        ctx.logger.info('[carapace-cordis] Action Executor 未启用，CARAPACE_ACTION_ENABLED=0 关闭；默认安全')
      }
  } else {
    ctx.logger.info('[carapace-cordis] Attention Engine 未启用，CARAPACE_ATTENTION_ENABLED=0 关闭')
  }

  // Phase 7.1A：RuntimeAdapters（GPT Review Phase 7.0）
  // 统一 { start(), stop() } 接口，统一生命周期管理
  // 所有事件通过 EventBus → WorldStateUpdater 路径

  // Scheduler adapter（emit scheduler:tick/briefing:due/reflection:due/reminder:due）
  const schedulerRuntimeAdapter = schedulerAdapter(ctx, config)
  if (config.runtime.scheduler.enabled) {
    runtimeAdapters.push(schedulerRuntimeAdapter)
    ctx.logger.info('[carapace-cordis] Scheduler adapter 已启用')
  }

  // Phase 2.D：mock 输入 adapter（pc/calendar/phone），全部默认 disabled
  if (config.runtime.pc.enabled) {
    const pcRuntimeAdapter = pcAdapter(ctx, config)
    runtimeAdapters.push(pcRuntimeAdapter)
    ctx.logger.info('[carapace-cordis] PC adapter 已启用，mock')
  }
  if (config.runtime.calendar.enabled) {
    const calendarRuntimeAdapter = calendarAdapter(ctx, config)
    runtimeAdapters.push(calendarRuntimeAdapter)
    ctx.logger.info('[carapace-cordis] Calendar adapter 已启用，mock')
  }
  if (config.runtime.phone.enabled) {
    const phoneRuntimeAdapter = phoneAdapter(ctx, config)
    runtimeAdapters.push(phoneRuntimeAdapter)
    ctx.logger.info('[carapace-cordis] Phone adapter 已启用，mock')
  }

  registerPlugin(qqFoodImage, config, { detail: 'QQ 食物图片识别' })
  // IM Bridge（IM-1.0 Phase；mock 模式）
  if (config.runtime.im.enabled) {
    // 通过 Cordis plugin + inject[eventBus] 挂载，确保 EventBus 已由 carapaceRuntime 提供。
    registerPlugin(imAdapter, config, { detail: `IM Bridge（${config.runtime.im.platform}）` })
    ctx.logger.info('[carapace-cordis] IM adapter 已启用，IM-1.0，platform=%s', config.runtime.im.platform)
  } else {
    ctx.logger.info('[carapace-cordis] IM adapter 未启用，CARAPACE_IM_ENABLED=0 或未配置；IM-1.0 仅 mock')
  }

  // Windows 通知只读观察（Phase 9；默认关闭，事件 trustedSender=false，不作身份或确认依据）
  if (config.runtime.windowsNotification.enabled) {
    registerPlugin(windowsNotificationAdapter, config, { detail: 'Windows 通知只读观察' })
  }
  // IM Observation（IM-1.5A Phase；订阅 EventBus im.* 事件，生成 CommunicationSignal）
  registerPlugin(imObservationAdapter, config, { detail: 'IM 观察（突发检测）' })

  // Phase 7.1B：ScheduledRuleRegistry（订阅 scheduler:tick，评估 rules，发射 business events）
  registerPlugin(scheduledRuleRegistry, undefined, { detail: '定时规则注册表' })
  registerPlugin(campusNoticeSchedule, undefined, { detail: '校园通知定时抓取' })
  // Phase 7.2：Rule Factory——根据配置注册 enabled 的规则
  const scheduledRules = createScheduledRulesFromConfig(config.runtime.scheduler?.scheduledRules)
  if (scheduledRules.length > 0) {
    const registry = ctx.get('scheduledRuleRegistry')
    if (registry) {
      for (const rule of scheduledRules) {
        registry.register(rule)
      }
      ctx.logger.info('[carapace-cordis] ScheduledRules 已注册，%d 条', scheduledRules.length)
    }
  }

  // Phase 5.1：EpisodeEngine（依赖 EventBus + WorldState，仅在 Runtime 启用时挂载）
  if (config.memory.enabled) {
    registerPlugin(episodeEnginePlugin, config, { detail: '短期记忆生成' })
    ctx.logger.info('[carapace-cordis] EpisodeEngine 已启用，message.burst + state.transition')
    // Phase 5.3：ReflectionEngine（依赖 ctx.memory）
    registerPlugin(reflectionEnginePlugin, config, { detail: '反思引擎' })
    ctx.logger.info('[carapace-cordis] ReflectionEngine 已启用，deterministic rule only')
    // Phase 5.4.A：MemoryAttentionAdapter（依赖 ctx.memory；通过 ctx.emit 注入 AttentionItems）
    registerPlugin(memoryAttentionAdapter, config, { detail: 'Memory → Attention' })
    ctx.logger.info('[carapace-cordis] MemoryAttentionAdapter 已挂载，Memory → Attention')
  }
} else {
  ctx.logger.info('[carapace-cordis] Persistent Context Runtime 未启用，CARAPACE_RUNTIME_ENABLED=1 启用')
}
registerPlugin(agent, config, { detail: 'Agent 主管线' })

await printStartupSummary()

ctx.logger.info(
  '[carapace-cordis] 骨架已启动，host=%s port=%d model=%s dryRun=%s',
  config.host,
  config.port,
  config.llm.model,
  config.dryRun,
)

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    ctx.logger.info('收到 %s，正在退出…', signal)
    // 停止所有 RuntimeAdapters
    for (const adapter of runtimeAdapters) {
      try {
        adapter.stop()
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        ctx.logger.warn('[carapace-cordis] RuntimeAdapter.stop() 异常: %s', detail)
      }
    }
    // 级联清理：root context 的 fiber.dispose()（fork 类型未声明，运行时存在则调用）
    const fiber = (ctx as unknown as { fiber?: { dispose?: () => Promise<void> } }).fiber
    const done = fiber?.dispose ? fiber.dispose() : Promise.resolve()
    void done.finally(() => process.exit(0))
  })
}
