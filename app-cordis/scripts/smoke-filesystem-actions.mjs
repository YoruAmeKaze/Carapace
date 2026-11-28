import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFilesystemActions } from '../dist/services/filesystemActions.js'

const root = await mkdtemp(join(tmpdir(), 'orca-fs-'))
try {
  await mkdir(join(root, 'nested'))
  await writeFile(join(root, 'note.txt'), 'alpha\nbeta\nneedle\n', 'utf8')
  const handlers = createFilesystemActions(JSON.stringify([root]), () => true, false)
  const byName = name => handlers.find(handler => handler.action === name)
  const base = name => ({ actionExecutionId: name, action: name, arguments: {}, reason: 'test', conversationId: 'test', channelSessionId: 'dashboard:test', decisionId: name, attentionId: 'a', ruleId: 'r', priority: 1, decidedAt: Date.now(), sourceEventId: 'source' })
  const list = await byName('fs.list').execute({ ...base('fs.list'), arguments: { path: root } })
  assert.equal(list.success, true)
  assert.ok(list.data.values.entries.some(entry => entry.name === 'note.txt'))
  const read = await byName('fs.read').execute({ ...base('fs.read'), arguments: { path: join(root, 'note.txt'), startLine: 2, endLine: 3 } })
  assert.equal(read.data.values.content, 'beta\nneedle')
  const grep = await byName('fs.grep').execute({ ...base('fs.grep'), arguments: { path: root, pattern: 'needle' } })
  assert.equal(grep.success, true)
  assert.equal(grep.data.values.entries[0].line, 3)
  const denied = await byName('fs.read').execute({ ...base('fs.read'), arguments: { path: join(root, '..', 'outside.txt') } })
  assert.equal(denied.success, false)
  const write = byName('fs.write')
  assert.equal((await write.execute({ ...base('fs.write'), arguments: { path: join(root, 'new.txt'), content: 'created' } })).error, 'FS_CONFIRMATION_REQUIRED')
  const preview = await write.prepareConfirmation({ ...base('fs.write'), arguments: { path: join(root, 'new.txt'), content: 'created' } }, { senderId: 'dashboard', sessionId: 'dashboard:test', messageId: 'm', text: 'write', receivedAt: Date.now() })
  const written = await preview.execute()
  assert.equal(written.success, true)
  assert.equal(await readFile(join(root, 'new.txt'), 'utf8'), 'created')
  console.log('PASS T-FS list/read/find/grep authorization, bounded search and confirmation write')
} finally { await rm(root, { recursive: true, force: true }) }
