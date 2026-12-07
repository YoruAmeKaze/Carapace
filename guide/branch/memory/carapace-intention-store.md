# IntentionStore 设计文档（Phase 8.A）

> 状态：**已实现**（`services/intentionStore.ts` + `types/intention.ts`；JSONL 日志/快照/压缩/重启恢复，确认机制保持 fail-closed）

## 1. 定位

IntentionStore 是 Carapace 自主意图的持久化存储与生命周期管理服务。

Carapace 在认知过程中可能产生"稍后处理"的意图——这些意图不是当前 Cognition 会话内的任务步骤，而是跨请求、需要在未来合适窗口由 Scheduler 唤醒的独立目标。

### 1.1 与现有组件的边界

| 组件 | 职责 | 持久化 | 生命周期 | 主动触发 |
|---|---|---|---|---|
| **CarapaceTask** (TaskState) | 单次 Cognition 会话的任务过程 | 纯内存 | 30min 过期，重启不恢复 | 否 |
| **ShortTermTask** (ShortTermMemory) | 规则抽取的开放任务文字快照 | 纯内存 | 7 天 TTL | 否（只提供快照给 prompt） |
| **Intention** (IntentionStore) | Carapace 自主意图 | JSONL 持久化 | 默认 24h 过期，重启恢复 | **是**（Scheduler tick 唤醒） |

核心区分：

- CarapaceTask 回答"当前这轮 Cognition 要完成什么"——会话级，用完即弃。
- Intention 回答"Carapace 想在未来某个时机做什么"——跨会话，持久化，可唤醒。

### 1.2 不做什么

- 不替代 TaskState：Intention 不记录 completedActions、continuationBudget、slots。
- 不替代 ShortTermMemory：Intention 不是从消息流规则抽取的，是认知过程主动创建的。
- 不直接调用 CognitionCore 或 ActionExecutor：IntentionStore 只管理状态，唤醒由 Scheduler 负责，执行由 Cognition → ActionExecutor 链路负责。

---

## 2. 持久化方案

采用与 MemoryStore 相同的 JSONL + 内存索引模式（D-AGENT-09）。

### 2.1 文件布局

```
data/memory/intentions.jsonl   # 所有 Intention 的 append-only 日志
```

### 2.2 写入策略

- `create()` → append 一行 `{ op: 'create', intention: {...} }`
- `update()` / `activate()` / `resolve()` / `defer()` → append 一行 `{ op: 'update', intentionId, patch: {...} }`
- `expireStale()` / `wakeDeferred()` → 批量 update，每条 append 一行

### 2.3 读取策略

- 启动时 `load()` 全量回放 JSONL，构建内存 Map<intentionId, Intention>。
- 同一 intentionId 的多次 update 按顺序 apply，最终状态即当前内存中的状态。
- `persist()` 为全量快照写入（用于 compact 和安全保存），不影响 append-only 日志。

### 2.4 Compact

当日志行数超过阈值（默认 1000）时，`persist()` 先写入当前内存中所有非 expired/cancelled 的 Intention 为全量快照，然后清空旧日志。与 MemoryStore 的 JSONL 管理模式一致。

### 2.5 配置项

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `CARAPACE_INTENTION_ENABLED` | 1 | IntentionStore 开关 |
| `CARAPACE_INTENTION_DIR` | `appRoot/data/memory` | JSONL 目录（与 MemoryStore 同目录） |
| `CARAPACE_INTENTION_TTL_MS` | 86400000 | 默认 expiresAt（24 小时） |
| `CARAPACE_INTENTION_COMPACT_THRESHOLD` | 1000 | 触发 compact 的日志行数 |

---

## 3. 生命周期状态机

```
                    create()
                       │
                       ▼
                  ┌─────────┐
         ┌───────│ pending │◄────────────────────────┐
         │        └─────────┘                        │
         │           │                              │
         │    activate()                    wakeDeferred()
         │           │                              │
         │           ▼                              │
         │     ┌─────────┐    defer()         ┌─────────┐
         │     │ active  │───────►──────────►│ deferred │
         │     └─────────┘                   └─────────┘
         │           │
         │    resolve()
         │           │
         │           ▼
         │     ┌─────────┐
         │     │resolved │
         │     └─────────┘
         │
         │  expireStale() / 超时
         │           │
         │           ▼
         │     ┌─────────┐
         └────►│ expired │
               └─────────┘

  pending → pending_confirm（写操作需要用户确认时）
  pending_confirm → active（用户确认后）
  pending_confirm → cancelled（用户拒绝或超时）

  任意状态 → cancelled（用户或系统取消）
```

---

## 4. 集成点

### 4.1 CognitionCore → IntentionStore（创建意图）

CognitionCore 在 cognition/completed 时，如果 LLM 输出包含延迟意图（如"稍后提醒我"），调用 `intentionStore.create()`。

判定方式（MVP 阶段）：

- CognitionDecision `{ kind: 'wait', reason }` 且 reason 包含时间信息 → 创建 Intention
- 或 CognitionOutput 的 Action 是 `defer` 类型且参数含 `deferUntil` → 创建 Intention

MVP 阶段暂不依赖 LLM 结构化输出解析，先用规则判断 `kind: 'wait'` + 时间词。

### 4.2 Scheduler → IntentionStore（唤醒意图）

ScheduledRuleRegistry 的 tick 流程新增一步：

```
scheduler:tick
  → ScheduledRuleRegistry.evaluate()
  → intentionStore.wakeDeferred()   // 新增：唤醒到期 deferred
  → intentionStore.expireStale()     // 新增：清理超时
  → 对每个 status=pending 且优先级满足条件的 Intention：
      intentionStore.activate(id)
      → 构造 AttentionItem（source='intention', priority=intention.priority）
      → emit carapace/attention
      → 进入现有 CognitiveScheduler → CognitionCore 链路
```

### 4.3 Intention → AttentionItem 映射

```
Intention → AttentionItem {
  id: `intention:${intentionId}`,
  source: 'intention',
  type: 'intention.wake',
  priority: intention.priority,
  action: 'process_intention',   // 新增 AttentionRule 或直接走 CognitionCore
  reason: intention.summary,
  metadata: { intentionId, channelSessionId, pendingAction }
}
```

### 4.4 CognitionCore → IntentionStore（完成意图）

CognitionCore cognition/completed 后，如果当前 Cognition 是处理某 Intention 唤醒的（通过 metadata.intentionId 追踪），调用 `intentionStore.resolve(intentionId)`。

### 4.5 Briefing（Phase 9 后续预留）

Briefing Rule 触发时，调用 `intentionStore.query({ status: ['pending', 'deferred'] })` 获取活跃意图列表，作为 Briefing 内容来源之一。

---

## 5. 与 MemoryStore 的关系

IntentionStore 和 MemoryStore 是完全独立的存储，不共享 JSONL 文件：

- MemoryStore 存长期事实（LongMemoryFact），identity = (type, subject)。
- IntentionStore 存意图（Intention），identity = intentionId。
- Intention resolved 后，如果产生了值得长期记住的信息，由 CognitionCore 通过 `memory.remember` Action 写入 MemoryStore——不直接跨写。

---

## 6. 安全约束

1. IntentionStore 不调用 LLM、不发送 IM 消息、不执行 Action。
2. `pendingAction.requiresConfirmation = true` 的意图，在唤醒后必须先发 `pending_confirm` 请求，不能直接执行。
3. 过期意图不自动执行——expired 意味的意图被放弃，不是"来不及执行所以强推"。
4. JSONL 文件不包含用户原始消息全文，只含 intention.summary（CognitionCore 生成时已做摘要）。
5. 进程重启后，`active` 状态的 Intention 重置为 `pending`（因为对应的 Cognition 已丢失，无法继续）。

---

## 7. 验收标准（smoke 测试覆盖）

| 测试组 | 覆盖点 |
|---|---|
| I1 基本 CRUD | create → get → query → update |
| I2 状态流转 | pending → active → resolved |
| I3 延迟唤醒 | pending → deferred → wakeDeferred → pending → active |
| I4 过期清理 | pending → expireStale → expired |
| I5 持久化 | create → persist → load → 状态完整恢复 |
| I6 重启后 active 降级 | active → 重启 → load → status 回退 pending |
| I7 查询过滤 | query by status / priority / channelSessionId / excludeExpired |
| I8 Intention → AttentionItem | create → wake → AttentionItem 生成 → 传入 EventBus |
| I9 Cognition 完成后 resolve | CognitionCore completed → resolve(intentionId) → status=resolved |
| I10 写操作确认 | pendingAction.requiresConfirmation=true → status=pending_confirm |
| I11 确认超时 | pending_confirm → 5min 超时 → cancelled |
| I12 Compact | 日志 > 1000 行 → persist 全量快照 → 日志行数归零 |

---

## 8. 未引入（MVP 边界）

- LLM 结构化意图解析（先用规则判断 `kind: 'wait'`）
- Intention 优先级动态调整（MVP 用创建时的固定值）
- Intention 之间的依赖关系（A 完成后才执行 B）
- Intention 到 TaskState 的自动转换（唤醒后走 CognitionCore，由 CognitionCore 决定是否创建 CarapaceTask）
- Intention 的 Memory 写入（resolved 后是否记忆由 CognitionCore 决定，不由 IntentionStore 主动写）
