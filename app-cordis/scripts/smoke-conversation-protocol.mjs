import { parseConversationDecision } from '../dist/types/conversation.js'

const results = []
function check(name, condition) {
  results.push({ name, condition })
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}`)
}

for (const next of ['done', 'continue', 'wait']) {
  const result = parseConversationDecision(JSON.stringify({ type: 'message', text: 'hello', next, ignored: true }))
  check(`合法 message + ${next}`, result.ok && result.value.text === 'hello' && result.value.next === next)
}

const empty = parseConversationDecision(JSON.stringify({ type: 'message', text: '  ', next: 'done' }))
check('text 为空', !empty.ok && empty.error.includes('text'))

const invalidNext = parseConversationDecision(JSON.stringify({ type: 'message', text: 'hello', next: 'later' }))
check('next 非法', !invalidNext.ok && invalidNext.error.includes('next'))

const invalidJson = parseConversationDecision('{"type":"message"')
check('JSON 无法解析', !invalidJson.ok && invalidJson.error.includes('JSON'))

const action = parseConversationDecision(JSON.stringify({ action: 'location.current', reason: '{}' }))
check('Action JSON 不被普通聊天协议接受', !action.ok && action.error.includes('type'))

const failed = results.filter((item) => !item.condition)
console.log(`smoke-conversation-protocol: ${results.length - failed.length}/${results.length} PASS`)
if (failed.length) process.exit(1)
