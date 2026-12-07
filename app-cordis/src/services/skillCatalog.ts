import type { ActionHandler } from '../types/action.js'
import type { SkillCatalogService, SkillMetadata } from '../types/skill.js'
import { normalizeCategory } from '../types/category.js'

/** Runtime-only catalog: no static skill metadata or document discovery. */
export function createSkillCatalog(handlers: readonly ActionHandler[] | (() => readonly ActionHandler[])): SkillCatalogService {
  const currentHandlers = (): readonly ActionHandler[] => typeof handlers === 'function' ? handlers() : handlers
  const list = (): SkillMetadata[] => currentHandlers()
    .filter((handler) => typeof handler.llmDescription === 'string' && handler.llmDescription.trim())
    .map((handler) => ({
      id: `runtime-action:${handler.action}`,
      category: normalizeCategory({ domain: 'runtime', subdomain: 'action', function: handler.action }),
      summary: handler.llmDescription!.trim(),
      docPath: '',
      actions: [handler.action],
      risk: 'read_only' as const,
      confirmation: 'none' as const,
      available: true,
      keywords: [handler.action],
    }))

  return {
    list,
    get: (id) => list().find((entry) => entry.id === id),
    resolveAction: (action) => list().find((entry) => entry.actions.includes(action))?.id,
    validateAction: (skillId, action) => {
      if (!action || !/^[A-Za-z][A-Za-z0-9_.-]{1,96}$/u.test(action)) return { ok: false, error: 'invalid action id' }
      if (!skillId) return { ok: true }
      const skill = list().find((entry) => entry.id === skillId)
      if (!skill) return { ok: false, error: `unknown runtime skill: ${skillId}` }
      if (!skill.actions.includes(action)) return { ok: false, error: `action ${action} is not allowed by runtime skill ${skillId}` }
      return { ok: true }
    },
    search: (query, limit = 5) => {
      const terms = query.toLocaleLowerCase().split(/\s+/u).filter(Boolean)
      return list().filter((entry) => terms.some((term) => entry.id.toLocaleLowerCase().includes(term) || entry.summary.toLocaleLowerCase().includes(term) || entry.keywords.some((keyword) => keyword.toLocaleLowerCase().includes(term)))).slice(0, limit)
    },
  }
}
