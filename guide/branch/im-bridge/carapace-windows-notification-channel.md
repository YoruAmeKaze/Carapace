# Windows 通知通道（WindowsNotificationChannel）产品方案

> 状态：代码已实现；MSIX 已安装并授权，NotifBridge snapshot/退出、QQ toast 路由已实测；`NotificationChanged` 当前以 3 秒轮询兜底，微信与完整 Carapace 生命周期验收待完成<br>
> 日期：2026-11-22  
> 关联：`guide/branch/im-bridge/carapace-im-bridge.md`、`guide/mainline/decisions.md`

---

## 1. 定位

WindowsNotificationChannel 是 SnowLuma QQ 专属桥接方案的替代路径，也是 Carapace 接入任意外部 IM 通道的通用感知层。

SnowLuma 只能覆盖 QQ，且依赖 NapCat 的 OneBot 协议桥接，部署复杂、维护成本高、QQ 版本敏感。WindowsNotificationChannel 利用 Windows 系统内置的 `UserNotificationListener` API，无需为每个 IM 应用单独开发适配器，可以一次覆盖：

- QQ（桌面版）
- 微信
- 飞书（本地客户端通知）
- 钉钉
- Discord
- 邮件客户端（Outlook、Thunderbird）
- 系统提醒（日历、任务）
- 任何在 Windows 通知中心出现 toast 的应用

Carapace 通过读取这些通知感知外部世界的消息事件，作为新的 Observation 进入感知链路（EventBus → WorldState → Attention → CognitionCore）。

---

## 2. 技术可行性（已验证）

### 2.1 实测结论

在 Windows 11 Build 26300 上验证：

| 能力 | 状态 | 说明 |
|---|---|---|
| `GetAccessStatus()` 返回 Allowed | ✅ | 无需额外授权流程 |
| `GetNotificationsAsync` 读取存量通知 | ✅ | 可拿到 appId、appName、XML 文本内容 |
| 覆盖 Win32 应用（QQ/微信等） | ✅ | UNL 不区分 UWP/Win32，所有 toast 均可读 |
| 实时 `NotificationChanged` 事件 | ⚠️ | 需要 STA 消息泵，不能在控制台/Node.js 进程中直接注册 |
| 已清除的历史通知 | ❌ | UNL 只保留通知中心当前存量 |

### 2.2 通知内容结构

每条通知包含：
```json
{
  "id": 12345,
  "appId": "com.tencent.qq",
  "appName": "QQ",
  "texts": ["张三", "明天见"],
  "ts": "2026-11-22T10:30:00+08:00"
}
```

texts 数组来自 toast XML 的 `<text>` 节点，第一个通常是发送者/标题，第二个是消息正文。

---

## 3. 架构设计

### 3.1 整体结构

```
Windows 通知中心（系统层）
        │ toast 通知
        ▼
 NotifBridge.exe（C# 轻量进程）
  ├── STA 线程 + Win32 消息循环
  ├─�� UserNotificationListener.NotificationChanged 事件
  ├── Polling 兜底（每 3s，防止事件丢失）
  └── stdout → JSON Lines
        │
        ▼
 windows-notification-adapter（Cordis 插件）
  ├── 子进程管理（spawn / 自动重启）
  ├── stdout 解析 → CarapaceEvent
  ├── 应用路由（appId → channelType）
  ├── 去重（notificationId + appId）
  └── emit → EventBus
        │
        ▼
   Carapace Runtime（现有链路）
   WorldState → Attention → CognitionCore
```

### 3.2 NotifBridge.exe

独立 C# 进程，职责单一：

- STA 线程注册 `NotificationChanged` 事件（解决 Node.js 无消息泵的问题）
- 每条变更事件（Added / Removed）输出一行 JSON 到 stdout
- 同时每 3 秒全量 poll 一次作为兜底（防止系统事件丢失）
- 进程启动时输出当前存量通知（冷启动恢复）
- 收到 stdin `{"cmd":"exit"}` 优雅退出

输出格式（JSON Lines）：
```json
{"kind":"added","id":12345,"appId":"com.tencent.qq","appName":"QQ","texts":["张三","在吗"],"ts":"2026-11-22T10:30:00+08:00"}
{"kind":"removed","id":12345,"appId":"com.tencent.qq","ts":"2026-11-22T10:30:05+08:00"}
{"kind":"snapshot","items":[...]}
```

### 3.3 应用路由规则

windows-notification-adapter 根据 appId 决定如何处理：

| appId 模式 | channelType | 处理方式 |
|---|---|---|
| `com.tencent.qq` / `QQ` | `qq` | 解析发送者+正文，作为 IM 消息事件 |
| `com.tencent.wechat` / `微信` | `wechat` | 同上 |
| `com.larksuit.feishu` / `飞书` | `feishu-local` | 补充飞书 webhook 未覆盖的本地通知 |
| `Microsoft.OutlookForWindows` | `email` | 作为邮件到达事件 |
| calendar / 日历 | `calendar` | 作为日历提醒事件 |
| 其他 | `system` | 通用系统通知，低优先级 Attention |

未在路由表中的 appId 默认作为 `system` 类型处理，不过滤丢弃——Carapace 感知层决定是否关注，不在适配器层拦截。

---

## 4. 与现有架构的集成

### 4.1 CarapaceEvent 映射

IM 类通知（QQ/微信）映射为：
```typescript
{
  type: 'im.message.received',
  source: 'windows-notification',
  channelType: 'qq',           // 或 'wechat'
  channelSessionId: 'windows-notification:qq:张三',
  sender: '张三',              // texts[0]
  text: '在吗',                // texts[1]
  notificationId: 12345,
  appId: 'com.tencent.qq',
  timestamp: 1700000000000
}
```

系统通知映射为：
```typescript
{
  type: 'system.notification.received',
  source: 'windows-notification',
  channelType: 'system',
  appId: 'Microsoft.OutlookForWindows',
  appName: 'Outlook',
  texts: ['新邮件', '张三：关于明天的会议'],
  timestamp: 1700000000000
}
```

### 4.2 单向感知，不支持回复

**这是关键约束**：Windows 通知通道是**只读感知层**，Carapace 只能接收，不能通过此通道回复消息。

回复仍走原有通道：
- QQ 回复：qq-bridge-carapace（NapCat OneBot，现有实现）
- 微信回复：暂无（远期考虑桌面自动化）
- 飞书回复：feishu webhook（现有实现）

这是与 SnowLuma 方案的根本区别：SnowLuma 是双向通道，WindowsNotificationChannel 是单向感知。两者可以并存——通知通道负责感知（更广），qq-bridge 负责回复（更可靠）。

### 4.3 与 SnowLuma / qq-bridge-carapace 的关系

| 维度 | SnowLuma / qq-bridge | WindowsNotificationChannel |
|---|---|---|
| 消息来源 | QQ 协议层（完整消息） | Windows 通知中心（toast 预览） |
| 消息完整性 | 完整（含图片、文件、群信息） | 仅 toast 文本（通常是发送者+前 N 字） |
| 覆盖应用 | QQ only | 所有有 toast 的应用 |
| 回复能力 | ✅ 支持 | ❌ 不支持 |
| 部署复杂度 | 高（NapCat + OneBot） | 低（一个 .exe） |
| 维护风险 | QQ 版本敏感 | Windows API 稳定，风险低 |

 **推荐组合**：WindowsNotificationChannel 作为广谱感知层，qq-bridge-carapace 仅用于 QQ 回复；当 SnowLuma 断线时，通知通道至少能让 Carapace 感知到有消息来了。
 
 ### 4.4 收发分离的架构决策
 
 QQ 通道应统一使用 OneBot 收发，不用 WNL 替代 OneBot 接收。原因只有一条：**收发必须使用同一套身份体系**。WNL 只能拿到 toast 显示名（如"张三"），OneBot 回复需要真实 QQ 号或群号，两者之间没有可靠映射，强行拼接会导致回复发错人或发错群。
 
 WNL 的价值是覆盖 OneBot 覆盖不到的通道：微信、钉钉、邮件、系统提醒等。这些通道 Carapace 只需要"知道发生了什么"（Observation），不需要立即通过同一通道回复。
 
 各通道收发方式汇总：
 
 | 通道 | 接收 | 发送 | 说明 |
 |---|---|---|---|
 | QQ | OneBot（NapCat） | OneBot（NapCat） | 双向完整，主通道，不用 WNL 替代接收 |
 | 微信 | WNL（感知） | 暂无 | 只读感知，知道有消息来了 |
 | 飞书 | Webhook + WNL 补充 | Webhook | Webhook 是主，WNL 补漏本地通知 |
 | 钉钉等其他 IM | WNL（感知） | 暂无 | 只读感知 |
 | 系统通知 | WNL | 无 | 日历、任务、邮件提醒 |
 
 ---
---

## 5. 实现规划

### 5.1 NotifBridge 实现（新模块）

```
modules/
└── windows-notif-bridge/
    ├── NotifBridge.csproj       # .NET 8，self-contained，win-x64
    ├── Program.cs               # STA 入口 + 消息循环
    ├── NotificationPoller.cs    # 轮询兜底逻辑
    └── README.md
```

**关键技术点：**
- .NET 8 WinForms 或手动 `Application.Run()` 提供 STA 消息泵
- `UserNotificationListener.NotificationChanged` += handler
- handler 输出 JSON Lines 到 stdout（`Console.Out.AutoFlush = true`）
- 进程以 `WindowStyle.Hidden` 启动，无窗口

### 5.2 Cordis 适配器插件（app-cordis）

```
app-cordis/src/plugins/
└── windows-notification-adapter.ts
    ├── 子进程管理（spawn NotifBridge.exe）
    ├── stdout readline 解析
    ├── 去重 Set<notificationId+appId>（TTL 5min）
    ├── 应用路由（appId → channelType）
    └── emit EventBus（im.message.received / system.notification.received）
```

**配置项：**
```bash
CARAPACE_WINNOTIF_ENABLED=0                   # 默认关闭；还需 CARAPACE_RUNTIME_ENABLED=1
CARAPACE_WINNOTIF_BRIDGE_PATH=D:/vibeCoding/Project_ORCA/modules/windows-notif-bridge/bin/Release/net8.0-windows10.0.17763.0/win-x64/publish/NotifBridge.exe
CARAPACE_WINNOTIF_POLL_INTERVAL_MS=3000       # 仅供参考，实际 poll 在 C# 侧固定 3000
CARAPACE_WINNOTIF_IM_APPS=com.tencent.qq,com.tencent.wechat  # 作为 IM 消息处理的 appId
```

`CARAPACE_WINNOTIF_APP_ALLOWLIST` 尚未实现：非 IM 应用的通知全部以 `system.notification.received` 发布。

**实现说明（Phase 9）：**
- IM 类通知发布 `im.notification.glimpsed`，携带 `MessageEnvelope.trustedSender=false`；系统通知发布 `system.notification.received`；移除事件携带 `channelType/isIm`，两类事件都带 `readOnly: true`。
- `extensions.im.pending_messages[channelType]` 由 WorldState reducer 在 glimpse 时设为 `true`，IM notification removed 时设为 `false`；system notification removed 不修改 IM pending。
- 去重键 `${appId}:${id}`，TTL 5 分钟，最多 5000 条；snapshot 中通知只记已知，snapshot 前 added 排队到 snapshot 后处理。
- channelType 按 appId 精确/AUMID 前缀匹配，显示名（QQ、微信、飞书、Outlook）兜底；显示名仅用于路由分类，不是身份验证。
- 子进程退出后 2 秒重启，连续 3 次未输出 snapshot 后停止并记 error；成功输出 snapshot 后重置计数。
- dispose 时向 stdin 写 `{"cmd":"exit"}`，3 秒后仍未退出则 kill。
- 文本通过 `Visual.GetBinding(ToastGeneric).GetTextElements()` 提取（UNL 不提供原始 XML），空文本跳过。
- `NotificationChanged` 当前返回 HRESULT `0x80070490`，bridge 保持 3 秒全量 poll 兜底。

### 5.3 验收标准

| 测试 | 验收条件 |
|---|---|
| W1 进程启动 | NotifBridge.exe 启动后输出 snapshot，适配器正常解析 |
| W2 冷启动恢复 | 启动时输出当前存量通知，不重复触发旧事件 |
| W3 QQ 消息感知 | QQ 新 toast → EventBus 收到 `im.notification.glimpsed`，`trustedSender=false`；只更新 pending，不触发 Cognition |
| W4 去重 | 同一 notificationId 不重复 emit |
| W5 应用路由 | QQ → channelType=qq，Outlook → channelType=email |
| W6 进程崩溃恢复 | NotifBridge.exe 崩溃后 3s 内重启 |
| W7 多应用 | 微信和 QQ 同时有通知 → 各自正确路由 |
| W8 Removed 事件 | 用户清除通知中心的通知 → EventBus 收到 notification.removed |
| W8b 关闭联动 | Carapace 关闭时 NotifBridge.exe 也退出 |
**当前验收状态：** adapter 模拟 smoke 覆盖 snapshot 冷启动、去重、QQ/微信映射、system 路由、removed、重启上限和 shutdown。MSIX 安装与通知授权、NotifBridge snapshot、stdin exit 返回码 0、QQ toast 路由及 removed 已在旧事件类型版本实测。当前代码契约已改为 `im.notification.glimpsed` 并更新 WorldState pending；Protocol、WorldState pending、Attention 隔离 smoke 均通过。新版 WNL 实机 toast、微信路由和完整 Carapace 生命周期尚未重新实测；`NotificationChanged` 返回 `0x80070490`，由 3 秒轮询兜底。

---

## 6. 限制与未解问题

- **消息截断**：toast 只显示前 N 个字，完整消息内容无法通过 UNL 获取。对于 QQ，qq-bridge 仍是完整消息的唯一来源。
- **群消息区分**：toast 中发送者字段可能是"群名"而非个人，当前无法从通知中区分群/私聊。
- **通知关闭即消失**：用户如果关闭了应用的通知权限，或通知中心被清空，感知中断。
- **中文乱码风险**：部分应用的通知 XML 编码可能有问题，需要在 NotifBridge 侧做容错。
- **Windows 版本要求**：`UserNotificationListener` 要求 Windows 10 Build 17763 以上。
- **回复能力缺失**：通知通道无法发送消息，不能替代需要双向通信的场景。
