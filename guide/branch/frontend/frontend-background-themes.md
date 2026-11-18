# Orca 前端背景主题组件描述

> 文件：`app-cordis/src/plugins/dashboard.ts`
> 渲染层：WebGL GLSL shader（Three.js），Canvas 2D wave，CSS ambient/scanlines 覆盖层

---

## 总体架构

背景由三层叠加构成，从下到上：

| 层 | 元素 | z-index | 作用 |
|----|------|---------|------|
| 1 | `<div class="ambient">` | 0 | CSS conic/radial 渐变，环境底色 |
| 2 | `<canvas id="underwaterCanvas">` | 1 | WebGL GLSL shader，主视觉渲染 |
| 3 | `<div class="scanlines">` | 4 | 细扫描线纹理叠加 |
| 临时 | 动态创建 Canvas（wave） | 99 | 完成通知特效，播放完后自动移除 |

shader canvas 使用 `mix-blend-mode: screen`，在近黑背景下等效于直接叠加发光。

Three.js 从 CDN（`three@0.170.0`）异步加载；加载失败时 `.mono-orbit-fallback` SVG 作为 Orca Prime 的降级显示。

---

## 主题一：Orca Prime（黑白极简）

**激活条件**：`body[data-theme="orca-prime"]` 或无 `data-theme` 属性（默认）

### 视觉构成

- **背景色**：纯近黑 `#050505`
- **几何原点**：屏幕左上角 `(28px, 28px)`，对应 fallback SVG 位置
- **圆环**：5 层细线同心圆弧，半径依次约 22 / 38 / 58 / 82 / 112 px（屏幕像素），以不同透明度递减
- **直线**：3 条跨全视口的固定斜线，角度约 0.31 / -0.58 / 1.14 rad，低透明度

### 状态动画

| 状态 | 旋转速度 | 呼吸频率 | 触发来源 |
|------|---------|---------|---------|
| 空闲（Idle） | 0.09 rad/s | 0.62 Hz | 默认 |
| 思考（Thinking） | 渐增至 0.62 rad/s（10s ramp） | 渐增至 1.38 Hz | SSE `cognition.started` |
| 过渡回空闲 | 1500ms smoothstep 衰减 | — | SSE `message.completed` / `cognition.failed` |

旋转和呼吸变化均通过 `smoothstep(0,10,elapsed)` 过渡，无跳变。`uCoreReady=0` 时 rotation 锁定为 0（cognition core 未就绪时不旋转）。

### 完成通知特效（双层）

**层 A — GLSL pulse wave**（`triggerUnderwaterPulse`）：
- 以左上角原点向外扩散，波宽随半径略增（`wW = 0.028 + r×0.014`）
- 经过圆环和直线时对应亮度短暂增强
- 持续约 1900ms（`uPulse` 从 0 推进到 1）

**层 B — Canvas 2D component wave**（`triggerMonochromeComponentWave`）：
- origin `(28, 28)`，duration **1100ms**
- 收集页面所有白色系 border、SVG stroke 和文字字符的像素坐标
- 以 Gaussian 波包按与原点距离先后激亮，白色 `shadowBlur` 发光
- 文字字符额外叠加低透明度白色重绘，模拟字母被扫过时短暂增亮
- 动画结束后 canvas 自动从 DOM 移除，无资源残留

**两层同时触发**，视觉上形成：shader 圆环激活 → 2D 波沿界面元素向外传播的完整过程。

### CSS 降级

shader 加载前，`<svg class="mono-orbit-fallback">` 显示 3 段弧线：
- `data-core-ready="true"` → 以 38s 周期旋转
- `data-thinking="true"` → 加速至 6s 周期
- shader 加载完成后 (`body.shader-ready`) 自动隐藏

---

## 主题二：Underwater（深海运行环境）

**激活条件**：`body[data-theme="underwater"]`

### 视觉构成

背景分 7 个叠加层，全部在 GLSL fragment shader 内计算：

| 层 | 描述 | 强度 |
|----|------|------|
| 深度渐变 | 底部 `#060910` → 顶部 `#0d1424`，y 轴 smoothstep | 底色 |
| 冷光柱 | 左上方窄斜向光带，模拟水面折射进入设施 | max ~4% |
| 环境漫射 | 上方偏左 radial 光斑，模拟远处冷环境光 | max ~2.2% |
| 焦散纹理 | 两层 value noise，方向和速度各异，缓慢流动 | max ~2.6% |
| 结构轮廓 | 水平上下两条隐约线（天花板/地板）+ 两侧垂直线 | max ~3.6% |
| 悬浮微粒 | 6 个随机位置微粒，沿 sin/cos 路径缓慢漂移，周期约 90s | 极弱点光 |
| 结构环线 | 4 层低透明度同心环 + 2 条斜线，模拟设施结构轮廓 | max ~38% |

焦散纹理不使用 FBM，只叠加两层 value noise，性能开销低。

### 状态动画

思考/空闲切换同 Orca Prime（使用相同 `uThinking`/`uThinkingElapsed` uniform），表现为结构环线旋转加速和焦散流动略微加快（通过 `thinkExtra` 控制环线亮度）。

### 完成通知特效

触发 GLSL pulse wave（`triggerUnderwaterPulse`）：
- 从屏幕中心（Underwater 几何原点）向外扩散
- 颜色：`vec3(.3,.58,.9)`（冷蓝），与主题色调一致
- 冷却：同一主题两次脉冲间隔 ≥ 5000ms（`lastUnderwaterPulseAt` 防抖）

**不触发** Canvas 2D component wave（`triggerMonochromeComponentWave` 有 `if (underwaterTheme) return` 保护）。

### CSS 补充

```css
body[data-theme="underwater"] { background: #060910; }
body[data-theme="underwater"] .scanlines { opacity: .2; }
body[data-theme="underwater"] .ambient::before {
  /* 冷蓝 conic 渐变替换原白色 */
}
body[data-theme="underwater"] .ambient::after {
  background: radial-gradient(ellipse at 82% 88%, rgba(34,111,180,.045) …);
}
```

---

## 通用工程说明

**减少动态效果**：`window.matchMedia('prefers-reduced-motion: reduce')` → `underwaterReducedMotion = true` → 两套特效均跳过，shader 仍渲染静态帧。

**防误触发**：component wave 由 SSE `message.completed`（`next` 不为 `continue`/`wait`）触发，不响应历史消息加载或普通 DOM 更新。连续消息（`next === 'continue'`）不触发特效，最后一条才触发。

**资源清理**：component wave canvas 播放完自动 `removeChild`；`beforeunload` 时 `cancelAnimationFrame` + `dispose` WebGL 资源；组件卸载时 `server.close()` + 取消所有 event 订阅。

**交互隔离**：所有背景层均设 `pointer-events: none`，z-index ≤ 99，不阻挡任何鼠标/触摸/键盘事件。
