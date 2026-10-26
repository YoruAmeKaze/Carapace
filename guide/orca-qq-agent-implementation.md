# ORCA QQ 消息代理实施路径（第一阶段）

状态：第一阶段 Adapter PoC 已实现；真实 QQ/NapCat 联调未执行。默认关闭 `ORCA_IM_ENABLED`。

## 目标边界

第一阶段只完成“接收 → 归一化 → EventBus → 现有观察/注意力链路”。Adapter 不调用 LLM、不发送 QQ 消息、不直接写 Memory。回复建议和发送能力分别评审，避免接收链路与高风险出站耦合。

## 运行拓扑

```text
NapCatQQ OneBot 反向 HTTP POST
  → 127.0.0.1:3000/
  → services/qq-adapter.ts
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
- 不把 NapCat 原始事件直接暴露给核心 Runtime。

## 配置

```text
ORCA_RUNTIME_ENABLED=1
ORCA_IM_ENABLED=1
ORCA_IM_MODE=http
ORCA_IM_PLATFORM=im.qq
ORCA_IM_QQ_HTTP_HOST=127.0.0.1
ORCA_IM_QQ_PORT=3000
ORCA_IM_QQ_CALLBACK_PATH=/
ORCA_IM_QQ_ACCESS_TOKEN=<本地私密 token>
ORCA_IM_QQ_SELF_ID=<QQ 登录账号 ID>
ORCA_IM_QQ_MAX_BODY_BYTES=262144
```

NapCat 的反向 HTTP URL 应指向 `http://127.0.0.1:3000/`。真实联调前应先用脱敏 OneBot fixture，确认 token、端口和路径一致。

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

真实 QQ 当前版本、NapCat 版本组合、账号风控状态、重连补发行为和媒体字段仍需 live 验证，不应由 fixture 测试替代。
