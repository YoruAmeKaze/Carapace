import assert from 'node:assert/strict'
import { createPendingOrders } from '../dist/services/pendingOrders.js'

let now = 1_000_000
const orders = createPendingOrders(() => now)
const preview = () => ({ provider: 'luckin', sessionId: 'qq:group', senderId: 'owner', store: '门店', items: [{ name: '拿铁', specification: '中杯', quantity: 1 }], totalMinorUnits: 1800, currency: 'CNY', fulfillment: '自取', createArguments: { deptId: 1, products: [{ amount: 1 }] }, expiresAt: now + 1000 })
const original = preview()
const id = orders.create(original)
original.createArguments.products[0].amount = 99
original.items[0].name = 'changed'
assert.equal(orders.get(id, 'qq:other', 'owner'), undefined)
assert.equal(orders.consume(id, 'qq:group', 'other'), undefined)
const summary = orders.get(id, 'qq:group', 'owner')
assert.equal(summary.items[0].name, '拿铁')
assert.equal('createArguments' in summary, false)
summary.items[0].name = 'modified'
assert.equal(orders.get(id, 'qq:group', 'owner').items[0].name, '拿铁')
assert.equal(orders.consume(id, 'qq:group', 'owner').createArguments.products[0].amount, 1)
assert.equal(orders.consume(id, 'qq:group', 'owner'), undefined)
const expired = orders.create(preview())
now += 1000
assert.equal(orders.get(expired, 'qq:group', 'owner'), undefined)
assert.equal(orders.consume(expired, 'qq:group', 'owner'), undefined)
for (const patch of [
  { items: [] }, { totalMinorUnits: -1 }, { totalMinorUnits: 1.5 },
  { expiresAt: now + 300001 }, { expiresAt: now }, { currency: 'cny' },
  { createArguments: { amount: NaN } }, { createArguments: { value: undefined } },
  { createArguments: { value: new Date() } },
]) assert.throws(() => orders.create({ ...preview(), ...patch }), /INVALID_ORDER_PREVIEW/)
for (let i = 0; i < 100; i++) orders.create(preview())
assert.throws(() => orders.create(preview()), /ORDER_PREVIEW_CAPACITY_EXCEEDED/)
orders.clear()
orders.create(preview())
console.log('PASS pending orders bind owner and session, expire, snapshot and consume once')
