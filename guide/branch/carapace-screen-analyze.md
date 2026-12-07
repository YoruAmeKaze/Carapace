# screen.analyze 设计文档

> 状态：设计阶段
> 日期：2026-12-04
> 关联：`modules/skills/windows-mcp/SKILL.md`、`app-cordis/src/plugins/windows-mcp-actions.ts`
> 当前实现：`auto` 仅在 UIA 无结果时调用视觉；整屏画面用 `vl-only` 或 `combined`。`windowTitle` 仅过滤 UIA，不会切换窗口或裁图。`paths` 和 `scope` 描述执行路径、失败阶段及范围。下文其余内容包含设计规划。

---

## 1. 定位

`screen.analyze` 是 Carapace 理解当前屏幕状态的统一入口。它组合两条信息源：

- **UI Automation**：读取原生控件树。当前文本快照提供中心点，以 `boundsKind: 'center-point'` 和 1×1 占位表示，不是实际控件矩形。
- **VL 模型**（截图 + 视觉语言模型，新增串联）：通过截图分析覆盖 UI Automation 无法触达的自定义渲染界面（游戏、Canvas、Electron 自绘控件等）。

两条路径不互斥，`source` 字段标注每个元素的来源，后续写操作根据 `source` 自动决定安全级别。

**不做的事：**
- 不直接执行点击或键盘输入（执行由独立的 `mouse.*` / `keyboard.*` Action 负责）
- 不持久化截图内容（截图只在进程内短期缓存，不进 MemoryStore 或日志）
- 不用于身份认证或写操作确认（只读感知）

---

## 2. 双路径架构

```
screen.analyze()
  ├── Path A：UI Automation（优先）
  │     windows-mcp uiSnapshot
  │       → 控件树（文本快照仅有中心点）
  │       → source: 'ui-automation'
  │
  └── Path B：VL 分析（fallback / 补充）
        windows-mcp screenshot
          → base64 图像
          → LlmClient（vision，可选本地 Qwen VL 或 API 模型）
          → 界面描述 + 元素坐标推理
          → source: 'vl-inference'，confidence: 'medium' | 'low'

结果合并：
  UI Automation 元素优先，VL 补充 UI Automation 覆盖不到的区域
```

---

## 3. 接口定义

### 3.1 请求

```typescript
interface ScreenAnalyzeInput {
  /**
   * 分析模式：
   *   'auto'      — 优先 UI Automation，自动决定是否补充 VL（默认）
   *   'ui-only'   — 仅 UI Automation，不调 VL（快速，适合原生 UI）
   *   'vl-only'   — 仅 VL 截图分析（适合自定义渲染界面）
   *   'combined'  — 强制两路都跑，合并结果
   */
  mode?: 'auto' | 'ui-only' | 'vl-only' | 'combined'

  /**
   * 聚焦窗口标题（可选）。
   * 只筛选已有 UIA 窗口归属，不切换窗口，也不裁剪桌面截图。
   */
  windowTitle?: string

  /**
   * VL 分析时使用的模型（可选）。
   * 未指定时用屏幕专用配置；留空时 Ollama 使用 minicpm-v:latest，DashScope 沿用 QWEN_VL_MODEL。
   */
  vlModel?: string
}
```

### 3.2 返回

```typescript
interface ScreenAnalyzeResult {
  /** 自然语言描述当前屏幕 */
  description: string

  /** 当前前台窗口 */
  activeWindow?: {
    title: string
    processName: string
    bounds: ElementBounds
  }

  /** 识别到的 UI 元素列表 */
  elements: ScreenElement[]

  /** 分析来源 */
  sources: Array<'ui-automation' | 'vl-inference'>

  /** 分析耗时（毫秒） */
  durationMs: number
}

interface ScreenElement {
  /** 元素类型 */
  type: 'button' | 'input' | 'menu' | 'menuitem' | 'checkbox' |
        'link' | 'text' | 'image' | 'list' | 'listitem' | 'other'

  /** 显示标签或文本内容 */
  label: string

  /** 屏幕坐标（像素，相对屏幕左上角） */
  bounds: ElementBounds

  /**
   * 坐标来源：
   *   'ui-automation' — 文本快照仅有中心点，不能当作控件边界
   *   'vl-inference'  — 模型推理坐标，相对缩放后的截图，仅供观察
   */
  source: 'ui-automation' | 'vl-inference'

  /**
   * 置信度（仅 vl-inference 有意义）：
   *   'high'   — VL 明确识别（元素有清晰边界和标签）
   *   'medium' — VL 推断（元素存在但边界不确定）
   *   'low'    — VL 猜测（模糊或遮挡）
   */
  confidence?: 'high' | 'medium' | 'low'

  /** 是否当前聚焦 */
  focused?: boolean

  /** 是否可交互 */
  interactive?: boolean
}

interface ElementBounds {
  x: number   // 左上角 x
  y: number   // 左上角 y
  w: number   // 宽
  h: number   // 高
}
```

---

## 4. VL 模型接入方式

复用现有 `llm.ts` 中的 vision 客户端接口，不引入新的模型客户端。

```typescript
// 请求格式（与 food-image 管线相同）
const vlResponse = await llmClient.vision({
  model: input.vlModel ?? config.defaultVisionModel,
  messages: [{
    role: 'user',
    content: [
      {
        type: 'image_url',
        image_url: { url: `data:image/png;base64,${screenshotBase64}` }
      },
      {
        type: 'text',
        text: SCREEN_ANALYSIS_PROMPT
      }
    ]
  }],
  response_format: { type: 'json_object' }
})
```

**系统 Prompt（`SCREEN_ANALYSIS_PROMPT`）：**

```
分析这张屏幕截图，以 JSON 格式输出：
{
  "description": "一句话描述当前屏幕状态",
  "activeWindow": "当前前台窗口标题",
  "elements": [
    {
      "type": "button|input|menu|text|...",
      "label": "元素文字或描述",
      "bounds": {"x": 像素x, "y": 像素y, "w": 宽, "h": 高},
      "confidence": "high|medium|low",
      "interactive": true|false
    }
  ]
}

注意：
- bounds 使用绝对像素坐标（相对截图左上角）
- 只列出有实际意义的交互元素，忽略纯装饰性元素
- confidence 反映你对坐标精度的估计
```

**配置项：**

```bash
# .env
CARAPACE_SCREEN_ANALYZE_ENABLED=1
CARAPACE_SCREEN_VL_MODEL=              # 空=Ollama 使用 minicpm-v:latest，DashScope 使用 QWEN_VL_MODEL
CARAPACE_SCREEN_VL_ENABLED=1           # 是否允许 VL 分析（默认开）
```

---

## 5. 安全策略（由 source 自动推导）

| 场景 | source | 允许的后续操作 |
|---|---|---|
| 点击原生按钮（如系统对话框） | `ui-automation` | 允许直接执行（`requiresConfirmation=false`） |
| 点击 VL 识别的按钮 | `vl-inference` | **必须用户确认**（`requiresConfirmation=true`） |
| `confidence: 'low'` 的元素 | `vl-inference` | 禁止执行任何写操作，提示"无法可靠定位" |

后续的 `mouse.click` / `keyboard.type` ActionHandler 读取目标元素的 `source` 字段来决定是否要求确认，不另外设置开关。

---

## 6. 与现有组件的集成

### 6.1 注册为 ActionHandler

```
app-cordis/src/plugins/windows-mcp-actions.ts
  新增 handler：
    action: 'screen.analyze'
    llmDescription: '分析当前屏幕状态，识别窗口和 UI 元素'
    parameters: { mode, windowTitle, vlModel }
    requiresConfirmation: false  // 只读，不需要确认
    execute(): Promise<ActionResult>  // 返回 ScreenAnalyzeResult
```

### 6.2 SkillCatalog 注册

```
modules/skills/windows-mcp/SKILL.md
  新增 screen.analyze 条目：
    risk: read_only
    confirmation: none
```

### 6.3 Skill 文档更新

在 `modules/skills/windows-mcp/SKILL.md` 中新增：

```markdown
## screen.analyze

分析当前屏幕状态。调用 Action: `screen.analyze`。

- 只读，不执行任何点击或键盘输入
- 返回窗口信息和 UI 元素列表（含坐标）
- UIA 文本快照仅提供中心点，VL 为推理坐标，两者都不作为操作授权。
- 截图内容只在进程内短期缓存，不写入日志或长期记忆
```

---

## 7. 实施顺序

1. `app-cordis/src/types/windows-mcp.ts`（或新建 `screen.ts`）：定义 `ScreenAnalyzeInput`、`ScreenAnalyzeResult`、`ScreenElement` 类型
2. `app-cordis/src/services/screenAnalyzer.ts`：实现 UI Automation 路径（调用现有 `uiSnapshot`）和 VL 路径（截图 + llmClient.vision）
3. `app-cordis/src/plugins/windows-mcp-actions.ts`：注册 `screen.analyze` ActionHandler
4. `modules/skills/windows-mcp/SKILL.md`：更新文档
5. smoke 测试：`app-cordis/scripts/smoke-screen-analyze.mjs`

---

## 8. 验收标准

| 测试 | 验收条件 |
|---|---|
| SA-1 类型检查 | `npm run typecheck` 通过 |
| SA-2 UI Automation 路径 | `screen.analyze({mode:'ui-only'})` 返回原生控件列表，所有元素 `source='ui-automation'` |
| SA-3 VL 路径 | `screen.analyze({mode:'vl-only'})` 返回截图分析结果，所有元素 `source='vl-inference'` |
| SA-4 combined 模式 | `screen.analyze({mode:'combined'})` 返回两路合并结果，`sources` 含两种来源 |
| SA-5 source 字段正确 | UI Automation 元素不带 `confidence`，VL 元素必须有 `confidence` |
| SA-6 截图不落日志 | 检查日志和 MemoryStore，无截图 base64 内容 |
| SA-7 windowTitle 过滤 | 指定 `windowTitle` 时只返回该窗口元素 |
| SA-8 ActionHandler 注册 | `ctx.actionHandlerRegistry.get('screen.analyze')` 返回注册成功 |
| SA-9 smoke | `npm run smoke:screen-analyze` 通过 |

---

## 9. 未来扩展（不在本次范围）

- `mouse.click(element: ScreenElement)`：基于 `screen.analyze` 返回的元素执行点击
- `keyboard.type(text)`：键盘输入
- 自动重试：点击后自动截图验证是否成功（用 `screen.analyze` 确认状态变化）
- 多显示器支持：当前先支持主显示器
