# ORCA QQ Bridge Plugin

This is the ORCA-specific copy of the SnowLuma QQ bridge. Its active entrypoint
only does three things: connect to SnowLuma OneBot WebSocket, normalize inbound
QQ messages, and POST them to ORCA Runtime's local ingest endpoint.

It does not import a DSH client, create DSH sessions, read DSH credentials, or
send prompts to DSH. The original bridge at `D:\QQ bridge\qq-bridge-0.2.1-r1`
is left unchanged.

This copy intentionally contains only the transport adapter and its ingest
smoke test. Legacy DSH persona, role-card, MCP, sticker, voice, web-search,
console, and session-management files are not part of the Orca bridge path.

Setup:

```powershell
Copy-Item config.example.json config.json
npm start
```

The default ORCA endpoint is `http://127.0.0.1:8200/api/runtime/ingest`.
Use this bridge with `ORCA_IM_ENABLED=0` in the ORCA process to avoid two
SnowLuma consumers publishing the same QQ event during a migration.
QQ outbound sending is intentionally not implemented in this plugin.

The bridge retries a failed SnowLuma connection up to five times by default,
then stops. Start SnowLuma and restart the bridge to reconnect. Set
`orca.reconnectMaxAttempts` in `config.json` or the
`ORCA_IM_QQ_WS_RECONNECT_MAX_ATTEMPTS` environment variable to change the limit;
`0` disables retries. The same environment variable configures ORCA's built-in
SnowLuma adapter.
