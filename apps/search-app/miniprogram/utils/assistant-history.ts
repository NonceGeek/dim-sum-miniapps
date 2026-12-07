import request from './http'
import { assistantMarkdown, displayBlocks, type AssistantBlock } from './assistant-stream'
import { timingActivities, type ToolTiming } from './assistant-progress'
import { auth } from './auth'

export type Conversation = { id: string; title: string; createdAt: string; updatedAt: string }
export type HistoryMessage = { id: string; role: string; metadata?: { kind?: string; timing?: { elapsedMs?: number; tools?: ToolTiming[] } }; parts: { type: string; text?: string; output?: { blocks?: AssistantBlock[] } }[] }
type ConversationList = { conversations: Conversation[] }
type HistoryCache = { version: number; result: ConversationList | null; fetchedAt: number; pending: Promise<ConversationList> | null; revision: number }
let cache: HistoryCache | undefined
function currentCache(): HistoryCache {
  const version = auth.getSessionVersion()
  if (!cache || cache.version !== version) cache = { version, result: null, fetchedAt: 0, pending: null, revision: 0 }
  return cache
}
// Session-scoped memory only: never persist another account's conversations.
export function cachedConversations(): Conversation[] | null { return currentCache().result?.conversations ?? null }
export function invalidateConversations() {
  const state = currentCache()
  state.fetchedAt = 0; state.revision++; state.pending = null
}
export function rememberConversation(id: string, title: string) {
  const state = currentCache()
  if (!state.result) return
  const previous = state.result.conversations.find(item => item.id === id)
  const now = new Date().toISOString()
  state.result = { conversations: [{ id, title: previous?.title || title.slice(0, 30), createdAt: previous?.createdAt || now, updatedAt: now }, ...state.result.conversations.filter(item => item.id !== id)].slice(0, 50) }
  invalidateConversations()
}
export function listConversations(): Promise<ConversationList> {
  const state = currentCache()
  if (state.pending) return state.pending
  if (state.result && Date.now() - state.fetchedAt < 30000) return Promise.resolve(state.result)
  const revision = state.revision
  const pending = request<ConversationList>('/assistant/conversations', { promptLogin: false }).then(result => {
    if (!Array.isArray(result.conversations)) throw new Error('Invalid conversation list')
    if (currentCache() === state && state.revision === revision) { state.result = result; state.fetchedAt = Date.now() }
    return state.revision !== revision && state.result ? state.result : result
  }).finally(() => { if (state.pending === pending) state.pending = null })
  state.pending = pending
  return pending
}
export function loadConversation(id: string) { return request<{ conversation: Conversation; messages: HistoryMessage[] }>(`/assistant/conversations/${encodeURIComponent(id)}`, { promptLogin: false }) }
export async function deleteConversation(id: string) {
  const state = currentCache()
  try { await request(`/assistant/conversations/${encodeURIComponent(id)}`, { method: 'DELETE', promptLogin: false }) }
  catch (error) { if ((error as { statusCode?: number }).statusCode !== 404) throw error }
  if (currentCache() !== state) return
  if (state.result) state.result = { conversations: state.result.conversations.filter(item => item.id !== id) }
  invalidateConversations()
}
export function conversationGroups(conversations: Conversation[], now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const week = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6).getTime()
  return [
    { label: '今天', items: conversations.filter(item => Date.parse(item.updatedAt) >= today) },
    { label: '最近 7 天', items: conversations.filter(item => Date.parse(item.updatedAt) >= week && Date.parse(item.updatedAt) < today) },
    { label: '更早', items: conversations.filter(item => !(Date.parse(item.updatedAt) >= week)) },
  ].filter(group => group.items.length)
}
export function historyRows(messages: HistoryMessage[]) {
  return messages.filter(message => ['user', 'assistant'].includes(message.role)).map(message => {
    const action = message.role === 'user' && message.metadata?.kind === 'action'
    const rawText = message.parts.filter(part => part.type === 'text').map(part => part.text || '').join('\n')
    const text = rawText
    const blocks = displayBlocks(message.parts.flatMap(part => part.type === 'tool-show_blocks' && Array.isArray(part.output?.blocks) ? part.output!.blocks! : []))
      .map(block => block.type === 'text' ? { ...block, nodes: assistantMarkdown(block.markdown || '') } : block)
    const elapsed = message.metadata?.timing?.elapsedMs
    return { id: message.id, role: message.role, action, fromHistory: true, text, nodes: assistantMarkdown(text), blocks, status: '', error: '', elapsed: elapsed === undefined ? '' : (elapsed / 1000).toFixed(1), activities: timingActivities(message.metadata?.timing?.tools), progressOpen: false }
  })
}
