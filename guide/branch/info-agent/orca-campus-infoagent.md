# Campus Crawler InfoAgent 设计文档

> 状态：**已实现**（`plugins/info-agents-campus.ts` + `plugins/campus-notices-action.ts`；MCP 服务器 `modules/campus-crawler-mcp/` 已完成）
> 日期：2026-11-17
> 前置依赖：`guide/branch/info-agent/orca-stdio-mcp-client.md`（stdio MCP 客户端基座）
> 关联：`modules/campus-crawler-mcp/`（已完成的 MCP 服务器）

---

## 当前接入状态（2026-11）

默认关闭，需显式启用：

```dotenv
ORCA_STDIO_MCP_ENABLED=1
ORCA_RUNTIME_ENABLED=1
ORCA_ACTION_ENABLED=1
ORCA_STDIO_MCP_SERVERS='{"campus":{"command":"node","args":["D:/vibeCoding/Project_ORCA/modules/campus-crawler-mcp/src/server.js"]}}'
ORCA_CAMPUS_AGENT_ENABLED=1
```

- MCP 依赖需分别在 `app-cordis` 和 `modules/campus-crawler-mcp` 目录安装；子进程只继承 MCP SDK 默认环境变量及显式配置的 `env`，不放敏感信息。
- `campus.notices` 当前可通过 InfoExecutor 调用，启用 Runtime Action 时也注册为模型可见的只读 Action。
- 抓取成功会尝试写入校园记录；正文成功后会补全原有列表记录；写档失败不会导致 Pull 失败。
- 定时规则与待处理事项尚未接入；真实模型选择工具 → 结果回流 → 最终用户回复的完整对话尚未验证。
- 验证：`node scripts/smoke-stdio-mcp.mjs`、`node scripts/smoke-campus-infoagent.mjs`、`node scripts/smoke-campus-action.mjs`。

---

## 1. 定位

Campus Crawler InfoAgent 是 Orca 获取重庆邮电大学教务处通知的信息能力，基于已有的 `modules/campus-crawler-mcp` 服务实现。它是 InfoAgent 框架的第一个 MCP 后端实例，用于验证 stdio MCP 基座的完整性。

**职责：**
- 将 `modules/campus-crawler-mcp` 的 `campus_notices_fetch` 工具包装为 Orca InfoAgent
- 提供 Pull 模式查询（Orca 主动获取通知列表）
- 提供 Push 模式写档（定时抓取新通知并写入 InfoRecordStore）
- 在 Orca 对话中可被 LLM 发现和调用

**不做什么：**
- 不爬取需要登录的内容（作业、成绩、课表）
- 不执行任何写操作（只读信息源）
- 不直接回复用户（由 Orca 汇总后回复）
- 不处理飞书/QQ 消息（只提供信息能力）

---

## 2. 架构位置

```
用户消息："最近有什么教务通知？"
  ↓
Orca CognitionCore 理解意图
  ↓
查档案（InfoRecordStore.query({namespace:'campus', type:'notice'})）
  ↓
档案未命中（或太旧，> 6h）
  ↓
派活（InfoExecutor.execute({agent:'campus.notices', input:{limit:5}})）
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
Orca 汇总 + 回复用户
```

---

## 3. InfoAgent 元信息

### 3.1 注册信息

```typescript
// 伪代码示例
const campusNoticesAgent: InfoAgent = {
  meta: {
    name: 'campus.notices',
    description: '获取重庆邮电大学教务处公开通知列表（最近发布的课程、考试、活动通知）',
    tags: ['education', 'campus', 'notice', 'cqupt'],
    
    inputSchema: z.object({
      limit: z.number().int().min(1).max(10).default(5)
        .describe('返回通知数量，1-10'),
      includeContent: z.boolean().default(false)
        .describe('是否包含通知正文（会增加请求时间）')
    }),
    
    outputSchema: z.object({
      sourceId: z.literal('cqupt-jwc'),
      fetchedAt: z.string(),  // ISO 8601
      notices: z.array(z.object({
        title: z.string(),
        url: z.string(),
        publishedAt: z.string().nullable(),  // YYYY-MM-DD
        content: z.string().nullable().optional(),
        contentStatus: z.enum(['success', 'unavailable']).optional()
      }))
    }),
    
    modes: ['pull', 'push'],
    recordTypes: ['notice'],
    
    kind: 'tool',
    timeoutMs: 30000,  // 单次爬取最多 30s
    isConcurrencySafe: true,  // 只读操作，可并发
    costHint: 'free'
  },
  
  execute: async (req, deps) => {
    // 实现见 §4
  }
}
```

### 3.2 Prompt 注入（给 LLM 看的能力描述）

当 LLM 需要选择信息源时，`campus.notices` 会以以下形式注入 prompt：

```
【可用信息源】

campus.notices
  获取重庆邮电大学教务处公开通知列表（最近发布的课程、考试、活动通知）
  参数：
    - limit: 返回通知数量，1-10，默认 5
    - includeContent: 是否包含通知正文（会增加请求时间），默认 false
  标签：education, campus, notice, cqupt
```

---

## 4. Pull 模式实现

### 4.1 execute() 逻辑

```typescript
// 伪代码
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
| `NOTICE_LAYOUT_CHANGED` | `LAYOUT_CHANGED` | false | 网站结构变化，需更新爬虫代码 |
| `NOTICE_HTTP_*` | `HTTP_ERROR` | true | 网络或服务器错误，可重试 |
| `NOTICE_RESPONSE_TOO_LARGE` | `RESPONSE_TOO_LARGE` | false | 返回内容超限 |
| `NOTICE_URL_REJECTED` | `SECURITY_VIOLATION` | false | URL 验证失败（不应发生） |
| `NOTICE_FETCH_FAILED` | `FETCH_FAILED` | true | 未知错误，保守可重试 |

---

## 5. Push 模式实现

### 5.1 定时抓取

**触发方式：**
- 由 `ScheduledRuleRegistry` 注册定时规则
- 每天 08:00、14:00、20:00 各执行一次（避免高频爬取）
- 触发后自动调用 `InfoExecutor.execute({agent:'campus.notices', input:{limit:10}})`

**规则注册（伪代码）：**
```typescript
// 在 info-agents-campus.ts 插件中
ctx.scheduledRules.register({
  id: 'campus-notices-fetch',
  cron: '0 0 8,14,20 * * *',  // 每天 3 次
  handler: async () => {
    await ctx.infoExecutor.execute({
      agent: 'campus.notices',
      input: { limit: 10, includeContent: false },
      sessionId: 'background-task'
    })
  }
})
```

### 5.2 档案去重

**去重策略：**
- `InfoRecord.id` = `hash(namespace + type + url)`（通知 URL 是唯一标识）
- InfoRecordStore 在 `append()` 时检查是否已存在同 ID 记录
- 已存在则跳过（不重复写入）

**TTL 策略：**
- 通知记录 `ttlDays: 30`（30 天后自动清理）
- 定期执行 `InfoRecordStore.pruneExpired()`（每天 04:00）

### 5.3 urgency 门控

所有 Push 写入的通知记录 `urgency: 0`（静默入库），不主动推送给用户。

**未来扩展（Phase 10.C）：**
- 如果通知标题包含"紧急""重要""必读"等关键词 → `urgency: 1`（进入待汇报队列）
- Orca 在下次对话时自动检索 `urgency: 1` 的记录，在回复中提及

---

## 6. InfoRecordStore Schema

### 6.1 Record 结构

```typescript
// 单条通知记录
interface CampusNoticeRecord {
  id: string           // hash(namespace + type + url)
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
ORCA_STDIO_MCP_ENABLED=1
ORCA_STDIO_MCP_SERVERS='{"campus":{"command":"node","args":["D:/vibeCoding/Project_ORCA/modules/campus-crawler-mcp/src/server.js"]}}'

ORCA_INFO_AGENTS_ENABLED=1
ORCA_CAMPUS_AGENT_ENABLED=1
ORCA_CAMPUS_AUTO_FETCH=1  # 启用定时抓取
```

### 7.2 插件注册

```
app-cordis/src/plugins/info-agents-campus.ts
  → 注册 campusNoticesAgent
  → 注册定时规则（如果 ORCA_CAMPUS_AUTO_FETCH=1）
  → 依赖 ctx.stdioMcp、ctx.infoExecutor、ctx.infoStore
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

**Orca 内部流程：**
1. CognitionCore 理解意图 → 需要 campus 信息
2. 查档案 → 未命中或超过 6h
3. InfoExecutor.execute('campus.notices', {limit:5})
4. 返回 5 条通知
5. Orca 汇总

**Orca 回复：**
> 最近的教务通知有：
> 1. 关于 2026 年秋季学期期末考试安排的通知（11-15 发布）
> 2. 重庆邮电大学 2026 年度创新创业项目申报通知（11-14 发布）
> 3. 关于开展 2026 年度优秀毕业设计评选的通知（11-12 发布）
> 
> 详情可以访问教务处官网查看完整内容。

### 8.2 定时抓取 + 被动提及

**背景：** 定时规则在 08:00 抓取到一条新通知

**用户（10:00）：** 今天天气怎么样？

**Orca 内部流程：**
1. 回答天气
2. 检查 `urgency: 1` 的待汇报记录 → 未来功能，MVP 阶段无
3. 正常回复

**MVP 阶段回复：**
> 今天重庆多云，12-18°C。

**Phase 10.C 后回复：**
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

- 定时抓取最多每天 3 次（08:00、14:00、20:00）
- 单次用户查询触发的爬取不受限制（但有 MCP 超时 30s）
- 不支持用户自定义定时规则（防止滥用）

### 9.3 错误隔离

- MCP 子进程崩溃不影响 Orca 主进程
- 爬取失败时返回错误，不阻塞 Orca 回复其他内容
- 档案写入失败不影响 Pull 模式返回结果

---

## 10. 验收标准

| 测试组 | 覆盖点 |
|---|---|
| **C1 注册** | InfoAgentRegistry.list() 包含 `campus.notices` |
| **C2 Pull 调用** | execute({limit:5}) → 返回 5 条通知 → 格式符合 outputSchema |
| **C3 错误处理** | 模拟网站不可达 → 返回 `{ok:false, retryable:true}` |
| **C4 档案写入** | Pull 成功后 → InfoRecordStore.query() 能查到记录 |
| **C5 去重** | 连续两次 Pull → 档案中同一通知只有一条记录 |
| **C6 定时抓取** | 手动触发规则 → execute() 自动调用 → 档案更新 |
| **C7 TTL 清理** | 创建 31 天前的记录 → pruneExpired() → 记录被删除 |
| **C8 Orca 集成** | Orca 对话中询问通知 → LLM 选择 campus.notices → 正常回复 |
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

### 12.2 智能汇总（Phase 10.B）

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
ORCA_CAMPUS_KEYWORDS='考试,选课,毕业设计'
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
