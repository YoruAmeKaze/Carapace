import assert from 'node:assert/strict'
import { createSkillCatalog } from '../dist/services/skillCatalog.js'

const handlers = [
  { action: 'system.info', llmDescription: '读取当前系统快照。' },
  { action: 'location.current', llmDescription: '读取当前定位。' },
  { action: 'luckin.coffee.queryShopList', llmDescription: '查询瑞幸门店。' },
]
const catalog = createSkillCatalog(handlers)
assert.equal(catalog.search('瑞幸 门店').length, 1)
assert.equal(catalog.list().length, 3)
assert.equal(catalog.list()[0]?.id, 'runtime-action:system.info')
assert.equal(catalog.get('runtime-action:location.current')?.available, true)
assert.equal(catalog.resolveAction('luckin.coffee.queryShopList'), 'runtime-action:luckin.coffee.queryShopList')
assert.deepEqual(catalog.validateAction(undefined, 'luckin.coffee.queryShopList'), { ok: true })
assert.equal(catalog.get('system-info'), undefined)
console.log('smoke-skill: PASS')
