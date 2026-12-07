import assert from 'node:assert/strict'
import { createWeatherAgent, createWebSearchAgent } from '../dist/agents/builtins/public-information.js'
import { InfoAgentRegistry } from '../dist/agents/registry.js'
import { InfoExecutor } from '../dist/agents/executor.js'
import { createPublicInformationAction } from '../dist/plugins/public-information-actions.js'
import { createCampusNoticeSchedule } from '../dist/plugins/campus-notice-schedule.js'

const logger = { info() {}, warn() {} }
const calls = []
const fakeFetch = async (url, options) => {
  calls.push({ url: String(url), options })
  if (String(url).includes('geocoding-api.open-meteo.com')) return Response.json({ results: [{ name: '重庆', latitude: 29.56, longitude: 106.55, country_code: 'CN' }] })
  if (String(url).includes('api.open-meteo.com')) return Response.json({ timezone: 'Asia/Shanghai', daily: { time: ['2026-11-19', '2026-11-20'], weather_code: [1, 3], temperature_2m_max: [20, 18], temperature_2m_min: [12, 10], precipitation_probability_max: [5, 40] } })
  return Response.json({ organic: [{ title: 'TypeScript', link: 'https://example.com/ts', snippet: 'A result' }, { title: 'bad', link: 'javascript:alert(1)' }] })
}
const registry = new InfoAgentRegistry()
registry.register(createWeatherAgent(fakeFetch))
registry.register(createWebSearchAgent('secret', fakeFetch))
const executor = new InfoExecutor(logger)
const execution = (action, args) => ({ action, arguments: args, reason: '', actionExecutionId: 'a', conversationId: 'carapace-main', channelSessionId: 'qq:1', decisionId: 'd', attentionId: 'i', ruleId: 'test', priority: 'normal', decidedAt: Date.now() })
const weather = createPublicInformationAction('weather.forecast', registry, executor, {}, logger)
const result = await weather.execute(execution('weather.forecast', { city: '重庆', days: 2, countryCode: 'CN' }))
assert.equal(result.success, true)
assert.equal(result.data.values.result.days[1].maxC, 18)
assert.equal(result.data.values.sourceTrust, 'untrusted_external_web_content')
assert.equal(new URL(calls[0].url).searchParams.get('countryCode'), 'CN')
assert.equal((await weather.execute(execution('weather.forecast', { city: '重庆', days: 8 }))).error, 'BAD_INPUT')
const search = createPublicInformationAction('web.search', registry, executor, {}, logger)
const found = await search.execute(execution('web.search', { query: 'TypeScript 最佳实践' }))
assert.equal(found.success, true)
assert.equal(found.data.values.result.results.length, 1)
assert.equal(found.data.values.result.results[0].url, 'https://example.com/ts')
assert.equal(calls[2].options.headers['X-API-KEY'], 'secret')
assert.equal((await search.execute(execution('web.search', { query: '' }))).error, 'BAD_INPUT')
let runs = 0
const campusRegistry = new InfoAgentRegistry()
campusRegistry.register({ meta: { name: 'campus.notices', description: 'test' }, execute: async () => { runs++; return { ok: true, data: {}, source: 'test', tookMs: 1 } } })
const schedule = createCampusNoticeSchedule(campusRegistry, executor, {}, logger)
await schedule(Date.parse('2026-11-19T23:59:59Z'))
assert.equal(runs, 0)
await schedule(Date.parse('2026-11-20T00:00:00Z'))
await schedule(Date.parse('2026-11-20T00:30:00Z'))
assert.equal(runs, 1)
await schedule(Date.parse('2026-11-21T00:00:00Z'))
assert.equal(runs, 2)
let releaseFirst
let serialRuns = 0
const serialAgent = {
  meta: { name: 'serial-test', description: 'test', isConcurrencySafe: false, timeoutMs: 25 },
  execute: async () => {
    serialRuns++
    if (serialRuns === 1) await new Promise(resolve => { releaseFirst = resolve })
    return { ok: true, data: {}, source: 'test', tookMs: 1 }
  },
}
const first = executor.execute(serialAgent, { input: {}, sessionId: 'test' }, { store: {}, logger })
const second = executor.execute(serialAgent, { input: {}, sessionId: 'test' }, { store: {}, logger })
assert.equal((await first).error.code, 'TIMEOUT')
assert.equal((await second).error.code, 'TIMEOUT')
releaseFirst()
await new Promise(resolve => setTimeout(resolve, 10))
assert.equal(serialRuns, 1, 'a timed-out queued operation must not start later')
const throwingAgent = { meta: { name: 'throws', description: 'test' }, execute() { throw new Error('failed synchronously') } }
assert.equal((await executor.execute(throwingAgent, { input: {}, sessionId: 'test' }, { store: {}, logger })).error.code, 'EXEC_ERROR')
const preCancelled = new AbortController()
preCancelled.abort()
let cancelledRuns = 0
const cancellableAgent = { meta: { name: 'cancel-test', description: 'test', timeoutMs: 500 }, execute: async (_req, deps) => {
  cancelledRuns++
  return new Promise(resolve => deps.signal.addEventListener('abort', () => resolve({ ok: true, data: {}, source: 'test', tookMs: 1 }), { once: true }))
} }
assert.equal((await executor.execute(cancellableAgent, { input: {}, sessionId: 'test' }, { logger, signal: preCancelled.signal })).error.code, 'CANCELLED')
assert.equal(cancelledRuns, 0)
const cancelling = new AbortController()
const pendingCancel = executor.execute(cancellableAgent, { input: {}, sessionId: 'test' }, { logger, signal: cancelling.signal })
cancelling.abort()
assert.equal((await pendingCancel).error.code, 'CANCELLED')
assert.equal(cancelledRuns, 1)
let releaseQueue
let queuedRuns = 0
const queuedAgent = { meta: { name: 'cancel-queue', description: 'test', timeoutMs: 500, isConcurrencySafe: false }, execute: async () => {
  queuedRuns++
  if (queuedRuns === 1) await new Promise(resolve => { releaseQueue = resolve })
  return { ok: true, data: {}, source: 'test', tookMs: 1 }
} }
const firstQueued = executor.execute(queuedAgent, { input: {}, sessionId: 'test' }, { logger })
const queuedAbort = new AbortController()
const secondQueued = executor.execute(queuedAgent, { input: {}, sessionId: 'test' }, { logger, signal: queuedAbort.signal })
queuedAbort.abort()
assert.equal((await secondQueued).error.code, 'CANCELLED')
releaseQueue()
assert.equal((await firstQueued).ok, true)
await new Promise(resolve => setImmediate(resolve))
assert.equal(queuedRuns, 1, 'a cancelled queued operation must not start')
console.log('PASS weather, search, daily campus scheduling and executor timeout/cancellation handling')
