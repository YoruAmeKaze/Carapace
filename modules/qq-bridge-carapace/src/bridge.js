// CARAPACE QQ bridge plugin: SnowLuma OneBot WebSocket -> CARAPACE Runtime ingest.
// This entry has no DSH client, DSH session, or DSH configuration path.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
function readDotEnv(file) {
  const result = {}
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
      if (match && !match[1].startsWith('#')) result[match[1]] = match[2].replace(/^['"]|['"]$/g, '')
    }
  } catch {}
  return result
}
let config = {}
try { config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')) } catch {}
const env = { ...readDotEnv(path.resolve(ROOT, '..', '..', '.env')), ...process.env }
const snowluma = config.snowluma ?? {}
const carapace = config.carapace ?? {}
const wsValue = snowluma.wsUrl ?? env.CARAPACE_IM_QQ_WS_URL ?? 'ws://127.0.0.1:3001/'
const wsUrl = new URL(wsValue)
const accessToken = snowluma.accessToken || env.CARAPACE_IM_QQ_WS_ACCESS_TOKEN || ''
if (accessToken) wsUrl.searchParams.set('access_token', accessToken)
const ingestUrl = String(carapace.ingestUrl ?? env.CARAPACE_QQ_INGEST_URL ?? 'http://127.0.0.1:8200/api/runtime/ingest')
const selfId = String(snowluma.selfId || env.CARAPACE_IM_QQ_SELF_ID || '')
const reconnectMs = Math.max(250, Number(carapace.reconnectMs ?? 1000))
const retrySetting = Number(carapace.reconnectMaxAttempts ?? env.CARAPACE_IM_QQ_WS_RECONNECT_MAX_ATTEMPTS ?? 5)
const maxRetries = Number.isSafeInteger(retrySetting) && retrySetting >= 0 ? Math.min(retrySetting, 100) : 5

function normalize(event) {
  if (!event || (event.post_type !== 'message' && event.post_type !== 'message_sent')) return null
  const segments = Array.isArray(event.message) ? event.message : []
  const content = segments.filter((segment) => segment?.type === 'text').map((segment) => String(segment.data?.text ?? '')).join('')
  const attachments = segments
    .filter((segment) => ['image', 'file', 'record', 'video'].includes(segment?.type))
    .map((segment) => ({
      kind: segment.type === 'record' ? 'audio' : segment.type,
      ref: String(segment.data?.url ?? segment.data?.file ?? segment.data?.path ?? ''),
      name: String(segment.data?.name ?? segment.data?.file ?? ''),
    }))
    .filter((item) => item.ref)
  const senderId = String(event.sender?.user_id ?? event.user_id ?? '')
  if (!senderId || (selfId && senderId === selfId)) return null
  const isGroup = event.message_type === 'group'
  return { messageId: String(event.message_id ?? Date.now()), source: 'im.qq', direction: event.post_type === 'message' ? 'in' : 'out', senderId, conversationId: String(isGroup ? event.group_id : event.user_id), timestamp: Number(event.time ?? Math.floor(Date.now() / 1000)) * 1000, content, metadata: { senderName: event.sender?.nickname, isGroup, selfId: String(event.self_id ?? ''), ...(attachments.length ? { attachments } : {}) } }
}

async function ingest(envelope) {
  const response = await fetch(ingestUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ envelope }), signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw new Error(`CARAPACE ingest HTTP ${response.status}`)
}

let stopped = false
let socket = null
let retries = 0
let retryTimer
function scheduleReconnect() {
  if (stopped || retryTimer) return
  if (retries >= maxRetries) {
    stopped = true
    console.warn(`[carapace-qq-bridge] Reconnect limit reached (${maxRetries}); restart the bridge after starting SnowLuma.`)
    return
  }
  retries++
  retryTimer = setTimeout(() => { retryTimer = undefined; connect() }, reconnectMs)
}
function connect() {
  if (stopped || socket) return
  try { socket = new WebSocket(wsUrl) } catch (error) {
    console.warn(`[carapace-qq-bridge] WebSocket connection failed: ${error?.message ?? error}`)
    scheduleReconnect()
    return
  }
  socket.addEventListener('open', () => {
    retries = 0
    console.log(`[carapace-qq-bridge] SnowLuma connected: ${wsUrl.origin}${wsUrl.pathname} (token ${accessToken ? 'configured' : 'empty'})`)
  })
  socket.addEventListener('message', async (message) => {
    try { const envelope = normalize(typeof message.data === 'string' ? JSON.parse(message.data) : null); if (!envelope) return; await ingest(envelope); console.log(`[carapace-qq-bridge] ingested ${envelope.messageId} from ${envelope.senderId}`) }
    catch (error) { console.warn(`[carapace-qq-bridge] message failed: ${error?.message ?? error}`) }
  })
  socket.addEventListener('error', () => console.warn(`[carapace-qq-bridge] WebSocket error: connection rejected or unavailable at ${wsUrl.origin}${wsUrl.pathname}`))
  socket.addEventListener('close', (event) => {
    socket = null
    const reason = event?.reason ? ` reason=${event.reason}` : ''
    if (event?.code === 4001 || event?.code === 401 || event?.code === 1008) {
      console.warn(`[carapace-qq-bridge] WebSocket closed code=${event.code}${reason}; SnowLuma rejected authentication. Update the OneBot WebSocket token in modules/qq-bridge-carapace/config.json or the root .env, then restart.`)
    } else {
      console.warn(`[carapace-qq-bridge] WebSocket closed code=${event?.code ?? 'unknown'}${reason}`)
    }
    scheduleReconnect()
  })
}
connect()
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stopped = true; socket?.close(); process.exit(0) })
