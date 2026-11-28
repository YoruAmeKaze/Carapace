import assert from 'node:assert/strict'
import { onebotV11Protocol, createOneBotV11Protocol } from '../dist/plugins/channels/protocols/onebot-v11.js'
import { feishuWebhookProtocol } from '../dist/plugins/channels/protocols/feishu-webhook.js'
import { applyReducers } from '../dist/services/worldState.js'
import { getInitialState } from '../dist/services/worldState.js'
import { createAttentionEngine, createRuleRegistry } from '../dist/services/attention.js'

const onebot = onebotV11Protocol.normalize({
  post_type: 'message', message_type: 'private', message_id: 42, user_id: 123, self_id: 999, time: 1,
  message: [{ type: 'text', data: { text: 'hello' } }], sender: { user_id: 123, nickname: 'Alice' },
})
assert.equal(onebot?.trustedSender, true)
assert.equal(onebot?.source, 'im.qq')
assert.equal(onebot?.senderId, '123')
assert.equal(createOneBotV11Protocol('im.wechat').normalize({
  post_type: 'message', message_type: 'private', message_id: 43, user_id: 7,
  message: [{ type: 'text', data: { text: 'hi' } }],
})?.source, 'im.wechat')
assert.deepEqual(onebotV11Protocol.buildOutbound({ conversationId: '123', content: 'reply' }), {
  action: 'send_private_msg', params: { user_id: 123, message: 'reply', auto_escape: true },
})
assert.deepEqual(onebotV11Protocol.parseReceipt({ status: 'ok', retcode: 0, data: { message_id: 88 } }), { ok: true, messageId: '88' })

const feishuBase = { chatId: 'chat-1', openId: 'ou-1', messageId: 'msg-1', text: 'hello' }
assert.equal(feishuWebhookProtocol.normalize({ ...feishuBase, identityVerified: true })?.trustedSender, true)
assert.equal(feishuWebhookProtocol.normalize(feishuBase)?.trustedSender, false)
assert.equal(feishuWebhookProtocol.normalize(feishuBase)?.source, 'im.feishu')
assert.equal(feishuWebhookProtocol.capabilities.senderIdentity, 'verified')
assert.deepEqual(feishuWebhookProtocol.parseReceipt({ code: 0, data: { message_id: 'om-1' } }), { ok: true, messageId: 'om-1' })

const initial = getInitialState(1)
const glimpsed = { id: 'g1', source: 'windows-notification', type: 'im.notification.glimpsed', timestamp: 2, priority: 0, data: { channelType: 'qq', isIm: true } }
const pendingState = applyReducers(initial, glimpsed)
assert.equal(pendingState.extensions.im.pending_messages.qq, true)
const removed = { id: 'r1', source: 'windows-notification', type: 'notification.removed', timestamp: 3, priority: 0, data: { channelType: 'qq', isIm: true } }
assert.equal(applyReducers(pendingState, removed).extensions.im.pending_messages.qq, false)
assert.equal(applyReducers(initial, { ...removed, data: { channelType: 'system', isIm: false } }), initial)

const attention = createAttentionEngine()
const items = attention.evaluate({ event: glimpsed, state: initial })
assert.equal(items.some(item => item.ruleId === 'qq-message'), false)
assert.equal(items.find(item => item.ruleId === 'im-notification-glimpsed')?.action, 'ignore')
console.log('PASS channel protocol normalization, trust mapping, OneBot send/receipt, WNL pending reducer and cognition isolation')
