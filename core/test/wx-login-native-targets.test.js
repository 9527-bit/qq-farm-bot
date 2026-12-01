const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');

const {
  targets,
  rankTargets,
  probeTarget,
  resetNativeProtocolCaches,
} = require('../src/services/wx-login/native-protocol');

const HTTPDNS_FIXTURE = {
  dns: {
    domainlist: [
      {
        name: 'longcloud.weixin.com',
        iplist: [{ ip: '10.0.0.1' }, { ip: '10.0.0.2' }],
        protocollist: [{ name: 'mmtlsovertcp', portlist: [80, 8080] }],
      },
      {
        name: 'shortcloud.weixin.com',
        iplist: [{ ip: '10.0.1.1' }],
        protocollist: [{ name: 'http', portlist: [80] }],
      },
    ],
  },
};

function withFetch(mock, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = original;
      resetNativeProtocolCaches();
    });
}

test('targets() caches HTTPDNS results for both kinds and orders 8080 before 80', async () => {
  resetNativeProtocolCaches();
  let calls = 0;
  await withFetch(async () => {
    calls += 1;
    return { ok: true, json: async () => HTTPDNS_FIXTURE };
  }, async () => {
    const long = await targets('long');
    assert.deepEqual(long, [
      { ip: '10.0.0.1', port: 8080 },
      { ip: '10.0.0.1', port: 80 },
      { ip: '10.0.0.2', port: 8080 },
      { ip: '10.0.0.2', port: 80 },
    ]);
    const short = await targets('short');
    assert.deepEqual(short, [{ ip: '10.0.1.1', port: 80 }]);
    await targets('long');
    assert.equal(calls, 1, 'second and third lookups must be served from cache');
  });
});

test('targets() falls back to built-in lists when HTTPDNS hangs while streaming the body', { timeout: 10000 }, async () => {
  resetNativeProtocolCaches();
  await withFetch(async (_url, init) => ({
    ok: true,
    // 响应头已返回但响应体一直不结束，只有 abort 才能让它失败
    json: () => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')));
    }),
  }), async () => {
    const started = Date.now();
    const list = await targets('long');
    assert.ok(list.length > 0);
    assert.ok(Date.now() - started < 6000, 'HTTPDNS body read must be bounded by the timeout');
  });
});

test('probeTarget() reports RTT for a listening port and -1 for a closed port', async () => {
  const server = net.createServer(socket => socket.destroy());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const rtt = await probeTarget({ ip: '127.0.0.1', port }, 1000);
    assert.ok(rtt >= 0);
  }
  finally {
    await new Promise(resolve => server.close(resolve));
  }
  const closed = await probeTarget({ ip: '127.0.0.1', port }, 1000);
  assert.equal(closed, -1);
});

test('rankTargets() puts reachable targets first by RTT, then pending, then failed', async () => {
  const delays = {
    'a:1': { rtt: 40, at: 5 },
    'b:1': { rtt: 10, at: 10 },
    'c:1': { rtt: -1, at: 1 },
    'd:1': { rtt: 5, at: 2000 }, // 超过宽限期才返回，视为未决
  };
  const list = ['c', 'a', 'd', 'b', 'a'].map(ip => ({ ip, port: 1 }));
  const ranked = await rankTargets(list, {
    timeoutMs: 3000,
    graceMs: 50,
    probe: target => new Promise(resolve => {
      const entry = delays[`${target.ip}:${target.port}`];
      setTimeout(() => resolve(entry.rtt), entry.at);
    }),
  });
  assert.deepEqual(ranked.map(t => t.ip), ['b', 'a', 'd', 'c']);
});

test('rankTargets() keeps the original order when every probe fails', async () => {
  const list = ['x', 'y', 'z'].map(ip => ({ ip, port: 1 }));
  const ranked = await rankTargets(list, { timeoutMs: 200, graceMs: 20, probe: async () => -1 });
  assert.deepEqual(ranked.map(t => t.ip), ['x', 'y', 'z']);
});
