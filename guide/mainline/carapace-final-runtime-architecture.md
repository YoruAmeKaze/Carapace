# Carapace 最终运行时架构

## 认知连续性审计（2026-11-07）

本架构的下一阶段方向由 `guide/vision/carapace-final-target.md` §21 定义：持续感知、可更新 Working Memory、意图记忆、前瞻触发、认知债务和版本化结果提交。

### 当前真实职责

- `AttentionEngine`（`app-cordis/src/services/attention.ts`）是纯规则注册与评估器。它消费一次 `AttentionInput`，返回 `AttentionItem[]`，并通过 `action` 字段提供规则标签；它不持有关注事项生命周期，不保存意图，也不决定最终是否调用 LLM。
- `CognitiveScheduler`（`app-cordis/src/services/cognitive-scheduler.ts`）维护内存 pending 队列和单个 active cognition。当前策略是空闲时立即发出 `carapace/cognition-request`，运行中到达的事项等待队列；文件明确将 batching、priority、defer 留给后续阶段。
- `ShortTermMemory` 维护有限近期事件、主题、规则抽取的任务和状态提示，并向 CognitionCore 提供有字符上限的快照；它还不是可恢复的 Working Memory 或 Intention Store。
- `ConversationStore` 保存近期会话原文并提供幂等追加；`TaskState` 保存单个活动任务、slot、Action 指纹和 continuation budget。两者分别承担会话历史和任务过程，不能直接替代意图记忆。
- `CognitionCore` 在单次 session 内维护 working memory，并读取会话历史和短期快照；当前仍以一次请求处理为主要边界，尚未实现跨请求的意图形成与恢复协议。

### 当前消息链路

```text
外部 adapter
  -> EventBus
  -> WorldStateUpdater / ShortTermMemory
  -> AttentionEngine.evaluate()
  -> AttentionDedup / throttle
  -> CognitiveScheduler.enqueue()
  -> 空闲时立即 emit carapace/cognition-request
  -> CognitionCore
  -> CognitionOutput / ActionExecutor / channel sender
  -> ActionResult 或发送结果再次进入 EventBus
```

这条链路已经具备持续接收和基本串行化，但还没有“输入增量改变认知状态、旧结果校验后再提交”的完整闭环。普通新消息当前主要表现为 pending Attention，尚未显式计算认知债务。

### 目标演进边界

后续应在现有 EventBus、ShortTermMemory、TaskState、CognitionCore 和 CognitiveScheduler 上增量演进：新增最小 `IntentionStore`/类型契约，扩展 Scheduler 的合并、延迟和唤醒策略，并在 CognitionCore 结果提交前加入 Working Memory 版本校验。JE V 只能作为可替换的结构化判断 provider，不能绕过 Scheduler 或成为第二条回复链路。

## 审计结论

1. 当前存在两条回复链路：`plugins/agent.ts` 直接读取 `SessionStore` 调用 LLM 并发送，Runtime 则经 Attention、CognitiveScheduler、CognitionCore、`cognition-output-plugin` 再发送。
2. 输出协议重复：`ConversationDecision`、`CognitionActionIntent` 和 legacy `Decision` 分别表达消息、Action 和动作方向，导致普通聊天与动作存在转换边界。
3. `ContinuationState` 使用 `channelSessionId` 作为任务键，无法表达单一主体下的 `conversationId → taskId → cognitionId` 关系；`EventBus` 仍提供滑动窗口，不能作为长期聊天历史。
4. `SessionStore` 只保存 role/content，缺少 messageId、deliveryStatus、visibility、sequence 和幂等键。
5. 可直接复用的能力包括 `MemoryStore` 的长期事实权限边界、ActionExecutor 的注册执行链路、现有发送三态 `SendResult`、Scheduler 的 pending 机制和通道适配器路由字段。
6. 迁移风险是旧 `agent` 与新 Runtime 同时订阅通道时双重回复；旧 smoke 可能断言 legacy Decision；发送确认前写历史会污染上下文。

## 最终边界

`conversationId` 固定为 `carapace-main`，表示 Carapace 唯一逻辑主体；`channelSessionId` 只表示通道、用户和外部消息路由边界。ConversationStore 保存近期消息原文，TaskState 保存任务过程，MemoryStore 只保存长期结构化事实。EventBus 只做实时传播。

模型每轮只能返回一个 `CognitionDecision`：`message`、`action`、`wait` 或 `complete`。Runtime 生成所有追踪 ID。消息只有在 Channel Sender 返回 `sent` 后才写入已确认历史并触发 `continue`；`failed` 停止或进入明确重试，`unknown` 禁止换幂等键重发。

用户新消息进入当前会话的 Working Memory，并默认形成认知债务；只有经 Scheduler 判定的高优先级事件才可抢占旧 continuation。迟到 LLM 结果必须通过 conversation、task、cognition、request、generation 和 Working Memory 版本校验后才能发布。Action 经过 ActionRegistry → ActionHandler → ActionExecutor，Skill 只提供说明、前置条件和 Action 列表。

## 动态认知预算

`CognitiveScheduler.estimateComplexity()` 根据用户输入长度、Attention 元数据中的待执行动作或多个意图，以及同类最近 20 次成功认知耗时估算轮次和时长；历史至少有 5 个样本时才参与计算。估算档位为 3–20 次、30–300 秒，历史仅保存在内存中。时长是估算值，并非执行超时。

Scheduler 创建任务时将估算轮次写入 `TaskState.continuationBudget.max`，现有任务不会因后续事件重新分配。`used` 是已记录的 Action 次数，不是用户可见消息数；ActionResult 后预算耗尽时阻止进一步的 Action，同时仍允许回复。现有对话消息限制、Action 循环限制和权限检查独立生效。任务状态及耗时历史在重启后不恢复。

### Phase 9 当前实现状态

- QQ：`CARAPACE_IM_QQ_USER_ID` 可选配置用户本人的 QQ 号，与机器人 `CARAPACE_IM_QQ_SELF_ID` 区分；只有可信内置连接的匹配消息标记为用户本人，未配置或其他入口均按外部消息处理。QQ 写操作确认还必须匹配此 ID，未配置时拒绝；此项不替代其他授权检查。内置 SnowLuma 适配器支持明确配置的目标回复（`CARAPACE_QQ_REPLY_TARGETS`，例如 `group:123,private:456`），按 OneBot 回执区分已发送和未知；独立 bridge 仍仅入站。绑定 `food-agent` 的 QQ 群可识别受限来源的图片并写入 food-log 档案；仅内置可信连接启用自动处理。
- 写操作：ActionHandler 可声明 `requiresConfirmation`，QQ 内置适配器、配置加密签名验证的飞书回调，以及配置 `CARAPACE_DASHBOARD_AUTH_TOKEN` 后通过本机 Dashboard 登录的会话可发起五分钟确认。Dashboard 密钥至少 32 字符；登录会话绑定 HttpOnly Cookie、CSRF token 和私有确认接口，提示不进入公共事件流。令牌绑定原会话、发送者及内存中的动作参数并限一次执行。IntentionStore 记录待确认及终态，不持久化令牌和动作参数；重启后未完成确认标记为中断，执行期间重启时实际副作用状态可能未知，不能自动重试。飞书需配置 `FEISHU_ENCRYPT_KEY` 及应用 ID，可选配置 `FEISHU_VERIFICATION_TOKEN`；Dashboard 未配置密钥或未登录时拒绝确认。点餐建单和桌面 MCP 仍只注册只读工具。瑞幸和麦当劳的点餐订单取消可分别通过 `CARAPACE_LUCKIN_CANCEL_ENABLED=1` 和 `CARAPACE_MCD_CANCEL_ENABLED=1` 启用；需要可信原始消息包含完整订单号及明确取消意图，同一身份逐次确认，工具 schema 变化或确认过期时不提交；提交结果未知时不自动重试。此功能仅完成模拟服务验证，未执行真实取消。确认服务支持 handler 提供预览摘要、到期时间与绑定的执行回调；`pendingOrders` 提供仅内存、同会话同发送者、限时一次消费的订单快照，尚未接入供应商预览或建单，也不代表桌面交互已授权。
- 公开信息：Open-Meteo 天气和 Serper 搜索已接入只读 Action；校园通知的可选每日抓取使用重庆时间 08 点心跳。2026-11-22 对 Open-Meteo 进行了重庆两日天气的真实只读接口验证；天气、搜索及校园定时功能在本地配置中均未启用，Serper 未配置密钥。真实 QQ、视觉、飞书及其他第三方 API 的端到端验收尚未完成，Phase 9 不标记完成。

- QQ 文件下载：`CARAPACE_QQ_FILE_ACTION_ENABLED=1` 且非 dry-run 时注册；须由 `CARAPACE_IM_QQ_USER_ID` 指定的用户在可信 QQ 消息中明确要求下载唯一文件附件，消息有效期 60 秒。仅接受受限的 HTTPS 域名并限制大小、下载目录和文件名，不覆盖已有文件。实际 OneBot 文件事件与下载尚需真实环境验收。

- 点餐建单验证边界：2026-11-21 核对了麦当劳 `create-order`，2026-11-22 核对了瑞幸 `createOrder`。两者的输入字段均未列出报价标识或价格上限。瑞幸建单接收试算返回的优惠券码，但清单没有说明优惠券码能锁定金额。开放建单前须验证供应商提供的金额约束、完整订单参数和结果处理。麦当劳只读试算已通过 CARAPACE 服务调用真实接口验证，结构化应付金额按人民币分校验并以元展示。

## 当前迁移状态

已新增 `types/carapace-domain.ts`、`services/conversationStore.ts`、`services/taskState.ts` 并注册到 Cordis Context。ConversationStore 使用 JSONL 持久化近期消息。输入适配器先写入用户消息；Output Boundary 只有在 `SendResult.status === 'sent'` 时写入助手消息。Runtime 启用时 Legacy Agent 完全跳过普通文本消息；Runtime 关闭时才保留旧 Agent。TaskState 是唯一任务状态服务；进程重启后 active task 不恢复，视为中断。`continuationState.ts`、DecisionEngine 及旧 Decision 类型文件已删除；Deferred 兼容数据仍需继续迁移为完整的 `ActionExecution` 输入。
