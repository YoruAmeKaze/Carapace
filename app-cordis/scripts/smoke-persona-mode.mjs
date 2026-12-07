import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const file = path.join(os.tmpdir(), `carapace-persona-${process.pid}.md`)
try {
  delete process.env.CARAPACE_PERSONA_FILE
  const persona = await import('../dist/persona.js')
  assert.equal(persona.personaPrompt(), '')
  fs.writeFileSync(file, '使用克制、直接的语气。', 'utf8')
  process.env.CARAPACE_PERSONA_FILE = file
  assert.match(persona.personaPrompt(), /用户人格配置/u)
  assert.match(persona.personaPrompt(), /克制、直接/u)
  assert.equal(persona.readPersonaState().enabled, true)
  console.log('smoke-persona-mode: PASS')
} finally {
  fs.rmSync(file, { force: true })
}
