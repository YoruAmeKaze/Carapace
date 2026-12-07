import assert from 'node:assert/strict'
import { downloadQQImage, createQQFoodImageHandler, markTrustedQQEnvelope } from '../dist/plugins/qq-food-image.js'
import { processFoodImage } from '../dist/plugins/food-image.js'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const png = Buffer.from([137,80,78,71,13,10,26,10,0,0])
const source = 'https://gchat.qpic.cn/test'
const image = await downloadQQImage(source, async (_url, options) => {
  assert.equal(options.redirect, 'error')
  return new Response(png)
})
assert.equal(image.extension, 'png')
await assert.rejects(downloadQQImage('http://127.0.0.1/test', async () => { throw new Error('must not fetch') }))
await assert.rejects(downloadQQImage(source, async () => new Response('not an image')))
let processed = 0
const handler = createQQFoodImageHandler({ chatBindings: { 'qq:123': 'food-agent' } }, async ref => { assert.equal(ref, source); processed++ }, { warn() {} })
const event = { source: 'im.qq', type: 'im.message.received', sessionId: 'qq:123', data: { envelope: { direction: 'in', conversationId: '123', messageId: 'm1', metadata: { isGroup: true, attachments: [{ kind: 'image', ref: source }] } } } }
await handler(event)
assert.equal(processed, 0, 'untrusted ingest cannot trigger vision')
markTrustedQQEnvelope(event.data.envelope)
await handler(event)
await handler(event)
assert.equal(processed, 1)
await handler({ ...event, sessionId: 'qq:999' })
await handler({ ...event, data: { envelope: { ...event.data.envelope, messageId: 'm2', metadata: { ...event.data.envelope.metadata, isGroup: false } } } })
assert.equal(processed, 1)
const records = []
const actualHandler = createQQFoodImageHandler({ chatBindings: { 'qq:123': 'food-agent' } }, async ref => {
  const downloaded = await downloadQQImage(ref, async () => new Response(png))
  await processFoodImage(downloaded.bytes, {
    imageExtension: downloaded.extension,
    imagesDir: await mkdtemp(join(tmpdir(), 'carapace-qq-image-')),
    vision: { describe: async ({ dataUrl }) => { assert.match(dataUrl, /^data:image\/png;base64,/); return '{"food":"米饭","kcal":200,"confidence":0.8}' } },
    store: { append: async record => { records.push(record) } },
    logger: { info() {}, warn() {} },
  })
}, { warn() { throw new Error('image processing failed') } })
await actualHandler(event)
assert.equal(records.length, 1)
assert.equal(records[0].type, 'food-log')
assert.equal(records[0].payload.kcal, 200)
console.log('PASS QQ food images enforce binding, source, size, deduplication and record storage')
