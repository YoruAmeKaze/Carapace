import { Context } from '@deepseek-ai/cordis'
import { createCognitionCore } from '../dist/services/cognition-core.js'
import { getInitialState } from '../dist/services/worldState.js'
import { createTaskStateService } from '../dist/services/taskState.js'

const results = []
function check(name, condition, detail = '') {
  results.push({ name, condition })
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`)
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
  ctx.on('carapace/cognition-output', (output) => outputs.push(output))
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
  const task = tasks.create('carapace-main', 'test')
  tasks.recordAction(task.taskId, 'first', {}, true)
  ctx.provide('taskState', tasks)
  ctx.provide('actionExecutor', { registry: { list: () => [{ action: 'test.query', llmDescription: 'test', parameters: { type: 'object', properties: {}, additionalProperties: false } }] } })
  let controlOnly = false
  const toolsSeen = []
  ctx.provide('llm', { chat: async (_messages, options) => {
    toolsSeen.push(options.tools.map(tool => tool.function.name))
    if (toolsSeen.length === 1) return { content: null, toolCalls: [{ id: 'over-budget', type: 'function', function: { name: options.tools.find(tool => tool.function.name.startsWith('carapace_action_')).function.name, arguments: '{}' } }], toolCallMode: 'enabled' }
    controlOnly = options.tools.every(tool => tool.function.name === 'carapace_control_send_reply' || tool.function.name === 'carapace_control_no_action')
    return { content: null, toolCalls: [{ id: 'reply', type: 'function', function: { name: 'carapace_control_send_reply', arguments: JSON.stringify({ text: '已达到本轮操作上限，暂未查询门店。', next: 'done' }) } }], toolCallMode: 'enabled' }
  } })
  const outputs = []
  ctx.on('carapace/cognition-output', output => outputs.push(output))
  const input = request('budget')
  input.taskId = task.taskId
  input.conversationId = 'carapace-main'
  input.attentions[0].ruleId = 'internal-action-result'
  createCognitionCore(ctx).onCognitionRequest(input)
  await new Promise(resolve => setTimeout(resolve, 100))
  check('预算耗尽后不执行工具，并允许模型返回说明消息', toolsSeen.length === 2 && controlOnly && outputs[0]?.outputType === 'text/reply' && outputs[0]?.output.includes('已达到本轮操作上限'), JSON.stringify({ toolsSeen, controlOnly, output: outputs[0]?.output, outputType: outputs[0]?.outputType }))
}

{
  const ctx = new Context()
  ctx.logger.exporter({ colors: 0, levels: { default: 0 }, export() {} })
  const toolsSeen = []
  const actionNames = []
  let call = 0
  ctx.provide('actionExecutor', { registry: { list: () => [{ action: 'luckin.coffee.queryShopList', llmDescription: '查询附近门店', parameters: { type: 'object', properties: {}, additionalProperties: false } }] } })
  ctx.provide('llm', { chat: async (_messages, options) => {
    toolsSeen.push(options.tools.map(tool => tool.function.name))
    const actionTool = options.tools.find(tool => tool.function.name.startsWith('carapace_action_'))
    if (actionTool) {
      actionNames.push(actionTool.function.name)
      return { content: null, toolCalls: [{ id: `luckin-${call++}`, type: 'function', function: { name: actionTool.function.name, arguments: '{}' } }], toolCallMode: 'enabled' }
    }
    return { content: null, toolCalls: [{ id: 'reply-loop', type: 'function', function: { name: 'carapace_control_send_reply', arguments: JSON.stringify({ text: '门店查询反复返回相同结果，我先停在这里。', next: 'done' }) } }], toolCallMode: 'enabled' }
  } })
  const outputs = []
  ctx.on('carapace/cognition-output', output => outputs.push(output))
  const core = createCognitionCore(ctx)
  for (let index = 0; index < 16; index++) {
    const input = request(`luckin-loop-${index}`)
    input.sessionId = 'bounded-loop-test'
    input.attentions[0].ruleId = 'internal-action-result'
    input.attentions[0].reason = 'Action=luckin.coffee.queryShopList success=true'
    core.onCognitionRequest(input)
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  const lastTools = toolsSeen.at(-1) ?? []
  const controlOnly = lastTools.length === 2 && lastTools.every(name => name === 'carapace_control_send_reply' || name === 'carapace_control_no_action')
  check('重复 Luckin Action 达到 15 轮后停止并允许模型回复', toolsSeen.length === 16 && actionNames.length === 15 && controlOnly && outputs.at(-1)?.outputType === 'text/reply' && outputs.at(-1)?.output.includes('先停在这里'), JSON.stringify({ calls: toolsSeen.length, executedDecisions: actionNames.length, lastTools, output: outputs.at(-1)?.output }))
}
const failed = results.filter((item) => !item.condition)
console.log(`smoke-cognition-conversation: ${results.length - failed.length}/${results.length} PASS`)
if (failed.length) process.exit(1)
