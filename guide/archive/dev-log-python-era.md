# Project Orca — 开发日志归档：Python 版时代（2026-06）

> 从 `dev-log.md` 归档。Python 版已于 2026-08-27 删除，此段仅保留历史记录，不代表当前实现。
> 当前主线日志见 `dev-log.md`。

## v1.1.0（2026-06）

### 新增：瑞幸咖啡 AI 自动点单（WIP）

利用瑞幸官方 AI 开放平台 (open.lkcoffee.com) 的 CLI 工具，实现通过 Orca 自然语言下单。

#### 接入方式
- **方案 A：CLI 封装** — Python subprocess 调用 `luckin` 二进制
- 瑞幸 CLI v0.0.1，支持 store/menu/order preview/order create 等命令

#### 新增文件
- `src/tasks/__init__.py` — 任务模块包
- `src/tasks/luckin.py` — LuckinClient，封装 luckin CLI 全部命令的异步 Python 类

#### 修改文件
- `src/config.py` — 新增 `LUCKIN_BINARY_PATH` 配置项
- `src/core/agent.py` — TOOLS 新增 `luckin_lookup` / `luckin_order` 两个工具
- `src/core/orchestrator.py` — 注册 luckin lookup/order 回调
- `TODO.md` — 更新进度

#### CLI 安装
- Windows: `irm https://open.lkcoffee.com/window/install | iex`
- 已安装至 `D:\Git\cmd\luckin.exe`

#### 待完成
- [ ] 首次登录：`luckin.exe login`（手机验证码）
- [ ] 端到端点单流程测试
- [ ] 错误处理完善（未登录提示、下单失败重试等）

---
## v2.0.0（2026-06）

### 架构重构：ReAct → Plan-then-Execute（Phase A）

按照 `guide/vision/memory-pack.md` 设计规范进行架构重构，将 agent 从 ReAct 循环迁移为 DSL + Skill Registry + Runtime 架构。

#### 核心变更

| 旧架构 | 新架构 |
|--------|--------|
| `agent.py` ReAct 循环 | `core/planner.py` — LLM 只出 DSL 计划 |
| 分散的 tool callbacks | `skill/registry.py` — 统一 Skill Registry |
| LLM function calling 直接调工具 | `dsl/validator.py` — 四层校验 |
| "边想边干" | `runtime/engine.py` — 顺序执行 DSL |

#### 新增模块

- `dsl/schema.py` — Plan / SkillCall 数据模型，JSON 格式，支持 `{{step.id.output}}` 引用
- `dsl/validator.py` — 四层校验：安全审查 → 格式 → 引用 → skill 参数
- `skill/registry.py` — SkillRegistry（metadata + handler 映射，closed-world）
- `skill/builtins.py` — 10 个内置 skill 注册工厂
- `skill/handlers/` — reply / capture_screenshot / analyze_image / click / double_click / right_click / move_mouse / type_text / scroll / search_web
- `runtime/context.py` — RuntimeContext 纯数据容器
- `runtime/engine.py` — DSL 顺序执行器，fail-fast，引用解析
- `core/planner.py` — 三阶段规划器（关键词匹配 → 约束过滤 → LLM 出 DSL）
- `guide/mainline/decisions.md` — 全部架构决议文档

#### 迁移策略

三阶段过渡：
- **Phase A（当前）**：新代码平行编写，不删旧文件
- **Phase B**：`USE_NEW_ARCH=true` 环境变量开关切换
- **Phase C**：验证通过后清理旧文件

#### 决议文档

详见 `guide/mainline/decisions.md`，共 6 个话题 ~40 条决议：
- DSL、Skill Registry、Validator、Planner & Skill Selection、Orchestrator、Runtime

#### 后续修正
- **D-ORC-03 (ACK 条件化)**：纯闲聊（一步 reply）跳过 ACK，多步或操作才发。同步更新了 planner prompt 和 orchestrator `_is_simple_chat` 判断。

#### 待完成
- [ ] Phase B：端到端测试新架构
- [ ] Phase C：清理旧文件（agent.py、action/、vision/、chat.py）

---

### 配置方式

复制 `.env.example` 为 `.env`，填写：

```env
DEEPSEEK_API_KEY=sk-xxx          # DeepSeek API Key（意图分析、聊天）
QWEN_API_KEY=sk-xxx              # 阿里云百炼 Qwen API Key（视觉分析）
FEISHU_APP_ID=cli_xxx             # 飞书应用 App ID
FEISHU_APP_SECRET=xxx             # 飞书应用 Secret
```
---
## v2.1.0（2026-06）

### 修整与增强

| 变更 | 说明 |
|------|------|
| 串行锁 (D-ORC-04) | 同一时间只执行一个 plan，第二条排队 |
| ACK 条件化 (D-ORC-03) | 纯闲聊跳过 ACK，多步/操作才发 |
| JSON 提取增强 | `_extract_json` 从 LLM 输出中智能提取 JSON |
| Markdown 剥离 | 自动去掉 LLM 包在 ```json 里的代码块 |
| 编码修复 | `-X utf8` 解决中文乱码 |
| refine skill | 新增润色 skill，视觉分析结果先经 DeepSeek 转 Orca 语气再回复 |
| Planner 关联规则 | `analyze_image` 自动带上 `refine` |
| 移除 Planner 中 Orca 人设 | 避免 LLM 混淆角色输出非 JSON 内容 |

### 新增文件
- `src/skill/handlers/refine.py`

### 修改文件
- `src/core/orchestrator.py` — 串行锁、ACK 条件化、`_is_simple_chat`
- `src/core/planner.py` — 移除 ORCA_PERSONA_PROMPT，加强 JSON 指令，关联规则
- `src/dsl/validator.py` — `_extract_json` 智能提取
- `src/skill/builtins.py` — 注册 refine skill
- `guide/mainline/decisions.md` — D-ORC-03 更新

---
## v2.1.1（2026-06）

### 变更
- **narration 字段**：DSL 每步新增 `narration`，由 LLM 动态生成，替代固定的 `progress_message`
- **关键词匹配增强**：支持单字中文匹配 + 双向描述匹配（描述→消息 + 消息→描述）
- **引用规则强化**：LLM prompt 明确 step id 不能和 skill 名称混淆
- `analyze_image` 描述更新：说明 image_path 三种来源，Planner 据此自动编排截图步骤

### 修改文件
- `dsl/schema.py` — SkillCall 新增 narration 字段
- `core/planner.py` — prompt 加 narration schema/示例，加引用规则，关键词匹配增强
- `runtime/engine.py` — 执行前发送 narration（优先），无则 fallback 到 progress_message
- `skill/builtins.py` — analyze_image 描述更新

---
## v2.2.0（2026-06）

### 多轮会话状态机 + 瑞幸点咖啡流程重构

#### 新增：`session_state`（handler 跨轮数据通道）

`SkillDeps.session_state: dict` — handler 写入、Orchestrator 搬运、Planner 读取的跨轮数据通道。

- `handle_find_store` → 写入 `store_list`（结构化门店列表）、单店命中时写入 `selected_dept_id`
- `handle_search_menu` → 确认 `selected_dept_id`
- Orchestrator 将 `session_state` 同步到 `active_task.context`
- Planner 注入 LLM prompt：门店列表、选中门店信息直供 LLM，不再从对话历史文本提取

#### 新增：`active_task`（Orchestrator 级会话状态机）

`Conversation.active_task: dict | None` — 跨 plan 的会话级任务跟踪，挂在 session 上。

```python
active_task = {
    "task_type": "luckin_order",   # DSL 顶层字段，Planner 标记
    "stage": "store_selected",     # 当前进度
    "context": { ... }             # 关键状态（从 session_state 同步）
}
```

**注入流程**：
1. 消息进入 → Orchestrator 检查 `conv.active_task`
2. 存在则格式化为"当前有未完成任务：luckin_order，进度：store_selected" → 注入 Planner prompt
3. Planner 生成 DSL（可选顶层 `task_type` / `stage`）
4. 执行后 → Orchestrator 解析 DSL → 更新/清空 `conv.active_task`

**生命周期**：
- `task_type` 存在 → `active_task` 保持或更新
- `task_type` 缺失/空 → 自动清空（用户转移话题/任务结束）
- 不需要额外"取消" skill

#### Planner 关键词匹配增强

- 有 `selected_dept_id` 时自动排除 `luckin_find_store`（防止选店后误调）
- 有 `store_list` + 选择关键词（"第"、"这"、"那"等）时自动加入 `luckin_search_menu`
- system prompt 新增多轮示例（"第一家"、"喝生椰拿铁"）

#### 旧文件清理（Phase C）

删除 `src/action/`、`src/vision/`、`src/core/agent.py`、`src/core/chat.py`、`src/tasks/luckin.py` — ReAct 架构旧文件。

#### 修改文件

| 文件 | 改动 |
|------|------|
| `src/runtime/engine.py` | `SkillDeps` 新增 `session_state: dict` |
| `src/skill/handlers/luckin.py` | `handle_find_store`/`handle_search_menu` 写入 `session_state` |
| `src/core/planner.py` | 接收 `session_state` + `active_task`，注入 prompt；关键词匹配增强 |
| `src/core/orchestrator.py` | `active_task` 状态机：注入 → 执行 → 更新 |
| `src/core/history.py` | `Conversation` 新增 `active_task` 字段 |
| `src/dsl/schema.py` | `Plan` 新增 `task_type` / `stage` 字段 |

---
## v2.3.0（2026-06）

### 瑞幸 skill 补全 + 下单流程修复

#### 新增：3 个瑞幸 MCP skill

| Skill | 用途 | 
|-------|------|
| `luckin_switch_product` | 切换规格选项（冰/热、杯型、糖度），返回 variant SKU |
| `luckin_query_order` | 查询订单状态、取餐码 |
| `luckin_cancel_order` | 取消订单 |

配套 MCP client 新增 `switch_product` / `query_order_detail` / `cancel_order` 三个方法。

#### 修复：下单流程

| 问题 | 修复 |
|------|------|
| `get_product_detail` 返回"未知商品" | MCP 返回包在 `data` 字段里，改为读 `data.productName` + `data.productAttrs` |
| 跳过规格直接下单 | 新增 `specs_shown` 守卫，预览前检查 |
| reply 硬编码成功消息 | 规则 3：必须引用上一步 output |
| `createOrder` 坐标用北京默认值 | 改为 `.env` 的 `LUCKIN_LAT/LNG`（重庆坐标） |
| Validator 层 3 错误无重试 | 层 3（参数校验）失败也触发 retry 并注入错误反馈 |
| LLM 用 `{{step.x.output}}` 引用已知值 | 规则 4：已知信息直接抄字面量，禁止引用 |

#### 新增：`STAGE_SKILL_MAP` 阶段性注入

按 `active_task.stage` 强制注入当前阶段所需 skill，替换旧的关键词 hack：

| 阶段 | 强制注入 |
|------|---------|
| `store_listed` / `store_selected` | `luckin_search_menu` |
| `menu_searched` | `luckin_get_product_detail` |
| `detail_shown` | `luckin_preview_order` |
| `previewed` | `luckin_create_order` |

#### 修改文件

| 文件 | 改动 |
|------|------|
| `src/tasks/luckin_mcp.py` | 新增 switch_product / query_order_detail / cancel_order |
| `src/skill/handlers/luckin.py` | 新增 3 handler + 修复 get_product_detail + specs_shown 守卫 |
| `src/core/planner.py` | STAGE_SKILL_MAP + 规则 3/4 补充 |
| `src/core/orchestrator.py` | active_task 格式化优化 + Validator 层 3 retry |
| `src/skill/builtins.py` | 注册 3 个新 skill |

---
