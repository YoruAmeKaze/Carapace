/** SnowLuma OneBot WebSocket adapter regression smoke. */
import assert from 'node:assert/strict'
import { createSnowLumaQQAdapter } from '../dist/services/snowluma-qq-adapter.js'

const sockets = []
class FakeWebSocket {
  static OPEN = 1
  constructor(url) { this.url = url; this.readyState = FakeWebSocket.OPEN; this.listeners = new Map(); this.sent = []; sockets.push(this) }
  send(data) { this.sent.push(JSON.parse(data)) }
  addEventListener(name, listener) { this.listeners.set(name, listener) }
  close() { this.readyState = 3 }
  emit(name, payload) { this.listeners.get(name)?.(payload) }
}
globalThis.WebSocket = FakeWebSocket

const envelopes = []
const replyKeys = []
const logger = { info() {}, warn() {}, error() {} }
const adapter = createSnowLumaQQAdapter(
  { onEnvelope: (envelope, replyKey) => { envelopes.push(envelope); replyKeys.push(replyKey) } },
  { wsUrl: 'ws://127.0.0.1:3001/', accessToken: 'test-token', selfId: '20001', reconnectMinMs: 1, reconnectMaxMs: 2, replyTargets: new Set(['group:40001']) },
  logger,
)

adapter.start()
assert.equal(sockets.length, 1)
assert.equal(new URL(sockets[0].url).searchParams.get('access_token'), 'test-token')
sockets[0].emit('open', {})

const event = {
  post_type: 'message', message_id: 9001, time: 1700000000, self_id: 20001,
  user_id: 30001, message_type: 'group', group_id: 40001,
  sender: { user_id: 30001, nickname: 'Tester' },
  message: [{ type: 'text', data: { text: 'hello SnowLuma' } }],
}
sockets[0].emit('message', { data: JSON.stringify(event) })
sockets[0].emit('message', { data: JSON.stringify(event) })
assert.equal(envelopes.length, 1)
assert.equal(envelopes[0].content, 'hello SnowLuma')
assert.equal(envelopes[0].conversationId, '40001')
assert.ok(replyKeys[0])
assert.equal(adapter.sendReply('qq:40001', 'forged', 'hi'), undefined)
assert.equal(adapter.sendReply('qq:40002', replyKeys[0], 'hi'), undefined)
const sent = adapter.sendReply('qq:40001', replyKeys[0], '[CQ:at,qq=all]')
assert.equal(sockets[0].sent[0].action, 'send_group_msg')
assert.equal(sockets[0].sent[0].params.auto_escape, true)
sockets[0].emit('message', { data: JSON.stringify({ echo: sockets[0].sent[0].echo, status: 'ok', retcode: 0, data: { message_id: 42 } }) })
assert.equal((await sent).externalMessageId, '42')
const missingAck = adapter.sendReply('qq:40001', replyKeys[0], 'second')
sockets[0].emit('message', { data: JSON.stringify({ echo: sockets[0].sent[1].echo, status: 'ok', retcode: 0, data: {} }) })
assert.equal((await missingAck).status, 'unknown')

// Some OneBot-compatible transports may batch events in one WebSocket frame.
sockets[0].emit('message', { data: JSON.stringify([
  { ...event, message_id: 9003, message: [{ type: 'text', data: { text: 'batch one' } }] },
  { ...event, message_id: 9004, message: [{ type: 'text', data: { text: 'batch two' } }] },
]) })
assert.equal(envelopes.length, 3)
sockets[0].emit('message', { data: JSON.stringify([
  { ...event, message_id: 9005, message: 'malformed' },
  { ...event, message_id: 9006, message: [null, { type: 'text', data: null }, { type: 'text', data: { text: 'valid after malformed' } }] },
]) })
assert.equal(envelopes.length, 4)
assert.equal(envelopes[3].content, 'valid after malformed')

const selfEvent = { ...event, message_id: 9002, user_id: 20001, sender: { user_id: 20001 }, message: [{ type: 'text', data: { text: 'self' } }] }
sockets[0].emit('message', { data: JSON.stringify(selfEvent) })
assert.equal(envelopes.length, 4)

sockets[0].emit('close', {})
await new Promise(resolve => setTimeout(resolve, 8))
assert.ok(sockets.length >= 2)
adapter.stop()

const warnings = []
const retryAdapter = createSnowLumaQQAdapter(
  { onEnvelope() {} },
  { wsUrl: 'ws://127.0.0.1:3001/', reconnectMinMs: 1, reconnectMaxMs: 1, reconnectMaxAttempts: 2 },
  { info() {}, warn(message) { warnings.push(message) }, error() {} },
)
const first = sockets.length
retryAdapter.start()
for (let i = 0; i < 3; i++) {
  assert.ok(sockets[first + i])
  sockets[first + i].emit('close', {})
  await new Promise(resolve => setTimeout(resolve, 10))
}
assert.equal(sockets.length, first + 3, 'initial attempt plus two retries')
assert.equal(warnings.filter(message => message.includes('达到重连上限')).length, 1)
await new Promise(resolve => setTimeout(resolve, 15))
assert.equal(sockets.length, first + 3, 'no retries after limit')
retryAdapter.start()
assert.equal(sockets.length, first + 4, 'explicit restart begins a new cycle')
sockets[first + 3].emit('close', {})
await new Promise(resolve => setTimeout(resolve, 10))
sockets[first + 4].emit('open', {})
sockets[first + 4].emit('close', {})
await new Promise(resolve => setTimeout(resolve, 10))
sockets[first + 5].emit('close', {})
await new Promise(resolve => setTimeout(resolve, 10))
assert.equal(sockets.length, first + 7, 'successful connection resets retry count')
retryAdapter.stop()
sockets[first + 6].emit('close', {})
await new Promise(resolve => setTimeout(resolve, 10))
assert.equal(sockets.length, first + 7, 'stopped adapter ignores late close')
let burstCount = 0
const burstAdapter = createSnowLumaQQAdapter({ onEnvelope() { burstCount++ } }, { wsUrl: 'ws://127.0.0.1:3001/' }, logger)
burstAdapter.start()
const burstSocket = sockets.at(-1)
for (let id = 10000; id <= 12000; id++) burstSocket.emit('message', { data: JSON.stringify({ ...event, message_id: id }) })
assert.equal(burstCount, 2001)
burstSocket.emit('message', { data: JSON.stringify({ ...event, message_id: 12000 }) })
assert.equal(burstCount, 2001, 'recent duplicate must remain suppressed')
burstSocket.emit('message', { data: JSON.stringify({ ...event, message_id: 10000 }) })
assert.equal(burstCount, 2002, 'oldest entry is evicted when capacity is exceeded')
burstAdapter.stop()
console.log(`PASS  SnowLuma adapter (${envelopes.length} envelopes; retries and deduplication bounded)` )
