# Project Carapace — Agent 启动上下文（AGENT.md）

> **给新会话/新代理的启动引导**：开工前先通读本文档，再按需深读具体文件。本文档是当前代码（**app-cordis v0.10.0 + Phase 9 + 点餐只读 MCP MVP + 只读屏幕分析**）+ 设计稿（**Phase 7.3 Architecture Review + IM Bridge IM-1.0 + guide/branch/memory/carapace-memory-quality-design.md**）的权威快照。
> 与 `README.md`（对外概述）、`dev-log.md`（历史日志）、`TODO.md`（待办）配合使用；冲突时**以本文档 + 源码为准**。
> **维护规则（硬性，见 `guide/mainline/decisions.md` D-VER-04）**：每次代码有实质变更（新机制、版本升级），**提交前必须同步本文档**——改目录结构/机制/配置键/版本号/待办中任一项即必改对应板块；dev-log 条目末尾标注"AGENT.md 已同步"。代码改了但本文档停在旧状态 = 违规提交。

---

## Git 分支协作约定

- 用户要求“开分支”时，默认创建 **GitHub 远程功能分支**，并创建对应的本地跟踪分支。
- 本地工作区默认只保留并使用当前正在开发的一条功能分支，避免多个本地分支造成代码版本混淆。
- CARAPACE Agent 本体、基础功能、额外功能全部上传develop分支，同时标明改动部分与改动内容，便于审阅和创建 PR。
- 功能完成后先告知用户，在用户确认后再在对应远程分支提交并推送；不要直接把未审阅的工作区改动带入其他分支。
- 如果无法确定应创建新远程分支，还是继续使用现有分支，必须先向用户确认，不自行猜测。

---

## 当前开发状态补充

Dashboard 提供 Carapace Prime、Underwater 和 Y2K 主题，主题选择保存在浏览器本地。Y2K 前端资源位于 `app-cordis/dashboard/`，通过 Dashboard 本机服务提供。Y2K 的总览、对话和运行详情共用现有页面与 Runtime 接口。前景晶体随输入状态变化，减少动态效果时保留静态构图，本地 Three.js 无法加载时使用 CSS 晶体。

- 文件系统路径：`filesystem.read/edit` 使用独立配置的 `CARAPACE_WORKSPACE_ROOT`（默认进程工作目录），接受其下相对路径或绝对路径；绝对路径越界拒绝。`workspace.path` 查询该 root，不扩大权限。旧 `CARAPACE_FS_READ_ROOT` 仍控制 `filesystem.read` legacy、文档与 system.info；`fs.*` 仍只接受 `CARAPACE_FS_ALLOWED_PATHS` 授权根内绝对路径，仅注册给可信认证 Dashboard 会话。Worker/Mandate 尚未实现，因此子 Agent 没有文件系统权限。
- 时间与提醒 Action：`time.now` / `time.zone` 只读；`reminder.create/list/cancel` 支持一次性文本提醒，JSONL 持久化，限已认证 Dashboard 会话或签名验证 Feishu p2p，最多未来 24h。Scheduler claim-once；Dashboard 提醒通过 CSRF 保护的私有 endpoint 拉取，Feishu 发至原 chat。QQ/周期提醒未开放；claim 后进程崩溃可能漏投，不自动重试。详见 TODO T-Time。
- 原生 Tool Calling（v0.10.0）：认知循环通过 OpenAI 兼容的 function calling 调用 Action——`llm.chat(messages, { tools, toolChoice })` 返回 `toolCalls`，`cognition-core.ts` 把调用名/参数映射回 ActionExecution 并校验闭集；ActionHandler 用 `llmDescription` + 可选 `parameters`（JSON Schema）声明产物，未声明 `parameters` 的内部 handler 不作为工具暴露。旧 `chat(messages, signal): string` 与 JSON/`/act` 协议保留为回退；后端不支持 tools 时自动降级并继续用旧协议。见 `guide/branch/carapace-tool-calling-migration.md`。
- screen.analyze（v0.10.0）：只读屏幕理解，UI Automation 元素为主、VL 描述为可选叠加（`CARAPACE_SCREEN_VL_ENABLED=0` 可关）；截图先在内存中经 ImageMagick 缩放到 ≤2 MiB 再送视觉模型，不落盘；输出元素类型/文本/bounds/confidence，`boundsKind=center-point` 表示 1×1 占位。只读，不点击、不输入，不切换前台窗口。见 `guide/branch/carapace-screen-analyze.md`。
- 受控 fs.*（v0.10.0）：7 个 `fs.*` Action 补齐 JSON Schema `parameters`，可被原生 Tool Calling 直接调用；失败改为结构化错误码 + 中文 message（`FS_AUTH_REQUIRED` 直接指引 Dashboard 认证栏）。权限边界不变：`CARAPACE_FS_ALLOWED_PATHS` 授权根内绝对路径、写操作需确认、仅注册给可信认证 Dashboard 会话。

- 确认预览：同一会话和发送者同时只能准备一个预览；准备中与待确认请求共用容量限制，预览超过五分钟则拒绝，迟到的结果不会发出确认或执行。确认提示投递卡住时，超时或服务关闭会结束等待，迟到回执不能恢复确认。超时不保证预览或投递内部的外部请求已取消，预览不得执行写操作。

- QQ 通道去重：内置 SnowLuma 和 HTTP 兼容适配器按会话隔离消息标识，最多保留 2000 条；达到上限时淘汰最早条目，超出窗口的重复消息可能再次进入运行时。归一化跳过非数组消息及无效消息段，避免畸形事件中断同批有效消息。

- QQ 文件下载：默认关闭，启用后只接受绑定用户发出的可信、限时、单附件明确请求；dry-run 不注册，下载地址、大小及文件名均受限，避免覆盖已有文件。真实 QQ 文件下载尚未验收。

- Windows 通知观察：NotifBridge MSIX 已安装并授权；publish 路径可输出 snapshot，exit 返回码 0，`NotificationChanged` 返回 `0x80070490` 时以 3 秒轮询兜底。WNL IM 当前发布 `im.notification.glimpsed`（只读、`trustedSender=false`），系统通知发布 `system.notification.received`；`extensions.im.pending_messages[channelType]` 由 WorldState reducer 设置/清除。QQ 新 toast 的旧 `im.message.received` 实机验收发生在事件迁移前；新版事件仍需重新实测。

- InfoExecutor：支持调用方取消；串行队列中已取消或超时的请求不会在之后启动，同步异常统一返回执行失败。校园通知在 MCP 响应后及每次档案写入前检查取消信号；已开始的单次写入无法回滚，超时或取消也不代表底层 MCP 请求已停止。Phase 9 模拟回归可运行 `npm run smoke:phase-9`（在 `app-cordis` 目录）。

- 点餐价格试算：麦当劳试算必须返回结构化成功状态及有效的人民币分金额，摘要以元展示并明确标注未下单；缺少结构化结果或金额无效时拒绝展示。瑞幸和麦当劳的建单工具清单均未列出报价标识或金额上限，建单仍关闭。

- 点餐订单取消：`CARAPACE_LUCKIN_CANCEL_ENABLED=1` 和 `CARAPACE_MCD_CANCEL_ENABLED=1` 分别启用瑞幸和麦当劳的取消 Action。受信任的本机 Dashboard 或绑定用户的 QQ 消息须包含品牌及完整订单号，同一身份在 60 秒内确认后发送一次固定工具请求。麦当劳仅支持点餐订单，确认摘要显示固定原因“改主意了”。接口定义变化时拒绝提交，结果未知时先查询订单状态，禁止自动重试。默认关闭，真实取消尚未验收。

Phase 9 尚未完成。订单预览确认支持 ActionHandler 在确认前准备摘要、有效期和绑定的执行回调；`pendingOrders` 提供会话及发送者绑定的内存订单快照，但尚未接入供应商预览或建单，不能用于真实下单。除可选的瑞幸和麦当劳点餐订单取消外，点餐和桌面 MCP 保持只读。`CARAPACE_IM_QQ_USER_ID` 配置用户本人的 QQ 号，用于可信内置 QQ 消息身份区分；QQ 写操作确认还必须匹配该 ID，未配置时拒绝，匹配本身不替代其他授权检查。内置 SnowLuma QQ 适配器可通过 `CARAPACE_QQ_REPLY_TARGETS` 显式允许指定群或私聊回复，并按回执确定发送状态；绑定食物识别的 QQ 群可处理受限图片并写入 food-log。写操作确认门禁支持内置 QQ 可信来源、配置 `FEISHU_ENCRYPT_KEY` 后通过签名和加密校验的飞书回调，以及配置 `CARAPACE_DASHBOARD_AUTH_TOKEN` 后通过 Dashboard 本机认证会话；Dashboard 会话使用 HttpOnly Cookie、CSRF token 和私有确认接口，默认未配置时拒绝。确认机制已接入 IntentionStore 的待确认及终态记录，令牌和动作参数仅保存在内存。天气与搜索为可选只读信息源，校园每日抓取需显式启用。配置与当前限制见 `guide/mainline/carapace-final-runtime-architecture.md` 和 `guide/branch/info-agent/carapace-info-agent-framework.md`。

## 0. 一句话定位

> 运行时目标：唯一 `conversationId=carapace-main`；`channelSessionId` 仅作通道路由。近期消息进入 ConversationStore，任务过程进入 TaskState，长期事实进入 MemoryStore。EventBus 不承担聊天历史。

**通过飞书聊天的本地桌面 AI 助手**（"全向性室内控制代理"）。给 Carapace 发飞书消息，它帮你识别食物热量、查询记录、闲聊；底层是持续感知的 Runtime（事件流 + 世界状态 + 注意力系统，为主动提醒打基础）。人设：平级称呼（叫"你"）+ 语气"淡淡死感"（平静简短、可靠不煽情、不用 emoji）。跑在用户 Windows 笔记本上，`app-cordis/`（Cordis/TypeScript）为**唯一主线**，Python 版已删除。

---

## 1. 快速启动（app-cordis）

```bash
# 前置：Node.js ≥ 20（D:\node\node.exe）；本地视觉需 Ollama（qwen3-vl:4b）
# 配置：复制根 .env.example 为 .env，填 DEEPSEEK_API_KEY / FEISHU_APP_ID / FEISHU_APP_SECRET 等
#       （app-cordis 默认读根 .env；app-cordis/.env 可覆盖）

cd app-cordis
npm install --cache .npm-cache    # 沙箱环境需指定工作区内缓存
npm run build                     # tsc 编译到 dist/
npm start                         # node dist/index.js；或 npm run dev（tsx watch）

# Windows 一键启动或重启：根目录 start-carapace.bat；关闭：stop-carapace.bat
```

服务监听：`8100` 飞书 webhook（`POST /feishu/webhook`）、`8101` 外部 Push 通道、`8200` Dashboard。`CARAPACE_DRY_RUN=1` 本地调试（AI 回复只写日志不发飞书）。

---

## 2. 当前架构（app-cordis v0.10.0 + Phase 9）

```
飞书 webhook → feishu-channel（ctx.emit feishu/message + feishu/image，p2p/群聊带 chat_id）
  → agent（CEO：R0 查档 + LLM 回复）        # 信息获取框架（InfoAgent）
  → image-router（D-AGENT-15：chat_id → agent 工位分配）
  → [Carapace Runtime，CARAPACE_RUNTIME_ENABLED=1 启用]
      feishu-adapter → EventBus（滑动窗口 200）
        → WorldStateUpdater（Reducer 注册表）→ WorldStateService
        → RuntimeAdapters（Phase 7.1A：统一 { start(), stop() } 接口）
        → SchedulerAdapter（emit scheduler:tick 仅；纯 Time Producer）
        → PC/Calendar/Phone adapters（mock，默认 disabled）
        → AttentionEngine（Phase 3：规则评估 → dedup → throttle）→ emit 'carapace/attention'
          ┌─ DecisionEngine（Phase 4.A：向后兼容，AttentionItem → Decision）→ emit 'carapace/decision'
          └─ CognitiveScheduler（Phase A：enqueue → pendingAttentions → emit 'carapace/cognition-request'）
            → ShortTermMemory（事件驱动的近期事件/话题/任务/状态快照，容量与 TTL 受限）
            → CognitionCore（消费 carapace/cognition-request → 创建 CognitionSession → 读取 ShortTermMemory + 当前会话原文 → 受控 Action loop → LLM.chat() → 发 cognition/completed/failed）
        → ActionExecutor（Phase 4.B + 4.D + Phase 5.2：registry + builtin handlers + deferred store + scheduler consume + memory.remember/forget）→ emit 'carapace/action-result'
        → order-mcp-actions（独立瑞幸 / 麦当劳官方 MCP 查询；订单取消须分别启用及确认）
        → NotifyHandler（Phase 4.C：EventBus.get(id) 反查 → FeishuClient.sendToChat）
        → Phase 4.E：deferred-scheduler 按 chatId 分组合并 → emit merged notify Decision（上限 5 条）
  → MemoryStore（Phase 5.0：LongMemory mutation authority；JSONL + 内存索引；提供 queryFacts/getFact/upsertFact/supersedeFact/mergeFacts/compressFactEvidence/forgetFact/forgetByQuery/createForgetMarker/queryForgetMarkers/queryAudit + Candidate promote/reject/expire）
  → EpisodeEngine（Phase 5.1：message.burst + state.transition；写入 episodes.jsonl；纯规则无 LLM；EventBus 事件 + WorldState 变化驱动）
  → ReflectionEngine（Phase 5.3：deterministic rule-based；Episode → MemoryCandidate → MemoryStore.promoteCandidate；纯规则无 LLM；subject-only ForgetMarker privacy gate）
```

**Phase A+B 新增**：
- Phase A：CognitiveScheduler（`src/services/cognitive-scheduler.ts` + `src/plugins/cognitive-scheduler-plugin.ts`）订阅 `carapace/attention` → `enqueue()` → 维护 pendingAttentions → 发 `carapace/cognition-request`
- Phase B：CognitionCore（`src/services/cognition-core.ts` + `src/plugins/cognition-core-plugin.ts`）消费 `carapace/cognition-request` → 创建 CognitionSession → 发 `cognition/started` → LLM.chat() → 发 `cognition/completed/failed`；`cognitive-scheduler.ts` 的 `cognition/completed` handler 加 `evaluate()` 调用形成 Scheduler ↔ CognitionCore 闭环

DecisionEngine 路径保留作向后兼容，Phase C+ 逐步将认知职责迁移至 CognitionCore。

设计原则：**纯 Cordis 自写飞书通道（B 方案）**；信息获取用 CEO-员工-档案室模型（`guide/branch/info-agent/carapace-info-agent-framework.md`）；Persistent Context Runtime 分阶段演进（EventBus → WorldState → Attention → Decision）。

### Runtime 消息处理全链路

1. 飞书事件 → feishu-channel → `feishu/message` 事件（去重 60s）
2. agent 插件：R0 查档案（饮食类命中直接引用，零视觉调用）→ persona+历史 → LLM → `sendToChat` 独立消息回复
3. 图片事件 → image-router 按 chat_id 派发 → food 管线（下载 → 识别 → 写 food-log 档案 → 回复）
4. Runtime 启用时：feishu-adapter 旁路订阅 → EventBus → WorldState 更新 → Attention 评估

---

## 3. 目录结构（当前真实状态）

```
app-cordis/                    # ★ Cordis/TypeScript 版（唯一主线）
│   ├── src/
│   │   ├── index.ts           # 入口：loadEnv → Context → 插件装配
│   │   ├── config.ts          # .env 加载（根 .env + app-cordis/.env 覆盖）；全部配置键
│   │   ├── persona.ts         # 可切换语言表现（CARAPACE_PERSONA_ID）；固定身份见 resources/self-profile.md
│   │   ├── context.ts         # Cordis Context 类型增强（feishu/llm/vision/sessions/info*/eventBus/worldState/attention/cognition/action）
│   │   ├── services/sessionStore.ts # Legacy Agent 兼容会话存储；Runtime 主链使用 ConversationStore
│   │   ├── agents/            # 信息获取框架：types/registry（闭集）/store（档案室 JSONL）/executor（Pull）/router（R0+R1）/builtins/food-log.ts（food-agent）
│   │   ├── services/          # feishu / llm（DeepSeek）/ vision（Qwen VL）/ eventBus / worldState / attention / action / conversationStore / taskState / shortTermMemory / orderMcp / skillCatalog / windowsMcp / memoryStore（Phase 5.0）/ episodeEngine（Phase 5.1）/ reflectionEngine（Phase 5.3）/ scheduledRuleRegistry（Phase 7.1B）
│   │   ├── plugins/           # feishu-channel / agent / info-agents / info-receiver / image-router / food-image / dashboard / carapace-runtime / short-term-memory / world-state-updater / attention-engine / action-executor / order-mcp-actions / windows-mcp-actions / episode-engine / reflection-engine / scheduled-rule-registry / input-adapters/{feishu,dashboard,pc,calendar,phone,scheduler}-adapter
│   │   ├── types/             # event.ts（CarapaceEvent）/ runtime-presentation.ts / worldState.ts / attention.ts / action.ts / carapace-domain.ts（ConversationStore + TaskState）/ short-term-memory.ts / category.ts / skill.ts / memory.ts / runtime-adapter.ts / scheduled-rule.ts
│   │   ├── rules/scheduled/   # briefing.ts / reflection.ts（Phase 7.1B deterministic rules）
│   │   └── data/              # records/ 档案室 JSONL + images/ 图片落盘（gitignore）
│   └── scripts/               # 当前 smoke-*、verify-order-mcp-live、recognize-food、list-food
guide/                         # 设计文档（README 导航 → vision/ 愿景 / mainline/ 主线 / branch/ 支线）
modules/skills/order-food/SKILL.md    # 瑞幸 / 麦当劳中国点餐 Skill：只读 MVP 已接入 ActionExecutor；写操作未开放
modules/skills/system-info/SKILL.md  # system.info 只读系统快照说明
modules/skills/filesystem-read/SKILL.md # filesystem.read 受限目录读取说明
modules/skills/windows-mcp/SKILL.md  # Windows-MCP 桌面只读观察接入规格（Carapace 适配器已实现，默认关闭）
AGENT.md                       # ★ 本文档
dev-log.md / TODO.md / README.md
```

---

## 4. 核心机制速查

### 4.1 飞书通道（plugins/feishu-channel.ts）
- webhook：challenge 验证；event_id 60s 去重；p2p + 群聊（事件带 chat_id）；text → `feishu/message`，image → `feishu/image`；fire-and-forget

### 4.2 InfoAgent 框架（agents/）
- **CEO-员工-档案室模型**：主 agent（CEO）只决策汇总；信息源 = InfoAgent（员工）；档案室 = 每 namespace 一 JSONL
- **闭集注册表**（D-AGENT-02）：新增信息源 = 注册一个 InfoAgent，主循环零改动
- **点餐 MCP（只读 MVP）**：`services/orderMcp.ts` + `plugins/order-mcp-actions.ts` 将瑞幸和麦当劳作为独立 MCP 服务，固定 Action 经现有 `ActionExecutor → ActionHandler → ActionResult` 执行；实时 `tools/list` / schema 变化即 fail closed，输出中文摘要并回传原 Feishu 会话。CognitionCore 将 `orderMcp` 作为可选服务通过 `ctx.get('orderMcp')` 读取，未注册时仍可正常回复。需显式启用 Runtime、ActionExecutor 和单独供应商开关；`.env.example` 列出配置键。`modules/skills/order-food/SKILL.md` 记录原子操作和安全边界。已对两家官方只读门店查询做凭证下实查，测试入口为 `npm run smoke:order-mcp` 与 `npm run verify:order-mcp-live`。当前不注册建单、取消、领券、改地址、支付；确认闭环尚未实现。
- **R0 查档优先**（D-AGENT-10）：饮食类问题先查档案，命中直接复用（零视觉调用，省钱核心）
- **档案室**（D-AGENT-09/11/12）：append-only + supersedes 更正、软删/整夹清空 + ttl 清理、pending 待汇报队列

### 4.3 Persistent Context Runtime
- **认知调度（Phase 8.C 初版）**：同会话普通输入默认按 300ms 短窗口合并、最多等待 1 秒；按照事件紧急度与类别排序并随等待时间老化。新输入不直接中断模型调用，过期输入最多重排队三次；续发进入 Scheduler，显式抢占仅为内部接口。队列和债务不持久化，超过重试上限时不保证重试；独立 QQ Bridge 的入站会话持久化仍未实现。测试：`npm run smoke:cognitive-scheduler-8c`。
- **Working Memory 版本校验（Phase 8.B）**：`services/workingMemoryVersions.ts` 按通道会话跟踪调度输入版本，ShortTermMemory 跟踪同会话增量；CognitionCore 在模型结果提交前校验版本、任务快照及请求所有权，过期结果不输出消息或 Action，发送完成后的续发也检查版本。测试：`npm run smoke:working-memory-version`。
- **IntentionStore（Phase 8.A）**：`services/intentionStore.ts` 提供 JSONL 日志、快照、压缩与重启恢复；`CARAPACE_INTENTION_ENABLED`、`CARAPACE_INTENTION_DIR`、`CARAPACE_INTENTION_TTL_MS` 和 `CARAPACE_INTENTION_COMPACT_THRESHOLD` 控制配置。调度器唤醒到期意图并将需确认操作置为 `pending_confirm`，五分钟超时或意图过期后取消；Action 执行结果通过 `intentionIds` 回连，成功完成后 resolve，失败或无法执行时 defer。确认投递和批准仍保持 fail-closed，因为当前 Feishu webhook、Dashboard 会话和 QQ 入口都没有可验证的用户身份及完整批准授权链路。测试：`npm run smoke:intention`。
- **EventBus**（services/eventBus.ts）：内存 pub/sub + 默认 200 条滑动窗口；Tier 1 消息/通知保留 24h、Tier 2 一般事件 6h、Tier 3 scheduler tick/焦点/传感器 1h，未配置类型默认 Tier 2；TTL 在 publish/查询时清理，容量满优先淘汰低保留级别最旧事件。可通过 `EventBusOptions.retention` 覆盖时长和事件类型映射；不持久化。异步 setImmediate 派发与 handler 异常隔离保持不变。
- **WorldState**（services/worldState.ts + plugins/world-state-updater.ts）：4 块（user/device/time/extensions）；reducer 注册表 key = `${source}:${type}`；字段级变化检测才 emit `'carapace/state_changed'`；time tick 推导 away（仅 awake→away 单向，严格 30min）
- **Attention**（services/attention.ts + plugins/attention-engine.ts，Phase 3）：纯规则评估（当前 8 条内置规则，含用户消息和 ActionResult 规则）→ dedup（窗口去重）→ throttle（source cooldown + hourly cap）→ emit `'carapace/attention'`；**rule-registry**：Engine 与规则解耦，支持热更新
- **Cognition 调度与执行**（cognitive-scheduler + cognition-core + cognition-output）：AttentionItem → CognitionRequest → CognitionOutput；Action 输出直接进入 ActionExecutor，Runtime 主链不再挂载旧 DecisionEngine。
- **Action**（services/action.ts + plugins/action-executor.ts + plugins/deferred-scheduler.ts，Phase 4.B + 4.C + 4.D + 4.E）：**执行层**——Decision → ActionResult 1:1；ActionHandlerRegistry 索引 handler；内置 handler（noop/remember/defer/notify-stub/act-stub）+ Phase 4.C 真实 notify handler（依赖 EventBus.get + FeishuClient.sendToChat）+ DeferredActionStore（仅 in-memory；Phase 4.D 增加 `consume(pendingId)` 原子删除）；emit `'carapace/action-result'`。**关键安全约束**：act handler 默认 stub，禁止任意 shell / JS / 插件调用；CARAPACE_ACTION_ENABLED 默认 false。Phase 4.D：deferredScheduler plugin 每 30s tick 一次；user.status in {busy, sleeping} 时保留 pending；awake/away 时 consume pending + emit 'carapace/decision'（defer 翻译为 no_action 防循环）。**Phase 4.E：chatId 分组合并**——同 chatId 多条 pending 合并为单条 notify Decision（`MERGED_DECISION_RULE_ID='deferred-merged'`，priority 取最高，reason 多行摘要含 `- [source] priority: reason`，`MAX_MERGED_ITEMS=5` 超出 truncate）；单条 pending 保持原 Decision 语义；无 eventBus / 无法反查 chatId 的 entry 单独 emit（不误合并）。
- **Memory**（services/memoryStore.ts + types/memory.ts，Phase 5.0）：**LongMemory mutation authority**——所有 LongMemory 写必须经过 MemoryStore，不允许 Reflection 直接修改 JSONL 或 in-memory 对象。持久化：JSONL（long.jsonl / candidates.jsonl / markers.jsonl / audit.jsonl / episodes.jsonl）+ 内存 Map 索引（同 D-AGENT-09 JsonlInfoRecordStore 模式，lazy load on first access）。`upsertFact`：identity=(type, subject)，同 identity 原地更新不创建新 id。`supersedeFact`/`mergeFacts`/`compressFactEvidence`：所有写操作产生 AuditEvent。`forgetFact`：**forget operation is owned and orchestrated by MemoryStore; marker creation and fact purge are performed within the MemoryStore operation**（注意：JSONL 是按顺序写的，并非数据库级 transaction；写入顺序固定为 createForgetMarker → persistFact → rejectCandidates → appendAudit，已尽量减少不一致窗口）。`createForgetMarker`：幂等，相同 type+subject 返回已有 marker（fingerprint = sha256(salt + lower(subject)).slice(0,16)）。`queryAudit`：never exposes value content（prevValue/newValue 字段不存在）。Candidate API：`appendCandidate` / `queryCandidates` / `promoteCandidate` / `rejectCandidate` / `expireCandidates`。**Episode API（Phase 5.1）**：`appendEpisode` / `queryEpisodes` / `getTodayEpisodes` / `getRecentEpisodes` / `pruneExpiredEpisodes`。**Privacy API（Phase 5.3）**：`isSubjectSuppressed(subject)` — subject-only ForgetMarker 抑制检查（不依赖 type），作为 ReflectionEngine 的 privacy gate。`isSuppressed(type, subject)` 保留为 type-scoped 检查。**配置**：`CARAPACE_MEMORY_DIR`（默认 `appRoot/data/memory`）、`CARAPACE_MEMORY_SALT`（**必须稳定**，否则 restart 后 fingerprint 不一致导致 ForgetMarker 失效）、`CARAPACE_MEMORY_MAX_ACTIVE_FACTS`、`CARAPACE_MEMORY_PROMOTE_THRESHOLD`。
- **EpisodeEngine**（services/episodeEngine.ts + plugins/episode-engine.ts，Phase 5.1）：**Short Memory 生成引擎**——监听 EventBus 事件和 WorldState 变化，生成 Episode 写入 MemoryStore。两类 Episode（确定性规则，无 LLM）：`message.burst`（同 sender 在 90s 内发送 ≥3 条消息，产生一条摘要 Episode，sourceEventIds 保留全部消息 id）和 `state.transition`（WorldState user.status 状态转换，如 away→active / sleeping→active，产生一条摘要 Episode，importance=high 当 sleeping→active/busy）。Burst 追踪：内存 Map（senderId → session），session 达到阈值后标记 done 防止重复生成；session 计数满后重置（下一个 burst 可重新计数）。`episodeEnginePlugin` 订阅 `carapace/event`（EventBus）和 `carapace/state_changed`（WorldState），挂载在 Runtime 之后。
- **全局短期记忆与 Working Memory 注入（2026-11-04）**：新增 `services/shortTermMemory.ts`、`plugins/short-term-memory.ts` 与 `types/short-term-memory.ts`。插件订阅 EventBus 的统一消息事件，在无 LLM 的情况下维护有上限、7 天 TTL 的近期事件、活跃话题、开放任务、状态提示和待关注事项；`im.message.sent` 不作为用户记忆输入。CognitionCore 每轮读取最多 5000 字符的短期记忆快照，并与当前 `channelSessionId` 的 ConversationStore 原文共同构建 Prompt。短期记忆只组织近期理解，不覆盖原始消息，也不替代 MemoryStore；ConversationStore 继续保存跨渠道隔离的原始会话，TaskState 继续保存任务过程。
- **system.info（Phase E，2026-09-14）**：新增只读系统环境 ActionHandler，直接注册到 ActionExecutor；通过 Node os/statfs API 返回 cpu/memory/disk/process/environment，参数复用 Decision.reason（可选 scope 数组），不执行 shell、不修改 WorldState；由 filesystem.readRoot 作为磁盘查询路径。
- **Dashboard Runtime 输入（2026-09-20）**：新增 `plugins/input-adapters/dashboard-adapter.ts`，将 `dashboard/message` 翻译为 `dashboard:message` CarapaceEvent；Dashboard HTTP 端点不再直接依赖 EventBus。新增 `dashboard-message` AttentionRule，Runtime 开启时由 CognitionCore 处理并通过 `carapace:dashboard-reply` 回 Dashboard SSE；legacy Runtime 关闭时保留原 Dashboard Agent 路径。Dashboard 消息不伪装为 Feishu，不新增 WorldState reducer。
- **Persona 解耦（2026-10-26）**：`resources/self-profile.md` 保持 Carapace 固定身份资料；`src/persona.ts` 仅承载语言表现、语气和表达风格，并通过 `CARAPACE_PERSONA_ID` 选择。`plugins/agent.ts` 与 `services/cognition-core.ts` 继续共享该语言表现入口；能力、Action、权限和输出协议仍由各自 Runtime prompt 区块负责。切换语言表现不修改身份或执行边界。
- **Frontend Runtime Presentation Contract（2026-09-20）**：`types/runtime-presentation.ts` 定义稳定的 `RuntimePresentationState` 与 `RuntimePresentationEvent`，只表达 Runtime 的可视状态和可表现事件，不暴露 reducer、AttentionRule、Scheduler 或 ActionHandler 内部模型。`plugins/dashboard.ts` 提供 `GET /api/runtime/state`、`GET /api/runtime/events`、`GET /api/runtime/stream`（SSE）和 `POST /api/runtime/commands`；不同视觉前端应只消费该契约和命令端点。该层为薄投影，不保存第二份 Runtime 状态、不参与 Agent 推导；现有内嵌 Dashboard 已迁移到该契约，旧 API 只为兼容和调试保留。
- **受控技能与有限 ReAct（D-REACT-01，2026-10-12）**：`SkillCatalog` 只检索已注册闭集技能，`SkillLoader` 只读取受控 `SKILL.md`；CognitionCore 将候选摘要/说明、JSON Action 意图和兼容 `/act` 解析接入同一条 `Decision → ActionExecutor` 链路。每次 cognition 最多 4 轮、2 分钟、同一 Action 2 次；ActionResult 只进入当前 WorkingMemory。`no_action` 是正式 Action，模型在判断无需回应时只输出 `/act:no_action:reason`，不得用“嗯/哦/收到”等占位回复。写操作确认闭环仍未开放。
- **Memory 与技能分类（D-ORG-01，2026-10-12 实现）**：`types/category.ts` 提供受控分类词表和 `uncategorized` 兼容；Memory 分类是可选元数据，不能改变 `(type, subject)` identity、forget fingerprint、审计或写入权威。Dashboard 通过 `/api/runtime/skills` 提供只读技能目录。
- **Windows-MCP 只读适配器（D-WIN-01）**：`services/windowsMcp.ts` 使用 Streamable HTTP/Bearer 连接，`plugins/windows-mcp-actions.ts` 仅注册 Screenshot、Snapshot、DisplayInventory、ControlStatus 四个只读 Action。客户端 allowlist、`readOnlyHint`、schema、超时和返回结构均校验失败即停止；图片只做当前请求摘要，不落盘、不写 Memory，适配器默认关闭。
- **ActionHandler（Phase 5.2）**（services/action.ts + plugins/action-executor.ts）：`memory.remember` 和 `memory.forget` 均经 `ActionExecution.arguments/reason` 解析后调用 `MemoryStore`；forget 操作由 MemoryStore own 和 orchestrate，禁止 handler 直接调用 `createForgetMarker`。两者注册到 `ActionExecutor.registry`，Cognition Action 与 deferred 兼容输入最终都汇入 `executeAction()`。
- **本地文档与 QQ 文件（2026-11-05）**：`document.read` 读取 `CARAPACE_FS_READ_ROOT` 内的 PDF/DOCX 文本，限制大小并返回截断标记；旧版 `.doc` 和扫描版 PDF 需转换/OCR。`qq.file.download` 只在 `CARAPACE_QQ_FILE_ACTION_ENABLED=1` 时注册，默认不进入模型 Action 清单；下载目录和大小由 `CARAPACE_QQ_FILE_DOWNLOAD_ROOT` / `CARAPACE_QQ_FILE_MAX_BYTES` 控制。QQ OneBot 信封保留附件引用，供后续下载判断使用。
- **ActionResult 来源与 no_action 边界（2026-10-13）**：`okResult`/`failResult` 以及 executor 兜底错误统一透传 `sourceEventId=Decision.eventId`，保证执行结果可追溯到原始事件。`carapace/action-result` 仍保留 no_action 结果供执行层观察，但 ActionExecutor 的 EventBus bridge 跳过 `action === 'no_action'`，不将无副作用终点伪装成需要 Cognition 继续处理的工具结果。
- **ReflectionEngine（Phase 5.3）**（services/reflectionEngine.ts + plugins/reflection-engine.ts）：**deterministic rule-based Reflection**——读取最近 Episode，运行确定性 pattern → 生成 MemoryCandidate → 检查 subject-only ForgetMarker privacy gate + user-explicit fact 冲突 → 在 confidence 阈值以上调用 `MemoryStore.promoteCandidate`。Rule A：同一 sender 在最近 30 条 Episode 中出现 ≥3 次 `message.burst` → candidate (type=`behavioral_pattern`, subject=sender, value=`high_burst_frequency`)。confidence 公式：count=3→0.70, count=4→0.75, count=5→0.80, count=6+→min(0.85+(count-6)*0.05, 0.95)。proposer ≠ mutator：ReflectionEngine 只调 MemoryStore API；**不**直接改 LongMemoryFact / JSONL。Privacy gate：`isSubjectSuppressed(subject)`（subject-only；忽略 type）— user forget 任何 type 的 fact 后，Reflection 不复活该 subject。User-explicit 冲突：若已存在 user-explicit active fact for `(type, subject)`，candidate 被 `rejectCandidate('user-explicit-fact-exists')`。

### 4.4 关键事件（ctx.emit / ctx.on）
| 事件 | 载荷 | 产生者 |
|------|------|--------|
| `feishu/message` | text/openId/chatId/messageId | feishu-channel |
| `feishu/image` | imageKey/chatId/messageId | feishu-channel |
| `info/record` | InfoRecord | info-agents（写档） |
| `carapace/event` | CarapaceEvent | EventBus |
| `carapace/state_changed` | WorldState | world-state-updater |
| `carapace/attention` | AttentionItem（含 `id`） | attention-engine |
| `carapace/cognition-request` | CognitiveRequest | cognitive-scheduler |
| `cognition/started` | sessionId, requestId | cognition-core |
| `cognition/completed` | sessionId, CognitionResult | cognition-core |
| `cognition/failed` | sessionId, error | cognition-core |
| `carapace/action-result` | ActionResult | action-executor |

---

## 5. 能力清单（app-cordis）

| 能力 | 实现 | 说明 |
|------|------|------|
| 飞书对话 | `plugins/agent.ts` | persona + 历史 → DeepSeek → sendToChat |
| 食物识别 | `agents/builtins/food-log.ts` + `plugins/food-image.ts` | 图片 → Qwen VL → food-log 档案 → 回复；R0 查档复用 |
| 直连图片上传 | `plugins/info-receiver.ts` POST /info/images | 快捷指令 Base64 直传，同步返回识别结果 |
| 外部记录上报 | `plugins/info-receiver.ts` POST /info/records | Bearer 鉴权 + namespace 白名单 |
| 事件流 | `services/eventBus.ts` + feishu-adapter | Runtime 输入 |
| 世界状态 | `services/worldState.ts` | 用户/设备/时间实时视图 |
| 注意力评估 | `services/attention.ts` | 纯规则 → dedup → throttle |
| 执行层（ActionExecution） | `services/action.ts` + `plugins/action-executor.ts` + `plugins/deferred-scheduler.ts` | ActionExecution → ActionResult（registry + builtin handlers + deferred store） |
| 认知调度（Phase A） | `services/cognitive-scheduler.ts` + `plugins/cognitive-scheduler-plugin.ts` | 订阅 `carapace/attention` → enqueue() → pendingAttentions → emit `carapace/cognition-request`；`cognition/completed` 后 evaluate() 处理 pending |
| 认知执行（Phase B + D-REACT-01 + 原生 Tool Calling） | `services/cognition-core.ts` + `plugins/cognition-core-plugin.ts` + `services/skillCatalog.ts` + `services/llm.ts` | 消费 `carapace/cognition-request` → CognitionSession + SkillCatalog/SkillLoader → bounded Action loop（总轮数 / 同 Action 上限均为 15，超限记 stop reason 并转纯文本回复）→ 原生 function calling（`llm.chat(messages, { tools })`，由 `llmDescription` + `parameters` 生成 tools）→ emit `cognition/completed/failed`；旧 JSON/`/act` 解析保留为回退；WorkingMemory ephemeral |
| 原生 Tool Calling（v0.10.0） | `services/llm.ts` + `types/action.ts` + `guide/branch/carapace-tool-calling-migration.md` | `ChatOptions` / `ChatTool` / `ChatToolCall` / `ChatResult`；结构化调用返回 `{ content, toolCalls, toolCallMode }`，旧 `chat(messages, signal): string` 签名保留兼容；后端返回「不支持 tools」时降级为 `toolCallMode='disabled'` 并回退自定义 JSON 协议 |
| 受控技能与分类 | `services/skillCatalog.ts` + `types/skill.ts` + `types/category.ts` + `plugins/dashboard.ts` | 闭集技能检索、受控说明加载、skill→Action 校验、Memory/Skill 分类和 `/api/runtime/skills` 只读目录；分类不授予权限 |
| Windows-MCP 只读观察 | `services/windowsMcp.ts` + `plugins/windows-mcp-actions.ts` + `modules/skills/windows-mcp/SKILL.md` | 默认关闭；固定四个 `windows.desktop.*` Action；Streamable HTTP/Bearer/双 allowlist/schema 校验；图片不落盘，失败 fail closed |
| 只读屏幕分析（screen.analyze，v0.10.0） | `services/screenAnalyzer.ts` + `types/screen.ts` + `plugins/windows-mcp-actions.ts` + `guide/branch/carapace-screen-analyze.md` | 默认关闭（`CARAPACE_SCREEN_ANALYZE_ENABLED=1`）；UI Automation 主路径 + 可选 VL 叠加路径（默认 `minicpm-v:latest`）；截图经 ImageMagick 内存缩放到 ≤2 MiB 后送视觉模型，不落盘；只返回元素/bounds/confidence，不点击不输入 |
| 受控文件系统（fs.*） | `services/filesystemActions.ts` + `guide/branch/filesystem/shared-filesystem-contract.md` | 7 个 Action（`fs.list/read/find/grep/mkdir/write/append`），只接受 `CARAPACE_FS_ALLOWED_PATHS` 授权根内绝对路径；写操作需确认；仅注册给可信认证 Dashboard 会话；错误码 `FS_AUTH_REQUIRED` / `FS_PATH_NOT_AUTHORIZED` / `FS_CONFIRMATION_REQUIRED` |
| 定时提醒（reminder.*，v0.10.0） | `services/reminderStore.ts` + `services/reminderActions.ts` + `plugins/scheduled-rule-registry.ts` | `reminder.create/list/cancel` 一次性文本提醒；JSONL 持久化 + 启动恢复；Scheduler tick 原子 claim（at-most-once，claim 后崩溃可能漏投）；Dashboard 走 CSRF 私有 endpoint，Feishu 发至创建时 direct chat；QQ 与周期提醒未开放 |
| LongMemory（Phase 5.0） | `services/memoryStore.ts` + `types/memory.ts` | JsonlMemoryStore：queryFacts/getFact/upsertFact/supersedeFact/mergeFacts/compressFactEvidence/forgetFact/forgetByQuery/createForgetMarker/queryForgetMarkers/queryAudit + Candidate API + Episode API；AuditEvent 无 prevValue/newValue（v1.1） |
| Episode（Phase 5.1） | `services/episodeEngine.ts` + `plugins/episode-engine.ts` | message.burst（90s 窗口 ≥3 条）+ state.transition（WorldState user.status 转换）；纯规则无 LLM；episodes.jsonl 持久化 |
| ActionHandler（Phase 5.2） | `services/action.ts` + `plugins/action-executor.ts` | memory.remember（Decision.reason → upsertFact）+ memory.forget（Decision.reason → forgetByQuery）；forget 操作由 MemoryStore own |
| ReflectionEngine（Phase 5.3） | `services/reflectionEngine.ts` + `plugins/reflection-engine.ts` | Episode → Candidate → LongMemory；deterministic rule only；subject-only ForgetMarker privacy gate；user-explicit 冲突保护 |
| 前端 Runtime API | `types/runtime-presentation.ts` + `plugins/dashboard.ts` | 稳定展示契约：`GET /api/runtime/state`、`GET /api/runtime/events`、`GET /api/runtime/stream`（SSE）和 `POST /api/runtime/commands`；供任意独立视觉前端消费，不泄漏内部 Runtime 模型 |
| 调试 / Legacy Dashboard | `plugins/dashboard.ts` | /dashboard HTML（主界面对话 + V2 无框 Runtime Dashboard：Current Focus / Information Sources / Memory Ocean / Event Stream；主题切换、实时活动流）+ 旧 `/api/status`、`/api/events`、`/api/world-state`、`/api/attention`、`/debug/publish-event`；保留兼容，不作为新前端契约 |

> Python 版能力（桌面控制、瑞幸点单、联网搜索、截图）已在 Python 版删除时一并移除；如需迁移为 InfoAgent，按 `guide/branch/info-agent/carapace-info-agent-framework.md` 的 InfoAgent 抽象接入。

---

## 6. 配置项（.env，键名来自 app-cordis/src/config.ts）

| 键 | 默认 | 用途 |
|----|------|------|
| DEEPSEEK_API_KEY / URL / MODEL | deepseek-v4-flash | 主 LLM（对话，dashscope 模式） |
| FEISHU_APP_ID / SECRET | — | 飞书机器人 |
| CARAPACE_LLM_BACKEND | dashscope | 主 LLM 后端：`dashscope`（云端 DeepSeek）\| `ollama`（本地）—— 见 §6.1 |
| OLLAMA_HOST / OLLAMA_LM_MODEL | localhost:11434 / qwythos:latest | 主 LLM 本地后端（仅 ollama 模式） |
| CARAPACE_VISION_BACKEND | dashscope | 视觉后端：`ollama`（本地）\| `dashscope`（云端） |
| QWEN_API_KEY / URL / QWEN_VL_MODEL | qwen3.7-plus | 云端视觉 |
| OLLAMA_HOST / OLLAMA_VL_MODEL | localhost:11434 / qwen3-vl:4b | 本地视觉 |
| CORDIS_HOST / CORDIS_PORT | 0.0.0.0:8100 | 服务监听 |
| CARAPACE_DRY_RUN | — | 1 = 只写日志不发飞书 |
| CARAPACE_HISTORY_TURNS | 10 | 每会话保留轮数 |
| INFO_RECORDS_DIR / IMAGES_DIR | app-cordis/data/records·images | 档案室 / 图片落盘 |
| INFO_RECEIVER_PORT | 8101 | 外部 Push 通道端口 |
| INFO_RECEIVER_TOKENS | 空 | JSON `{"<token>":["<namespace>"]}`；未配不启动 |
| CARAPACE_CHAT_BINDINGS | 空 | JSON `{"<chat_id>":"<agent>"}` 会话绑定路由（D-AGENT-15） |
| CARAPACE_RUNTIME_ENABLED | 0 | 1 = 启用 Runtime（**必须严格写 1**） |
| CARAPACE_RUNTIME_WINDOW | 200 | EventBus 滑动窗口 |
| CARAPACE_WORLD_STATE_ENABLED | 1 | WorldState 开关（=0 关闭） |
| CARAPACE_WORLD_STATE_REFRESH_MS | 60000 | time tick 间隔（away 推导） |
| CARAPACE_PC_ENABLED / CARAPACE_PC_REFRESH_MS | 0 / 60000 | PC adapter（mock） |
| CARAPACE_CALENDAR_ENABLED / CARAPACE_CALENDAR_REFRESH_MS | 0 / 120000 | Calendar adapter（mock） |
| CARAPACE_PHONE_ENABLED / CARAPACE_PHONE_REFRESH_MS | 0 / 300000 | Phone adapter（mock） |
| CARAPACE_SCHEDULER_ENABLED | 0 | Scheduler adapter（Phase 7.1A；纯 Time Producer） |
| CARAPACE_SCHEDULER_TICK_MS | 60000 | Scheduler tick 间隔 |
| CARAPACE_ATTENTION_ENABLED | 1 | Attention Engine（纯评估，安全默认） |
| CARAPACE_ACTION_ENABLED | 0 | Action Executor（Phase 4.B 执行层；默认禁用，启用前需明确注册 handler） |
| CARAPACE_WINDOWS_MCP_ENABLED | 0 | Windows-MCP 只读适配器（默认关闭） |
| CARAPACE_WINDOWS_MCP_ENDPOINT | 空 | Windows-MCP Streamable HTTP endpoint；只从本机私密配置注入 |
| CARAPACE_WINDOWS_MCP_TOKEN | 空 | Windows-MCP Bearer token；不进入日志、Memory 或 ActionResult |
| CARAPACE_WINDOWS_MCP_TIMEOUT_MS | 15000 | Windows-MCP 单次请求超时 |
| CARAPACE_WINDOWS_MCP_PROTOCOL_VERSION | 2025-06-18 | MCP initialize 使用的协议版本 |
| CARAPACE_SCREEN_ANALYZE_ENABLED / CARAPACE_SCREEN_VL_ENABLED | 0 / 1 | 只读屏幕分析及其视觉路径；变更后重启 Carapace |
| CARAPACE_SCREEN_VL_MODEL | 空 | 屏幕专用覆盖；Ollama 默认 `minicpm-v:latest`（需先拉取），DashScope 沿用 `QWEN_VL_MODEL`。不影响其他视觉功能。 |
| CARAPACE_REMINDERS_ENABLED / CARAPACE_REMINDERS_DIR | 1 / appRoot/data/reminders | 定时提醒（v0.10.0）；JSONL 状态目录，`0` 关闭 |
| CARAPACE_IMAGE_MAGICK_PATH | 空（默认 `magick.exe`） | screen.analyze 缩放截图的 ImageMagick 可执行路径；缩放后仍超 2 MiB 则拒绝 |
| CARAPACE_MEMORY_ENABLED | 1 | MemoryStore（Phase 5.0；默认启用） |
| CARAPACE_MEMORY_DIR | appRoot/data/memory | Memory JSONL 数据目录 |
| CARAPACE_MEMORY_SALT | CHANGE-ME-… | ForgetMarker fingerprint salt（**必须稳定**，建议 `openssl rand -hex 32` 生成） |
| CARAPACE_MEMORY_MAX_ACTIVE_FACTS | 100 | LongMemoryFact.active 检索结果上限 |
| CARAPACE_MEMORY_PROMOTE_THRESHOLD | 0.7 | Candidate confidence 晋升阈值 |

> 注意：`CARAPACE_*_ENABLED` 类必须严格写 `1`（`true`/`yes`/`on` 不生效）；.env 中行首 `#` 视为注释（曾有用户复制 .env.example 带 `#` 导致不生效的坑）。

### 6.1 CARAPACE_LLM_BACKEND 双选模式

主 LLM 文本对话后端二选一：

| 模式 | 配置键 | apiKey | baseUrl | 协议 |
|---|---|---|---|---|
| `dashscope`（默认，云端 DeepSeek） | `DEEPSEEK_API_KEY` / `DEEPSEEK_API_URL` / `DEEPSEEK_MODEL` | 必填 | `https://api.deepseek.com` | `Bearer ${apiKey}` |
| `ollama`（本地） | `OLLAMA_HOST` / `OLLAMA_LM_MODEL` | 留空 | `http://localhost:11434/v1` | 不发送 Authorization |

**协议**：两者都暴露 OpenAI Chat Completions 兼容端点 `${baseUrl}/chat/completions`，LlmClient 协议层零分支。

**baseUrl 统一语义**：`baseUrl` 始终是根地址（不含 `/chat/completions`）；后端细节由 `backend` 字段显式声明。不依赖 `localhost`/`127.0.0.1` 字符串嗅探。

**切换示例**（DeepSeek 余额不足时 fallback 到本地）：
```env
CARAPACE_LLM_BACKEND=ollama
OLLAMA_HOST=http://localhost:11434
OLLAMA_LM_MODEL=qwythos:latest
# 或：OLLAMA_LM_MODEL=hf.co/empero-ai/Qwythos-9B-v2-GGUF:Q4_K_M
```

启动日志首行确认后端生效：`[carapace-cordis] LLM backend=ollama model=qwythos:latest baseUrl=http://localhost:11434/v1`。

**首次响应延迟**：本地 qwythos 系约 13-40s（按 UniFlow 实测）；fetch 默认无超时，不会断。

---## 7. 技术栈

@deepseek-ai/cordis（4.x）+ TypeScript；DeepSeek（主 LLM）；Ollama qwen3-vl:4b / 阿里百炼（视觉）；飞书开放平台（webhook 自写通道）；Node.js ≥ 20。无 Python 依赖。

---

## 8. 当前状态

### 8.1 已完成
- **Phase 1（v0.1.0，2026-08-24）**：Cordis 骨架 + 飞书→AI 最小闭环
- **Phase 2 信息获取框架（v0.2.0→v0.4.0，2026-08-25）**：InfoAgent（CEO-员工-档案室）+ food-agent + 飞书图片闭环 + 会话绑定路由 + 本地视觉 + 直连图片上传
- **Phase 0+1（v0.5.0，2026-08-27）**：Persistent Context Runtime（EventBus + feishu-adapter + /api/events）
- **Phase 2 Runtime（v0.6.0，2026-08-27）**：WorldState（骨架 + time tick + 3 mock adapters + debug publisher）完整闭环，`git tag v0.6.0`
- **Phase 3.A（2026-08-27）**：Attention Engine 纯规则评估（5 条内置规则 + prevState 快照）
- **Phase 3.B（2026-08-27）**：dedup（去重）→ throttle（节流）→ rule-registry（规则注册表解耦，Engine 接受 AttentionRuleRegistry 注入）
- **Phase 3.B.rule-config（2026-08-27）**：AttentionRuleConfigLoader（JSON 严格白名单 `enabled`，未知 ruleId 抛错）
- **Phase 4.A（2026-08-27）**：Decision Engine 纯决策层（AttentionItem → Decision 1:1 映射；AttentionItem 新增 `id`；不执行 action）；R13 smoke 覆盖 5 条 action 映射 + priority/reason/eventId 透传 + 无副作用 + EventBus 集成
- **Phase 4.B（2026-08-27）**：Action Executor 执行层——ActionHandlerRegistry + 5 个 builtin handler（noop/remember/defer/notify-stub/act-stub）+ DeferredActionStore（仅 in-memory）+ carapace/action-result 事件；CARAPACE_ACTION_ENABLED 默认 false（**安全默认**）。R14 smoke 86 用例（85 + Phase 4.B Review 修复 dispose race）覆盖 5 个 action 行为 + registry 生命周期 + 真实 infoStore 写入 + pending store + EventBus 集成 + dispose + act 安全边界（禁止任意 shell）。
- **Phase 4.B Review（2026-08-27，commit 1b20710）**：修复 dispose race condition（plugin dispose 后 in-flight execute 完成时不应 emit / log）。新增 R14.10.2 反向验证：移除 disposed 闸门后失败，恢复后通过。
- **Phase 4.C（2026-08-27）**：Carapace 第一个真实 Action——NotifyHandler。EventBus.get(id) 按 eventId 反查原始 CarapaceEvent（O(n) 线性扫描，仅作用于 sliding window；找不到返回 undefined）；NotifyHandler 验证 decision.eventId / event.source==='feishu' / event.data.chatId；dryRun 复用现有 CarapaceConfig.dryRun；调用 FeishuClient.sendToChat 发送 `[Carapace] ${priority}\n${reason}\n\n源消息: ${text.slice(0,200)}`。**严格分层**：Decision / DecisionEngine 不感知 Feishu；NotifyHandler 是 Feishu-aware 的；FeishuEventData 用 type guard narrow（不使用 any）。R15 smoke 54 用例覆盖 EventBus.get / state-only / source 校验 / Feishu context / dryRun / 真实发送 / 失败处理 / EventBus 集成 / 决策追踪。
- **Phase 4.D（2026-08-27）**：DeferredActionStore scheduler——30s tick；user.status in {busy, sleeping} 时保留 pending；awake/away 时 consume pending + emit 'carapace/decision'（defer→no_action 翻译防循环；不调 defer handler 避免 re-defer 死循环）；scheduler 不修改 Decision/Attention/WorldState；不调 ActionHandler；不调 store.clear()（store 生命周期独立于 scheduler）；disposed=true 后 tick 短路。DeferredActionStore.consume(pendingId) 原子删除能力（同一 pendingId 只能被 consume 一次；consume 后从 store 消失）。R17 smoke 72 用例覆盖 busy/sleeping/awake/eligibility/consume/def→no_action 翻译/dispose race/store 生命周期/E2E plugin-level。
- **Phase 4.E（2026-08-27）**：Deferred Notification Aggregation——同 chatId 多条 pending 合并为单条 notify Decision（`groupPendingByChatId` / `createMergedDecision` / `composeMergedReason` 纯函数；merged.priority 取 group 最高；merged.reason = `你有 N 条待处理信息` + 每行 `- [source] priority: reason` + 超出 `MAX_MERGED_ITEMS=5` 时 `还有 X 条未展示`；ruleId=`deferred-merged`；merged 保留 first.eventId 供 NotifyHandler 反查 chatId）。单条 pending 保持原 Decision 语义；无 eventBus / 无法反查 chatId 的 entry 单独 emit（不误合并）；scheduler 不做 ruleId 去重（由 Attention 层负责）。R18 smoke 61 用例覆盖分组 / 文本格式 / priority 选择 / Decision 字段 / executeTick 合并路径 / E2E NotifyHandler 发送 / 循环防护。**未引入** ActionPlan / Decision metadata schema / 新 Action 类型 / Store API 变更。
- **Phase 5.1（2026-08-27）**：Episode Engine MVP——Short Memory 生成。`src/types/memory.ts`：新增 Episode 接口（id / category / kind / summary / ts / entities / sourceEventIds / importance / ttlDays / state）+ EpisodeQuery。`src/services/episodeEngine.ts`：`EpisodeEngine` 类 + `createEpisodeEngine` 工厂；纯规则（无 LLM）；Burst 检测（senderId session Map + 90s 窗口 + ≥3 触发）+ 状态转换摘要（transitionSummary + transitionImportance）。`src/plugins/episode-engine.ts`：`episodeEnginePlugin`；订阅 `carapace/event` + `carapace/state_changed`；返回 dispose 钩子。Episode 持久化：5 个 JSONL 文件（新增 episodes.jsonl）+ `appendEpisode`/`queryEpisodes`/`getTodayEpisodes`/`getRecentEpisodes`/`pruneExpiredEpisodes`；TTL 7 天自动 prune。`index.ts`：plugin 在 Runtime 之后装配。R20 smoke 45 用例覆盖 Episode CRUD + message.burst 生成/防重复 + state.transition 生成 + TTL prune + restart reload + today/recent/过滤查询。**未引入**：ReflectionService / MemoryCandidate 自动生成 / LongMemory promote / LLM 摘要。

- **Phase 5.2（2026-08-27）**：memory.remember / memory.forget ActionHandler。`src/services/action.ts`：新增 `createMemoryRememberHandler`（`Decision.reason` JSON → `upsertFact(source='user-explicit')`，upsert 语义同 Phase 5.0）和 `createMemoryForgetHandler`（`Decision.reason` JSON → `forgetByQuery`，forget operation 由 MemoryStore own and orchestrate；marker 创建与 fact purge 都在 MemoryStore 操作内完成；禁止 handler 直接调用 `createForgetMarker`）。**注意**：JSONL 不是数据库级 transaction，写入顺序固定为 `createForgetMarker → persistFact → rejectCandidates → appendAudit`，已尽量减少不一致窗口。`src/plugins/action-executor.ts`：注册两个 memory handler（依赖 `ctx.memory`）；`ctx.on('carapace/decision')` 事件流驱动。R21 smoke 51 用例（H1~H14）覆盖 remember 创建/upsert/ActionResult + forget 删除/ForgetMarker幂等/audit隐私/restart持久化/not-found/批量删除/subjectPrefix + 集成 Decision→Executor→handler。**旧 `remember` handler（Phase 4.B）保留不变**，写入 `infoStore`（decision-action/decision-remember），与 Phase 5.2 的 `memory.remember` 路径并存。**未引入**：Reflection / Episode→Candidate / Candidate→LongMemory 自动 promote / LLM。
- **Phase 5.3（2026-08-27）**：Reflection Engine MVP——Episode → Candidate → LongMemory。`src/services/reflectionEngine.ts`：`createReflectionEngine` 工厂 + `ReflectionEngine` 实例；纯规则无 LLM。Rule A（Repeated Entity Burst）：同一 sender 在最近 30 条 Episode 中出现 ≥3 次 `message.burst` → candidate (type=`behavioral_pattern`, subject=sender, value=`high_burst_frequency`)。confidence 公式：count=3→0.70, count=4→0.75, count=5→0.80, count=6+→min(0.85+(count-6)*0.05, 0.95)。privacy gate：`isSubjectSuppressed(subject)`（subject-only；忽略 type）—— user-explicit fact 被 forget 后，Reflection 不复活该 subject。User-explicit 冲突：若已存在 user-explicit active fact for `(type, subject)`，candidate 被 `rejectCandidate('user-explicit-fact-exists')`。dedup：queryCandidates 返回的 non-expired candidate 视为已处理。`src/services/memoryStore.ts`：新增 `queryCandidates(q)` + `isSubjectSuppressed(subject)` API。`src/types/memory.ts`：FactType 新增 `behavioral_pattern` / `state_pattern`。`src/plugins/reflection-engine.ts`：plugin；提供 `ctx.reflection` service；仅手动 reflect（`reflectNow()` / `reflectRecent(n)`）。`index.ts`：plugin 在 EpisodeEngine 之后装配。R22 smoke 58 用例（R1~R12）覆盖 1/3+ Episode 行为 + confidence 公式 + evidenceEpisodeIds + promote + expire + ForgetMarker suppression（subject-only）+ privacy regression（forget→Episode→Reflection 不复活）+ duplicate promote 安全 + user-explicit 冲突 + restart 持久化。**未引入**：LLM / Episode→Candidate 自动 scheduler / Memory→Attention/Decision/WorldState。

- **Phase 5.3.1（2026-08-27）**：D-AGENT-18 Memory Contract Hardening——三个 contract 缺口收口，不重做 Memory 架构。**①CandidateQuery 正式纳入 contract**：`CandidateQuery{state?, type?, subject?, limit?}` 含 `limit`（默认 100，上限 1000，按 createdAt 降序截断）；`guide/branch/memory/carapace-memory-design.md` §3.2 正式定义。**②isSubjectSuppressed 正式确认**：subject-level 抑制 API 与 type-scoped `isSuppressed(type, subject)` 并存；Reflection promotion 必须使用 subject-level；`guide/branch/memory/carapace-memory-design.md` §3.5 + §4.6 正式定义；`guide/mainline/decisions.md` D-AGENT-18 §18-02 正式落定。**③User-explicit protection 下沉到 MemoryStore**：`MemoryStore.promoteCandidate()` 内部强制 invariant——若 `isSubjectSuppressed(subject)` 为 true 或已存在 user-explicit active fact for `(type, subject)`，则 candidate 被拒绝（state=rejected）；任何 future 调用 `promoteCandidate()` 的 subsystem 自动受到保护；ReflectionEngine 层 guard 仅作 early-exit 优化。**④Rule A 定位收敛**：Rule A 仅用于验证 Reflection pipeline 的 deterministic candidate generation，不作为成熟行为推断，不扩展为 personality inference。`src/services/memoryStore.ts`：promoteCandidate 内部新增 subject-level suppression gate + user-explicit 冲突检查。`src/types/memory.ts`：CandidateQuery 新增 `limit` 字段。`guide/branch/memory/carapace-memory-design.md` 升级为 v1.2。`guide/mainline/decisions.md` 新增 D-AGENT-18。R23 smoke 44 用例（C1~C8）覆盖 queryCandidates(state/type/subject/limit) + subject-level suppression + forget subject→candidate type B→promote 被拒 + user-explicit fact→reflection candidate→MemoryStore.promoteCandidate 直接拒绝 + 绕过 ReflectionEngine guard 仍被 MemoryStore 拒绝 + 普通 reflection fact 正常 promote + restart 持久化 + 零回归。**未引入**：LLM / vector DB / embedding / new priority system / database abstraction / personality inference。

- **Phase 5.4.A（2026-08-27）**：MemoryAttentionAdapter 基础——Memory → Attention 的唯一桥接层（第一版 MVP）。`src/services/memoryAttentionAdapter.ts`：`createMemoryAttentionAdapter` 工厂 + `MemoryAttentionAdapter` 实例；轮询 MemoryStore 生成 `type='memory.insight'` 的 AttentionItems。`factToAttentionItem(fact)`：将 LongMemoryFact 映射为 AttentionItem；priority 从 confidence 计算（≥0.9=urgent, ≥0.8=high, ≥0.7=normal, else=low）；`action='remember_only'`；metadata 包含 `factId / memoryType / memorySource / confidence / createdAt / updatedAt`。去重：`seenFacts: Map<factId, updatedAt>`，同一 `updatedAt` 不重新生成。TopK 默认 5。`src/plugins/memory-attention-adapter.ts`：Cordis plugin；依赖 `ctx.memory`；通过 `ctx.emit('carapace/attention', item)` 注入事件流；`disposed` 闸门。配置键：`CARAPACE_MEMORY_ATTENTION_ENABLED`（默认 true）/ `CARAPACE_MEMORY_ATTENTION_POLL_INTERVAL_MS`（默认 60000）/ `CARAPACE_MEMORY_ATTENTION_TOP_K`（默认 5）。`src/config.ts`：`CarapaceMemoryConfig` 新增 `attentionEnabled` / `attentionPollIntervalMs` / `attentionTopK`。R24 smoke 36 用例（M1~M7）覆盖 active fact → AttentionItem 生成 / superseded 不生成 / forget 后不生成 / duplicate tick 去重 / confidence metadata 正确 / TopK 限制 / factToAttentionItem 单测。**未引入**：Memory type → AttentionItem action 映射（统一 remember_only）/ preference 直接触发 notify / 修改 EventBus / ReflectionEngine 参与。

- **Phase 5.4.B（2026-08-27）**：Memory Event Bridge——MemoryStore mutation event 驱动 MAA。`src/types/memory.ts`：`MemoryChangedEvent` 接口（`type: MemoryEventType` / `factId / subject / factType / timestamp / newFactId?`）+ `MemoryEventType` 枚举（`fact.created | fact.updated | fact.superseded | fact.merged | fact.forgotten`）+ `CarapaceMemoryConfig.eventEmitter` 可选注入。`src/services/memoryStore.ts`：4 个 mutation 函数均 emit 相应事件（`upsertFact` → created/updated；`supersedeFact` → created+superseded；`mergeFacts` → merged×n+updated；`forgetFact` → forgotten）。`src/index.ts`：MemoryStore 构造时传入 `eventEmitter: (e) => ctx.emit('memory_changed', e)`。`src/services/memoryAttentionAdapter.ts`：`onMemoryChanged(event)` 处理函数；invalidate 类型（superseded/merged/forgotten）直接删除 `seenFacts`；create/update 类型异步查询当前 fact 状态并 emit AttentionItem；`MemoryAttentionAdapter` 接口新增 `onMemoryChanged`。`src/plugins/memory-attention-adapter.ts`：`ctx.on('memory_changed', ...)` 订阅并转发给 adapter；dispose 时 unsubscribe。R25 smoke 39 用例（EB1~EB7）覆盖 event → AttentionItem 生成 / update 刷新 / forget 消失 / supersede 旧fact失效 / dedup 正确性 / merge 失效 / payload 完整性。**未引入**：Memory 直接产生 Action / 修改 AttentionEngine/DecisionEngine/WorldState / 新存储。

- **Phase 6.A（2026-09-06）**：CEO ContextAssembler——`src/types/context.ts` + `src/services/contextAssembler.ts` + **`src/plugins/context-assembler-provider.ts`**（v1.8.0 hotfix 后）。`ContextAssembler` 是 CEO 访问 Memory/InfoRecords 的唯一入口（不经 MemoryStore 直接查询）；`assemble(input, worldState, options?)` → `ContextAssemblyResult`（四维度 context + formatted summary）。Memory 查询：subject 精确匹配 → type 过滤 → 全局三优先级；Top-K=10（可配置）；per-fact value ≤ 80 字符（可配置）；R3 总计 ≤ 500 字符 budget；排序 confidence↓ then updatedAt↓。格式化：`[Memory:{type}] {subject}: {value} (confidence {confidence})`。`src/config.ts`：新增 `CarapaceContextAssemblerConfig` 接口 + `CarapaceConfig.contextAssembler`；环境变量 `CARAPACE_MEMORY_CONTEXT_ENABLED`（默认 1）/ `CARAPACE_MEMORY_CONTEXT_TOP_K`（默认 10）/ `CARAPACE_MEMORY_CONTEXT_PER_FACT_CHARS`（默认 80）/ `CARAPACE_MEMORY_CONTEXT_BUDGET_CHARS`（默认 500）/ `CARAPACE_MEMORY_CONTEXT_INFO_RECORDS_LIMIT`（默认 3）。`src/context.ts`：新增 `contextAssembler: ContextAssembler` 到 Context 接口声明。`src/index.ts`：**装配通过独立 plugin（context-assembler-provider）+ `inject=['memory','infoStore']` 让 Cordis DI 同步解析依赖**——Cordis v4 `ctx.plugin()` 是异步 Fiber 激活，顶层 `ctx.get('infoStore')` 抢时机拿不到；详见 v1.8.0 hotfix + `guide/mainline/decisions.md` D-AGENT-22（Cordis DI 边界：顶层禁用 Service Locator 抢时机模式，依赖解析必须走 plugin inject）。R26 smoke 38 用例（CA1~CA12）覆盖基本 assembly / 格式化 / budget / per-fact 截断 / Top-K / 空数据 / subject 过滤 / type 过滤 / budgetHit flag / disabled 模式 / 排序。**Phase 6.B MemoryCache 已实现**：`ContextAssembler` 局部缓存 `MemoryStore.queryFacts()` 原始结果，默认 TTL 300000ms，规范化完整 query key，`memory_changed` 全量失效，in-flight Promise 合并，generation 防迟到回填；`CARAPACE_MEMORY_CONTEXT_CACHE_ENABLED` / `CARAPACE_MEMORY_CONTEXT_CACHE_TTL_MS` 可配置。**未修改** AttentionEngine / DecisionEngine / WorldState / MemoryStore 事实语义。**380/380 smoke PASS（Phase 5.4.B 342 + Phase 6.A 38 + Phase 6.B 专项 11）**。

- **Phase 6.B（2026-09-06）**：CEO Context Integration——`src/plugins/agent.ts`：在 feishu/message + dashboard/message 两个入口处接入 `ctx.contextAssembler`，在 `persona + archive.context` 之后追加【长期记忆】区块。CEO context 构造路径（已确认在 `src/plugins/agent.ts` 第 109 行）：`personaPrompt() + archive.context + memoryContext`，其中 `memoryContext` = `ctx.contextAssembler.assemble(userInput, worldState)` 的 memoryFacts 格式化字符串拼接。`agent.inject` 扩展为 `['feishu', 'llm', 'sessions', 'infoAgents', 'infoStore', 'eventBus', 'worldState', 'contextAssembler']`。Memory disabled 或 contextAssembler 不可用时 graceful degradation：memoryContext 为空字符串，不影响主流程（CE3/CE4）。infoRecords 注入（R2）完全保留，向后兼容（CE5）。WorldState snapshot 通过 `ctx.worldState.getState()` 透传到 `assemble()`（CE9）。R27 smoke 29 用例（CE1~CE9）覆盖 assemble 格式化 / 空 facts / disabled / infoRecords 兼容 / summary 分层 / CEO prompt 格式 / confidence 排序 / worldState 透传。**未修改**：AttentionEngine / DecisionEngine / MemoryStore 核心语义 / 其他 Agent 行为。**409/409 smoke PASS（Phase 5.4.B 342 + Phase 6.A 38 + Phase 6.B 29）**。

- **Phase 6.C.1（2026-09-06）**：Memory Quality Layer 实现——Scoring Interface + L2 Source Conflict Resolution。`src/types/context.ts`：`ScoringFunction` 类型 + `ScoringPreset = 'confidence' | 'source-confidence'` + `getScoringFunction(preset)` + `scoreByConfidence` + `scoreBySourceConfidence`（user-explicit +0.2 bonus）。`ContextAssemblerConfig` 新增 `scoringPreset` 字段。`src/services/contextAssembler.ts`：`resolveL2SourceConflict()` 实现（按 type+subject 分组，user-explicit 优先），queryMemory 流程改为 query→L2 filter→scoring sort→format→budget cap。`ContextAssemblyResult` 新增 `sourceConflictsFiltered`。Config 新增 `CARAPACE_MEMORY_SCORING_PRESET`（默认 'confidence'）。**重要约束**：MemoryStore `upsertFact` 同 (type, subject) 第二次 upsert update-in-place（不保留两个 active facts），因此同组多 source 冲突无法在 active facts 中直接构造；L2 filter 逻辑已实现但此场景依赖 MemoryStore 未来支持。Q1~Q8 smoke 18 用例。**427/427 smoke PASS（Phase 6.C.1 18 + 之前 409）**。

- **Phase 6.C.2（2026-09-06）**：L3 Semantic Conflict Detection 实现 + Review 修复。`src/types/context.ts`：`SemanticConflict` 接口 + `detectSemanticConflicts()`（**修复后规则：同 subject + 同 type + ≥2 条 facts + formatted value 不同 = conflict candidate**；相同 formatted value 不是冲突）。`ContextAssemblyResult` 新增 `semanticConflicts: SemanticConflict[]`。`ContextAssemblerConfig` 新增 `detectSemanticConflict: boolean`（默认 false）。`contextAssembler.ts`：assemble 流程增加 semantic conflict detection（L2 filter 之后、scoring 之前）；`buildSummary` 增加 `## Memory Conflict Warnings` section 输出。Config 新增 `CARAPACE_MEMORY_CONFLICT_DETECT_SEMANTIC` 环境变量（默认 '0'）。**不自动过滤**，只标记 ⚠️。C1~C9 smoke 27 用例（含同 value 不冲突测试）。**重要约束**：MemoryStore `upsertFact` 同 (type, subject) 保留第一次 id 但用第二次的值覆盖，导致同组多 source 场景无法构造两个 active facts；`detectSemanticConflicts()` 逻辑已正确实现，依赖 MemoryStore 未来支持方可覆盖 same-subject+type 多 fact 场景。**454/454 smoke PASS（Phase 6.C.2 27 + 之前 427）**。

- **Phase 6.C.3（2026-09-06）**：MemoryUsageTracker 实现。`src/services/memoryUsageTracker.ts`：**新增** —— `createMemoryUsageTracker(config)` 返回 `MemoryUsageTracker` 接口；in-memory ring buffer（默认容量 100，可配置）；`record(record: MemoryUsageRecord)` 和 `getRecords()` API；`enabled=false` 时零开销。`src/services/contextAssembler.ts`：新增可选参数 `memoryUsageTracker?: MemoryUsageTracker`；`assemble()` 成功后记录 `MemoryUsageRecord`（**隐私保护：query 只记录长度，不记录内容**）。`MemoryUsageRecord`：timestamp / queryLength / returnedFactIds / conflictFilteredIds / semanticConflictCount / charsUsed / budgetHit / scoringPreset / semanticDetectionEnabled。**不写 JSONL / 不持久化 / 不进入 MemoryStore / 不产生 mutation**。U1~U10 smoke 31 用例。**485/485 smoke PASS（新增 31 + 之前 454）**。

- **Phase 6.C Closeout（2026-09-06）**：完整 Phase 6.C（6.C.1 + 6.C.2 + 6.C.3）正式完成。**485/485 smoke PASS；E1-E9 evaluation 77/81（4 项为设计约束）；无 P0/P1 问题。** D-AGENT-21 §21-07 新增 Phase 6.C implementation closeout，记录已验证 invariant / known limitations / architecture boundary。详见 `guide/mainline/decisions.md` D-AGENT-21 §21-07。

- **Phase 7.1A（GPT Review Phase 7.0）**：WorldState 架构重构——RuntimeAdapter 统一接口 + EventBus 唯一状态入口 + Scheduler 收敛为纯 Time Producer。**GPT Review 核心修正**：否决 `WorldStateExtensionAdapter.poll() → applyUpdate()` 模式；保持 EventBus 是唯一状态来源；WorldState 必须始终是 Pure Reducer + Snapshot。

- **Phase 7.1A Review 修正（2026-09-08）**：Scheduler Adapter 只 emit `scheduler:tick`；删除全部 4 个 scheduler reducers（`scheduler:tick` 等不产生持久状态变化）；删除 `scheduler:briefing:due/reflection:due/reminder:due` timer。

- **Phase 7.1B（2026-09-08）**：ScheduledRuleRegistry——最小主动行为闭环。`src/types/scheduled-rule.ts`：`ScheduledRule`/`ScheduledRuleContext`/`ScheduledRulePredicate`/`ScheduledBusinessEvent` 接口。`src/services/scheduledRuleRegistry.ts`：`createScheduledRuleRegistry()` + `ScheduledRuleRegistryService`。`src/plugins/scheduled-rule-registry.ts`：`scheduledRuleRegistry` Cordis plugin + `TEST_RULE_ALWAYS_TRIGGER`。**事件流向**：SchedulerAdapter → scheduler:tick → ScheduledRuleRegistry → predicate → EventBus.publish(businessEvent) → AttentionEngine。**26/26 smoke PASS**。

**Phase 7.1A Review 修正（Scheduler 收敛为纯 Time Producer）**：
- Scheduler Adapter **只** emit `scheduler:tick`（纯时间信号）
- 删除 `scheduler:briefing:due` / `scheduler:reflection:due` / `scheduler:reminder:due`（这些属于 ScheduledRuleRegistry，7.1B）
- 删除全部 4 个 scheduler reducers（`scheduler:tick` 等不产生持久状态变化）
- WorldStateUpdater 继续订阅全部事件，允许"无 reducer → 忽略"

**新增文件**：
- `src/types/runtime-adapter.ts`：`RuntimeAdapter` 接口（`{ start(), stop() }`）+ `RuntimeAdapterConfig`
- `src/plugins/input-adapters/scheduler-adapter.ts`：`createSchedulerAdapter()` + `schedulerAdapter()`；**仅 emit `scheduler:tick`**（纯 Time Producer）

**重构文件**：
- `src/plugins/input-adapters/pc-adapter.ts`：实现 `RuntimeAdapter` 接口
- `src/plugins/input-adapters/calendar-adapter.ts`：实现 `RuntimeAdapter` 接口
- `src/plugins/input-adapters/phone-adapter.ts`：实现 `RuntimeAdapter` 接口
- `src/types/event.ts`：新增 `scheduler` source + 事件类型（`scheduler:tick` / `scheduler:briefing:due` / `scheduler:reflection:due` / `scheduler:reminder:due`；为 7.1B 准备）
- `src/services/worldState.ts`：删除全部 scheduler reducers（Phase 7.1A Review）
- `src/config.ts`：`CarapaceSchedulerConfig` 简化为仅含 `enabled` + `tickMs`
- `src/index.ts`：RuntimeAdapters 统一生命周期管理 + shutdown 时调用 `stop()`

**架构图（Phase 7.1A）**：
```
RuntimeAdapter (Scheduler / Calendar / PC / Weather)
        ↓
EventBus.publish({source:'scheduler', type:'scheduler:tick', ...})
        ↓
WorldStateUpdater（Reducer 模式）
        ↓
WorldState（Pure Snapshot）
        ↓
AttentionEngine

注：scheduler:briefing:due / reflection:due / reminder:due 由 ScheduledRuleRegistry（7.1B）订阅 scheduler:tick 后决策触发
```

**两条必须保持的架构边界**：
1. **EventBus 是唯一状态入口**：WorldState 永远不主动 polling，只消费 Event 并计算 Snapshot
2. **RuntimeAdapter 统一接口**：`{ start(), stop() }`；所有数据源必须通过 EventBus 发射事件，不直接修改 WorldState

**为什么 Rule 不属于 Adapter**：
- Adapter 职责：**数据获取 + 格式化**（读取数据源 → 发射 Event）
- Rule 职责：**条件判断 + 决策**（订阅 Event → 判断是否触发 Action）
- 分离好处：Adapter 可复用（同一数据源可被不同 Rule 使用）；Rule 可组合（同一 Event 可触发多个 Rule）
- Scheduler 是"纯 Time Producer"，不承载业务逻辑；业务逻辑由 ScheduledRuleRegistry（7.1B）负责

**配置键（Phase 7.1A）**：
| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `CARAPACE_SCHEDULER_ENABLED` | 0 | Scheduler adapter 开关 |
| `CARAPACE_SCHEDULER_TICK_MS` | 60000 | tick 心跳间隔 |

**未修改**：Memory / Attention / Decision / Action / EpisodeEngine / ReflectionEngine（按 GPT Review 要求）。

- **Phase 7.1B（2026-09-08）**：ScheduledRuleRegistry——最小主动行为闭环（scheduler:tick → Rule predicate → briefing:due → AttentionEngine）。

**Phase 7.1B 设计目标**：
- 验证 `scheduler:tick → rule hit → business event` 闭环
- Registry 是"业务规则层"，不持有 timer（timer 在 SchedulerAdapter）
- businessEvent 通过 EventBus.publish() 发射，进入现有流水线：EventBus → WorldStateUpdater（无 reducer → 忽略）→ AttentionEngine
- 不直接调用 AttentionEngine / DecisionEngine / ActionExecutor

**新增文件**：
- `src/types/scheduled-rule.ts`：`ScheduledRule` / `ScheduledRuleContext` / `ScheduledRulePredicate` / `ScheduledBusinessEvent` 接口
- `src/services/scheduledRuleRegistry.ts`：`createScheduledRuleRegistry()` + `ScheduledRuleRegistryService` 接口
- `src/plugins/scheduled-rule-registry.ts`：`scheduledRuleRegistry` Cordis plugin + `TEST_RULE_ALWAYS_TRIGGER`（验证用）
- `src/rules/scheduled/briefing.ts`：`createBriefingIntervalRule()` —— 第一个 deterministic rule（基于 lastTriggeredAt 间隔判断）
- `src/rules/scheduled/reflection.ts`：`createReflectionIntervalRule()` —— 第二个 deterministic rule（API/语义与 BriefingIntervalRule 完全一致）
- `src/rules/scheduled/reminder.ts`：`createReminderIntervalRule()` —— 第三个 deterministic rule（API/语义与前两个完全一致）
- `scripts/smoke-scheduled-rule-registry.mjs`：26 个用例覆盖 R1-R7（全部通过）
- `scripts/smoke-briefing-rule.mjs`：14 个用例覆盖 R1-R4（全部通过）
- `scripts/smoke-reflection-rule.mjs`：14 个用例覆盖 R1-R4（全部通过）
- `scripts/smoke-reminder-rule.mjs`：19 个用例覆盖 R1-R5（含三 Rule 共存互不影响验证，全部通过）

**ScheduledRule API**：
```typescript
// 业务事件定义
interface ScheduledBusinessEvent {
  source: CarapaceEventSource        // e.g. 'scheduler'
  type: CarapaceEventType            // e.g. 'briefing:due'（不含 source 前缀）
  data?: Record<string, unknown> // payload
  priority?: number              // 默认 1
}

// predicate 上下文
interface ScheduledRuleContext {
  tick: CarapaceEvent                // 当前 scheduler:tick 事件
  lastTriggeredAt: number        // 上次触发时间戳（毫秒），0=从未触发
}

// predicate 类型
type ScheduledRulePredicate = (ctx: ScheduledRuleContext) => boolean

// 规则定义
interface ScheduledRule {
  readonly ruleId: string
  readonly predicate: ScheduledRulePredicate  // 判断是否触发
  readonly businessEvent: ScheduledBusinessEvent  // 命中时发射
}

// Registry API
interface ScheduledRuleRegistry {
  register(rule: ScheduledRule): void
  unregister(ruleId: string): boolean
  size(): number
  ruleIds(): string[]
}
```

**事件流向（Phase 7.1B）**：
```
SchedulerAdapter → scheduler:tick → ScheduledRuleRegistry
                                      ↓
                              predicate 判断
                                      ↓
                              EventBus.publish(businessEvent)
                                      ↓
                              WorldStateUpdater（无 reducer → 忽略）
                                      ↓
                              AttentionEngine（businessEvent 触发评估）
```

**第一版 test rule**：
- `test-rule-always-trigger`：predicate 始终返回 `true`，每 tick 都触发 `briefing:due`（source='scheduler', type='briefing:due'）
- 用于验证 `scheduler:tick → rule hit → briefing:due` 最小闭环

**第一个 deterministic rule**：
- `createBriefingIntervalRule(ruleId, briefingIntervalMs)`：基于 lastTriggeredAt 间隔判断
- `lastTriggeredAt === 0`（从未触发）→ 立即触发
- `elapsed >= briefingIntervalMs` → 触发
- `elapsed < briefingIntervalMs` → 不触发
- 不生成 briefing 内容，不调用 LLM，只判断"是否到触发时间"

**第二个 deterministic rule**：
- `createReflectionIntervalRule(ruleId, reflectionIntervalMs)`：API/语义与 BriefingIntervalRule 完全一致
- predicate 逻辑相同，businessEvent 为 `reflection:due`（source='scheduler', type='reflection:due'）
- 不生成 reflection 内容，不调用 ReflectionEngine，只判断"是否到反思时间"

**smoke 覆盖（26/26 + 14/14 + 14/14 + 19/19 = 73/73 PASS）**：
- R1：register / unregister / size / ruleIds 纯函数
- R2：predicate 命中 → emit business event
- R3：predicate 不命中 → 不 emit
- R4：多 rule 独立注册/评估
- R5：lastTriggeredAt 上下文正确
- R6：plugin 集成（scheduler:tick → evaluate → business event）
- R7：多个 tick 连续触发（3 tick → 3 business event）

**架构边界（Phase 7.1B）**：
1. Registry 不持有 timer（timer 在 SchedulerAdapter）
2. businessEvent 通过 EventBus 发射，不直接调用 AttentionEngine
3. predicate 异常被 try/catch 捕获，不崩进程
4. Rule 注销同步清理 lastTriggeredAt

**未实现（Phase 7.1B 范围外）**：
- Morning Briefing / Reflection / Reminder 等具体业务规则
- LLM-based scheduling
- External Services Gateway

---

## Phase 7.1 Architecture Freeze Review Report（2026-09-08）

### 架构边界确认

| 边界 | 状态 | 验证 |
|------|------|------|
| **EventBus 单一事件入口** | ✅ 确认 | 所有 Adapter 仅通过 `bus.publish()` 发射事件；`applyUpdate` 仅由 `world-state-updater.ts` 内部调用 |
| **WorldState 纯 Reducer** | ✅ 确认 | 无 polling / 无外部 `applyUpdate` 调用；所有写路径通过 `EventBus.subscribe` → `applyReducers` |
| **SchedulerAdapter 纯 Time Producer** | ✅ 确认 | 仅 `bus.publish({ type: 'scheduler:tick' })`，无业务逻辑 |
| **ScheduledRuleRegistry 无 timer** | ✅ 确认 | 仅订阅 `scheduler:tick`，`evaluate` 在内存中计算间隔 |
| **Rule 无副作用** | ✅ 确认 | `briefing/reflection/reminder` rules 仅调用 `bus.publish()`，不调用 Attention / Decision / Action |
| **Memory 单一职责** | ✅ 确认 | `MemoryStore` 是唯一长期记忆源；`ContextAssembler` 只读；`MemoryAttentionAdapter` 是唯一 Memory→Attention 路径 |

### 隐藏耦合检查

| 检查项 | 结果 |
|--------|------|
| Scheduler 依赖 Attention | ✅ 无 |
| Rule 依赖 Decision / Action | ✅ 无 |
| Attention 依赖具体业务 Rule | ✅ 无 |
| WorldState 被非 EventBus 路径修改 | ✅ 无 |
| Plugin 生命周期资源泄漏 | ✅ 无（所有 plugin 在 dispose 时 unsubscribe / clearInterval） |
| `scheduledRuleRegistry` 未注册到 `index.ts` | ⚠️ **已修复**——新增注册到 `index.ts`（Runtime enabled 时自动加载） |

### Review 修复的问题

| 问题 | 类型 | 处理 |
|------|------|------|
| `index.ts` 第 96-97 行 `imageRouter` 重复注册 | **真 bug**（复制粘贴错误） | 已删除重复行 |
| `scheduledRuleRegistry` plugin 未注册到 `index.ts` | **架构缺口**（Phase 7.1B smoke 通过但生产不加载） | 已添加 `ctx.plugin(scheduledRuleRegistry)` |

### 当前 Runtime 数据流

```
外部信号（飞书/传感器/手动）
    ↓
EventBus.publish()
    ↓
┌──────────────────────────────────────┐
│ WorldStateUpdater（Reducer 模式）      │
│  - feishu:message → user.lastSeenAt │
│  - 其他事件 → 无 reducer → 忽略      │
└──────────────────────────────────────┘
    ↓
WorldState（Pure Snapshot）
    ↓
AttentionEngine（全量事件订阅）
    ↓
DecisionEngine（订阅 carapace/attention）
    ↓
ActionExecutor（订阅 carapace/decision；默认 disabled）
```

### Scheduler 数据流

```
SchedulerAdapter（setInterval）
    ↓
EventBus.publish({ type: 'scheduler:tick' })
    ↓
ScheduledRuleRegistry（订阅 scheduler:tick）
    ↓
createBriefingIntervalRule / createReflectionIntervalRule / createReminderIntervalRule
    ↓
EventBus.publish({ type: 'briefing:due' / 'reflection:due' / 'reminder:due' })
    ↓
WorldStateUpdater（无 reducer → 忽略）
    ↓
AttentionEngine（business event 进入评估）
```

### 当前已支持能力

| 能力 | 状态 |
|------|------|
| RuntimeAdapter 统一接口（`{ start(), stop() }`） | ✅ |
| EventBus 单一事件入口 | ✅ |
| WorldState 纯 Reducer + Snapshot | ✅ |
| SchedulerAdapter 纯 Time Producer（`scheduler:tick`） | ✅ |
| ScheduledRuleRegistry（规则层） | ✅ |
| BriefingIntervalRule（deterministic，interval 判断） | ✅ |
| ReflectionIntervalRule（deterministic，interval 判断） | ✅ |
| ReminderIntervalRule（deterministic，interval 判断） | ✅ |
| 多 Rule 共存（互不影响，独立 lastTriggeredAt） | ✅ |

### Phase 7.1 正式关闭状态

- **Phase 7.1A**：RuntimeAdapter + SchedulerAdapter + WorldState 边界 ✅
- **Phase 7.1B**：ScheduledRuleRegistry + 3 个 deterministic Rules ✅

### 推荐下一阶段方向

1. **Phase 7.2：Rule 注册系统**——当前 rules 由 smoke test 手动 `registry.register()`，生产需要配置驱动的注册机制（`CARAPACE_SCHEDULER_BRIEFING_INTERVAL_MS` 等环境变量）
2. **Phase 7.3：Morning Briefing 业务闭环**——`briefing:due` → Decision → Action → Feishu 推送（不修改现有架构，只注册新 rule）
3. **Phase 7.4：Reflection / Reminder 业务闭环**（同 7.3 模式）

### 不进入 Phase 7.2 的边界（Architecture Freeze）

以下功能在 Phase 7.1 架构完全冻结后作为独立业务层叠加，不修改 Runtime 基础架构：

- Morning Briefing 完整业务逻辑
- ReflectionEngine 调度
- Reminder 系统
- Calendar / Weather 集成
- Session Persistence
- Vector DB / Tool Calling
- External Services Gateway

#### Phase 6 Memory 架构边界（Phase 6.C 完成后快照）

```
写入路径：
  ReflectionEngine → MemoryStore.promoteCandidate()
  remember action → MemoryStore.upsertFact()（user-explicit source）
  forget action → MemoryStore.forgetFact() + ForgetMarker

读取路径（CEO）：
  MemoryStore.queryFacts({state:'active'})
      ↓
  ContextAssembler（query → L2 filter → L3 detection → scoring → format → budget cap）
      ↓
  CEO Context（memoryFacts[] + semanticConflicts[] + summary string）

Memory → Attention（唯一路径）：
  MemoryStore
      ↓
  MemoryAttentionAdapter（polling）
      ↓
  AttentionItem → EventBus → AttentionEngine → DecisionEngine → ActionExecutor
```

**关键 invariant（Phase 6.C 验证保证）**：
1. **Forget safety**：forget 后 fact 不出现在 `queryFacts({state:'active'})` 和 ContextAssembler output
2. **MemoryStore authority**：LongMemoryFact 唯一来源是 MemoryStore，ContextAssembler 只读
3. **L2/L3 隔离**：冲突处理在 ContextAssembler，不修改 MemoryStore，不产生 mutation
4. **Scoring deterministic**：相同输入产生相同输出
5. **Privacy**：MemoryUsageTracker 只记录 `queryLength: number`，不记录文本
6. **Budget enforcement**：`charsUsed <= memoryBudgetChars`，`perFactChars` 限制每条长度
7. **Graceful degradation**：memory disabled 时 `memoryFacts=[]`，不影响其他 context 维度

**Known Limitation（MemoryStore contract）**：
- `upsertFact` 同 (type, subject) 保留第一次 source（不可变）
- 同 (type, subject) 第二次 upsert 保留第一次 id，更新 value/confidence
- 因此无法在 active facts 中保留"同 subject+type + 不同 source 两个 facts"
- L2/L3 逻辑正确，依赖 MemoryStore 未来支持方可覆盖上述场景

- **v1.8.0 hotfix（2026-09-08）**：ContextAssembler 插件激活顺序修复。**根因**：Cordis v4 `ctx.plugin()` 是**异步 Fiber 激活**——顶层 `ctx.plugin(infoAgents, config)` 紧跟 `ctx.get('infoStore')` 时，infoStore 仍是 undefined（fiber 还没跑完），ContextAssembler 永远跳过 → `agent.inject['contextAssembler']` 缺失 → agent INACTIVE → `ctx.on('feishu/message', ...)` 从未注册 → 飞书不回。**修复**：新建独立 plugin `src/plugins/context-assembler-provider.ts`，`inject=['memory','infoStore']`，plugin 体内同步 `ctx.provide('contextAssembler', ...)`，依赖由 Cordis DI 在 fiber 激活时保证就绪；同时补 index.ts L195/L198/L201 三处 plugin 调用漏传 `config`（v0.6.4 漏传 bug，并行 fix）。**架构边界冻结（详见 `guide/mainline/decisions.md` D-AGENT-22）**：顶层禁用 `ctx.get()` 抢 Service Locator 模式，依赖解析必须走 plugin inject。`tsc --noEmit` 通过；dist 启动日志确认 `Phase 6.A ContextAssembler 已启用`。**AGENT.md 已同步**。

### 8.2 待办（TODO.md）
- **T3（已实现，v0.9.4）**：EventBus 按事件类型采用 24h / 6h / 1h Tier TTL，并在容量满时优先淘汰低保留级别事件；详见 `TODO.md`。
- **T-Time（部分实现）**：一次性提醒 CRUD、JSONL 重启恢复、owner/session 绑定与私有/定向投递已实现；QQ/周期任务未开放，claim 后投递不保证 exactly-once。详见 `TODO.md`。
- **D-WIN-01（2026-10-08，只读适配器已落地）**：Windows-MCP 只读桌面观察接入。Carapace 通过受保护 Streamable HTTP 连接，固定开放 Screenshot / Snapshot / DisplayInventory / ControlStatus，系统命令、文件、注册表、进程和键鼠工具均禁用；默认关闭，live endpoint 需用户环境验证。详细规格见 `modules/skills/windows-mcp/SKILL.md` 与 `guide/mainline/decisions.md` D-WIN-01。
- **D-ORG-01（2026-10-08，基础阶段已落地）**：Memory 与技能按“领域 / 子领域 / 功能”浏览检索；SkillCatalog 与 MemoryFact 分类过滤已实现，旧 Memory 兼容 `uncategorized`，不改变 Memory identity/mutation authority 或 ActionExecutor 边界。详细方法与验收标准见 `guide/mainline/decisions.md` D-ORG-01 和 `TODO.md`。
- **Phase 6 设计稿（2026-08-27）**：Memory-aware CEO Context——`guide/branch/memory/carapace-memory-consumption-design.md` §12 + D-AGENT-20。CEO Context 四元组：input / worldState / info / memory；R3 层注入 memoryFacts，按 subject 匹配 → type 过滤 → 全局查询三优先级；Top-K=10，字符限制每条 ≤ 80 / R3 总计 ≤ 500；Token 预算 500 token 固定配额。**Phase 6.A（ContextAssembler）已实现（见 Phase 6.A 条目）**。**Phase 6.B：MemoryCache（TTL 5 分钟，`memory_changed` 事件失效）未实现**。
- **Phase 4.F**：ActionPlan 拆分（payload / channel / target）；真实 act handler（最小权限 + 白名单校验）；支持 bark / 邮件等其他通知渠道（NotifyHandler 按 event.source 分支扩展）；urgency=2 推送门控
- 迁移 search_web / capture_screenshot / analyze_image 为 InfoAgent（Pull）
- 会话持久化（jsonl）；独立飞书 bot 的 app_id 路由（远期）
- 飞书事件订阅加密模式支持（技术债）

### 8.3 关键架构约束（Phase 3.A + Phase 4.A + Phase 4.B + Phase 4.D + Phase 4.E + Phase 5.0 确定，Attention/Decision/Action/Memory 必读）
- **Attention Rule predicate 判断"事件发生前状态"必须用 `prevState`**；`state` 是事件处理后（reducer 已应用）的世界。
- 错误示范：`predicate: ({ state }) => state.user.status === 'away'`（reducer 改 awake 后永远不触发）；正确：`predicate: ({ prevState }) => prevState?.user.status === 'away'`。
- `prevState` 在 state-only 触发时为 `undefined`；event 触发时由 `ws.getPrevState()` 提供。
- 三层职责分离：Engine（是什么）→ Dedup（多不多）→ Throttle（该不该打扰）；throttle 仅限 notify_immediately + act，remember_only/ignore/wait_until_available 直通。
- **AttentionRuleRegistry（Phase 3.B.rule-registry）**：Engine 与规则**解耦**。AttentionRuleRegistry 接口：`register / unregister / getRules / getAllRules / setEnabled / isEnabled / size / clear`。`getRules()` 仅返回启用规则（按注册顺序）；同 id 重复 register 覆盖并保留原位置（热更新）。`createAttentionEngine(registry?)` 不传参使用 `getDefaultRegistry()`（当前包含 8 条内置规则）。向后兼容：`registerRule / clearRules / ruleRegistrySize` 委托 defaultRegistry。
- **AttentionRuleConfigLoader（Phase 3.B.rule-config）**：JSON 配置加载器，**只表达 enabled 状态**，不创建 predicate/expression（防 DSL 倾向）。`{rules: {ruleId: {enabled: bool}}}` 格式；**严格白名单**只解析 `enabled` 字段；未知字段（predicate / expression 等）直接报错（fail-fast）。`unknown ruleId` 抛错（防静默错误）。Loader 接受 registry 参数，**不污染** `getDefaultRegistry()`。**仅支持 JSON**（项目无 YAML 依赖；YAML 为后续扩展）。**禁止**：DSL / 表达式 / JavaScript 注入 / LLM rule generation / 持久化 / 动态加载内置规则（这些必须由 TypeScript 代码 register）。`createRuleConfigLoader()` 工厂返回 `{ parse(jsonText), load(config, registry) }`。R12 smoke 覆盖空配置 / disable / re-enable / 未知 id / JSON 错误 / 结构错误 / 拒绝未知字段 / 独立 Registry / 默认 Registry 兼容性。
- **AttentionItem.id（Phase 4.A 引入）**：每个 AttentionItem 生成时分配 `randomUUID()`；用于 Decision `attentionId` back-trace；不影响 Phase 3 测试（R8/R9/R10/R11/R12 零改动）。
- **DecisionEngine（Phase 4.A 纯决策层）**：严格分层不重新判断 Attention 规则；输入 AttentionItem → 输出 Decision（1:1 映射）；`decide()` / `decideMany()` 是**纯函数**，无 IO / 无 service 调用 / 无副作用 / 不发飞书 / 不写 infoStore / 不调 LLM / 不执行 shell。Action 映射：`notify_immediately→notify`、`remember_only→remember`、`wait_until_available→defer`、`act→act`、`ignore→no_action`；未知 AttentionAction 透传原值（fail-soft）。透传字段：priority / reason / eventId / source / ruleId。不重排 priority / 不排序 / 不持久化。`createDecisionEngine()` 工厂返回 `{ decide, decideMany }`。
- **DecisionEnginePlugin（Phase 4.A Cordis integration）**：订阅 `ctx.on('carapace/attention')` → `engine.decide(item)` → `ctx.emit('carapace/decision')`。**不阻塞**原始 Attention publisher（ctx.on 是 listener；不影响 emit）；listener try/catch（handler 异常不崩其他 listener）；无 inject 依赖（DecisionEngine 是纯函数）。挂载顺序：**必须在 AttentionEngine 之后**（依赖 `carapace/attention` emit；index.ts 已按顺序装配）。
- **ActionExecutor（Phase 4.B 执行层）**：严格分层不重新评估 Decision / Attention / WorldState；输入 Decision → 输出 ActionResult（1:1）。`execute(decision)` 是异步（Promise）但**严格不抛异常给 caller**：handler 异常被内部 catch 转化为 success=false ActionResult。ActionHandlerRegistry 接口：`register / unregister / get / list / size / clear`；同 action 重复 register 覆盖（Last-Write-Wins）。**关键安全约束**：act handler 默认 stub（`act-stub`），禁止任意 shell / JS / 插件调用；未配置 handler 时 success=false + 明确 error；不提供 fake shell executor。`createActionExecutor({ registry?, deferredStore? })` 工厂返回 `{ execute, registry, deferredStore }`。DeferredActionStore 接口：`enqueue / get / list / size / clear / consume`；Phase 4.D 新增 `consume(pendingId): boolean` 原子删除能力。
- **deferredScheduler（Phase 4.D 调度层）**：新建 Cordis plugin（`plugins/deferred-scheduler.ts`）。30s tick 一次（硬编码；不暴露配置键）。挂载顺序：必须在 actionExecutor 之后（依赖 `ctx.actionExecutor.deferredStore`）。Tick 流程：读 `ctx.worldState.getState().user.status` → 若 `busy` 或 `sleeping` 则跳过 → 否则遍历 `store.list()` → 对每个 entry 先 `store.consume(pendingId)` 再 emit 'carapace/decision'。**关键约束**：scheduler **不直接调 ActionHandler**；**不调 DecisionEngine.decideMany**（store 中只有 Decision，无 AttentionItem 无法重新评估）；**不调 store.clear()**（store 生命周期独立于 scheduler）。`executeTick(store, worldState, emit, isDisposed)` 是 module-level 纯函数（独立可测）。disposed=true 后 tick 短路（Phase 4.B Review dispose race 防护模式）。
- **defer→no_action 翻译（防循环）**：scheduler 消费 defer pending 时，将 `decision.action` 从 `'defer'` 改为 `'no_action'` 再 emit。理由：defer handler 接收 action='defer' 的 Decision 会再次入队，形成 scheduler → defer → scheduler 死循环；翻译为 no_action 后走 noopHandler.execute（noop；不入队），循环彻底断裂。这是 Phase 4.D 第一版对"合并通知"语义的设计空白占位——真正的合并通知留待 Phase 4.E。
- **ActionExecutorPlugin（Phase 4.B + Phase 4.C Cordis integration）**：订阅 `ctx.on('carapace/decision')` → `executor.execute(decision)` → `ctx.emit('carapace/action-result')`。**不阻塞**原始 Decision publisher（ctx.on 是 listener；不影响 emit）；listener try/catch + Promise.catch 双重兜底（即使 handler 抛错也不崩服务）；**disposed 闸门**（Phase 4.B Review）：plugin dispose 后 in-flight execute 完成时不再 emit / 不再 logger.warn。`ctx.actionExecutor` service 暴露 executor。remember handler 通过 `ctx.get('infoStore')` 软注入（infoAgents plugin 未挂载时跳过 remember handler 注册，其他 handler 不受影响）。notify handler 通过 `ctx.get('feishu') + ctx.get('eventBus')` 软注入（任一缺失则保留 notify-stub）。挂载顺序：**必须在 DecisionEngine 之后**（依赖 `carapace/decision` emit；index.ts 已按顺序装配）。
- **EventBus.get(id)**（Phase 4.C 最小增量）：按 id 反查 sliding window 中的事件（O(n) 线性扫描；找不到返回 undefined）。仅作用于现有 sliding window（不改 windowSize；不持久化；超 windowSize 的最老事件已被丢弃 → 返回 undefined）。**不**把 EventBus 改造成永久事件数据库。
- **NotifyHandler（Phase 4.C Carapace 第一个真实 Action）**：Feishu-aware（持有 FeishuClient 依赖）；Decision / Attention / DecisionEngine 不感知 Feishu。输入 Decision → 顺序判断：eventId undefined / eventBus.get 找不到 / source !== 'feishu' / FeishuEventData type guard 失败 → 全部 success=false + 明确 error（绝不伪装成功）。dryRun=true → 仅日志不发送；dryRun=false → feishu.sendToChat。文本格式：`[Carapace] ${priority}\n${reason}\n\n源消息: ${text.slice(0,200)}`（第一版最小化；不引入模板系统 / 卡片 DSL / i18n / LLM 生成）。`createNotifyHandler({ feishu, eventBus, dryRun, logger? })` 工厂。
- **CARAPACE_ACTION_ENABLED 默认 false**（用户决策：act handler 暂无显式注册时不应执行任何副作用；启用前应明确注册 handler）。
- **MemoryStore 是 LongMemory 的唯一 mutation authority（Phase 5.0）**：Reflection 永远不直接修改 JSONL 或 in-memory LongMemoryFact 对象；所有写必须经过 MemoryStore API。`upsertFact` identity = (type, subject)，同 identity 原地更新保持原 id。`forgetFact` **owned by MemoryStore**：forget operation 是 MemoryStore 内部编排，marker 创建与 fact purge 在 MemoryStore 操作内按固定顺序完成（JSONL 非数据库 transaction；写入顺序已尽量减少不一致窗口）。
- **ForgetMarker fingerprint salt 必须稳定**：`CARAPACE_MEMORY_SALT` 必须跨进程重启保持不变；随机 salt 导致 restart 后 fingerprint 不一致，ForgetMarker 无法 suppress 新事实。
- **AuditEvent 不保存 prevValue / newValue（v1.1）**：仅通过 `changedFields[]` 表达字段变化；`forgotten` kind 的 `changedFields = undefined`。
- **memory.remember / memory.forget ActionHandler**：Phase 5.2 才实现；当前 `createRememberHandler` 写的是 `infoStore`（Phase 4.B），与 D-AGENT-16-03 四态 decision 的 remember_only 存在历史冲突（见 `guide/branch/memory/carapace-memory-design.md` v1.1 §10.2-A），Phase 5.0 不修改现有 handler。

---

## 9. 文档地图（新会话按需取用）

| 文档 | 内容 | 何时读 |
|------|------|--------|
| **根 `AGENTS.md`** | 工作区指令：角色分工、`[ORCA-TASK]` 协作协议、硬规则、文档路由（宿主自动注入，全链 32 KB 上限） | 每次会话自动加载，不需要手动读 |
| `guide/roles/*.md` | 三个角色会话（产品 / 开发 / 善后）的职责边界、检查单与调用形状 | 角色确定后必读自己的那一份 |
| **本文档 AGENT.md** | 当前状态全貌 | 每次会话必读 |
| `guide/README.md` | guide/ 分类导航（vision/mainline/branch） | 找具体设计文档时 |
| `guide/mainline/carapace-phases.md` | **主线阶段清单（Phase 1–9）** | 了解主线进度与下一步时 |
| `guide/vision/carapace-final-target.md` | Carapace 设计愿景与最终目标 | 理解长期方向时 |
| `guide/mainline/decisions.md` | D-* 架构决议（D-VER 版本规则仍有效；D-AGENT-* InfoAgent 决议） | 改架构/加机制前必读 |
| `guide/mainline/carapace-final-runtime-architecture.md` | 最终运行时边界 | 改 Runtime 链路时 |
| `guide/branch/info-agent/carapace-info-agent-framework.md` | InfoAgent 框架设计（v0.2，CEO-员工-档案室，D-AGENT-01~12；核心抽象已实现） | 接信息源/改 agents 时 |
| `guide/branch/info-agent/carapace-iphone-channel.md` | iPhone 数据通道调研（三通道/D-AGENT-13） | 接手机数据时 |
| `dev-log.md` | 版本历史 v1.0→v0.6.0+Phase 3 | 查"为什么这么改"时 |
| `README.md` | 对外概述（当前主线 app-cordis） | 对外介绍时 |
| `TODO.md` | 待办清单（主线 Phase 9 + 支线 T1-T8 优先级） | 规划下一步时 |

深读优先级（改代码前）：`app-cordis/src/index.ts` → `src/config.ts` → `src/context.ts` → 对应 plugin/service。

---

## 10. 常见陷阱（历史踩坑）

1. **cordis fork 日志级别**：exporter `levels.default` 是导出阈值上限（level ≤ 阈值才导出：ERROR=0/INFO=1/WARN=2/DEBUG=3）；`default:1` 会吞掉全部 WARN——日志"消失"先查 exporter levels，勿怀疑事件总线
2. **cordis 插件 inject 门控**：插件用 ctx 服务必须声明 `plugin.inject`，否则激活即崩；async 监听器必须 try/catch（reject → unhandledRejection 崩进程）
3. **飞书消息图片下载接口**：消息里收到的图片必须走 `im/v1/messages/{id}/resources/{key}?type=image`（消息资源接口）；`im/v1/images/{key}` 是上传场景接口，对消息图返回 234001
4. **reasoning 视觉模型 max_tokens 截断**：本地 qwen3-vl 对长 prompt 大量 thinking，max_tokens 太小（400）会 content 为空；`max_tokens` 3000 + 空响应重试 3 次
5. **Ollama 大图 400**：vision.ts 用 Ollama 原生 `/api/chat` + `num_ctx=16384` 修复
6. **群聊必须 @ 机器人**（飞书平台规则，无免 @ 开关）：p2p 免 @；群聊用独立 bot 或工位路由
7. **`.env` 行首 `#` 是注释**：复制 .env.example 时去掉 `#` 前缀；`CARAPACE_RUNTIME_ENABLED` 必须写 `1`（true/yes/on 不生效）
8. **Windows 沙箱环境**：node/npm 在 `D:\node`（不在 PATH）；npm 缓存须指工作区（`--cache .npm-cache`）；esbuild/tsx 子进程被拦 → 用 tsc build + node 直跑；浏览器访问用 127.0.0.1（IPv6 坑）
9. **noUncheckedIndexedAccess（tsconfig）**：数组/索引访问必须处理 undefined（`results[i] ?? fallback`）
10. **DBus/进程**：DSH 后台 job kill 后子进程可能残留监听端口，需按 PID 强杀

---

*维护者：ka。本文档与代码同步于 **app-cordis v0.10.0 + Phase 9（2026-12-07）**；设计稿 **Phase 7.3 Architecture Review + IM Bridge IM-1.0 + guide/branch/memory/carapace-memory-quality-design.md（2026-09-08）**。*
