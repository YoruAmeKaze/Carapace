import { Context } from '@deepseek-ai/cordis'
import { createCognitionCore } from '../dist/services/cognition-core.js'
import { getInitialState } from '../dist/services/worldState.js'
import { createTaskStateService } from '../dist/services/taskState.js'

const results = []
function check(name, condition) {
  results.push({ name, condition })
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}`)
}

function request(id) {
  return {
    id,
    trigger: 'conversation test',
    createdAt: Date.now(),
    attentions: [{
      id: `attention-${id}`,
      ruleId: 'test',
      priority: 'normal',
      reason: '请回答测试问题',
      action: 'no_action',
      eventId: `event-${id}`,
      source: 'dashboard',
      dashboardMessageId: `dashboard-${id}`,
      stateSnapshot: getInitialState(Date.now()),
      evaluatedAt: Date.now(),
    }],
  }
}

async function run(name, responses) {
  const ctx = new Context()
  ctx.logger.exporter({ colors: 0, levels: { default: 3 }, export() {} })
  let calls = 0
  const outputs = []
  ctx.provide('llm', { chat: async () => responses[Math.min(calls++, responses.length - 1)] })
  ctx.on('orca/cognition-output', (output) => outputs.push(output))
  createCognitionCore(ctx).onCognitionRequest(request(name))
  await new Promise((resolve) => setTimeout(resolve, 40))
  return { calls, output: outputs[0] }
}

for (const next of ['done', 'continue', 'wait']) {
  const result = await run(`message-${next}`, [JSON.stringify({ type: 'message', text: '完整回答', next })])
  check(`CognitionCore 生成一条 ${next} 消息`, result.output?.output === '完整回答' && result.output?.continuation === next)
  check(`${next} 消息默认 sequence=1`, result.output?.sequence === 1)
  check(`${next} 消息包含 Runtime 幂等字段`, typeof result.output?.conversationTurnId === 'string' && typeof result.output?.idempotencyKey === 'string')
}

const action = await run('action', [JSON.stringify({ action: 'location.current', reason: '{}' })])
check('Action 输出仍为 action 类型', action.output?.outputType === 'action')
check('Action 输出保留 actionIntent', action.output?.actionIntent?.action === 'location.current')

const malformed = await run('malformed', ['/act:location.current', '/act:location.current', '/act:location.current'])
check('格式错误不执行 Action', malformed.output?.outputType === 'text/reply' && !malformed.output?.actionIntent)
check('格式重试次数有限', malformed.calls <= 5)

{
  const ctx = new Context()
  ctx.logger.exporter({ colors: 0, levels: { default: 0 }, export() {} })
  const tasks = createTaskStateService(1)
  const task = tasks.create('orca-main', 'test')
  tasks.recordAction(task.taskId, 'first', {}, true)
  ctx.provide('taskState', tasks)
  ctx.provide('llm', { chat: async () => JSON.stringify({ action: 'location.current', reason: 'continue' }) })
  const outputs = []
  ctx.on('orca/cognition-output', output => outputs.push(output))
  const input = request('budget')
  input.taskId = task.taskId
  input.conversationId = 'orca-main'
  input.attentions[0].ruleId = 'internal-action-result'
  createCognitionCore(ctx).onCognitionRequest(input)
  await new Promise(resolve => setTimeout(resolve, 40))
  check('动作预算耗尽后阻止后续 Action', outputs[0]?.actionIntent?.action === 'silent' && outputs[0]?.actionIntent?.reason === 'task-continuation-budget-exhausted')
}

const failed = results.filter((item) => !item.condition)
console.log(`smoke-cognition-conversation: ${results.length - failed.length}/${results.length} PASS`)
if (failed.length) process.exit(1)
