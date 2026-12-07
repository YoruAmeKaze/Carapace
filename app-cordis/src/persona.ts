/** Optional user-owned persona layer. Unset means native/whiteboard mode. */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export type PersonaId = 'file'
const MAX_PERSONA_BYTES = 32 * 1024
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

function resolvePersonaFile(value = process.env.CARAPACE_PERSONA_FILE): string {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  return path.isAbsolute(raw) ? raw : path.resolve(projectRoot, raw)
}

export interface PersonaState {
  enabled: boolean
  filePath: string | null
  content: string
  error?: string
}

export function readPersonaState(value = process.env.CARAPACE_PERSONA_FILE): PersonaState {
  const filePath = resolvePersonaFile(value)
  if (!filePath) return { enabled: false, filePath: null, content: '' }
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) throw new Error('persona path is not a file')
    if (stat.size > MAX_PERSONA_BYTES) throw new Error(`persona file exceeds ${MAX_PERSONA_BYTES} bytes`)
    const content = fs.readFileSync(filePath, 'utf8').trim()
    return { enabled: Boolean(content), filePath, content }
  } catch (error) {
    return { enabled: false, filePath, content: '', error: error instanceof Error ? error.message : String(error) }
  }
}

export function resolvePersonaId(): PersonaId | null {
  return readPersonaState().enabled ? 'file' : null
}

export function personaPrompt(): string {
  const state = readPersonaState()
  return state.enabled ? `【用户人格配置】\n${state.content}` : ''
}

export function listPersonaIds(): PersonaId[] {
  return resolvePersonaId() ? ['file'] : []
}
