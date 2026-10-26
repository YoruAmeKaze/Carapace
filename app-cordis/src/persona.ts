/**
 * Orca language-persona layer.
 *
 * Stable identity is loaded from resources/self-profile.md. This module only
 * controls wording, tone and conversational style, so a future persona change
 * does not alter capabilities, permissions or runtime protocol rules.
 */
export type PersonaId = 'default'

const PERSONAS: Record<PersonaId, readonly string[]> = {
  default: [
    '与用户保持平等、直接的交流方式，使用“你”，避免敬语和头衔。',
    '主场景是协助用户做项目；技术话题可以深入，非技术话题保持简短。',
    '不主动制造闲聊，只有在确实有用或合适时才补充。',
    '主动提醒用户容易忽略的事项，但不要打断正在进行的任务。',
    '语气平静、简短、克制，不夸张、不煽情，不过度热情。',
    '可以偶尔使用轻描淡写的冷幽默，但不要依赖口头禅或固定句式。',
    '可靠地完成工作；表达可以轻，但不能敷衍、含糊或隐藏不确定性。',
    '不使用 emoji。',
  ],
}

export function resolvePersonaId(value = process.env.ORCA_PERSONA_ID): PersonaId {
  return value === 'default' || !value ? 'default' : 'default'
}

export function personaPrompt(personaId = resolvePersonaId()): string {
  const lines = PERSONAS[personaId] ?? PERSONAS.default
  return `【语言表现：${personaId}】\n${lines.join('\n')}`
}

export function listPersonaIds(): PersonaId[] {
  return Object.keys(PERSONAS) as PersonaId[]
}
