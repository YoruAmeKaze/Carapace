import assert from 'node:assert/strict'
import { createCurrentLocationHandler, createLocationService } from '../dist/services/location.js'

const config = { enabled: true, timeoutMs: 1_000, cacheTtlMs: 2_000 }
let now = 1000
const service = createLocationService(config, {
  now: () => now,
  read: async () => ({ latitude: 29.55, longitude: 106.45, accuracyMeters: 25 }),
  reverseGeocode: async () => ({ displayName: '重庆市渝中区', address: { city: '重庆市', district: '渝中区' } }),
})
const handler = createCurrentLocationHandler(service)
const result = await handler.execute({
  action: 'location.current', decisionId: 'location-smoke', attentionId: 'attention-smoke',
  ruleId: 'smoke', reason: '{}', eventId: 'dashboard-smoke', priority: 'normal', decidedAt: now,
})
assert.equal(result.success, true)
assert.match(result.message ?? '', /已获取本机当前位置/)
assert.match(result.message ?? '', /重庆市渝中区/)
assert.equal(result.data?.values.displayName, '重庆市渝中区')
assert.equal(result.data?.values.longitude, 106.45)
assert.equal(result.metadata?.latitude, 29.55)
assert.equal(result.metadata?.longitude, 106.45)
assert.ok(service.getLatest())
now += 2_000
assert.equal(service.getLatest(), undefined)

const failed = createCurrentLocationHandler(createLocationService(config, {
  read: async () => { throw new Error('系统没有位置数据') },
}))
const failure = await failed.execute({
  action: 'location.current', decisionId: 'location-failure', attentionId: 'attention-smoke',
  ruleId: 'smoke', reason: '{}', eventId: 'dashboard-smoke', priority: 'normal', decidedAt: Date.now(),
})
assert.equal(failure.success, false)
assert.equal(failure.message, '系统没有位置数据')

const geocodeUnavailable = createCurrentLocationHandler(createLocationService(config, {
  read: async () => ({ latitude: 31.2, longitude: 121.5, accuracyMeters: 40 }),
  reverseGeocode: async () => undefined,
}))
const withoutAddress = await geocodeUnavailable.execute({
  action: 'location.current', decisionId: 'location-no-address', attentionId: 'attention-smoke',
  ruleId: 'smoke', reason: '{}', eventId: 'dashboard-smoke', priority: 'normal', decidedAt: Date.now(),
})
assert.equal(withoutAddress.success, true)
assert.match(withoutAddress.message ?? '', /暂未取得人类可读地址/)

const geocodeThrows = createCurrentLocationHandler(createLocationService(config, {
  read: async () => ({ latitude: 31.2, longitude: 121.5, accuracyMeters: 40 }),
  reverseGeocode: async () => { throw new Error('reverse service unavailable') },
}))
const withAddressFailure = await geocodeThrows.execute({
  action: 'location.current', decisionId: 'location-address-error', attentionId: 'attention-smoke',
  ruleId: 'smoke', reason: '{}', eventId: 'dashboard-smoke', priority: 'normal', decidedAt: Date.now(),
})
assert.equal(withAddressFailure.success, true)
assert.match(withAddressFailure.message ?? '', /暂未取得人类可读地址/)

const legacyNoArgs = await handler.execute({
  action: 'location.current', decisionId: 'location-legacy-no-args', attentionId: 'attention-smoke',
  ruleId: 'smoke', reason: '用户要求获取当前位置', eventId: 'dashboard-smoke', priority: 'normal', decidedAt: Date.now(),
})
assert.equal(legacyNoArgs.success, true)
console.log('PASS location.current: success, expiry, failure feedback, coordinate privacy')
