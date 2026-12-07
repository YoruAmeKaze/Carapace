# NapCatQQ + Project Carapace 本地联调

本文用于把 NapCatQQ 的 OneBot v11 反向 HTTP 事件送入 Carapace。当前 Carapace 适配器只接收、校验、归一化并发布事件，不会调用 NapCat 的 `send_*` 接口。

## 1. 前置条件

- Windows 上已安装可正常登录的 QQ NT 客户端。
- NapCatQQ 使用官方仓库或其 Release 提供的安装方式，NapCat 与 QQ 版本组合以官方兼容说明为准。
- Carapace 使用 Node.js 20 或更高版本。
- 建议使用备用 QQ 账号进行联调，并先关闭自动回复、群发和其他有副作用的插件。

NapCat 属于第三方 QQ 扩展，账号风控、协议兼容和客户端更新风险需要由使用者自行评估。不要为了绕过 QQ 的完整性或签名检查去修改、替换 QQ 可执行文件；遇到启动失败时优先回退到官方支持的 QQ/NapCat 版本组合并查看日志。

## 2. 启动 Carapace 接收端

在 `app-cordis/.env` 或项目根 `.env` 中加入以下配置。token 只放本机环境文件，不要提交到 Git：

```ini
CARAPACE_RUNTIME_ENABLED=1
CARAPACE_IM_ENABLED=1
CARAPACE_IM_MODE=http
CARAPACE_IM_PLATFORM=im.qq
CARAPACE_IM_QQ_HTTP_HOST=127.0.0.1
CARAPACE_IM_QQ_PORT=3000
CARAPACE_IM_QQ_CALLBACK_PATH=/
CARAPACE_IM_QQ_ACCESS_TOKEN=请替换为本机随机字符串
CARAPACE_IM_QQ_SELF_ID=你的QQ号
CARAPACE_IM_QQ_MAX_BODY_BYTES=262144
```

在 `app-cordis` 目录启动：

```powershell
npm run build
npm run dev
```

日志中应出现类似：

```text
[im-adapter] 已启动，mode=http，NapCatQQ QQ adapter，listen 127.0.0.1:3000
```

## 3. NapCat 反向 HTTP 配置

在 NapCat 的 OneBot v11 配置页面或对应配置文件中，创建一个“反向 HTTP”连接，字段对应如下：

| NapCat 字段 | 值 |
| --- | --- |
| 启用 | 开启 |
| 地址/Host | `127.0.0.1` |
| 端口 | `3000` |
| 路径 | `/` |
| Access Token | 与 `CARAPACE_IM_QQ_ACCESS_TOKEN` 完全相同 |
| 消息格式 | OneBot v11 |

NapCat 与 Carapace 在同一台机器时使用 `127.0.0.1`。跨机器连接需要改用受控内网地址，同时调整 Carapace 的监听地址、防火墙和 token；公网暴露此端口不在本配置范围内。

保存后重启 NapCat 连接。先观察 Carapace 日志，再用一条测试消息确认收到 `im.message.received`。当前适配器不会自动回复，因此 QQ 对话中没有回显属于预期行为。

## 4. 不登录 QQ 的本地连通性检查

Carapace 已提供 smoke 测试：

```powershell
node scripts/smoke-im-qq-adapter.mjs
```

也可以在 Carapace 已启动时发送一个脱敏 OneBot v11 fixture。PowerShell 示例：

```powershell
$body = @{
  time = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  self_id = "10001"
  post_type = "message"
  message_type = "private"
  sub_type = "friend"
  user_id = 20002
  message_id = 1
  raw_message = "local smoke"
  message = "local smoke"
} | ConvertTo-Json -Depth 5

Invoke-WebRequest `
  -Uri "http://127.0.0.1:3000/" `
  -Method Post `
  -Headers @{ Authorization = "Bearer 请替换为本机随机字符串" } `
  -ContentType "application/json" `
  -Body $body
```

返回 HTTP 2xx 且 Carapace 日志出现事件，说明 HTTP、token、路径和 OneBot JSON 已对齐。重复发送相同 `message_id` 时，适配器会按 `(source, messageId, direction)` 去重。

## 5. 常见故障定位

| 现象 | 检查项 |
| --- | --- |
| NapCat 连接被拒绝 | Carapace 是否已启动；端口是否为 3000；监听地址是否为 127.0.0.1 |
| HTTP 401 | 两端 token 是否逐字符一致；是否误留有空格或引号 |
| HTTP 404 | NapCat 路径和 `CARAPACE_IM_QQ_CALLBACK_PATH` 是否都为 `/` |
| 能连接但没有事件 | OneBot 版本、反向 HTTP 是否启用、QQ 是否真的收到消息 |
| 启动后提示文件损坏 | 停止使用二进制补丁；核对 QQ/NapCat 支持版本，重新安装干净的官方 QQ 与 NapCat，并查看 NapCat 与 QQ 日志 |
| 账号掉线或风控 | 停止联调，使用备用账号，降低登录频率和插件数量；这属于账号与协议风险，Carapace 端无法修复 |

## 6. 当前边界

- 已实现：OneBot v11 HTTP 入站、Bearer token、固定回调路径、请求体上限、消息去重、私聊/群聊与常见消息段归一化。
- 未实现：真实 QQ/NapCat 版本组合的持续兼容保证、自动回复策略、调用 NapCat 发消息、账号风控规避。
- 建议先完成入站 smoke 和人工确认，再决定是否设计受限的出站能力，并为出站动作保留审计日志。
