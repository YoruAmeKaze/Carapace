import assert from 'node:assert/strict'
import { createSkillCatalog } from '../dist/services/skillCatalog.js'

const handlers = [
  { action: 'system.info', llmDescription: '读取当前系统快照。' },
  { action: 'location.current', llmDescription: '读取当前定位。' },
]
const catalog = createSkillCatalog(handlers)
assert.equal(catalog.search('瑞幸 门店').length, 0)
assert.equal(catalog.list().length, 2)
assert.equal(catalog.list()[0]?.id, 'runtime-action:system.info')
assert.equal(catalog.get('runtime-action:location.current')?.available, true)
assert.equal(catalog.get('runtime-action:location.current')?.available, true)
assert.equal(catalog.get('system-info'), undefined)
console.log('smoke-skill: PASS')
