# Project Orca — 待办事项

> app-cordis 为唯一主线，Python 版已删除。主线阶段状态见 `guide/mainline/orca-phases.md`，本文件维护**当前待办**与**支线优先级清单**。

## 主线（Phase 9）

Phase 9 的三条支线已**基本落地**（9.A QQ 通道、9.B 写操作确认、9.C 公开信息源），均通过模拟 smoke；**真实环境端到端验收尚未完成**，故 Phase 9 暂不标记完成。

### Phase 9.A — QQ 通道（实现完成，待真实验收）

- [x] QQ 图片经受限 HTTPS 域名下载 → 复用 `food-image` 管线识别 → 写 food-log
- [x] QQ 文件下载（`ORCA_QQ_FILE_ACTION_ENABLED=1`，需绑定用户明确请求单一附件）
- [x] QQ → Runtime 链路对等，按 `channelSessionId` 区分来源并回复
- [x] QQ 回复目标显式配置（`ORCA_QQ_REPLY_TARGETS`）、消息去重、重连上限
- [ ] 真实 QQ/SnowLuma 环境端到端验收（图片识别、文件下载、多通道路由）

### Phase 9.B — 写操作确认授权（实现完成，待真实验收）

- [x] 三通道可信 sender identity（QQ 绑定用户 / 飞书签名加密回调 / Dashboard 认证会话）
- [x] `requiresConfirmation=true` → 确认请求 → 验证 sender → 执行；5 分钟超时
- [x] 伪造/重放确认拦截；IntentionStore 记录待确认与终态
- [x] 瑞幸/麦当劳点餐订单取消（默认关闭，逐次确认）
- [ ] 真实写操作（点单、桌面控制）供应商侧端到端验收

### Phase 9.C — 公开信息源（实现完成，待真实验收）

- [x] InfoAgent 框架（Registry / Executor / Store / Router R0+R1）
- [x] stdio MCP 客户端基座 + Campus InfoAgent + 只读 Action
- [x] Web Search（Serper）、Weather（Open-Meteo）只读 InfoAgent
- [x] 校园通知每日 08 时定时抓取（`ORCA_CAMPUS_DAILY_ENABLED=1`）
- [ ] Serper 配置密钥后的真实搜索验收；天气/校园真实对话链路验收

---

## 支线（Phase 9 后续小更新，优先级降序）

> 以下支线均属 **Phase 9 后续小更新**，不单列新 Phase。✅ 表示已落地。

### T1 — Working Memory 版本校验（✅ 已实现）

- [x] `workingMemoryVersions` 按 `channelSessionId` 维护递增版本
- [x] `CognitionCore` 在提交前校验版本 / 任务快照 / 请求所有权
- [x] 版本不一致时降级为不发布（`smoke:working-memory-version` 覆盖）

### T2 — 动态认知预算（✅ 已实现）

- [x] `CognitiveScheduler.estimateComplexity()`（输入长度 / 意图数 / 历史耗时）
- [x] 估算轮次（3–20）与时长（30–300s），写入 `continuationBudget.max`
- [x] 预算耗尽后阻止进一步 Action，仍允许回复

### T3 — 事件保留语义化（✅ 已实现）

- [x] EventBus 按事件类型应用 Tier 1 24h / Tier 2 6h / Tier 3 1h TTL；总容量受限时优先淘汰低保留级别事件。

### T-Time — 用户定时 Action（未开始）

- [ ] 创建、列出和取消用户定时任务；明确 IANA 时区、可信用户/会话绑定、持久化及重启恢复，未具备完整生命周期前不注册创建类 Action。

### T4 — ActionResult 元决策（⏳ 未开始）

- [ ] 同 Action 失败 2 次后切换 `rethink`，Scheduler 重新 enqueue

### T5 — MemoryStore 多 source 冲突（低优先级）

- [ ] `LongMemoryFact` 支持 `sourceRecord[]`；identity 含 source；L2 聚合；迁移脚本

### T6 — LLM 辅助 Reflection（低优先级）

- [ ] Episode 达阈值触发 LLM Reflection Session（不回复 IM / 不写 WorldState / 不触发 Action）

### T7 — 自主 Briefing（低优先级）

- [ ] 日报生成（昨日 Episode + 活跃 Intention + 24h 新事实 + 当日规则），经 NotifyHandler 发送

### T8 — EventBus 持久化 + WorldState 时间轴（远期）

- [ ] append-only log、`queryAt(timestamp)`、`replay(from, to)`

### T-FS — 文件系统共享能力（✅ 基础阶段已完成）

Orca 和子 Agent 共用同一套文件系统工具接口，权限由 Mandate 确定，不绕过 ActionExecutor。

- [x] **T-FS-1**：契约设计文档（`guide/branch/filesystem/shared-filesystem-contract.md`；Worker/Mandate 尚未实现，需按契约拒绝授权缺失的调用）。
- [x] **T-FS-2**：只读工具实现（`fs.list`、`fs.read`、`fs.find`、`fs.grep`；`ORCA_FS_ALLOWED_PATHS`、路径隔离、大小/深度/耗时边界、Worker 正则搜索）。
- [x] **T-FS-3**：受控写入工具实现（`fs.mkdir`、`fs.write`、`fs.append`；确认摘要绑定目标和内容，覆盖保留 `.bak`，并发重检，不支持递归删除）。

### T-WM — ConversationStore 摘要折叠（中优先级）

- [ ] 消息超过 `historyTurns` 阈值时，对溢出部分生成摘要段落作为记忆折叠点插入 context，而非直接丢弃。对应 `orca-final-target.md §22.4`。

### T-Recall — Chain of Recall 主动历史检索（中优先级）

- [ ] CognitionCore 推理中需要更早上下文时主动查询 ConversationStore 或 MemoryStore，而非每次全量注入。对应 `§22.4`。前置：T-WM。

### T-Worker — Worker Session 机制（远期）

- [ ] ①Worker 类型定义（独立 context / working dir / 认知预算 / Mandate）；②创建 / Report 回传 / 结果进入 Orca WorldState 协议；③Thread Subscription（后续消息路由到对应 Worker）；④Mandate 越界退回 Orca 重评估。对应 `orca-final-target.md §12`、`§22`。前置：T-FS 系列。

---

## 其他待办

### 固定维护窗口（类睡眠自检与记忆存档）

- [ ] `reflection:due → ReflectionEngine.reflectNow()` 自动闭环
- [ ] 维护窗口 runner（只读自检 + Episode 扫描 + Candidate 晋升 + 过期清理 + SelfCheckReport）
- [ ] 固定时段配置 + `windowKey` 幂等 + maintenance lock/超时/finally
- [ ] 隔离 `test-rule-always-trigger`；补维护窗口 smoke

### 迁移与基础设施

- [ ] R2 LLM 工具选择路由（信息源 > 8 个时）
- [ ] WorldState 持久化（重启保留）
- [ ] PC/Calendar/Phone adapter 真实实现（替换 mock）
- [ ] 群聊免 @ 替代方案（D-AGENT-13，当前 SnowLuma 用显式回复目标）

### 公网入口迁移（服务器到期，暂缓）

- [ ] 评估新 VPS / Cloudflare Tunnel
- [ ] 迁移前轮换曾使用的第三方凭据与外部 Push token

### 本地化 MCP 技能包库（规划）

- [ ] manifest 规范、目录布局、Action 命名、三态；复用 SkillCatalog；安全审核 + fail-closed 测试

### Dashboard 对话空间与会话恢复（规划）

- [ ] 页面状态（landing/conversation/background）+ `DashboardConversationState`
- [ ] 刷新恢复会话、SSE 去重、主动消息策略、闲置折叠

### 技术债

- [ ] 飞书事件订阅加密模式支持（确认链路已支持 `FEISHU_ENCRYPT_KEY`，其余飞书功能待核）
- [x] `.env.example` 补充 Phase 9 新增配置键（weather/serper/campus daily/stdio mcp/qq reply targets/reconnect attempts）
- [ ] `.env.example` 补全历史遗留配置键（`ORCA_ACT_ENABLED` / `ORCA_ACT_ALLOWLIST` / `ORCA_URGENCY2_ENABLED` / `ORCA_WORKSPACE_ROOT`，均为 pre-existing，非本次新增）

### 远期

- [ ] 摄像头视觉感知（P2）
- [ ] 语音唤醒 + ASR（P2）
- [ ] 自定义 TTS 音色（P2）

### 微信 OneBot 桥接（待评估）

- [ ] 评估并测试微信到 OneBot v11 的现成桥接项目；首选候选 Flandora，安装前核实微信客户端版本兼容性、发布资产摘要和安全边界，仅用备用账号与本机监听端点验证。不得将非官方桥接视为低风险，需接受其声明的封号风险。
