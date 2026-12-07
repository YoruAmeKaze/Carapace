import assert from 'node:assert/strict'
import { createActionConfirmation } from '../dist/services/actionConfirmation.js'
import { createActionExecutor } from '../dist/services/action.js'
import { createIntentionStore } from '../dist/services/intentionStore.js'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let now = Date.now()
const realNow = Date.now
Date.now = () => now
const original = { senderId: 'u1', sessionId: 'qq:123', messageId: 'original', text: 'do', receivedAt: now, qqReplyKey: 'route' }
let prompt = ''
let executed = []
let results = []
let available = true
const handler = { name: 'test.write', action: 'test.write', requiresConfirmation: true, async execute(input) { executed.push(input); await Promise.resolve(); return { success: true, action: input.action, decisionId: input.decisionId, executedAt: Date.now() } } }
const dataDir = await mkdtemp(join(tmpdir(), 'carapace-confirm-lifecycle-'))
const store = createIntentionStore({ dataDir })
const confirm = createActionConfirmation({ getStore: () => store, identify: id => id === 'trusted' ? original : undefined, request: async (_identity, text) => { prompt = text; return true }, publish: result => results.push(result), isRegistered: h => available && h === handler })
const executor = createActionExecutor({ confirm: confirm.request })
executor.registry.register(handler)
const input = { action: 'test.write', actionExecutionId: 'a', arguments: { amount: 3 }, reason: '', conversationId: 'carapace-main', channelSessionId: 'qq:123', sourceEventId: 'trusted', decisionId: 'd', attentionId: 'i', ruleId: 'test', priority: 'normal', decidedAt: now }
try {
  assert.equal((await executor.executeAction({ ...input, sourceEventId: 'forged' })).error, 'CONFIRMATION_IDENTITY_UNAVAILABLE')
  assert.equal((await executor.executeAction({ ...input, channelSessionId: 'dashboard:123' })).error, 'CONFIRMATION_IDENTITY_UNAVAILABLE')
  assert.equal((await executor.executeAction(input)).error, 'CONFIRMATION_PENDING')
  assert.equal(store.query({ status: 'pending_confirm' }).length, 1)
  assert.deepEqual(store.query({ status: 'pending_confirm' })[0].pendingAction.arguments, {})
  assert.equal(executed.length, 0)
  const token = prompt.match(/确认 ([a-f0-9]{24})$/)?.[1]
  assert.ok(token)
  input.arguments.amount = 999
  const reply = { ...original, messageId: 'reply', text: `确认 ${token}`, receivedAt: now + 1 }
  assert.equal(await confirm.accept({ ...reply, senderId: 'attacker' }), false)
  assert.equal(await confirm.accept({ ...reply, sessionId: 'qq:other' }), false)
  assert.equal(await confirm.accept({ ...reply, messageId: 'original' }), false)
  const firstResult = confirm.accept(reply)
  const executing = store.query({ status: 'pending_confirm' })[0]
  assert.equal(store.update(executing.intentionId, { status: 'cancelled' }), undefined)
  assert.equal(store.expireStale(now + 300_001), 0)
  const [first, second] = await Promise.all([firstResult, confirm.accept(reply)])
  assert.equal(first, true)
  assert.equal(second, false)
  assert.equal(executed.length, 1)
  assert.equal(executed[0].arguments.amount, 3)
  assert.equal(results[0].success, true)
  assert.equal(store.query({ status: 'resolved' }).length, 1)
  assert.equal((await executor.executeAction(input)).error, 'CONFIRMATION_PENDING')
  const expired = prompt.match(/确认 ([a-f0-9]{24})$/)[1]
  now += 300_001
  assert.equal(await confirm.accept({ ...reply, text: `确认 ${expired}`, receivedAt: now }), false)
  assert.equal(store.query({ status: 'pending_confirm' }).length, 0)
  assert.ok(store.query({ status: 'cancelled' }).length >= 1)
  assert.equal(executed.length, 1)
  now += 1
  original.receivedAt = now
  assert.equal((await executor.executeAction(input)).error, 'CONFIRMATION_PENDING')
  const removed = prompt.match(/确认 ([a-f0-9]{24})$/)[1]
  available = false
  assert.equal(await confirm.accept({ ...reply, text: `确认 ${removed}`, receivedAt: now + 1 }), true)
  assert.equal(executed.length, 1)
  assert.equal(results.at(-1).error, 'CONFIRMED_ACTION_UNAVAILABLE')
  available = true
  original.receivedAt = now
  assert.equal((await executor.executeAction(input)).error, 'CONFIRMATION_PENDING')
  const cancelledToken = prompt.match(/确认 ([a-f0-9]{24})$/)[1]
  const waiting = store.query({ status: 'pending_confirm' })[0]
  store.update(waiting.intentionId, { status: 'cancelled', reason: 'user cancelled' })
  assert.equal(await confirm.accept({ ...reply, text: `确认 ${cancelledToken}`, receivedAt: now + 1 }), false)
  assert.equal(executed.length, 1)
  assert.equal((await executor.executeAction(input)).error, 'CONFIRMATION_PENDING')
  const restarted = createIntentionStore({ dataDir })
  await restarted.load()
  assert.equal(restarted.query({ status: 'pending_confirm' }).length, 0)
  assert.ok(restarted.query({ status: 'cancelled' }).some(item => item.reason === 'confirmation interrupted by restart'))
  const unavailable = createActionConfirmation({ getStore: () => undefined, identify: () => original, request: async () => { throw new Error('must not send') }, publish() {}, isRegistered: () => true })
  assert.equal((await unavailable.request(input, handler)).error, 'CONFIRMATION_STORE_UNAVAILABLE')
  unavailable.dispose()
  const failClosed = createActionExecutor()
  failClosed.registry.register(handler)
  assert.equal((await failClosed.executeAction(input)).success, false)
  const previewIdentity = { ...original, sessionId: 'qq:preview', receivedAt: now }
  let previewPrompt = ''
  let previewRuns = 0
  const previewHandler = {
    ...handler,
    async prepareConfirmation() {
      return { summary: '预览：固定操作', expiresAt: now + 10_000, async execute() { previewRuns++; return { success: true, action: input.action, decisionId: input.decisionId, executedAt: now } } }
    },
    async execute() { throw new Error('unprepared execution must not run') },
  }
  const previewConfirm = createActionConfirmation({ getStore: () => store, identify: () => previewIdentity, request: async (_identity, text) => { previewPrompt = text; return true }, publish: result => results.push(result), isRegistered: h => h === previewHandler })
  assert.equal((await previewConfirm.request({ ...input, channelSessionId: previewIdentity.sessionId }, previewHandler)).error, 'CONFIRMATION_PENDING')
  assert.match(previewPrompt, /预览：固定操作/)
  const previewToken = previewPrompt.match(/确认 ([a-f0-9]{24})$/)[1]
  assert.equal(await previewConfirm.accept({ ...previewIdentity, messageId: 'preview-reply', text: `确认 ${previewToken}`, receivedAt: now + 1 }), true)
  assert.equal(previewRuns, 1)
  previewConfirm.dispose()
  const expiredHandler = { ...previewHandler, async prepareConfirmation() { return { summary: 'expired', expiresAt: now, execute: async () => { throw new Error('must not execute') } } } }
  const invalidHandler = { ...previewHandler, async prepareConfirmation() { return { summary: null, expiresAt: now + 1000 } } }
  const rejectsPreview = createActionConfirmation({ getStore: () => store, identify: () => previewIdentity, request: async () => { throw new Error('must not send') }, publish() {}, isRegistered: () => true })
  assert.equal((await rejectsPreview.request({ ...input, channelSessionId: previewIdentity.sessionId }, expiredHandler)).error, 'CONFIRMATION_PREVIEW_UNAVAILABLE')
  assert.equal((await rejectsPreview.request({ ...input, channelSessionId: previewIdentity.sessionId }, invalidHandler)).error, 'CONFIRMATION_PREVIEW_UNAVAILABLE')
  rejectsPreview.dispose()
  let releasePreview
  let previewPreparations = 0
  const delayedHandler = { ...previewHandler, async prepareConfirmation() {
    previewPreparations++
    await new Promise(resolve => { releasePreview = resolve })
    return { summary: 'delayed', expiresAt: now + 1000, execute: async () => ({ success: true, action: input.action, decisionId: input.decisionId, executedAt: now }) }
  } }
  const delayedConfirm = createActionConfirmation({ getStore: () => store, identify: () => previewIdentity, request: async () => true, publish() {}, isRegistered: h => h === delayedHandler })
  const previewInput = { ...input, channelSessionId: previewIdentity.sessionId }
  const firstPreview = delayedConfirm.request(previewInput, delayedHandler)
  await Promise.resolve()
  assert.equal((await delayedConfirm.request(previewInput, delayedHandler)).error, 'CONFIRMATION_ALREADY_PENDING')
  assert.equal(previewPreparations, 1)
  releasePreview()
  assert.equal((await firstPreview).error, 'CONFIRMATION_PENDING')
  delayedConfirm.dispose()
  const originalSetTimeout = globalThis.setTimeout
  let releaseLatePreview
  let sentLatePreview = false
  const lateHandler = { ...previewHandler, async prepareConfirmation() {
    await new Promise(resolve => { releaseLatePreview = resolve })
    return { summary: 'late', expiresAt: now + 1000, execute: async () => { throw new Error('must not execute') } }
  } }
  const timeoutConfirm = createActionConfirmation({ getStore: () => store, identify: () => previewIdentity, request: async () => { sentLatePreview = true; return true }, publish() {}, isRegistered: h => h === lateHandler })
  const keepAlive = originalSetTimeout(() => {}, 1000)
  try {
    globalThis.setTimeout = (callback, ms, ...args) => originalSetTimeout(callback, ms === 300_000 ? 5 : ms, ...args)
    assert.equal((await timeoutConfirm.request(previewInput, lateHandler)).error, 'CONFIRMATION_PREVIEW_UNAVAILABLE')
    releaseLatePreview()
    await Promise.resolve()
    assert.equal(sentLatePreview, false)
  } finally { clearTimeout(keepAlive); globalThis.setTimeout = originalSetTimeout; timeoutConfirm.dispose() }
  const stalled = createActionConfirmation({ getStore: () => store, identify: () => previewIdentity, request: () => new Promise(() => {}), publish() {}, isRegistered: () => true })
  const stalledRequest = stalled.request(previewInput, handler)
  stalled.dispose()
  assert.equal((await stalledRequest).error, 'CONFIRMATION_REQUEST_FAILED')
  let resolveDelivery
  const expiryConfirm = createActionConfirmation({ getStore: () => store, identify: () => previewIdentity, request: () => new Promise(resolve => { resolveDelivery = resolve }), publish() {}, isRegistered: () => true })
  const keepDeliveryAlive = originalSetTimeout(() => {}, 1000)
  try {
    globalThis.setTimeout = (callback, ms, ...args) => originalSetTimeout(callback, ms === 300_000 ? 5 : ms, ...args)
    assert.equal((await expiryConfirm.request(previewInput, handler)).error, 'CONFIRMATION_REQUEST_FAILED')
    resolveDelivery(true)
    await Promise.resolve()
    assert.equal(store.query({ status: 'pending_confirm' }).filter(item => item.channelSessionId === previewIdentity.sessionId).length, 0)
  } finally { clearTimeout(keepDeliveryAlive); globalThis.setTimeout = originalSetTimeout; expiryConfirm.dispose() }
  console.log('PASS write confirmation binds identity, action, expiry, preview concurrency and single execution')
} finally { Date.now = realNow; confirm.dispose() }
