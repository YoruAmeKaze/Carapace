import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { DefaultStdioMcpClientManager } from '../dist/services/stdioMcpClientManager.js'
import { JsonlInfoRecordStore } from '../dist/agents/store.js'
import { InfoAgentRegistry } from '../dist/agents/registry.js'
import { InfoExecutor } from '../dist/agents/executor.js'
import { createCampusNoticesAgent } from '../dist/plugins/info-agents-campus.js'
import { campusNoticesActionPlugin } from '../dist/plugins/campus-notices-action.js'
import { createActionExecutor } from '../dist/services/action.js'
import { cognitionOutputPlugin } from '../dist/plugins/cognition-output-plugin.js'
import { createSkillCatalog } from '../dist/services/skillCatalog.js'

const ctx = new Context()
ctx.logger.exporter({ colors: 0, levels: { default: 3 }, export() {} })
const manager = new DefaultStdioMcpClientManager()
manager.load({ campus: { command: process.execPath, args: ['scripts/fixtures/stdio-mcp-server.mjs'], heartbeatIntervalMs: 0 } })
try {
  await manager.startAll()
  assert.equal(manager.getClient('campus').status, 'ready')
  const store = new JsonlInfoRecordStore(await mkdtemp(join(tmpdir(), 'carapace-campus-action-')))
  const registry = new InfoAgentRegistry()
  registry.register(createCampusNoticesAgent(manager, store))
  const actionExecutor = createActionExecutor()
  ctx.provide('infoAgents', registry)
  ctx.provide('infoExecutor', new InfoExecutor(ctx.logger))
  ctx.provide('infoStore', store)
  ctx.provide('stdioMcp', manager)
  ctx.provide('actionExecutor', actionExecutor)
  await ctx.plugin(campusNoticesActionPlugin)
  ctx.provide('skillCatalog', createSkillCatalog(() => actionExecutor.registry.list()))
  assert.ok(ctx.skillCatalog.list().some(item => item.actions.includes('campus.notices')))
  ctx.provide('feishu', { sendToChat: async () => undefined })
  await ctx.plugin(cognitionOutputPlugin, { runtime: { enabled: true } })
  const results = []
  ctx.on('carapace/action-result', result => results.push(result))
  const emit = (id, argumentsValue) => ctx.emit('carapace/cognition-output', { cognitionId: id, requestId: id, conversationId: 'carapace-main', outputType: 'action', output: '', messageId: id, attentionIds: ['a'], channelSessionId: 'dashboard:test', actionIntent: { action: 'campus.notices', reason: '{}', arguments: argumentsValue } })
  emit('success', { includeContent: true })
  for (let n = 0; n < 100 && results.length < 1; n++) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(results[0]?.success, true)
  assert.equal(results[0].data.values.campusNotices.notices[0].content, 'Example body')
  assert.equal(results[0].channelSessionId, 'dashboard:test')
  emit('bad', { limit: 99 })
  for (let n = 0; n < 100 && results.length < 2; n++) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(results[1]?.success, false)
  assert.equal(results[1].error, 'BAD_INPUT')
  await manager.stopAll()
  emit('offline', {})
  for (let n = 0; n < 100 && results.length < 3; n++) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(results[2]?.success, false)
  assert.equal(results[2].error, 'MCP_NOT_READY')
  console.log('Campus action chain passed: MCP, InfoAgent, ActionExecutor, cognition output, failure and channel correlation')
} finally { await manager.stopAll() }
