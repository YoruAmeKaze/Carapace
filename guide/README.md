# Carapace 文档导航

> 本文档是 `guide/` 目录的入口，说明每份文档的分类与职责。每份文档只负责固定功能的内容，并标明分类。

## 目录结构

```text
guide/
├── README.md                 # 本导航（分类索引）
├── vision/                   # 目标愿景
├── mainline/                 # 主线文档（主 Phase / 决议 / 项目记忆）
├── roles/                    # 三角色工作区指令（产品 / 开发 / 善后）
├── branch/                   # 支线设计文档（各支线按领域分组）
│   ├── memory/               # 记忆 / 意图 / 认知
│   ├── im-bridge/            # IM Bridge（消息适配 / 通道架构 / Windows 通知）
│   ├── info-agent/           # InfoAgent / MCP / iPhone 通道
│   ├── qq-channel/           # QQ 通道接入
│   ├── filesystem/           # 文件系统能力契约
│   └── frontend/             # 前端 / Dashboard
└── archive/                  # 历史归档（Python 版时代等）

## 分类明细

### 目标愿景（vision/）

| 文档 | 职责 |
|------|------|
| `vision/carapace-final-target.md` | Carapace 设计愿景与最终目标（含 §21 演进方向） |

### 主线文档（mainline/）

| 文档 | 职责 |
|------|------|
| `mainline/carapace-phases.md` | **主线阶段清单（Phase 1–9）**：各 Phase 目标、交付物、状态 |
| `mainline/decisions.md` | D-* 架构决议（D-VER 版本规则 + D-AGENT-* 决议，改架构前必读） |
| `mainline/carapace-final-runtime-architecture.md` | 最终运行时边界（conversationId / channelSessionId / 三层边界） |

### 工作区协作（roles/）

PI-Desktop 三个角色会话的工作区指令。根 `AGENTS.md` 自动注入每个会话并指向这里；角色分工或协作链路变更时**先改根 `AGENTS.md`，再同步本目录**。

| 文档 | 职责 |
|------|------|
| `roles/product.md` | 产品会话：需求 → 可验收方案 → 派单 → 判定交付 |
| `roles/development.md` | 开发会话：唯一可 `spawn` 子会话的角色，拆分、汇总、自检、回报 |
| `roles/records.md` | 善后会话：文档同步、变更记录、待办收口、提交前体检 |

### 支线设计文档（branch/）

各支线文档只负责本领域的固定功能设计，跨领域关联通过文档头部「关联」标注，不在正文重复展开。

#### memory/ — 记忆 / 意图 / 认知

| 文档 | 职责 |
|------|------|
| `branch/memory/carapace-memory-design.md` | LongMemory 架构（D-AGENT-17/18，已收敛） |
| `branch/memory/carapace-memory-consumption-design.md` | Memory Consumption（Phase 5.4/6 设计稿） |
| `branch/memory/carapace-memory-quality-design.md` | Memory Quality Layer（Phase 6.C 设计稿） |
| `branch/memory/carapace-intention-store.md` | IntentionStore（Phase 8.A，已实现） |

#### im-bridge/ — IM Bridge（消息适配）

| 文档 | 职责 |
|------|------|
| `branch/im-bridge/carapace-channel-architecture.md` | 通道架构统一设计（感知层 WNL + 交互层 IM Adapter 分层原则） |
| `branch/im-bridge/carapace-im-bridge.md` | IM Bridge 整体设计（IM-0 修订版；QQ 通道已落地） |
| `branch/im-bridge/carapace-im-observation.md` | 沟通观察设计（IM-1.5A 已实现） |
| `branch/im-bridge/carapace-windows-notification-channel.md` | Windows 通知感知层产品方案（WNL + NotifBridge，代码已实现） |

#### info-agent/ — InfoAgent / MCP / iPhone 通道

| 文档 | 职责 |
|------|------|
| `branch/info-agent/carapace-info-agent-framework.md` | InfoAgent 框架（CEO-员工-档案室，D-AGENT-01~12；核心抽象已实现） |
| `branch/info-agent/carapace-iphone-channel.md` | iPhone 数据通道调研（三通道） |
| `branch/info-agent/carapace-stdio-mcp-client.md` | stdio MCP 客户端基座（已实现） |
| `branch/info-agent/carapace-campus-infoagent.md` | Campus Crawler InfoAgent 设计 + 当前接入状态（已实现） |

#### qq-channel/ — QQ 通道接入

| 文档 | 职责 |
|------|------|
| `branch/qq-channel/carapace-qq-agent-implementation.md` | QQ 消息代理实施路径 |
| `branch/qq-channel/napcat-carapace-setup.md` | NapCatQQ + Carapace 本地联调 |

#### cognition/ — 认知核心

 | 文档 | 职责 |
 |------|------|
 | `branch/carapace-tool-calling-migration.md` | CognitionCore Tool Calling 迁移方案（自定义 JSON → 原生 function calling，v3） |
 | `branch/carapace-screen-analyze.md` | screen.analyze 屏幕理解设计（UI Automation + VL 双路径，source 驱动安全级别） |

#### frontend/ — 前端 / Dashboard

| 文档 | 职责 |
 |------|------|
 | `branch/frontend/frontend-background-themes.md` | 前端背景主题组件描述 |

#### filesystem/ — 文件系统能力

| 文档 | 职责 |
|------|------|
| `branch/filesystem/shared-filesystem-contract.md` | 共享文件系统能力契约（`fs.*` Action 的调用方、权限与边界） |

#### archive/ — 历史归档

| 文档 | 职责 |
|------|------|
| `archive/dev-log-python-era.md` | Python 版时代的开发日志（2026-06；Python 版已删除，仅留档） |

## 维护规则

1. 新增支线设计文档时，先判断归属领域，放入对应 `branch/<domain>/`，并更新本导航表。
2. 主线阶段状态变更时，更新 `mainline/carapace-phases.md`，并在 `dev-log.md` 记录。
3. 本文档只做分类导航，不重复承载具体设计内容。
4. 角色分工或协作链路变更时，先改根 `AGENTS.md`，再同步 `roles/*.md`；本导航的分类不因此改变。
