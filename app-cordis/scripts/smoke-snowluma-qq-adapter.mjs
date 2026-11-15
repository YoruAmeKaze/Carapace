/** SnowLuma OneBot WebSocket adapter regression smoke. */
import assert from 'node:assert/strict'
import { createSnowLumaQQAdapter } from '../dist/services/snowluma-qq-adapter.js'

const sockets = []
class FakeWebSocket {
  static OPEN = 1
  constructor(url) { this.url = url; this.readyState = FakeWebSocket.OPEN; this.listeners = new Map(); sockets.push(this) }
  addEventListener(name, listener) { this.listeners.set(name, listener) }
  close() { this.readyState = 3 }
  emit(name, payload) { this.listeners.get(name)?.(payload) }
}
globalThis.WebSocket = FakeWebSocket

const envelopes = []
const logger = { info() {}, warn() {}, error() {} }
const adapter = createSnowLumaQQAdapter(
  { onEnvelope: envelope => envelopes.push(envelope) },
  { wsUrl: 'ws://127.0.0.1:3001/', accessToken: 'test-token', selfId: '20001', reconnectMinMs: 1, reconnectMaxMs: 2 },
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

// Some OneBot-compatible transports may batch events in one WebSocket frame.
sockets[0].emit('message', { data: JSON.stringify([
  { ...event, message_id: 9003, message: [{ type: 'text', data: { text: 'batch one' } }] },
  { ...event, message_id: 9004, message: [{ type: 'text', data: { text: 'batch two' } }] },
]) })
assert.equal(envelopes.length, 3)

const selfEvent = { ...event, message_id: 9002, user_id: 20001, sender: { user_id: 20001 }, message: [{ type: 'text', data: { text: 'self' } }] }
sockets[0].emit('message', { data: JSON.stringify(selfEvent) })
assert.equal(envelopes.length, 3)

sockets[0].emit('close', {})
await new Promise(resolve => setTimeout(resolve, 8))
assert.ok(sockets.length >= 2)
adapter.stop()
console.log(`PASS  SnowLuma adapter (${envelopes.length} envelope, ${sockets.length} socket instances)`)
