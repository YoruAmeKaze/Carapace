# Project Carapace — 本地桌面 AI 助手

> **给 AI 代理/新会话的启动上下文请读 [`AGENT.md`](AGENT.md)**（权威快照，本文档只做对外概述）。
> 开发进度见 [`dev-log.md`](dev-log.md)，待办见 [`TODO.md`](TODO.md)。

通过 Dashboard、飞书及 QQ 接入的本地 AI 助手。当前主线为 Cordis/TypeScript 版（`app-cordis/`，v0.10.0 + Phase 9），包含持续感知、认知调度、动作执行、记忆与通道扩展；Python 版已删除。

## 当前状态（2026-11-27）

运行时迁移目标已确定：单一 Carapace 主体对话（`carapace-main`）与独立通道路由（`channelSessionId`），并采用 ConversationStore、TaskState、MemoryStore 三层边界。详见 `guide/mainline/carapace-final-runtime-architecture.md`；主线阶段清单见 `guide/mainline/carapace-phases.md`。

- **v0.10.0（app-cordis）**：原生 Tool Calling（OpenAI 兼容 function calling，旧 JSON 协议回退）、只读 `screen.analyze`（实机已验收）、一次性定时提醒（smoke 通过，实机验收待完成）、受控 `fs.*` 补齐 JSON Schema（smoke 通过，实机验收待完成）
- **v0.9.5（app-cordis）**：EventBus 分级保留、Action Prompt 能力目录说明、工作区文件相对/绝对路径与 `workspace.path`、`time.now` / `time.zone` 只读 Action
- **v0.9.x 之前**：Phase 1–8（飞书闭环 → InfoAgent → Runtime → Attention → Decision/Action → Memory → CEO Context → 认知调度与意图记忆），详见 `guide/mainline/carapace-phases.md`
- **验收状态**：Phase 9.A/9.B/9.C 的模拟 smoke 全部通过；真实 QQ/飞书、真实写操作与外部信息源的端到端验收尚未完成，因此不标记为完整验收

## 功能

- **飞书与 Dashboard 对话** — 接入配置启用后，可通过飞书或本地 Dashboard 与 Carapace 对话
- **QQ 接入** — 通过 SnowLuma/NapCat 接收 QQ 消息；独立 Bridge 与内置适配器应选择其一，当前不自动回发 QQ
- **延迟意图** — IntentionStore 持久化意图、按时间唤醒，并关联动作结果；需要确认的操作在可信确认链路完善前保持不执行
- **工作记忆版本校验** — 同一通道出现新输入或任务变化时，阻止过期认知结果及续发
- **认知调度** — 短时输入合并、优先级与等待时间老化；普通补充不主动中断认知，过期输入可有限次数重排队
- **短期记忆与会话存储** — 保存对话和近期事件，为认知提供上下文；独立 QQ Bridge 的入站会话持久化仍有缺口
- **食物识别** — 发食物照片 → 本地视觉识别（kcal）→ 写入 food-log 档案 → 之后可查询"吃了多少卡"（R0 档案优先，零视觉调用）
- **直连图片上传** — iPhone 快捷指令 Base64 直传 `POST /info/images`，同步返回识别结果
- **持续感知 Runtime** — EventBus 事件流 + WorldState 世界状态（用户状态/设备/时间），为主动提醒打基础（Phase 3+）
- 桌面控制 / 联网搜索（Python 版能力，迁移规划中）

## 从 Orca 迁移到 Carapace

- 配置键前缀由 `ORCA_` 改为 `CARAPACE_`。升级前请对照根目录及 `app-cordis` 的 `.env.example` 手动迁移本机 `.env` 中的键名，保留原值和密钥，再重启；程序不会自动修改私密配置。
- Windows 启动入口为 `start-carapace.bat` / `restart-carapace.bat` / `stop-carapace.bat`；Shell 入口为 `start-carapace.sh`。切换前用旧版本的管理脚本停止旧实例，避免端口冲突。
- 内部事件命名空间及主会话 ID 改为 `carapace` / `carapace-main`，历史会话数据不会自动重写。先备份数据；外部客户端若依赖旧事件或标识，需同步更新。既有 HTTP API 路由和仓库地址不变。

## 快速开始（app-cordis）

前置：Node.js ≥ 20（`D:\node\node.exe`）、Ollama（本地视觉，`qwen3-vl:4b`）。

```bash
# 1. 配置：复制 .env.example 为根 .env，填 DEEPSEEK_API_KEY / FEISHU_APP_ID / FEISHU_APP_SECRET 等
#    （app-cordis 复用根 .env；app-cordis/.env 可覆盖）

# 2. 安装依赖（npm 缓存放工作区内，避免沙箱拦系统缓存目录）
cd app-cordis && npm install --cache .npm-cache

# 3. 构建 + 冒烟测试
npm run build
npm run smoke             # InfoAgent 框架 smoke
npm run smoke:world-state # WorldState smoke
npm run smoke:attention   # Attention smoke
npm run smoke:intention              # 意图存储、唤醒、确认门禁与动作关联
npm run smoke:cognitive-scheduler-8c # 调度合并、优先级、认知债务与抢占
npm run smoke:working-memory-version # 工作记忆版本与过期结果校验

# 4. 启动（本地调试：AI 回复只写日志不发飞书）
CARAPACE_DRY_RUN=1 npm run dev
# 或正常启动（复用根 .env）
npm run dev

# 5. 生产部署：tsc build 后 node 直跑
npm run build && npm start
```

Windows 一键启动：根目录 `start-cordis.bat`（清理旧实例 + 构建 + 启动本地 Cordis、Dashboard、QQ bridge 和可选 Ollama 视觉服务）。再次打开该脚本会自动重启；也可运行 `restart-carapace.bat`。当前不启动飞书 webhook 和 SSH 反向隧道，云端 LLM/MCP/逆地理由本机直接访问其配置的公网 endpoint。

QQ 接入时，`CARAPACE_IM_QQ_SELF_ID` 应填写 SnowLuma 当前登录的 QQ 账号，而不是给 Carapace 发消息的账号，否则消息会被当作自身消息过滤。独立 Bridge 的配置和启动方式见 [`modules/qq-bridge-carapace/README.md`](modules/qq-bridge-carapace/README.md)。

服务端口取决于配置：飞书 webhook 默认 `8100`，外部 Push 默认 `8101`，Dashboard 默认 `8200`。

## 架构（app-cordis v0.10.0 + Phase 9）

```
Dashboard / 飞书 / QQ → 输入适配器 → EventBus
  → WorldState / ShortTermMemory → AttentionEngine
  → CognitiveScheduler → CognitionCore → CognitionOutput
  → ActionExecutor / 通道发送 → ActionResult
  → IntentionStore（定时唤醒、动作关联和持久化）
  → MemoryStore / EpisodeEngine / ReflectionEngine
```

设计文档：`guide/branch/info-agent/carapace-info-agent-framework.md`（InfoAgent 框架）、`guide/branch/info-agent/carapace-iphone-channel.md`（iPhone 数据通道）。

## 配置（.env，详见 .env.example）

| 键 | 默认 | 说明 |
|----|------|------|
| `DEEPSEEK_API_KEY` / `DEEPSEEK_API_URL` / `DEEPSEEK_MODEL` | deepseek-v4-flash | 主 LLM（对话 + 规划） |
| `QWEN_API_KEY` / `QWEN_API_URL` / `QWEN_VL_MODEL` | qwen3.7-plus | 云端视觉（dashscope） |
| `FEISHU_APP_ID` / `FEISHU_APP_SECRET` | — | 飞书机器人 |
| `CARAPACE_VISION_BACKEND` | dashscope | 视觉后端：`ollama`（本地，用 `OLLAMA_HOST`+`OLLAMA_VL_MODEL`）或 `dashscope` |
| `OLLAMA_HOST` / `OLLAMA_VL_MODEL` | localhost:11434 / qwen3-vl:4b | 本地视觉 |
| `CORDIS_HOST` / `CORDIS_PORT` | 0.0.0.0:8100 | 服务监听 |
| `CARAPACE_DRY_RUN` | — | 1 = 只写日志不发飞书 |
| `CARAPACE_PERSONA_FILE` | 空 | 可选人格文件；未配置时使用白板模式，配置后只额外注入该文件内容 |
| `CARAPACE_HISTORY_TURNS` | 10 | 每会话保留轮数 |
| `INFO_RECORDS_DIR` / `IMAGES_DIR` | app-cordis/data/records·images | 档案室 JSONL / 图片落盘 |
| `INFO_RECEIVER_PORT` / `INFO_RECEIVER_TOKENS` | 8101 / 空 | 外部 Push 通道（Bearer + namespace 白名单，未配不启动） |
| `CARAPACE_CHAT_BINDINGS` | 空 | 会话绑定路由 `{"<chat_id>":"<agent>"}`（D-AGENT-15） |
| `CARAPACE_RUNTIME_ENABLED` | 0 | 1 = 启用 Persistent Context Runtime（EventBus + WorldState + Attention） |
| `CARAPACE_RUNTIME_WINDOW` | 200 | EventBus 滑动窗口 |
| `CARAPACE_WORLD_STATE_ENABLED` / `CARAPACE_WORLD_STATE_REFRESH_MS` | 1 / 60000 | WorldState 开关 / time tick 间隔 |
| `CARAPACE_PC_ENABLED` / `CARAPACE_PC_REFRESH_MS` | 0 / 60000 | PC adapter（mock） |
| `CARAPACE_CALENDAR_ENABLED` / `CARAPACE_CALENDAR_REFRESH_MS` | 0 / 120000 | Calendar adapter（mock） |
| `CARAPACE_PHONE_ENABLED` / `CARAPACE_PHONE_REFRESH_MS` | 0 / 300000 | Phone adapter（mock） |
| `CARAPACE_ATTENTION_ENABLED` | 1 | Attention Engine（纯评估，安全默认） |
| `CARAPACE_ACTION_ENABLED` | 0 | Action Executor（Phase 4.B 执行层；默认禁用） |
| `CARAPACE_MEMORY_ENABLED` | 1 | MemoryStore（Phase 5.0；默认启用） |
| `CARAPACE_MEMORY_DIR` | appRoot/data/memory | Memory JSONL 数据目录 |
| `CARAPACE_MEMORY_SALT` | CHANGE-ME-… | ForgetMarker fingerprint salt（**必须稳定**） |
| `CARAPACE_MEMORY_MAX_ACTIVE_FACTS` | 100 | LongMemoryFact.active 检索结果上限 |
| `CARAPACE_MEMORY_PROMOTE_THRESHOLD` | 0.7 | Candidate confidence 晋升阈值 |
| `CARAPACE_MEMORY_ATTENTION_ENABLED` | 1 | MemoryAttentionAdapter（Phase 5.4.A；默认启用） |
| `CARAPACE_MEMORY_ATTENTION_POLL_INTERVAL_MS` | 60000 | MAA 轮询间隔（毫秒） |
| `CARAPACE_MEMORY_ATTENTION_TOP_K` | 5 | MAA 每次最多生成 AttentionItems 数 |

> 注意：`CARAPACE_RUNTIME_ENABLED` 必须严格写 `1`（`true`/`yes`/`on` 不生效）；`CARAPACE_*_ENABLED` 同理。

## 项目结构

```
app-cordis/                  # ★ Cordis/TypeScript 版（唯一主线，v0.10.0）
│   │   ├── index.ts         # 入口：loadEnv → Context → 插件装配
│   │   ├── config.ts        # .env 加载（根 .env + app-cordis/.env 覆盖）
│   │   ├── persona.ts       # Carapace 人设（平级称呼 + "淡淡死感"语气）
│   │   ├── context.ts       # Cordis Context 类型增强
│   │   ├── services/        # 会话、认知、意图、短期记忆及长期记忆等服务
│   │   ├── plugins/         # feishu-channel / agent / info-agents / info-receiver / image-router / food-image / dashboard / carapace-runtime / world-state-updater / attention-engine / action-executor / cognition-core / cognition-output / cognitive-scheduler / episode-engine（Phase 5.1）/ reflection-engine（Phase 5.3）/ memory-attention-adapter（Phase 5.4）/ deferred-scheduler（Phase 4.D）
│   │   ├── types/           # event.ts / worldState.ts / attention.ts / cognition.ts / action.ts / carapace-domain.ts / memory.ts（Phase 5.0+）
│   │   └── data/            # records/ 档案室 JSONL + images/ 图片落盘 + memory/（gitignore）
│   └── scripts/             # smoke-*（11 套，覆盖全 Phase）
modules/                     # 独立模块（qq-bridge-carapace / campus-crawler-mcp / skills）
guide/                       # 设计文档（README 导航 → vision/ 愿景 / mainline/ 主线 / branch/ 支线）
AGENT.md                     # ★ 权威启动上下文（新会话必读）
dev-log.md / TODO.md / README.md
```

## 技术栈

| 模块 | 选型 |
|------|------|
| 框架 | @deepseek-ai/cordis（4.x）+ TypeScript |
| IM 平台 | 飞书开放平台（webhook 自写通道） |
| 主 LLM | DeepSeek（deepseek-v4-flash） |
| 视觉 | Ollama qwen3-vl:4b（本地，默认） / 阿里百炼（云端） |
| 事件流 | 自写 EventBus（内存 pub/sub + 滑动窗口） |
| 世界状态 | WorldStateService + reducer 注册表 + time tick |
| 注意力 | AttentionEngine（纯规则）+ dedup + throttle + rule-registry |

## License

MIT
