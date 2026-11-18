# Orca 文档导航

> 本文档是 `guide/` 目录的入口，说明每份文档的分类与职责。每份文档只负责固定功能的内容，并标明分类。

## 目录结构

```text
guide/
├── README.md                 # 本导航（分类索引）
├── vision/                   # 目标愿景
├── mainline/                 # 主线文档（主 Phase）
└── branch/                   # 支线设计文档（各支线按领域分组）
    ├── memory/               # 记忆 / 意图 / 认知
    ├── im-bridge/            # IM Bridge（消息适配）
    ├── info-agent/           # InfoAgent / MCP / iPhone 通道
    ├── qq-channel/           # QQ 通道接入
    └── frontend/             # 前端 / Dashboard
```

## 分类明细

### 目标愿景（vision/）

| 文档 | 职责 |
|------|------|
| `vision/orca-final-target.md` | Orca 设计愿景与最终目标（含 §21 演进方向） |

### 主线文档（mainline/）

| 文档 | 职责 |
|------|------|
| `mainline/orca-phases.md` | **主线阶段清单（Phase 1–9）**：各 Phase 目标、交付物、状态 |
| `mainline/decisions.md` | D-* 架构决议（D-VER 版本规则 + D-AGENT-* 决议，改架构前必读） |
| `mainline/orca-final-runtime-architecture.md` | 最终运行时边界（conversationId / channelSessionId / 三层边界） |

### 支线设计文档（branch/）

各支线文档只负责本领域的固定功能设计，跨领域关联通过文档头部「关联」标注，不在正文重复展开。

#### memory/ — 记忆 / 意图 / 认知

| 文档 | 职责 |
|------|------|
| `branch/memory/orca-memory-design.md` | LongMemory 架构（D-AGENT-17/18，已收敛） |
| `branch/memory/orca-memory-consumption-design.md` | Memory Consumption（Phase 5.4/6 设计稿） |
| `branch/memory/orca-memory-quality-design.md` | Memory Quality Layer（Phase 6.C 设计稿） |
| `branch/memory/orca-intention-store.md` | IntentionStore（Phase 8.A，已实现） |

#### im-bridge/ — IM Bridge（消息适配）

| 文档 | 职责 |
|------|------|
| `branch/im-bridge/orca-im-bridge.md` | IM Bridge 整体设计（IM-0 修订版；QQ 通道已落地） |
| `branch/im-bridge/orca-im-observation.md` | 沟通观察设计（IM-1.5A 已实现） |

#### info-agent/ — InfoAgent / MCP / iPhone 通道

| 文档 | 职责 |
|------|------|
| `branch/info-agent/orca-info-agent-framework.md` | InfoAgent 框架（CEO-员工-档案室，D-AGENT-01~12；核心抽象已实现） |
| `branch/info-agent/orca-iphone-channel.md` | iPhone 数据通道调研（三通道） |
| `branch/info-agent/orca-stdio-mcp-client.md` | stdio MCP 客户端基座（已实现） |
| `branch/info-agent/orca-campus-infoagent.md` | Campus Crawler InfoAgent 设计 + 当前接入状态（已实现） |

#### qq-channel/ — QQ 通道接入

| 文档 | 职责 |
|------|------|
| `branch/qq-channel/orca-qq-agent-implementation.md` | QQ 消息代理实施路径 |
| `branch/qq-channel/napcat-orca-setup.md` | NapCatQQ + Orca 本地联调 |

#### frontend/ — 前端 / Dashboard

| 文档 | 职责 |
|------|------|
| `branch/frontend/frontend-background-themes.md` | 前端背景主题组件描述 |

## 维护规则

1. 新增支线设计文档时，先判断归属领域，放入对应 `branch/<domain>/`，并更新本导航表。
2. 主线阶段状态变更时，更新 `mainline/orca-phases.md`，并在 `dev-log.md` 记录。
3. 本文档只做分类导航，不重复承载具体设计内容。
