# Carapace stdio MCP 客户端开发文档

> 状态：**已实现**（`services/stdioMcpClient.ts` + `services/stdioMcpClientManager.ts` + `plugins/stdio-mcp-plugin.ts` + `types/stdio-mcp.ts`）
> 日期：2026-11-17
> 关联：`guide/branch/info-agent/carapace-info-agent-framework.md`（D-AGENT-05：MCP 后端）

---

## 1. 定位

stdio MCP 客户端是 Carapace 与本地 MCP 服务器（stdio 传输）通信的通用基础设施。它负责：

- 启动和管理 MCP 服务器子进程
- 通过 stdio 传输与 MCP 服务器通信
- 将 MCP tools 暴露给上层调用（InfoAgent 或 ActionHandler）
- 处理进程生命周期（启动、心跳、优雅关闭、崩溃重启）

**不做什么：**
- 不直接注册 Carapace Action（由 InfoAgent 适配器负责）
- 不做业务逻辑决策（只做协议传输和进程管理）
- 不管理 HTTP 传输的 MCP（Windows-MCP 已有独立客户端）

---

## 2. 架构边界

```
┌─────────────────────────────────────────────────────────┐
│                    Carapace Runtime                         │
│  ┌──────────────┐        ┌──────────────┐             │
│  │ InfoAgent    │        │ Action       │             │
│  │ Adapter      │◄───────┤ Handler      │             │
│  └──────┬───────┘        └──────────────┘             │
│         │                                               │
│  ┌──────▼────────────────────────────────────────────┐ │
│  │        StdioMcpClientManager                      │ │
│  │  - 管理多个 MCP 服务器配置                        │ │
│  │  - 每个服务器一个 StdioMcpClient 实例             │ │
│  └──────┬────────────────────────────────────────────┘ │
│         │                                               │
│  ┌──────▼────────────────────────────────────────────┐ │
│  │        StdioMcpClient (per server)                │ │
│  │  - spawn 子进程                                    │ │
│  │  - StdioClientTransport                           │ │
│  │  - tools/list + tools/call                        │ │
│  │  - 进程生命周期管理                                │ │
│  └──────┬────────────────────────────────────────────┘ │
└─────────┼───────────────────────────────────────────────┘
          │ stdio
┌─────────▼───────────────────────────────────────────────┐
│  MCP Server 子进程 (Node.js / Python / ...)            │
│  - campus-crawler-mcp                                   │
│  - weather-mcp                                          │
│  - file-search-mcp                                      │
│  - ...                                                  │
└─────────────────────────────────────────────────────────┘
```

---

## 3. 配置协议

### 3.1 环境变量

```bash
# 在 app-cordis/.env
CARAPACE_STDIO_MCP_ENABLED=1
CARAPACE_STDIO_MCP_SERVERS='{"campus":{"command":"node","args":["D:/vibeCoding/Project_ORCA/modules/campus-crawler-mcp/src/server.js"],"env":{"NODE_ENV":"production"}},"weather":{"command":"node","args":["D:/mcp-servers/weather/index.js"]}}'
```

### 3.2 配置 Schema

```typescript
// src/types/stdio-mcp.ts

export interface StdioMcpServerConfig {
  /** 可执行文件路径或命令名（如 "node", "python3"） */
  command: string
  
  /** 命令行参数数组 */
  args: string[]
  
  /** 可选环境变量（会合并到进程环境） */
  env?: Record<string, string>
  
  /** 工作目录（默认使用 command 所在目录） */
  cwd?: string
  
  /** 启动超时（毫秒，默认 10000） */
  startupTimeoutMs?: number
  
  /** 心跳间隔（毫秒，默认 30000，0 表示禁用） */
  heartbeatIntervalMs?: number
  
  /** 重启策略（默认 'on-crash'） */
  restartPolicy?: 'never' | 'on-crash' | 'always'
}

export interface StdioMcpServersConfig {
  [serverName: string]: StdioMcpServerConfig
}
```

---

## 4. 核心类型

### 4.1 Client 接口

```typescript
// src/types/stdio-mcp.ts

/** MCP Tool 元信息 */
export interface McpTool {
  name: string
  description?: string
  inputSchema: unknown  // JSON Schema
}

/** MCP Tool 调用请求 */
export interface McpToolCallRequest {
  name: string
  arguments?: Record<string, unknown>
}

/** MCP Tool 调用结果 */
export type McpToolCallResult = 
  | { ok: true; content: Array<{ type: string; text?: string; [key: string]: unknown }> }
  | { ok: false; error: { code: string; message: string } }

/** Client 生命周期状态 */
export type McpClientStatus = 
  | 'idle'           // 未启动
  | 'starting'       // 正在启动
  | 'ready'          // 已连接，可调用
  | 'error'          // 启动失败或崩溃
  | 'stopped'        // 已停止

/** Client 实例接口 */
export interface StdioMcpClient {
  readonly serverName: string
  readonly status: McpClientStatus
  
  /** 启动 MCP 服务器子进程并连接 */
  start(): Promise<void>
  
  /** 停止子进程 */
  stop(): Promise<void>
  
  /** 列出可用工具 */
  listTools(): Promise<McpTool[]>
  
  /** 调用工具 */
  callTool(request: McpToolCallRequest): Promise<McpToolCallResult>
  
  /** 检查进程是否存活 */
  ping(): Promise<boolean>
}
```

### 4.2 Manager 接口

```typescript
// src/types/stdio-mcp.ts

/** Manager 负责管理所有 MCP 客户端实例 */
export interface StdioMcpClientManager {
  /** 加载配置并初始化所有客户端（不启动） */
  load(config: StdioMcpServersConfig): void
  
  /** 启动所有客户端 */
  startAll(): Promise<void>
  
  /** 停止所有客户端 */
  stopAll(): Promise<void>
  
  /** 获取指定客户端 */
  getClient(serverName: string): StdioMcpClient | undefined
  
  /** 列出所有客户端 */
  listClients(): Array<{ serverName: string; status: McpClientStatus }>
  
  /** 列出所有可用工具（跨所有 ready 状态的客户端） */
  listAllTools(): Promise<Array<McpTool & { serverName: string }>>
  
  /** 调用工具（自动路由到对应客户端） */
  callTool(serverName: string, request: McpToolCallRequest): Promise<McpToolCallResult>
}
```

---

## 5. 实现要点

### 5.1 进程管理

**启动流程：**
```
spawn 子进程
  ↓
创建 StdioClientTransport（stdin/stdout）
  ↓
发送 initialize 请求
  ↓
等待 initialized 通知（超时 10s）
  ↓
状态转为 ready
```

**心跳检测：**
- 每 30s 发送一次 `ping` 请求（MCP 协议自带）
- 连续 3 次失败 → 标记 `error` → 根据 `restartPolicy` 决定是否重启

**崩溃处理：**
- 监听子进程 `exit` 事件
- `restartPolicy='on-crash'` 时，非 0 退出码自动重启（最多 3 次，间隔 1s、2s、4s）
- 超过重启次数上限 → 标记 `error`，不再重启

**优雅关闭：**
```
发送 shutdown 请求
  ↓
等待子进程退出（超时 5s）
  ↓
超时则 kill(SIGTERM)
  ↓
再等 2s 仍未退出则 kill(SIGKILL)
```

### 5.2 错误处理

| 错误类型 | 处理策略 |
|---|---|
| 启动超时 | 标记 `error`，不重启 |
| 子进程崩溃（非 0 退出） | 按 `restartPolicy` 重启 |
| stdin/stdout 断开 | 标记 `error`，按 `restartPolicy` 重启 |
| `callTool` 超时（30s） | 返回 `{ok:false, error:{code:'TIMEOUT'}}` |
| `callTool` 返回 `isError=true` | 透传 MCP 错误，不重启进程 |
| JSON-RPC 协议错误 | 标记 `error`，记录日志，不重启 |

### 5.3 并发控制

- 单个 Client 内串行调用（MCP 协议要求 request ID 唯一，简化实现用队列）
- Manager 跨 Client 并行（不同 MCP 服务器互不阻塞）
- 启动阶段允许并发（`startAll()` 用 `Promise.allSettled`）

### 5.4 日志与审计

```typescript
// 每次 callTool 记录：
{
  serverName: 'campus',
  tool: 'campus_notices_fetch',
  args: { limit: 5 },
  tookMs: 345,
  ok: true,
  timestamp: 1731812476000
}
```

- 日志级别：`debug`（启动/心跳）、`info`（tool 调用）、`warn`（重启）、`error`（崩溃）
- 审计日志写入 `data/logs/stdio-mcp-audit.jsonl`（可选，默认关闭）

---

## 6. 文件结构

```
app-cordis/src/
├── types/
│   └── stdio-mcp.ts                     # 全部类型定义
├── services/
│   ├── stdioMcpClient.ts                # StdioMcpClient 实现
│   └── stdioMcpClientManager.ts         # StdioMcpClientManager 实现
└── plugins/
    └── stdio-mcp-plugin.ts              # Cordis 插件（注册 ctx.stdioMcp）
```

---

## 7. Cordis 插件集成

### 7.1 插件入口

```typescript
// src/plugins/stdio-mcp-plugin.ts
import type { Context } from 'cordis'
import type { CarapaceConfig } from '../config.js'
import { createStdioMcpClientManager } from '../services/stdioMcpClientManager.js'

export function stdioMcpPlugin(ctx: Context, config: CarapaceConfig) {
  const enabled = config.CARAPACE_STDIO_MCP_ENABLED === '1'
  if (!enabled) {
    ctx.logger('stdio-mcp').info('stdio MCP disabled')
    return
  }

  const serversConfig = parseStdioMcpServersConfig(config.CARAPACE_STDIO_MCP_SERVERS)
  const manager = createStdioMcpClientManager(ctx, serversConfig)
  
  ctx.provide('stdioMcp', manager)
  
  // 启动时连接所有服务器
  ctx.on('ready', async () => {
    await manager.startAll()
    const clients = manager.listClients()
    ctx.logger('stdio-mcp').info(`stdio MCP started: ${clients.length} servers`)
  })
  
  // 关闭时断开
  ctx.on('dispose', async () => {
    await manager.stopAll()
  })
}

function parseStdioMcpServersConfig(raw: string | undefined): StdioMcpServersConfig {
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error('Invalid CARAPACE_STDIO_MCP_SERVERS JSON')
  }
}
```

### 7.2 Context 扩展

```typescript
// src/context.ts
import type { StdioMcpClientManager } from './types/stdio-mcp.js'

declare module 'cordis' {
  interface Context {
    stdioMcp: StdioMcpClientManager
  }
}
```

---

## 8. 验收标准（smoke 测试）

| 测试组 | 覆盖点 |
|---|---|
| **M1 配置加载** | 解析 JSON 配置 → Manager.load → listClients 返回正确数量 |
| **M2 启动** | startAll → 所有客户端 status='ready' → listTools 非空 |
| **M3 工具调用** | callTool → 返回结果 → 格式符合 McpToolCallResult |
| **M4 错误处理** | 调用不存在的工具 → `{ok:false, error}` |
| **M5 进程崩溃** | kill 子进程 → 自动重启（`restartPolicy='on-crash'`） → status='ready' |
| **M6 优雅关闭** | stopAll → 所有子进程退出 → status='stopped' |
| **M7 并发** | 同时调用 3 个不同服务器的工具 → 全部成功 |
| **M8 启动超时** | 配置不存在的 command → 启动失败 → status='error' |
| **M9 心跳** | 启动后 30s → 心跳请求发送（日志可见） |
| **M10 重启上限** | 连续崩溃 3 次 → 不再重启 → status='error' |

---

## 9. 依赖

```json
{
  "dependencies": {
    "@modelcontextprotocol/sdk": "^1.32.2"
  }
}
```

MCP SDK 提供：
- `StdioClientTransport`（stdio 传输层）
- `Client`（MCP 协议客户端）
- JSON-RPC 序列化/反序列化

---

## 10. 配置示例

### 10.1 最小配置

```bash
# .env
CARAPACE_STDIO_MCP_ENABLED=1
CARAPACE_STDIO_MCP_SERVERS='{"campus":{"command":"node","args":["D:/vibeCoding/Project_ORCA/modules/campus-crawler-mcp/src/server.js"]}}'
```

### 10.2 多服务器配置

```bash
CARAPACE_STDIO_MCP_SERVERS='{
  "campus": {
    "command": "node",
    "args": ["D:/vibeCoding/Project_ORCA/modules/campus-crawler-mcp/src/server.js"],
    "env": {"LOG_LEVEL": "info"}
  },
  "weather": {
    "command": "node",
    "args": ["D:/mcp-servers/weather/index.js"],
    "restartPolicy": "always"
  },
  "files": {
    "command": "python3",
    "args": ["-m", "file_search_mcp"],
    "cwd": "/home/user/mcp-servers/file-search"
  }
}'
```

---

## 11. 未实现功能（MVP 边界）

- MCP resources 协议（只实现 tools）
- MCP prompts 协议（只实现 tools）
- MCP sampling 协议（只实现 tools）
- 动态添加/删除服务器（启动后配置固定）
- 服务器版本协商（假设所有服务器支持 MCP 1.0）
- 子进程资源限制（CPU/内存，交给操作系统）
- 服务器间依赖关系（所有服务器独立启动）
- 工具调用的事务支持（每次调用独立）

---

## 12. 安全约束

1. 子进程继承 Carapace 的环境变量（可能包含敏感信息），但不额外注入 `CARAPACE_*` 配置
2. MCP 服务器的 stdout/stderr 不写入 Carapace 的主日志（防止敏感信息泄漏），只记录到独立日志文件
3. 工具调用的参数和结果默认**不**写入审计日志（避免记录用户隐私数据），除非显式开启 `CARAPACE_STDIO_MCP_AUDIT=1`
4. 子进程的 cwd 限制在配置指定的目录，不能是 Carapace 的 appRoot
5. 不支持远程 MCP 服务器（stdio 只能是本地子进程）
