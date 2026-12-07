# Campus Crawler InfoAgent 设计文档

> 状态：**Pull、只读 Action 和可选每日定时抓取已实现；真实完整对话待验证**（`plugins/info-agents-campus.ts`、`plugins/campus-notices-action.ts`、`plugins/campus-notice-schedule.ts`；MCP 服务器 `modules/campus-crawler-mcp/`）
> 日期：2026-11-17
> 前置依赖：`guide/branch/info-agent/carapace-stdio-mcp-client.md`（stdio MCP 客户端基座）
> 关联：`modules/campus-crawler-mcp/`（已完成的 MCP 服务器）

---

## 当前接入状态（2026-11）

默认关闭，需显式启用：

```dotenv
CARAPACE_STDIO_MCP_ENABLED=1
CARAPACE_RUNTIME_ENABLED=1
CARAPACE_ACTION_ENABLED=1
CARAPACE_STDIO_MCP_SERVERS='{"campus":{"command":"node","args":["D:/vibeCoding/Project_ORCA/modules/campus-crawler-mcp/src/server.js"]}}'
CARAPACE_CAMPUS_AGENT_ENABLED=1
# 可选：启用重庆时间每天 08 时抓取
CARAPACE_CAMPUS_DAILY_ENABLED=1
```

- MCP 依赖需分别在 `app-cordis` 和 `modules/campus-crawler-mcp` 目录安装；子进程只继承 MCP SDK 默认环境变量及显式配置的 `env`，不放敏感信息。
- `campus.notices` 当前可通过 InfoExecutor 调用，启用 Runtime Action 时也注册为模型可见的只读 Action。
- 抓取成功会写入校园记录；正文成功后会补全原有列表记录；写档失败返回 `STORE_FAILED`，已写入的记录不会回滚。
- 设置 `CARAPACE_CAMPUS_DAILY_ENABLED=1` 后，通过心跳在重庆时间每天 08 时调用一次；去重状态仅在进程内保存，重启后可能重复调用。待处理事项尚未接入，真实模型选择工具到最终用户回复的完整对话尚未验证。
- 验证：`node scripts/smoke-stdio-mcp.mjs`、`node scripts/smoke-campus-infoagent.mjs`、`node scripts/smoke-campus-action.mjs`。2026-11-22 通过 stdio 直接调用真实校园 MCP，返回两条通知；未验证真实对话或定时落盘。

---

## 1. 定位

Campus Crawler InfoAgent 是 Carapace 获取重庆邮电大学教务处通知的信息能力，基于已有的 `modules/campus-crawler-mcp` 服务实现。它是 InfoAgent 框架的第一个 MCP 后端实例，用于验证 stdio MCP 基座的完整性。

**职责：**
- 将 `modules/campus-crawler-mcp` 的 `campus_notices_fetch` 工具包装为 Carapace InfoAgent
- 提供 Pull 模式查询（Carapace 主动获取通知列表）
- Pull 成功后尝试写入 InfoRecordStore
- 通过只读 Action 向 LLM 暴露能力；完整对话尚未验证
- 可选地在每天 08 时触发抓取；通知主动推送留待后续设计

**不做什么：**
- 不爬取需要登录的内容（作业、成绩、课表）
- 不对外部网站执行写操作；Pull 成功后可在本地写入通知档案
- 不直接回复用户（由 Carapace 汇总后回复）
- 不处理飞书/QQ 消息（只提供信息能力）

---

## 2. 架构位置

```
用户消息："最近有什么教务通知？"
  ↓
Carapace CognitionCore 选择 campus.notices Action（完整对话待验证）
  ↓
ActionExecutor → InfoExecutor → campus.notices InfoAgent
  ↓
┌────────────────────────────────────────────────────┐
│ Campus InfoAgent (MCP 适配器)                      │
│  ↓                                                 │
│ StdioMcpClientManager.callTool('campus', ...)     │
│  ↓                                                 │
│ campus-crawler-mcp 子进程                          │
│  - 爬取 https://jw.cqupt.edu.cn/                   │
│  - 解析通知列表                                     │
│  - 返回结构化 JSON                                 │
└────────────────────────────────────────────────────┘
  ↓
返回 InfoResult {ok:true, data:[...]}
  ↓
写档案（InfoRecordStore.append({namespace:'campus', type:'notice', payload:...})）
  ↓
Carapace 汇总 + 回复用户
```

---

## 3. InfoAgent 元信息

### 3.1 注册信息

当前元信息采用 InfoExecutor 支持的 JSON Schema 子集，`modes: ['pull']`、`backend: 'mcp'`、`timeoutMs: 180000`、`isConcurrencySafe: true`。输入 `limit` 为 1–10 的整数，默认 5；`includeContent` 为布尔值，默认 false。Agent 在调用后校验 MCP 返回的数据，具体契约以 `app-cordis/src/plugins/info-agents-campus.ts` 为准。

### 3.2 Prompt 注入（给 LLM 看的能力描述）

Action 的 `llmDescription` 由运行时技能目录暴露给模型，说明通知来源、参数和外部网页内容的不可信边界。是否在真实对话中被选择并形成最终回复尚未验证。

---

## 4. Pull 模式实现

### 4.1 execute() 逻辑

以下为流程示意，不是可直接调用的实现：实际 MCP 管理器和档案库在创建 Agent 时注入；写档时会去重，写档失败返回 `STORE_FAILED`，详见 §5.2。解析失败返回 `BAD_OUTPUT`。

```typescript
// 流程伪代码
async function execute(req: InfoRequest, deps: AgentDeps): Promise<InfoResult> {
  const { limit = 5, includeContent = false } = req.input
  
  // 1. 调用 MCP 工具
  const startMs = Date.now()
  const result = await deps.mcpManager.callTool('campus', {
    name: 'campus_notices_fetch',
    arguments: { limit, includeContent }
  })
  
  // 2. 错误处理
  if (!result.ok) {
    return {
      ok: false,
      error: {
        code: result.error.code,
        message: result.error.message,
        retryable: isRetryableError(result.error.code)
      }
    }
  }
  
  // 3. 解析 MCP 返回的 JSON
  const rawText = result.content[0]?.text
  if (!rawText) {
    return { ok: false, error: { code: 'EMPTY_RESPONSE', message: 'MCP returned no content', retryable: false } }
  }
  
  const data = JSON.parse(rawText)
  
  // 4. 写档案（Pull 模式也写档，供后续查询复用）
  if (deps.store && data.notices?.length > 0) {
    for (const notice of data.notices) {
      await deps.store.append({
        id: randomUUID(),
        namespace: 'campus',
        type: 'notice',
        ts: Date.now(),
        source: 'cqupt-jwc',
        urgency: 0,  // 静默入库
        payload: notice,
        ttlDays: 30  // 通知保留 30 天
      })
    }
  }
  
  return {
    ok: true,
    data,
    tookMs: Date.now() - startMs,
    source: 'cqupt-jwc'
  }
}
```

### 4.2 错误码映射

| MCP 错误码 | InfoAgent 错误码 | retryable | 说明 |
|---|---|---|---|
| `NOTICE_LAYOUT_CHANGED` | `NOTICE_LAYOUT_CHANGED` | false | 网站结构变化，需更新爬虫代码 |
| `NOTICE_HTTP_*` | 原错误码 | true | HTTP 错误 |
| `NOTICE_RESPONSE_TOO_LARGE` | 原错误码 | false | 返回内容超限 |
| `NOTICE_URL_REJECTED` | 原错误码 | false | URL 验证失败 |
| `NOTICE_FETCH_FAILED` | 原错误码 | true | 网络错误或未知错误 |
| `MCP_NOT_READY` / `MCP_ERROR` / `TIMEOUT` | 原错误码 | true | MCP 不可用或调用超时 |
| 无法解析或不符合结构的结果 | `BAD_OUTPUT` | false | MCP 返回数据无效 |

---

## 5. 档案写入与定时抓取

### 5.1 定时抓取

启用 `CARAPACE_CAMPUS_DAILY_ENABLED=1` 并注册校园 Agent 后，`campus-notice-schedule` 监听调度心跳，在重庆时间 08 时调用 `campus.notices`，每次最多获取 10 条。每个进程在同一天的 08 时最多触发一次；失败不会在当日重试，进程重启后可能再次触发。该机制不提供自定义时间表或跨进程持久去重。

### 5.2 档案去重

**当前策略：**
- 单个 Agent 实例串行处理写入，并在 `campus` / `notice` 记录中按 URL 查重；记录 ID 使用随机 UUID。
- 已存在的通知通常跳过；新结果有正文而旧记录没有时，追加使用 `supersedes` 指向旧记录的新记录。
- 该去重只在单个实例内串行化，不保证跨进程原子去重，也不跟踪已有正文的后续修改。

**TTL 策略：**
- 通知记录 `ttlDays: 30`；过期记录可通过 `pruneExpired()` 清理。
- 框架启动时执行清理；每天 04:00 的定期清理尚未实现。

### 5.3 urgency 门控

当前 Pull 写入的通知记录 `urgency: 0`（静默入库），不主动推送给用户。

**未来扩展（Phase 9 后续：自主 Briefing）：**
- 如果通知标题包含"紧急""重要""必读"等关键词 → `urgency: 1`（进入待汇报队列）
- Carapace 在下次对话时自动检索 `urgency: 1` 的记录，在回复中提及

---

## 6. InfoRecordStore Schema

### 6.1 Record 结构

```typescript
// 单条通知记录
interface CampusNoticeRecord {
  id: string           // 随机 UUID
  namespace: 'campus'
  type: 'notice'
  ts: number           // 抓取时间（毫秒）
  source: 'cqupt-jwc'
  urgency: 0
  payload: {
    title: string
    url: string
    publishedAt: string | null  // YYYY-MM-DD
    content?: string | null      // 正文（仅 includeContent=true 时有）
    contentStatus?: 'success' | 'unavailable'
  }
  ttlDays: 30
}
```

### 6.2 查询示例

**查询最近 7 天的通知：**
```typescript
const records = await ctx.infoStore.query({
  namespaces: ['campus'],
  types: ['notice'],
  from: Date.now() - 7 * 86400_000,
  limit: 20
})
```

**按关键词搜索：**
```typescript
const records = await ctx.infoStore.query({
  namespaces: ['campus'],
  types: ['notice'],
  keyword: '考试',  // 在 payload.title 或 payload.content 中搜索
  limit: 10
})
```

---

## 7. 集成点

### 7.1 配置

```bash
# .env
CARAPACE_STDIO_MCP_ENABLED=1
CARAPACE_STDIO_MCP_SERVERS='{"campus":{"command":"node","args":["D:/vibeCoding/Project_ORCA/modules/campus-crawler-mcp/src/server.js"]}}'

CARAPACE_RUNTIME_ENABLED=1
CARAPACE_ACTION_ENABLED=1
CARAPACE_CAMPUS_AGENT_ENABLED=1
```

### 7.2 插件注册

```
app-cordis/src/plugins/info-agents-campus.ts
  → 注册 campus.notices InfoAgent，依赖 ctx.stdioMcp、ctx.infoAgents、ctx.infoStore
app-cordis/src/plugins/campus-notices-action.ts
  → 注册只读 Action，依赖 ActionExecutor 和 InfoAgent 框架
```

### 7.3 Cordis 依赖链

```
stdioMcpPlugin (基础，已实现)
  ↓
infoAgentsPlugin (框架层，已实现)
  ↓
infoCampusPlugin (业务层，已实现)
```

---

## 8. 用户交互示例

### 8.1 主动查询

**用户：** 最近有什么教务通知？

**Carapace 内部流程：**
1. CognitionCore 理解意图 → 需要 campus 信息
2. 选择 campus.notices Action（真实模型选择尚未验证）
3. Action 通过 InfoExecutor 调用 InfoAgent；当前不做 6 小时缓存判断
4. 返回 5 条通知
5. Carapace 汇总

**Carapace 回复：**
> 最近的教务通知有：
> 1. 关于 2026 年秋季学期期末考试安排的通知（11-15 发布）
> 2. 重庆邮电大学 2026 年度创新创业项目申报通知（11-14 发布）
> 3. 关于开展 2026 年度优秀毕业设计评选的通知（11-12 发布）
> 
> 详情可以访问教务处官网查看完整内容。

### 8.2 定时抓取 + 被动提及（未来设想）

**背景：** 定时规则在 08:00 抓取到一条新通知

**用户（10:00）：** 今天天气怎么样？

**Carapace 内部流程：**
1. 回答天气
2. 检查 `urgency: 1` 的待汇报记录 → 未来功能，MVP 阶段无
3. 正常回复

**MVP 阶段回复：**
> 今天重庆多云，12-18°C。

**Phase 9 后续（自主 Briefing）后回复：**
> 今天重庆多云，12-18°C。
> 
> 顺便提醒你，今天早上教务处发布了一条关于期末考试安排的通知，可能需要关注。

---

## 9. 安全与隐私

### 9.1 数据边界

- 只爬取 `https://jw.cqupt.edu.cn/` 公开页面（无需登录）
- 不存储用户个人信息（学号、成绩、课表）
- 通知内容是公开信息，不加密存储

### 9.2 爬取频率限制

- 每天 08:00 的可选抓取由调度心跳触发，重启后当日可能重复调用。
- 当前不设用户查询频率限制；单次 HTTP 请求超时 15 秒，Agent 和 MCP 工具调用各设 180 秒超时。
- 不支持用户自定义定时规则。

### 9.3 错误隔离

- MCP 子进程崩溃不影响 Carapace 主进程
- 爬取失败时返回错误，不阻塞 Carapace 回复其他内容
- 档案写入失败返回 `STORE_FAILED`，此前已写入的记录保留。

---

## 10. 验收标准

以下为验收目标，不能仅凭组件测试推断真实对话通过。当前 smoke 覆盖注册、模拟 Pull、错误、写档、去重、TTL、模拟正文和并发；C6 尚未实现，C8 完整真实对话尚未验证。真实站点返回数量取决于网站实际数据。

| 测试组 | 覆盖点 |
|---|---|
| **C1 注册** | InfoAgentRegistry.list() 包含 `campus.notices` |
| **C2 Pull 调用** | execute({limit:5}) → 返回至多 5 条有效通知 |
| **C3 错误处理** | 模拟网站不可达 → 返回 `{ok:false, retryable:true}` |
| **C4 档案写入** | Pull 成功后 → InfoRecordStore.query() 能查到记录 |
| **C5 去重** | 连续两次 Pull → 档案中同一通知只有一条记录 |
| **C6 定时抓取** | 手动触发规则 → execute() 自动调用 → 档案更新 |
| **C7 TTL 清理** | 创建 31 天前的记录 → pruneExpired() → 记录被删除 |
| **C8 Carapace 集成** | Carapace 对话中询问通知 → LLM 选择 campus.notices → 正常回复 |
| **C9 includeContent** | execute({includeContent:true}) → 返回正文 → contentStatus='success' |
| **C10 并发** | 同时触发 3 个 Pull 请求 → 全部成功 |

---

## 11. 未实现功能（MVP 边界）

- 通知分类（考试/课程/活动/讲座）
- 通知重要性自动判断（关键词提取 → urgency 调整）
- 用户订阅特定类型通知
- 通知正文的 markdown 格式化
- 通知附件下载
- 多校区、多学院通知源
- 需要登录的个人作业/成绩查询
- 通知变更追踪（编辑/删除检测）

---

## 12. 扩展方向

### 12.1 多信息源（Phase 9.C）

在同一框架下接入其他教育信息源：

- **图书馆通知**：`library.notices`（cqupt.edu.cn/lib）
- **校园新闻**：`campus.news`（news.cqupt.edu.cn）
- **学院通知**：`college.notices`（按学院分 namespace）

### 12.2 智能汇总（Phase 9 后续：LLM Reflection）

定时抓取后，用 LLM 生成通知摘要：

```
本周重要通知（11-11 至 11-17）：
- 考试：期末考试 12-20 开始，考场安排已公布
- 活动：创新创业项目申报截止 11-25
- 课程：下学期选课 11-30 开放
```

### 12.3 个性化过滤（需用户配置）

用户可配置关注的通知类型：

```bash
CARAPACE_CAMPUS_KEYWORDS='考试,选课,毕业设计'
```

只有包含这些关键词的通知才设置 `urgency: 1`。

---

## 13. 依赖关系

```
campus-crawler-mcp (已完成)
  ↓
stdio MCP 客户端基座 (已实现)
  ↓
InfoAgent 框架 (已实现)
  ├─ InfoAgentRegistry
  ├─ InfoExecutor
  └─ InfoRecordStore
  ↓
Campus InfoAgent (本文档，已实现)
```
