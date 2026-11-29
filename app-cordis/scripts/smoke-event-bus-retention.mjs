import { EventBus } from '../dist/services/eventBus.js'

const results = []
function check(name, condition) {
  results.push({ name, ok: Boolean(condition) })
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}`)
}

const bus = new EventBus({
  windowSize: 2,
  retention: { tier1Ms: 100, tier2Ms: 50, tier3Ms: 10 },
})

bus.publish({ id: 'old-normal', source: 'internal', type: 'state_changed', timestamp: 1000 })
bus.publish({ id: 'recent-message', source: 'feishu', type: 'message', timestamp: Date.now() })
check('capacity eviction prefers lower retention tier', bus.get('old-normal') === undefined && bus.get('recent-message') !== undefined)

const expiryBus = new EventBus({ retention: { tier1Ms: 100, tier2Ms: 50, tier3Ms: 10 } })
const now = Date.now()
expiryBus.publish({ id: 'expired-tier3', source: 'scheduler', type: 'scheduler:tick', timestamp: now - 11 })
expiryBus.publish({ id: 'live-tier1', source: 'feishu', type: 'message', timestamp: now - 11 })
check('query prunes expired events but retains longer-lived events', expiryBus.recent(10).length === 1 && expiryBus.get('live-tier1') !== undefined)

const customBus = new EventBus({
  retention: { tier1Ms: 100, tier2Ms: 50, tier3Ms: 10, typeTiers: { custom: 3 } },
})
customBus.publish({ id: 'custom-expired', source: 'internal', type: 'custom', timestamp: Date.now() - 11 })
check('custom event type tier is honored', customBus.size() === 0)

let dispatched = 0
const dispatchBus = new EventBus()
dispatchBus.subscribe({ type: 'message' }, () => { dispatched++ })
dispatchBus.publish({ source: 'feishu', type: 'message' })
await new Promise((resolve) => setImmediate(resolve))
check('retention does not change event dispatch', dispatched === 1)

for (const instance of [bus, expiryBus, customBus, dispatchBus]) instance.dispose()
const failed = results.filter((result) => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length) process.exitCode = 1
