# Orca 最终运行时架构

## 认知连续性审计（2026-11-07）

本架构的下一阶段方向由 `guide/vision/orca-final-target.md` §21 定义：持续感知、可更新 Working Memory、意图记忆、前瞻触发、认知债务和版本化结果提交。

### 当前真实职责

- `AttentionEngine`（`app-cordis/src/services/attention.ts`）是纯规则注册与评估器。它消费一次 `AttentionInput`，返回 `AttentionItem[]`，并通过 `action` 字段提供规则标签；它不持有关注事项生命周期，不保存意图，也不决定最终是否调用 LLM。
- `CognitiveScheduler`（`app-cordis/src/services/cognitive-scheduler.ts`）维护内存 pending 队列和单个 active cognition。当前策略是空闲时立即发出 `orca/cognition-request`，运行中到达的事项等待队列；文件明确将 batching、priority、defer 留给后续阶段。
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
  -> 空闲时立即 emit orca/cognition-request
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

`conversationId` 固定为 `orca-main`，表示 Orca 唯一逻辑主体；`channelSessionId` 只表示通道、用户和外部消息路由边界。ConversationStore 保存近期消息原文，TaskState 保存任务过程，MemoryStore 只保存长期结构化事实。EventBus 只做实时传播。

模型每轮只能返回一个 `CognitionDecision`：`message`、`action`、`wait` 或 `complete`。Runtime 生成所有追踪 ID。消息只有在 Channel Sender 返回 `sent` 后才写入已确认历史并触发 `continue`；`failed` 停止或进入明确重试，`unknown` 禁止换幂等键重发。

用户新消息进入当前会话的 Working Memory，并默认形成认知债务；只有经 Scheduler 判定的高优先级事件才可抢占旧 continuation。迟到 LLM 结果必须通过 conversation、task、cognition、request、generation 和 Working Memory 版本校验后才能发布。Action 经过 ActionRegistry → ActionHandler → ActionExecutor，Skill 只提供说明、前置条件和 Action 列表。

## 当前迁移状态

已新增 `types/orca-domain.ts`、`services/conversationStore.ts`、`services/taskState.ts` 并注册到 Cordis Context。ConversationStore 使用 JSONL 持久化近期消息。输入适配器先写入用户消息；Output Boundary 只有在 `SendResult.status === 'sent'` 时写入助手消息。Runtime 启用时 Legacy Agent 完全跳过普通文本消息；Runtime 关闭时才保留旧 Agent。TaskState 是唯一任务状态服务；进程重启后 active task 不恢复，视为中断。`continuationState.ts`、DecisionEngine 及旧 Decision 类型文件已删除；Deferred 兼容数据仍需继续迁移为完整的 `ActionExecution` 输入。
