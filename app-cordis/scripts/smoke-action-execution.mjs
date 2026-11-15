import { createActionExecutor } from '../dist/services/action.js'

const execution = (action, overrides = {}) => ({
  actionExecutionId: `ax-${action}`,
  action,
  arguments: {},
  reason: '{}',
  conversationId: 'orca-main',
  taskId: 'task-smoke',
  cognitionId: 'cog-smoke',
  requestId: 'req-smoke',
  generation: 1,
  decisionId: `ax-${action}`,
  attentionId: 'att-smoke',
  ruleId: 'smoke',
  priority: 'normal',
  decidedAt: Date.now(),
  ...overrides,
})

const executor = createActionExecutor()
const checks = []
const check = (name, ok) => { checks.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`) }

const noop = await executor.executeAction(execution('no_action'))
check('ActionExecution 直接进入 ActionExecutor', noop.success && noop.actionExecutionId === 'ax-no_action')
check('追踪字段由执行上下文传播', noop.conversationId === 'orca-main' && noop.taskId === 'task-smoke' && noop.cognitionId === 'cog-smoke')

const deferred = await executor.executeAction(execution('defer', { reason: '等待用户空闲' }))
check('defer 产生 ActionResult', deferred.success && deferred.action === 'defer')
check('DeferredStore 保存 execution', executor.deferredStore.get(deferred.metadata?.pendingId)?.execution.action === 'defer')

const duplicate = await executor.executeAction(execution('unknown.action'))
check('未知 Action 失败且保留追踪', !duplicate.success && duplicate.actionExecutionId === 'ax-unknown.action')
check('相同执行上下文字段完整', duplicate.requestId === 'req-smoke' && duplicate.generation === 1)

if (checks.every(Boolean)) console.log(`smoke-action-execution: ${checks.length}/${checks.length} PASS`)
else process.exitCode = 1
