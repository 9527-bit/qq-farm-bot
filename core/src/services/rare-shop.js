const { sendMsgAsync, getUserState } = require('../utils/network');
const { types, waitForProtoReady } = require('../utils/proto');
const { getItemById, getItemImageById } = require('../config/gameConfig');
const { toLong, toNum, log } = require('../utils/utils');

const SHOP_SERVICE = 'gamepb.shoppb.ShopService';
const IAA_SERVICE = 'gamepb.iaapb.IaaService';
const RARE_SHOP_ID = 8;
const AD_UNIT_ID = 10002;
const GOLD_ITEM_ID = 1001;
const DIAMOND_ITEM_ID = 1004;
const BUY_SOURCE = 1;

const CURRENCY_NAMES = {
  1001: '金币',
  1002: '点券',
  1004: '钻石',
  1005: '金豆豆',
};

let operationTail = Promise.resolve();

function serialize(operation) {
  const result = operationTail.then(operation, operation);
  operationTail = result.then(() => undefined, () => undefined);
  return result;
}

function businessError(code, message) {
  return Object.assign(new Error(message), { code });
}

function decodeShop(reply) {
  const goods = Array.isArray(reply?.goods_list) ? reply.goods_list : [];
  return {
    status: toNum(reply?.status),
    goods: goods.map(item => ({
      index: toNum(item?.index),
      itemId: toNum(item?.item_id),
      remaining: toNum(item?.item_count),
      totalLimit: toNum(item?.bought_count),
      priceId: toNum(item?.price_id),
      price: toNum(item?.price),
      discount: String(item?.discount || ''),
    })),
    refreshOptions: (Array.isArray(reply?.refresh_options) ? reply.refresh_options : []).map(option => ({
      id: toNum(option?.id),
      count: toNum(option?.count),
      costId: toNum(option?.cost?.id),
      costCount: toNum(option?.cost?.count),
    })),
    nextRefreshTime: toNum(reply?.rotation?.next_refresh_time),
    adRemaining: toNum(reply?.ad_remaining),
    adUnitId: toNum(reply?.ad_unit_id) || AD_UNIT_ID,
  };
}

async function getShopInfo() {
  await waitForProtoReady();
  const body = types.RefreshShopInfoRequest.encode(types.RefreshShopInfoRequest.create({
    shop_id: toLong(RARE_SHOP_ID),
  })).finish();
  const { body: replyBody } = await sendMsgAsync(SHOP_SERVICE, 'RefreshShopInfo', body);
  return decodeShop(types.RefreshShopInfoReply.decode(replyBody));
}

function enrichShopCatalog(raw, balances = {}) {
  const goods = (raw?.goods || []).map((slot) => {
    const itemInfo = getItemById(slot.itemId);
    const currencyName = CURRENCY_NAMES[slot.priceId] || getItemById(slot.priceId)?.name || `货币${slot.priceId}`;
    const balance = Object.hasOwn(balances, slot.priceId) && Number.isFinite(balances[slot.priceId])
      ? balances[slot.priceId]
      : null;
    const totalLimit = Math.max(slot.totalLimit, slot.remaining);
    const boughtCount = Math.max(0, totalLimit - slot.remaining);
    const affordable = balance === null ? null : balance >= slot.price;
    const available = slot.remaining > 0 && slot.itemId > 0 && slot.priceId > 0 && slot.price >= 0;
    const status = slot.remaining <= 0
      ? 'sold_out'
      : !available
        ? 'unavailable'
        : affordable === false
          ? 'insufficient'
          : 'available';
    const discountText = slot.discount && slot.discount !== '0' && slot.discount !== '10'
      ? `${slot.discount}折`
      : '';
    return {
      index: slot.index,
      remaining: slot.remaining,
      totalLimit,
      boughtCount,
      discount: slot.discount,
      discountText,
      available,
      affordable,
      status,
      reward: {
        id: slot.itemId,
        name: itemInfo?.name || `物品${slot.itemId}`,
        image: getItemImageById(slot.itemId),
        count: 1,
      },
      price: {
        id: slot.priceId,
        name: currencyName,
        count: slot.price,
        balance,
      },
    };
  });

  const nextRefreshSec = Number(raw?.nextRefreshTime) || 0;
  return {
    status: raw?.status || 0,
    adRemaining: Math.max(0, Number(raw?.adRemaining) || 0),
    adUnitId: Number(raw?.adUnitId) || AD_UNIT_ID,
    nextRefreshTime: nextRefreshSec > 1e12 ? nextRefreshSec : nextRefreshSec * 1000,
    goods,
    refreshOptions: raw?.refreshOptions || [],
  };
}

async function readBalances() {
  const state = getUserState() || {};
  const balances = {};
  if (Number.isFinite(Number(state.gold))) balances[GOLD_ITEM_ID] = Math.max(0, Number(state.gold));
  try {
    const { getDiamondBalance } = require('./pay');
    const diamond = await getDiamondBalance();
    if (Number.isFinite(Number(diamond))) balances[DIAMOND_ITEM_ID] = Math.max(0, Number(diamond));
  } catch {
    if (Number.isFinite(Number(state.diamond))) balances[DIAMOND_ITEM_ID] = Math.max(0, Number(state.diamond));
  }
  return balances;
}

async function getRareShopCatalog() {
  const [raw, balances] = await Promise.all([getShopInfo(), readBalances()]);
  return enrichShopCatalog(raw, balances);
}

async function requestAd() {
  await waitForProtoReady();
  const body = types.RequestAdRequest.encode(types.RequestAdRequest.create({
    ad_unit_id: toLong(AD_UNIT_ID),
    scene: 0,
  })).finish();
  const { body: replyBody } = await sendMsgAsync(IAA_SERVICE, 'RequestAd', body);
  const reply = types.RequestAdReply.decode(replyBody);
  const token = String(reply?.token || '');
  if (!token) throw businessError('RARE_SHOP_AD_TOKEN_MISSING', '广告凭据为空，无法刷新稀有商店');
  return token;
}

async function reportAd(token) {
  await waitForProtoReady();
  const body = types.ReportAdRequest.encode(types.ReportAdRequest.create({
    token,
    result: 0,
  })).finish();
  const { body: replyBody } = await sendMsgAsync(IAA_SERVICE, 'ReportAd', body);
  const reply = types.ReportAdReply.decode(replyBody);
  if (reply?.success !== true) throw businessError('RARE_SHOP_AD_REPORT_FAILED', '广告观看未确认，稀有商店尚未刷新');
}

async function refreshWithAd() {
  return serialize(async () => {
    log('稀有商店', '看广告刷新不可用：纯协议客户端无法真实播放广告，服务端只认广告平台回执', {
      module: 'shop', event: '稀有商店广告刷新', result: 'skipped',
    });
    throw businessError(
      'RARE_SHOP_AD_UNAVAILABLE',
      '看广告刷新暂不可用：服务端只认手机端真实播放的广告回执，本工具无法代看广告。请在游戏内看完广告完成换架，回来点击「刷新」即可同步最新货架；自动购买不受影响。',
    );
  });
}

async function buySlot(indexInput, countInput, expected) {
  const index = Number(indexInput);
  const count = Number(countInput);
  if (!Number.isSafeInteger(index) || index <= 0) throw businessError('INVALID_RARE_SHOP_SLOT', '货架位无效');
  if (!Number.isSafeInteger(count) || count <= 0 || count > 999) throw businessError('INVALID_RARE_SHOP_COUNT', '购买数量无效');

  return serialize(async () => {
    await waitForProtoReady();
    const before = await getShopInfo();
    const slot = before.goods.find(item => item.index === index);
    if (!slot) throw businessError('RARE_SHOP_SLOT_STALE', '稀有种子已下架，请刷新后重试');
    if (expected) {
      const wantedItemId = Number(expected.itemId ?? expected.item_id);
      const wantedPriceId = Number(expected.priceId ?? expected.price_id);
      const wantedPrice = Number(expected.price);
      if (wantedItemId > 0 && wantedItemId !== slot.itemId) throw businessError('RARE_SHOP_SLOT_STALE', '稀有种子已变化，请刷新后重试');
      if (wantedPriceId > 0 && wantedPriceId !== slot.priceId) throw businessError('RARE_SHOP_PRICE_CHANGED', '币种已变化，请刷新后重试');
      if (Number.isFinite(wantedPrice) && wantedPrice >= 0 && wantedPrice !== slot.price) throw businessError('RARE_SHOP_PRICE_CHANGED', '价格已变化，请刷新后重试');
    }
    if (slot.remaining <= 0 || slot.priceId <= 0 || slot.price < 0 || slot.itemId <= 0) {
      throw businessError(
        slot.remaining <= 0 && slot.itemId > 0 ? 'RARE_SHOP_SOLD_OUT' : 'RARE_SHOP_SLOT_INVALID',
        slot.remaining <= 0 && slot.itemId > 0 ? '该稀有种子已售罄' : '货架数据不完整，请刷新后重试',
      );
    }
    if (count > slot.remaining) {
      throw businessError('RARE_SHOP_LIMIT_EXCEEDED', `该稀有种子仅剩 ${slot.remaining} 颗`);
    }
    if (slot.totalLimit > 0 && count > slot.totalLimit) {
      throw businessError('RARE_SHOP_LIMIT_EXCEEDED', `该稀有种子限购 ${slot.totalLimit} 颗`);
    }

    const body = types.RefreshShopBuyRequest.encode(types.RefreshShopBuyRequest.create({
      shop_id: toLong(RARE_SHOP_ID),
      source: toLong(BUY_SOURCE),
      index: toLong(index),
      count: toLong(count),
    })).finish();
    const { body: replyBody } = await sendMsgAsync(SHOP_SERVICE, 'RefreshShopBuy', body);
    const reply = types.RefreshShopBuyReply.decode(replyBody);
    const got = reply?.get_item || {};
    if (toNum(got.id) !== slot.itemId) {
      throw businessError('RARE_SHOP_BUY_MISMATCH', '购买结果与货架不符，请打开背包确认');
    }
    const rewardId = toNum(got.id);
    const rewardCount = toNum(got.count) || count;
    const costId = toNum(reply?.cost_item?.id) || slot.priceId;
    const costCount = toNum(reply?.cost_item?.count) || (slot.price * count);
    const shop = await getRareShopCatalog().catch(() => null);
    return {
      purchase: {
        index,
        reward: {
          id: rewardId,
          name: getItemById(rewardId)?.name || `物品${rewardId}`,
          image: getItemImageById(rewardId),
          count: rewardCount,
        },
        cost: {
          id: costId,
          name: CURRENCY_NAMES[costId] || `货币${costId}`,
          count: costCount,
        },
      },
      shop,
    };
  });
}

module.exports = {
  RARE_SHOP_ID,
  AD_UNIT_ID,
  GOLD_ITEM_ID,
  DIAMOND_ITEM_ID,
  BUY_SOURCE,
  decodeShop,
  enrichShopCatalog,
  getShopInfo,
  getRareShopCatalog,
  requestAd,
  reportAd,
  refreshWithAd,
  buySlot,
};
