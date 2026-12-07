import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, opendir, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { ActionExecution, ActionHandler, ActionResult } from '../types/action.js'

const LIMIT = 100 * 1024
const actions = ['fs.list', 'fs.read', 'fs.find', 'fs.grep', 'fs.mkdir', 'fs.write', 'fs.append'] as const
const within = (root: string, target: string) => {
  const rel = relative(root, target)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const identity = (stat: Awaited<ReturnType<typeof lstat>>) => `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'

function absolute(value: unknown): string {
  if (typeof value !== 'string' || value.length > 1024 || !isAbsolute(value) || /[\x00-\x1f]/u.test(value)) throw new Error('Invalid absolute path')
  if (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(value) || value.slice(2).includes(':') || value.slice(3).split(/[\\/]/).some(part => /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(part)))) throw new Error('Unsupported Windows path')
  if (value.split(/[\\/]/).includes('..')) throw new Error('Parent traversal is not allowed')
  return resolve(value)
}

async function inspect(target: string, allowMissing = false) {
  let current = parse(target).root
  const chain: string[] = []
  const parts = target.slice(current.length).split(sep).filter(Boolean)
  for (const [index, part] of ['', ...parts].entries()) {
    current = join(current, part)
    let stat
    try { stat = await lstat(current) } catch (error) {
      if (allowMissing && index === parts.length && missing(error)) return { chain: chain.join('/'), stat: undefined }
      throw error
    }
    if (stat.isSymbolicLink() || relative(current, await realpath(current)) !== '') throw new Error('Linked paths are not allowed')
    chain.push(identity(stat))
    if (index === parts.length) return { chain: chain.join('/'), stat }
    if (!stat.isDirectory()) throw new Error('Invalid parent')
  }
  throw new Error('Invalid path')
}

async function file(target: string, expected: string) {
  const before = await inspect(target)
  if (before.chain !== expected || !before.stat?.isFile() || before.stat.nlink !== 1) throw new Error('File unavailable')
  const handle = await open(target, 'r')
  try {
    const stat = await handle.stat()
    if (identity(stat) !== identity(before.stat) || stat.nlink !== 1 || (await inspect(target)).chain !== expected) throw new Error('File changed')
    const buffer = Buffer.alloc(LIMIT + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    const after = await handle.stat()
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs || (await inspect(target)).chain !== expected) throw new Error('File changed')
    return { bytes: buffer.subarray(0, Math.min(offset, LIMIT)), truncated: offset > LIMIT }
  } finally { await handle.close() }
}

function decode(bytes: Buffer, truncated = false) {
  if (bytes.includes(0)) throw new Error('Binary file')
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated })
}

function numberArg(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid numeric argument')
  return value
}

function searchLines(files: Array<{ path: string; text: string }>, pattern: string, context: number, limit: number): Promise<unknown[]> {
  return new Promise((done, fail) => {
    const worker = new Worker(new URL('./filesystem-grep-worker.js', import.meta.url), { workerData: { files, pattern, context, limit }, resourceLimits: { maxOldGenerationSizeMb: 32 } })
    const timer = setTimeout(() => { void worker.terminate(); fail(new Error('Search timed out')) }, 1200)
    worker.once('message', result => { clearTimeout(timer); Array.isArray(result) ? done(result) : fail(new Error('Invalid regular expression')) })
    worker.once('error', err => { clearTimeout(timer); fail(err) })
    worker.once('exit', () => { clearTimeout(timer); fail(new Error('Search stopped')) })
  })
}

export function createFilesystemActions(config: string | undefined, authorized: (input: ActionExecution) => boolean, dryRun: boolean): ActionHandler[] {
  let roots: string[]
  try {
    const value: unknown = JSON.parse(config ?? '[]')
    if (!Array.isArray(value) || value.length > 16) return []
    roots = value.map(absolute)
  } catch { return [] }
  if (!roots.length) return []
  const configured = Promise.all(roots.map(async root => {
    const checked = await inspect(root)
    if (!checked.stat?.isDirectory()) throw new Error('Invalid root')
    return { root, chain: checked.chain }
  })).catch(() => [])
  async function authorize(input: ActionExecution) {
    if (!authorized(input)) throw new Error('Unauthorized')
    const target = absolute(input.arguments.path)
    const allowed = (await configured).find(item => within(item.root, target))
    if (!allowed || (await inspect(allowed.root)).chain !== allowed.chain) throw new Error('Root unavailable')
    return { target, root: allowed.root }
  }
  const descriptions = {
    'fs.list': '{path, limit?, offset?}', 'fs.read': '{path, startLine?, endLine?}',
    'fs.find': '{path, name?, extension?, modifiedAfter?, modifiedBefore?, limit?}', 'fs.grep': '{path, pattern, context?, limit?}',
    'fs.mkdir': '{path}', 'fs.write': '{path, content}', 'fs.append': '{path, content}',
  }
  const parameters: Record<(typeof actions)[number], Record<string, unknown>> = {
    'fs.list': { type: 'object', properties: { path: { type: 'string' }, limit: { type: 'integer' }, offset: { type: 'integer' } }, required: ['path'], additionalProperties: false },
    'fs.read': { type: 'object', properties: { path: { type: 'string' }, startLine: { type: 'integer' }, endLine: { type: 'integer' } }, required: ['path'], additionalProperties: false },
    'fs.find': { type: 'object', properties: { path: { type: 'string' }, name: { type: 'string' }, extension: { type: 'string' }, modifiedAfter: { type: 'integer' }, modifiedBefore: { type: 'integer' }, limit: { type: 'integer' } }, required: ['path'], additionalProperties: false },
    'fs.grep': { type: 'object', properties: { path: { type: 'string' }, pattern: { type: 'string' }, context: { type: 'integer' }, limit: { type: 'integer' } }, required: ['path', 'pattern'], additionalProperties: false },
    'fs.mkdir': { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
    'fs.write': { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false },
    'fs.append': { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false },
  }
  return actions.filter(action => !dryRun || !['fs.mkdir', 'fs.write', 'fs.append'].includes(action)).map(action => {
    const write = action === 'fs.mkdir' || action === 'fs.write' || action === 'fs.append'
    const result = (input: ActionExecution, values?: Record<string, unknown>, error = 'FS_REQUEST_REJECTED', message?: string): ActionResult => ({
      success: values !== undefined, action, decisionId: input.decisionId, executedAt: Date.now(),
      ...(values ? { data: { kind: 'filesystem', values: { ...values, sourceTrust: 'untrusted_file_content' } } } : { error, message: message ?? error }),
    })
    return {
      action, name: action, llmDescription: `本机文件系统，需认证 Dashboard，path 为授权目录内绝对路径。参数 ${descriptions[action]}`,
      parameters: parameters[action],
      requiresConfirmation: write,
      async execute(input) {
        if (write) return result(input, undefined, 'FS_CONFIRMATION_REQUIRED', '该写操作需通过支持的用户确认流程执行。')
        try {
          const { target } = await authorize(input)
          const args = input.arguments
          const checked = await inspect(target)
          const limit = numberArg(args.limit, 50, 1, 100)
          if (action === 'fs.read') {
            const start = numberArg(args.startLine, 1, 1, LIMIT + 1)
            const end = numberArg(args.endLine, LIMIT + 1, start, LIMIT + 1)
            const snapshot = await file(target, checked.chain)
            const lines = decode(snapshot.bytes, snapshot.truncated).split(/\r?\n/)
            const selected = lines.slice(start - 1, end)
            return result(input, { content: selected.join('\n'), startLine: selected.length ? start : null, endLine: selected.length ? start + selected.length - 1 : null, truncated: snapshot.truncated })
          }
          if (!checked.stat?.isDirectory()) throw new Error('Directory required')
          const offset = numberArg(args.offset, 0, 0, 1999)
          const context = numberArg(args.context, 0, 0, 3)
          const pattern = args.pattern
          if (action === 'fs.grep' && (typeof pattern !== 'string' || !pattern || pattern.length > 256)) throw new Error('Invalid pattern')
          const after = numberArg(args.modifiedAfter, 0, 0, Number.MAX_SAFE_INTEGER)
          const before = numberArg(args.modifiedBefore, Number.MAX_SAFE_INTEGER, after, Number.MAX_SAFE_INTEGER)
          const rows = []
          const files: Array<{ path: string; text: string }> = []
          let entries = 0, bytes = 0, truncated = false
          const deadline = Date.now() + 2500
          async function walk(dir: string, chain: string, depth: number): Promise<void> {
            if ((await inspect(dir)).chain !== chain) throw new Error('Directory changed')
            const listing = await opendir(dir)
            try {
              for await (const entry of listing) {
                if (++entries > 2000 || Date.now() > deadline || rows.length > limit) { truncated = true; break }
                if (!entry.isDirectory() && !entry.isFile()) continue
                const path = absolute(join(dir, entry.name))
                let child
                try { child = await inspect(path) } catch { continue }
                if (!child.chain.startsWith(`${chain}/`)) throw new Error('Directory changed')
                if (action === 'fs.list') {
                  if (entries > offset) rows.push({ name: entry.name, type: child.stat?.isDirectory() ? 'directory' : 'file' })
                } else if (child.stat?.isDirectory()) {
                  if (depth < 8) await walk(path, child.chain, depth + 1)
                  else truncated = true
                } else if (child.stat?.isFile() && child.stat.nlink === 1) {
                  if (action === 'fs.find') {
                    if (typeof args.name === 'string' && !entry.name.includes(args.name)) continue
                    if (typeof args.extension === 'string' && extname(entry.name) !== args.extension) continue
                    if (child.stat.mtimeMs >= after && child.stat.mtimeMs <= before) rows.push({ path, modifiedAt: child.stat.mtimeMs })
                  } else {
                    if (child.stat.size > LIMIT || bytes + child.stat.size > 1024 * 1024 || files.length >= 100) { truncated = true; continue }
                    const snapshot = await file(path, child.chain)
                    if (snapshot.truncated || bytes + snapshot.bytes.length > 1024 * 1024) { truncated = true; continue }
                    bytes += snapshot.bytes.length
                    try { files.push({ path, text: decode(snapshot.bytes) }) } catch { /* skip binary files */ }
                  }
                }
              }
            } finally { await listing.close().catch(() => {}) }
            if ((await inspect(dir)).chain !== chain) throw new Error('Directory changed')
          }
          await walk(target, checked.chain, 0)
          if (action === 'fs.grep') rows.push(...await searchLines(files, pattern as string, context, limit + 1))
          return result(input, { entries: rows.slice(0, limit), truncated: truncated || rows.length > limit, ...(action === 'fs.list' && rows.length > limit ? { nextOffset: offset + limit } : {}) })
        } catch (err) {
          const detail = err instanceof Error ? err.message : ''
          if (detail === 'Unauthorized') return result(input, undefined, 'FS_AUTH_REQUIRED', '本机文件操作需要已认证的 Dashboard 会话。')
          if (detail === 'PATH_OUTSIDE_WORKSPACE' || detail === 'Root unavailable') return result(input, undefined, 'FS_PATH_NOT_AUTHORIZED', '指定路径不在已授权文件目录内或授权目录不可用。')
          return result(input, undefined, 'FS_REQUEST_REJECTED', '文件系统请求未完成；请确认路径可访问并且位于授权目录内。')
        }
      },
      ...(write ? { async prepareConfirmation(input: ActionExecution) {
        const { target, root } = await authorize(input)
        if (target === root || target.toLowerCase().endsWith('.bak')) throw new Error('Protected path')
        const parent = dirname(target)
        const parentState = await inspect(parent)
        const original = await inspect(target, true)
        if (action === 'fs.mkdir' && original.stat) throw new Error('Target exists')
        const content = input.arguments.content
        if (action !== 'fs.mkdir' && (typeof content !== 'string' || Buffer.byteLength(content) > LIMIT || content.includes('\0'))) throw new Error('Invalid content')
        const added = Buffer.from(typeof content === 'string' ? content : '')
        const previous = original.stat ? await file(target, original.chain) : undefined
        if (previous?.truncated) throw new Error('Existing file too large')
        if (previous) decode(previous.bytes)
        const output = action === 'fs.append' && previous ? Buffer.concat([previous.bytes, added]) : added
        if (output.length > LIMIT) throw new Error('Output too large')
        const backup = `${target}.bak`
        if (action === 'fs.write' && previous && (await inspect(backup, true)).stat) throw new Error('Backup exists')
        const summary = `${JSON.stringify(target)}，${original.stat ? '现有文件' : '新建'}${action === 'fs.write' && previous ? '，保留 .bak' : ''}，提交 ${added.length} 字节，SHA-256 ${digest(added)}`
        return { summary, expiresAt: Date.now() + 60_000, async execute() {
          let temporary: string | undefined
          try {
            await authorize(input)
            const recheck = async () => {
              const actual = await inspect(target, true)
              if ((await inspect(parent)).chain !== parentState.chain || actual.chain !== original.chain || !!actual.stat !== !!original.stat) throw new Error('Path changed')
              if (previous) {
                const current = await file(target, actual.chain)
                if (current.truncated || !current.bytes.equals(previous.bytes)) throw new Error('File changed')
              }
            }
            await recheck()
            if (action === 'fs.mkdir') await mkdir(target)
            else if (!previous) await writeFile(target, output, { flag: 'wx', mode: 0o600 })
            else {
              const staged = join(parent, `.carapace-${randomUUID()}.tmp`)
              await writeFile(staged, output, { flag: 'wx', mode: original.stat!.mode & 0o777 })
              temporary = staged
              await recheck()
              if (action === 'fs.write') await writeFile(backup, previous.bytes, { flag: 'wx', mode: 0o600 })
              await recheck()
              await rename(staged, target)
              temporary = undefined
            }
            return result(input, { path: target, bytes: added.length })
          } catch { return result(input, undefined, 'FS_WRITE_FAILED_CHECK_TARGET') }
          finally { if (temporary && await inspect(parent).then(state => state.chain === parentState.chain, () => false)) await unlink(temporary).catch(() => {}) }
        } }
      } } : {}),
    }
  })
}
