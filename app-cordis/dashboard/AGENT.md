# Carapace Dashboard 前端 AGENT.md

> 前端开发的启动上下文。Runtime、记忆、Action 等后端内容见仓库根目录 `AGENT.md`，本文只覆盖 `app-cordis/dashboard/` 与 `app-cordis/src/plugins/dashboard*.ts`。
> 依据源码阅读整理，未在浏览器中验证渲染效果。与代码冲突时以代码为准。

## 1. 开工前先知道

- 没有前端构建链：无框架、无 bundler，原生 JS + CSS，Three.js 使用 `node_modules/three` 提供的本地模块。
- 页面骨架、基础 CSS、主脚本都在 [dashboard.ts](../src/plugins/dashboard.ts) 的一个 HTML 模板字符串里（约 3200 行）。主题资源在 `dashboard/themes/`。
- `dashboard/` 下的静态文件每次请求都从磁盘读取，改完刷新即可。改 `dashboard.ts` 需要 `npm run build`（在 `app-cordis`）并重启。
- 访问地址：`http://127.0.0.1:8200/dashboard`（用 127.0.0.1，避免 IPv6 问题）。
- 新增静态资源必须在 [dashboard-assets.ts](../src/plugins/dashboard-assets.ts) 的白名单 `assets` 里登记，否则返回 404。
- Git 状态（读取时）：`app-cordis/dashboard/` 整体是未跟踪目录，`dashboard.ts` 有未提交改动。提交前先和用户确认范围。

## 2. 目录与职责

| 路径 | 职责 |
|------|------|
| `src/plugins/dashboard.ts` | HTTP 路由、页面 HTML、基础/Carapace Prime/Underwater/V2 CSS、主脚本（主题切换、状态刷新、聊天、SSE、翻页） |
| `src/plugins/dashboard-assets.ts` | 静态资源白名单与 MIME |
| `src/types/runtime-presentation.ts` | 前端数据契约（只读投影） |
| `themes/carapace-prime/` | 默认主题：`theme.css`（灰度变量）、`shader.js`（GLSL 片段）、`effects.js`（Canvas 2D 白线涟漪） |
| `themes/underwater/` | 水下主题：`theme.css`（色板）、`shader.js`（GLSL 片段） |
| `themes/shared/renderer.js` | `createDashboardThemeRenderer`：Three.js 全屏着色器，拼接两个主题的 GLSL，暴露 `setUnderwaterTheme / setUnderwaterThinking / setCognitionCoreReady / triggerUnderwaterPulse` |
| `themes/y2k/` | Y2K 主题：`theme.css`、`index.js`（DOM 注入与输入联动）、`crystal-burst.js`（Three.js 晶体） |
| `themes/y2k/spatial.js` `spatial.css` | 轨道式模块浏览器，**当前未接入**，见第 8 节 |
| `prototypes/` | 设计原型与参考图（`y2k-demo`、`spatial-design`），不进入线上页面 |

白名单当前登记：三个主题的 `theme.css`、`carapace-prime/effects.js`、两个 `shader.js`、`shared/renderer.js`、`y2k/index.js`、`y2k/crystal-burst.js`、`three.module.js`。

## 3. 设计新前端的功能逻辑

本节规定新前端必须有哪些组件、每个组件展示什么、用什么形态组织、有哪些按钮。尺寸、位置、配色、动效不在规定范围内，由设计自行决定。第 4 节是现有实现的结构，只作参考。

### 3.1 前端的职责

Carapace 是持续运行的助手，用户大部分时间不在操作它，只是看它在做什么。前端有两件事：

1. 与 Carapace 对话：输入、看回复、处理写操作确认。
2. 观察 Carapace 的运行状态：它在想什么、有哪些信息源和技能、记住了什么、刚发生了什么。

对话是主动操作，观察是被动阅读。前端不做配置、不改记忆、不直接执行 Action。写操作只能通过对话加确认完成。

### 3.2 形态与按钮速查

四个形态名词在本文固定含义：

- **条**：同类内容排成行，一行一条，每条信息少，按时间或固定顺序排列。
- **组**：带标题的分区，可展开收起，里面再放条、卡片或下一级组。
- **卡片集合**：每项独立成块，有自己的标题和多个字段，彼此并列，没有先后顺序。
- **单面板**：只有一份内容，不是列表。

| 组件 | 形态 | 按钮 | 数据来源 |
|------|------|------|----------|
| 总览状态 | 单面板，外加一条读数 | 进入对话、进入运行详情 | `/api/runtime/state` |
| 对话区 | 条（消息，时间升序） | 发送失败消息的"重试" | `/api/runtime/commands`、SSE |
| 输入框 | 单控件 | 发送 | 同上 |
| 确认卡 | 单面板，出现时打断 | 批准、忽略 | `/api/dashboard/confirmation` |
| 当前焦点 | 单面板（关键事实）加一条时间线 | 无 | state |
| 事件流 | 条（时间降序） | 类型过滤（可选） | `/api/runtime/events`、SSE |
| 信息源 | 条（每个源一行） | 无 | state.agents |
| 记忆海 | 组（四个库）→ 组（档案夹）→ 条（记录，需后端扩展） | 打开库、返回 | state.memory |
| 技能库 | 组（领域 → 子领域）→ 卡片集合（技能） | 展开收起、风险过滤、仅看可用 | `/api/runtime/skills` |
| 状态栏 | 条（三个状态灯加时间） | 无 | state、SSE 连接状态 |
| 主题切换 | 菜单 | 选择主题 | 本地 |

按钮清单是上限。表里没有的按钮不要加，尤其是编辑、删除、执行、取消任务，后端没有对应接口。标"可选"的按钮是纯前端过滤，不需要后端支持。


### 3.3 总览页与对话页

**总览状态（单面板，外加一条读数）**

- 单面板必含：Carapace 标识、`mode`（idle / attention / cognition / acting / waiting 五值，视觉上必须能区分）、`cognitionCoreReady`。
- 读数条，最多四项：信息源数（`agents.length`）、待处理数（`tasks.pendingAttention`）、执行中数（`tasks.active`）、记忆总数（`memory.total`）。可以少放，不要编造第五项。
- 可选：当前焦点一句话（`focus.label`）。
- 按钮：进入对话、进入运行详情。输入框在总览页也要有。
- 氛围视觉应随 `cognition.active` 和 `cognitionCoreReady` 变化，见第 6 节。

**对话区（条）**

- 一条 = 一条消息，时间升序，最新在底部。用户消息和 Carapace 回复必须能区分。每条必含文本，时间可选。
- 发送后立即出现一条 `pending` 占位条。它在三种情况下消失：收到同 `correlationId` 的 `message.completed`；收到 `message.silent`；收到 `cognition.failed` 或 `cognition.completed`。Carapace 可以合法地不回复（`no_action`），占位不能一直转圈。
- `message.completed` 的 `next` 为 `continue` 或 `wait` 时还有后续消息，保持"思考中"。
- 发送请求失败：该条消息标为"未发送"，带"重试"按钮。
- 空态：没有消息时显示一句引导文字。
- 对话区不放记忆、技能、信息源等观察类内容。

**输入框（单控件）**

- 按钮：发送。Enter 触发发送；输入法组合输入中（`isComposing`，`keyCode 229`）不发送；空白内容不发送。
- 服务端请求体上限 4096 字节，超出返回 413。UTF-8 下一个汉字占 3 字节，加上 JSON 的 `id`、`sessionId`、`device` 字段，建议前端把输入限制在 1000 字以内并在接近上限时提示。
- 未认证时输入框仍可发送，但消息不会带可信会话，写操作无法确认，见 3.7。

### 3.4 运行详情页

**当前焦点（单面板，外加一条时间线）**

| 字段 | 来源 | 为 null 时 |
|------|------|------------|
| 状态词 | `mode` | 不会为 null |
| 一句描述 | `focus.label` | 显示"等待需要关注的信号" |
| 触发来源 | `focus.source` | 显示"—" |
| 触发原因 | `focus.reason` | 显示"—" |
| 待处理数 | `tasks.pendingAttention` | 0 |
| 执行中数 | `tasks.active` | 0 |

时间线是条：一条 = 一个近期认知事件。注意 `state.recentEvents` 最多只有 3 条（后端取 `bus.recent(3)`），更长的历史要用事件流的接口。

**事件流（条）**

- 一条 = 一个事件：时间（`at`）、类型（`type`）、摘要（`summary`）、来源（`source`）。时间降序，新事件在上。
- 类型共九种：`message.received`、`message.completed`、`message.silent`、`attention.created`、`cognition.started`、`cognition.completed`、`cognition.failed`、`action.executed`、`runtime.event`。可以按前缀（message / attention / cognition / action / runtime）给不同图标或颜色。
- 按钮（可选）：按前缀过滤。这是纯前端过滤，不调用后端。
- 初始数据 `GET /api/runtime/events?limit=N`，之后由 SSE 的 `runtime-event` 追加。只保留最近 20 条左右，避免无限增长。
- `message.*` 事件可能带 `message.text`，列表里只显示摘要，超过一行时截断。

**信息源（条）**

- 一条 = 一个信息源：名称（`id`）、状态（`status`）、能力（`capabilities[]`，用一组小标签显示）。
- 当前后端对所有已注册的源都返回 `online`，`offline` 暂时不会出现，但前端要处理该状态。
- 空态：显示"没有在线的信息源"。
- 没有按钮。后端不提供调用次数等统计，不要放占位数字。

**状态栏（条）**

- 三个状态灯加当前时间：Runtime（`/api/runtime/state` 请求是否成功）、事件流（SSE 是否连着）、认知（`cognition.active`）。
- 请求失败时灯变为"不可用"，页面保留上一次的数据，不清空。
- 没有按钮。


### 3.5 记忆海

记忆海是 Carapace 长期记忆的入口。它有多个库，库之间并列且数量固定，所以顶层用"组"。

**第一层：四个库（组，固定四个，并列）**

| 库 id | 中文标签 | 收录的 namespace |
|-------|----------|------------------|
| `projects` | 项目记忆 | `food-agent` |
| `preferences` | 偏好记忆 | `preferences` |
| `knowledge` | 知识记忆 | `knowledge` |
| `experiences` | 经历记忆 | `experiences`、`memory` |

- 每个库的组头必含：中文标签、条数（`count`）、最近更新时间（`updatedAt`，为 `null` 时显示"—"）。海的顶部另显示总条数（`memory.total`）。
- 四个库始终全部显示。`count` 为 0 时标"暂无"，不要因为没数据就隐藏。
- 数据来自 `state.memory`。条数是汇总值，每个 namespace 最多取 200 条，超出会被截断，不是精确总数。
- 按钮：打开某个库（整个组头可点）。

**第二层：打开一个库**

后端现状和目标形态不同，分开写。

| | 现状（今天就能做） | 目标（需要后端先加接口） |
|---|---|---|
| 库头 | 标签、条数、最近更新 | 同左 |
| 档案夹 | 只能显示上表的固定名称。接口不返回 namespace 列表，现有前端的名称来自写死的映射（`dashboard.ts` 里的 `nsByLayer`），也没有各自的条数 | 档案夹为组，带标题，可展开，显示各自条数，名称由接口返回 |
| 记录 | 不能显示。显示一句"记录明细暂未开放" | 档案夹内的记录，一条一行（条） |
| 按钮 | 返回 | 返回、加载更多 |

库内记录用"条"，不用卡片，原因有两个。记录是按时间追加的流水（append-only，更正时用 `supersedes` 指向旧记录），一行一条最直接。记录的 `payload` 是各 agent 私有结构，前端无法统一排版，卡片没有可放的统一字段。

一条记录可以显示的字段，都来自 `InfoRecord` 的信封：

- 时间 `ts`、类型 `type`、来源 `source`。
- 紧急度 `urgency`：0 静默、1 建议汇报、2 紧急推送。
- 置信度 `confidence`（可选，0 到 1）。
- 更正标记：有 `supersedes` 时标"已更正"。
- `payload` 不解析，不显示原文。只有后端另给出展示安全的摘要字段时才显示摘要。

**后端提案（尚不存在，写代码前先与后端确认）**：新增只读接口，例如 `GET /api/runtime/memory?layer=<id>&limit=&before=`，返回展示安全的记录投影，并写入 `types/runtime-presentation.ts`，不要直接返回内部的 `InfoRecord`。现有的 `/api/memory` 只返回四个库的计数，旧标签为英文，新前端用 `state.memory` 即可。

**不做**：编辑、删除、新增记忆。`InfoRecordStore` 虽有 `delete`，但没有对外的 HTTP 接口，记忆的写入和遗忘只能通过对话触发。

**状态**：加载中、空（库内没有记录）、失败（保留已加载的内容并提示重试）都要有。


### 3.6 技能库

技能库回答"Carapace 会做什么"。它与记忆海的组织方式不同：库不固定，分类只列出实际有技能的。

**结构**：组（领域 → 子领域）→ 卡片集合（技能）。

- 分类是受控词表（`types/category.ts`），当前有 `ordering`（`luckin`、`mcdonalds`，门店与菜单查询）、`basic-control`（`screen`、`system`、`filesystem`，截屏、系统信息、文件读取），以及兜底的 `uncategorized`。
- 只显示返回结果里实际出现的分类，不显示空组。未知分类归入 `uncategorized`，不要自行发明分类。
- 技能用卡片集合：每项字段多（摘要、动作、风险、确认、可用），彼此并列，没有先后顺序。

**一张技能卡必含**

- 摘要 `summary`，所属功能 `category.function`。
- 动作 `actions[]`，用一组小标签。
- 风险 `risk`：`read_only`（只读）、`write`（写入）、`external_side_effect`（外部副作用）。三者必须一眼可分，`write` 和 `external_side_effect` 要更醒目。
- 确认 `confirmation`：`required` 时标"需确认"。
- 可用 `available`：为 `false` 时整卡置灰并标"不可用"。

接口返回的对象来自 `catalog.list()`，可能带 `docPath`、`keywords` 等不属于契约的字段。不要依赖它们，尤其不要显示 `docPath`，那是本机文件路径。

**按钮（全部是前端过滤）**：展开收起某个领域或子领域、按风险过滤、仅看可用。技能卡本身没有按钮。

**文案**：技能只是说明元数据，不授予执行权限，卡片上不要出现"运行""执行"。`skills` 为空数组时显示"暂无技能"，这是后端没有注册技能目录时的正常返回，不是错误。

### 3.7 确认卡与认证

写操作必须经用户确认，且确认必须来自已认证的 Dashboard 会话。

**认证状态**（前端要显示当前处于哪种）

| 状态 | 表现 | 按钮 |
|------|------|------|
| 本机模式 | 页面由服务端注入 `localAuth` 标志，发送消息前用 `{}` 自动换取会话，用户无需操作 | 无 |
| 令牌模式 | 需要输入令牌，成功后返回 `csrf` | 解锁 |
| 已解锁 | 后续请求带 `x-carapace-csrf` 头 | 无 |
| 会话失效 | 轮询返回 403，会话有效期 8 小时 | 重新解锁 |
| 未解锁 | 不轮询确认，写操作无法确认 | 解锁（令牌模式） |

未解锁时输入框仍可发送消息，但消息不带可信会话。页面要明确提示"未解锁，写操作无法确认"，不能静默失败。

**确认卡（单面板，出现时打断）**

- 触发：已认证后每 1.5 秒 `POST /api/dashboard/confirmation`（body `{}`），返回的 `prompt` 为字符串时弹出。
- 关键细节：服务端在返回 `prompt` 的同时就清除它，同一条提示不会再次返回。所以前端拿到后必须保存到用户处理完为止，不能因为组件重绘或页面切换而丢掉。
- 内容：`prompt` 原文，按纯文本显示。
- 批准按钮：只在 `prompt` 以 `确认 <24 位十六进制>` 结尾时出现。点击后 `POST` 同一路径，body `{ "approval": "确认 xxxxxxxxxxxxxxxxxxxxxxxx" }`，成功返回 202。提示格式不符时只显示文本，不显示批准按钮。
- 忽略按钮：没有拒绝接口，忽略只是关闭卡片，服务端那条提示已经被取走。要再次操作，需要用户重新在对话里发起。卡片上要说明这一点。
- 同时只显示一张卡。多条提示依次到达时排队。

### 3.8 设计时的取舍与禁区

- 每个页面只回答一类问题：总览回答"在线吗、在干什么"，对话回答"说了什么"，运行详情回答"为什么这样、记住什么、会什么、刚发生什么"。
- 组件怎么分块、合并和排布由设计自行决定，但要遵守 3.9 的底线。
- 后端没有的数据不展示，也不用假数字占位。现有缺口见第 7 节。
- 没有接口的操作不做成可点击控件：编辑或删除记忆、手动执行技能、配置信息源、取消任务。
- 输入文本不要传给视觉效果层，只传聚焦、悬停、最近输入时间。
- 来自 Runtime 的文本（事件摘要、消息、确认提示、焦点描述、记录摘要）一律按纯文本渲染，不用 `innerHTML` 直接拼接。
- 每个组件至少有三种状态：加载中、空数据、请求失败。失败时保留上一次的数据。

### 3.9 自由度与底线

新前端的仪表盘由设计自行组织。组件可以分开放，也可以合进同一个框，用页签、折叠或分栏都行。

**可以自行决定**

- 分块方式：每个组件独占一块，或把几个组件合成一个框。例如把记忆海和技能库合成"存量"框，把当前焦点、事件流、信息源合成"运行"框。
- 位置、大小、主次顺序、配色、动效、页面数量。
- 3.2 里标"可选"的过滤按钮是否要。

**无论怎么组织都必须成立**

1. **确认卡不能藏进页签或折叠里。** 服务端取走提示后不会再发第二次（见 3.7），用户看不到就等于漏掉一次确认。它必须能在任何视图上打断显示。
2. **对话的 `pending` 占位和"未发送，重试"始终可见。** 用户要能分清是 Carapace 没回复，还是消息没发出去。
3. **连接状态始终可见。** 包括 Runtime 是否可达、事件流是否连着。页面保留旧数据时，用户要能看出数据已过期。
4. **记忆海内部仍是四个并列的库。** 合进别的框时也不能压成一个汇总数字，四个库的条数和最近更新时间都要看得到。
5. **技能的风险等级在折叠状态下也看得到。** 至少能看出有没有 `write` 或 `external_side_effect` 类的技能。
6. **3.8 的禁区继续适用。** 没有接口的操作不做成按钮，后端没有的数据不展示。合并组件时最容易出的问题，是顺手给卡片加上"编辑""执行""删除"。

**自查**

- 把窗口缩到窄屏，上面 1 到 5 条是否仍成立。
- 把所有接口都当作空数据或失败，每个框是否仍有可读的状态，而不是只剩标题。
- 把所有组件折叠到最小，确认卡、连接状态、`pending` 占位是否仍然看得到。

## 4. 页面结构与重要组件

整页是 `.snap-viewport` 里竖向排列的三个 `.page`，滚轮一格翻一页（Y2K 主题改为顶部导航翻页）。固定层有主题选择器和底部状态栏。

| 页面 | 根节点 | 内容 |
|------|--------|------|
| 1 总览 | `.hero` | `CARAPACE` 标题、核心圆环 `.core-wrap`、`.strip` 三项读数（Agents / Core / Last seen）、命令输入 `#cmdIn` |
| 2 对话 | `#conversationPage` | `.conversation-shell`：`#chatThread` 消息列表、`#conversationCmdIn` 输入、`#chatClose` 关闭。未配置本机认证时显示 `.dashboard-auth-bar` |
| 3 运行详情 | `.runtime-dashboard` | 左 `.source-panel` 信息源，中 `.focus-panel` 当前焦点，右 `.memory-panel` 记忆库/技能库，下 `.stream-panel` 事件流 |

固定层：`.tpicker`（`#tBtn` / `#tMenu` 切换主题）、`.sbar`（`#sb-pip-*` 三个状态点和 `#sbar-time`）、`.scanlines`、`.ambient`、`#underwaterCanvas`（着色器画布）。

### 4.1 组件清单

| 组件 | 关键节点 / 函数 | 说明 |
|------|-----------------|------|
| 命令输入 | `.cmd` `.cmd-field` `.cmd-input` | 总览页和对话页各一个。对话页输入通过派发 Enter 事件转给总览页输入框再发送，改发送逻辑要看两处 |
| 聊天消息 | `.chat-msg.user / .carapace / .pending`、`appendChatMessage`、`updateChatMessage` | `pending` 气泡在收到同 `correlationId` 的回复或 silent/failed 事件后移除 |
| 当前焦点 | `renderFocus(runtime)` | 写入 `#focus-status` `#focus-state` `#focus-description` `#focus-trigger` `#focus-rule` `#focus-tasks` 和 `#focus-timeline`。每次调用都会派发 `carapace:runtime-state` |
| 信息源列表 | `renderAgentList(agents)` | 渲染 `.agent-item`，`status === 'online'` 用 `.agent-dot.on` |
| 记忆库/技能库 | `renderLibrary(memory)`、`[data-library-tab]` | 记忆库按四层（projects / preferences / knowledge / experiences）展示数量；技能库当前是占位文案，未接 `/api/runtime/skills` |
| 事件流 | `refreshActivity()`、`#actFeed` | 取 `/api/runtime/events?limit=20`，渲染前 15 条 |
| 状态栏 | `refreshStatus()` | 取 `/api/runtime/state`，更新 hero 读数、状态点、信息源、焦点，并派发 `carapace:state-latency` |
| 主题选择器 | `applyTheme(theme, save)` | 设置 `body[data-theme]`，写入 `localStorage['carapace-theme']`，白名单仅 `carapace-prime` / `underwater` / `y2k` |
| 页面翻页 | `enterChatMode` `closeConversation` `goToY2KPage` `syncY2KPage` | 设置 `body.chat-mode` 与 `body[data-dashboard-page]`（`overview` / `conversation` / `runtime`）。对话 5 分钟无操作自动关闭 |

## 5. 视觉重点

三个主题共用同一份 DOM，靠 `body[data-theme]` 切换。没有 `data-theme` 时按 Carapace Prime 处理（CSS 里写成 `body[data-theme="carapace-prime"], body:not([data-theme])`）。

### 5.1 Carapace Prime（默认，黑白灰）

- 色板：背景 `#050505`，文字 `#f2f2f2`，强调色纯白，不使用彩色。`--cyan / --green / --amber` 都被映射为灰。
- 视觉重点是页面左上角 (28, 28) 处的三段旋转白弧，加两条淡斜线，由全屏着色器绘制。认知核心就绪后慢转，认知运行时加速并变亮。居中的 `.core-wrap` 圆环在该主题下 `visibility: hidden`，不是视觉重点。WebGL 不可用时退回 `.mono-orbit-fallback` 的 SVG 三段弧。
- 表面是无框、细线风格：命令输入框 `.cmd-field` 是 `rgba(0,0,0,.38)` 底、10% 白边、直角，聚焦时边变为 26% 白。认证栏输入框用四角和底边的 1px 白线渐变代替边框。
- 回复完成时 `effects.js` 的 `triggerMonochromeComponentWave` 从左上角 (28, 28) 沿页面里近白色的边框和文字扩散一圈 Canvas 白线涟漪（约 2.7s）。它按计算样式扫描 DOM，新增组件时边框色要落在近白范围内才会参与。
- 字体：`--ff: Inter`，`--mono: Space Mono`，`dashboard.ts` 只写了 Google Fonts 的 `preconnect`，没有对应的样式表链接，也没有 `@font-face`，所以只有本机已安装 Inter / Space Mono 时才会用到它们，否则回退到系统字体。Y2K 主题另行指定 Arial / Microsoft YaHei UI / Consolas。

### 5.2 Underwater

- 在 Carapace Prime 结构上换色：背景 `#0b0f1a`（body 实际 `#060910`），强调 `#7dd3fc`，青 `#22d3ee`，绿 `#4ade80`，琥珀 `#f59e0b`。
- 视觉重点是着色器的水下光束和回复完成后的脉冲（`triggerUnderwaterPulse`，主题内最短间隔 5s）。
- `uTheme` uniform 在单色和水下两套 GLSL 输出之间混合，两个 `shader.js` 以字符串数组形式挂在 `window.carapacePrimeShader` / `window.carapaceUnderwaterShader`，由 `renderer.js` 拼接。改 GLSL 要保证两个数组拼出的 `main()` 合法。

### 5.3 Y2K / Crystal Array（最完整的一套）

- 风格：浅色纸面 + 光学玻璃 + 套准油墨。`color-scheme: light`，纸白 `#f8fafc`，墨蓝 `#102039`，主色 `#174cad`，冰蓝 `#8fd4ec`，点缀绿 `#87d535`，橙 `#c04d1e`。
- 视觉重点一：右侧的 3D 晶体阵列。`crystal-burst.js` 用 `MeshPhysicalMaterial` 做折射晶体簇，`mountCrystal(canvas, input)` 返回 dispose 函数。晶体随输入框状态变化：聚焦时前景晶体沿自身方向回缩并增亮（`input.focus`），悬停未聚焦时整体略微外扩（`input.hover`），输入时前景晶体短促抖动（`input.lastInput`）。输入内容不会传给渲染层，只传这三个状态。
- 视觉重点二：左侧的 `CARAPACE` SVG 字标、蓝色斜纹下划线、`运行快照` 读数面板（信息源 / 执行中 / 记忆条目 + 当前焦点）、右上角旋转的 `COGNITION CORE` 扫描盘。
- 视觉重点三：顶部固定导航 `.y2k-mast`（总览 / 对话 / 运行详情）、底部 `SYS /` 状态栏、`02 / COMMAND INPUT` 深蓝端口条。
- 几何语言：直角、1px 细线、斜切角（`clip-path`）、等宽小字编号（`01` `FIG. A`）、点阵和 -55° 斜纹。圆角几乎不用，只有 `.y2k-sight` 和扫描盘是圆。
- 降级：WebGL 或 `crystal-burst.js` 加载失败时保留 `.y2k-crystal-field` 的 CSS 切片晶体（`body.y2k-webgl-ready` 控制二选一）。`prefers-reduced-motion` 下动画时长压到近零，晶体取静态构图。
- 手机断点 `max-width: 739px`：隐藏扫描盘、`.y2k-sight`、部分导航编号，hero 改单列。运行详情在 `960px` 以下改单列且焦点面板置顶。
- 排版规范与参考图在 `prototypes/y2k-demo/Y2K-Typography-System.md`，是设计意图文档，线上 CSS 只实现了其中一部分（见 7 节）。

## 6. 数据契约与接口

前端只消费 `types/runtime-presentation.ts` 定义的投影，不读 Runtime 内部模型。

| 接口 | 用途 |
|------|------|
| `GET /api/runtime/state` | 返回 `{ state }`，`RuntimePresentationState`：`mode`（idle / attention / cognition / acting / waiting）、`focus`、`cognition.active`、`cognitionCoreReady`、`tasks`、`agents`、`memory.layers`、`recentEvents` |
| `GET /api/runtime/events?limit=N` | 返回 `{ events }`，`RuntimePresentationEvent[]` |
| `GET /api/runtime/stream` | SSE，事件名 `runtime-state` 与 `runtime-event`。断线 5 秒后重连 |
| `POST /api/runtime/commands` | 发送消息，body `{ text, id, sessionId, device }`。需要 `x-carapace-csrf` 头（本机认证模式下） |
| `POST /api/dashboard/auth`、`POST /api/dashboard/confirmation` | 认证令牌与写操作确认，使用 HttpOnly Cookie + CSRF |
| `GET /api/dashboard/reminders` | 已认证 Dashboard session 的私有提醒消费端点；需同源 Cookie + CSRF，不进入公共 Runtime SSE |

`dashboard.ts` 里还有 `/api/runtime/skills`、`/api/runtime/ingest` 等路由，前端页面目前不调用 skills（技能库是占位文案）。`ingest` 的实现不在本文覆盖范围，改动前先读路由代码。

驱动视觉的字段：

- `cognition.active` → `setUnderwaterThinking`，着色器加速。
- `cognitionCoreReady` → `setCognitionCoreReady`，着色器开始旋转，`body[data-core-ready]` 控制回退 SVG 动画。
- `runtime-event` 的 `cognition.started` → 进入思考态；`message.completed` → 追加回复、结束思考态，并触发脉冲（水下）或白线涟漪（Carapace Prime）；`message.silent` / `cognition.completed` / `cognition.failed` → 结束思考态并清掉对应 `pending` 气泡。
- `next` 为 `continue` 或 `wait` 的 `message.completed` 不算最终回复，思考态保持。

主题之间的解耦点是两个 DOM 事件：`carapace:runtime-state`（detail 为 state）和 `carapace:state-latency`（detail 为毫秒数或 null）。Y2K 的读数面板只监听这两个事件，新主题也应这样接入，不要直接改 `renderFocus`。

## 7. 开发约定与已知缺口

约定：

1. 新视觉功能优先做成新主题文件，放 `themes/<name>/`，在 `dashboard-assets.ts` 登记，在 `dashboard.ts` 里加 `<link>`、选择器条目和 `applyTheme` 白名单。
2. 主题 CSS 全部用 `body[data-theme="<name>"]` 限定作用域，避免影响其他主题。
3. 所有动画尊重 `prefers-reduced-motion`，WebGL 失败要有 CSS 或 SVG 回退。
4. 用户输入只能以状态（聚焦、悬停、输入时间）传给渲染层，不传文本。
5. 往 `innerHTML` 拼接的内容一律转义（现有的 `esc`、`libraryEscape`、`escape`）。事件摘要和消息文本来自 Runtime，视为不可信。
6. 模板字符串里写内联脚本和 CSS，注意反引号、`${}` 和反斜杠转义。

已知缺口（读代码得出，未在浏览器核对）：

- `.y2k-cross`、`.y2k-trace` 由 `y2k/index.js` 注入，但没有任何样式，是空元素。
- `Y2K-Typography-System.md` 里的 Druk Wide 字体、三层下划线、电路走线、刻度尺、速度线、断裂条纹没有在线上 CSS 实现。已实现的有噪点（`body::before` 的 grain）、斜纹、斜切角标签、点阵底纹。
- 技能库页签是占位，没有读取 `/api/runtime/skills`。
- `#focus-budget`、"Cognitive Budget: Not configured"、信息源的 "calls today —" 都是静态占位。
- 信息源列表里 `renderAgentList` 定义了变量 `on` 但没有使用。
- `hero-core` 在状态请求成功后固定写 "Online"，不反映 `cognitionCoreReady`。
- `effects.js` 的白线涟漪只在 `carapace-prime` 主题生效，其他主题下函数在入口处直接返回。

## 8. 未接入的 spatial 模块

`themes/y2k/spatial.js` 与 `spatial.css` 实现了一个"轨道式空间导航"：六个站点（SYSTEM / OPERATIONS / MEMORY / MODULES / ENVIRONMENT / RUNTIME）绕晶体环排列，左侧读数面板显示当前站点的指标，支持滚轮、方向键、上一个/下一个按钮，并向 `crystal-burst.js` 提供 `optics.orbit` 投影接口。

读取时的状态：`dashboard-assets.ts` 没有登记这两个文件，`dashboard.ts`、`y2k/index.js` 里也没有任何引用（`spatial`、`CarapaceSpatial` 全仓搜索无命中）。`crystal-burst.js` 里有对应的 `orbit` 分支，仅在传入的 `input.orbit` 存在时启用，而 `y2k/index.js` 传入的 `input` 只有 `hover / focus / lastInput`，所以该分支不会运行。它是半成品或被撤下的功能，接入前需要：

1. 在 `dashboard-assets.ts` 登记两个文件并在页面加载。
2. 在 `y2k/index.js` 调用 `window.CarapaceSpatial.mount(stage, optics, { enabled, showRuntime })`，并把 `optics` 同步给 `mountCrystal`。
3. 给它提供 `state`、`services`、`latency`、`events` 数据。`services` 与 `plugins` 字段在当前 `RuntimePresentationState` 里没有，需要后端扩展契约或删掉对应读数。

设计稿在 `prototypes/spatial-design/SPATIAL_DESIGN_CONCEPTS.md`。

## 9. 修改后的检查清单

- 三个主题各切换一次，刷新后 `localStorage['carapace-theme']` 能恢复。
- 总览、对话、运行详情三页都能到达，对话页 `×` 和 5 分钟空闲都能关闭。
- 发送一条消息：`pending` 气泡出现，收到回复后消失，事件流和聊天记录各多一条。
- 开启系统"减少动态效果"，页面没有持续动画，晶体或着色器取静态构图。
- 手动让 WebGL 失败（或禁用硬件加速），确认回退可用。
- 窗口宽度 1600、960 以下、739 以下各看一次 Y2K 布局。
- 改了 `dashboard.ts` 后在 `app-cordis` 运行 `npm run typecheck`，再 `npm run build` 并重启服务。
- 可跑 `npm run smoke:dashboard-runtime`，它覆盖 Dashboard 运行时与确认流程，不覆盖视觉。

## 10. 相关文档

- 根目录 `AGENT.md`：Runtime 总览，其中 "Frontend Runtime Presentation Contract" 条目（2026-09-20）是本契约的来源。
- `prototypes/y2k-demo/Y2K-Typography-System.md`：Y2K 排版与装饰规范。
- `prototypes/spatial-design/SPATIAL_DESIGN_CONCEPTS.md`：空间导航设计稿。
- 根目录 `AGENT.md` 的维护规则要求实质变更同步文档。前端有结构或契约变化时，同时更新本文。
