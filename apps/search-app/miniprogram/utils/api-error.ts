type ApiFailure = {
  code?: string
  statusCode?: number
  data?: { error?: unknown }
}

export function apiErrorCode(error: unknown): string | undefined {
  const body = (error as ApiFailure | null)?.data?.error
  if (body && typeof body === 'object' && 'code' in body && typeof body.code === 'string') return body.code
  return undefined
}

export function apiErrorMessage(error: unknown, fallback: string): string {
  const failure = error as ApiFailure | null
  if (failure?.code === 'NETWORK_ERROR') return '网络连接失败，请检查网络后重试'
  const body = failure?.data?.error
  if (body && typeof body === 'object' && 'message' in body && typeof body.message === 'string' && body.message.trim()) return body.message
  if (failure?.statusCode === 401 || failure?.code === 'AUTH_REQUIRED') return '登录状态已失效，请重新登录'
  if (failure?.code === 'AUTH_CANCELLED') return '登录状态已变化，请重试'
  return fallback
}
