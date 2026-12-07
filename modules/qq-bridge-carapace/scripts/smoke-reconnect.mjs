import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'

const mock = `globalThis.WebSocket = class {
  constructor() { console.log('TEST_CONNECTION'); this.listeners = {}; setTimeout(() => this.listeners.close?.({ code: 1006 }), 0) }
  addEventListener(name, handler) { this.listeners[name] = handler }
  close() {}
}`
const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(mock)}`, 'src/bridge.js'], {
  cwd: new URL('..', import.meta.url),
  env: { ...process.env, CARAPACE_IM_QQ_WS_RECONNECT_MAX_ATTEMPTS: '2' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let output = ''
child.stdout.on('data', chunk => { output += chunk })
child.stderr.on('data', chunk => { output += chunk })
let timer
try {
  const exited = await Promise.race([
    new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal }))),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`bridge did not stop: ${output}`)), 8000) }),
  ])
  assert.equal(exited.code, 0, output)
  assert.equal((output.match(/TEST_CONNECTION/g) ?? []).length, 3, output)
  assert.match(output, /Reconnect limit reached \(2\)/)
  console.log('PASS QQ bridge stops after two failed retries')
} finally {
  clearTimeout(timer)
  if (child.exitCode === null) child.kill()
}
