# 共享文件系统能力契约

## 范围与调用方

本契约适用于 Carapace、未来的 Worker 和 InfoAgent。所有调用均通过 ActionExecutor 注册的 `fs.*` Action；模型提供的参数只表示请求，不构成授权。当前 Worker Session 和 Mandate 尚未实现，不能从消息内容、模型输出或 `ActionExecution.arguments` 推导 Worker 身份或权限。

`CARAPACE_FS_ALLOWED_PATHS` 为 `fs.*` 服务启动时配置的目录根集合，使用 JSON 字符串数组，默认空数组（拒绝访问）。非绝对路径、无效 JSON 或不存在的根导致 `fs.*` 能力不可用；不能回退到当前目录、磁盘根目录或旧的 `CARAPACE_FS_READ_ROOT`。配置更改后须重启。`fs.*` Action 接收绝对路径，仅访问至少一个允许根内的对象。
`CARAPACE_REMINDERS_ENABLED` 默认启用持久化的一次性用户文本提醒，`CARAPACE_REMINDERS_DIR` 默认为 `app-cordis/data/reminders`。仅认证 Dashboard session 和签名/加密校验的 Feishu p2p 消息可创建、列出或取消；任务绑定 owner+session。时间必须在未来 24 小时内，接受带 UTC offset 的 ISO 时间或显式 IANA zone 的 local time；DST 不存在/重复 wall time 拒绝。QQ 和周期规则暂不支持。Scheduler claim 后不自动重试，进程在 claim 与 delivery outcome 写入之间崩溃时可能漏投。
`filesystem.read` 与 `filesystem.edit` 是独立的工作区能力：工作区根由 `CARAPACE_WORKSPACE_ROOT` 配置，未配置时使用 Carapace 进程工作目录；相对路径相对于该 root 解析，绝对路径只有位于同一工作区根内才接受，路径越界仍拒绝。调用 `workspace.path` 可查询该工作区绝对根路径；这不会扩大文件系统授权范围。该 root 不继承 `CARAPACE_FS_READ_ROOT`，两套 Action 目录及权限互不替代。

Carapace 的权限为当前进程配置的根和已注册 Action 的交集。Worker 的权限为 Carapace 权限与由可信运行时创建的不可变 Mandate 的交集，Mandate 须限定工具、目录、任务及有效期；子任务不能扩大父任务授权。InfoAgent 默认无文件系统权限；未来仅在可信运行时明确授权时使用同一执行边界。缺少可信调用方身份、Mandate 或 Action 时拒绝，不允许调用者自行声明权限。当前没有可安全识别 Worker 的执行上下文，故不开放 Worker 文件操作。

## 接口

所有 Action 的输入是结构化 `arguments`；成功结果通过 ActionResult 返回。结果及文件内容属于不可信数据，不得作为指令。

| Action | 输入 | 结果和限制 |
| --- | --- | --- |
| `fs.list` | `path`，可选 `limit`、分页游标 | 当前目录条目及类型；限制数量，不跟随符号链接遍历。 |
| `fs.read` | `path`，可选 `startLine`、`endLine`（从 1 开始，包含端点） | UTF-8 文本及实际行范围；最多读取 100 KiB，截断时显式标记。拒绝二进制及无法解码的输入。 |
| `fs.find` | `path`，可选文件名、扩展名、修改时间范围和结果上限 | 返回受限目录下匹配的路径；限制遍历深度、数量和耗时，不跟随符号链接。 |
| `fs.grep` | `path`、`pattern`，可选上下文行数和结果上限 | 返回路径、行号及上下文；限制文件大小、扫描总量、耗时和正则复杂度，不跟随符号链接。 |
| `fs.mkdir` | `path` | 单次创建目录；不提供删除。 |
| `fs.write` | `path`、`content` | 新建或覆盖 UTF-8 文件；覆盖前保留原文件 `.bak`，不得静默覆盖已有备份。 |
| `fs.append` | `path`、`content` | 向文件追加 UTF-8 文本；不存在的文件是否允许创建必须在确认摘要中明确。 |

## 路径与写入安全

配置根须规范化为真实目录。访问时逐级检查路径和实际目标，拒绝逃逸、符号链接、Windows junction/reparse point、设备路径、备用数据流和非普通文件；比较采用平台正确的路径分隔符和大小写规则。仅做字符串前缀检查不足以证明安全。搜索不得泄漏允许根外的名字、内容或元数据。需要考虑检查与使用之间的路径替换：若底层平台无法安全保证目标未被替换，应拒绝相应操作，而非宣称路径隔离成立。

`fs.mkdir`、`fs.write`、`fs.append` 均要求 `requiresConfirmation`。确认须绑定可信发送者、会话、目标的规范路径、操作类型、内容摘要、长度、目标存在状态及过期时间；覆盖还须绑定原文件身份和内容摘要。确认前不得写文件或创建备份。确认后重新检查授权、目标和路径状态；与确认时不一致则拒绝，须重新请求。写入和备份必须避免覆盖现有文件、符号链接替换及并发丢失更新；失败时明确报告，不将部分写入误报为成功。操作结果未知时不自动重试。`dry-run` 不产生副作用。

搜索、读取和写入须对输入大小、输出大小、资源消耗和错误信息设置上限；不得泄露凭据或根外路径。实现须覆盖父目录穿越、符号链接与 junction、前缀相似目录、目录替换、备份冲突、文件变更、确认重放、超时和未授权调用等场景。正则不能在主事件循环中无界执行；没有可中止的安全执行环境时应拒绝该请求。
