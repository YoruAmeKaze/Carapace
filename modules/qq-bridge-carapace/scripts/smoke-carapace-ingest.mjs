import assert from 'node:assert/strict'

const body = { envelope: { messageId: `smoke-${Date.now()}`, source: 'im.qq', direction: 'in', senderId: 'smoke-sender', conversationId: 'smoke-group', timestamp: Date.now(), content: 'carapace bridge smoke', metadata: { isGroup: true } } }
const response = await fetch('http://127.0.0.1:8200/api/runtime/ingest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
assert.equal(response.status, 202)
const result = await response.json()
assert.equal(result.messageId, body.envelope.messageId)
console.log('PASS  CARAPACE runtime ingest')
