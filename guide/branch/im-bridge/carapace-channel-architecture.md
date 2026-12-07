# Carapace 通道架构统一设计

> 状态：P1 核心类型、协议适配、WNL pending 与 Attention 隔离已实现；Channel Instance factory/registry 未实现。WNL 新事件契约通过模拟验收，改动后实机 toast 需复验  
> 关联：`guide/branch/im-bridge/carapace-im-bridge.md`（IM Bridge 详细设计）、`guide/branch/im-bridge/carapace-windows-notification-channel.md`（WNL 产品方案）、`guide/mainline/decisions.md` §D-AGENT-16

---

## 1. 核心原则

Carapace 与外部世界的通信分两个独立问题：

**感知（Perception）**：外部世界发生了什么，Carapace 应该知道。<br>
**交互（Interaction）**：Carapace 需要向外部世界表达，或用户通过外部通道与 Carapace 对话。

这两个问题的解法不同，不能用同一套机制强行统一：

- 感知追求**覆盖面广**，宁可信号粗糙，不能有盲区。
- 交互追求**身份可靠**，收发必须使用同一套身份体系，否则无法正确路由回复。

Carapace 核心只处理统一消息模型，不直接认识 OneBot、NapCat、WeChatFerry、WCF、iLink、OpenClaw 或 Windows Notification Listener。

---

## 2. 四层架构

```
外部应用（QQ / 微信 / 飞书 / Windows 通知中心 / ...）
  ↓
Transport 传输层（连接与原始数据收发）
  ↓
Protocol 协议适配层（原始格式 ↔ MessageEnvelope）
  ↓
Channel Instance 通道实例（一个具体账号或连接）
  ↓
统一 MessageEnvelope / OutboundMessage
  ↓
Carapace EventBus 与 Runtime
```

### 2.1 Transport 传输层

负责连接、收发原始数据和生命周期，不关心消息语义。

```typescript
interface ChannelTransport {
  start(): Promise<void>
  stop(): Promise<void>
  send(payload: unknown): Promise<void>
  onMessage(handler: (raw: unknown) => void): void
  onError(handler: (err: Error) => void): void
}
```

已有或计划中的 Transport 实现：

| Transport | 适用场景 |
|---|---|
| `websocket` | QQ OneBot WS、实时双向 |
| `http-webhook` | 飞书 Webhook 推送 |
| `http-polling` | 轮询型 API |
| `stdio-jsonl` | NotifBridge C# 子进程、本地 MCP |
| `named-pipe` | 未来本地进程通信 |

### 2.2 Protocol 协议适配层

负责原始事件解析、构造出站消息、解析发送回执，以及声明通道能力。

```typescript
interface ChannelProtocol {
  readonly name: string
  readonly capabilities: ChannelCapabilities
  normalize(raw: unknown): MessageEnvelope | null
  buildOutbound(msg: OutboundMessage): unknown
  parseReceipt(raw: unknown): SendReceipt | null
}
```

已有或计划中的 Protocol：

| Protocol | 对应平台 | 状态 |
|---|---|---|
| `onebot-v11` | OneBot v11 兼容平台 | ✅ Protocol/ normalize、buildOutbound、receipt 已实现；旧 HTTP/SnowLuma adapter 复用 normalize |
| `feishu-webhook` | 飞书 | ✅ Protocol 已实现并由 Feishu input adapter 调用；签名/解密仍由原 webhook transport 执行 |
| `windows-notification` | Windows 通知中心（只读感知） | ✅ envelope、`im.notification.glimpsed`、pending reducer 已实现 |
| `wechat-wcf-http` | 微信（WeChatFerry HTTP 封装） | 📋 计划中 |
| `wechat-ilink` | 微信（iLink Bot API） | 📋 计划中 |

### 2.3 Channel Instance 通道实例层

表示一个具体配置的账号或连接。同一个协议可以创建多个实例。

```yaml
# 配置示例
channels:
  qq-main:
    protocol: onebot-v11
    transport: websocket
    endpoint: ws://127.0.0.1:3001
    allowlist: [123456789, 987654321]  # 允许回复的 QQ 号/群号

  qq-backup:
    protocol: onebot-v11
    transport: http-webhook
    endpoint: http://127.0.0.1:3002

  feishu-carapace:
    protocol: feishu-webhook
    transport: http-webhook

  windows-notification-local:
    protocol: windows-notification
    transport: stdio-jsonl
    bridgePath: D:/vibeCoding/Project_ORCA/modules/windows-notif-bridge/NotifBridge.exe
```

### 2.4 Carapace Runtime 层

只处理统一模型，不关心底层平台字段。

```typescript
interface MessageEnvelope {
  id: string                        // Carapace 内部 Event ID，randomUUID
  messageId: string                 // 平台原始消息 ID，用于去重和 supersedes
  platform: string                  // 对应 Channel Instance 名称
  conversationId: string            // 会话 ID（chatId）
  senderId: string                  // 发送者 ID（display-only 通道为显示名）
  content: string                   // 消息文本
  direction: 'in' | 'out'
  trustedSender: boolean            // Protocol 能力声明 + transport 对本条消息的验证结果共同决定
  metadata?: Record<string, unknown>
}
```

---

## 3. 通道能力模型（ChannelCapabilities）

每个 Protocol 必须声明能力。Carapace Runtime 根据能力决定处理策略，不硬编码平台判断。

```typescript
interface ChannelCapabilities {
  receiveText: boolean
  sendText: boolean
  receiveMedia: boolean
  sendMedia: boolean
  groups: boolean          // 是否支持群聊
  receipts: boolean        // 是否有发送回执
  reply: boolean           // 是否可回复
  /**
   * senderIdentity 决定发送者身份的可信程度：
   *   verified          - 平台提供加密验证（如飞书加密回调签名）
   *   provider-reported - 平台报告账号 ID，本地受信连接（如 OneBot）
   *   display-only      - 只有显示名，无可验证 ID（如 Windows Notification）
   *   none              - 完全匿名
   */
  senderIdentity: 'verified' | 'provider-reported' | 'display-only' | 'none'
}
```

**各通道能力声明：**

| 通道 | receiveText | sendText | groups | receipts | reply | senderIdentity |
|---|---|---|---|---|---|---|
| QQ OneBot | ✅ | ✅ | ✅ | ✅ | ✅ | `provider-reported` |
| 飞书 Webhook | ✅ | ✅ | ✅ | ✅ | ✅ | `verified` |
| Windows Notification | ✅ | ❌ | ❌ | ❌ | ❌ | `display-only` |
| 微信 WCF（计划） | ✅ | ✅ | ✅ | ✅ | ✅ | `provider-reported` |

**Runtime 根据能力的决策规则：**

| 场景 | 要求 | 不满足时 |
|---|---|---|
| 进入完整对话流程（im.message.received） | `reply: true` | 只产生感知事件（im.notification.glimpsed） |
| 允许绑定 Carapace 用户身份 | `senderIdentity: verified \| provider-reported` | 不绑定，trustedSender=false |
| 允许作为写操作确认通道（Phase 9.B） | `senderIdentity: verified \| provider-reported` | fail-closed，拒绝确认 |
`senderIdentity` 表示协议提供身份信息的能力，不自动等于该条消息已认证。`trustedSender` 还必须由 transport 认证结果决定：OneBot 只有通过受信本地连接/鉴权时才可信；飞书当前仅签名+加密回调验证成功时可信；WNL 始终 false。

---

## 4. 事件类型约定

感知层和交互层产生不同类型的事件，这个分界由 `capabilities.reply` 决定：

| 事件类型 | 产生条件 | Attention 默认行为 |
|---|---|---|
| `im.message.received` | `reply: true` 的通道收到消息 | 进入完整四态决策（ignore/notify/suggest_reply/auto_reply） |
| `im.notification.glimpsed` | `reply: false` 的 IM 类通道收到通知 | 更新 WorldState pending 状态，标记"有未读"，不触发 Cognition |
| `system.notification.received` | `reply: false` 的系统类通知 | 低优先级，更新 WorldState，不触发 Cognition |
| `notification.removed` | 任意 WNL 通知被清除 | 更新 WorldState，清除 pending 标记 |

**重要**：WNL 对 QQ/微信应用的通知只产生 `im.notification.glimpsed`，**不产生** `im.message.received`。后者只由交互层 Adapter（OneBot 等）产生。

---

## 5. 身份安全原则

### 5.1 Windows Notification（display-only）

只能得到：appId、appName、toast 文本、通知 ID。

不能可靠得到：QQ 号、微信号、群 ID、可验证发送者身份、发送回执。

因此：`trustedSender = false`，不能用于身份认证或写操作确认，不能直接触发可靠回复。

### 5.2 OneBot / 其他交互协议（provider-reported）

可以得到：平台账号 ID、会话 ID、群 ID、原始消息 ID、发送回执。

仍然依赖：本地受信连接、access token、回调鉴权、目标会话 allowlist、消息与回复路由绑定。

### 5.3 配置驱动的边界

目标是**一个协议适配器开发一次，之后同协议的新账号/实例通过配置接入**，而不是"任何软件只写配置就能自动接入"。

配置**不能**凭空推断：新软件的消息格式、身份字段、登录机制、群聊模型、发送回执、媒体格式。没有公开 API 或已实现协议适配器时，仍需要开发代码。

---

## 6. 各通道当前状态

| 通道 | 感知层 | 交互层 | 状态 |
|---|---|---|---|
| **飞书** | WNL（补充） | Webhook 双向 | ✅ Feishu Protocol 已提取；Webhook 保留原验签 transport |
| **QQ** | WNL（降级兜底） | OneBot（NapCat/SnowLuma） | ✅ OneBot v11 Protocol 已提取并复用；Channel Instance 工厂未实现 |
| **微信** | WNL（感知） | 暂无 | ⏳ 优先评估 wcf-http 或 iLink，尚无 Carapace adapter |
| **系统通知/日历** | WNL | 无需 | ✅ 只读感知 |

**已实现：**
- 通道核心类型：`ChannelTransport`、`ChannelCapabilities`、`ChannelProtocol`、`OutboundMessage`、`SendReceipt`
- `MessageEnvelope.trustedSender`；OneBot/Feishu/WNL 协议转换
- OneBot v11 Protocol 的 normalize、outbound payload 和 receipt；现有 QQ HTTP/SnowLuma adapter 复用 normalize
- Feishu Webhook Protocol 被 Feishu input adapter 调用；webhook signature/decryption transport 保持现状，只有验证成功才 trusted
- WNL 的 `im.notification.glimpsed`、WorldState pending reducer、removed 清除 pending
- WNL Attention 规则设 low/ignore，Attention pipeline 不将其 emit 给认知调度
- Protocol、WNL、WorldState、Attention、QQ adapter 专项 smoke

**当前限制：**
- 统一 Transport 实现抽取、Channel Instance 配置工厂、protocol registry 和热加载未实现
- Feishu outbound protocol payload 尚未接入现有 Feishu send service
- OneBot protocol 的 provider-reported 能力仍需 transport 层认证条件才能将单条 envelope 标记 trusted
- WNL `NotificationChanged` 订阅返回 `0x80070490`，当前用 3 秒 polling 兜底
- WNL 新 `im.notification.glimpsed` 实机 toast 尚待复验；QQ/微信自动回复决策层和 Phase 9 全量实机验收未完成

---

## 7. 微信接入建议

优先评估（按推荐顺序）：

**wcf-http**：WeChatFerry 的 HTTP 封装，有消息回调和文本/图片/文件发送，需开发 `wechat-wcf-http` Protocol 适配器。

**wechat-ilink**：基于微信 iLink Bot API，有 Node.js SDK，适合做长期结构清晰的协议层。

**openclaw-wechat**：通过代理 API 和 API Key 工作，可作为实验性后端，不是纯本地协议。

不建议：直接把微信硬套成 QQ OneBot；用 WNL 显示名作为微信身份；通过配置模板任意拼 HTTP 请求；将未经鉴权的微信桌面自动化作为可信交互通道。

---

## 8. 推荐实施顺序

| 步骤 | 内容 | 优先级 |
|---|---|---|
| 1 | 定义 `ChannelTransport` 核心类型 | ✅ 接口已定义；具体 transport 尚未抽取 |
| 2 | 定义 `ChannelProtocol` + `ChannelCapabilities` | ✅ 已实现 |
| 3 | 抽取通用 `onebot-v11` Protocol | ✅ normalize/buildOutbound/parseReceipt 已实现；旧 QQ adapters 复用 normalize |
| 4 | 抽取 `feishu-webhook` Protocol | ✅ normalize/buildOutbound/parseReceipt 已实现；验签/decryption 仍由旧 transport 管理 |
| 5 | WNL 发布 `im.notification.glimpsed` 并更新 pending | ✅ 已实现；改动后的真实 toast 待复验 |
| 6 | Channel Instance 配置工厂（YAML/JSON → 实例） | ⏳ 未实现 |
| 7 | 根据 capabilities 替换 Runtime 平台硬编码判断 | ⏳ 未实现 |
| 8 | 统一 `identity trust policy` | 🟡 trustedSender 已加且按 transport 条件设置；统一 policy 未实现 |
| 9 | Protocol registry 和配置校验 | ⏳ 未实现 |
| 10 | WeChat WCF HTTP 或 iLink Protocol | ⏳ 计划中，未实现 |
| 11 | 热加载、插件发现和 WebUI 配置 | ⏳ 计划中 |

---

## 9. 文档关联

- 感知层实现细节：`guide/branch/im-bridge/carapace-windows-notification-channel.md`
- 交互层详细设计（MessageEnvelope / 四态决策 / Attention 规则）：`guide/branch/im-bridge/carapace-im-bridge.md`
- 决策记录：`guide/mainline/decisions.md` §D-AGENT-16
