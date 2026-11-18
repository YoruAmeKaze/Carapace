import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCampusNoticesAgent } from '../dist/plugins/info-agents-campus.js'
import { JsonlInfoRecordStore } from '../dist/agents/store.js'
import { InfoAgentRegistry } from '../dist/agents/registry.js'
import { InfoExecutor } from '../dist/agents/executor.js'
const dir = await mkdtemp(join(tmpdir(), 'orca-campus-test-'))
const logger = { info() {}, warn() {} }
const store = new JsonlInfoRecordStore(dir)
const data = { sourceId: 'cqupt-jwc', fetchedAt: new Date().toISOString(), notices: [{ title: 'Notice', url: 'https://jw.cqupt.edu.cn/info/1.htm', publishedAt: null }] }
let failed = false
const manager = { async callTool(_server, req) {
  if (failed) return { ok: false, error: { code: 'TOOL_ERROR', message: '{"code":"NOTICE_FETCH_FAILED"}' } }
  const notices = data.notices.map(n => req.arguments.includeContent ? { ...n, content: 'Body', contentStatus: 'success' } : n)
  return { ok: true, content: [{ type: 'text', text: JSON.stringify({ ...data, notices }) }] }
} }
try {
  const registry = new InfoAgentRegistry()
  const agent = createCampusNoticesAgent(manager, store)
  registry.register(agent)
  assert.equal(registry.get('campus.notices'), agent)
  const exec = new InfoExecutor(logger)
  const invoke = (input = {}) => exec.execute(agent, { input, sessionId: 'test' }, { logger, store })
  assert.equal((await invoke()).ok, true)
  assert.equal((await store.query({ namespaces: ['campus'] })).length, 1)
  assert.ok((await Promise.all([invoke(), invoke(), invoke()])).every(result => result.ok))
  assert.equal((await store.query({ namespaces: ['campus'] })).length, 1)
  assert.equal((await invoke({ includeContent: true })).ok, true)
  const records = await store.query({ namespaces: ['campus'] })
  assert.equal(records.length, 1)
  assert.equal(records[0].payload.content, 'Body')
  assert.equal((await invoke({ limit: 11 })).error.code, 'BAD_INPUT')
  await store.append({ id: 'old-notice', namespace: 'campus', type: 'notice', ts: Date.now() - 31 * 86400000, source: 'cqupt-jwc', ttlDays: 30, payload: { url: 'https://jw.cqupt.edu.cn/old' } })
  assert.ok(await store.pruneExpired() >= 1)
  assert.ok(!(await store.query({ namespaces: ['campus'] })).some(record => record.id === 'old-notice'))
  failed = true
  const error = await invoke()
  assert.equal(error.ok, false)
  assert.equal(error.error.retryable, true)
  console.log('campus smoke passed: registration, pull, validation, persistence, deduplication, detail, concurrency, failure')
} finally {}
