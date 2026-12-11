const { getDataFile } = require('../config/runtime-paths');
const { readJsonFile, writeJsonFileAtomic } = require('./json-db');
const { getServerTimeSec, log, logWarn } = require('../utils/utils');

const RARE_SHOP_STATE_FILE = getDataFile('rare-shop-state.json');
const GOLD_ITEM_ID = 1001;
const DIAMOND_ITEM_ID = 1004;
const RARE_SHOP_CHECK_INTERVAL_MS = 30 * 60 * 1000;

const RARE_SHOP_AUTOMATION_KEYS = [
  'rare_shop_auto_refresh',
  'rare_shop_allow_gold',
  'rare_shop_allow_diamond',
  'rare_shop_purchase_notify',
];

function getChinaDateKey(nowMs = Date.now()) {
  const shifted = new Date(nowMs + 8 * 3600 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function emptyState() {
  return { date: '', refreshed: false, refreshedAt: 0, bought: [] };
}

function slotKey(slot) {
  return `${Math.max(0, Number(slot?.index) || 0)}:${Math.max(0, Number(slot?.reward?.id) || 0)}:${Math.max(0, Number(slot?.price?.count) || 0)}`;
}

function isRareShopAutomationEnabled(automation = {}) {
  return automation.rare_shop_auto_refresh === true;
}

function rareShopConfigChanged(prevAuto = {}, nextAuto = {}) {
  return RARE_SHOP_AUTOMATION_KEYS.some(key => !!prevAuto[key] !== !!nextAuto[key]);
}

function isCurrencyAllowed(currencyId, automation = {}) {
  if (currencyId === GOLD_ITEM_ID) return automation.rare_shop_allow_gold !== false;
  if (currencyId === DIAMOND_ITEM_ID) return automation.rare_shop_allow_diamond === true;
  return false;
}

function normalizeState(raw, dateKey) {
  const base = emptyState();
  if (!raw || typeof raw !== 'object') return { ...base, date: dateKey };
  const sameDay = raw.date === dateKey;
  const bought = Array.isArray(raw.bought)
    ? raw.bought.filter(item => typeof item === 'string')
    : [];
  return {
    date: dateKey,
    refreshed: sameDay && raw.refreshed === true,
    refreshedAt: sameDay && Number(raw.refreshedAt) > 0 ? Number(raw.refreshedAt) : 0,
    bought: sameDay ? [...new Set(bought)] : [],
  };
}

function decideRareShopTick(shop, automation = {}, state = emptyState(), dateKey = getChinaDateKey()) {
  if (!isRareShopAutomationEnabled(automation)) return { skipped: 'disabled', shouldRefresh: false, buyCandidates: [], dateKey };
  const normalized = normalizeState(state, dateKey);
  const bought = new Set(normalized.bought);
  const buyCandidates = (Array.isArray(shop?.goods) ? shop.goods : []).filter((slot) => {
    if (!slot?.available || slot.affordable !== true) return false;
    if (!isCurrencyAllowed(Number(slot?.price?.id) || 0, automation)) return false;
    return !bought.has(slotKey(slot));
  });
  return { shouldRefresh: !normalized.refreshed, buyCandidates, dateKey };
}

function readState(options = {}) {
  const file = options.filePath || RARE_SHOP_STATE_FILE;
  try {
    const raw = readJsonFile(file, () => ({}));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function loadAccountState(accountId, dateKey, options = {}) {
  return normalizeState(readState(options)[accountId], dateKey);
}

function saveAccountState(accountId, state, options = {}) {
  const file = options.filePath || RARE_SHOP_STATE_FILE;
  try {
    const all = readState(options);
    all[accountId] = state;
    writeJsonFileAtomic(file, all);
  } catch (error) {
    logWarn('商城', `稀有商店自动化状态保存失败: ${error.message}`, {
      module: 'shop', event: '稀有商店自动化', result: 'error',
    });
  }
}

async function buySlots(slots, buy, state) {
  const bought = [];
  for (const slot of slots) {
    const index = Math.max(0, Number(slot.index) || 0);
    if (!index) continue;
    const remaining = Math.max(0, Number(slot.remaining) || 0);
    const unitPrice = Math.max(0, Number(slot.price?.count) || 0);
    const balance = Number(slot.price?.balance);
    const affordable = Number.isFinite(balance) && unitPrice > 0 ? Math.floor(balance / unitPrice) : remaining;
    const count = Math.max(0, Math.min(remaining, affordable, 999));
    if (count <= 0) continue;
    try {
      const result = await buy(index, count, {
        itemId: slot.reward?.id,
        priceId: slot.price?.id,
        price: slot.price?.count,
      });
      state.bought.push(slotKey(slot));
      bought.push({ slot, result });
      log('商城', `稀有商店自动购买：${slot.reward?.name || '稀有种子'} x${count}，花费 ${unitPrice * count} ${slot.price?.name || ''}`, {
        module: 'shop', event: '稀有商店自动购买', result: 'success',
        itemId: Number(slot.reward?.id) || 0, currencyId: Number(slot.price?.id) || 0,
      });
    } catch (error) {
      logWarn('商城', `稀有商店自动购买失败: ${error.message}`, {
        module: 'shop', event: '稀有商店自动购买', result: 'error', itemId: Number(slot.reward?.id) || 0,
      });
    }
  }
  return bought;
}

async function checkRareShopTick(options = {}) {
  const automation = options.automation || require('../models/store').getAutomation() || {};
  if (!isRareShopAutomationEnabled(automation)) return { skipped: 'disabled', bought: [], push: null };

  const accountId = String(options.accountId || process.env.FARM_ACCOUNT_ID || 'default');
  const dateKey = options.dateKey || getChinaDateKey();
  const state = loadAccountState(accountId, dateKey, options);
  const rareShop = require('./rare-shop');
  const getShop = options.getShop || rareShop.getRareShopCatalog;
  const refresh = options.refresh || rareShop.refreshWithAd;
  const buy = options.buy || ((index, count, expected) => rareShop.buySlot(index, count, expected));

  let shop;
  try {
    shop = await getShop();
  } catch (error) {
    logWarn('商城', `稀有商店读取失败: ${error.message}`, {
      module: 'shop', event: '稀有商店自动化', result: 'error',
    });
    return { skipped: 'error', bought: [], push: null };
  }

  let decision = decideRareShopTick(shop, automation, state, dateKey);
  const bought = await buySlots(decision.buyCandidates, buy, state);

  let refreshed = false;
  if (decision.shouldRefresh) {
    try {
      shop = await refresh();
      refreshed = true;
      state.refreshed = true;
      state.refreshedAt = (getServerTimeSec() || Math.floor(Date.now() / 1000)) * 1000;
    } catch (error) {
      const unavailable = error?.code === 'RARE_SHOP_AD_UNAVAILABLE';
      logWarn('商城', unavailable
        ? '看广告刷新暂不可用（需在游戏内真实看完广告），今日不再重试；自动购买继续正常执行'
        : `稀有商店广告刷新失败: ${error.message}`, {
        module: 'shop', event: '稀有商店广告刷新', result: 'error',
      });
      if (unavailable) {
        state.refreshed = true;
        state.refreshedAt = (getServerTimeSec() || Math.floor(Date.now() / 1000)) * 1000;
      }
    }
  }

  if (refreshed) {
    decision = decideRareShopTick(shop, automation, state, dateKey);
    bought.push(...await buySlots(decision.buyCandidates, buy, state));
  }
  saveAccountState(accountId, state, options);

  const push = bought.length && automation.rare_shop_purchase_notify === true
    ? {
      title: '稀有商店已自动购买',
      content: bought.map(({ slot, result }) => {
        const reward = result?.purchase?.reward || slot.reward;
        return `${reward?.name || '稀有种子'} x${reward?.count || 1}`;
      }).join('、'),
    }
    : null;
  return { refreshed, bought, push };
}

module.exports = {
  RARE_SHOP_CHECK_INTERVAL_MS,
  RARE_SHOP_AUTOMATION_KEYS,
  GOLD_ITEM_ID,
  DIAMOND_ITEM_ID,
  emptyState,
  slotKey,
  normalizeState,
  isRareShopAutomationEnabled,
  rareShopConfigChanged,
  isCurrencyAllowed,
  decideRareShopTick,
  checkRareShopTick,
};
