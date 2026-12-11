"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const { rpc, inScene } = require('./transport');
const { quantity, itemDto, signature, error } = require('./model');
const reservations = require('./operation-state');

// 官方会更换槽 6 免单商品的编号（2001 → 2013「每日福利」），按「每日限购的免费商品」语义识别。
const DAILY_LIMIT_TYPE = 1; // mallpb.PurchaseLimit: 1=每日
let cached = null;
const dateKey = () => require('./daily-share').getState().dateKey;

function dailyFreeGift(entry) {
  return !!entry && entry.is_free === true && !!entry.price && BigInt(quantity(entry.price.count)) === 0n
    && entry.purchase_limit?.limit_type === DAILY_LIMIT_TYPE && BigInt(quantity(entry.purchase_limit.limit_count)) > 0n
    && Array.isArray(entry.reward_items) && entry.reward_items.length > 0
    && !entry.ad_only && !entry.share?.share_only && !entry.is_owned;
}

function boughtOut(entry) {
  return !!entry && entry.is_free === true && !!entry.price && BigInt(quantity(entry.price.count)) === 0n
    && entry.purchase_limit?.limit_type === DAILY_LIMIT_TYPE
    && BigInt(quantity(entry.purchase_limit.limit_count)) > 0n
    && BigInt(quantity(entry.purchase_limit.bought_count)) >= BigInt(quantity(entry.purchase_limit.limit_count))
    && !entry.ad_only && !entry.share?.share_only;
}

async function read() {
  const reply = await rpc('canShop', { slot_type: 6, is_manual_open: true, global_scene_id: 2 });
  const goods = Array.isArray(reply?.goods_list) ? reply.goods_list : [];
  const good = goods.find(dailyFreeGift) || goods.find(boughtOut) || null;
  const limit = good?.purchase_limit;
  const limitCount = BigInt(quantity(limit?.limit_count));
  const boughtCount = BigInt(quantity(limit?.bought_count));
  const claimed = !!good && (boughtOut(good) || !!good.is_owned);
  const available = !!good && dailyFreeGift(good) && !!good.is_available && !claimed;
  const reason = claimed ? 'already_claimed' : available ? 'available' : !good ? 'no_gift' : 'unavailable';
  cached = {
    dateKey: dateKey(),
    claimed,
    available,
    hasGift: !!good,
    reason,
    goodsId: good ? quantity(good.goods_id) : null,
    limitCount: String(limitCount),
    boughtCount: String(boughtCount),
    rewards: (good?.reward_items || []).map(itemDto),
  };
  return cached;
}

async function claim(expected) {
  return inScene(() => reservations.forCurrentAccount().withLock(async () => {
    const state = await read();
    if (expected && expected.signature !== JSON.stringify(state)) {
      throw error('RANCH_OFFER_CHANGED', '每日福利状态已变化，请重新确认');
    }
    if (state.claimed || !state.available) {
      return { skipped: true, claimed: state.claimed, reason: state.claimed ? 'already_claimed' : state.reason, rewards: [] };
    }
    return reservations.forCurrentAccount().spend({ target: `ranch:dailyBenefit:${state.dateKey}`, label: '领取牧场每日福利', costs: [], balances: [] }, async () => {
      const reply = await rpc('buyCan', { goods_id: state.goodsId, count: 1 }, true);
      const bought = BigInt(quantity(reply.purchase_limit?.bought_count));
      if (!reply.success || quantity(reply.goods_id) !== state.goodsId
        || signature(Array.isArray(reply.reward_items) ? reply.reward_items : []) !== signature(state.rewards)
        || reply.purchase_limit?.limit_type !== DAILY_LIMIT_TYPE
        || bought <= BigInt(state.boughtCount) || bought > BigInt(state.limitCount)) {
        throw error('RANCH_RESULT_UNKNOWN', '每日福利领取回包未能确认，请刷新核对，勿重复提交');
      }
      const claimed = bought >= BigInt(state.limitCount);
      cached = { ...state, claimed, available: false, reason: claimed ? 'already_claimed' : 'unavailable' };
      return { skipped: false, claimed: true, rewards: reply.reward_items.map(itemDto) };
    });
  }));
}

function getCachedState() {
  return cached?.dateKey === dateKey() ? cached : null;
}

module.exports = { read, claim, getCachedState };
