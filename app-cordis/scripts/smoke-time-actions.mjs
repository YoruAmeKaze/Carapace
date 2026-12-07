import assert from 'node:assert/strict'
import { createCapabilityHandlers } from '../dist/services/capability-actions.js'

const actions = createCapabilityHandlers({ workspaceRoot: process.cwd() })
const handler = (name) => actions.find((item) => item.action === name)
const base = (action, reason = '{}') => ({
  action, reason, arguments: JSON.parse(reason), actionExecutionId: `test-${action}`,
  conversationId: 'carapace-main', channelSessionId: 'dashboard:test', decisionId: `test-${action}`,
  attentionId: 'test', ruleId: 'test', priority: 'normal', decidedAt: Date.now(),
})

const now = await handler('time.now').execute(base('time.now'))
assert.equal(now.success, true)
assert.ok(Number.isFinite(now.metadata.timestamp))
assert.equal(Date.parse(now.metadata.iso), now.metadata.timestamp)
assert.ok(now.metadata.local)
assert.ok(now.metadata.timeZone)

const tokyo = await handler('time.now').execute(base('time.now', JSON.stringify({ timeZone: 'Asia/Tokyo' })))
assert.equal(tokyo.success, true)
assert.equal(tokyo.metadata.timeZone, 'Asia/Tokyo')
assert.match(tokyo.metadata.local, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u)

const invalid = await handler('time.now').execute(base('time.now', JSON.stringify({ timeZone: 'Mars/Olympus' })))
assert.equal(invalid.success, false)
assert.equal(invalid.error, 'INVALID_TIME_ZONE')

const zone = await handler('time.zone').execute(base('time.zone'))
assert.equal(zone.success, true)
assert.ok(zone.metadata.timeZone)
assert.ok(Number.isInteger(zone.metadata.utcOffsetMinutes))
assert.match(zone.metadata.utcOffset, /^GMT/u)
console.log('PASS time.now and time.zone validation, timezone formatting and UTC offset')
