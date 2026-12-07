import assert from 'node:assert/strict'
import { createConversationStore } from '../dist/services/conversationStore.js'
import { createTaskStateService } from '../dist/services/taskState.js'

const conversations = createConversationStore()
const base = { conversationId: 'carapace-main', channelSessionId: 'dashboard:u1', direction: 'user', source: 'dashboard', visibility: 'channel', deliveryStatus: 'received', timestamp: 1 }
conversations.append({ ...base, messageId: 'm1', text: 'hello' })
conversations.append({ ...base, messageId: 'm1', text: 'duplicate' })
conversations.append({ ...base, messageId: 'm2', text: 'pending', direction: 'assistant', deliveryStatus: 'unknown', idempotencyKey: 'k1', timestamp: 2 })
assert.equal(conversations.get({ conversationId: 'carapace-main' }).length, 2)
assert.equal(conversations.get({ channelSessionId: 'feishu:c1' }).length, 0)
assert.equal(conversations.hasIdempotencyKey('k1'), true)

const tasks = createTaskStateService()
const task = tasks.create('carapace-main', 'find a store')
const first = tasks.recordAction(task.taskId, 'store.find', { lat: 1, lon: 2 }, true, { id: 3 })
const duplicate = tasks.recordAction(task.taskId, 'store.find', { lon: 2, lat: 1 }, true, { id: 4 })
assert.equal(first.duplicate, false)
assert.equal(duplicate.duplicate, true)
assert.equal(tasks.getActive('carapace-main')?.taskId, task.taskId)
console.log('smoke-carapace-domain: PASS')
