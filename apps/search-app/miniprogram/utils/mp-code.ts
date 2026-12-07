import { API } from '../config/api'
import request from './http'

export type MpCodeTarget = { target: 'search-app.entry-detail'; params: { entryId: string }; shareId: string | null }

export function parseMpCode(scene = ''): string {
  try {
    const pair = decodeURIComponent(scene).split('&').map(kv => kv.split('=')).find(([key]) => key === 'c')
    return pair && /^[0-9A-Za-z]{10}$/.test(pair[1] || '') ? pair[1] : ''
  } catch (_) { return '' }
}

// No cache or automatic retry: each resolution counts as a scan on the server.
export async function resolveMpCode(code: string): Promise<MpCodeTarget> {
  try {
    const result = await request<MpCodeTarget>(`${API.baseUrl.replace(/\/api\/miniprogram\/?$/, '')}/api/public/mp-code/scene?c=${encodeURIComponent(code)}`, { auth: false })
    if (result.target !== 'search-app.entry-detail' || !result.params?.entryId) throw new Error('Invalid mp-code target')
    return result
  } catch (error) {
    const failure = error as { statusCode?: number; data?: { code?: string } }
    // This endpoint uses a top-level code, unlike Search v2's error.code.
    if (failure.statusCode === 404 || failure.data?.code === 'NOT_FOUND') throw Object.assign(new Error('码不存在'), { code: 'NOT_FOUND' })
    throw error
  }
}

export function mpCodeEnvironment(): { wxScene: number; envVersion?: string } {
  let wxScene = 0
  let envVersion: string | undefined
  try { wxScene = wx.getEnterOptionsSync().scene } catch (_) {
    try { wxScene = wx.getLaunchOptionsSync().scene } catch (_) {}
  }
  try { envVersion = wx.getAccountInfoSync().miniProgram.envVersion } catch (_) {}
  return { wxScene, ...(envVersion ? { envVersion } : {}) }
}
