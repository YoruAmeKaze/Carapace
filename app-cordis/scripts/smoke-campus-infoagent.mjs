import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCampusNoticesAgent } from '../dist/plugins/info-agents-campus.js'
import { JsonlInfoRecordStore } from '../dist/agents/store.js'
import { InfoAgentRegistry } from '../dist/agents/registry.js'
import { InfoExecutor } from '../dist/agents/executor.js'
const dir = await mkdtemp(join(tmpdir(), 'carapace-campus-test-'))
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
  let resolveFetch
  let fetchCalls = 0
  const delayedManager = { callTool() { fetchCalls++; return new Promise(resolve => { resolveFetch = resolve }) } }
  const saved = []
  const memoryStore = { async query() { return [] }, async append(record) { saved.push(record) } }
  const delayedAgent = createCampusNoticesAgent(delayedManager, memoryStore)
  const preCancelled = new AbortController()
  preCancelled.abort()
  assert.equal((await delayedAgent.execute({ input: {}, sessionId: 'test' }, { logger, signal: preCancelled.signal })).error.code, 'CANCELLED')
  assert.equal(fetchCalls, 0)
  const timedAgent = { ...delayedAgent, meta: { ...delayedAgent.meta, timeoutMs: 15 } }
  const timed = await exec.execute(timedAgent, { input: {}, sessionId: 'test' }, { logger })
  assert.equal(timed.error.code, 'TIMEOUT')
  resolveFetch({ ok: true, content: [{ type: 'text', text: JSON.stringify(data) }] })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(saved.length, 0, 'a response received after timeout must not be persisted')

  const controller = new AbortController()
  let resolveAppend
  const twoNotices = { ...data, notices: [...data.notices, { title: 'Second', url: 'https://jw.cqupt.edu.cn/info/2.htm', publishedAt: null }] }
  const immediateManager = { async callTool() { return { ok: true, content: [{ type: 'text', text: JSON.stringify(twoNotices) }] } } }
  const partialStore = { async query() { return [] }, async append(record) { saved.push(record); await new Promise(resolve => { resolveAppend = resolve }) } }
  const partialAgent = createCampusNoticesAgent(immediateManager, partialStore)
  const partial = partialAgent.execute({ input: {}, sessionId: 'test' }, { logger, signal: controller.signal })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(saved.length, 1)
  controller.abort()
  resolveAppend()
  assert.equal((await partial).error.code, 'CANCELLED')
  assert.equal(saved.length, 1, 'cancellation must prevent subsequent writes')
  console.log('campus smoke passed: registration, persistence, deduplication, failures and cancellation')
} finally {}
