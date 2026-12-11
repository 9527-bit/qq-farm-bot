const test = require('node:test');
const assert = require('node:assert/strict');

const { selectRemovableLandIds } = require('../src/services/farm-land-analyzer');
const { createAdminRouteHelpers } = require('../src/controllers/admin-route-helpers');

function createMockRes() {
  const res = {
    statusCode: 200,
    body: null,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    locals: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      this.headersSent = true;
      this.writableEnded = true;
      return this;
    },
  };
  return res;
}

test('selectRemovableLandIds skips empty, locked, and 2x2 slave lands while preserving master ids', () => {
  const lands = [
    { id: 1, unlocked: true, status: 'growing', occupiedByMaster: false },
    { id: 2, unlocked: true, status: 'growing', occupiedByMaster: true, masterLandId: 1 },
    { id: 5, unlocked: true, status: 'growing', occupiedByMaster: true, masterLandId: 1 },
    { id: 6, unlocked: true, status: 'growing', occupiedByMaster: true, masterLandId: 1 },
    { id: 3, unlocked: true, status: 'harvestable', occupiedByMaster: false },
    { id: 4, unlocked: true, status: 'dead', occupiedByMaster: false },
    { id: 7, unlocked: true, status: 'empty', occupiedByMaster: false },
    { id: 8, unlocked: false, status: 'locked', occupiedByMaster: false },
    { id: 3, unlocked: true, status: 'harvestable', occupiedByMaster: false },
  ];

  assert.deepEqual(selectRemovableLandIds(lands), [1, 3, 4]);
});

test('sendProviderError logs gateway business errors as warn and unexpected errors as error', () => {
  const warns = [];
  const errors = [];
  const { sendProviderError } = createAdminRouteHelpers({
    store: {},
    userStore: {},
    logger: {
      warn: (msg, meta) => warns.push({ msg, meta }),
      error: (msg, meta) => errors.push({ msg, meta }),
    },
    getProvider: () => null,
  });

  const expectedRes = createMockRes();
  sendProviderError(expectedRes, new Error('账号未运行'));
  assert.equal(expectedRes.statusCode, 200);
  assert.deepEqual(expectedRes.body, { ok: false, error: '账号未运行' });
  assert.equal(warns.length, 0);
  assert.equal(errors.length, 0);

  const gatewayErr = Object.assign(
    new Error('gamepb.plantpb.PlantService.RemovePlant 错误: code=1001059 今日铲除次数已达上限'),
    { name: 'GatewayError', code: '1001059', errorMessage: '今日铲除次数已达上限' },
  );
  const gatewayRes = createMockRes();
  sendProviderError(gatewayRes, gatewayErr);
  assert.equal(gatewayRes.statusCode, 500);
  assert.deepEqual(gatewayRes.body, {
    ok: false,
    error: 'gamepb.plantpb.PlantService.RemovePlant 错误: code=1001059 今日铲除次数已达上限',
  });
  assert.equal(warns.length, 1);
  assert.equal(warns[0].meta.code, '1001059');
  assert.equal(warns[0].meta.errorMessage, '今日铲除次数已达上限');
  assert.equal(errors.length, 0);

  const internalRes = createMockRes();
  sendProviderError(internalRes, new Error('worker crashed unexpectedly'));
  assert.equal(internalRes.statusCode, 500);
  assert.deepEqual(internalRes.body, { ok: false, error: 'worker crashed unexpectedly' });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].meta.error, 'worker crashed unexpectedly');
});
