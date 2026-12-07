# CognitionCore Tool Calling 迁移方案

> 状态：设计阶段（v2，2026-11-27，已纳入审查意见修订）
> 关联：`app-cordis/src/services/cognition-core.ts`、`app-cordis/src/services/llm.ts`、`app-cordis/src/types/action.ts`、`guide/mainline/decisions.md`

---

## 1. 背景与动机

### 1.1 现有协议的问题

CognitionCore 当前让模型在文本中输出自定义 JSON（`CognitionDecision`），运行时用正则/JSON.parse 提取后分派给 ActionExecutor。

**真实痛点：**

1. **解析脆弱**：模型偶尔输出 markdown 包裹、中文引号、尾随逗号，每次失败都是一次 Cognition 浪费，代码里有专门的容错逻辑。

2. **训练错位**：DeepSeek-V3 / Qwen 等模型对原生 `tools` 参数格式做过专项 RLHF 训练，function call 输出的可靠性和参数填充质量高于自定义 JSON。

3. **与愿景冲突**：`carapace-final-target.md` §10 要的是"LLM 从 Capability Space 发现能力 → 取 Tool Schema → Function Calling"。自定义 JSON 是这个方向的手工模拟，迁移是消除技术债，不是新功能。

### 1.2 什么不变

**执行链路完全不变。** 只改"模型怎么表达意图"这一层：

```
现在：  模型 → 自定义 JSON 解析 → ActionRegistry → schema 校验 → 确认 → ActionExecutor
改后：  模型 → SDK tool_calls 结构 → ActionRegistry → schema 校验 → 确认 → ActionExecutor
```

`requiresConfirmation`、Action fingerprint 幂等、`continuationBudget`、IntentionStore、所有 ActionHandler 实现均不受影响。

---

## 2. 实际接入点（已审查修订）

> **注意**：原始草案指向 `cognition-core-plugin.ts`，这是错误的。

经代码审查，实际改动位置：

| 文件 | 职责 | 改动内容 |
|---|---|---|
| `app-cordis/src/services/llm.ts` | LLM 客户端，当前只发送 `messages` 等基础字段，只读 `message.content` | **新增**：可选 `tools` 参数传递；可选读取 `tool_calls` 响应字段 |
| `app-cordis/src/services/cognition-core.ts` | 主要请求构造、重试和输出解析逻辑所在 | **改动**：构造请求时传入 tools 列表；解析响应时优先读 `tool_calls`，fallback 到现有 JSON 解析 |
| `app-cordis/src/types/action.ts` | ActionHandler 接口 | **新增**：可选 `parameters` 字段（JSON Schema） |
| 各 ActionHandler 实现文件 | 具体 handler | **按需补充** `parameters`（可增量迁移） |

**不改动**：`cognition-core-plugin.ts`（只做 Cordis 生命周期注册）、`cognition-output-plugin.ts`（下游消费不变）、所有 ActionHandler 的 `execute()` 实现。

---

## 3. 目标设计

 ### 3.1 LlmClient 扩展

 `llm.ts` 现有接口只处理 `message.content`，需要增加可选的结构化能力：

 ```typescript
 interface LlmRequestOptions {
   messages: ChatMessage[]
   // 新增，可选
   tools?: OpenAITool[]
   tool_choice?: 'auto' | 'required' | { type: 'function'; function: { name: string } }
 }

 interface LlmResponse {
   content?: string              // 现有文本回复（ConversationDecision 路径）
   tool_calls?: OpenAIToolCall[] // 新增，存在时优先处理
 }
 ```

 > **注意**：现有 CognitionCore 的普通回复协议是 `ConversationDecision`，不只是 JSON Action 解析。fallback 路径应退回完整的 `ConversationDecision` 解析逻辑，不只是 JSON Action 解析。

 ### 3.2 ActionHandler 新增 parameters 字段（仅非 MCP handler）

 只有同时声明 `llmDescription` **和** `parameters` 的非 MCP handler 才会通过此路径暴露给模型。

 ```typescript
 interface ActionHandler {
   // 现有字段不变...
   llmDescription?: string

   /**
    * 该 Action 的参数 JSON Schema（仅非 MCP handler 使用）。
    * 必须与 execute() 实际接受的参数结构严格一致。
    * MCP 工具走独立路径（见 §3.6），不经过此字段。
    */
   parameters?: {
     type: 'object'
     properties: Record<string, { type: string; description: string; enum?: string[] }>
     required?: string[]
   }
 }
 ```

 ### 3.3 控制语义完整映射表（实施前必须落定）

 > **前置条件**：此映射表必须在实施前逐项核对，不可推迟到实现时验证。

 现有 CognitionCore 的控制语义不只有三个，完整映射如下：

 | 现有控制语义 | 来源 | 对应 Tool / 处理方式 | 备注 |
 |---|---|---|---|
 | `{ kind: 'message', next: 'continue' }` | ConversationDecision | `send_reply` + `next: 'continue'` | 发送后继续循环 |
 | `{ kind: 'message', next: 'done' }` | ConversationDecision | `send_reply` + `next: 'done'` | 发送后结束 |
 | `{ kind: 'wait', reason }` | CognitionDecision | `pause_cognition` | 暂停等待外部事件 |
 | `{ kind: 'complete', reason }` | CognitionDecision | `complete_task` | 任务完成，结束循环 |
 | `no_action` / 静默 | CognitionDecision | 模型直接文本回复（不调用任何 tool）| tool_choice: 'auto' 时模型可选择不调工具 |

 **关键约束**：`no_action` 和静默结果不能被 `pause_cognition` 或 `complete_task` 吸收——语义不同，前者是"本轮不需要任何动作"，后两者分别是"等待"和"完成"。tool_choice: 'auto' 策略可以让模型自然表达静默（直接输出文本或空回复），fallback 路径负责识别。

### 3.4 tool_choice 策略

**不使用 `tool_choice: 'required'`** 作为默认策略。理由：强制每轮必须调用工具会让普通回答、继续对话和静默等待都必须伪装成工具调用，不符合现有认知语义。

实际策略：

- 默认：`tool_choice: 'auto'`（让模型自主决定是调用工具还是直接回复）
- 存在待确认的具体 Action 时：`tool_choice: { type: 'function', function: { name: 'xxx' } }`（引导模型选择特定工具）
- 普通对话不干预，模型可以直接输出文本（此时 fallback 到现有路径）

 ### 3.5 显式 toolNameToAction 映射

 **不使用字符串替换**（下划线 ↔ 点号）。像 `luckin.coffee.queryShopList` 这类名称字符串替换无法可靠还原。

 实现方式：构建 tools 列表时同步建立 `toolNameToAction: Map<string, string>`，解析时直接查表。tool name 可以是任意合法标识符，不要求与 action name 有任何字符串关系。

 ### 3.6 MCP 工具独立路径（不经过 ActionHandler.parameters）

 MCP 工具在运行时动态发现，其 schema 来自 `tools/list` 响应，可能包含复杂 JSON Schema（`$ref`、`oneOf`、嵌套 `object` 等）。把动态 schema 塞进 `ActionHandler.parameters`（静态类型）会丢失这些特性。

 **MCP 工具单独路径：**

 ```typescript
 // 构建 tools 列表时，MCP 工具直接从注册时保存的原始 schema 生成
 function buildMcpTools(mcpRegistry: McpToolRegistry): OpenAITool[] {
   return mcpRegistry.list().map(tool => ({
     type: 'function',
     function: {
       name: tool.registeredName,         // 注册时确定的唯一名称
       description: tool.description,
       parameters: tool.inputSchema       // 直接使用运行时 tools/list 返回的原始 schema
     }
   }))
 }
 ```

 MCP 工具的参数校验仍由现有 MCP 层负责（`tools/call` 前的 schema 校验），不额外在 ActionHandler 层重复校验。

 ---

## 4. Provider 兼容与 fallback

### 4.1 能力检测

fallback 不能只看一个全局开关。Carapace 有不同 LLM 后端，tool calling 支持取决于 provider、模型和 `tool_choice` 行为，不能假设"API 兼容"就代表工具调用兼容。

```typescript
interface LlmProviderCapabilities {
  toolCalling: boolean         // 是否支持 tools 参数
  toolChoiceRequired: boolean  // 是否支持 tool_choice: 'required'
  parallelToolCalls: boolean   // 是否支持一次返回多个 tool_calls
}
```

能力可以通过配置声明，也可以在首次请求后根据响应探测。

 ### 4.2 安全 fallback（三态区分）

 **不要把"没有 tool_calls"一概当作 provider 不支持并 fallback。** 模型可能正常选择了文本回复，也可能是接口忽略了 `tools` 参数；后者若直接解析文本，会掩盖配置问题。

 三种路径必须区分并分别记录：

 ```typescript
 type ResponsePath =
   | 'tool_call'              // 正常：模型返回 tool_calls
   | 'plain_reply'            // 正常：模型选择文本回复（tool_choice: auto 下的合法选择）
   | 'tools_ignored'          // 异常：发送了 tools 但响应无 tool_calls 且无标记 → 记 warn，可能掩盖配置问题

 function parseResponse(response: LlmResponse, caps: LlmProviderCapabilities, ctx: RequestContext): CognitionDecision {
   if (response.tool_calls && response.tool_calls.length > 0) {
     ctx.path = 'tool_call'
     return parseToolCall(response.tool_calls[0], toolNameToAction)
   }
   if (caps.toolCalling) {
     // provider 声称支持且请求已带 tools：模型自主选择文本回复
     ctx.path = 'plain_reply'
     return parseConversationDecision(response.content ?? '')
   }
   // 工具模式未启用或 provider 不支持：走现有完整 ConversationDecision 解析
   ctx.path = 'tools_ignored'
   logger.warn('tools sent but no tool_calls returned; falling back to ConversationDecision parsing')
   return parseConversationDecision(response.content ?? '')
 }
 ```

 **fallback 解析目标是 `ConversationDecision`**（现有普通回复协议），不只是 JSON Action 解析。

 ### 4.3 模型兼容性（待实测标注）

 > 本方案默认 `tool_choice: 'auto'`，下表 `tool_choice: required` 列不构成实施前置条件，仅供后续需要强制调用时参考。

 | 模型 / Provider | Tool Calling | 依据 |
 |---|---|---|
 | DeepSeek-V3 API | ✅ | 官方文档声明支持；实施时需实际探测验证 |
 | Qwen 系列 API | ✅ | 官方文档声明支持；实施时需实际探测验证 |
 | Ollama 本地 | ⚠️ | 依模型而定，必须运行时探测，不做假设 |

 所有 provider 的 tool calling 能力在接入时以实际探测为准，表格中的声明仅为初始预期。

---

## 5. 未暴露的 handler 和增量迁移

**不能把全部 Action 一次塞给模型。** 大量 handler 目前没有 `parameters` schema，或参数定义不完整。强行全部暴露会让模型面对不完整的参数定义，输出质量反而下降。

**增量迁移策略：**

1. **第一批（验证可行性）**：仅接入 `memory.remember`、`notify`、`reminder.set` 等 schema 明确的 handler，以及 MCP 工具（schema 来自 `tools/list`）
2. **后续批次**：每新增一个 handler 的 `parameters` 就增加对应 smoke 测试，确保 schema 与 execute() 实现一致
3. **没有 `parameters` 的 handler** 继续不暴露给模型，功能不受影响

---

## 6. 阻塞项（实施前需解决）

**ReminderStore 类型错误**：当前完整构建被未提交的 ReminderStore 类型错误阻塞，无法确认 tool calling 改动后的全项目检查状态。在此问题解决前，不应启动 `cognition-core.ts` 的改动。

---

## 7. 实施顺序

1. **解决 ReminderStore 类型错误**，确保 `npm run build` + `npm run typecheck` 通过
2. `llm.ts` 新增可选 `tools` / `tool_calls` 字段支持，不改变现有行为
3. `action.ts` 中 `ActionHandler` 新增可选 `parameters` 字段
4. 实现 `buildToolsForCognition()` + `toolNameToAction` Map
5. `cognition-core.ts` 解析逻辑新增 `tool_calls` 路径，保留 JSON fallback；`tool_choice` 默认 `auto`
6. 给第一批 3–5 个 handler 补充 `parameters`（包含至少一个 MCP 工具，复用 `tools/list` schema）
7. smoke 测试验证（TC-1 至 TC-9）

---

## 8. 验收标准

| 测试 | 验收条件 |
|---|---|
| TC-1 类型检查 | `npm run typecheck` 通过，新增字段声明正确 |
| TC-2 Tool Schema 生成 | `buildToolsForCognition(registry)` 输出包含控制 tool 和 ActionHandler tool 的正确列表 |
| TC-3 send_reply 解析 | `tool_calls[0].function.name === 'send_reply'` → `{ kind: 'message' }` |
| TC-4 ActionHandler 调用 | tool_call 经 `toolNameToAction` Map 查表 → ActionExecutor 收到正确 ActionExecution |
| TC-5 pause_cognition | → `{ kind: 'wait' }` |
| TC-6 complete_task | → `{ kind: 'complete' }` |
| TC-7 requiresConfirmation 不变 | tool calling 触发的 Action 仍走确认链路 |
| TC-8 fallback | 模型返回纯文本（无 tool_calls）时，退回 JSON 解析路径，行为与迁移前一致 |
| TC-9 MCP schema 复用 | MCP 工具的 `parameters` 来自运行时 `tools/list`，不手写 |
| TC-10 smoke | 现有 `smoke:cognition-core` 通过 |

---

## 9. 未来扩展

本次迁移只解决可靠性问题，不实现 §10 Capability Space 的语义发现。

未来 Capability Discovery 建在本次迁移基础上：模型先调用 `discover_capabilities(query)` tool 检索相关 Action，再动态注入返回的 tool schema，而不是一次性把所有 tool 注入 prompt。这是 Phase 9.C（InfoAgent 框架）之后的自然延伸，不影响本次改动。
