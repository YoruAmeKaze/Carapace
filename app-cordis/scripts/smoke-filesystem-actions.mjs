import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createFilesystemActions } from '../dist/services/filesystemActions.js'
import { createCapabilityHandlers } from '../dist/services/capability-actions.js'

const root = await mkdtemp(join(tmpdir(), 'carapace-fs-'))
try {
  await mkdir(join(root, 'nested'))
  await writeFile(join(root, 'note.txt'), 'alpha\nbeta\nneedle\n', 'utf8')
  const handlers = createFilesystemActions(JSON.stringify([root]), () => true, false)
  const capabilities = createCapabilityHandlers({ workspaceRoot: root, approval: { request: async () => true } })
  const byName = name => handlers.find(handler => handler.action === name)
  const capability = name => capabilities.find(handler => handler.action === name)
  assert.ok(capability('filesystem.read')?.llmDescription && capability('filesystem.read')?.parameters?.properties?.path)
  assert.ok(capability('filesystem.edit')?.llmDescription && capability('filesystem.edit')?.parameters?.properties?.edits)
  for (const name of ['fs.list', 'fs.read', 'fs.find', 'fs.grep']) assert.ok(byName(name)?.llmDescription && byName(name)?.parameters?.properties?.path, `${name} must be exposed with a parameter schema`)
  const base = name => ({ actionExecutionId: name, action: name, arguments: {}, reason: 'test', conversationId: 'test', channelSessionId: 'dashboard:test', decisionId: name, attentionId: 'a', ruleId: 'r', priority: 1, decidedAt: Date.now(), sourceEventId: 'source' })
  const workspace = await capability('workspace.path').execute({ ...base('workspace.path'), reason: '{}' })
  assert.equal(workspace.metadata.workspaceRoot, resolve(root))
  const list = await byName('fs.list').execute({ ...base('fs.list'), arguments: { path: root } })
  assert.equal(list.success, true)
  assert.ok(list.data.values.entries.some(entry => entry.name === 'note.txt'))

  const relativeRead = await capability('filesystem.read').execute({ ...base('filesystem.read'), reason: JSON.stringify({ path: 'note.txt', startLine: 2, endLine: 3 }) })
  const absoluteRead = await capability('filesystem.read').execute({ ...base('filesystem.read'), reason: JSON.stringify({ path: join(root, 'note.txt'), startLine: 2, endLine: 3 }) })
  assert.equal(relativeRead.metadata.content, 'beta\nneedle')
  assert.equal(absoluteRead.metadata.content, relativeRead.metadata.content)
  const fsAbsoluteRead = await byName('fs.read').execute({ ...base('fs.read'), arguments: { path: join(root, 'note.txt'), startLine: 2, endLine: 3 } })
  assert.equal(fsAbsoluteRead.data.values.content, 'beta\nneedle')
  const grep = await byName('fs.grep').execute({ ...base('fs.grep'), arguments: { path: root, pattern: 'needle' } })
  assert.equal(grep.success, true)
  assert.equal(grep.data.values.entries[0].line, 3)

  const relativeDenied = await capability('filesystem.read').execute({ ...base('filesystem.read'), reason: JSON.stringify({ path: '../outside.txt' }) })
  const absoluteDenied = await capability('filesystem.read').execute({ ...base('filesystem.read'), reason: JSON.stringify({ path: join(root, '..', 'outside.txt') }) })
  assert.equal(relativeDenied.error, 'PATH_OUTSIDE_WORKSPACE')
  assert.equal(absoluteDenied.error, 'PATH_OUTSIDE_WORKSPACE')
  const absoluteCapabilityRead = await capability('filesystem.read').execute({ ...base('filesystem.read'), reason: JSON.stringify({ path: join(root, 'note.txt') }) })
  assert.equal(absoluteCapabilityRead.metadata.content, 'alpha\nbeta\nneedle\n')

  const write = byName('fs.write')
  assert.equal((await write.execute({ ...base('fs.write'), arguments: { path: join(root, 'new.txt'), content: 'created' } })).error, 'FS_CONFIRMATION_REQUIRED')
  const preview = await write.prepareConfirmation({ ...base('fs.write'), arguments: { path: join(root, 'new.txt'), content: 'created' } }, { senderId: 'dashboard', sessionId: 'dashboard:test', messageId: 'm', text: 'write', receivedAt: Date.now() })
  const written = await preview.execute()
  assert.equal(written.success, true)
  assert.equal(await readFile(join(root, 'new.txt'), 'utf8'), 'created')

  const original = await readFile(join(root, 'note.txt'), 'utf8')
  const sha256 = (await capability('filesystem.read').execute({ ...base('filesystem.read'), reason: JSON.stringify({ path: 'note.txt' }) })).metadata.sha256
  const edited = await capability('filesystem.edit').execute({ ...base('filesystem.edit'), reason: JSON.stringify({ path: join(root, 'note.txt'), expectedSha256: sha256, edits: [{ startLine: 1, endLine: 1, replacement: 'changed' }] }) })
  assert.equal(edited.success, true)
  assert.match(await readFile(join(root, 'note.txt'), 'utf8'), /^changed\n/u)
  await writeFile(join(root, 'note.txt'), original, 'utf8')
  console.log('PASS workspace path, relative/absolute file paths, boundary checks and confirmation write/edit')
} finally { await rm(root, { recursive: true, force: true }) }
