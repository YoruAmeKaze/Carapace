import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { EventBus } from '../dist/services/eventBus.js'
import { createWindowsNotificationAdapter } from '../dist/plugins/windows-notification-adapter.js'

const bus = new EventBus()
const events = []
bus.subscribe({}, event => events.push(event))
const children = []
class Child extends EventEmitter {
  constructor() { super(); this.stdout = new PassThrough(); this.stderr = new PassThrough(); this.stdin = new PassThrough(); this.exitCode = null; this.killed = false; this.writes = []; this.stdin.on('data', d => this.writes.push(d.toString())); children.push(this) }
  kill() { this.killed = true; this.exitCode = 0; this.emit('exit', 0, null) }
}
const ctx = { eventBus: bus, logger: { warn() {}, error() {} } }
const adapter = createWindowsNotificationAdapter(ctx, { enabled: true, bridgePath: 'fake-bridge.exe', pollIntervalMs: 3000, imApps: ['com.tencent.qq'] }, { platform: 'win32', spawn: () => new Child() })
const child = children[0]
assert.ok(child)
const send = value => child.stdout.write(JSON.stringify(value) + '\n')
send({ kind: 'snapshot', items: [{ id: 1, appId: 'com.tencent.qq', appName: 'QQ', texts: ['Existing', 'old'], ts: new Date().toISOString() }] })
send({ kind: 'added', id: 1, appId: 'com.tencent.qq', appName: 'QQ', texts: ['Existing', 'old'], ts: new Date().toISOString() })
send({ kind: 'added', id: 2, appId: 'com.tencent.qq', appName: 'QQ', texts: ['Alice', 'Hello'], ts: new Date().toISOString() })
send({ kind: 'added', id: 2, appId: 'com.tencent.qq', appName: 'QQ', texts: ['Alice', 'Hello'], ts: new Date().toISOString() })
send({ kind: 'added', id: 3, appId: 'other.app', appName: 'Other', texts: ['Update'], ts: new Date().toISOString() })
send({ kind: 'removed', id: 3, appId: 'other.app', ts: new Date().toISOString() })
send('{malformed')
await new Promise(resolve => setImmediate(resolve))
assert.equal(events.filter(event => event.type === 'im.notification.glimpsed').length, 1)
const im = events.find(event => event.type === 'im.notification.glimpsed')
assert.equal(im.sessionId, 'windows-notification:qq:Alice')
assert.equal(im.data.text, 'Hello')
assert.equal(im.data.trustedSender, false)
assert.equal(im.data.envelope.trustedSender, false)
assert.equal(events.filter(event => event.type === 'system.notification.received').length, 1)
assert.equal(events.filter(event => event.type === 'notification.removed').length, 1)
adapter()
await new Promise(resolve => setTimeout(resolve, 5))
assert.ok(child.writes.includes('{"cmd":"exit"}\n'))

// W5/W7：QQ 与微信同时通知各自路由；真实 AUMID 不同时按显示名兜底；非 IM 应用为 system。
events.length = 0
children.length = 0
const routed = createWindowsNotificationAdapter(ctx, { enabled: true, bridgePath: 'fake-bridge.exe', pollIntervalMs: 3000, imApps: ['com.tencent.qq', 'com.tencent.wechat'] }, { platform: 'win32', spawn: () => new Child() })
const routedChild = children[0]
const sendRouted = value => routedChild.stdout.write(JSON.stringify(value) + '\n')
sendRouted({ kind: 'snapshot', items: [] })
sendRouted({ kind: 'added', id: 10, appId: 'Tencent.QQNT_abc!App', appName: 'QQ', texts: ['Bob', 'hi'], ts: new Date().toISOString() })
sendRouted({ kind: 'added', id: 10, appId: 'com.tencent.wechat', appName: '微信', texts: ['Carol', 'yo'], ts: new Date().toISOString() })
sendRouted({ kind: 'added', id: 11, appId: 'Microsoft.Windows.Explorer', appName: 'Explorer', texts: ['Done'], ts: new Date().toISOString() })
await new Promise(resolve => setImmediate(resolve))
const imEvents = events.filter(event => event.type === 'im.notification.glimpsed')
assert.deepEqual(imEvents.map(event => event.data.channelType).sort(), ['qq', 'wechat'])
assert.equal(imEvents.every(event => event.data.envelope.trustedSender === false), true)
assert.equal(imEvents.find(event => event.data.channelType === 'wechat').sessionId, 'windows-notification:wechat:Carol')
assert.equal(events.find(event => event.type === 'system.notification.received').data.channelType, 'system')
routed()

// W6：子进程退出后自动重启；未产出 snapshot 时连续 3 次后停止。
children.length = 0
const errors = []
const restartCtx = { eventBus: bus, logger: { warn() {}, error: message => errors.push(message) } }
const restarting = createWindowsNotificationAdapter(restartCtx, { enabled: true, bridgePath: 'fake-bridge.exe', pollIntervalMs: 3000, imApps: [] }, { platform: 'win32', spawn: () => new Child(), restartDelayMs: 1 })
for (let index = 0; index < 4; index += 1) {
  const current = children[index]
  assert.ok(current, `bridge start ${index + 1}`)
  current.exitCode = 1
  current.emit('exit', 1, null)
  await new Promise(resolve => setTimeout(resolve, 10))
}
assert.equal(children.length, 4)
assert.ok(errors.some(message => message.includes('restart limit')))
restarting()

// 稳定启动（收到 snapshot）后计数清零，可再次重启。
children.length = 0
const stable = createWindowsNotificationAdapter(ctx, { enabled: true, bridgePath: 'fake-bridge.exe', pollIntervalMs: 3000, imApps: [] }, { platform: 'win32', spawn: () => new Child(), restartDelayMs: 1 })
for (let index = 0; index < 5; index += 1) {
  const current = children[index]
  assert.ok(current, `stable bridge start ${index + 1}`)
  current.stdout.write(JSON.stringify({ kind: 'snapshot', items: [] }) + '\n')
  await new Promise(resolve => setImmediate(resolve))
  current.exitCode = 1
  current.emit('exit', 1, null)
  await new Promise(resolve => setTimeout(resolve, 10))
}
assert.equal(children.length, 6)
stable()

bus.dispose()
console.log('PASS Windows notification JSONL snapshot, routing, dedupe, removed, malformed input, restart limit and shutdown')
