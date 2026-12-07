# Carapace 主线阶段梳理（Phase 1–9）

> 本文档是主线的权威阶段清单，只记录**主线 Phase** 的目标、交付物与状态。
> 各 Phase 的详细设计/实现记录分散在 `guide/branch/` 与 `dev-log.md`；架构决议见 `guide/mainline/decisions.md`。
> 支线（T1–T8 等）不入主线，统一维护在 `TODO.md` 的优先级清单中。

状态图例：✅ 已完成 · 🚧 进行中 · ⏳ 未开始

---

## Phase 1 — 飞书 → AI 最小闭环（✅ v0.1.0）

Cordis/TypeScript 工程骨架 + 自写飞书通道，跑通「发消息 → LLM → 回复」的最小闭环。

- Cordis 工程骨架（@deepseek-ai/cordis + TS；tsc build + node 直跑）
- 自写飞书通道（webhook：challenge / event_id 60s 去重 / p2p / fire-and-forget）
- FeishuClient + LlmClient + 内存 SessionStore + persona + agent 插件

---

## Phase 2 — 信息获取框架 InfoAgent（✅ v0.2.0 → v0.4.0）

CEO-员工-档案室模型落地：InfoAgent 抽象 + 闭集注册表 + 档案室 JSONL，首个 food-agent 跑通图片识别。

- InfoAgent 框架：types / registry（闭集）/ store（档案室 JSONL）/ executor（Pull）/ router（R0+R1）
- food-agent（pull+push，Qwen 视觉识别 + 写 food-log 档案 + 确定性删除）
- 飞书图片闭环（下载 → 识别 → 写档 → 独立回复）
- 会话绑定路由（chat_id→agent）、本地视觉后端、直连图片上传 `/info/images`

设计稿：`guide/branch/info-agent/carapace-info-agent-framework.md`

---

## Phase 0+1 / 2 — Persistent Context Runtime（✅ v0.5.0 → v0.6.0）

持续感知运行时骨架：事件流 + 世界状态 + 时间 tick + mock 输入 adapter。

- EventBus + feishu-adapter + `/api/events`（默认关闭）
- WorldStateService + reducer 注册表 + 字段级变化检测
- time tick + away 自动推导；PC/Calendar/Phone mock adapters
- `git tag v0.6.0` 完整闭环

---

## Phase 3 — Attention Engine（✅ 2026-08-27）

纯规则注意力评估：把输入事件转成 AttentionItem，并做去重/节流。

- 纯规则评估（5 条内置规则 + prevState 快照）
- dedup（5000ms 窗口）+ throttle（source cooldown + hourly cap）
- rule-registry + rule-config（引擎与规则解耦、JSON 白名单热更新）

---

## Phase 4 — Decision / Action / Notify / Deferred（✅ 2026-08-27 → 后续增量）

注意力到执行的完整链路：决策 → 动作执行 → 通知 → 延迟调度与合并。

- **4.A Decision**：AttentionItem → Decision 纯函数映射（已随 Phase 8 迁移为 ActionExecution 边界，旧 DecisionEngine 已删除）
- **4.B Action Executor**：registry + 5 个内置安全 handler + DeferredActionStore
- **4.C Notify Handler**：真实 Feishu 通知 + dryRun 复用
- **4.D Deferred Scheduler**：30s tick + consume + defer→no_action 翻译防循环
- **4.E Deferred Notification Aggregation**：按 chatId 合并通知（`MAX_MERGED_ITEMS=5`）
- **4.F Action Plan**：payload/channel/target 拆分、真实 act handler、notify 传输器注入

---

## Phase 5 — Memory（✅ 2026-08-27）

长期记忆完整链路：MemoryStore 权威写入 + Episode + Reflection + 注意力桥接。

- **5.0** MemoryStore Foundation（LongMemory mutation authority）
- **5.1** Episode Engine（短期事件 → Episode）
- **5.2** memory.remember / memory.forget ActionHandler
- **5.3** Reflection Engine（Episode → Candidate → LongMemory）
- **5.3.1** D-AGENT-18 Contract Hardening
- **5.4.A / 5.4.B** MemoryAttentionAdapter + Memory Event Bridge

设计稿：`guide/branch/memory/carapace-memory-design.md`

---

## Phase 6 — Memory-aware CEO Context（✅ 2026-09-06 → 2026-10-25）

把记忆接入认知上下文，并加缓存加速。

- **6.A** ContextAssembler（CEO 访问 Memory/InfoRecords 的唯一入口，四维度上下文）
- **6.B** MemoryCache（TTL 5 分钟，`memory_changed` 全量失效，generation 防迟到回填）
- **6.C** Memory Quality Layer（Scoring + L2 source conflict 已收敛）

设计稿：`guide/branch/memory/carapace-memory-consumption-design.md`、`guide/branch/memory/carapace-memory-quality-design.md`

---

## Phase 7 — Runtime 主线收口（✅ v1.0.0 发布，2026-09-08）

统一运行时边界，引入主动行为闭环。

- **7.1A** RuntimeAdapter 统一接口 + WorldState 架构重构
- **7.1B** ScheduledRuleRegistry（最小主动行为闭环：briefing/reflection/reminder 规则）
- **7.2** SessionStore 持久化 + IM Bridge 基础设施
- **7.3** Architecture Review（最终运行时边界：conversationId=carapace-main、channelSessionId 路由、三层边界）

边界文档：`guide/mainline/carapace-final-runtime-architecture.md`

---

## Phase 8 — 认知层深化（🚧 A/B 完成，C 初版完成）

认知调度、意图记忆与结果版本校验——为「可验证、可恢复」的认知闭环打基础。

- **8.A IntentionStore**（✅）：JSONL 日志 + 快照 + 压缩 + 重启恢复；调度器唤醒到期意图并置 `pending_confirm`；Action 结果经 `intentionIds` 回连；确认投递保持 fail-closed。设计稿：`guide/branch/memory/carapace-intention-store.md`
- **8.B Working Memory 版本校验**（✅）：按通道会话跟踪调度输入版本，CognitionCore 在模型结果提交前校验版本/任务快照/请求所有权，过期结果不发布。
- **8.C CognitiveScheduler 优先级 / 认知债务**（🚧 初版）：同会话输入 300ms 合并窗口、最多等待 1 秒；按紧急度与类别排序并随时间老化；过期输入最多重排队三次；债务与队列不持久化。

---

## Phase 9 — 通道与能力扩展（🚧 实现完成，真实验收待完成）

> Phase 8 已为「可验证、可恢复」的认知闭环打下基础，Phase 9 的重心是**让 Carapace 与外部世界更丰富地交互**。
> 9.A / 9.B / 9.C 均已通过模拟 smoke（`npm run smoke:phase-9`），但**真实环境端到端验收尚未完成**，故不标记为已完成。

### Phase 9.A — QQ 通道完整闭环（🚧 实现完成，待真实验收）

- ✅ QQ 图片经受限 HTTPS 域名下载 → 复用 `food-image` 管线识别 → 写 food-log
- ✅ QQ 文件下载（`CARAPACE_QQ_FILE_ACTION_ENABLED=1`，绑定用户明确请求单一附件）
- ✅ QQ → Runtime 链路对等，按 `channelSessionId` 区分来源并回复
- ✅ QQ 回复目标显式配置（`CARAPACE_QQ_REPLY_TARGETS`）、消息去重、重连上限
- ⏳ 真实 QQ/SnowLuma 环境端到端验收（图片识别、文件下载、多通道路由）

### Phase 9.B — 写操作确认授权链路（🚧 实现完成，待真实验收）

- ✅ 三通道可信 sender identity（QQ 绑定用户 / 飞书签名加密回调 / Dashboard 认证会话）
- ✅ `requiresConfirmation=true` → 确认请求 → 验证 sender → 执行；5 分钟超时
- ✅ 伪造/重放确认拦截；IntentionStore 记录待确认与终态
- ✅ 瑞幸/麦当劳点餐订单取消（默认关闭，逐次确认）
- ⏳ 真实写操作（点单、桌面控制）供应商侧端到端验收

### Phase 9.C — 公开信息源接入（🚧 实现完成，待真实验收）

- ✅ InfoAgent 框架（Registry / Executor / Store / Router R0+R1）
- ✅ stdio MCP 客户端基座 + Campus InfoAgent + 只读 Action
- ✅ Web Search（Serper）、Weather（Open-Meteo）只读 InfoAgent
- ✅ 校园通知每日 08 时定时抓取（`CARAPACE_CAMPUS_DAILY_ENABLED=1`）
- ⏳ Serper 真实搜索、天气/校园真实对话链路验收

---

## 版本对应

| 版本 | 主线内容 |
|------|---------|
| v0.1.0 | Phase 1 |
| v0.2.0–v0.4.0 | Phase 2 |
| v0.5.0–v0.6.0 | Runtime 0+1/2 |
| v0.6.0+ | Phase 3 / 4 |
| v0.7.x | Phase 5 / 6 / 7 |
| v0.8.3 | Phase 8.A/8.B（+ Phase 8.C 初版） |
| v0.9.0–v0.9.2 | Phase 9 主体：9.A QQ 通道闭环 / 9.B 写操作确认授权 / 9.C 公开信息源（含 `fs.*` 受限文件系统） |
| v0.9.3 | Phase 9 增量：Windows 通知感知（WNL）+ 通道协议基座 |
| v0.9.4 | Phase 9 后续小更新：EventBus 事件 Tier TTL 分级保留 |
| v0.9.5 | Prompt Action 能力目录说明、工作区路径改进、只读时间 Action |
| v0.9.6 | 认知循环上限 15/15 + stop reason 日志、纯文本回复约束、Dashboard 认证栏常驻 |
| v0.10.0（当前） | 原生 Tool Calling + 只读 screen.analyze + 一次性定时提醒 + 受控 `fs.*` 补齐 JSON Schema |
