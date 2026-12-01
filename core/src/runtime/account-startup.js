const { isWxPlatform } = require('../services/wx-login/constants');

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

function createAccountStartupService(deps) {
  const {
    store,
    credentialStore,
    refreshCodeForStartup,
    startWorker,
  } = deps;

  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const addAccountLog = typeof deps.addAccountLog === 'function' ? deps.addAccountLog : () => {};
  const concurrency = Math.max(1, Math.min(4, Math.floor(Number(deps.concurrency) || 2)));
  const startDelayMs = Math.max(0, Math.floor(Number(deps.startDelayMs) || 0));

  function safeLog(tag, msg, extra = {}) {
    try { log(tag, msg, extra); } catch {}
  }

  function safeAccountLog(action, msg, accountId, accountName) {
    try { addAccountLog(action, msg, accountId, accountName); } catch {}
  }

  function findAccount(accountId) {
    const id = String(accountId || '').trim();
    try {
      const data = store.getAccounts();
      const accounts = Array.isArray(data && data.accounts) ? data.accounts : [];
      return accounts.find(item => String((item && item.id) || '') === id) || null;
    } catch {
      return null;
    }
  }

  /**
   * 启动前准备账号：非微信账号或刚扫码获得的新 Code 直接沿用；
   * 已绑定长凭据的微信账号必须换取全新 Code，失败时返回 null（绝不重放一次性旧 Code）。
   */
  async function prepareAccountForStart(accountId, options = {}) {
    const id = String(accountId || '').trim();
    const account = findAccount(id);
    if (!account) return null;
    if (options.freshCode === true || !isWxPlatform(account.platform)) return account;

    let status = null;
    try {
      status = credentialStore.describe(id);
    } catch {
      status = null;
    }

    if (!status || !status.bound || status.blocked || !status.credentialReady) {
      safeAccountLog(
        'startup_code_refresh_unavailable',
        '微信账号暂无可复用凭据，已沿用现有 Code 启动；自动连回需重新扫码一次',
        id,
        account.name || '',
      );
      safeLog('警告', `账号 ${account.name || id} 未绑定可复用微信凭据，已沿用现有 Code 启动，自动连回暂不可用`, {
        accountId: id,
        accountName: account.name || '',
      });
      return account;
    }

    const prepared = await refreshCodeForStartup(id);
    if (!prepared) {
      safeLog('警告', `账号 ${account.name || id} 启动前未能换取新 Code，已跳过本次启动，请检查网络或重新扫码`, {
        accountId: id,
        accountName: account.name || '',
      });
    }
    return prepared;
  }

  /** 进程重启后只恢复持久化标记为 autoStart === true 的账号。 */
  async function startPersistedAccounts() {
    let accounts = [];
    try {
      const data = store.getAccounts();
      accounts = Array.isArray(data && data.accounts) ? data.accounts : [];
    } catch {
      return 0;
    }

    const targets = accounts.filter(account => account && account.autoStart === true);
    if (targets.length === 0) {
      safeLog('系统', '未发现需要自动恢复的账号');
      return 0;
    }
    safeLog('系统', `发现 ${targets.length} 个需自动恢复的账号，正在启动...`);

    let started = 0;
    let cursor = 0;

    async function startOne(account) {
      const id = String((account && account.id) || '').trim();
      if (!id) return;
      try {
        const prepared = await prepareAccountForStart(id);
        if (!prepared) return;
        const ok = startWorker(prepared);
        if (ok === false) return;
        started += 1;
        if (typeof store.addOrUpdateAccount === 'function') {
          store.addOrUpdateAccount({ id, autoStart: true });
        }
      } catch (error) {
        safeLog('错误', `账号 ${(account && account.name) || id} 自动恢复失败: ${(error && error.message) || error}`, {
          accountId: id,
          accountName: (account && account.name) || '',
        });
      }
    }

    async function worker() {
      for (;;) {
        const index = cursor++;
        if (index >= targets.length) return;
        await startOne(targets[index]);
        if (startDelayMs > 0 && cursor < targets.length) {
          await delay(startDelayMs);
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));
    return started;
  }

  return {
    prepareAccountForStart,
    startPersistedAccounts,
  };
}

module.exports = { createAccountStartupService };
