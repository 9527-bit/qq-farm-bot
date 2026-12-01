const { fork } = require('node:child_process');
const path = require('node:path');
const process = require('node:process');
const { Worker } = require('node:worker_threads');
const store = require('../models/store');
const { getRuntimeConfig, updateRuntimeConfig } = require('../config/config');
const { sendPushooMessage, sendSmtpEmail } = require('../services/push');
const { MiniProgramLoginSession } = require('../services/qrlogin');
const { wxCredentialStore } = require('../services/wx-login/credential-store');
const { getNativeWxLoginCode } = require('../services/wx-login/native-protocol');
const { WxLoginService } = require('../services/wx-login/service');
const { createAccountStartupService } = require('./account-startup');
const { createDataProvider } = require('./data-provider');
const { createReloginReminderService } = require('./relogin-reminder');
const { createRuntimeState } = require('./runtime-state');
const { createWorkerManager } = require('./worker-manager');
const { createWxKickoutRecoveryService } = require('./wx-kickout-recovery');
const { resourcePolicy } = require('./resource-policy');

/** 操作类型键列表 */
const OPERATION_KEYS = [
  'harvest', 'water', 'weed', 'bug', 'farming', 'fertilize', 'plant',
  'steal', 'helpWater', 'helpWeed', 'helpBug',
  'taskClaim', 'sell', 'upgrade', 'tongQiGift',
];

/**
 * 创建运行时引擎
 */
function createRuntimeEngine(options = {}) {
  const processRef = options.processRef || process;
  const mainEntryPath = options.mainEntryPath || path.join(__dirname, '../../client.js');
  const workerScriptPath = options.workerScriptPath || path.join(__dirname, '../core/worker.js');
  const runtimeMode = String(options.runtimeMode || processRef.env.FARM_RUNTIME_MODE || 'thread').toLowerCase();
  const onStatusSync = typeof options.onStatusSync === 'function' ? options.onStatusSync : null;
  const onLog = typeof options.onLog === 'function' ? options.onLog : null;
  const onAccountLog = typeof options.onAccountLog === 'function' ? options.onAccountLog : null;
  const startAdminServer = typeof options.startAdminServer === 'function' ? options.startAdminServer : null;

  // Worker 启动/重启的引用占位
  const engine = { startWorker: null, restartWorker: null };

  // 创建运行时状态
  const runtimeState = createRuntimeState({
    store,
    operationKeys: OPERATION_KEYS,
  });

  const {
    workers,
    globalLogs,
    accountLogs,
    runtimeEvents,
    nextConfigRevision,
    buildConfigSnapshotForAccount,
    log,
    addAccountLog,
    normalizeStatusForPanel,
    buildDefaultStatus,
    filterLogs,
  } = runtimeState;

  // 将旧版 accounts.json 中的微信长凭据无缝迁移到独立 0600 凭据文件并清理原文
  try {
    const existingAccounts = (store.getAccounts().accounts) || [];
    const migrated = wxCredentialStore.migrateFromAccounts(existingAccounts, (accountId) => {
      store.addOrUpdateAccount({
        id: accountId,
        loginBuffer: '',
        refreshtoken: '',
        accesstoken: '',
      });
    });
    if (migrated.length > 0) {
      log('系统', `已将 ${migrated.length} 个微信账号的长凭据迁移至独立凭据存储`);
    }
  } catch (error) {
    log('错误', `迁移旧微信凭据失败: ${(error && error.message) || error}`);
  }

  // 创建重登提醒服务
  const reloginReminder = createReloginReminderService({
    store,
    miniProgramLoginSession: MiniProgramLoginSession,
    sendPushooMessage,
    sendSmtpEmail,
    log,
    addAccountLog,
    getAccounts: store.getAccounts,
    addOrUpdateAccount: store.addOrUpdateAccount,
    resolveWorkerControls: () => engine,
  });
  const { getOfflineAutoDeleteMs, triggerOfflineReminder } = reloginReminder;

  const wxLogin = new WxLoginService();
  let wxRecovery = null;

  // 创建 Worker 管理器
  const {
    startWorker,
    stopWorker,
    restartWorker,
    callWorkerApi,
    getResourceStatus,
  } = createWorkerManager({
    fork,
    WorkerThread: Worker,
    runtimeMode,
    processRef,
    mainEntryPath,
    workerScriptPath,
    workers,
    globalLogs,
    store,
    log,
    addAccountLog,
    normalizeStatusForPanel,
    buildConfigSnapshotForAccount,
    getOfflineAutoDeleteMs,
    triggerOfflineReminder,
    addOrUpdateAccount: store.addOrUpdateAccount,
    getAccounts: store.getAccounts,
    deleteAccount: (accountId) => {
      if (wxRecovery) wxRecovery.forgetAccount(accountId);
      return store.deleteAccount(accountId);
    },
    onTerminalEvent: (accountId, kind, payload) => {
      if (!wxRecovery) return false;
      return wxRecovery.onTerminalEvent(accountId, kind, payload);
    },
    updateSystemClientVersion: (clientVersion, platform = 'qq') => {
      const value = String(clientVersion || '').trim();
      const isWechat = ['wx', 'wechat'].includes(String(platform || '').trim().toLowerCase());
      const field = isWechat ? 'wxClientVersion' : 'clientVersion';
      const current = store.getSystemConfig() || store.DEFAULT_SYSTEM_CONFIG || {};
      if (!value || current[field] === value) return false;
      const saved = store.setSystemConfig({ ...current, [field]: value });
      if (saved) updateRuntimeConfig(saved);
      return !!saved;
    },
    onStatusSync: (accountId, status, accountName) => {
      runtimeEvents.emit('status', { accountId, status, accountName });
      if (onStatusSync) onStatusSync(accountId, status, accountName);
    },
    onWorkerLog: (entry, accountId, accountName) => {
      runtimeEvents.emit('worker_log', { entry, accountId, accountName });
      if (onLog) onLog(entry, accountId, accountName);
    },
  });

  engine.startWorker = startWorker;
  engine.restartWorker = restartWorker;

  wxRecovery = createWxKickoutRecoveryService({
    store,
    credentialStore: wxCredentialStore,
    startWorker,
    restartWorker,
    isAccountRunning: accountId => !!workers[accountId],
    issueCode: (loginBuffer, appId) => getNativeWxLoginCode(loginBuffer, appId),
    refreshLoginBuffer: (credential, refreshOptions) => wxLogin.refreshLoginBuffer(credential, refreshOptions),
    log,
    addAccountLog,
  });

  const accountStartup = createAccountStartupService({
    store,
    credentialStore: wxCredentialStore,
    refreshCodeForStartup: accountId => (
      wxRecovery ? wxRecovery.refreshCodeForStartup(accountId) : Promise.resolve(null)
    ),
    startWorker,
    log,
    addAccountLog,
    concurrency: Math.min(2, resourcePolicy.workerStartConcurrency || 2),
    startDelayMs: resourcePolicy.workerStartDelayMs || 0,
  });

  // 创建数据提供器
  const dataProviderDeps = {
    workers,
    globalLogs,
    accountLogs,
    store,
    credentialStore: wxCredentialStore,
    getAccounts: store.getAccounts,
    callWorkerApi,
    buildDefaultStatus,
    normalizeStatusForPanel,
    filterLogs,
    addAccountLog,
    nextConfigRevision,
    broadcastConfigToWorkers,
    startWorker,
    stopWorker,
    restartWorker,
    getResourceStatus,
    onManualStart: accountId => wxRecovery.onManualStart(accountId),
    onManualStop: accountId => wxRecovery.onManualStop(accountId),
    onAccountDeleted: accountId => wxRecovery.forgetAccount(accountId),
    onWxCredentialBound: accountId => wxRecovery.bindCredential(accountId),
    onWxReloginConfigChanged: accountId => (
      accountId ? wxRecovery.onAccountConfigChanged(accountId) : wxRecovery.rescheduleAll()
    ),
    getWxRecoveryStatus: accountId => wxRecovery.getStatus(accountId),
    prepareAccountForStart: (accountId, prepareOptions) => accountStartup.prepareAccountForStart(accountId, prepareOptions),
    refreshAccountCodeNow: (accountId, reason) => wxRecovery.refreshAccountCodeNow(accountId, reason),
  };
  const dataProvider = createDataProvider(dataProviderDeps);

  // 引擎创建后挂载长凭据静默保活（不主动换 Code、不重启在线 Worker）
  wxRecovery.rescheduleAll();

  // 绑定全局日志事件
  runtimeEvents.on('log', (entry) => {
    if (onLog) {
      onLog(
        entry,
        entry && entry.accountId ? entry.accountId : '',
        entry && entry.accountName ? entry.accountName : '',
      );
    }
  });

  runtimeEvents.on('account_log', (entry) => {
    if (onAccountLog) onAccountLog(entry);
  });

  /** 广播配置到所有/指定 Worker */
  function broadcastConfigToWorkers(accountId = '') {
    const targetId = String(accountId || '').trim();
    for (const [id, worker] of Object.entries(workers)) {
      if (targetId && String(id) !== targetId) continue;
      const config = buildConfigSnapshotForAccount(id);
      try {
        worker.process.send({ type: 'config_sync', config });
      } catch {}
    }
  }

  /** 启动所有持久化标记为 autoStart 的账号 */
  async function startAllAccounts() {
    return accountStartup.startPersistedAccounts();
  }

  /** 引擎启动入口 */
  async function start(startOpts = {}) {
    const shouldStartAdmin = startOpts.startAdminServer !== false;
    const shouldAutoStart = startOpts.autoStartAccounts !== false;

    const sysConfig = store.getSystemConfig();
    if (sysConfig) {
      updateRuntimeConfig(sysConfig);
      const runtimeSystemConfig = getRuntimeConfig();
      if (
        runtimeSystemConfig.clientVersion !== sysConfig.clientVersion
        || runtimeSystemConfig.wxClientVersion !== sysConfig.wxClientVersion
      ) {
        store.setSystemConfig({
          ...sysConfig,
          clientVersion: runtimeSystemConfig.clientVersion,
          wxClientVersion: runtimeSystemConfig.wxClientVersion,
        });
      }
      log('系统', `已加载系统配置: serverUrl=${sysConfig.serverUrl}, clientVersion=${runtimeSystemConfig.clientVersion}, wxClientVersion=${runtimeSystemConfig.wxClientVersion}, platform=${sysConfig.platform}`);
    }

    if (shouldStartAdmin && startAdminServer) {
      startAdminServer(dataProvider);
    }

    if (shouldAutoStart) {
      await startAllAccounts();
    }
    wxRecovery.rescheduleAll();
  }

  /** 停止所有账号 */
  function stopAllAccounts() {
    for (const id of Object.keys(workers)) {
      stopWorker(id);
    }
  }

  function shutdown() {
    if (wxRecovery) wxRecovery.shutdown();
    stopAllAccounts();
  }

  return {
    store,
    runtimeEvents,
    workers,
    dataProvider,
    getResourceStatus,
    start,
    startAllAccounts,
    stopAllAccounts,
    shutdown,
    broadcastConfigToWorkers,
    startWorker,
    stopWorker,
    restartWorker,
    callWorkerApi,
    log,
    addAccountLog,
  };
}

module.exports = { createRuntimeEngine };
