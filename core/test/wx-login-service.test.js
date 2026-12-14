const assert = require('node:assert/strict');
const { once } = require('node:events');
const test = require('node:test');
const { WebSocketServer } = require('ws');
const {
  createAppStoreGuid,
  registerAppStoreGuid,
} = require('../src/services/wx-login/appstore-guid');
const { WxLoginService, _test } = require('../src/services/wx-login/service');

function setCookieHeaders(pairs) {
  const headers = new Headers();
  for (const pair of pairs) headers.append('set-cookie', `${pair}; Path=/`);
  return headers;
}

test('App Store GUID is 32 lowercase hex characters and activates using a local WebSocket PING/PONG', async (t) => {
  const guid = createAppStoreGuid();
  assert.match(guid, /^[a-f0-9]{32}$/);

  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const pingPayloads = [];
  server.on('connection', socket => socket.on('ping', payload => pingPayloads.push(payload.toString('utf8'))));
  await registerAppStoreGuid(guid, {
    url: `ws://127.0.0.1:${address.port}/pcyyb/subscribe`,
    timeoutMs: 1000,
  });
  assert.deepEqual(pingPayloads, [JSON.stringify({ guid, type: 2 })]);
});

test('OAuth QR session waits for GUID activation and echoes the same state on the callback', async (t) => {
  const originalFetch = global.fetch;
  const calls = [];
  const sequence = [];
  let session;
  global.fetch = async (url, init = {}) => {
    const requestUrl = new URL(String(url));
    const headers = new Headers(init.headers);
    calls.push({ url: requestUrl, headers, method: init.method || 'GET' });

    if (requestUrl.hostname === 'open.weixin.qq.com' && requestUrl.pathname.endsWith('/qrconnect')) {
      sequence.push('oauth');
      return new Response('<img src="/connect/qrcode/fixture-qr">', {
        status: 200,
        headers: setCookieHeaders([
          'wx_session=fixture-wechat-only; Domain=.weixin.qq.com',
          'wx_host_only=fixture-host-cookie',
        ]),
      });
    }
    if (requestUrl.hostname === 'open.weixin.qq.com' && requestUrl.pathname.includes('/qrcode/')) {
      assert.equal(headers.get('cookie'), 'wx_session=fixture-wechat-only; wx_host_only=fixture-host-cookie');
      return new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47]), { status: 200 });
    }
    if (requestUrl.pathname.endsWith('/pc_yyb/pcyyb_oauth')) {
      sequence.push('callback');
      assert.equal(requestUrl.searchParams.get('state'), session.guid);
      assert.equal(requestUrl.searchParams.get('code'), 'fixture-oauth-code');
      assert.equal(headers.get('cookie').split('; ').includes(`guid=${session.guid}`), true);
      assert.equal(headers.get('cookie').includes('wx_session='), false);
      assert.equal(headers.get('user-agent'), _test.YYB_CLIENT_USER_AGENT);
      assert.equal(headers.get('referer'), _test.WECHAT_OAUTH_REFERER);
      assert.equal(headers.get('ual-access-guid'), session.guid);
      return new Response('', {
        status: 200,
        headers: setCookieHeaders([
          'openid=fixture-openid; Domain=.3g.qq.com',
          'accesstoken=fixture-access-token; Domain=.3g.qq.com',
          'refreshtoken=fixture-refresh-token; Domain=.3g.qq.com',
          'logintype=WX; Domain=.3g.qq.com',
          'expires_in=7200; Domain=.3g.qq.com',
          'scope="snsapi_login,snsapi_runtime_pcsdk"; Domain=.3g.qq.com',
        ]),
      });
    }
    if (requestUrl.pathname.endsWith('/pcyyb_get_wx_login_buffer_auth')) {
      sequence.push('login_buffer');
      const cookieHeader = headers.get('cookie');
      assert.equal(cookieHeader, 'openid=fixture-openid; accesstoken=fixture-access-token; refreshtoken=fixture-refresh-token');
      return new Response(JSON.stringify({
        code: 0,
        ext_info: { list_s: { login_buffer: { value: ['fixture-login-buffer'] } } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (requestUrl.pathname.endsWith('/pc_yyb/pcyyb_get_user_info')) {
      sequence.push('user_info');
      assert.equal(headers.get('ual-access-guid'), session.guid);
      assert.equal(headers.get('ual-access-openid'), 'fixture-openid');
      return new Response(JSON.stringify({ nick_name: 'fixture-user' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fixture request ${requestUrl.pathname}`);
  };
  t.after(() => { global.fetch = originalFetch; });

  const service = new WxLoginService({
    registerAppStoreGuid: async guid => {
      assert.match(guid, /^[a-f0-9]{32}$/);
      sequence.push(`register:${guid}`);
    },
  });
  const qrResult = await service.createQrSession();
  session = qrResult.session;
  assert.equal(Buffer.isBuffer(qrResult.qr), true);
  assert.equal(new URL(calls[0].url).searchParams.get('state'), session.guid);
  assert.equal(sequence[0], `register:${session.guid}`);
  assert.equal(sequence[1], 'oauth');

  session.oauthCode = 'fixture-oauth-code';
  const confirmed = await service.confirm(session);
  assert.equal(confirmed.openid, 'fixture-openid');
  assert.equal(confirmed.loginBuffer, 'fixture-login-buffer');
  assert.equal(confirmed.credential.loginBuffer, 'fixture-login-buffer');
  assert.deepEqual(sequence.slice(-2), ['callback', 'login_buffer']);
  const userInfo = await service.fetchUserInfo(session);
  assert.equal(userInfo.nick_name, 'fixture-user');
  assert.equal(sequence.at(-1), 'user_info');
});

test('QR creation does not contact OAuth when GUID activation fails', async (t) => {
  const originalFetch = global.fetch;
  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls += 1;
    throw new Error('unexpected network request');
  };
  t.after(() => { global.fetch = originalFetch; });

  const service = new WxLoginService({
    registerAppStoreGuid: async () => { throw new Error('fixture activation failure'); },
  });
  await assert.rejects(service.createQrSession(), /fixture activation failure/);
  assert.equal(fetchCalls, 0);
});

test('cookies are scoped to their response domain and quoted values are unwrapped', () => {
  const cookies = new _test.CookieJar();
  _test.storeCookies(
    cookies,
    setCookieHeaders([
      'scope="snsapi_login,snsapi_runtime_pcsdk"; Domain=.weixin.qq.com',
      'wx_session=fixture-wechat-only; Domain=.weixin.qq.com',
      'wx_host_only=fixture-host-cookie',
    ]),
    'https://open.weixin.qq.com/connect/qrconnect',
  );
  assert.equal(cookies.get('open.weixin.qq.com', 'scope'), 'snsapi_login,snsapi_runtime_pcsdk');
  assert.equal(cookies.header('https://long.open.weixin.qq.com/connect/l/qrconnect'), 'scope=snsapi_login,snsapi_runtime_pcsdk; wx_session=fixture-wechat-only');
  assert.equal(cookies.header('https://open.weixin.qq.com/connect/qrcode'), 'scope=snsapi_login,snsapi_runtime_pcsdk; wx_session=fixture-wechat-only; wx_host_only=fixture-host-cookie');
  assert.equal(cookies.header('https://yybadaccess.3g.qq.com/pc_yyb/pcyyb_oauth'), '');
});

test('HTTP 403 ends the QR attempt, suppresses late polls and never echoes the response', async (t) => {
  const adapter = require('../src/services/wx-login-adapter');
  const session = { cookies: new _test.CookieJar(), guid: 'a'.repeat(32), oauthCode: 'fixture-only' };
  t.mock.method(adapter.wxLogin, 'createQrSession', async () => ({ session, qr: Buffer.from('mock') }));
  let release;
  const late = new Promise(resolve => { release = resolve; });
  let polls = 0;
  t.mock.method(adapter.wxLogin, 'poll', async () => ++polls === 1 ? late : 'authorized');
  const requests = t.mock.method(global, 'fetch', async () => new Response('fixture-private-body', {
    status: 403, headers: setCookieHeaders(['mock=fixture-private-header']),
  }));
  const owner = 'fixture-owner';
  const { Data: { Uuid: id } } = await adapter.getQRCode(owner);
  const pending = adapter.checkQR(id, owner);
  const rejected = await adapter.checkQR(id, owner);
  release('authorized');
  const stale = await pending;
  const again = await adapter.checkQR(id, owner);
  assert.equal(rejected.Success, false);
  assert.match(rejected.Message, /HTTP 403/);
  assert.doesNotMatch(JSON.stringify([rejected, stale, again]), /fixture-|a{32}/);
  assert.equal(requests.mock.callCount(), 1);
  assert.equal(polls, 2);
  for (const result of [stale, again]) {
    assert.equal(result.Success, false);
    assert.match(result.Message, /过期/);
  }
  assert.equal(session.oauthCode, undefined);
  assert.equal(session.guid, undefined);
  assert.equal(session.cookies.byDomain.size, 0);
});

test('callback rejection reports only fixed, safe diagnostic labels', async (t) => {
  const adapter = require('../src/services/wx-login-adapter');
  const owner = 'fixture-owner';
  t.mock.method(adapter.wxLogin, 'createQrSession', async () => ({
    session: { cookies: new _test.CookieJar(), guid: 'b'.repeat(32), oauthCode: 'fixture-only' },
    qr: Buffer.from('mock'),
  }));
  t.mock.method(adapter.wxLogin, 'poll', async () => 'authorized');
  const samples = [
    ['{"code":-107,"msg":"RC_NO_AUTH_ERR","token":"fixture-private"}', '业务码 -107'],
    ['{"code":"-107","msg":"fixture-private"}', '业务码 -107'],
    ['{"code":-109,"msg":"fixture-private"}', '业务码 -109'],
    ['{"code":123456,"msg":"fixture-private"}', '其他 JSON 响应'],
    ['{"code":"-107 fixture-private"}', '其他 JSON 响应'],
    ['{"code":[-107]}', '其他 JSON 响应'],
    ['<!doctype html><html>fixture-private</html>', '网页响应'],
    ['   ', '空响应'],
    ['{"code":-107,', '其他响应'],
    ['fixture-private', '其他响应'],
  ];
  let body;
  const requests = t.mock.method(global, 'fetch', async () => new Response(body, {
    status: 403, headers: setCookieHeaders(['mock=fixture-private-header']),
  }));
  for (const [input, label] of samples) {
    body = input;
    const { Data: { Uuid: id } } = await adapter.getQRCode(owner);
    const result = await adapter.checkQR(id, owner);
    assert.deepEqual(result, {
      Success: false,
      ErrorCode: 'WX_CALLBACK_DENIED',
      Message: `微信授权回调被拒绝（HTTP 403，${label}），本次二维码已失效`,
    });
    assert.match((await adapter.checkQR(id, owner)).Message, /过期/);
  }
  assert.equal(requests.mock.callCount(), samples.length);
});
