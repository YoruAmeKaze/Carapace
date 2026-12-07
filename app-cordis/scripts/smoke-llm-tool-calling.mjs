import assert from 'node:assert/strict'
import { LlmClient } from '../dist/services/llm.js'

const originalFetch = globalThis.fetch
let request
try {
  globalThis.fetch = async (_url, init) => {
    request = JSON.parse(init.body)
    return new Response(JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'sample_action', arguments: '{"value":"ok"}' } }] } }] }), { status: 200 })
  }
  const client = new LlmClient({ backend: 'dashscope', baseUrl: 'https://llm.test/v1', model: 'test-model', apiKey: 'test-key', temperature: 0, maxTokens: 100 })
  const messages = [{ role: 'user', content: 'run tool' }]
  const tools = [{ type: 'function', function: { name: 'sample_action', description: 'sample', parameters: { type: 'object', properties: { value: { type: 'string' } } } } }]
  const result = await client.chat(messages, { tools, toolChoice: 'auto' })
  assert.equal(request.tool_choice, 'auto')
  assert.equal(request.tools[0].function.name, 'sample_action')
  assert.equal(result.toolCalls[0].function.name, 'sample_action')
  assert.equal(result.toolCallMode, 'enabled')

  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'legacy reply' } }] }), { status: 200 })
  assert.equal(await client.chat(messages), 'legacy reply')
  console.log('PASS LLM native tools request/response and legacy chat compatibility')
} finally {
  globalThis.fetch = originalFetch
}
