import assert from 'node:assert/strict'
import { DefaultStdioMcpClientManager, parseStdioMcpServersConfig } from '../dist/services/stdioMcpClientManager.js'
const config = { command: process.execPath, args: ['scripts/fixtures/stdio-mcp-server.mjs'], heartbeatIntervalMs: 50 }
const manager = new DefaultStdioMcpClientManager()
manager.load(parseStdioMcpServersConfig(JSON.stringify({ one: config, two: config, three: config, bad: { command: 'missing-carapace-command-987654' }, hang: { command: process.execPath, args: ['scripts/fixtures/stdio-mcp-hang.mjs'], startupTimeoutMs: 200 } })))
assert.equal(manager.listClients().length, 5)
try {
  await manager.startAll()
  assert.equal(manager.getClient('one').status, 'ready')
  assert.equal(manager.getClient('bad').status, 'error')
  assert.equal(manager.getClient('hang').status, 'error')
  assert.equal((await manager.listAllTools()).length, 9)
  const calls = await Promise.all(['one', 'two', 'three'].map(server => manager.callTool(server, { name: 'test_echo', arguments: { value: server } })))
  assert.deepEqual(calls.map(result => result.ok && result.content[0].text), ['one', 'two', 'three'])
  assert.equal((await manager.callTool('one', { name: 'missing', arguments: {} })).ok, false)
  assert.equal(await manager.getClient('one').ping(), true)
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(manager.getClient('one').status, 'ready')
  await manager.callTool('one', { name: 'test_crash', arguments: {} })
  for (let i = 0; i < 50 && manager.getClient('one').status !== 'error'; i++) await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(manager.getClient('one').status, 'error')
  for (let i = 0; i < 100 && manager.getClient('one').status !== 'ready'; i++) await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(manager.getClient('one').status, 'ready')
  for (let attempt = 0; attempt < 3; attempt++) {
    await manager.callTool('one', { name: 'test_crash', arguments: {} })
    for (let i = 0; i < 100 && manager.getClient('one').status !== 'error'; i++) await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(manager.getClient('one').status, 'error')
    if (attempt < 2) {
      for (let i = 0; i < 140 && manager.getClient('one').status !== 'ready'; i++) await new Promise(resolve => setTimeout(resolve, 50))
      assert.equal(manager.getClient('one').status, 'ready')
    }
  }
  await new Promise(resolve => setTimeout(resolve, 1500))
  assert.equal(manager.getClient('one').status, 'error')
} finally { await manager.stopAll() }
assert.ok(manager.listClients().every(item => item.status === 'stopped'))
console.log('stdio MCP smoke passed: configuration, startup, calls, errors, heartbeat, concurrency, shutdown')
