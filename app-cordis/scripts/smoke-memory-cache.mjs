/**
 * Phase 6.B MemoryCache smoke tests.
 * Run: npm run smoke:memory-cache
 */
import { createContextAssembler } from '../dist/services/contextAssembler.js'
import { createMemoryUsageTracker } from '../dist/services/memoryUsageTracker.js'

const results = []
function check(name, condition, detail = '') {
  results.push(!!condition)
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? ` (${detail})` : ''}`)
}

const worldState = {
  user: { status: 'awake', lastSeenAt: 1, doNotDisturb: false },
  device: { isLocked: false, powerMode: 'plugged', network: 'online' },
  time: { timeOfDay: 'afternoon', dayOfWeek: 'Wed', isWorkday: true, isWeekend: false },
  extensions: {}, lastUpdated: 1,
}
const fact = (id, overrides = {}) => ({
  id, type: 'preference', subject: 'alice', value: id, confidence: 0.9,
  source: 'user-explicit', state: 'active', representativeEvidenceIds: [],
  evidenceCount: 1, createdAt: 1, updatedAt: 1, createdBy: 'user-explicit', privacyLevel: 'L1', ...overrides,
})
const baseConfig = {
  enabled: true, memoryTopK: 10, memoryPerFactChars: 80, memoryBudgetChars: 500,
  infoRecordsLimit: 3, scoringPreset: 'confidence', detectSemanticConflict: false,
  memoryCacheEnabled: true, memoryCacheTtlMs: 300000,
}
function infoStore(counter) {
  return { getRecentByNamespace: async () => { counter.value++; return [] } }
}
function makeStore(counter, queryImpl) {
  return { queryFacts: async (...args) => { counter.value++; return queryImpl(...args) } }
}

// Same query hits cache; changed query fields do not collide.
{
  const count = { value: 0 }
  const store = makeStore(count, (query) => [fact('a', { subject: query.subject ?? 'alice' })])
  const asm = createContextAssembler(store, infoStore({ value: 0 }), baseConfig)
  await asm.assemble('x', worldState)
  await asm.assemble('x', worldState)
  await asm.assemble('x', worldState, { memoryQuery: { subject: 'bob' } })
  await asm.assemble('x', worldState, { memoryQuery: { type: 'habit' } })
  await asm.assemble('x', worldState, { memoryQuery: { category: { domain: 'ordering' } } })
  await asm.assemble('x', worldState, { memoryQuery: { limit: 2 } })
  check('same query cache hit', count.value === 5, `queryFacts=${count.value}`)
  asm.dispose?.()
}

// TTL uses injectable clock; invalid TTL falls back to the 5-minute default.
{
  let clock = 1000
  const count = { value: 0 }
  const asm = createContextAssembler(makeStore(count, () => [fact('ttl')]), infoStore({ value: 0 }), { ...baseConfig, memoryCacheTtlMs: 10 }, undefined, undefined, undefined, { now: () => clock })
  await asm.assemble('x', worldState)
  clock += 9
  await asm.assemble('x', worldState)
  clock += 1
  await asm.assemble('x', worldState)
  check('TTL expiration reloads', count.value === 2, `queryFacts=${count.value}`)
  asm.dispose?.()

  const invalidCount = { value: 0 }
  const invalid = createContextAssembler(makeStore(invalidCount, () => [fact('invalid')]), infoStore({ value: 0 }), { ...baseConfig, memoryCacheTtlMs: Number.NaN }, undefined, undefined, undefined, { now: () => clock })
  await invalid.assemble('x', worldState)
  clock += 1000
  await invalid.assemble('x', worldState)
  check('invalid TTL falls back to default', invalidCount.value === 1, `queryFacts=${invalidCount.value}`)
  invalid.dispose?.()
}

// Concurrent misses share one underlying Promise.
{
  let release
  const pending = new Promise((resolve) => { release = resolve })
  const count = { value: 0 }
  const asm = createContextAssembler(makeStore(count, () => pending), infoStore({ value: 0 }), baseConfig)
  const p1 = asm.assemble('a', worldState)
  const p2 = asm.assemble('b', worldState)
  release([fact('concurrent')])
  await Promise.all([p1, p2])
  check('concurrent same query merges in-flight', count.value === 1, `queryFacts=${count.value}`)
  asm.dispose?.()
}

// Failure is never cached and can be retried.
{
  let fail = true
  const count = { value: 0 }
  const asm = createContextAssembler(makeStore(count, async () => {
    if (fail) { fail = false; throw new Error('temporary') }
    return [fact('retry')]
  }), infoStore({ value: 0 }), baseConfig)
  const first = await asm.assemble('x', worldState)
  const second = await asm.assemble('x', worldState)
  check('failed query is retryable', count.value === 2 && first.memoryFacts.length === 0 && second.memoryFacts.length === 1, `queryFacts=${count.value}`)
  asm.dispose?.()
}

// Event invalidation and generation prevent a late pre-invalidation result from repopulating cache.
{
  let listener
  const releases = []
  const count = { value: 0 }
  const asm = createContextAssembler(makeStore(count, () => new Promise((resolve) => releases.push(resolve))), infoStore({ value: 0 }), baseConfig, undefined, undefined, undefined, {
    subscribeMemoryChanged: (fn) => { listener = fn; return () => {} },
  })
  const first = asm.assemble('x', worldState)
  listener()
  const fresh = asm.assemble('x', worldState)
  releases[0]([fact('stale')])
  await first
  releases[1]([fact('fresh')])
  const freshResult = await fresh
  check('late invalidated query does not repopulate cache', count.value === 2 && freshResult.memoryFacts[0]?.id === 'fresh', `queryFacts=${count.value}`)
  asm.dispose?.()
}

// Presentation, tracker and info records continue to run per assembly.
{
  const count = { value: 0 }
  const infoCount = { value: 0 }
  const tracker = createMemoryUsageTracker({ enabled: true, capacity: 10 })
  const asm = createContextAssembler(makeStore(count, () => [fact('present', { confidence: 0.2 }), fact('present2', { subject: 'bob', confidence: 0.9 })]), infoStore(infoCount), { ...baseConfig, memoryBudgetChars: 65 }, undefined, tracker)
  const first = await asm.assemble('x', worldState)
  const second = await asm.assemble('x', worldState, { memoryQuery: { scoringFunction: () => 1 } })
  check('budget still applies per assemble', first.memoryBudgetHit === true)
  check('scoring override still applies per assemble', second.memoryFacts[0]?.id === 'present')
  check('usage tracker records every assemble', tracker.getRecords().length === 2)
  check('info records are queried every assemble', infoCount.value === 2, `infoQueries=${infoCount.value}`)
  asm.dispose?.()
}

// Disabled mode still bypasses memory and returns empty context.
{
  const count = { value: 0 }
  const asm = createContextAssembler(makeStore(count, () => [fact('disabled')]), infoStore({ value: 0 }), { ...baseConfig, enabled: false })
  const result = await asm.assemble('x', worldState)
  check('disabled assembler unchanged', count.value === 0 && result.memoryFacts.length === 0)
}

const passed = results.filter(Boolean).length
console.log(`\nMemoryCache smoke: ${passed}/${results.length} passed`)
if (passed !== results.length) process.exitCode = 1
