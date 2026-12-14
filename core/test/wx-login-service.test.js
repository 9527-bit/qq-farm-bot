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
      return new Response('<img src="/connect/qrcode/fixture-qr">', { status: 200 });
    }
    if (requestUrl.hostname === 'open.weixin.qq.com' && requestUrl.pathname.includes('/qrcode/')) {
      return new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47]), { status: 200 });
    }
    if (requestUrl.pathname.endsWith('/pc_yyb/pcyyb_oauth')) {
      sequence.push('callback');
      assert.equal(requestUrl.searchParams.get('state'), session.guid);
      assert.equal(requestUrl.searchParams.get('code'), 'fixture-oauth-code');
      assert.equal(headers.get('cookie').split('; ').includes(`guid=${session.guid}`), true);
      assert.equal(headers.get('user-agent'), _test.YYB_CLIENT_USER_AGENT);
      assert.equal(headers.get('referer'), _test.WECHAT_OAUTH_REFERER);
      assert.equal(headers.get('ual-access-guid'), session.guid);
      return new Response('', {
        status: 200,
        headers: setCookieHeaders([
          'openid=fixture-openid',
          'accesstoken=fixture-access-token',
          'refreshtoken=fixture-refresh-token',
          'logintype=WX',
          'expires_in=7200',
          'scope="snsapi_login,snsapi_runtime_pcsdk"',
        ]),
      });
    }
    if (requestUrl.pathname.endsWith('/pcyyb_get_wx_login_buffer_auth')) {
      sequence.push('login_buffer');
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

test('quoted OAuth scope cookies are unwrapped before reuse', () => {
  const cookies = new Map();
  _test.storeCookies(cookies, setCookieHeaders(['scope="snsapi_login,snsapi_runtime_pcsdk"']));
  assert.equal(cookies.get('scope'), 'snsapi_login,snsapi_runtime_pcsdk');
});
