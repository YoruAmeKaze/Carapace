/** Runtime-owned, one-visible-message conversation protocol. */
export type ConversationNext = 'continue' | 'done' | 'wait'

export type SendResult =
  | { status: 'sent'; ok: true; externalMessageId?: string }
  | { status: 'failed'; ok: false; error: string; retryable: boolean }
  | { status: 'unknown'; ok: false; error: string; retryable: boolean }

export interface ConversationDecision {
  type: 'message'
  text: string
  next: ConversationNext
}

export type ConversationDecisionParseResult =
  | { ok: true; value: ConversationDecision }
  | { ok: false; error: string }

/**
 * Parse the model-owned portion of the conversation protocol.
 * Unknown fields are intentionally ignored; runtime metadata is never parsed
 * from model output.
 */
export function parseConversationDecision(input: string): ConversationDecisionParseResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(input)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, error: `Conversation JSON 解析失败：${detail}` }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Conversation 格式错误：必须是 JSON 对象。' }
  }

  const value = parsed as Record<string, unknown>
  if (value.type !== 'message') {
    return { ok: false, error: 'Conversation 格式错误：type 必须为 message。' }
  }
  if (typeof value.text !== 'string' || !value.text.trim()) {
    return { ok: false, error: 'Conversation 格式错误：text 不能为空。' }
  }
  if (value.next !== 'continue' && value.next !== 'done' && value.next !== 'wait') {
    return { ok: false, error: 'Conversation 格式错误：next 必须为 continue、done 或 wait。' }
  }

  return {
    ok: true,
    value: { type: 'message', text: value.text.trim(), next: value.next },
  }
}
