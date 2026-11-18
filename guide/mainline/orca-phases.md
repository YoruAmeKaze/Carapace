# Orca 主线阶段梳理（Phase 1–9）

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

设计稿：`guide/branch/info-agent/orca-info-agent-framework.md`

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

设计稿：`guide/branch/memory/orca-memory-design.md`

---

## Phase 6 — Memory-aware CEO Context（✅ 2026-09-06 → 2026-10-25）

把记忆接入认知上下文，并加缓存加速。

- **6.A** ContextAssembler（CEO 访问 Memory/InfoRecords 的唯一入口，四维度上下文）
- **6.B** MemoryCache（TTL 5 分钟，`memory_changed` 全量失效，generation 防迟到回填）
- **6.C** Memory Quality Layer（Scoring + L2 source conflict 已收敛）

设计稿：`guide/branch/memory/orca-memory-consumption-design.md`、`guide/branch/memory/orca-memory-quality-design.md`

---

## Phase 7 — Runtime 主线收口（✅ v1.0.0 发布，2026-09-08）

统一运行时边界，引入主动行为闭环。

- **7.1A** RuntimeAdapter 统一接口 + WorldState 架构重构
- **7.1B** ScheduledRuleRegistry（最小主动行为闭环：briefing/reflection/reminder 规则）
- **7.2** SessionStore 持久化 + IM Bridge 基础设施
- **7.3** Architecture Review（最终运行时边界：conversationId=orca-main、channelSessionId 路由、三层边界）

边界文档：`guide/mainline/orca-final-runtime-architecture.md`

---

## Phase 8 — 认知层深化（🚧 A/B 完成，C 初版完成）

认知调度、意图记忆与结果版本校验——为「可验证、可恢复」的认知闭环打基础。

- **8.A IntentionStore**（✅）：JSONL 日志 + 快照 + 压缩 + 重启恢复；调度器唤醒到期意图并置 `pending_confirm`；Action 结果经 `intentionIds` 回连；确认投递保持 fail-closed。设计稿：`guide/branch/memory/orca-intention-store.md`
- **8.B Working Memory 版本校验**（✅）：按通道会话跟踪调度输入版本，CognitionCore 在模型结果提交前校验版本/任务快照/请求所有权，过期结果不发布。
- **8.C CognitiveScheduler 优先级 / 认知债务**（🚧 初版）：同会话输入 300ms 合并窗口、最多等待 1 秒；按紧急度与类别排序并随时间老化；过期输入最多重排队三次；债务与队列不持久化。

---

## Phase 9 — 通道与能力扩展（⏳ 主线当前目标）

> Phase 8 已为「可验证、可恢复」的认知闭环打下基础，Phase 9 的重心转向**让 Orca 与外部世界更丰富地交互**。

执行顺序：**9.A → 9.B → 9.C**（顺序执行，9.C 最重）。

### Phase 9.A — QQ 通道完整闭环

**目标**：QQ 与飞书通道能力对等，图片识别链路接通。

交付物：

- QQ 图片通过 feishu-image 同款管线识别（下载 → Qwen VL → food-log）
- QQ 文件下载在用户明确请求时启用（`ORCA_QQ_FILE_ACTION_ENABLED=1`）
- QQ → Runtime 链路与飞书链路对等，能触发相同的 Attention/Cognition
- 多通道时 Orca 能区分消息来源 `channelSessionId` 并按通道回复

验收标准：

- QQ 群发送食物照片 → 自动识别热量 → 写入 MemoryStore
- QQ 和飞书同时发消息 → Orca 能正确路由回复
- QQ 发「查看我的记忆」→ 返回与飞书相同的结果

### Phase 9.B — 写操作确认授权链路

**目标**：解除 `pending_confirm` 的 fail-closed 状态，让写操作（点单、日历、桌面控制）可用。

**前置条件**：Phase 8.A（IntentionStore）已完成，确认机制骨架已就绪。

交付物：

- 三通道（飞书/QQ/Dashboard）各自提供可信 sender identity
- 确认协议：Action 标记 `requiresConfirmation=true` → 发送确认请求 → 用户回复「是/确认」→ 验证 sender → 执行
- 确认超时（5min）→ Intention 自动 expire
- 伪造确认消息拦截（已在 Phase 8.A 实现，但需通道层配合）

验收标准：

- 飞书：「帮我点一杯拿铁」→ 发送确认请求 → 用户回复「确认」→ 验证通过 → 执行下单
- QQ 同样流程能通过
- Dashboard 伪造确认被拦截（无 sender identity）

### Phase 9.C — Web Search / 天气能力接入（InfoAgent 框架）

**目标**：实现 InfoAgent 框架，接入第一批外部信息源。

交付物：

- InfoAgent 框架设计文档（`guide/branch/info-agent/orca-info-agent-framework.md` 的实现细节版）
- InfoAgentRegistry（闭集注册表）
- InfoExecutor（校验/超时/归一化）
- InfoRecordStore（档案室，JSONL）
- stdio MCP 客户端基座实现（设计文档已完成：`guide/branch/info-agent/orca-stdio-mcp-client.md`）
- Campus InfoAgent 实现（设计文档已完成：`guide/branch/info-agent/orca-campus-infoagent.md`）
- Web Search InfoAgent（Bing/Serper API，只读）
- Weather InfoAgent（和风天气/OpenMeteo，只读）

验收标准：

- Orca：「最近有什么教务通知？」→ 调用 campus.notices → 返回通知列表
- Orca：「明天重庆天气」→ 调用 weather → 返回天气
- Orca：「搜索 TypeScript 最佳实践」→ 调用 web-search → 返回搜索结果
- 定时规则：每天 08:00 自动抓取教务通知 → 写入 InfoRecordStore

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
| v0.9.0（目标） | Phase 9.A/9.B/9.C |
