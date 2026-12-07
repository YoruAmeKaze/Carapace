import type { SendResult, ConversationNext } from './conversation.js'

export const CARAPACE_CONVERSATION_ID = 'carapace-main'

export type MessageDirection = 'user' | 'assistant' | 'system'
export type MessageVisibility = 'channel' | 'conversation' | 'private' | 'system'
export type ConversationMessageStatus = 'received' | 'pending' | 'sent' | 'failed' | 'unknown'

export interface ConversationMessage {
  messageId: string
  conversationId: string
  channelSessionId: string
  taskId?: string
  cognitionId?: string
  direction: MessageDirection
  text: string
  source: string
  visibility: MessageVisibility
  sequence?: number
  deliveryStatus: ConversationMessageStatus
  idempotencyKey?: string
  timestamp: number
  externalMessageId?: string
}

export interface ConversationQuery {
  conversationId?: string
  channelSessionId?: string
  taskId?: string
  messageId?: string
  since?: number
  limit?: number
}

export interface ConversationStore {
  append(message: ConversationMessage): ConversationMessage
  get(query: ConversationQuery): ConversationMessage[]
  getByMessageId(messageId: string): ConversationMessage | undefined
  hasIdempotencyKey(key: string): boolean
  removeExpired(before: number): number
}

export type TaskStatus = 'queued' | 'active' | 'interrupted' | 'completed' | 'failed' | 'expired'
export interface CarapaceTask {
  conversationId: string
  taskId: string
  goal: string
  status: TaskStatus
  currentStep?: string
  slots: Record<string, unknown>
  completedActions: Array<{ action: string; fingerprint: string; success: boolean; result?: unknown; at: number }>
  lastAction?: { action: string; fingerprint: string; status: 'success' | 'failure' }
  continuationBudget: { used: number; max: number }
  createdAt: number
  updatedAt: number
  expiresAt: number
}

export type CognitionDecision =
  | { kind: 'message'; text: string; next: ConversationNext }
  | { kind: 'action'; action: string; arguments: Record<string, unknown>; reason: string }
  | { kind: 'wait'; reason: string }
  | { kind: 'complete'; reason?: string }

export interface Cognition {
  cognitionId: string
  conversationId: string
  taskId: string
  requestId: string
  sourceRequest: string
  promptContext?: unknown
  modelOutput?: unknown
  status: 'running' | 'completed' | 'interrupted' | 'failed' | 'expired'
}

export interface ActionExecution {
  actionExecutionId: string
  action: string
  taskId: string
  cognitionId: string
  arguments: Record<string, unknown>
  fingerprint: string
  status: 'running' | 'succeeded' | 'failed' | 'unknown'
  result?: unknown
}

export type { SendResult }
