/** 仅返回固定标签。回包文本、未知数字（可能是标识符）和解析错误都不能透传。 */
function describeCallbackDenial(body) {
  if (!Buffer.isBuffer(body) || body.length > 64 * 1024) return '其他响应';
  const text = body.toString('utf8').trim();
  if (!text) return '空响应';
  if (/^<(?:!doctype\s+html|html|head|body)\b/i.test(text)) return '网页响应';
  try {
    const code = JSON.parse(text)?.code;
    if (code === -107 || code === '-107') return '业务码 -107';
    if (code === -109 || code === '-109') return '业务码 -109';
    return '其他 JSON 响应';
  } catch {
    return '其他响应';
  }
}

/** 错误是否来自 refresh_token 成功之后的 login_buffer 阶段。 */
function isLoginBufferStageError(raw) {
  return String(raw || '').toLowerCase().includes('login_buffer failed');
}

/**
 * 微信凭据错误分类：只有明确授权失效才阻断凭据并要求重新扫码，
 * 网络波动、结构异常码（如 -1）仍按可重试失败处理。
 */
function isDefinitiveWxCredentialError(raw) {
  const message = String(raw || '').toLowerCase();
  if (/\b40188\b/.test(message)) return true;
  if (message.includes('授权范围') && (message.includes('失效') || message.includes('无效') || message.includes('重新扫码'))) return true;
  // login_buffer 阶段发生在 refresh_token 已成功轮换之后，说明刷新凭据本身仍有效；
  // 此处的 -101 按可重试处理，避免一次瞬时失败就永久封死自动连回。
  if (/code=-101\b/.test(message) && message.includes('credential response rejected') && !isLoginBufferStageError(message)) return true;
  // 微信侧明确拒绝用已保存的 loginBuffer 换 Code：重试不会恢复，只能重新扫码。
  if (message.includes('manualauth rejected')) return true;
  if (message.includes('40030') || message.includes('42007')) return true;
  if (/refresh[ _-]?token/.test(message) && (message.includes('-109') || message.includes('empty token'))) return true;
  return /(?:invalid|expired)\s+(?:refresh[ _-]*)?(?:token|credential)\b/.test(message)
    || /(?:refresh[ _-]*)?(?:token|credential)\s+(?:is\s+)?(?:expired|invalid)\b/.test(message)
    || /凭证已?(?:过期|失效)/.test(message);
}

/** 换 Code 失败时，是否值得先滚动长凭据再重试一次。 */
function shouldRefreshForCodeError(raw) {
  const message = String(raw || '').toLowerCase();
  return message.includes('manualauth rejected')
    || message.includes('invalid scope')
    || message.includes('授权范围')
    || message.includes('40188')
    || message.includes('40030')
    || message.includes('42007')
    || message.includes('credential expired')
    || message.includes('凭证已失效');
}

/** 日志只保留阶段与数字状态码，避免上游回包回显 token 或 loginBuffer。 */
function credentialResponseError(stage, data) {
  const source = data && typeof data === 'object' ? data : {};
  const rawCode = source.code;
  const code = (typeof rawCode === 'number' || (typeof rawCode === 'string' && /^-?\d+$/.test(rawCode)))
    && Number.isSafeInteger(Number(rawCode))
    ? Number(rawCode)
    : null;
  const reason = code === 40188 ? 'invalid scope' : 'credential response rejected';
  const error = new Error(`WeChat ${stage} failed: code=${code ?? 'unknown'} ${reason}`);
  error.wxStage = stage;
  error.wxCode = code;
  return error;
}

/** 统一脱敏并截断，避免把凭据原文写进账号日志或系统日志。 */
function sanitizeWxCredentialError(raw) {
  let message = String((raw && raw.message) ?? raw ?? '').slice(0, 300);
  message = message.replace(/((?:access[_-]?token|refresh[_-]?token|login[_-]?buffer|token)\s*[=:]\s*)[^,\s;]+/gi, '$1[REDACTED]');
  message = message.replace(/(\btoken\s+)[^\s,;]+/gi, '$1[REDACTED]');
  message = message.replace(/\bBearer\s+[\w.~+/=-]+/gi, 'Bearer [REDACTED]');
  if (message.includes('ManualAuth rejected')) return '微信登录凭证已失效，请在面板重新扫码登录';
  if (message.includes('40188') && message.toLowerCase().includes('invalid scope')) return '微信授权范围已失效，需要重新扫码授权';
  if (
    message.includes('socket read timeout')
    || message.includes('Unable to establish')
    || message.includes('invalid HTTP response')
    || message.includes('fetch failed')
    || message.includes('ECONNREFUSED')
    || message.includes('ETIMEDOUT')
    || message.includes('ENOTFOUND')
  ) {
    return '无法连接微信服务器（网络波动），请稍后重试';
  }
  return message || '未知的微信凭据错误';
}

module.exports = {
  describeCallbackDenial,
  isDefinitiveWxCredentialError,
  isLoginBufferStageError,
  shouldRefreshForCodeError,
  credentialResponseError,
  sanitizeWxCredentialError,
};
