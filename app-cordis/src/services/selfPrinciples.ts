import { getSelfProfile } from './selfProfileLoader.js'
import { personaPrompt, readPersonaState } from '../persona.js'
import type { ActionExecution, ActionHandler, ActionResult } from '../types/action.js'

/** Read-only Runtime action for Carapace to inspect its own identity and principles. */
export function createSelfPrinciplesHandler(): ActionHandler {
  return {
    name: 'carapace.self_principles',
    action: 'carapace.self_principles',
    llmDescription: '查看 Carapace 当前身份、任务目标和行为原则。参数为 {}；仅返回当前 Runtime 已加载的自我说明。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(decision: ActionExecution): Promise<ActionResult> {
      const persona = personaPrompt()
      const state = readPersonaState()
      const content = [getSelfProfile(), persona].filter(Boolean).join('\n\n')
      return {
        success: true,
        action: decision.action,
        decisionId: decision.decisionId,
        sourceEventId: decision.eventId,
        executedAt: Date.now(),
        message: 'Carapace 当前身份与行为原则已读取。',
        data: {
          kind: 'carapace-self-principles',
          values: {
            content,
            mode: state.enabled ? 'persona' : 'native',
            personaFileConfigured: Boolean(state.filePath),
            personaLoaded: state.enabled,
          },
        },
      }
    },
  }
}

/** Read-only Action that exposes only the currently registered model-facing Actions. */
export function createListActionsHandler(list: () => readonly ActionHandler[]): ActionHandler {
  return {
    name: 'carapace.list_actions',
    action: 'carapace.list_actions',
    llmDescription: '列出当前 Runtime 已提供的可用 Action、用途和参数说明。参数为 {}；需要具体能力时先调用此 Action。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(decision: ActionExecution): Promise<ActionResult> {
      const actions = list()
        .filter((handler) => typeof handler.llmDescription === 'string' && handler.llmDescription.trim())
        .filter((handler) => handler.action !== 'carapace.list_actions')
        .map((handler) => ({ action: handler.action, description: handler.llmDescription!.trim() }))
      return {
        success: true,
        action: decision.action,
        decisionId: decision.decisionId,
        sourceEventId: decision.eventId,
        executedAt: Date.now(),
        message: `当前可用 Action ${actions.length} 项。`,
        data: { kind: 'runtime-action-list', values: { actions } },
      }
    },
  }
}
