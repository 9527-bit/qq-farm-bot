const SILENT_BACKEND_ERRORS = new Set([
  '账号未运行',
  'API Timeout',
  'Request Timeout',
])

const GATEWAY_ERROR_PREFIX_PATTERN = /^gamepb\.[\w.]+\s*错误:\s*code=(-?\d+)/

export function formatBackendErrorMessage(rawError: unknown): string {
  const message = String(rawError ?? '').trim()
  if (!message)
    return ''

  const match = message.match(GATEWAY_ERROR_PREFIX_PATTERN)
  if (!match)
    return message

  const code = match[1]
  const detail = message.slice(match[0].length).trim()
  if (detail)
    return `${detail}（错误码 ${code}）`
  return `游戏服务拒绝操作（错误码 ${code}）`
}

export function resolveApiErrorToastMessage(error: any): string | null {
  const response = error?.response
  if (!response)
    return null

  const status = Number(response.status) || 0
  const statusText = String(response.statusText || '').trim()
  const rawBackendError = String(response.data?.error || response.data?.message || '').trim()

  if (status >= 500) {
    if (SILENT_BACKEND_ERRORS.has(rawBackendError))
      return null

    const formatted = formatBackendErrorMessage(rawBackendError)
    if (formatted)
      return formatted

    return statusText ? `服务器错误 ${status} ${statusText}` : `服务器错误 ${status}`
  }

  const formatted = formatBackendErrorMessage(rawBackendError)
  return formatted || '请求失败，请联系管理员'
}
