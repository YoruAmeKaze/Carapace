import { parentPort, workerData } from 'node:worker_threads'

const { files, pattern, context, limit } = workerData as { files: { path: string; text: string }[]; pattern: string; context: number; limit: number }
try {
  const expression = new RegExp(pattern, 'u')
  const matches = []
  for (const file of files) {
    const lines = file.text.split(/\r?\n/u)
    for (const [index, line] of lines.entries()) {
      if (!expression.test(line)) continue
      const first = Math.max(0, index - context)
      matches.push({ path: file.path, line: index + 1, contextStartLine: first + 1, context: lines.slice(first, index + context + 1).map(text => text.slice(0, 256)) })
      if (matches.length >= limit) break
    }
    if (matches.length >= limit) break
  }
  parentPort?.postMessage(matches)
} catch { parentPort?.postMessage(null) }
