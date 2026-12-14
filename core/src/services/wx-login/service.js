const crypto = require('node:crypto');
const { getNativeWxLoginCode } = require('./native-protocol');
const { credentialResponseError, describeCallbackDenial } = require('./credential-errors');
const { createAppStoreGuid, registerAppStoreGuid } = require('./appstore-guid');

const QR_CONNECT_URL = 'https://open.weixin.qq.com/connect/qrconnect';
const QR_IMAGE_BASE = 'https://open.weixin.qq.com/connect/qrcode/';
const QR_POLL_URL = 'https://long.open.weixin.qq.com/connect/l/qrconnect';
const CALLBACK_URL = 'https://yybadaccess.3g.qq.com/pc_yyb/pcyyb_oauth';
const LOGIN_BUFFER_URL = 'https://yybadaccess.3g.qq.com/pc_yyb_auth/pcyyb_get_wx_login_buffer_auth';
const REFRESH_TOKEN_URL = 'https://yybadaccess.3g.qq.com/pc_yyb_auth/pcyyb_refresh_token_auth';
const USER_INFO_URL = 'https://yybadaccess.3g.qq.com/pc_yyb/pcyyb_get_user_info';
const OAUTH_APP_ID = 'wxd44977328b36e647';
const USER_AGENT = 'Mozilla/5.0';
const YYB_CLIENT_USER_AGENT = 'YYBAppClient/5.10.8200.6949';
const WECHAT_OAUTH_REFERER = 'https://open.weixin.qq.com/';
const LOGIN_BUFFER_ACCESS_KEY = 'wgrdg373hy26ww2';
const DEFAULT_CREDENTIAL_EXPIRES_IN_SECONDS = 7200;

class WxCredentialRefreshError extends Error {
  constructor(message, rotatedCredential) {
    super(message);
    this.name = 'WxCredentialRefreshError';
    this.rotatedCredential = rotatedCredential;
    if (rotatedCredential) {
      this.refreshtoken = rotatedCredential.refreshToken || '';
      this.accesstoken = rotatedCredential.accessToken || '';
    }
  }
}

function asRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value
    : {};
}

function positiveSeconds(value, fallback = DEFAULT_CREDENTIAL_EXPIRES_IN_SECONDS) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

class CookieJar {
  constructor() {
    this.byDomain = new Map();
  }

  normalizeDomain(value) {
    return String(value || '').trim().toLowerCase().replace(/^\./, '');
  }

  set(host, name, value, domain) {
    const hostName = this.normalizeDomain(host);
    const key = this.normalizeDomain(domain || hostName);
    if (!hostName || !key) return;
    if (domain && hostName !== key && !hostName.endsWith(`.${key}`)) return;
    let bucket = this.byDomain.get(key);
    if (!bucket) {
      bucket = new Map();
      this.byDomain.set(key, bucket);
    }
    bucket.set(name, { value, hostOnly: !domain });
  }

  get(host, name) {
    return this.entries(host).get(name);
  }

  entries(host) {
    const target = this.normalizeDomain(host);
    const result = new Map();
    for (const [domain, bucket] of this.byDomain) {
      for (const [name, cookie] of bucket) {
        if (target === domain || (!cookie.hostOnly && target.endsWith(`.${domain}`))) {
          result.set(name, cookie.value);
        }
      }
    }
    return result;
  }

  header(rawUrl) {
    let host;
    try {
      host = new URL(rawUrl).hostname;
    } catch {
      return '';
    }
    return [...this.entries(host)].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  absorb(rawUrl, headers) {
    let host;
    try {
      host = new URL(rawUrl).hostname;
    } catch {
      return;
    }
    const headerValue = headers.get('set-cookie');
    const values = typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : headerValue ? [headerValue] : [];
    for (const value of values) {
      const parts = String(value || '').split(';');
      const pair = (parts.shift() || '').trim();
      const separator = pair.indexOf('=');
      if (separator <= 0) continue;
      const name = pair.slice(0, separator).trim();
      const cookieValue = pair.slice(separator + 1).trim().replace(/^"([^"]*)"$/, '$1');
      let domain;
      for (const attribute of parts) {
        const index = attribute.indexOf('=');
        if (index > 0 && attribute.slice(0, index).trim().toLowerCase() === 'domain') {
          domain = attribute.slice(index + 1).trim();
        }
      }
      this.set(host, name, cookieValue, domain);
    }
  }

  clear() {
    this.byDomain.clear();
  }
}

function cookieHeader(cookies, url) {
  if (!cookies) return '';
  if (typeof cookies.header === 'function') return cookies.header(url);
  if (cookies instanceof Map) return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  return '';
}

function cookieHeaderValue(value) {
  return String(value || '').replace(/[\r\n;]/g, '');
}

function storeCookies(cookies, headers, url) {
  if (cookies && typeof cookies.absorb === 'function') {
    cookies.absorb(url, headers);
    return;
  }
  const headerValue = headers.get('set-cookie');
  const values = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : headerValue ? [headerValue] : [];
  for (const value of values) {
    const pair = value.split(';', 1)[0].trim();
    const separator = pair.indexOf('=');
    if (separator > 0) {
      const name = pair.slice(0, separator).trim();
      const cookieValue = pair.slice(separator + 1).trim().replace(/^"([^"]*)"$/, '$1');
      cookies.set(name, cookieValue);
    }
  }
}

async function request(url, cookies, init = {}, timeout = 35e3) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    let currentUrl = url;
    let method = init.method || 'GET';
    let body = init.body;
    for (let redirects = 0; redirects <= 5; redirects++) {
      const headers = new Headers(init.headers);
      if (!headers.has('User-Agent')) headers.set('User-Agent', USER_AGENT);
      if (!headers.has('Cookie')) {
        const cookie = cookieHeader(cookies, currentUrl);
        if (cookie) headers.set('Cookie', cookie);
      }
      const response = await fetch(currentUrl, {
        ...init,
        method,
        body,
        headers,
        redirect: 'manual',
        signal: controller.signal,
      });
      if (cookies) storeCookies(cookies, response.headers, currentUrl);
      const location = response.headers.get('location');
      if (response.status < 300 || response.status >= 400 || !location) {
        return {
          status: response.status,
          body: Buffer.from(await response.arrayBuffer()),
          headers: response.headers,
        };
      }
      currentUrl = new URL(location, currentUrl).toString();
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
      }
    }
    throw new Error('Too many redirects while contacting WeChat');
  } finally {
    clearTimeout(timer);
  }
}

function requiredCookie(cookies, name, host) {
  const value = cookies instanceof CookieJar ? cookies.get(host, name) : cookies.get(name);
  if (!value) throw new Error(`WeChat OAuth callback did not provide ${name}`);
  return value;
}

function pickLoginBuffer(data) {
  const source = asRecord(data);
  const snake = asRecord(asRecord(asRecord(source.ext_info).list_s).login_buffer).value;
  const camel = asRecord(asRecord(asRecord(source.extInfo).listS).loginBuffer).value;
  const value = (Array.isArray(snake) ? snake[0] : undefined)
    || (Array.isArray(camel) ? camel[0] : undefined)
    || '';
  return typeof value === 'string' ? value : '';
}

function getWxCredentialSnapshot(session) {
  const src = asRecord(session);
  const openid = String(src.openid || '').trim();
  const loginBuffer = String(src.loginBuffer || '').trim();
  if (!openid || !loginBuffer) {
    throw new Error('WeChat login credential is incomplete');
  }
  const expiresIn = positiveSeconds(src.expiresIn);
  return {
    openid,
    loginBuffer,
    refreshToken: String(src.refreshToken ?? src.refreshtoken ?? '').trim(),
    accessToken: String(src.accessToken ?? src.accesstoken ?? '').trim(),
    loginType: String(src.loginType || 'WX').trim() || 'WX',
    expiresAt: Number(src.expiresAt) || (Date.now() + expiresIn * 1000),
    expiresIn,
    observedAt: Number(src.observedAt) || Date.now(),
  };
}

class WxLoginService {
  constructor(options = {}) {
    this.registerAppStoreGuid = typeof options.registerAppStoreGuid === 'function'
      ? options.registerAppStoreGuid
      : registerAppStoreGuid;
  }

  async createQrSession() {
    const cookies = new CookieJar();
    const guid = createAppStoreGuid();
    await this.registerAppStoreGuid(guid);
    const params = new URLSearchParams({
      appid: OAUTH_APP_ID,
      redirect_uri: `${CALLBACK_URL}?login_type=WX`,
      response_type: 'code',
      scope: 'snsapi_login,snsapi_runtime_pcsdk',
      state: guid,
      fast_login: '1',
      self_redirect: 'true',
    });
    const page = await request(`${QR_CONNECT_URL}?${params}`, cookies);
    if (page.status < 200 || page.status >= 300) {
      throw new Error(`Unable to create WeChat QR session (HTTP ${page.status})`);
    }
    const uuid = /\/connect\/qrcode\/([^"'>\s]+)/.exec(page.body.toString('utf8'))?.[1];
    if (!uuid) throw new Error('Unable to parse the WeChat QR session');
    const qr = await request(`${QR_IMAGE_BASE}${encodeURIComponent(uuid)}`, cookies);
    if (qr.status < 200 || qr.status >= 300) {
      throw new Error(`Unable to download WeChat QR image (HTTP ${qr.status})`);
    }
    return { session: { cookies, uuid, guid }, qr: qr.body };
  }

  async poll(session) {
    if (session.oauthCode) return 'authorized';
    const params = new URLSearchParams({ uuid: String(session.uuid || ''), _: String(Date.now()) });
    const response = await request(`${QR_POLL_URL}?${params}`, session.cookies, {}, 35e3);
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`WeChat QR polling failed (HTTP ${response.status})`);
    }
    const body = response.body.toString('utf8');
    const errcode = /wx_errcode\s*=\s*(\d+)/.exec(body)?.[1];
    if (errcode === '408') return 'waiting';
    if (errcode === '404') return 'scanned';
    if (errcode === '403') return 'cancelled';
    if (errcode === '402') return 'expired';
    if (errcode === '405') {
      const code = /wx_code\s*=\s*'([^']+)'/.exec(body)?.[1];
      if (!code) throw new Error('WeChat authorization response did not include a code');
      session.oauthCode = code;
      return 'authorized';
    }
    throw new Error('Unrecognized WeChat QR polling response');
  }

  async confirm(session) {
    if (!session.oauthCode) throw new Error('Waiting for scan authorization');
    const guid = String(session.guid || '');
    if (!/^[a-f0-9]{32}$/.test(guid)) {
      throw new Error('WeChat OAuth session is missing its App Store GUID; refresh the QR code');
    }
    const callbackHost = new URL(CALLBACK_URL).hostname;
    session.cookies.set(callbackHost, 'guid', guid);
    const params = new URLSearchParams({ login_type: 'WX', code: session.oauthCode, state: guid });
    const callback = await request(`${CALLBACK_URL}?${params}`, session.cookies, {
      headers: {
        'User-Agent': YYB_CLIENT_USER_AGENT,
        'Referer': WECHAT_OAUTH_REFERER,
        'Ual-Access-Guid': guid,
      },
    });
    if (callback.status < 200 || callback.status >= 400) {
      const error = new Error(`WeChat authorization callback failed (HTTP ${callback.status})`);
      error.wxStage = 'oauth_callback';
      error.httpStatus = callback.status;
      if (callback.status === 403) error.denialLabel = describeCallbackDenial(callback.body);
      throw error;
    }
    const openid = requiredCookie(session.cookies, 'openid', callbackHost);
    const accessToken = requiredCookie(session.cookies, 'accesstoken', callbackHost);
    const refreshToken = session.cookies.get(callbackHost, 'refreshtoken') || '';
    const loginType = session.cookies.get(callbackHost, 'logintype') || 'WX';
    const expiresIn = positiveSeconds(session.cookies.get(callbackHost, 'expires_in'));
    const expiresAt = Date.now() + expiresIn * 1000;
    const payload = JSON.stringify({
      extInfo: {
        listS: {
          unionid: { value: [openid] },
          user_id: { value: [openid] },
          access_token: { value: [accessToken] },
        },
        listI: { user_type: { value: [0] } },
      },
    });
    const timestamp = String(Date.now());
    const nonce = String(crypto.randomInt(1e3, 1e4));
    const signature = crypto.createHash('md5')
      .update(`${payload}${timestamp}${LOGIN_BUFFER_ACCESS_KEY}${nonce}`)
      .digest('hex');
    const response = await request(LOGIN_BUFFER_URL, null, {
      method: 'POST',
      body: payload,
      headers: {
        'Content-Type': 'application/json',
        'Ual-Access-Businessid': 'pc_yyb_auth',
        'Ual-Access-Timestamp': timestamp,
        'Ual-Access-Nonce': nonce,
        'Ual-Access-Signature': signature,
        Cookie: `openid=${cookieHeaderValue(openid)}; accesstoken=${cookieHeaderValue(accessToken)}; refreshtoken=${cookieHeaderValue(refreshToken)}`,
      },
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Unable to obtain WeChat login buffer (HTTP ${response.status})`);
    }
    const data = asRecord(JSON.parse(response.body.toString('utf8')));
    const loginBuffer = data.code === 0 ? pickLoginBuffer(data) : '';
    if (typeof loginBuffer !== 'string' || !loginBuffer) {
      throw credentialResponseError('login_buffer', data);
    }
    session.cookies.clear();
    session.openid = openid;
    session.accesstoken = accessToken;
    session.refreshtoken = refreshToken;
    session.accessToken = accessToken;
    session.refreshToken = refreshToken;
    session.loginType = loginType;
    session.expiresIn = expiresIn;
    session.expiresAt = expiresAt;
    session.observedAt = Date.now();
    session.loginBuffer = loginBuffer;
    return { openid, loginBuffer, credential: getWxCredentialSnapshot(session) };
  }

  async fetchUserInfo(session) {
    const accessToken = session && (session.accessToken || session.accesstoken);
    if (!session || !session.openid || !accessToken) {
      throw new Error('登录会话未确认，无法获取用户信息');
    }
    const timestamp = String(Date.now());
    const nonce = String(crypto.randomInt(1e3, 1e4));
    const signature = crypto.createHash('md5').update(`${timestamp}${nonce}`).digest('hex');
    const response = await request(USER_INFO_URL, session.cookies || new Map(), {
      headers: {
        'Ual-Access-Access-Token': accessToken,
        'Ual-Access-Login-Type': '2',
        'Ual-Access-Openid': session.openid,
        'Ual-Access-Businessid': 'pc_yyb',
        'Ual-Access-Guid': String(session.guid || 'web'),
        'Ual-Access-Nonce': nonce,
        'Ual-Access-Requestid': String(crypto.randomInt(1e3, 1e4)),
        'Ual-Access-Signature': signature,
        'Ual-Access-Timestamp': timestamp,
      },
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Unable to fetch WeChat user info (HTTP ${response.status})`);
    }
    return asRecord(JSON.parse(response.body.toString('utf8')));
  }

  async issueCode(session, appId) {
    if (!session || !session.loginBuffer) {
      throw new Error('WeChat login session has not been confirmed');
    }
    return getNativeWxLoginCode(session.loginBuffer, appId);
  }

  /**
   * 用持久化 refreshToken 滚动长凭据。上游轮换成功后，即使随后换 loginBuffer 失败，
   * 调用方也必须通过 onCredentialsRefreshed 或 error.rotatedCredential 保存新 token，避免 40030 断链。
   */
  async refreshLoginBuffer(credential, options = {}) {
    const src = asRecord(credential);
    const openid = String(src.openid || '').trim();
    const refreshToken = String(src.refreshToken ?? src.refreshtoken ?? '').trim();
    if (!openid || !refreshToken) {
      throw new Error('缺少刷新凭证（refreshtoken），请重新扫码登录');
    }
    const accessToken = String(src.accessToken ?? src.accesstoken ?? '').trim();
    const loginType = String(src.loginType || 'WX').trim() || 'WX';

    const payload = JSON.stringify({
      userInfo: { openId: openid, refreshToken, accessToken, loginType },
    });
    const timestamp = String(Date.now());
    const nonce = String(crypto.randomInt(1e3, 1e4));
    const signature = crypto.createHash('md5')
      .update(`${payload}${timestamp}${LOGIN_BUFFER_ACCESS_KEY}${nonce}`)
      .digest('hex');
    const refreshCookies = new Map();
    const response = await request(REFRESH_TOKEN_URL, refreshCookies, {
      method: 'POST',
      body: payload,
      headers: {
        'Content-Type': 'application/json',
        'Ual-Access-Businessid': 'pc_yyb_auth',
        'Ual-Access-Timestamp': timestamp,
        'Ual-Access-Nonce': nonce,
        'Ual-Access-Signature': signature,
        'Cookie': `openid=${cookieHeaderValue(openid)}; accesstoken=${cookieHeaderValue(accessToken)}; refreshtoken=${cookieHeaderValue(refreshToken)}`,
      },
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Unable to refresh WeChat token (HTTP ${response.status})`);
    }
    const data = asRecord(JSON.parse(response.body.toString('utf8')));
    if (data.code !== 0) {
      throw credentialResponseError('refresh_token', data);
    }
    const info = asRecord(data.user_info || data.userInfo || asRecord(data.data).user_info || asRecord(data.data).userInfo);
    const nextAccessToken = String(info.access_token || info.accessToken || info.accesstoken || '');
    const nextRefreshToken = String(info.refresh_token || info.refreshToken || info.refreshtoken || refreshToken);
    if (!nextAccessToken) {
      throw new Error('WeChat refresh_token failed: response missing access_token');
    }

    const rawExpiresIn = info.expires_in ?? info.expiresIn;
    const reportedExpiresIn = Number.parseInt(String(rawExpiresIn ?? ''), 10);
    const expiresIn = Number.isFinite(reportedExpiresIn) && reportedExpiresIn > 0
      ? reportedExpiresIn
      : positiveSeconds(src.expiresIn);
    const nowTs = Date.now();
    const expiresAt = nowTs + expiresIn * 1000;
    const checkpoint = {
      openid,
      loginBuffer: String(src.loginBuffer || ''),
      refreshToken: nextRefreshToken,
      accessToken: nextAccessToken,
      loginType,
      expiresAt,
      expiresIn,
      observedAt: nowTs,
      rotated: nextRefreshToken !== refreshToken || nextAccessToken !== accessToken,
    };

    if (credential && typeof credential === 'object') {
      credential.accesstoken = nextAccessToken;
      credential.refreshtoken = nextRefreshToken;
      credential.accessToken = nextAccessToken;
      credential.refreshToken = nextRefreshToken;
      credential.expiresIn = expiresIn;
      credential.expiresAt = expiresAt;
      credential.observedAt = nowTs;
    }

    if (typeof options.onCredentialsRefreshed === 'function') {
      await options.onCredentialsRefreshed(checkpoint);
    }
    if (typeof options.shouldContinue === 'function' && !options.shouldContinue()) {
      throw new WxCredentialRefreshError('微信凭证刷新已取消', checkpoint);
    }

    const lbPayload = JSON.stringify({
      extInfo: {
        listS: {
          unionid: { value: [openid] },
          user_id: { value: [openid] },
          access_token: { value: [nextAccessToken] },
        },
        listI: { user_type: { value: [0] } },
      },
    });
    const ts2 = String(Date.now());
    const nonce2 = String(crypto.randomInt(1e3, 1e4));
    const sig2 = crypto.createHash('md5')
      .update(`${lbPayload}${ts2}${LOGIN_BUFFER_ACCESS_KEY}${nonce2}`)
      .digest('hex');

    try {
      const lbCookies = new Map();
      const lbResp = await request(LOGIN_BUFFER_URL, lbCookies, {
        method: 'POST',
        body: lbPayload,
        headers: {
          'Content-Type': 'application/json',
          'Ual-Access-Businessid': 'pc_yyb_auth',
          'Ual-Access-Timestamp': ts2,
          'Ual-Access-Nonce': nonce2,
          'Ual-Access-Signature': sig2,
          'Cookie': `openid=${cookieHeaderValue(openid)}; accesstoken=${cookieHeaderValue(nextAccessToken)}; refreshtoken=${cookieHeaderValue(nextRefreshToken)}`,
        },
      });
      if (lbResp.status < 200 || lbResp.status >= 300) {
        throw new Error(`Unable to obtain WeChat login buffer (HTTP ${lbResp.status})`);
      }
      const lbData = asRecord(JSON.parse(lbResp.body.toString('utf8')));
      const loginBuffer = lbData.code === 0 ? pickLoginBuffer(lbData) : '';
      if (typeof loginBuffer !== 'string' || !loginBuffer) {
        throw credentialResponseError('login_buffer', lbData);
      }
      if (credential && typeof credential === 'object') {
        credential.loginBuffer = loginBuffer;
      }
      return {
        ...checkpoint,
        loginBuffer,
        refreshtoken: nextRefreshToken,
        accesstoken: nextAccessToken,
      };
    } catch (error) {
      throw new WxCredentialRefreshError(
        String((error && error.message) || 'Unable to refresh WeChat login buffer'),
        checkpoint,
      );
    }
  }

  destroy(session) {
    if (!session) return;
    if (session.cookies && typeof session.cookies.clear === 'function') session.cookies.clear();
    session.guid = undefined;
    session.uuid = undefined;
    session.oauthCode = undefined;
    session.openid = undefined;
    session.accesstoken = undefined;
    session.refreshtoken = undefined;
    session.accessToken = undefined;
    session.refreshToken = undefined;
    session.loginType = undefined;
    session.expiresIn = undefined;
    session.expiresAt = undefined;
    session.observedAt = undefined;
    session.loginBuffer = undefined;
  }
}

module.exports = {
  WxLoginService,
  WxCredentialRefreshError,
  getWxCredentialSnapshot,
  _test: { CookieJar, cookieHeader, storeCookies, YYB_CLIENT_USER_AGENT, WECHAT_OAUTH_REFERER },
};
