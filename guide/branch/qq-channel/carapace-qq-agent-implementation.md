# CARAPACE QQ 消息代理实施路径（第一阶段）

状态：SnowLuma WebSocket 接入已实现；真实 QQ/SnowLuma 联调需以当前运行账号继续验证。`CARAPACE_IM_MODE=snowluma` 为主路径。

## 目标边界

第一阶段只完成“接收 → 归一化 → EventBus → 现有观察/注意力链路”。Adapter 不调用 LLM、不发送 QQ 消息、不直接写 Memory。回复建议和发送能力分别评审，避免接收链路与高风险出站耦合。

## 运行拓扑

```text
SnowLuma OneBot WebSocket Server
  → ws://127.0.0.1:3001/
  → services/snowluma-qq-adapter.ts
  → MessageEnvelope
  → EventBus: im.qq / im.message.received
  → IM Observation / Attention / Decision
```

## 已实现的安全点

- Bearer token 校验；未配置 token 时仅适合脱敏本地测试。
- 默认绑定 `127.0.0.1`，支持固定 callback path。
- 请求体上限（默认 256 KiB）。
- `(source, messageId, direction)` 进程内去重。
- `message` / `message_sent` 映射为入站/出站事件类型。
- `self_id`、`@` 段、图片/文件/语音/视频段归一化。
- 文件附件会保留 `kind`、`ref` 和可选 `name`；当前只进入消息上下文，不会自动下载。
- 不把 NapCat 原始事件直接暴露给核心 Runtime。

## 本地文档读取与下载 Action

启用 Runtime 和 Action Executor 后，当前注册的 `document.read` 可读取 `CARAPACE_FS_READ_ROOT` 内的 `.pdf` / `.docx`，返回提取文本。旧版 `.doc` 需要先转换；扫描版 PDF 需要 OCR。读取受大小限制和根目录限制。

`qq.file.download` 默认不注册，模型看不到它。只有明确设置 `CARAPACE_QQ_FILE_ACTION_ENABLED=1` 后，才会把它加入动态 Action 清单；下载目标由 `CARAPACE_QQ_FILE_DOWNLOAD_ROOT` 控制，大小由 `CARAPACE_QQ_FILE_MAX_BYTES` 控制。后续应再加发送者、群号和文件名白名单，完成后才适合长期打开。

## 配置

```text
CARAPACE_RUNTIME_ENABLED=1
CARAPACE_IM_ENABLED=1
CARAPACE_IM_MODE=snowluma
CARAPACE_IM_PLATFORM=im.qq
CARAPACE_IM_QQ_WS_URL=ws://127.0.0.1:3001/
CARAPACE_IM_QQ_WS_ACCESS_TOKEN=<SnowLuma ws token>
CARAPACE_IM_QQ_SELF_ID=<SnowLuma 当前登录账号 ID>
```

SnowLuma 的 OneBot WebSocket Server 应保持启用，CARAPACE 连接 `wsUrl` 对应的端口和 token。HTTP/OneBot 兼容模式仍保留，但不作为主路径。

## 验证顺序

1. `npm run build`
2. `node scripts/smoke-im-qq-adapter.mjs`
3. 用 fixture 验证私聊、群聊、@自己、重复 `message_id`、自身消息、附件和超大请求体。
4. 仅在备用 QQ 账号上做本地联调；先保持接收模式，不调用任何 `send_*` API。
5. 确认事件去重、断线重连重复、日志脱敏和 TTL 后，再设计 `suggest_reply`。

## 后续阶段

- 阶段二：将 QQ 入站事件接入联系人/群聊规则和通知渠道。
- 阶段三：通过飞书或 Dashboard 展示回复建议，人工确认后再发送。
- 阶段四：仅对固定联系人、私聊、纯文本、固定格式消息开放极窄自动回复；所有出站事件写入审计日志。

真实 QQ 当前版本、SnowLuma Hook 状态、账号风控、WebSocket 重连补发行为和媒体字段仍需 live 验证，不应由 fixture 测试替代。
