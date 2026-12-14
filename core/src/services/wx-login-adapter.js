const crypto = require('node:crypto');
const { createModuleLogger } = require('./logger');
const { TARGET_APP_ID } = require('./wx-login/constants');
const {
  sanitizeWxCredentialError,
  shouldRefreshForCodeError,
} = require('./wx-login/credential-errors');
const { wxCredentialStore } = require('./wx-login/credential-store');
const { WxLoginService } = require('./wx-login/service');

/**
 * 微信登录适配层（vxcode 风格接口）
 * 内部实现：纯 Node 进程内应用宝协议（wx-login service，MMTLS）
 */
const { getAccounts, addOrUpdateAccount } = require('../models/store');

const logger = createModuleLogger('wx-login-adapter');
const WX_SESSION_TTL_MS = 300 * 1000;
const wxLogin = new WxLoginService();
// uuid -> { owner, session, openid, loginBuffer, credential, createdAt }
const wxSessions = new Map();
const farmCodeRequests = new Map();
const credentialOperations = new Map();

function asRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value
    : {};
}

function errorMessage(error) {
  if (error instanceof Error) {
    if (error.cause && error.cause.message) {
      return `${error.message} (${error.cause.message})`;
    }
    return error.message;
  }
  return String(error);
}

function findAccountByWxid(openid, accountId = '') {
  if (!openid) return null;
  const list = typeof getAccounts === 'function' ? getAccounts() : { accounts: [] };
  const accounts = Array.isArray(list) ? list : (list.accounts || []);
  if (accountId) {
    return accounts.find(account => account && String(account.id) === String(accountId)
      && String(account.wxid || '') === String(openid)) || null;
  }
  return accounts.find(account => account && String(account.wxid || '') === String(openid)) || null;
}

function cleanupExpiredSessions() {
  const now = Date.now();
  for (const [uuid, entry] of wxSessions) {
    if (now - entry.createdAt > WX_SESSION_TTL_MS) {
      wxSessions.delete(uuid);
    }
  }
}

async function withAccountCredentialLock(openid, accountId, operation) {
  const key = accountId ? `account:${String(accountId)}` : `openid:${String(openid)}`;
  const previous = credentialOperations.get(key) || Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  credentialOperations.set(key, current);
  try {
    return await current;
  } finally {
    if (credentialOperations.get(key) === current) {
      credentialOperations.delete(key);
    }
  }
}

function findOwnedWxSession(sessionId, openid, owner, requireLoginBuffer = false) {
  cleanupExpiredSessions();
  const uuid = String(sessionId || '');
  const targetOpenid = String(openid || '');
  const targetOwner = String(owner || '');
  const entry = wxSessions.get(uuid);
  if (!entry || !uuid || !targetOpenid || !targetOwner) return null;
  if (String(entry.owner || '') !== targetOwner || String(entry.openid || '') !== targetOpenid) {
    return null;
  }
  if (requireLoginBuffer && !entry.loginBuffer) return null;
  return { uuid, entry };
}

function buildPendingWxInfo(matched) {
  if (!matched) return null;
  const { uuid, entry } = matched;
  const cred = entry.credential || {};
  return {
    sessionId: uuid,
    loginBuffer: String(entry.loginBuffer || ''),
    refreshtoken: entry.refreshtoken || '',
    accesstoken: entry.accesstoken || '',
    avatar: entry.avatar || '',
    nickname: entry.nickname || '',
    credential: {
      openid: String(entry.openid || cred.openid || ''),
      loginBuffer: String(entry.loginBuffer || cred.loginBuffer || ''),
      refreshToken: String(entry.refreshtoken || cred.refreshToken || ''),
      accessToken: String(entry.accesstoken || cred.accessToken || ''),
      loginType: String(cred.loginType || 'WX'),
      expiresAt: Number(cred.expiresAt) || 0,
      expiresIn: Number(cred.expiresIn) || 7200,
      observedAt: Number(cred.observedAt) || Date.now(),
    },
  };
}

function pickUserInfoValue(info, keys) {
  const source = asRecord(info);
  for (const k of keys) {
    const v = source[k];
    if (typeof v === 'string' && v) return v;
  }
  const nested = asRecord(asRecord(source.ext_info).list_s);
  if (Object.keys(nested).length > 0) {
    for (const k of keys) {
      const v = nested[k];
      if (typeof v === 'string' && v) return v;
      const value = asRecord(v).value;
      if (Array.isArray(value)) {
        const first = value.find(item => typeof item === 'string' && item.length > 0);
        if (first !== undefined) return first;
      }
    }
  }
  return '';
}

function isAllowedAvatarUrl(url) {
  if (typeof url !== 'string') return false;
  if (!/^https:\/\//i.test(url)) return false;
  try {
    const host = new URL(url).hostname;
    return host === 'qlogo.cn' || host.endsWith('.qlogo.cn');
  } catch {
    return false;
  }
}

function peekPendingWxInfo(sessionId, openid, owner) {
  return buildPendingWxInfo(findOwnedWxSession(sessionId, openid, owner, true));
}

function consumePendingWxInfo(sessionId, openid, owner) {
  const id = String(sessionId || '');
  const targetOpenid = String(openid || '');
  const entry = wxSessions.get(id);
  if (!entry || entry.openid !== targetOpenid || String(entry.owner || '') !== String(owner || '')) {
    return false;
  }
  wxSessions.delete(id);
  return true;
}

function persistRotatedToStore(account, patch) {
  if (!account || !account.id) return;
  const existing = wxCredentialStore.get(account.id);
  if (existing) {
    wxCredentialStore.update(account.id, patch);
    return;
  }
  if (patch.loginBuffer && account.wxid) {
    wxCredentialStore.set(account.id, {
      openid: String(account.wxid),
      ...patch,
    });
    return;
  }
  if (typeof addOrUpdateAccount === 'function') {
    const legacyPatch = {};
    if (patch.loginBuffer) legacyPatch.loginBuffer = patch.loginBuffer;
    if (patch.refreshToken) legacyPatch.refreshtoken = patch.refreshToken;
    if (patch.accessToken) legacyPatch.accesstoken = patch.accessToken;
    if (Object.keys(legacyPatch).length > 0) {
      addOrUpdateAccount({ id: account.id, ...legacyPatch });
    }
  }
}

async function getQRCode(owner) {
  if (!owner) return { Success: false, Message: '缺少登录用户信息' };
  cleanupExpiredSessions();
  try {
    const { session, qr } = await wxLogin.createQrSession();
    const uuid = crypto.randomBytes(16).toString('hex');
    wxSessions.set(uuid, { owner: String(owner || ''), session, createdAt: Date.now() });
    return {
      Success: true,
      Data: {
        Uuid: uuid,
        QrBase64: qr.toString('base64'),
      },
    };
  } catch (error) {
    return { Success: false, Message: `获取二维码失败: ${errorMessage(error)}` };
  }
}

async function checkQR(uuid, owner) {
  const sessionId = String(uuid || '');
  const entry = wxSessions.get(sessionId);
  if (!entry || String(entry.owner || '') !== String(owner || '')) {
    return { Success: false, Message: '二维码已过期，请重新获取' };
  }
  if (Date.now() - entry.createdAt > WX_SESSION_TTL_MS) {
    wxSessions.delete(sessionId);
    return { Success: false, Message: '二维码已过期，请重新获取' };
  }
  try {
    const status = await wxLogin.poll(entry.session);
    // A concurrent check may have invalidated this QR while the poll was pending.
    if (wxSessions.get(sessionId) !== entry) {
      return { Success: false, Message: '二维码已过期，请重新获取' };
    }
    switch (status) {
      case 'waiting':
        return { Success: true, Data: { status: 0 } };
      case 'scanned':
        return { Success: true, Data: { status: 1 } };
      case 'authorized': {
        if (!entry.confirmed) {
          if (!entry.confirmPromise) {
            entry.confirmPromise = (async () => {
              const { openid, credential } = await wxLogin.confirm(entry.session);
              entry.openid = openid;
              entry.loginBuffer = entry.session.loginBuffer;
              entry.refreshtoken = entry.session.refreshToken || '';
              entry.accesstoken = entry.session.accessToken || '';
              entry.credential = credential;
              try {
                const info = await wxLogin.fetchUserInfo(entry.session);
                entry.nickname = pickUserInfoValue(info, ['nick_name']) || '';
                entry.avatar = pickUserInfoValue(info, ['head_img_url', 'head_url', 'headimgurl', 'avatar']) || '';
              } catch (error) {
                logger.warn('fetch wx user info failed', { error: errorMessage(error) });
              }
            })();
          }
          try {
            await entry.confirmPromise;
            entry.confirmed = true;
          } catch (error) {
            if (error?.wxStage === 'oauth_callback' && error.httpStatus === 403) {
              if (wxSessions.get(sessionId) === entry) {
                wxSessions.delete(sessionId);
                wxLogin.destroy(entry.session);
              }
              return {
                Success: false,
                ErrorCode: 'WX_CALLBACK_DENIED',
                Message: `微信授权回调被拒绝（HTTP 403，${error.denialLabel || '其他响应'}），本次二维码已失效`,
              };
            }
            entry.confirmPromise = null;
            throw error;
          }
        }
        return {
          Success: true,
          Data: {
            acctSectResp: {
              userName: entry.openid,
              nickName: entry.nickname || '微信用户',
            },
          },
        };
      }
      case 'cancelled':
        return { Success: false, Message: '用户取消扫码' };
      case 'expired':
        wxSessions.delete(sessionId);
        return { Success: false, Message: '二维码已过期，请重新获取' };
      default:
        return { Success: false, Message: `未知状态: ${status}` };
    }
  } catch (error) {
    return { Success: false, Message: `检查登录状态失败: ${sanitizeWxCredentialError(error)}` };
  }
}

async function issueFarmCode(openid, options = {}) {
  if (!openid) return { Success: false, Message: '缺少 openid' };
  try {
    let loginBuffer = '';
    let refreshToken = '';
    let accessToken = '';
    let loginType = 'WX';
    let expiresIn = 7200;
    let entryAvatar = '';

    const matchedSession = options.sessionId
      ? findOwnedWxSession(options.sessionId, openid, options.owner)
      : null;
    if (options.sessionId && !matchedSession) {
      return { Success: false, Message: '扫码会话无效或已过期，请重新扫码' };
    }

    const sessionEntry = matchedSession && matchedSession.entry;
    if (sessionEntry) {
      if (sessionEntry.loginBuffer) loginBuffer = String(sessionEntry.loginBuffer);
      if (sessionEntry.refreshtoken) refreshToken = String(sessionEntry.refreshtoken);
      if (sessionEntry.accesstoken) accessToken = String(sessionEntry.accesstoken);
      if (sessionEntry.credential) {
        loginType = String(sessionEntry.credential.loginType || 'WX');
        expiresIn = Number(sessionEntry.credential.expiresIn) || 7200;
      }
      if (sessionEntry.avatar) entryAvatar = String(sessionEntry.avatar);
    }

    const account = sessionEntry ? null : findAccountByWxid(openid, options.accountId);
    const storedRecord = !sessionEntry && account ? wxCredentialStore.get(account.id) : null;
    if (!sessionEntry && storedRecord) {
      loginBuffer = String(storedRecord.loginBuffer || '');
      refreshToken = String(storedRecord.refreshToken || '');
      accessToken = String(storedRecord.accessToken || '');
      loginType = String(storedRecord.loginType || 'WX');
      expiresIn = Number(storedRecord.expiresIn) || 7200;
    } else if (!sessionEntry && account) {
      if (!loginBuffer && account.loginBuffer) loginBuffer = String(account.loginBuffer);
      if (!refreshToken && account.refreshtoken) refreshToken = String(account.refreshtoken);
      if (!accessToken && account.accesstoken) accessToken = String(account.accesstoken);
    }

    if (!loginBuffer) {
      return { Success: false, Message: '缺少登录凭证（loginBuffer），请重新扫码登录' };
    }

    let code = '';
    let refreshedSnapshot = null;
    try {
      code = await wxLogin.issueCode({ loginBuffer }, TARGET_APP_ID);
    } catch (issueError) {
      const msg = errorMessage(issueError);
      if (refreshToken && shouldRefreshForCodeError(msg)) {
        try {
          const refreshed = await wxLogin.refreshLoginBuffer({
            openid: String(openid),
            loginBuffer,
            refreshToken,
            accessToken,
            loginType,
            expiresIn,
          }, {
            onCredentialsRefreshed: async (checkpoint) => {
              if (account) persistRotatedToStore(account, checkpoint);
            },
          });
          refreshedSnapshot = refreshed;
          loginBuffer = refreshed.loginBuffer;
          refreshToken = refreshed.refreshToken;
          accessToken = refreshed.accessToken || accessToken;
          if (sessionEntry) {
            sessionEntry.loginBuffer = loginBuffer;
            sessionEntry.refreshtoken = refreshToken;
            sessionEntry.accesstoken = accessToken;
            sessionEntry.credential = {
              ...(sessionEntry.credential || {}),
              ...refreshed,
            };
          }
          code = await wxLogin.issueCode({ loginBuffer }, TARGET_APP_ID);
        } catch (refreshError) {
          if (account && refreshError && refreshError.rotatedCredential) {
            persistRotatedToStore(account, refreshError.rotatedCredential);
          }
          return {
            Success: false,
            Message: `获取 Code 失败: ${sanitizeWxCredentialError(refreshError)}（自动续期失败，请重新扫码登录）`,
          };
        }
      } else {
        return { Success: false, Message: `获取 Code 失败: ${sanitizeWxCredentialError(msg)}` };
      }
    }

    if (!code) {
      return { Success: false, Message: '获取 Code 失败（服务端未返回 code）' };
    }

    if (account && refreshedSnapshot) {
      persistRotatedToStore(account, refreshedSnapshot);
    }
    if (account && entryAvatar && entryAvatar !== account.avatar && typeof addOrUpdateAccount === 'function') {
      try {
        addOrUpdateAccount({ id: account.id, avatar: entryAvatar });
      } catch (error) {
        logger.warn('persist account avatar failed', { openid, error: errorMessage(error) });
      }
    }

    return { Success: true, Data: { code } };
  } catch (error) {
    return { Success: false, Message: `获取 Code 失败: ${sanitizeWxCredentialError(error)}` };
  }
}

async function getFarmCode(openid, options = {}) {
  const targetOpenid = String(openid || '');
  if (!targetOpenid) return { Success: false, Message: '缺少 openid' };
  const requestKey = `${targetOpenid}:${options.sessionId || `account:${options.accountId || ''}`}`;
  const inFlight = farmCodeRequests.get(requestKey);
  if (inFlight) return inFlight;
  const operation = () => issueFarmCode(targetOpenid, options);
  const request = (options.accountId
    ? withAccountCredentialLock(targetOpenid, options.accountId, operation)
    : operation()).finally(() => {
    if (farmCodeRequests.get(requestKey) === request) {
      farmCodeRequests.delete(requestKey);
    }
  });
  farmCodeRequests.set(requestKey, request);
  return request;
}

async function getAccountAvatar(openid) {
  if (!openid) return null;
  const account = findAccountByWxid(openid);
  const storedAvatar = account && account.avatar;
  if (storedAvatar && isAllowedAvatarUrl(storedAvatar)) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        const response = await fetch(storedAvatar, { signal: controller.signal });
        if (response.ok) return response;
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      logger.warn('native avatar download failed', { openid, error: errorMessage(error) });
    }
  }
  return null;
}

async function keepWxCredentialAlive(acc) {
  const account = asRecord(acc);
  const stored = account.id ? wxCredentialStore.get(account.id) : null;
  const openid = String((stored && stored.openid) || account.wxid || '').trim();
  const refreshToken = String((stored && stored.refreshToken) || account.refreshtoken || '').trim();
  const loginBuffer = String((stored && stored.loginBuffer) || account.loginBuffer || '').trim();
  if (!openid || !refreshToken || !loginBuffer) {
    return { Success: false, Message: '缺少微信凭证（refreshtoken/loginBuffer），请重新扫码登录' };
  }
  return withAccountCredentialLock(openid, account.id, async () => {
    const latestStored = account.id ? wxCredentialStore.get(account.id) : null;
    const latestAccount = findAccountByWxid(openid, account.id) || account;
    const credential = latestStored || {
      openid,
      loginBuffer: String(latestAccount.loginBuffer || loginBuffer),
      refreshToken: String(latestAccount.refreshtoken || refreshToken),
      accessToken: String(latestAccount.accesstoken || ''),
      loginType: 'WX',
      expiresIn: 7200,
    };
    try {
      const refreshed = await wxLogin.refreshLoginBuffer(credential, {
        onCredentialsRefreshed: async (checkpoint) => {
          persistRotatedToStore(latestAccount, checkpoint);
        },
      });
      persistRotatedToStore(latestAccount, refreshed);
      logger.info('wx credential keepalive ok', { accountId: account.id });
      return { Success: true };
    } catch (error) {
      if (error && error.rotatedCredential) {
        persistRotatedToStore(latestAccount, error.rotatedCredential);
      }
      const message = sanitizeWxCredentialError(error);
      logger.warn('keepWxCredentialAlive failed', { accountId: account.id, error: message });
      return { Success: false, Message: message };
    }
  });
}

module.exports = {
  checkQR,
  consumePendingWxInfo,
  getAccountAvatar,
  getFarmCode,
  getQRCode,
  keepWxCredentialAlive,
  peekPendingWxInfo,
  withAccountCredentialLock,
  wxLogin,
};
