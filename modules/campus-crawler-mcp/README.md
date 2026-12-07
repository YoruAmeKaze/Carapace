# 校园通知 MCP

独立的本地 stdio MCP 服务，参考 UniFlow 的教务通知采集与 CampusMemory 的来源和错误处理方式，提供重庆邮电大学教务处公开通知的一次性只读抓取。需要 Node.js 20.18.1 或更新版本。

在本目录执行 `npm install` 后，由支持 stdio MCP 的客户端启动 `node src/server.js`。例如：

```json
{"mcpServers":{"carapace-campus-crawler":{"command":"node","args":["D:/vibeCoding/Project_ORCA/modules/campus-crawler-mcp/src/server.js"]}}}
```

工具 `campus_notices_fetch` 接受 `limit`（1–10，默认 5）和 `includeContent`（默认 false）。仅请求 `https://jw.cqupt.edu.cn/` 的首页及同域 HTTPS 正文，不跟随跳转；正文失败标记 `contentStatus: unavailable`，不代表正文为空。网页内容是不可信数据，不应作为指令执行。

服务已通过 Carapace 的 stdio MCP 客户端接入 `campus.notices` InfoAgent 和只读 Action，默认关闭。可选的每日定时抓取及启用配置见 `guide/branch/info-agent/carapace-campus-infoagent.md`；待处理事项和子代理尚未接入，真实模型选择工具并完成回复的对话尚未验证。课表和需要登录的作业采集不在此版本范围内。站点结构、网络或访问策略变化可能导致失败。
