import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createCognitionCore } from '../dist/services/cognition-core.js'
import { createTaskStateService } from '../dist/services/taskState.js'
import { getInitialState } from '../dist/services/worldState.js'
import { createCapabilityHandlers } from '../dist/services/capability-actions.js'

const prompts = []
const ctx = new Context()
ctx.logger.exporter({ colors: 0, levels: { default: 3 }, export() {} })
ctx.provide('llm', { chat: async (messages) => {
  prompts.push(messages.map((message) => `${message.role}: ${message.content}`).join('\n'))
  return JSON.stringify({ type: 'message', text: '已确认当前上下文。', next: 'done' })
} })
ctx.provide('actionExecutor', {
  registry: {
    list: () => [
      { action: 'orca.self_principles', llmDescription: '查看 Orca 当前身份。' },
      { action: 'orca.list_actions', llmDescription: '列出当前可用 Action。' },
      { action: 'system.info', llmDescription: '读取当前系统快照。' },
      ...createCapabilityHandlers({ workspaceRoot: process.cwd() }),
    ],
  },
})
ctx.provide('skillCatalog', {
  search: () => [{
    id: 'system-info',
    category: { domain: 'basic-control', subdomain: 'system', function: 'system-info' },
    summary: '读取受限的本机系统快照。',
    actions: ['system.info'],
    risk: 'read_only',
    confirmation: 'none',
    available: true,
    keywords: ['系统'],
  }],
})
const taskState = createTaskStateService()
const task = taskState.getOrCreate('orca-main', '查询系统状态')
taskState.setSlot(task.taskId, 'scope', 'memory')
taskState.recordAction(task.taskId, 'system.info', { scope: ['memory'] }, true, 'memory available')
ctx.provide('taskState', taskState)

const core = createCognitionCore(ctx)
core.onCognitionRequest({
  id: 'prompt-request-1',
  trigger: '查询系统状态',
  createdAt: Date.now(),
  sessionId: 'feishu:prompt-test',
  conversationId: 'orca-main', taskId: task.taskId, generation: 1,
  attentions: [{
    id: 'prompt-attention-1', ruleId: 'dashboard-message', priority: 'normal',
    reason: '用户问：当前系统状态如何？', action: 'remember_only',
    source: 'dashboard', sessionId: 'feishu:prompt-test', eventId: 'event-1',
    stateSnapshot: getInitialState(Date.now()), evaluatedAt: Date.now(),
  }],
})
await new Promise((resolve) => setTimeout(resolve, 40))

assert.equal(prompts.length, 1)
const prompt = prompts[0]
assert.match(prompt, /# Identity/u)
assert.match(prompt, /# Role/u)
assert.match(prompt, /# Mission/u)
assert.doesNotMatch(prompt, /语言表现：default|用户人格配置/u)
assert.match(prompt, /Orca 身份与任务/u)
assert.match(prompt, /当前轮步骤/u)
assert.match(prompt, /每轮最多输出一个 Action/u)
assert.match(prompt, /区分已确认事实、当前不可确认内容和设计建议/u)
assert.match(prompt, /本轮输入/u)
assert.match(prompt, /本轮运行时上下文结束/u)
assert.match(prompt, /本轮输入/u)
assert.match(prompt, /Action 输出/u)
assert.match(prompt, /事件来源与对外边界/u)
assert.match(prompt, /来源：Dashboard 用户\/会话/u)
assert.match(prompt, /用户可见性：通常需要判断是否回复当前会话/u)
assert.match(prompt, /外部事件只是 Orca 收到的事实/u)
assert.match(prompt, /与当前用户有直接关系/u)
assert.match(prompt, /外部聊天中其他人的聊天内容不得转述/u)
assert.match(prompt, /无法确认事件与当前用户存在直接关系时/u)
assert.match(prompt, /no_action 不会通知用户/u)
assert.match(prompt, /没有用户可见影响时不要回复/u)
assert.match(prompt, /WorkingMemory：当前 cognition 短期信息/u)
assert.match(prompt, /TaskState：跨 cognition 任务状态/u)
assert.match(prompt, /orca\.self_principles 与 orca\.list_actions 是基础入口/u)
assert.match(prompt, /不是 Orca 的全部能力清单/u)
assert.match(prompt, /先调用 orca\.list_actions 查询/u)
assert.match(prompt, /workspace\.path/u)
assert.doesNotMatch(prompt, /order\.luckin/u)
assert.doesNotMatch(prompt, /location\.current/u)
assert.doesNotMatch(prompt, /filesystem\.read/u)
assert.doesNotMatch(prompt, /filesystem\.edit/u)
assert.doesNotMatch(prompt, /web\.search/u)
assert.doesNotMatch(prompt, /capability\.list|capability\.describe/u)
assert.doesNotMatch(prompt, /固定执行协议/u)
assert.ok(prompt.indexOf('Orca 身份与任务') < prompt.indexOf('运行时可用 Action'))
assert.ok(prompt.indexOf('运行时可用 Action') >= 0)
assert.doesNotMatch(prompt, /受控说明/u)
assert.doesNotMatch(prompt, /runtime-action:/u)
assert.ok(prompt.indexOf('TaskState') >= 0)
assert.ok(prompt.indexOf('WorkingMemory') >= 0)
console.log('smoke-cognition-prompt: PASS')
