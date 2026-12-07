import { Context } from '@deepseek-ai/cordis'
import { EventBus } from '../dist/services/eventBus.js'
import { createCognitionCore } from '../dist/services/cognition-core.js'
import { createCognitiveScheduler } from '../dist/services/cognitive-scheduler.js'
import { cognitionOutputPlugin } from '../dist/plugins/cognition-output-plugin.js'
import { getInitialState } from '../dist/services/worldState.js'

const results = []
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
function check(name, condition) {
  results.push({ name, condition: Boolean(condition) })
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}`)
}
function message(text, next = 'done') { return JSON.stringify({ type: 'message', text, next }) }
function request(id, channel, dashboardMessageId = undefined, sequence = undefined, conversationTurnId = undefined) {
  return {
    id, trigger: 'reliability test', createdAt: Date.now(), sessionId: channel,
    conversationTurnId, sequence,
    attentions: [{ id: `attention-${id}`, ruleId: 'test', priority: 'normal', reason: id,
      action: 'no_action', eventId: `event-${id}`, source: channel?.split(':')[0] ?? 'test',
      sessionId: channel, chatId: channel?.startsWith('feishu:') ? channel.slice(7) : undefined,
      dashboardMessageId, stateSnapshot: getInitialState(Date.now()), evaluatedAt: Date.now() }],
  }
}
function baseContext() {
  const ctx = new Context()
  ctx.logger.exporter({ colors: 0, levels: { default: 3 }, export() {} })
  return ctx
}

// 1-3. Feishu and Dashboard抢占：旧 LLM 晚返回，旧输出必须丢弃，新请求最终处理。
for (const channel of ['feishu:抢占-feishu', 'dashboard:抢占-dashboard']) {
  const ctx = baseContext()
  const outputs = []
  let calls = 0
  let releaseOld
  ctx.provide('llm', { chat: async () => {
    calls++
    if (calls === 1) return new Promise((resolve) => { releaseOld = () => resolve(message('旧消息')) })
    return message('新消息')
  } })
  ctx.on('carapace/cognition-output', (output) => outputs.push(output))
  const core = createCognitionCore(ctx)
  ctx.on('carapace/cognition-request', (req) => core.onCognitionRequest(req))
  core.onCognitionRequest(request(`old-${channel}`, channel))
  await wait(5)
  if (channel.startsWith('feishu:')) ctx.emit('feishu/message', { chatId: channel.slice(7), sessionId: 'open-id', text: '新用户消息' })
  else ctx.emit('dashboard/message', { sessionId: channel.slice(10), text: '新用户消息' })
  core.onCognitionRequest(request(`new-${channel}`, channel, channel.startsWith('dashboard:') ? 'dashboard-request' : undefined))
  releaseOld?.()
  await wait(40)
  check(`${channel} 新消息抢占后最终处理`, calls >= 2 && outputs.some((output) => output.output === '新消息'))
  check(`${channel} 旧模型迟到结果被丢弃`, !outputs.some((output) => output.output === '旧消息'))
}

// 4. Dashboard 首条发布进入 EventBus 后，续发 prompt 可见上一条回复。
{
  const ctx = baseContext()
  const bus = new EventBus({ windowSize: 20 }, ctx.logger)
  ctx.provide('eventBus', bus)
  ctx.provide('feishu', { sendToChat: async () => undefined })
  let calls = 0
  const prompts = []
  ctx.provide('llm', { chat: async (messages) => {
    prompts.push(messages.map((item) => item.content).join('\n'))
    calls++
    return message(calls === 1 ? '第一条' : '第二条', calls === 1 ? 'continue' : 'done')
  } })
  await ctx.plugin(cognitionOutputPlugin, { runtime: { enabled: true } })
  const core = createCognitionCore(ctx)
  ctx.on('carapace/cognition-request', (req) => core.onCognitionRequest(req))
  core.onCognitionRequest(request('dashboard-context', 'dashboard:ctx', 'dashboard-original'))
  await wait(80)
  check('Dashboard 首条发布后触发续发', calls === 2)
  check('Dashboard 续发 prompt 可见上一条回复', prompts.length === 2 && prompts[1].includes('第一条'))
}

// 5. 过期 continuation 不创建 session，不让 Scheduler 保持 running。
{
  const ctx = baseContext()
  let now = 1_000_000
  const realNow = Date.now
  Date.now = () => now
  ctx.provide('llm', { chat: async () => message('初始') })
  const scheduler = createCognitiveScheduler(ctx)
  const core = createCognitionCore(ctx)
  ctx.on('carapace/cognition-request', (req) => core.onCognitionRequest(req))
  core.onCognitionRequest(request('initial-expiry', 'dashboard:expiry'))
  await wait(10)
  now += 31 * 60 * 1000
  let started = 0
  ctx.on('cognition/started', () => { started++ })
  core.onCognitionRequest(request('expired-continuation', 'dashboard:expiry', 'dashboard-expiry', 2, 'turn-expiry'))
  await wait(10)
  Date.now = realNow
  check('过期 continuation 不启动 CognitionSession', started === 0 && core.getActiveSession() === null && scheduler.isCognitionRunning() === false)
  scheduler.destroy()
}

// 6. 同一 idempotencyKey 并发只发送一次。
{
  const ctx = baseContext()
  let sends = 0
  ctx.provide('feishu', { sendToChat: async () => { sends++; await wait(20); return 'feishu-message-1' } })
  await ctx.plugin(cognitionOutputPlugin, { runtime: { enabled: true } })
  const output = { cognitionId: 'c', requestId: 'r', output: '一次', outputType: 'text/reply', conversationTurnId: 't', sequence: 1, messageId: 'm', idempotencyKey: 'same-key', continuation: 'done', attentionIds: [], chatId: 'chat' }
  ctx.emit('carapace/cognition-output', output)
  ctx.emit('carapace/cognition-output', output)
  await wait(40)
  check('同一 idempotencyKey 并发只发送一次', sends === 1)
}

// 7-9. Feishu unknown/failed 不续发、不写 conversation-reply；明确 sent 才续发。
for (const mode of ['unknown', 'failed', 'sent']) {
  const ctx = baseContext()
  const bus = new EventBus({ windowSize: 20 }, ctx.logger)
  ctx.provide('eventBus', bus)
  let calls = 0
  let replies = 0
  bus.subscribe({ source: 'carapace', type: 'conversation-reply' }, () => { replies++ })
  ctx.provide('llm', { chat: async () => { calls++; return message('第一条', calls === 1 ? 'continue' : 'done') } })
  ctx.provide('feishu', { sendToChat: async () => {
    if (mode === 'sent') return 'remote-id'
    throw new Error(mode === 'unknown' ? 'network timeout' : 'feishu sendToChat failed: http 400 code 19001 bad request')
  } })
  await ctx.plugin(cognitionOutputPlugin, { runtime: { enabled: true } })
  const core = createCognitionCore(ctx)
  ctx.on('carapace/cognition-request', (req) => core.onCognitionRequest(req))
  core.onCognitionRequest(request(`send-${mode}`, 'feishu:send-status', undefined, undefined, undefined))
  await wait(60)
  if (mode === 'sent') check('明确 sent 后记录 conversation-reply 并续发', replies === 2 && calls === 2)
  else check(`Feishu ${mode} 不写 conversation-reply 且不续发`, replies === 0 && calls === 1)
}

// QQ replies continue only after an acknowledged send.
for (const status of ['sent', 'unknown']) {
  const ctx = baseContext()
  ctx.provide('eventBus', new EventBus())
  ctx.provide('feishu', { sendToChat: async () => { throw new Error('wrong route') } })
  let sends = 0
  let calls = 0
  ctx.provide('qqReplySender', { sendReply: async (session, key) => {
    if (session !== 'qq:123' || key !== 'route-key') throw new Error('wrong QQ route')
    sends++
    return status === 'sent' ? { status: 'sent', ok: true, externalMessageId: '1' } : { status: 'unknown', ok: false, retryable: false }
  } })
  ctx.provide('llm', { chat: async () => { calls++; return message('QQ reply', calls === 1 ? 'continue' : 'done') } })
  await ctx.plugin(cognitionOutputPlugin, { runtime: { enabled: true } })
  const core = createCognitionCore(ctx)
  ctx.on('carapace/cognition-request', req => core.onCognitionRequest(req))
  const req = request(`qq-${status}`, 'qq:123', 'original')
  req.attentions[0].qqReplyKey = 'route-key'
  core.onCognitionRequest(req)
  await wait(80)
  check(`QQ ${status} acknowledgement controls continuation`, sends === (status === 'sent' ? 2 : 1) && calls === (status === 'sent' ? 2 : 1))
}

// 10. continuation 达到最大消息数后停止。
{
  const ctx = baseContext()
  const bus = new EventBus({ windowSize: 30 }, ctx.logger)
  ctx.provide('eventBus', bus)
  ctx.provide('feishu', { sendToChat: async () => undefined })
  let calls = 0
  ctx.provide('llm', { chat: async () => { calls++; return message(`第${calls}条`, 'continue') } })
  await ctx.plugin(cognitionOutputPlugin, { runtime: { enabled: true } })
  const core = createCognitionCore(ctx)
  ctx.on('carapace/cognition-request', (req) => core.onCognitionRequest(req))
  core.onCognitionRequest(request('max-messages', 'dashboard:max', 'dashboard-max'))
  await wait(140)
  check('达到最大消息数后停止', calls === 3)
}

const failed = results.filter((item) => !item.condition)
console.log(`smoke-cognition-reliability: ${results.length - failed.length}/${results.length} PASS`)
if (failed.length) process.exit(1)
