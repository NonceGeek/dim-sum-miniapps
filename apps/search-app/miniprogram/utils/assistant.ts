import { auth, promptLogin, requireLogin } from './auth'
import request from './http'
import { API } from '../config/api'
import { track } from './analytics'
import { createAssistantStream, type AssistantBlock } from './assistant-stream'
import { activityLabel, timingActivities, type AssistantActivity, type ToolTiming } from './assistant-progress'

export type AssistantContext = { source: 'tab' | 'daily_entry' | 'search_result'; entryId?: string; query?: string }
export type AssistantQuota = { limit: number; used: number; remaining: number }
export type AssistantMessage = { kind: 'text'; text: string } | { kind: 'action'; label: string }
type ChunkTask = WechatMiniprogram.RequestTask & { onChunkReceived(callback: (result: { data: ArrayBuffer }) => void): void }
type ChunkOptions = WechatMiniprogram.RequestOption & { enableChunked: boolean }

const TAB_ROUTES = ['pages/index/index', 'pages/assistant/assistant', 'pages/profile/profile']
let pending: { context: AssistantContext; text?: string } | null = null
export async function openAssistant(host: WechatMiniprogram.Page.Instance<any, any>, context: AssistantContext, text?: string) {
  track('assistant_entry_click', context.query ? { ...context, query: context.query.slice(0, 100) } : context)
  const open = () => {
    pending = { context, text }
    const switchToTab = () => wx.switchTab({ url: '/pages/assistant/assistant', fail: () => { pending = null; wx.showToast({ title: 'AI小助手打开失败，请重试', icon: 'none' }) } })
    // Stacked pages slide a chat page in; switchTab from them would flash the home tab while closing the stack.
    if (TAB_ROUTES.includes(host.route)) switchToTab()
    else wx.navigateTo({ url: '/pages/assistant-chat/assistant-chat', fail: switchToTab })
  }
  // After login the login page emits first and navigates back afterwards; wait until the host is on top again.
  const openWhenOnTop = (tries = 0) => {
    const pages = getCurrentPages()
    if (pages[pages.length - 1] === host) open()
    else if (tries < 40) setTimeout(() => openWhenOnTop(tries + 1), 50)
  }
  if (await requireLogin(host, () => openWhenOnTop())) open()
}
export function takeAssistantEntry() { const value = pending; pending = null; return value }
export function assistantQuota(): Promise<AssistantQuota> { return request('/assistant/quota', { promptLogin: false }) }
export function assistantErrorMessage(error: unknown): string {
  const failure = error as { code?: string; statusCode?: number; data?: { error?: string; code?: string } } | null
  if (failure?.data?.code === 'QUOTA_EXCEEDED') return '今天的提问次数已用完，明天再来'
  if (failure?.code === 'NETWORK_ERROR') return '网络连接失败，请检查网络后重试'
  if (failure?.statusCode === 401 || failure?.code === 'AUTH_REQUIRED') return '登录已过期，请重新登录'
  if (failure?.code === 'AUTH_CANCELLED') return '登录状态已变化，请重试'
  if (failure?.statusCode === 404) return '会话已失效，请新开会话'
  if (failure?.statusCode === 503) return 'AI小助手暂时无法回答，请稍后再试。'
  return failure?.data?.error || 'AI小助手暂时无法回答，请稍后再试。'
}
export type AssistantUpdate = { text: string; blocks: AssistantBlock[]; status: string; activities: AssistantActivity[]; elapsedMs?: number; error?: string }
export function sendAssistant(id: string, message: AssistantMessage, context: AssistantContext, update: (value: AssistantUpdate) => void) {
  let task: WechatMiniprogram.RequestTask | undefined, cancelled = false
  const value: AssistantUpdate = { text: '', blocks: [], status: '思考中…', activities: [] }
  const tools: Record<string, string> = {}
  let finished = false, streamFailed = false
  const emit = () => { if (!cancelled) update({ ...value, activities: value.activities.map(item => ({ ...item })) }) }
  const makeParser = () => createAssistantStream(event => {
    switch (event.type) {
      case 'tool-input-start':
        tools[event.toolCallId] = event.toolName
        value.status = event.toolName === 'search_corpus' ? '正在查资料…' : event.toolName === 'find_cloze_questions' ? '正在出题…' : '正在整理回答…'
        if (activityLabel(event.toolName) && !value.activities.some(item => item.id === event.toolCallId)) value.activities.push({ id: event.toolCallId, tool: event.toolName, label: activityLabel(event.toolName), query: '', state: 'running', startedAt: Date.now(), elapsed: '0.0' })
        break
      case 'tool-input-available': {
        const activity = value.activities.find(item => item.id === event.toolCallId)
        if (activity && typeof event.input?.query === 'string') activity.query = event.input.query.slice(0, 100)
        break
      }
      case 'tool-output-available': {
        if (tools[event.toolCallId] === 'show_blocks' && Array.isArray(event.output?.blocks)) value.blocks = value.blocks.concat(event.output.blocks)
        const activity = value.activities.find(item => item.id === event.toolCallId)
        if (activity) { activity.state = 'done'; activity.elapsed = ((Date.now() - activity.startedAt) / 1000).toFixed(1) }
        break
      }
      case 'text-delta': if (typeof event.delta === 'string') value.text += event.delta; break
      case 'finish': finished = true; value.elapsedMs = event.messageMetadata?.timing?.elapsedMs; value.status = ''; if (!value.activities.length) value.activities = timingActivities(event.messageMetadata?.timing?.tools); break
      case 'error': streamFailed = true; value.error = typeof event.errorText === 'string' ? event.errorText : 'AI小助手暂时无法回答，请稍后再试。'; value.status = ''; break
      default: return
    }
    emit()
  })
  const promise = (async () => {
    const version = auth.getSessionVersion()
    let token = await auth.ensureLogin()
    const sessionValid = () => { if (cancelled || version !== auth.getSessionVersion()) throw Object.assign(new Error('Session changed'), { code: 'AUTH_CANCELLED' }) }
    // Use streaming wherever supported, including DevTools. Never replay a submitted prompt on a stream failure.
    // getAppBaseInfo itself needs 2.20.1; older libraries fall back and then fail the version check.
    const base = (wx as { getAppBaseInfo?: () => { SDKVersion: string } }).getAppBaseInfo
    const { SDKVersion } = base ? base() : wx.getSystemInfoSync()
    const streaming = wx.canIUse('RequestTask.onChunkReceived') && compareVersion(SDKVersion, '2.20.1') >= 0
    async function attempt(): Promise<void> {
      const parser = makeParser()
      sessionValid()
      await new Promise<void>((resolve, reject) => {
        let parseError: unknown, chunks = 0
        const responseBytes: number[] = []
        task = wx.request({ url: `${API.baseUrl}/assistant/chat${streaming ? '' : '?stream=0'}`, method: 'POST', timeout: 60000, enableChunked: streaming,
          header: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, data: { id, message, context },
          success(res) {
            try {
              sessionValid()
              if (res.statusCode < 200 || res.statusCode >= 300) {
                let body: unknown = res.data
                if (body instanceof ArrayBuffer) body = decodeBytes(Array.from(new Uint8Array(body)))
                if ((!body || typeof body !== 'object' || !('error' in body)) && responseBytes.length) body = decodeBytes(responseBytes)
                if (typeof body === 'string') { try { body = JSON.parse(body) } catch (_) { body = {} } }
                reject({ statusCode: res.statusCode, data: body }); return
              }
              if (parseError) throw parseError
              if (streaming) {
                if (!chunks && typeof res.data === 'string') parser.feed(new Uint8Array(utf8Bytes(res.data)).buffer)
                parser.end()
                if (!finished && !streamFailed) throw new Error('Incomplete stream')
              } else {
                const body = res.data as { message?: { text: string; blocks: AssistantBlock[]; timing?: { elapsedMs?: number; tools?: ToolTiming[] } } }
                if (!body.message || typeof body.message.text !== 'string' || !Array.isArray(body.message.blocks)) throw new Error('Invalid response')
                value.text = body.message.text; value.blocks = body.message.blocks; value.elapsedMs = body.message.timing?.elapsedMs; value.activities = timingActivities(body.message.timing?.tools); value.status = ''; emit()
              }
              resolve()
            } catch (error) { reject(error) }
          }, fail() { reject({ code: cancelled ? 'AUTH_CANCELLED' : 'NETWORK_ERROR' }) },
        } as ChunkOptions) as ChunkTask
        if (streaming) (task as ChunkTask).onChunkReceived(({ data }) => {
          try { sessionValid(); chunks++; if (responseBytes.length < 65536) responseBytes.push(...new Uint8Array(data).slice(0, Math.min(4096, 65536 - responseBytes.length))); parser.feed(data) } catch (error) { parseError = error }
        })
      })
    }
    try { await attempt() }
    catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 401) throw error
      sessionValid()
      const current = auth.getAccessToken()
      token = current && current !== token ? current : await auth.refreshAccessToken()
      sessionValid()
      try { await attempt() } catch (retryError) {
        if ((retryError as { statusCode?: number }).statusCode === 401) { auth.clearSession(); throw Object.assign(new Error('Login required'), { code: 'AUTH_REQUIRED' }) }
        throw retryError
      }
    }
  })()
  return { promise, cancel() { cancelled = true; task?.abort() } }
}
function compareVersion(a: string, b: string) { const left = a.split('.').map(Number), right = b.split('.').map(Number); for (let i = 0; i < Math.max(left.length, right.length); i++) { const diff = (left[i] || 0) - (right[i] || 0); if (diff) return diff }; return 0 }
function utf8Bytes(text: string) { const bytes: number[] = []; for (const char of text) { const point = char.codePointAt(0)!; if (point < 128) bytes.push(point); else if (point < 2048) bytes.push(192 | point >> 6, 128 | point & 63); else if (point < 65536) bytes.push(224 | point >> 12, 128 | point >> 6 & 63, 128 | point & 63); else bytes.push(240 | point >> 18, 128 | point >> 12 & 63, 128 | point >> 6 & 63, 128 | point & 63) }; return bytes }
function decodeBytes(bytes: number[]) { try { return decodeURIComponent(bytes.map(byte => '%' + byte.toString(16).padStart(2, '0')).join('')) } catch (_) { return '' } }
export function assistantLogin(host: WechatMiniprogram.Page.Instance<any, any>, resume: () => void) { promptLogin(host, resume) }
