# Carapace 前端背景主题组件描述

> 页面与运行时：`app-cordis/src/plugins/dashboard.ts`
> 主题组件：`app-cordis/dashboard/themes/`，分别为 `carapace-prime/`、`underwater/`、`y2k/` 和共享渲染器 `shared/`
> Y2K 原型及参考资源：`app-cordis/dashboard/prototypes/y2k-demo/`
> 渲染层：WebGL GLSL shader（Three.js）、Canvas 2D wave、CSS 覆盖层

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

Three.js 从 Dashboard 本机静态资源异步加载；加载失败时 `.mono-orbit-fallback` SVG 作为 Carapace Prime 的降级显示。

---

## 主题一：Carapace Prime（黑白极简）

**激活条件**：`body[data-theme="carapace-prime"]` 或无 `data-theme` 属性（默认）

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

思考/空闲切换同 Carapace Prime（使用相同 `uThinking`/`uThinkingElapsed` uniform），表现为结构环线旋转加速和焦散流动略微加快（通过 `thinkExtra` 控制环线亮度）。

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

---

## 主题三：Y2K Futurism（当前实现）

**激活条件**：`body[data-theme="y2k"]`。工作区沿用总览、对话与运行详情三页。总览显示 Runtime 展示接口提供的版本、状态、信息源、任务、记忆和采样时间。底栏的毫秒值是浏览器读取状态请求的耗时。

当前主题使用亮色纸面和冰蓝晶体。Three.js 透视相机前有三片宽大的近景，后方为细碎晶簇。输入框悬停使晶面舒展，获得焦点时近景向内收并增强反光。输入只触发短促衰减的微动。减少动态效果时显示静态晶体，无法加载 WebGL 时使用 CSS 分层几何。

### 早期视觉研究（下文为历史方案）

### 风格定义

Y2K Futurism + Abstract 3D + Sci-Fi Editorial Design 的融合体。核心意象是**碎裂晶体爆发**——多片三棱柱晶体从画面右侧向外放射扩散，每一片都有独立的铬银/冰蓝反射面，整体像一个被定格的能量爆发瞬间。编辑设计元素（电路走线、极小等宽标注、十字符号）以极低透明度附着在左侧，作为构图骨架，不喧宾夺主。

**这不是**：赛博朋克霓虹、蒸汽波紫粉渐变、Vaporwave 格子地板、Y2K 怀旧像素风、均匀旋转的完整几何体。

---

### 色彩体系

| 用途 | 颜色值 | 说明 |
|------|--------|------|
| 页面底色 | `#0d1117` | 极深冷蓝黑，区别于 Carapace Prime 冷纯黑 |
| 晶体铬银白（主高光） | `#dce8f0` | 冰冷银白，各片独立高光 |
| 晶体冰蓝（折射） | `#7ec8e3` | 晶体内部折射与透射区域 |
| 晶体深蓝（内部阴影） | `#1a3254` | 多片交叠处、背光面 |
| 晶体辉光晕 | `rgba(180,220,245,.12)` | 形体周围向外渐散，模拟浅底效果 |
| 排版元素 | `rgba(200,210,220,.08–.14)` | 极淡冷灰，所有编辑设计元素 |
| 聊天文字 | `rgba(210,218,228,.88)` | 冷白，可读性优先 |
| 用户气泡顶线 | `rgba(200,210,220,.2)` | 1px 顶部横线 |
| Carapace 消息前缀色 | `rgba(126,200,227,.5)` | 冰蓝，`//` 符号 |

---

### 主形体：碎裂晶体簇

**构图：** 晶体簇核心位于画面右侧约 60% 处，多片三棱柱晶体沿 8–12 个方向向外发散，最远的尖端触及或超出画面边缘。左侧 50% 是干净的聊天内容区，不受形体遮挡。

**形体细节：**
- 每片晶体为独立的三棱柱或扁平锐角多面体，厚度 5–30px 不等
- 相邻两片之间有强烈明暗反差——一片接近纯白高光，紧邻的一片可以是深蓝暗面
- 晶体内部交叠区域（半透明叠加处）渗入深蓝 `#1a3254`，模拟玻璃厚度感
- 折射区域（边缘 glancing angle）带冰蓝 `#7ec8e3`，不超过每片面积的 20%
- 整体没有完整轮廓，像被截断的一半永远在画面之外

**材质 shader 要点：**
- 光源：单点冷白光，位于左上方 45°，不使用环境光
- 每片面法线独立，高光计算各自进行，不共享
- 允许相邻面之间出现 1–2px 的深色间隙线（硬边，非模糊），强调材质的刚性

**空间辉光：** 形体核心向外有一圈 radial gradient 辉光（`rgba(180,220,245,.12)`，半径约 300px），模拟参考图里浅底色的视觉效果，但只作用于右侧，不污染聊天区域。

---

### 编辑排版元素层（DOM 层，`pointer-events: none`）

参考 S14pce 风格的技术排版语言：

| 元素 | 位置 | 内容 | 字号 | 透明度 |
|------|------|------|------|--------|
| 十字符号 | 左上 `(32,32)` 和右上 `(vw-48, 32)` | `+` | 16px，等宽 | `.1` |
| 电路走线 | 左侧边缘，占视口宽 12% | 水平+垂直折线 SVG，像 PCB 走线 | — | `.07` |
| 大号背景数字 | 左下 | `008` | 80px，极细等宽 | `.05` |
| 类目标注 | 晶体右侧 | `DIMENSION ×` / `SRT SOURCE EEV-3` | 9px，全大写等宽 | `.1` |
| 进度条线段 | 画面垂直中线附近 | 一条细线断为若干段，类数据加载条 | — | `.08` |
| 底部状态行 | 底部右对齐 | `CARAPACE SYS / ACTIVE` | 10px，等宽 | `.12` |

所有文字颜色统一为 `rgba(200,210,220,α)`，不使用纯白，与铬银白保持微妙色温差异。

---

### 聊天内容区

**消息气泡（无背景卡片设计）：**
- **用户消息**：右对齐，顶部 1px 横线（`rgba(200,210,220,.2)`），背景加极微透明白 `rgba(255,255,255,.03)`
- **Carapace 消息**：左对齐，前置 `//` 符号（冰蓝 `rgba(126,200,227,.5)`），无背景色
- 字体：`ui-monospace`，14px，行高 1.7，颜色 `rgba(210,218,228,.88)`
- 消息间距 20px，无分隔线

**输入框：**
- 无圆角，无背景色，仅底部 1px 线（`rgba(200,210,220,.2)`）
- focus 时底线亮度升至 `.45`
- 左侧前缀 `›`，颜色随 focus 状态变化（`.3` → `.8`）
- placeholder：`...`

**思考状态指示：** 前缀 `›` 变为 `/>` 并以 1.4s 周期淡入淡出（`.2` ↔ `.7`），无其他 loading 组件。

---

### 动态要求

**空闲状态**
- 晶体各片**独立微幅颤动**：每片有随机振幅（±1–3px）和随机周期（8–15s），方向为各自法线方向
- 整体不做统一旋转，避免"机械转圈"的感觉
- 高光区域随颤动轻微位移（高光跟随法线变化）
- 编辑排版元素全部静止

**空间感 / 视差**

晶体簇整体响应两个独立的运动信号，叠加后产生空间纵深感：

1. **自主摇摆（Autonomous Drift）**
   - 整个晶体簇在 X/Y 两轴做极缓慢的正弦漂移，振幅 ±8px，周期约 18s（X 轴）和 22s（Y 轴），两轴相位不同，合成路径类椭圆
   - 相机视角同步做反向微幅倾斜（±1.5°），用 Three.js `camera.rotation` 实现，使晶体内部各片的相对位置在视觉上产生轻微变化，强化立体感
   - 编辑排版元素（DOM 层）以 1/4 的位移量跟随（视差分层）：晶体移动 8px，DOM 元素移动 2px，制造前景/背景的层次差

2. **鼠标视差（Mouse Parallax）**
   - 鼠标位置归一化到 `[-1, 1]`，分辨率为视口尺寸
   - 晶体簇整体响应：X 偏移最大 ±18px，Y 偏移最大 ±10px
   - 相机同步反向倾斜：X 轴 ±2.5°，Y 轴 ±1.8°
   - DOM 排版元素以 1/5 比例跟随（视差层比晶体浅，移动量更小）
   - 使用 `lerp` 追踪目标位置，时间常数约 120ms，确保跟随平滑，不出现机械即时跟随感
   - 鼠标静止后以同样时间常数衰减回中心位置

**两个信号叠加**：自主摇摆的缓慢漂移提供持续存在感，鼠标视差提供即时空间反馈。叠加后的总位移上限 clamp 到 ±28px，避免极端角度下晶体超出画面太多。

**思考状态**
- 颤动频率加快（周期缩短至 3–6s），振幅略增（±2–5px）
- 晶体间隙线的透明度略微降低（硬边更明显），传达紧张感
- 底部状态行透明度升至 `.22`，`FOCUS: ACTIVE` 文字替换 `ACTIVE`

**状态过渡**
- 空闲 → 思考：500ms `smoothstep` 渐变颤动参数
- 思考 → 空闲：1200ms 衰减，不跳变

---

### 完成通知特效（`triggerY2KCrystalBurst`）

取代原先的"扫线从顶部向下"，改为**晶体能量传播**：

**Phase 1（0–150ms）：** 核心处（晶体交叠最密集的区域）亮度迅速升高，接近纯白过曝，形成一个核心爆点。

**Phase 2（150–600ms）：** 能量沿各片晶体向外传播，每片按与核心的距离依次触发亮度峰值，错开 20–60ms。每片达到峰值后快速衰减。传播路径完全沿晶体结构，不是同心圆。

**Phase 3（600–900ms）：** 所有晶体恢复原始亮度，辉光晕短暂扩大后收缩回正常大小。

整个过程无扩散圆环、无粒子、无全屏闪光。冲击力来自各晶体面的亮度错峰。

---

### 实现建议

- 晶体簇用 Three.js 渲染，每片为独立 `Mesh`（`BufferGeometry` 自定义三棱柱），材质为自定义 GLSL（非 `MeshStandardMaterial`，后者无法精确控制各面独立高光）
- 颤动动画用 JS 逐帧更新每片 `Mesh.position`，不用 CSS animation
- 编辑排版元素全部用 DOM（`<div>` 绝对定位），电路走线用内联 SVG
- Three.js 加载失败降级：深色底 + 一组静止的白色锐角三角形 SVG，模拟晶体轮廓
- `triggerY2KCrystalBurst` 在 `message.completed`（`next` 不为 `continue`/`wait`）时触发，同时仍触发 `triggerUnderwaterPulse`（其在 Y2K 主题下亮度极低，仅作为 shader 层的微弱响应）

### 与其他主题的关系

三套主题共用同一套状态触发逻辑（`uThinking`、`triggerUnderwaterPulse`、`triggerMonochromeComponentWave`）。Y2K 新增 `triggerY2KCrystalBurst()`，在 `message.completed` 时触发，不替换其他特效函数，各自独立执行。`triggerMonochromeComponentWave` 在 Y2K 主题下跳过（同 Underwater 的保护逻辑）。

### prefers-reduced-motion

三维晶体停止颤动，仅保留静止铬面。完成通知特效替换为：底部状态行透明度从 `.12` 升至 `.55`，持续 500ms，然后衰减至 `.12`。
