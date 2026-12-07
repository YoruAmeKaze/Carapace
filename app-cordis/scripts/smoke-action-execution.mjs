import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createActionExecutor, createQQFileDownloadHandler } from '../dist/services/action.js'
import { isQQFileDownloadAuthorized } from '../dist/plugins/action-executor.js'
import { trustChannelMessage, trustQQEnvelope } from '../dist/services/channelIdentity.js'

const execution = (action, overrides = {}) => ({
  actionExecutionId: `ax-${action}`,
  action,
  arguments: {},
  reason: '{}',
  conversationId: 'carapace-main',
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
check('追踪字段由执行上下文传播', noop.conversationId === 'carapace-main' && noop.taskId === 'task-smoke' && noop.cognitionId === 'cog-smoke')

const deferred = await executor.executeAction(execution('defer', { reason: '等待用户空闲' }))
check('defer 产生 ActionResult', deferred.success && deferred.action === 'defer')
check('DeferredStore 保存 execution', executor.deferredStore.get(deferred.metadata?.pendingId)?.execution.action === 'defer')

const duplicate = await executor.executeAction(execution('unknown.action'))
check('未知 Action 失败且保留追踪', !duplicate.success && duplicate.actionExecutionId === 'ax-unknown.action')
check('相同执行上下文字段完整', duplicate.requestId === 'req-smoke' && duplicate.generation === 1)

const oldOwner = process.env.CARAPACE_IM_QQ_USER_ID
process.env.CARAPACE_IM_QQ_USER_ID = '1'
const attachmentUrl = 'https://multimedia.nt.qq.com/download/example'
const qqEvent = { source: 'im.qq', type: 'im.message.received', sessionId: 'qq:123', data: { envelope: { direction: 'in', senderId: '1', conversationId: '123', messageId: 'm', content: '请帮我下载这个文件', metadata: { attachments: [{ kind: 'file', ref: attachmentUrl }] } } } }
check('QQ 文件拒绝未经认证的信封', !isQQFileDownloadAuthorized(qqEvent, 'qq:123', attachmentUrl))
trustQQEnvelope(qqEvent.data.envelope)
check('QQ 文件明确请求与附件匹配', isQQFileDownloadAuthorized(qqEvent, 'qq:123', attachmentUrl))
check('QQ 文件不接受跨会话或其他附件', !isQQFileDownloadAuthorized(qqEvent, 'qq:456', attachmentUrl) && !isQQFileDownloadAuthorized(qqEvent, 'qq:123', `${attachmentUrl}2`))
const makeTrustedQQEvent = (content, senderId = '1') => {
  const event = { ...qqEvent, data: { envelope: { ...qqEvent.data.envelope, senderId, content } } }
  trustQQEnvelope(event.data.envelope)
  return event
}
check('QQ 文件不接受否定或无下载请求', !isQQFileDownloadAuthorized(makeTrustedQQEvent('不要下载这个文件'), 'qq:123', attachmentUrl) && !isQQFileDownloadAuthorized(makeTrustedQQEvent('下载这个文件，不要下载它'), 'qq:123', attachmentUrl) && !isQQFileDownloadAuthorized(makeTrustedQQEvent('这是什么文件'), 'qq:123', attachmentUrl))
check('QQ 文件只接受配置的用户', !isQQFileDownloadAuthorized(makeTrustedQQEvent('请下载这个文件', '2'), 'qq:123', attachmentUrl))
check('QQ 文件不接受转述、取消或说明文字', ['下载这个文件之前先问我', '下载这个文件是不安全的', '下载这个文件但稍后取消', '保存这个附件，不要现在保存', 'save the file unless I say not to'].every(text => !isQQFileDownloadAuthorized(makeTrustedQQEvent(text), 'qq:123', attachmentUrl)))
const multiple = makeTrustedQQEvent('下载这个文件')
multiple.data.envelope = { ...multiple.data.envelope, metadata: { attachments: [{ kind: 'file', ref: attachmentUrl }, { kind: 'file', ref: `${attachmentUrl}2` }] } }
trustQQEnvelope(multiple.data.envelope)
check('QQ 文件不接受多附件歧义', !isQQFileDownloadAuthorized(multiple, 'qq:123', attachmentUrl))
const stale = makeTrustedQQEvent('下载这个文件')
trustChannelMessage(stale.data.envelope, { senderId: '1', sessionId: 'qq:123', messageId: 'm', text: '下载这个文件', receivedAt: Date.now() - 60_001, attachments: [{ kind: 'file', ref: attachmentUrl }] })
check('QQ 文件不接受过期消息', !isQQFileDownloadAuthorized(stale, 'qq:123', attachmentUrl))
if (oldOwner === undefined) delete process.env.CARAPACE_IM_QQ_USER_ID
else process.env.CARAPACE_IM_QQ_USER_ID = oldOwner
const fileHandler = createQQFileDownloadHandler({ downloadRoot: '.', authorize: () => false })
const fileRequest = execution('qq.file.download', { reason: JSON.stringify({ url: attachmentUrl }), channelSessionId: 'qq:123' })
check('QQ 文件未授权时不发起下载', !(await fileHandler.execute(fileRequest)).success)
check('QQ 文件拒绝内网 URL', !(await fileHandler.execute({ ...fileRequest, reason: JSON.stringify({ url: 'http://127.0.0.1/private' }) })).success)

const root = await mkdtemp(join(tmpdir(), 'carapace-qq-download-'))
const originalFetch = globalThis.fetch
try {
  globalThis.fetch = async () => new Response('safe content')
  const allowed = createQQFileDownloadHandler({ downloadRoot: root, maxBytes: 100, authorize: () => true })
  const saved = await allowed.execute({ ...fileRequest, arguments: { url: attachmentUrl, fileName: 'sample.txt' } })
  check('QQ 文件接受结构化参数并按内容落盘', saved.success && await readFile(join(root, 'sample.txt'), 'utf8') === 'safe content')
  globalThis.fetch = async () => new Response('new content')
  const secondSave = await allowed.execute({ ...fileRequest, arguments: { url: attachmentUrl, fileName: 'sample.txt' } })
  const actual = secondSave.data?.values ?? secondSave.metadata
  check('QQ 重名下载不覆盖并返回实际文件名', secondSave.success && actual?.fileName !== 'sample.txt' && await readFile(join(root, actual.fileName), 'utf8') === 'new content' && await readFile(join(root, 'sample.txt'), 'utf8') === 'safe content')
  check('QQ 文件参数类型错误时返回失败', !(await allowed.execute({ ...fileRequest, arguments: { url: attachmentUrl, fileName: 42 } })).success)
  globalThis.fetch = async () => new Response('too large')
  const limited = createQQFileDownloadHandler({ downloadRoot: root, maxBytes: 3, authorize: () => true })
  check('QQ 文件超过限制时拒绝保存', !(await limited.execute(fileRequest)).success)
} finally { globalThis.fetch = originalFetch }

if (checks.every(Boolean)) console.log(`smoke-action-execution: ${checks.length}/${checks.length} PASS`)
else process.exitCode = 1
