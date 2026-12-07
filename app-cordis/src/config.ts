import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import type { OrderMcpConfig } from './services/orderMcp.js'
import type { WindowsMcpConfig } from './services/windowsMcp.js'

export interface FeishuConfig {
  appId: string
  appSecret: string
  baseUrl: string
}

export type LlmBackend = 'dashscope' | 'ollama'

export interface LlmConfig {
  /** 后端类型；决定请求协议细节（auth header、超时、错误语义） */
  backend: LlmBackend
  apiKey: string
  /** 统一根地址，不含 /chat/completions；不同后端语义一致 */
  baseUrl: string
  model: string
  temperature: number
  maxTokens: number
  /**
   * 可选 dashscope 备份配置。当 backend='ollama' 且首次 chat() 时探测 ollama 失败，
   * LlmClient 切到此配置继续运行（无感知切换，agent.ts 异常处理路径不变）。
   * 由 buildLlmConfig() 自动从 DEEPSEEK_* 构造；未配置则 fallback 不可用。
   */
  fallback?: LlmConfig
}

export interface QwenConfig {
  apiKey: string
  /** 可能是完整端点（含 /chat/completions），归一化处理 */
  baseUrl: string
  model: string
}

export interface InfoReceiverConfig {
  port: number
  /** token → 允许写入的 namespaces 白名单（D-AGENT-12） */
  tokens: Record<string, string[]>
}

/**
 * IM Observation 配置（IM-1.5A Phase）
 */
export interface CarapaceIMObservationConfig {
  /** 是否启用（默认 false） */
  enabled: boolean
  /** 突发检测窗口（毫秒），默认 60 分钟 */
  burstWindowMs: number
  /** 突发最小消息数，默认 3 */
  burstMinCount: number
  /** 是否写入 im.burst Episode（IM-2.0 范围，默认 false） */
  emitEpisodes: boolean
}

/**
 * IM Bridge Adapter 配置（IM-1.0 Phase）
 */
export interface CarapaceIMConfig {
  /** 是否启用（默认 false） */
  enabled: boolean
  /** 平台来源（'im.qq' | 'im.wechat'）*/
  platform: 'im.qq' | 'im.wechat'
  /** 适配器模式 */
  mode: 'mock' | 'http' | 'snowluma' | 'ws'
  /** Mock 模式消息模拟间隔（毫秒）；仅 mode=mock 使用 */
  mockIntervalMs: number
  /** QQ Adapter 配置；SnowLuma WebSocket 是主路径，HTTP 仅用于兼容模式。 */
  qq?: {
    httpHost: string
    httpPort: number
    accessToken?: string
    selfId?: string
    callbackPath?: string
    maxBodyBytes?: number
    wsUrl?: string
    wsAccessToken?: string
    reconnectMinMs?: number
    reconnectMaxMs?: number
    reconnectMaxAttempts?: number
  }
}

/**
 * Carapace Persistent Context Runtime 配置（Phase 0+1 最小版）。
 * CARAPACE_RUNTIME_ENABLED=1 才会挂载 carapaceRuntime plugin（默认 0 关闭，零侵入）。
 */
export interface CarapaceRuntimeConfig {
  /** 是否启用（默认 false） */
  enabled: boolean
  /** EventBus 滑动窗口大小（默认 200） */
  eventWindowSize: number
  /** Phase 2.A WorldState 子配置 */
  worldState: CarapaceWorldStateConfig
  /** Phase 7.1A Scheduler adapter 配置（默认 enabled=false） */
  scheduler: CarapaceSchedulerConfig
  /** Phase 2.D PC adapter 配置（默认 enabled=false） */
  pc: CarapaceInputAdapterConfig
  /** Phase 2.D Calendar adapter 配置（默认 enabled=false） */
  calendar: CarapaceInputAdapterConfig
  /** Phase 2.D Phone adapter 配置（默认 enabled=false） */
  phone: CarapaceInputAdapterConfig
  /** Phase 3 Attention Engine 子配置 */
  attention: CarapaceAttentionConfig
  /** Phase 4.B Action Executor 子配置 */
  action: CarapaceActionConfig
  /** IM Bridge Adapter 配置（IM-1.0 Phase；默认 enabled=false，mock 模式） */
  im: CarapaceIMConfig
  /** IM Observation 配置（IM-1.5A Phase；默认 enabled=false） */
  imObservation: CarapaceIMObservationConfig
  /** Windows 通知只读观察通道配置（Phase 9；默认 enabled=false） */
  windowsNotification: WindowsNotificationConfig
}

/**
 * Attention Engine 配置（Phase 3 第一版，纯规则，不引入 LLM）。
 */
export interface CarapaceAttentionConfig {
  /** 是否启用 Attention Engine（默认 true；仅当 CarapaceRuntime enabled 时才生效） */
  enabled: boolean
}

/**
 * Action Executor 配置（Phase 4.B 第一版，执行层）。
 *
 * **默认禁用**（false）：用户决策——act handler 暂无显式注册时不应执行任何 shell / 任意 JS。
 * 启用后挂载 actionExecutor plugin；默认注册的安全 handler 是：
 * - noop（no_action）：成功无副作用
 * - defer：入队 in-memory pending store（不消费）
 * - notify-stub：success=false + "notification handler not configured"
 * - act-stub：success=false + "action handler not configured"（**严禁任意 shell**）
 * - remember：当 infoStore 已 provide 时挂载，否则跳过（success=false）
 */
export interface CarapaceActionConfig {
  /** 是否启用 Action Executor（默认 false；仅当 CarapaceRuntime + Attention + Decision enabled 时才生效） */
  enabled: boolean
}

/**
 * WorldState 子配置（Phase 2.A 最小版 + Phase 2.C time tick）。
 * timeRefreshMs 仅 Phase 2.C 用；不传时由 world-state-updater 默认 60000。
 */
export interface CarapaceWorldStateConfig {
  /** 是否启用 WorldState 派生（默认 true；仅当 CarapaceRuntime enabled 时才生效） */
  enabled: boolean
  /** Time tick 间隔（毫秒，默认 60000）；Phase 2.C 时 tick 用 */
  timeRefreshMs?: number
}

/**
 * Scheduler Adapter 配置（Phase 7.1A：纯 Time Producer）
 *
 * Scheduler 是"纯时间信号生产者"，只产生 scheduler:tick 事件。
 * 业务逻辑（briefing/reflection/reminder）由 ScheduledRuleRegistry（7.1B）订阅后决策。
 */
export interface CarapaceSchedulerConfig {
  /** 是否启用（默认 false） */
  enabled: boolean
  /** tick 心跳间隔（毫秒，默认 60000） */
  tickMs?: number
  /** Phase 7.2：Scheduled Rules 配置（按需启用） */
  scheduledRules?: CarapaceScheduledRulesConfig
}

/**
 * Phase 7.2：Scheduled Rules 子配置
 */
export interface CarapaceScheduledRulesConfig {
  briefing?: CarapaceScheduledRuleConfig
  reflection?: CarapaceScheduledRuleConfig
  reminder?: CarapaceScheduledRuleConfig
}

/**
 * Phase 7.2：单个 Scheduled Rule 配置
 */
export interface CarapaceScheduledRuleConfig {
  /** 是否启用（默认 false） */
  enabled?: boolean
  /** 触发间隔（毫秒）；默认 4h（briefing）/ 24h（reflection）/ 1h（reminder） */
  intervalMs?: number
}

/**
 * Windows 通知只读观察通道配置（Phase 9）。
 * 由 windows-notification-adapter 使用；通知事件一律 trustedSender=false，不作为身份或写操作确认。
 */
export interface WindowsNotificationConfig {
  /** 是否启用（CARAPACE_WINNOTIF_ENABLED=1；默认 false，且仅在 Windows 上生效） */
  enabled: boolean
  /** NotifBridge.exe 路径（CARAPACE_WINNOTIF_BRIDGE_PATH；空时使用 modules/windows-notif-bridge 默认发布路径） */
  bridgePath: string
  /** Bridge 兜底轮询间隔（毫秒，CARAPACE_WINNOTIF_POLL_INTERVAL_MS；默认 3000） */
  pollIntervalMs: number
  /** 视为 IM 消息的 AppUserModelId 列表（CARAPACE_WINNOTIF_IM_APPS，小写） */
  imApps: string[]
}

/**
 * 输入 adapter 子配置（Phase 2.D，pc/calendar/phone 共用）。
 */
export interface CarapaceInputAdapterConfig {
  /** 是否启用（默认 false） */
  enabled: boolean
  /** 周期性 publish 间隔（毫秒）；adapter 默认值不同 */
  refreshMs?: number
}

export interface CarapaceMemoryConfig {
  /** 是否启用 MemoryStore（默认 true） */
  enabled: boolean
  /** Memory 数据目录（默认 appRoot/data/memory） */
  dataDir: string
  /**
   * ForgetMarker fingerprint salt（必须稳定，重启后不变才能跨进程抑制）。
   * 建议使用随机字符串并永久保存到 .env。
   */
  fingerprintSalt: string
  /** LongMemoryFact.active 检索结果上限（默认 100） */
  maxActiveFacts: number
  /** Candidate confidence 晋升阈值（默认 0.7） */
  promoteThreshold: number
  /** Phase 5.4.A：是否启用 MemoryAttentionAdapter（默认 true） */
  attentionEnabled: boolean
  /** Phase 5.4.A：MemoryAttentionAdapter 轮询间隔（毫秒，默认 60000） */
  attentionPollIntervalMs: number
  /** Phase 5.4.A：MemoryAttentionAdapter 每次最多生成的 AttentionItems 数（默认 5） */
  attentionTopK: number
}

/** Phase 6.A + Phase 6.C.1 ContextAssembler 配置 */
export interface CarapaceContextAssemblerConfig {
  /** 是否启用（默认 true） */
  enabled: boolean
  /** Memory facts Top-K（默认 10） */
  memoryTopK: number
  /** 单条 fact 格式化后最大字符数（默认 80） */
  memoryPerFactChars: number
  /** Memory facts 总字符数预算（默认 500） */
  memoryBudgetChars: number
  /** InfoRecords 最近条目数（默认 3） */
  infoRecordsLimit: number
  /** Scoring preset（默认 'confidence'，Phase 6.C.1） */
  scoringPreset: 'confidence' | 'source-confidence'
  /** 是否启用 L3 语义冲突检测（默认 false，Phase 6.C.2） */
  detectSemanticConflict: boolean
  /** 是否启用 MemoryStore.queryFacts 原始结果缓存（默认 true） */
  memoryCacheEnabled: boolean
  /** Memory facts 缓存 TTL（毫秒，默认 300000） */
  memoryCacheTtlMs: number
}

export interface CarapaceFilesystemConfig {
  /** filesystem.read/edit 允许访问的根目录（Windows 默认 D:\\；可用 CARAPACE_FS_READ_ROOT 覆盖） */
  readRoot: string
  /** T-FS 授权根目录；空数组时不注册共享 fs.* 工具 */
  allowedPaths: string[]
}

export interface CarapaceLocationConfig {
  /** 是否允许读取本机定位；默认关闭，需用户在本机显式启用 */
  enabled: boolean
  /** Windows 系统定位服务等待时间（毫秒） */
  timeoutMs: number
  /** 当前定位在内存中可供后续附近查询使用的有效期（毫秒） */
  cacheTtlMs: number
  /** 是否在读取定位后查询人类可读地址；默认启用，失败时不影响定位结果 */
  reverseGeocodeEnabled: boolean
  /** 逆地理服务提供商；未设置时，存在 GAODEKEY 则使用 amap */
  reverseGeocodeProvider: 'amap' | 'nominatim'
  /** 逆地理 endpoint */
  reverseGeocodeEndpoint: string
  /** 高德 Web 服务 Key；只从环境变量读取，不进入日志和 ActionResult */
  reverseGeocodeKey: string
  /** 逆地理请求等待时间（毫秒） */
  reverseGeocodeTimeoutMs: number
}

export interface CarapaceConfig {
  host: string
  port: number
  feishu: FeishuConfig
  /** 是否启动飞书 webhook 通道 */
  feishuEnabled: boolean
  llm: LlmConfig
  qwen: QwenConfig
  dryRun: boolean
  filesystem: CarapaceFilesystemConfig
  location: CarapaceLocationConfig
  historyTurns: number
  infoRecordsDir: string
  imagesDir: string
  /** Phase 7.3 Session 持久化目录 */
  sessionsDir: string
  infoReceiver: InfoReceiverConfig
  /** 会话绑定路由（D-AGENT-15）：chat_id → agent 名，未绑定会话 → 默认 Carapace 主管线 */
  chatBindings: Record<string, string>
  /** Carapace Persistent Context Runtime（Phase 0+1，默认关闭） */
  runtime: CarapaceRuntimeConfig
  /** Phase 5.0 LongMemory MemoryStore */
  memory: CarapaceMemoryConfig
  intention: { enabled: boolean; dataDir: string; ttlMs: number; compactThreshold: number }
  reminders: { enabled: boolean; dataDir: string }
  /** Phase 6.A ContextAssembler */
  contextAssembler: CarapaceContextAssemblerConfig
  /** 独立的瑞幸 / 麦当劳 MCP 只读 Action 配置（默认禁用） */
  orderMcp: OrderMcpConfig
  /** Optional Windows-MCP read-only desktop observer (disabled by default). */
  windowsMcp: WindowsMcpConfig
  screenAnalyze: { enabled: boolean; vlEnabled: boolean; vlModel: string }
}

const here = dirname(fileURLToPath(import.meta.url)) // app-cordis/src
export const appRoot = resolve(here, '..')

function loadEnvFile(path: string): void {
  if (!existsSync(path)) return
  const text = readFileSync(path, 'utf8')
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(raw)
    if (!m) continue
    const key = m[1]
    const value = m[2]
    if (key === undefined || value === undefined) continue
    if (process.env[key] === undefined) {
      process.env[key] = value.replace(/^["']|["']$/g, '')
    }
  }
}

/** 加载仓库根 .env（与 Python 版共用），再叠加 app-cordis/.env 覆盖层 */
export function loadCarapaceEnv(): void {
  loadEnvFile(resolve(appRoot, '..', '.env'))
  loadEnvFile(resolve(appRoot, '.env'))
}

export function getConfig(): CarapaceConfig {
  // DEEPSEEK_API_URL 可能是基础地址（https://api.deepseek.com）或完整端点（.../v1/chat/completions），统一归一为基础地址
  const rawApiUrl = (process.env.DEEPSEEK_API_URL ?? 'https://api.deepseek.com').replace(/\/$/, '')
  // INFO_RECEIVER_TOKENS：JSON 对象 {"<token>": ["namespace", ...]}；解析失败/未配置 → 空（通道不启动）
  let receiverTokens: Record<string, string[]> = {}
  const rawTokens = process.env.INFO_RECEIVER_TOKENS
  if (rawTokens) {
    try {
      const parsed = JSON.parse(rawTokens) as Record<string, unknown>
      receiverTokens = Object.fromEntries(
        Object.entries(parsed).map(([token, v]) => [
          token,
          Array.isArray(v) ? v.map(String) : typeof v === 'string' ? [v] : [],
        ]),
      )
    } catch {
      console.warn('[carapace-cordis] INFO_RECEIVER_TOKENS 不是合法 JSON，外部 Push 通道不启用')
    }
  }
  // CARAPACE_CHAT_BINDINGS：会话绑定路由（D-AGENT-15）JSON 对象 {"<chat_id>": "<agent>"}；未绑定会话 → 默认 Carapace 主管线
  let chatBindings: Record<string, string> = {}
  const rawBindings = process.env.CARAPACE_CHAT_BINDINGS
  if (rawBindings) {
    try {
      const parsed = JSON.parse(rawBindings) as Record<string, unknown>
      chatBindings = Object.fromEntries(
        Object.entries(parsed).filter(([, v]) => typeof v === 'string').map(([chatId, v]) => [chatId, v as string]),
      )
    } catch {
      console.warn('[carapace-cordis] CARAPACE_CHAT_BINDINGS 不是合法 JSON，会话绑定路由不启用（全部走默认主管线）')
    }
  }
  return {
    host: process.env.CORDIS_HOST ?? '0.0.0.0',
    port: Number(process.env.CORDIS_PORT ?? 8100),
    feishu: {
      appId: process.env.FEISHU_APP_ID ?? '',
      appSecret: process.env.FEISHU_APP_SECRET ?? '',
      baseUrl: (process.env.FEISHU_API_URL ?? 'https://open.feishu.cn').replace(/\/$/, ''),
    },
    feishuEnabled: process.env.CARAPACE_FEISHU_ENABLED !== '0',
    llm: buildLlmConfig(rawApiUrl),
    qwen: buildVisionConfig(),
    dryRun: process.env.CARAPACE_DRY_RUN === '1',
    historyTurns: Number(process.env.CARAPACE_HISTORY_TURNS ?? 10),
    infoRecordsDir: process.env.INFO_RECORDS_DIR || resolve(appRoot, 'data', 'records'),
    imagesDir: process.env.IMAGES_DIR || resolve(appRoot, 'data', 'images'),
    sessionsDir: process.env.CARAPACE_SESSIONS_DIR || resolve(appRoot, 'data', 'sessions'),
    filesystem: {
      readRoot: process.env.CARAPACE_FS_READ_ROOT || (process.platform === 'win32' ? 'D:\\' : resolve(appRoot, 'data')),
      allowedPaths: (() => {
        try {
          const parsed: unknown = JSON.parse(process.env.CARAPACE_FS_ALLOWED_PATHS || '[]')
          return Array.isArray(parsed) && parsed.every(path => typeof path === 'string') ? parsed : []
        } catch { return [] }
      })(),
    },
    location: {
      enabled: process.env.CARAPACE_LOCATION_ENABLED === '1',
      timeoutMs: Number(process.env.CARAPACE_LOCATION_TIMEOUT_MS ?? 10_000),
      cacheTtlMs: Number(process.env.CARAPACE_LOCATION_CACHE_TTL_MS ?? 5 * 60_000),
      reverseGeocodeEnabled: process.env.CARAPACE_LOCATION_REVERSE_GEOCODE_ENABLED !== '0',
      reverseGeocodeProvider: (process.env.CARAPACE_LOCATION_REVERSE_GEOCODE_PROVIDER
        ?? (process.env.GAODEKEY ? 'amap' : 'nominatim')) === 'amap' ? 'amap' : 'nominatim',
      reverseGeocodeEndpoint: process.env.CARAPACE_LOCATION_REVERSE_GEOCODE_ENDPOINT
        ?? (process.env.GAODEKEY ? 'https://restapi.amap.com/v3/geocode/regeo' : 'https://nominatim.openstreetmap.org/reverse'),
      reverseGeocodeKey: process.env.CARAPACE_LOCATION_REVERSE_GEOCODE_KEY ?? process.env.GAODEKEY ?? '',
      reverseGeocodeTimeoutMs: Number(process.env.CARAPACE_LOCATION_REVERSE_GEOCODE_TIMEOUT_MS ?? 5_000),
    },
    infoReceiver: {
      port: Number(process.env.INFO_RECEIVER_PORT ?? 8101),
      tokens: receiverTokens,
    },
    chatBindings,
    runtime: {
      enabled: process.env.CARAPACE_RUNTIME_ENABLED === '1',
      eventWindowSize: Number(process.env.CARAPACE_RUNTIME_WINDOW ?? 200),
      worldState: {
        // 默认启用（按用户要求）；CARAPACE_WORLD_STATE_ENABLED=0 可单独关闭
        enabled: process.env.CARAPACE_WORLD_STATE_ENABLED !== '0',
        // Phase 2.C：time tick 间隔（默认 60000ms）
        timeRefreshMs: Number(process.env.CARAPACE_WORLD_STATE_REFRESH_MS ?? 60_000),
      },
      // Phase 7.1A：Scheduler adapter（纯 Time Producer）
      scheduler: {
        enabled: process.env.CARAPACE_SCHEDULER_ENABLED === '1',
        tickMs: Number(process.env.CARAPACE_SCHEDULER_TICK_MS ?? 60_000),
        // Phase 7.2：Scheduled Rules 配置
        scheduledRules: {
          briefing: {
            enabled: process.env.CARAPACE_SCHEDULER_BRIEFING_ENABLED === '1',
            intervalMs: Number(process.env.CARAPACE_SCHEDULER_BRIEFING_INTERVAL_MS ?? 4 * 60 * 60 * 1000),
          },
          reflection: {
            enabled: process.env.CARAPACE_SCHEDULER_REFLECTION_ENABLED === '1',
            intervalMs: Number(process.env.CARAPACE_SCHEDULER_REFLECTION_INTERVAL_MS ?? 24 * 60 * 60 * 1000),
          },
          reminder: {
            enabled: process.env.CARAPACE_SCHEDULER_REMINDER_ENABLED === '1',
            intervalMs: Number(process.env.CARAPACE_SCHEDULER_REMINDER_INTERVAL_MS ?? 60 * 60 * 1000),
          },
        },
      },
      pc: {
        // 默认 disabled（Phase 2.D 第一版 mock，需要显式启用）
        enabled: process.env.CARAPACE_PC_ENABLED === '1',
        refreshMs: Number(process.env.CARAPACE_PC_REFRESH_MS ?? 60_000),
      },
      calendar: {
        enabled: process.env.CARAPACE_CALENDAR_ENABLED === '1',
        refreshMs: Number(process.env.CARAPACE_CALENDAR_REFRESH_MS ?? 120_000),
      },
      phone: {
        enabled: process.env.CARAPACE_PHONE_ENABLED === '1',
        refreshMs: Number(process.env.CARAPACE_PHONE_REFRESH_MS ?? 300_000),
      },
      // IM Bridge（SnowLuma WebSocket 主路径；默认 disabled）
      im: {
        enabled: process.env.CARAPACE_IM_ENABLED === '1',
        platform: (process.env.CARAPACE_IM_PLATFORM === 'im.wechat' ? 'im.wechat' : 'im.qq') as 'im.qq' | 'im.wechat',
        mode: (process.env.CARAPACE_IM_MODE as 'mock' | 'http' | 'snowluma' | 'ws') ?? 'snowluma',
        mockIntervalMs: Number(process.env.CARAPACE_IM_MOCK_INTERVAL_MS ?? 5_000),
        qq: {
          httpHost: process.env.CARAPACE_IM_QQ_HTTP_HOST ?? '127.0.0.1',
          httpPort: Number(process.env.CARAPACE_IM_QQ_PORT ?? 3000),
          accessToken: process.env.CARAPACE_IM_QQ_ACCESS_TOKEN || undefined,
          selfId: process.env.CARAPACE_IM_QQ_SELF_ID || undefined,
          callbackPath: process.env.CARAPACE_IM_QQ_CALLBACK_PATH ?? '/',
          maxBodyBytes: Number(process.env.CARAPACE_IM_QQ_MAX_BODY_BYTES ?? 256 * 1024),
          wsUrl: process.env.CARAPACE_IM_QQ_WS_URL ?? 'ws://127.0.0.1:3001/',
          wsAccessToken: process.env.CARAPACE_IM_QQ_WS_ACCESS_TOKEN || undefined,
          reconnectMinMs: Number(process.env.CARAPACE_IM_QQ_WS_RECONNECT_MIN_MS ?? 1_000),
          reconnectMaxMs: Number(process.env.CARAPACE_IM_QQ_WS_RECONNECT_MAX_MS ?? 30_000),
          reconnectMaxAttempts: Number(process.env.CARAPACE_IM_QQ_WS_RECONNECT_MAX_ATTEMPTS ?? 5),
        },
      },
      // IM Observation（IM-1.5A Phase；默认 disabled）
      imObservation: {
        enabled: process.env.CARAPACE_IM_OBSERVATION_ENABLED === '1',
        burstWindowMs: Number(process.env.CARAPACE_IM_OBSERVATION_BURST_WINDOW_MS ?? 60 * 60 * 1000),
        burstMinCount: Number(process.env.CARAPACE_IM_OBSERVATION_BURST_MIN_COUNT ?? 3),
        emitEpisodes: process.env.CARAPACE_IM_OBSERVATION_EMIT_EPISODES === '1',
      },
      windowsNotification: {
        enabled: process.env.CARAPACE_WINNOTIF_ENABLED === '1',
        bridgePath: process.env.CARAPACE_WINNOTIF_BRIDGE_PATH ?? '',
        pollIntervalMs: Number(process.env.CARAPACE_WINNOTIF_POLL_INTERVAL_MS ?? 3000),
        imApps: (process.env.CARAPACE_WINNOTIF_IM_APPS ?? 'com.tencent.qq,com.tencent.wechat').split(',').map(value => value.trim().toLowerCase()).filter(Boolean),
      },
      attention: {
        // 默认启用（Phase 3 第一版：纯评估不执行任何 action，安全默认）
        enabled: process.env.CARAPACE_ATTENTION_ENABLED !== '0',
      },
      action: {
        // 默认禁用（Phase 4.B 用户决策：act/notify 默认是 stub，启用前应明确注册 handler）
        enabled: process.env.CARAPACE_ACTION_ENABLED === '1',
      },
    },
    memory: {
      // 默认启用（Phase 5.0）
      enabled: process.env.CARAPACE_MEMORY_ENABLED !== '0',
      dataDir: process.env.CARAPACE_MEMORY_DIR || resolve(appRoot, 'data', 'memory'),
      /**
       * ForgetMarker fingerprint salt。
       * 重要：必须稳定（跨进程重启不随机），才能保证 restart 后 ForgetMarker 仍能 suppress。
       * 建议：在 .env 中设置随机字符串，如 `openssl rand -hex 32`
       */
      fingerprintSalt: process.env.CARAPACE_MEMORY_SALT || 'CHANGE-ME-USE-RANDOM-SALT-IN-PROD',
      maxActiveFacts: Number(process.env.CARAPACE_MEMORY_MAX_ACTIVE_FACTS ?? 100),
      promoteThreshold: Number(process.env.CARAPACE_MEMORY_PROMOTE_THRESHOLD ?? 0.7),
      // Phase 5.4.A
      attentionEnabled: process.env.CARAPACE_MEMORY_ATTENTION_ENABLED !== '0',
      attentionPollIntervalMs: Number(process.env.CARAPACE_MEMORY_ATTENTION_POLL_INTERVAL_MS ?? 60_000),
      attentionTopK: Number(process.env.CARAPACE_MEMORY_ATTENTION_TOP_K ?? 5),
    },
    intention: {
      enabled: process.env.CARAPACE_INTENTION_ENABLED !== '0',
      dataDir: process.env.CARAPACE_INTENTION_DIR || resolve(appRoot, 'data', 'memory'),
      ttlMs: Number(process.env.CARAPACE_INTENTION_TTL_MS ?? 86_400_000),
      compactThreshold: Number(process.env.CARAPACE_INTENTION_COMPACT_THRESHOLD ?? 1000),
    },
    reminders: {
      enabled: process.env.CARAPACE_REMINDERS_ENABLED !== '0',
      dataDir: process.env.CARAPACE_REMINDERS_DIR || resolve(appRoot, 'data', 'reminders'),
    },
    // Phase 6.A + Phase 6.C.1 + Phase 6.C.2
    contextAssembler: {
      enabled: process.env.CARAPACE_MEMORY_CONTEXT_ENABLED !== '0',
      memoryTopK: Number(process.env.CARAPACE_MEMORY_CONTEXT_TOP_K ?? 10),
      memoryPerFactChars: Number(process.env.CARAPACE_MEMORY_CONTEXT_PER_FACT_CHARS ?? 80),
      memoryBudgetChars: Number(process.env.CARAPACE_MEMORY_CONTEXT_BUDGET_CHARS ?? 500),
      infoRecordsLimit: Number(process.env.CARAPACE_MEMORY_CONTEXT_INFO_RECORDS_LIMIT ?? 3),
      scoringPreset: (process.env.CARAPACE_MEMORY_SCORING_PRESET as 'confidence' | 'source-confidence') ?? 'confidence',
      detectSemanticConflict: process.env.CARAPACE_MEMORY_CONFLICT_DETECT_SEMANTIC === '1',
      memoryCacheEnabled: process.env.CARAPACE_MEMORY_CONTEXT_CACHE_ENABLED !== '0',
      memoryCacheTtlMs: Number(process.env.CARAPACE_MEMORY_CONTEXT_CACHE_TTL_MS ?? 300_000),
    },
    orderMcp: {
      luckin: {
        enabled: process.env.CARAPACE_LUCKIN_MCP_ENABLED === '1',
        endpoint: 'https://gwmcp.lkcoffee.com/order/user/mcp',
        token: process.env.LUCKIN_COFFEE_TOKEN || '',
      },
      mcd: {
        enabled: process.env.CARAPACE_MCD_MCP_ENABLED === '1',
        endpoint: 'https://mcp.mcd.cn',
        token: process.env.MCDONALD_TOKEN || '',
      },
    },
    windowsMcp: {
      enabled: process.env.CARAPACE_WINDOWS_MCP_ENABLED === '1',
      endpoint: process.env.CARAPACE_WINDOWS_MCP_ENDPOINT || '',
      token: process.env.CARAPACE_WINDOWS_MCP_TOKEN || '',
      timeoutMs: Number(process.env.CARAPACE_WINDOWS_MCP_TIMEOUT_MS ?? 15_000),
      protocolVersion: process.env.CARAPACE_WINDOWS_MCP_PROTOCOL_VERSION || '2025-06-18',
    },
    screenAnalyze: {
      enabled: process.env.CARAPACE_SCREEN_ANALYZE_ENABLED === '1',
      vlEnabled: process.env.CARAPACE_SCREEN_VL_ENABLED !== '0',
      vlModel: process.env.CARAPACE_SCREEN_VL_MODEL?.trim() || (process.env.CARAPACE_VISION_BACKEND === 'ollama' ? 'minicpm-v:latest' : ''),
    },
  }
}

/**
 * 视觉识别配置：CARAPACE_VISION_BACKEND=ollama 走本地 Ollama（OLLAMA_HOST + OLLAMA_VL_MODEL，免 apiKey）；
 * 默认 dashscope（阿里百炼，QWEN_API_*）。本地视觉模型需支持图片输入（如 qwen2.5vl，纯文本 qwen2.5 不行）。
 */
function buildVisionConfig(): QwenConfig {
  const backend = process.env.CARAPACE_VISION_BACKEND ?? 'dashscope'
  if (backend === 'ollama') {
    const ollamaBase = (process.env.OLLAMA_HOST ?? 'http://localhost:11434').replace(/\/$/, '')
    return {
      apiKey: '',
      baseUrl: `${ollamaBase}/v1/chat/completions`,
      model: process.env.OLLAMA_VL_MODEL ?? 'qwen2.5vl:3b',
    }
  }
  return {
    apiKey: process.env.QWEN_API_KEY ?? '',
    baseUrl: (process.env.QWEN_API_URL ?? 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions').replace(/\/$/, ''),
    model: process.env.QWEN_VL_MODEL ?? 'qwen3.7-plus',
  }
}

/**
 * LLM 文本对话配置：CARAPACE_LLM_BACKEND=ollama 走本地 Ollama（OLLAMA_HOST + OLLAMA_LM_MODEL，免 apiKey）；
 * 默认 dashscope（DeepSeek 云端，DEEPSEEK_API_KEY + DEEPSEEK_API_URL）。
 *
 * 设计约束：
 * - baseUrl 统一根地址（如 http://localhost:11434/v1 或 https://api.deepseek.com），不含 /chat/completions
 * - 不同后端的 baseUrl 语义一致：拼接 `${baseUrl}/chat/completions` 即可
 * - 后端细节（auth header / 超时 / 错误语义）由 backend 字段显式声明，LlmClient 据此分支
 * - 不依赖 localhost/127.0.0.1 字符串嗅探
 *
 * rawApiUrl 由 getConfig() 预解析（DEEPSEEK_API_URL 兼容完整端点形式），归一化为根地址后传入。
 */
export function buildLlmConfig(rawApiUrl?: string): LlmConfig {
  const temperature = Number(process.env.CARAPACE_TEMPERATURE ?? 0.3)
  const maxTokens = Number(process.env.CARAPACE_MAX_TOKENS ?? 2000)

  const backendRaw = process.env.CARAPACE_LLM_BACKEND ?? 'dashscope'
  const backend: LlmBackend = backendRaw === 'ollama' ? 'ollama' : 'dashscope'

  // 构造 dashscope fallback 配置（仅在 backend='ollama' 且 DEEPSEEK_API_KEY 非空时附加）
  const dashscopeUrl = (rawApiUrl ?? process.env.DEEPSEEK_API_URL ?? 'https://api.deepseek.com').replace(/\/$/, '').replace(/\/chat\/completions$/, '')
  const dashscopeFallback: LlmConfig | undefined = (() => {
    if (backend !== 'ollama') return undefined // ollama 模式下才需要 fallback
    if (!process.env.DEEPSEEK_API_KEY) return undefined // 未配 key 不构造 fallback
    return {
      backend: 'dashscope',
      apiKey: process.env.DEEPSEEK_API_KEY,
      baseUrl: dashscopeUrl,
      model: process.env.DEEPSEEK_MODEL ?? 'deepseek-v4-flash',
      temperature,
      maxTokens,
    }
  })()

  if (backend === 'ollama') {
    const ollamaBase = (process.env.OLLAMA_HOST ?? 'http://localhost:11434').replace(/\/$/, '')
    return {
      backend,
      apiKey: '', // ollama 不校验 key；空字符串显式表示"无 key"语义
      baseUrl: `${ollamaBase}/v1`, // 统一根地址（含 /v1，Ollama OpenAI 兼容前缀）
      model: process.env.OLLAMA_LM_MODEL ?? 'qwythos:latest',
      temperature,
      maxTokens,
      fallback: dashscopeFallback,
    }
  }

  // dashscope / DeepSeek 默认（无 fallback）
  return {
    backend,
    apiKey: process.env.DEEPSEEK_API_KEY ?? '',
    baseUrl: dashscopeUrl,
    model: process.env.DEEPSEEK_MODEL ?? 'deepseek-v4-flash',
    temperature,
    maxTokens,
  }
}
