# Carapace 设计愿景

## 1. 项目定位

Carapace 不是一个“调用大语言模型完成任务的 Agent Backend”，也不是一个由若干业务 Agent 编排而成的工作流系统。

Carapace 的目标是构建一个 Local-first、持续存在的个人 AI Agent Runtime。

Carapace 本身应该被视为一个持续存在的 AI 主体。它拥有自己的身份、人格、核心原则、当前状态、世界认知、注意力、记忆、工作记忆、推理能力以及对外部能力的使用能力。

外部世界不断向 Carapace 提供信息，Carapace 感知这些信息、形成当前世界状态、决定什么值得关注，并在需要时进行认知活动。认知活动可以查询记忆、探索能力、调用工具、创建任务，也可以什么都不做。

Carapace 的 Runtime 不负责替 Carapace 思考，而负责为这个主体提供可靠、持久、可控的运行环境。

核心目标可以概括为：

> **让 Carapace 从“一个被调用的 LLM”变成“一个持续存在、能够感知世界、主动思考并与世界交互的 AI 主体”。**

------

## 2. 核心设计哲学

Carapace 的核心不是某一个具体模块，而是“主体”和“运行时”的分离。

LLM 是 Carapace 的认知核心，但 LLM 本身并不等于完整的 Carapace。

Carapace 应当拥有：

```text
Carapace
├── Identity / Persona
├── Core Principles
├── Self State
├── World State
├── Attention
├── Working Memory
├── Long-term Memory
├── Cognition / Reasoning
├── Capability Space
└── Task / Action capability
```

其中：

- Identity / Persona 定义“我是谁”。
- Core Principles 定义相对稳定的行为和思考原则。
- Self State 描述“我现在是什么状态”。
- World State 描述“我认为当前世界发生了什么”。
- Attention 描述“当前什么值得我关注”。
- Working Memory 描述“我现在正在思考和处理什么”。
- Long-term Memory 保存过去的经历、知识和重要信息。
- Cognition / Reasoning 是 Carapace 对信息进行理解、推理和决策的核心过程。
- Capability Space 描述 Carapace 可以探索和使用的外部能力。
- Task / Action capability 负责让 Carapace 对外部世界产生实际影响。

Runtime 则负责提供这些能力运行所需要的基础设施。

------

## 3. Carapace 与外部世界

Carapace 不应该把所有外部系统都当作自身内部的一部分。

QQ、飞书、日历、天气、Web、文件系统、Shell、Food Agent 等都属于外部世界。

它们可以向 Carapace 提供两类主要东西：

### Observation / Event

外部世界发生变化，Carapace 被告知这一变化。

例如：

```text
QQ:
“小明发来一条消息”

Calendar:
“明天 08:00 有课程”

Food Agent:
“检测到用户刚刚吃了一份牛肉炒河粉”

Weather:
“明天下雨概率上升”
```

这些信息首先作为外部观察进入 Carapace 的感知系统，而不是直接决定 Carapace 应该做什么。

### Capability / Tool

外部系统也可以向 Carapace 提供能力。

例如：

```text
Scheduler
Web Search
Calendar
Shell
File System
Food Agent
Weather
Message
```

Carapace 可以主动发现并调用这些能力。

因此：

> **外部系统可以告诉 Carapace“发生了什么”，也可以告诉 Carapace“我能帮你做什么”，但不应该直接成为 Carapace 的思维过程。**

------

## 4. World State

World State 是 Carapace 对当前世界的工作表示。

它不是数据库，也不是简单的 Event Log，更不是一个由 Backend 每次请求前整理好的 Prompt。

World State 应该反映 Carapace 当前认为重要的现实状态。

例如：

```text
WorldState

world:
  weather:
    tomorrow: rain

  people:
    xiaoming:
      last_message: recently

self:
  current_focus: research_task

activities:
  weather_check:
    status: running
```

World State 应当随着外部事件、任务结果和 Carapace 自身行动不断变化。

重要的是：

> **World State 是 Carapace 认知世界的基础，而不是 Backend 替 Carapace 做好的答案。**

World State 与 Memory 必须保持明确区分。

World State 描述当前状态。

Memory 保存过去经历。

例如：

```text
World State:
“我和某人的关系目前处于紧张状态。”

Memory:
“我们上周因为某件事情发生过争吵。”
```

历史细节可以存在 Memory 中，而当前仍然有效的状态可以存在 World State 中。

------

## 5. Memory

Memory 不应该只是一个“自动搜索数据库，然后把结果塞进 Prompt”的系统。

Memory 应该成为 Carapace 可以主动探索的认知空间。

当 Carapace 发现自己需要更多背景信息时，它可以主动提出类似：

```text
“我需要了解我和这个人的关系。”
```

然后通过 Memory Capability / Memory Search 获取相关信息。

例如：

```text
用户：
“我和小明最近关系怎么样？”

Carapace:
我需要了解与小明相关的近期关系状态。

→ Memory Search
→ 获取相关历史事件、关系信息和近期状态
→ 观察结果
→ 继续推理
```

这与：

```text
用户消息
↓
Backend 自动搜索所有相关记忆
↓
全部塞进 Prompt
↓
LLM 回答
```

是不同的设计哲学。

Memory 应该是 Carapace 的能力，而不是隐藏在 Carapace 背后的“答案注入器”。

------

## 6. Working Memory

Carapace 还需要区别于长期 Memory 的 Working Memory。

Working Memory 用于保存当前认知过程中的临时信息，例如：

```text
当前目标
当前假设
正在解决的问题
已经调用的工具
工具返回结果
尚未完成的推理
当前 Task
```

例如：

```text
Goal:
设置明天早上 8:00 的提醒

Progress:
发现需要 reminder capability

Tool:
Scheduler

Result:
reminder created successfully

Next:
决定是否需要通知用户
```

这些内容不应该自动成为长期记忆。

Working Memory 的生命周期主要与当前 Cognition / Task 有关。

------

## 7. Attention

Attention 是 Carapace 的注意力系统。

Attention 的职责不是告诉 Carapace：

> “你应该做什么。”

它只负责表达：

> “这里出现了一件值得你注意的事情。”

例如：

```text
Event
↓
WorldState changed
↓
Attention
↓
“这个变化可能值得关注”
```

Attention 本身不应该直接调用 LLM。

因为 World State 可以非常频繁地变化，而 Carapace 不应该因为每一个微小变化都消耗一次 LLM cognition。

因此：

> **Attention 是认知唤醒信号，而不是 LLM 调用命令。**

Attention 应当具有生命周期，例如：

```text
created
↓
pending
↓
noticed
↓
processing
↓
resolved / deferred
```

Carapace 甚至应该能够决定：

> “这个事情我现在不处理，之后再看。”

------

## 8. Cognitive Scheduler

为了协调 Attention、Cognition、Task 和本地模型资源，Carapace 需要一个认知调度层。

其核心职责是决定：

> **什么时候值得消耗一次 LLM cognition。**

整体流程：

```text
Event
↓
WorldState
↓
Attention
↓
Cognitive Scheduler
↓
是否值得进行 Cognition？
↓
LLM
```

Cognitive Scheduler 应考虑：

- Attention priority
- 当前 Carapace 是否正在进行 cognition
- 是否存在更高优先级事件
- 当前是否处于等待状态
- LLM 资源是否可用
- cognition budget
- 是否可以延迟处理
- 是否可以合并多个 Attention

尤其在 Local-first 场景下，LLM 资源有限。

因此不应设计成：

```text
每次 Attention change
→ 立即调用 Ollama
```

而应该允许：

```text
Attention A
Attention B
Attention C
     ↓
Pending Attention Queue
     ↓
Cognitive Scheduler
     ↓
选择最值得处理的事项
     ↓
一次 cognition
```

这样可以避免多个事件同时争抢同一个本地模型。

------

## 9. Cognition

Cognition 是 Carapace 真正进行思考的过程。

LLM 不再只是：

```text
输入 Prompt
→
生成回答
```

而是：

```text
感知
↓
理解
↓
推理
↓
选择下一步
↓
执行 / 查询
↓
观察结果
↓
继续推理
↓
结束或继续
```

因此 Carapace 的认知过程可以表现为：

```text
Cognition Cycle

Observe
↓
Think
↓
Remember / Discover / Act
↓
Observe Result
↓
Think Again
↓
Stop / Continue
```

这里的“Think Again”非常重要。

工具调用不应该意味着 cognition 结束。

例如：

```text
LLM
↓
调用 Weather
↓
Weather Result
↓
WorldState 更新
↓
LLM 再次 cognition
↓
决定下一步
```

这使 Carapace 可以形成真正的 ReAct-style cognitive loop。

------

## 10. Capability Space

Carapace 不应该依赖大量开发者预先编写的 Intent Router。

例如，不应该把：

```text
if intent == reminder:
    use scheduler

if intent == relationship:
    search relationship memory
```

作为 Carapace 的主要认知方式。

Carapace 应该拥有一个 Capability Space。

它可以根据自己的需求进行语义上的能力探索。

例如：

```text
用户：
“明天早上八点叫我起床。”

Carapace:
我需要一个可以设置提醒/闹钟的能力。

→ Capability Discovery
→ semantic query:
   reminder / alarm / schedule

→ 找到 Scheduler
→ 获取 Tool Schema
→ Function Calling
→ 创建提醒
```

因此：

> **Carapace 不需要提前知道“哪句话对应哪个工具”，而是应该能够从自己的目标出发寻找所需要的能力。**

Capability Discovery 与 Function Calling 是未来 Carapace Agent 核心能力的重要组成部分。

------

## 11. Tool Calling 与 Runtime

Carapace 的 LLM 应当拥有决定是否调用工具以及如何调用工具的能力。

但 LLM 不应该直接获得对系统的无限控制权。

因此需要明确：

```text
LLM
↓
Tool Call
↓
Runtime Validation
↓
Permission / Policy
↓
Action Executor
↓
External System
↓
Result
↓
WorldState
```

核心原则是：

> **LLM 决定做什么，Runtime 决定怎样安全地执行。**

Runtime 负责：

- Tool schema validation
- 参数验证
- 权限检查
- 超时
- Retry
- 错误处理
- 资源限制
- Action execution
- Result normalization

这样既保留 LLM 的自主决策，又保持系统的可靠性和安全性。

------

## 12. Task、Worker 与 Subagent

Carapace 应该能够创建持续性的 Task。

Task 是 Carapace 想要完成的一件事情，而不是一次 LLM 请求。

例如：

```text
Task:
整理下载目录

status:
running
```

Task 可以异步运行。

因此 Carapace 在处理 Task A 时，仍然可以继续感知外部世界。

例如：

```text
Carapace
│
├── Main Cognition
│
├── Task A
│     └── Worker
│
└── Task B
      └── Worker
```

Task / Worker 的结果应该重新作为 Event / Observation 进入 WorldState。

因此：

```text
Worker
↓
Result
↓
WorldState
↓
Attention
↓
Carapace
```

Subagent 可以存在，但它不应该被定义为另一个独立的 Carapace。

更合理的定义是：

> **Subagent 是 Carapace 在复杂任务中临时派生出的认知资源。**

它可以拥有独立的上下文和目标，但不应该因此形成多个互相独立的“主体”。

最终的主体仍然是 Carapace。

### Carapace 自己执行 vs 派生 Worker 的划分标准

Carapace 不是纯调度者，也不是把所有工作外包的 Router。大多数日常任务由 Carapace 在主 Cognition 中直接完成；只有满足以下条件时才派生 Worker：

| 条件 | 例子 |
|---|---|
| 需要并行的独立子任务 | 同时读三份文档做对比 |
| 长时间执行会阻塞主认知 | 批量处理大量文件、运行测试套件 |
| 子任务的中间步骤不应污染主 Working Memory | 代码重构的中间尝试 |
| 需要隔离执行环境 | 沙箱运行不可信代码 |

对话、单步工具调用（读文件、查天气、回复消息、设提醒）等日常操作不应派生 Worker——这些任务需要 Carapace 的人格、记忆和上下文在场，隔离反而破坏认知连续性，开销也大于收益。

Worker 的权限由创建时的 Mandate 确定，不能超出 Carapace 授权的范围。后续消息如果超出原始授权，Worker 应退回给 Carapace 重新评估，而不是自行扩权。

------

## 13. 持续存在与异步性

Carapace 不应该被设计成：

```text
Request
↓
Agent Run
↓
Final Answer
↓
Process Exit
```

Carapace 应该是一个持续运行的主体。

```text
Carapace Runtime
      │
      ↓
Persistent Carapace
      │
      ├── WorldState
      ├── Self State
      ├── Memory
      ├── Tasks
      └── Attention
```

Cognition 是在需要时发生的。

因此：

> **Carapace 是持续存在的，Cognition 是按需发生的，Task 是可以持续存在的。**

这使 Carapace 可以自然地进行注意力切换。

例如：

```text
Task A
↓
正在等待外部结果

突然：
Task B / External Message
↓
High Attention
↓
A 暂停或等待
↓
Carapace 处理 B
↓
B 完成
↓
恢复 A
```

这比单次 Agent Run 更接近持续存在的 AI 主体。

------

## 14. Self State

除了 World State，Carapace 还应该拥有 Self State。

World State 主要回答：

> “世界现在是什么状态？”

Self State 主要回答：

> “我现在是什么状态？”

例如：

```text
Self State

current_focus:
  research

active_tasks:
  - weather_check

pending_attention:
  - new_message

current_cognition:
  waiting_for_tool_result
```

Self State 可以记录：

- 当前关注点
- 当前目标
- 正在执行的任务
- 正在等待的事情
- 最近做出的决定
- 当前 cognition 状态
- 尚未完成的事情

这使 Carapace 不只是“观察世界”，而是拥有对自身活动的持续表示。

------

## 15. 外部世界、WorldState 与认知之间的边界

Carapace 应保持严格的认知边界：

```text
External World
      ↓
Observation / Event
      ↓
WorldState
      ↓
Attention
      ↓
Cognitive Scheduler
      ↓
Carapace Cognition
```

外部系统不应该直接跳过这些层级告诉 Carapace：

> “你应该这么做。”

例如 Food Agent 可以说：

```text
“识别结果：牛肉炒河粉。”
```

但不应该直接决定：

```text
“Carapace 应该提醒用户今天少吃碳水。”
```

后者属于 Carapace 的认知和决策。

这样可以保证 InfoAgent、QQ、Feishu 等系统不会逐渐侵入 Carapace 的核心认知。

------

## 16. Carapace 可以选择“不行动”

Cognition 不应该强制产生 Action。

一次 cognition 可以得到：

```text
Think
↓
No Action
↓
End
```

Carapace 可以观察一个变化，然后认为：

> “这没什么重要的。”

也可以认为：

> “这件事以后再处理。”

因此：

```text
Cognition
├── Respond
├── Tool Call
├── Create Task
├── Update State
├── Retrieve Memory
├── Discover Capability
├── Defer
└── Do Nothing
```

“什么都不做”本身也是一个合理的认知结果。

------

## 17. 资源与 Cognition Budget

由于 Carapace 是 Local-first 系统，LLM 推理资源应该被视为有限资源。

因此 Runtime 应该拥有 Cognitive Budget / Model Scheduling 能力。

例如：

```text
单个 cognition 最大 tool steps
LLM 请求并发限制
低优先级 Attention 延迟
重复 Attention 合并
Background Task 资源限制
Subagent 资源限制
```

这些限制属于 Runtime 的资源管理，而不是 Carapace 的业务逻辑。

目标不是让 Carapace “少思考”，而是：

> **让有限的计算资源优先用于真正值得思考的事情。**

------

## 18. 目标中的完整认知闭环

最终 Carapace 希望形成如下闭环：

```text
                         External World
                               │
                     Observation / Event
                               ↓
                         WorldState
                               ↓
                           Attention
                               ↓
                    Cognitive Scheduler
                               ↓
                        Carapace Cognition
                               │
             ┌─────────────────┼─────────────────┐
             ↓                 ↓                 ↓
         Memory Search   Capability Discovery    Task
             │                 │                 │
             ↓                 ↓                 ↓
          Memory           Tool Calling        Worker
             │                 │                 │
             └─────────────────┼─────────────────┘
                               ↓
                         External Result
                               ↓
                          WorldState
                               ↓
                           Attention
                               ↓
                           Cognition
                                ↓
                               ...

                   ### Phase D 完成状态（2026-09-09）

当前 `External Result → WorldState → Attention → Cognition` 链路中：

```
ActionExecutor
     ↓
ActionResult
     ↓
EventBus.publish({ source: 'internal', type: 'action-result', ... })
```

**已完成**：`ActionResult → EventBus`（Phase D，2026-09-09）。ActionResult 通过 actionExecutor 的末端 bridge 进入 EventBus，作为 `internal:action-result` 事件存在。

**Future Extension Point**：`action-result → Attention → Cognition` 闭环尚未激活。
- 当前 `internal:action-result` 事件没有匹配的 AttentionRule，0 个 AttentionItem 自然消散
- 当 Carapace 拥有**真正改变外部世界**的 action handler 时（真实 act / Task / Capability），在该 handler 成功后，应注册对应的 AttentionRule，使 action-result 能重新进入 `Attention → CognitiveScheduler → Cognition` 路径
- 这是未来真实 act handler 实现时的最小接入点，无需修改 EventBus / WorldStateUpdater / ActionExecutor
- **禁止**为此预留恒为 false 的 AttentionRule（未来有实际 action type 时再添加）

与此同时，Carapace 持续维护：

```text
Identity
Core Principles
Self State
World State
Working Memory
Long-term Memory
Tasks
Attention
```

因此 Carapace 不是“一次一次运行的 Agent”。

它是：

> **一个持续存在于 Runtime 中，通过感知、注意、思考、记忆、行动和再次感知不断形成认知闭环的 AI 主体。**

------

## 19. 设计边界

这份愿景不要求所有能力都立即实现。

它描述的是 Carapace 的目标认知模型，而不是当前版本的实现清单。

现有 Carapace 中已经存在的 EventBus、WorldState、Attention、Memory、Decision、ActionExecutor 等系统不应该因为目标模型的变化而被简单推翻。

后续工作应首先研究：

1. 当前架构与目标模型之间的差距。
2. 哪些现有组件可以直接复用。
3. 哪些组件职责需要重新定义。
4. 哪些组件需要重构。
5. 哪些能力可以延后。
6. 哪些新的基础设施是不可避免的。

尤其需要避免为了追求新的 Agent 概念而进行无必要的重写。

Carapace 的演进原则应该是：

> **保留已经验证有效的 Runtime 基础设施，逐步将 LLM 从“响应生成器”提升为真正的认知核心。**

最终目标不是拥有更多模块，而是让这些模块共同形成一个一致的主体模型。

------

## 20. 最终愿景

Carapace 最终应该让人感觉自己面对的不是：

> “一个会调用工具的大模型。”

而是：

> **“一个一直在那里、知道自己是谁、知道自己现在处于什么状态、能够感知周围发生了什么、会自己决定什么值得关注、需要时会主动回忆和寻找能力，并能够持续完成事情的个人 AI。”**

它不需要对每一件事情都做出反应。

它可以等待、观察、思考、行动、暂停、恢复，也可以选择什么都不做。

Runtime 负责让它持续存在。

WorldState 让它拥有当前世界。

Memory 让它拥有过去。

Attention 让它知道什么值得关注。

Cognition 让它能够理解和思考。

Capability Space 让它知道自己能够做什么。

Task 与 Worker 让它能够持续做事。

而 LLM 则成为这一切之上的核心认知机制。

**这就是 Carapace 希望成为的东西：一个持续存在的、Local-first 的个人 AI 主体。**

---

## 21. 认知连续性方向（2026-11-07）

本节将近期讨论落到 Carapace 的工程方向。目标是模拟一些可观察的认知机制，模块划分只服务于实现、测试和安全边界，不声称对应人脑中的独立器官。

### 21.1 持续感知与可更新认知状态

持续接收信息不等于持续调用 LLM。外部消息、时间信号、任务结果和环境变化应先进入感知路径，并立即更新受限的 Working Memory、WorldState 或待处理事件。当前认知进行中时，普通新消息默认进入上下文增量和认知债务，不无条件取消旧调用。

Cognition 读取带版本号的上下文快照。结果提交时必须校验 `conversationId`、`taskId`、`cognitionId`、`requestId` 和上下文版本；结果过期时只保留可用观察，不直接覆盖较新的状态。

### 21.2 当前意识、意图记忆与外部记忆

Carapace 的关注内容分为三个层次：

| 层次 | 作用 | 生命周期 |
| --- | --- | --- |
| Current Focus / Working Memory | 当前正在处理的主题、假设、工具结果、未完成推理 | 当前认知或短期任务 |
| Intention Memory | 已形成但暂不执行的目标、等待条件、下一步和恢复位置 | 跨认知、可持久化 |
| Long-term / External Memory | 用户事实、经历、知识和外部写下的计划 | 长期，按既有 MemoryStore 语义管理 |

意图不是简单的任务队列。意图需要记录 `goal`、`origin`、`trigger`、`status`、`context`、`nextStep`、`progress`、`createdAt`、`expiresAt`，并支持等待、重新激活、修改、取消、完成和过期。触发条件至少覆盖时间、事件、上下文线索、用户补充和任务结果。

### 21.3 注意力的重新定义

当前 AttentionEngine 仍属于规则评估层：它根据一次 Event/State 输入生成 `AttentionItem[]`，并附带 `action` 标签。它还没有实现当前关注事项的维护、意图唤醒或注意力生命周期。

目标模型中，Attention 应负责把变化标记为值得关注，并管理 `created → pending → noticed → processing → resolved/deferred` 的生命周期；Cognitive Scheduler 再结合优先级、等待条件、认知债务、资源预算和当前运行状态决定何时进行 Cognition。Attention 不直接调用 LLM，也不替 Cognition 做最终行动决定。

### 21.4 认知债务与输入合并

认知债务表示当前 Cognition 启动后产生、尚未被该轮处理的新信息。Scheduler 应允许：

- 短时间连续消息合并为一次增量输入；
- 普通补充消息不取消正在运行的调用；
- 高优先级事件按策略抢占或追加；
- 旧结果完成后基于版本差异决定继续、补充认知、延期或丢弃；
- 没有新消息时，因待激活意图或未完成任务继续认知。

每轮只发送当前认知摘要、增量消息和必要的记忆查询结果，避免反复注入完整历史。

### 21.5 JE V 的定位

JE V 暂定为候选的认知前置层，不作为第二个聊天主体，也不拥有最终回答权。若后续验证它的成本收益，应让它输出受限结构化判断，例如主题、增量信息、缺失条件、建议状态和置信度；Scheduler 根据等待时间、优先级、意图状态和模型资源作最终调度。第一阶段优先用确定性规则、事件合并和结构化状态验证闭环，暂不新增独立模型服务。

### 21.6 与当前实现的差距审计

| 目标机制 | 当前代码依据 | 状态 |
| --- | --- | --- |
| 持续接收并发布外部事件 | `EventBus`、各输入 adapter、`WorldStateUpdater` | 已有基础 |
| 短期近期上下文 | `services/shortTermMemory.ts`，7 天/40 事件/有限主题与任务 | 部分实现，仍是规则快照 |
| 会话原文与幂等 | `services/conversationStore.ts` | 已有，主要服务近期对话 |
| 当前任务与 Action 追踪 | `services/taskState.ts` | 部分实现，单 active task、重启不恢复 |
| Attention 规则评估 | `services/attention.ts` | 已实现，尚无生命周期和意图唤醒 |
| Cognition 调度 | `services/cognitive-scheduler.ts` | Phase A，空闲即立即触发，尚无 batching/defer/债务 |
| Cognition 工作记忆 | `services/cognition-core.ts` 内 session working memory | 部分实现，认知范围内，未形成持久意图 |
| 长期记忆 | `MemoryStore` / `ContextAssembler` | 已有，定位为长期事实，不直接等同 Working Memory |
| 意图记忆与前瞻触发 | 当前无独立 store、schema、状态机 | 尚未实现 |
| 认知结果版本校验 | 现有 request/generation/task 跟踪 | 部分实现，需补上下文版本和迟到结果策略 |

### 21.7 最小演进顺序

1. 先定义 `Intention`、`IntentionStatus`、`Trigger` 和版本化 Working Memory 的类型及不变量。
2. 扩展现有 TaskState/短期状态边界，先支持内存中的意图创建、更新、暂停、恢复、完成、取消和过期；确认 schema 后再决定 JSONL 持久化。
3. 让输入路径立即更新 Working Memory，并为每个认知上下文生成递增版本；Scheduler 引入短窗口合并、认知债务计数和受控 defer。
4. 将意图触发接入已有 EventBus、时间 tick 和 ActionResult，形成 `trigger → attention → scheduler` 路径。
5. 增加恢复测试、迟到结果测试、消息突发测试、无新消息唤醒测试和 token 预算测试。
6. 在上述闭环稳定后，再以可替换 provider 方式评估 JE V；不得让它绕过 Scheduler、ActionExecutor 或既有安全边界。

当前明确不做：为每个意图创建独立定时器、每条消息启动一个 LLM、把所有历史重新塞回 Prompt、把 Attention 规则直接扩展成 Action 决策器、或新增并行的 Manager/执行器层。


------

## 22. Worker Session 与主会话 Context 演进方向（2026-11-22）

本节记录对 DeepSeek Router + Worker 架构的参考与 Carapace 的差异化选择。

### 22.1 参考来源

DeepSeek Harness 团队于 2026-10-31 发布了 Router + Worker 两层架构的技术文章与开源原型（dsh-superagent-prototype，MIT 协议）。其核心设计是：Router 作为持续运行的全局协调层（不持有 Bash 权限，只做调度），Worker 在独立 Session 和目录中执行具体任务，结果通过 Report 回传 Router。

官方实验数据：与中性 prompt 的单 Session 方案相比，Router + Worker 在合成负载下使 P50 完成时间缩短约 39%，P95 缩短约 47%，代价是 cache-read token 消耗约为前者的 3.8 倍。

### 22.2 Carapace 与 DeepSeek 的场景差异

| 维度 | DeepSeek Super-agent | Carapace |
|---|---|---|
| 核心场景 | 并行编码任务管理（多 Ticket 同时跑） | 个人持续 AI 助理（对话、感知、记忆） |
| Router 是否干活 | 不干，连 Bash 都没有 | Carapace 是主体，直接执行大多数任务 |
| Session 模型 | 每个 Ticket 一个独立 Worker Session | 单一主体 carapace-main，串行 Cognition |
| 身份 | Router/Worker 无人格 | Carapace 有身份、人格、记忆 |

DeepSeek 的「Router 不干活」设计是为了防止 Router 被长工具调用阻塞而拖慢所有任务派发。这个理由不适用于 Carapace——Carapace 的日常任务本质上是对话级操作，不存在同等的阻塞风险，且用户始终在和 Carapace 本人说话。

### 22.3 从 DeepSeek 借鉴的具体机制

**Worker Session 隔离**：Worker 拥有独立的 context window、working directory 授权范围和认知预算。Worker 的中间推理步骤不进入 Carapace 主 Working Memory，只有最终 Report 回传。这防止子任务的尝试性操作污染 Carapace 的认知状态。

**Thread Subscription（直接订阅）**：Worker 创建后，后续与该任务相关的消息（如工具回调、追加指令）直接路由到对应 Worker，不需要每次都经过 Carapace 重新判断归属。但订阅不能扩大原始 Mandate 的权限范围。

**Mandate（任务授权）**：Carapace 创建 Worker 时明确授权范围——可访问的目录、可用工具集、最大认知轮次。Worker 不能自行扩大授权；若后续消息超出范围，退回 Carapace 重新评估。

**Inline & Spill（Context as Cache）**：Carapace 的 ContextAssembler 已做四维度上下文组装，但注入策略是暴力截取最近 N 轮。演进方向是：近期必要信息直接 Inline 注入，旧对话只保留摘要和检索指针（Spill），CognitionCore 在推理中按需通过检索获取更早的历史，而不是每次全量注入。这与 §5 中「Memory 是 Carapace 可以主动探索的认知空间」一致。

**Router Batching**：CognitiveScheduler 的合并窗口（Phase 8.C）已实现类似机制，可复用于 Worker 结果批量回传处理。

### 22.4 主会话 Context 的中间层问题

当前 ConversationStore 存储近期消息原文，注入最近 N 轮。几天前的对话既不在近期窗口内，ReflectionEngine 也不一定将其提炼为长期记忆，这段内容处于两者之间的盲区。

解决这个盲区有两条技术路径：

**摘要折叠（Spill）**：消息溢出窗口时，对溢出部分生成摘要段落作为记忆折叠点插入 context，而不是直接丢弃。这与 DeepSeek 的 Spill 机制类似，但不依赖 KV cache 结构，适合 Carapace 的 JSONL 存储模型。

**Chain of Recall（按需检索）**：CognitionCore 在推理中发现需要更早上下文时，主动查询 ConversationStore 或 MemoryStore，而非每次全量注入。这与 §5 中「Memory 是 Carapace 可以主动探索的认知空间」的设计一致。两种路径可以结合使用：折叠处理近期溢出，Chain of Recall 处理更深的历史追溯。

### 22.5 不借鉴的部分

- Router 不给工具权限：Carapace 是个人助理，需要自己直接执行工具调用。
- Worker = 独立 OS 用户：Carapace 是 local-first 单用户系统，不需要 OS 级进程隔离。
- GitHub-centric 的 Source/Trigger/Ticket 模型：Carapace 的事件源是 IM、日历、文件系统，不是代码仓库。
- 把长期记忆问题交给 Inline & Spill 完全解决：DeepSeek 明确承认跨月记忆仍是未解问题，Carapace 通过 MemoryStore + ReflectionEngine 有独立的解法路径。