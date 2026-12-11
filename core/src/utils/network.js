const { Buffer } = require('node:buffer');
const EventEmitter = require('node:events');
/**
 * WebSocket 网络层 - 连接/消息编解码/登录/心跳
 */

const process = require('node:process');
const WebSocket = require('ws');
const { CONFIG } = require('../config/config');
const { AceService } = require('../services/ace-service');
const { createScheduler } = require('../services/scheduler');
const { updateStatusFromLogin, updateStatusGold, updateStatusLevel } = require('../services/status');
const { recordOperation, recordTongQiGift, getTongQiGiftCount } = require('../services/stats');
const { types } = require('./proto');
const { toLong, toNum, syncServerTime, log, logWarn, sleep } = require('./utils');
const cryptoWasm = require('./crypto-wasm');
const { createGatewayToken } = require('./gateway-token');
const { evaluateGatewayHealth, getOldestPendingAgeMs } = require('./gateway-health');
const {
    describeRequestClassMarker,
    isClassQueueFull,
    maxQueuedForClass,
    resolveRequestClass,
    selectDispatchIndex,
} = require('./request-priority');
const { getAmbientRequestClass } = require('./request-context');
const {
    LOW_PRIORITY_IDLE_POLL_MS,
    LOW_PRIORITY_IDLE_WAIT_MAX_MS,
    LOW_PRIORITY_QUEUE_WAIT_MS,
    isGatewayIdleForLowPriority,
} = require('./low-priority-gate');
const {
    countBlockingQueuedRequests,
    shouldLogRequestPressure,
} = require('./request-pressure');
const { TRAFFIC_STATS_LOG_INTERVAL_MS, createTrafficMeter } = require('./traffic-meter');
const { createStallProbe } = require('./stall-probe');
const { readSocketQueues } = require('./tcp-queue');
const { TsdkRuntime } = require('./tsdk-runtime');
const { isWechatPlatform, getClientVersion, setClientVersionForPlatform } = require('./client-profile');
const { types: adoptionTypes } = require('./adoption-proto');
const { runExclusiveAutomationTask } = require('../services/automation-lock');
const { assertOperationActive, noteOperationSent } = require('./operation-context');

const CLIENT_VERSION_RE = /^\d+(?:\.\d+){2,4}_\d{8}$/;

function extractServerClientVersion(versionInfo) {
    const source = versionInfo && typeof versionInfo === 'object' ? versionInfo : {};
    const candidates = [source.version_force, source.version_recommend];
    for (const candidate of candidates) {
        const value = String(candidate || '').trim();
        if (CLIENT_VERSION_RE.test(value)) return value;
    }
    return '';
}

function applyServerVersionInfo(versionInfo) {
    const clientVersion = extractServerClientVersion(versionInfo);
    const platform = isWechatPlatform(CONFIG.platform) ? 'wx' : 'qq';
    const previous = getClientVersion(platform);
    if (!clientVersion || clientVersion === previous) return false;
    setClientVersionForPlatform(clientVersion, platform);
    log('系统', `服务端版本信息已自动更新 ${platform.toUpperCase()} 客户端版本: ${previous} -> ${clientVersion}`);
    networkEvents.emit('client_version_update', { clientVersion, previous, platform });
    return true;
}

// 延迟加载 store 模块避免循环依赖
let storeModule = null;
function getStoreModule() {
    if (!storeModule) {
        storeModule = require('../models/store');
    }
    return storeModule;
}

// ============ 事件发射器 (用于推送通知) ============
const networkEvents = new EventEmitter();

class GatewayBusyError extends Error {
    constructor(message) {
        super(message);
        this.name = 'GatewayBusyError';
    }
}

// ============ 内部状态 ============
let ws = null;
let clientSeq = 1;
let serverSeq = 0;
const pendingCallbacks = new Map();
const pendingStartedAt = new Map();
const pendingMeta = new Map();
const requestQueue = [];
let nextQueuedRequestId = 1;
let lastRequestPressureLogAt = 0;
let wsErrorState = { code: 0, at: 0, message: '' };
const networkScheduler = createScheduler('network');
let tsdkRuntime = null;
let aceService = null;
let initialGamePackInfo = '';

const DEFAULT_DEVICE_FINGERPRINT = Object.freeze({
    os: 'iOS',
    sysSoftware: 'iOS 26.2.1',
    deviceBrand: 'Apple',
    deviceModel: 'iPhone18,3',
    deviceId: 'iPhone X<iPhone18,3>',
    memory: '7672',
});

function resolveDeviceFingerprint(deviceProtocol) {
    const custom = deviceProtocol && deviceProtocol.enabled ? deviceProtocol : null;
    if (!custom) return { ...DEFAULT_DEVICE_FINGERPRINT, userAgent: '' };

    const userAgent = String(custom.userAgent || '').trim();
    const isAndroid = /android/i.test(userAgent);
    const isApple = /iphone|ipad|ios/i.test(userAgent)
        || /apple/i.test(String(custom.deviceBrand || ''));
    if (isAndroid && isApple) {
        throw new Error('设备协议矛盾：Android UA 不能与 Apple/iOS 设备信息混用');
    }

    const deviceBrand = String(custom.deviceBrand || '').trim();
    const deviceModel = String(custom.deviceModel || '').trim();
    const deviceId = String(custom.deviceId || custom.deviceMac || custom.imei || '').trim();
    if (!deviceBrand || !deviceModel || !deviceId) {
        throw new Error('设备协议不完整：启用自定义设备时必须设置品牌、型号和稳定设备ID');
    }

    const osName = isAndroid ? 'Android' : 'iOS';
    return {
        os: osName,
        sysSoftware: osName,
        deviceBrand,
        deviceModel,
        deviceId,
        memory: DEFAULT_DEVICE_FINGERPRINT.memory,
        userAgent,
    };
}

function logAce(level, message) {
    if (level === 'warn' || level === 'error') logWarn('ACE', message);
    else log('ACE', message);
}

function buildTsdkDeviceInfo(deviceProtocol) {
    const custom = deviceProtocol && deviceProtocol.enabled ? deviceProtocol : null;
    if (!custom) {
        // Keep the long-standing TSDK defaults. Supplying the synthetic login
        // fingerprint here changes the ACE identity used for every encrypted
        // request, even though the protobuf login itself succeeds.
        return { platform: CONFIG.os };
    }

    const device = resolveDeviceFingerprint(custom);
    return {
        deviceModel: device.deviceModel,
        deviceBrand: device.deviceBrand,
        deviceId: device.deviceId,
        deviceMac: String(custom.deviceMac || '').trim(),
        imei: String(custom.imei || '').trim(),
        platform: device.os,
        system: device.sysSoftware,
    };
}

function createTsdkRuntime(deviceProtocol) {
    if (isSceneLoginVersion()) return new (require('./tsdk-adoption-runtime').TsdkRuntime)({ accountId: process.env.FARM_ACCOUNT_ID, platform: CONFIG.platform });
    return new TsdkRuntime({
        accountId: process.env.FARM_ACCOUNT_ID,
        gameId: CONFIG.tsdkGameId,
        appKey: CONFIG.tsdkAppKey,
        deviceInfo: buildTsdkDeviceInfo(deviceProtocol),
        logger: logAce,
    });
}

async function startSecurityRuntime(deviceProtocol) {
    stopSecurityRuntime('重新初始化');
    if (!CONFIG.tsdkAceEnabled) {
        throw new Error('TSDK/ACE 已通过 FARM_TSDK_ACE_ENABLED=false 关闭，网关请求不会使用伪造 Token');
    }
    tsdkRuntime = createTsdkRuntime(deviceProtocol);
    initialGamePackInfo = '';
    cryptoWasm.setRuntime(tsdkRuntime);
    await tsdkRuntime.init();
}

function startAceService() {
    if (!tsdkRuntime || !tsdkRuntime.ready) throw new Error('TSDK 尚未就绪');
    if (aceService) aceService.stop('重新启动');
    aceService = new AceService({
        runtime: tsdkRuntime,
        sendRequest: sendMsgAsync,
        isConnected,
        types,
        logger: logAce,
    });
    aceService.start();
}

function stopSecurityRuntime(reason = '停止') {
    if (aceService) {
        aceService.stop(reason);
        aceService = null;
    }
    if (tsdkRuntime) {
        tsdkRuntime.destroy();
        tsdkRuntime = null;
    }
    initialGamePackInfo = '';
    cryptoWasm.setRuntime(null);
}

function rejectAllQueuedRequests(reason = '请求被中断') {
    const entries = requestQueue.splice(0);
    for (const entry of entries) {
        settleQueuedRequest(entry, new Error(reason));
    }
    return entries.length;
}

function rejectAllPendingRequests(reason = '请求被中断') {
    const entries = Array.from(pendingCallbacks.entries());
    pendingCallbacks.clear();
    pendingStartedAt.clear();
    pendingMeta.clear();
    for (const [, callback] of entries) {
        try {
            callback(new Error(reason));
        } catch {
            // ignore callback failure
        }
    }
    return entries.length;
}

// ============ 用户状态 (登录后设置) ============
const userState = {
    gid: 0,
    name: '',
    level: 0,
    gold: 0,
    exp: 0,
    coupon: 0, // 点券(ID:1002)
    diamond: 0, // 钻石(ID:1004)
    goldBean: 0, // 金豆豆(ID:1005)
    openId: '',
    avatar: '',
    globalSceneId: 1,
    unlockedSceneIds: [],
};


const shareInfoState = new Map();
function shareDateKey() {
    return new Date(require('./utils').getServerTimeSec() * 1000 + 8 * 3600000).toISOString().slice(0, 10);
}
function applyShareInfos(infos = {}) {
    const dateKey = shareDateKey();
    for (const [key, info] of Object.entries(infos)) {
        const id = /^\d+$/.test(key) ? key : require('protobufjs').util.longFromHash(key, false).toString();
        shareInfoState.set(id, { shareCount: String(info.share_count || 0), claimed: info.is_claimed === true, dateKey });
    }
}
function getDailyShareInfo(id) {
    const dateKey = shareDateKey();
    const info = shareInfoState.get(String(id));
    return info?.dateKey === dateKey ? { ...info } : { shareCount: '0', claimed: false, dateKey };
}
function isSceneLoginVersion() {
    const version = /^(\d+)\.(\d+)/.exec(getClientVersion() || '');
    return !!version && (Number(version[1]) > 1 || Number(version[1]) === 1 && Number(version[2]) >= 15);
}
async function loginGameScene(sceneId) {
    const socket = ws;
    const body = adoptionTypes.PlayerSceneLoginRequest.encode({ global_scene_id: sceneId }).finish();
    const response = await sendMsgAsync('gamepb.globalscenepb.GlobalSceneService', 'PlayerSceneLogin', body);
    const scene = adoptionTypes.PlayerSceneLoginReply.decode(response.body);
    const data = sceneId === 2 ? scene.big_farm_scene_ext_data : scene.farm_scene_ext_data;
    if (ws !== socket || scene.global_scene_id !== sceneId || !data?.length) throw new Error('游戏场景登录回包不完整或连接已变化');
    userState.globalSceneId = sceneId;
    if (!userState.unlockedSceneIds.includes(sceneId)) {
        userState.unlockedSceneIds = [...userState.unlockedSceneIds, sceneId].sort((a, b) => a - b);
    }
    if (toNum(scene.server_time) > 0) syncServerTime(toNum(scene.server_time));
    return scene;
}
function invalidateGameScene(reason) {
    userState.globalSceneId = 0;
    userState.unlockedSceneIds = [];
    stopNetwork(reason);
    networkEvents.emit('disconnect', { code: 0, reason });
}

function getUserState() { return userState; }
function getWsErrorState() { return { ...wsErrorState }; }
function setWsErrorState(code, message) {
    wsErrorState = { code: Number(code) || 0, at: Date.now(), message: message || '' };
}
function clearWsErrorState() {
    wsErrorState = { code: 0, at: 0, message: '' };
}

function logLoginSummary(loginTimeMs) {
    const lines = [
        `GID: ${userState.gid}`,
        `昵称: ${userState.name}`,
        `等级: ${userState.level}`,
        `金币: ${userState.gold}`,
    ];
    if (loginTimeMs) {
        lines.push(`时间: ${new Date(loginTimeMs).toLocaleString()}`);
    }
    log('系统', `登录摘要\n${lines.join('\n')}`);
}

function hasOwn(obj, key) {
    return !!obj && Object.hasOwn(obj, key);
}

// ============ 消息编解码 ============
// async function encodeMsg(serviceName, methodName, bodyBytes) {
async function encodeMsg(serviceName, methodName, bodyBytes, clientSeqValue) {
    let finalBody = bodyBytes || Buffer.alloc(0);
    if (finalBody.length > 0) {
        finalBody = await cryptoWasm.encryptBuffer(finalBody);
    }
    const gatewayToken = initialGamePackInfo || createGatewayToken();
    initialGamePackInfo = '';
    const msg = types.GateMessage.create({
        meta: {
            service_name: serviceName,
            method_name: methodName,
            message_type: 1,
            // client_seq: toLong(clientSeq),
            client_seq: toLong(clientSeqValue),
            server_seq: toLong(serverSeq),
        },
        body: finalBody,
        auth_token: gatewayToken,
    });
    // clientSeq++;
    return types.GateMessage.encode(msg).finish();
}

async function sendMsg(serviceName, methodName, bodyBytes, callback, options = {}) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        log('系统', '[WS] 连接未打开');
        return false;
    }
    assertOperationActive();
    const socket = ws;
    const seq = options.sequence ?? clientSeq;
    if (options.sequence === undefined) clientSeq += 1;
    const encoded = await encodeMsg(serviceName, methodName, bodyBytes, seq);
    assertOperationActive();
    if (ws !== socket || socket.readyState !== WebSocket.OPEN) throw new Error('连接已变化，已取消旧请求');
    const blocked = options.beforeSend?.();
    if (blocked) throw blocked;
    if (callback) {
        pendingCallbacks.set(seq, callback);
        pendingStartedAt.set(seq, Date.now());
    }
    // ws.send(encoded);
    try {
        socket.send(encoded);
        noteOperationSent();
        options.onSent?.();
    } catch (err) {
        if (callback) {
            pendingCallbacks.delete(seq);
            pendingStartedAt.delete(seq);
            callback(err);
        }
        return false;
    }
    return true;
}

function settleQueuedRequest(entry, error, value) {
    if (!entry || entry.settled) return;
    entry.settled = true;
    if (entry.timeoutKey) networkScheduler.clear(entry.timeoutKey);
    if (entry.queueWaitKey) networkScheduler.clear(entry.queueWaitKey);
    if (error) entry.reject(error);
    else entry.resolve(value);
}

function countPendingByClass(requestClass) {
    let count = 0;
    for (const meta of pendingMeta.values()) {
        if (meta.requestClass === requestClass) count += 1;
    }
    return count;
}

function getGatewayLoad() {
    const now = Date.now();
    return {
        pending: pendingMeta.size || pendingCallbacks.size,
        queued: requestQueue.length,
        blockingQueued: countBlockingQueuedRequests(requestQueue),
        criticalPending: countPendingByClass('critical'),
        businessPending: countPendingByClass('foreground') + countPendingByClass('farm') + countPendingByClass('friend'),
        foregroundPending: countPendingByClass('foreground'),
        backgroundPending: countPendingByClass('background'),
        heartbeatMisses: heartbeatMissCount,
        oldestPendingAgeMs: getOldestPendingAgeMs(pendingStartedAt.values(), now),
    };
}

function isGatewayIdleForBackground() {
    return isGatewayIdleForLowPriority(getGatewayLoad());
}

async function waitForGatewayIdle(
    maxWaitMs = LOW_PRIORITY_IDLE_WAIT_MAX_MS,
    pollMs = LOW_PRIORITY_IDLE_POLL_MS,
) {
    const deadline = Date.now() + Math.max(0, Number(maxWaitMs) || 0);
    for (;;) {
        if (isGatewayIdleForBackground()) return true;
        if (Date.now() >= deadline) return false;
        await sleep(Math.max(20, Number(pollMs) || LOW_PRIORITY_IDLE_POLL_MS));
    }
}

const TRAFFIC_ALERT_PEAK_RPS = 8;
const TRAFFIC_ALERT_BACKLOG = 5;
const trafficMeter = createTrafficMeter();
const stallProbe = createStallProbe({ intervalMs: TRAFFIC_STATS_LOG_INTERVAL_MS });

function formatLatency(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '0ms';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    if (ms < 10000) return `${(ms / 1000).toFixed(2)}s`;
    return `${Math.round(ms / 1000)}s`;
}

function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n}B`;
    if (n < 1024 * 1024) return `${Math.round(n / 1024)}KB`;
    return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

function describeTcpSocket() {
    const raw = ws && ws._socket;
    if (!raw) return 'tcp=无';
    const parts = [
        `收=${formatBytes(raw.bytesRead)}`,
        `发=${formatBytes(raw.bytesWritten)}`,
        `缓冲=${formatBytes(raw.writableLength || 0)}`,
    ];
    const queues = readSocketQueues(raw.localPort, raw.remotePort, raw.remoteAddress);
    if (queues) {
        parts.push(`内核tx=${formatBytes(queues.txQueue)}/rx=${formatBytes(queues.rxQueue)}`);
    }
    return `TCP(${parts.join(' ')})`;
}

function describePendingRequests() {
    if (pendingMeta.size === 0) return '无';
    const now = Date.now();
    return Array.from(pendingMeta.entries())
        .slice(0, 6)
        .map(([seq, meta]) => `${meta.methodName || 'unknown'} ${formatLatency(Math.max(0, now - (meta.startedAt || now)))}(#${seq})`)
        .join(' · ');
}

function describeQueuedRequests() {
    if (requestQueue.length === 0) return '无';
    return requestQueue
        .slice(0, 8)
        .map(entry => `${describeRequestClassMarker(entry)}${entry.methodName || 'unknown'}`)
        .join(' · ');
}

function logRequestPressure() {
    const now = Date.now();
    if (!shouldLogRequestPressure(requestQueue, now, lastRequestPressureLogAt)) return;
    lastRequestPressureLogAt = now;
    logWarn('系统', `Gateway 请求压力 · 在途 ${pendingMeta.size} · 排队 ${requestQueue.length} · 活跃 ${describePendingRequests()} · 等待 ${describeQueuedRequests()}`);
}

function startTrafficStatsLog() {
    networkScheduler.clear('traffic_stats_interval');
    networkScheduler.setIntervalTask('traffic_stats_interval', TRAFFIC_STATS_LOG_INTERVAL_MS, () => {
        const stallReport = stallProbe.tick();
        if (stallReport) {
            logWarn('系统', `事件循环停顿 · ${stallProbe.format(stallReport)}`);
        }
        const snap = trafficMeter.snapshot(TRAFFIC_STATS_LOG_INTERVAL_MS);
        if (snap.outbound === 0 && snap.responseIn === 0 && snap.pushIn === 0) return;
        const backlog = snap.outbound - (snap.responseIn + snap.pushIn);
        const alert = snap.peakRps >= TRAFFIC_ALERT_PEAK_RPS || backlog >= TRAFFIC_ALERT_BACKLOG || !!stallReport;
        if (alert) {
            logWarn('系统', `Gateway 流量异常 · ${trafficMeter.formatWindow(TRAFFIC_STATS_LOG_INTERVAL_MS)} · 在途 ${pendingMeta.size} · 排队 ${requestQueue.length} · ${describeTcpSocket()}`);
        } else {
            log('系统', `Gateway 流量 · ${trafficMeter.formatSummary(TRAFFIC_STATS_LOG_INTERVAL_MS)} · 在途 ${pendingMeta.size} · 排队 ${requestQueue.length}`);
        }
    });
}

function takeDispatchableRequest() {
    for (let index = requestQueue.length - 1; index >= 0; index -= 1) {
        if (requestQueue[index].settled) requestQueue.splice(index, 1);
    }
    if (requestQueue.length === 0) return null;
    const index = selectDispatchIndex(requestQueue, Array.from(pendingMeta.values()), Date.now());
    if (index < 0) return null;
    return requestQueue.splice(index, 1)[0];
}

function drainRequestQueue() {
    while (requestQueue.length > 0) {
        const entry = takeDispatchableRequest();
        if (!entry) break;
        if (entry.settled) continue;
        if (!ws || ws.readyState !== WebSocket.OPEN) {
            settleQueuedRequest(entry, new Error(`连接未打开: ${entry.methodName}`));
            continue;
        }
        if (entry.queueWaitKey) networkScheduler.clear(entry.queueWaitKey);

        const seq = clientSeq++;
        entry.seq = seq;
        const startedAt = Date.now();
        pendingMeta.set(seq, {
            serviceName: entry.serviceName,
            methodName: entry.methodName,
            requestClass: entry.requestClass,
            criticalLane: entry.criticalLane,
            expectedErrorCodes: Array.isArray(entry.options?.expectedErrorCodes) ? entry.options.expectedErrorCodes : null,
            startedAt,
        });
        pendingStartedAt.set(seq, startedAt);

        const releasePending = () => {
            pendingCallbacks.delete(seq);
            pendingStartedAt.delete(seq);
            pendingMeta.delete(seq);
        };

        sendMsg(entry.serviceName, entry.methodName, entry.bodyBytes, (err, body, meta) => {
            releasePending();
            if (err) settleQueuedRequest(entry, err);
            else settleQueuedRequest(entry, null, { body, meta });
            drainRequestQueue();
        }, { ...entry.options, sequence: seq }).then((sent) => {
            if (sent) {
                trafficMeter.recordOutbound(entry.requestClass, entry.methodName);
            }
            if (sent || entry.settled) return;
            releasePending();
            settleQueuedRequest(entry, new Error(`发送失败: ${entry.methodName}`));
            drainRequestQueue();
        }).catch((error) => {
            releasePending();
            settleQueuedRequest(entry, error instanceof Error ? error : new Error(String(error)));
            drainRequestQueue();
        });
    }
}

/** Promise 版发送 */
function sendMsgAsync(serviceName, methodName, bodyBytes, timeout = 20000, options = {}) {
    if (timeout && typeof timeout === 'object') { options = timeout; timeout = 20000; }
    const normalizedOptions = options && typeof options === 'object' ? { ...options } : {};
    if (!normalizedOptions.criticalLane) {
        if (methodName === 'Heartbeat') normalizedOptions.criticalLane = 'heartbeat';
        else if (serviceName === 'gamepb.acepb.AceService') normalizedOptions.criticalLane = 'ace';
    }
    const requestClass = resolveRequestClass({
        priority: normalizedOptions.priority,
        requestClass: normalizedOptions.requestClass,
        criticalLane: normalizedOptions.criticalLane,
    }, getAmbientRequestClass());

    const run = () => enqueueQueuedMessage(serviceName, methodName, bodyBytes, timeout, normalizedOptions, requestClass);
    return normalizedOptions.criticalLane === 'heartbeat' || normalizedOptions.criticalLane === 'ace'
        ? run() : runExclusiveAutomationTask(`rpc:${methodName}`, run);
}

function enqueueQueuedMessage(serviceName, methodName, bodyBytes, timeout, options, requestClass) {
    try {
        assertOperationActive();
    } catch (error) {
        return Promise.reject(error);
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error(`连接未打开: ${methodName}`));
    }
    if (isClassQueueFull(requestQueue, requestClass)) {
        return Promise.reject(new Error(
            `请求等待队列已满: ${methodName} (class=${requestClass}, limit=${maxQueuedForClass(requestClass)}, queued=${requestQueue.length}, pending=${pendingMeta.size})`,
        ));
    }

    const requestId = nextQueuedRequestId++;
    const timeoutMs = Math.max(1, Number(timeout) || 20000);
    const timeoutKey = `request_timeout_${requestId}`;
    const queueWaitKey = requestClass === 'background' ? `request_queue_wait_${requestId}` : '';

    return new Promise((resolve, reject) => {
        const entry = {
            id: requestId,
            serviceName,
            methodName,
            bodyBytes,
            options,
            requestClass,
            criticalLane: options.criticalLane,
            enqueuedAt: Date.now(),
            seq: null,
            timeoutKey,
            queueWaitKey,
            settled: false,
            resolve,
            reject,
        };

        networkScheduler.setTimeoutTask(timeoutKey, timeoutMs, () => {
            if (entry.settled) return;
            const stage = entry.seq === null ? 'queued' : 'pending';
            if (entry.seq !== null) {
                pendingCallbacks.delete(entry.seq);
                pendingStartedAt.delete(entry.seq);
                pendingMeta.delete(entry.seq);
            } else {
                const idx = requestQueue.indexOf(entry);
                if (idx >= 0) requestQueue.splice(idx, 1);
            }
            const pending = pendingMeta.size;
            settleQueuedRequest(entry, new Error(`请求超时: ${methodName} (stage=${stage}, seq=${entry.seq ?? 'none'}, pending=${pending})`));
            drainRequestQueue();
        });

        if (queueWaitKey) {
            networkScheduler.setTimeoutTask(queueWaitKey, LOW_PRIORITY_QUEUE_WAIT_MS, () => {
                if (entry.settled || entry.seq !== null) return;
                const idx = requestQueue.indexOf(entry);
                if (idx >= 0) requestQueue.splice(idx, 1);
                settleQueuedRequest(entry, new GatewayBusyError(`后台请求已让路: ${methodName} (waited=${LOW_PRIORITY_QUEUE_WAIT_MS}ms)`));
            });
        }

        requestQueue.push(entry);
        drainRequestQueue();
        if (requestQueue.length > 0) logRequestPressure();
    });
}

// ============ 消息处理 ============
function handleMessage(data) {
    try {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        const msg = types.GateMessage.decode(buf);
        const meta = msg.meta;
        if (!meta) return;

        if (meta.server_seq) {
            const seq = toNum(meta.server_seq);
            if (seq > serverSeq) serverSeq = seq;
        }

        const msgType = meta.message_type;

        // Notify
        if (msgType === 3) {
            trafficMeter.recordInbound('push');
            handleNotify(msg);
            return;
        }

        // Response
        if (msgType === 2) {
            trafficMeter.recordInbound('response');
            const errorCode = toNum(meta.error_code);
            const clientSeqVal = toNum(meta.client_seq);

            const cb = pendingCallbacks.get(clientSeqVal);
            const reqMeta = pendingMeta.get(clientSeqVal);
            if (cb) {
                pendingCallbacks.delete(clientSeqVal);
                pendingStartedAt.delete(clientSeqVal);
                pendingMeta.delete(clientSeqVal);
                if (errorCode !== 0) {
                    const expectedCodes = reqMeta && Array.isArray(reqMeta.expectedErrorCodes) ? reqMeta.expectedErrorCodes : null;
                    const expected = !!(expectedCodes && expectedCodes.includes(errorCode));
                    cb(Object.assign(
                        new Error(`${meta.service_name}.${meta.method_name} 错误: code=${errorCode} ${meta.error_message || ''}`),
                        { name: 'GatewayError', code: errorCode, errorMessage: meta.error_message, serviceName: meta.service_name, methodName: meta.method_name, expected }
                    ));
                } else {
                    cb(null, msg.body, meta);
                }
                return;
            }

            if (errorCode !== 0) {
                logWarn('错误', `${meta.service_name}.${meta.method_name} code=${errorCode} ${meta.error_message || ''}`);
            }
        }
    } catch (err) {
        logWarn('解码', err.message);
    }
}

function handleNotify(msg) {
    if (msg.meta?.service_name?.includes('globalscenepb') && msg.meta?.method_name === 'GlobalSceneUnlockNotify') {
        try {
            const reply = adoptionTypes.GlobalSceneUnlockNotify.decode(msg.body);
            userState.unlockedSceneIds = [...new Set([...userState.unlockedSceneIds, ...reply.unlocked_scenes.map(Number)])];
        } catch (error) { logWarn('场景', error.message); }
        return;
    }
    if (!msg.body || msg.body.length === 0) return;
    try {
        const event = types.EventMessage.decode(msg.body);
        const type = event.message_type || '';
        const eventBody = event.body;

        // 通知只携带交易上下文，不在网关推送处理中追加支付查询。
        if (type.includes('RechargeInfoNotify')) {
            return;
        }

        // 被踢下线
        if (type.includes('Kickout')) {
            log('推送', `被踢下线! ${type}`);
            try {
                const notify = types.KickoutNotify.decode(eventBody);
                log('推送', `原因: ${notify.reason_message || '未知'}`);
                networkEvents.emit('kickout', {
                    type,
                    reason: notify.reason_message || '未知',
                });
            } catch { }
            return;
        }

        // 土地状态变化 (被放虫/放草/偷菜等)
        if (type.includes('LandsNotify')) {
            try {
                const notify = types.LandsNotify.decode(eventBody);
                const hostGid = toNum(notify.host_gid);
                const lands = notify.lands || [];
                if (lands.length > 0) {
                    // 如果是自己的农场，触发事件
                    if (hostGid === userState.gid || hostGid === 0) {
                        networkEvents.emit('landsChanged', lands);
                    } else {
                        networkEvents.emit('friendLandsObserved', {
                            gid: hostGid,
                            lands,
                            source: 'lands_notify',
                        });
                    }
                }
            } catch { }
            return;
        }

        if (type.includes('PendingGiftCountNotify')) {
            try {
                const notify = types.PendingGiftCountNotify.decode(eventBody);
                networkEvents.emit('dogSkillGiftPending', Math.max(0, toNum(notify.count)));
            } catch { }
            return;
        }

        // 物品变化通知 (经验/金币等)
        if (type.includes('ItemNotify')) {
            try {
                const notify = types.ItemNotify.decode(eventBody);
                const items = notify.items || [];
                for (const itemChg of items) {
                    const item = itemChg.item;
                    if (!item) continue;
                    const id = toNum(item.id);
                    const count = toNum(item.count);
                    const delta = toNum(itemChg.delta);
                    
                    // 仅使用 ID=1101 作为经验值标准
                    if (id === 1101) {
                        // 优先使用总量；若仅有 delta 也可累加
                        if (count > 0) userState.exp = count;
                        else if (delta !== 0) userState.exp = Math.max(0, Number(userState.exp || 0) + delta);
                        // 这里调用 updateStatusLevel 会触发 status.js -> worker.js -> stats.js 的更新流程
                        updateStatusLevel(userState.level, userState.exp);
                    } else if (id === 1 || id === 1001) {
                        // 金币通知有时只有 delta 没有总量，避免把未提供总量误当 0 覆盖
                        if (count > 0) {
                            userState.gold = count;
                        } else if (delta !== 0) {
                            userState.gold = Math.max(0, Number(userState.gold || 0) + delta);
                        }
                        updateStatusGold(userState.gold);
                    } else if (id === 1002) {
                        // 点券
                        if (count > 0) {
                            userState.coupon = count;
                        } else if (delta !== 0) {
                            userState.coupon = Math.max(0, Number(userState.coupon || 0) + delta);
                        }
                    } else if (id === 1005) {
                        // 金豆豆
                        if (count > 0) {
                            userState.goldBean = count;
                        } else if (delta !== 0) {
                            userState.goldBean = Math.max(0, Number(userState.goldBean || 0) + delta);
                        }
                    } else if (id === 1004) {
                        // 钻石
                        if (count > 0) {
                            userState.diamond = count;
                        } else if (delta !== 0) {
                            userState.diamond = Math.max(0, Number(userState.diamond || 0) + delta);
                        }
                    } else if (id === 101351) {
                        // 同气连枝礼包 - 帮忙好友时有概率获得
                        if (delta > 0 || count > 0) {
                            const giftDelta = delta > 0 ? delta : (count > 0 ? 1 : 0);
                            recordTongQiGift(giftDelta);
                            const currentCount = getTongQiGiftCount();
                            log('好友', `获得同气连枝礼包 +${giftDelta} (今日: ${currentCount})`, {
                                module: 'friend',
                                event: '同气连枝礼包',
                                result: 'ok',
                                count: giftDelta,
                                dailyTotal: currentCount,
                            });
                        }
                    }
                }
            } catch { }
            return;
        }

        // 基本信息变化 (升级等)
        if (type.includes('BasicNotify')) {
            try {
                const notify = types.BasicNotify.decode(eventBody);
                if (notify.basic) {
                    const oldLevel = userState.level;
                    if (hasOwn(notify.basic, 'level')) {
                        const nextLevel = toNum(notify.basic.level);
                        if (Number.isFinite(nextLevel) && nextLevel > 0) userState.level = nextLevel;
                    }
                    let shouldUpdateGoldView = false;
                    if (hasOwn(notify.basic, 'gold')) {
                        const nextGold = toNum(notify.basic.gold);
                        if (Number.isFinite(nextGold) && nextGold >= 0) {
                            userState.gold = nextGold;
                            shouldUpdateGoldView = true;
                        }
                    }
                    if (hasOwn(notify.basic, 'exp')) {
                        const exp = toNum(notify.basic.exp);
                        if (Number.isFinite(exp) && exp >= 0) {
                            userState.exp = exp;
                            updateStatusLevel(userState.level, exp);
                        }
                    }
                    if (shouldUpdateGoldView) {
                        updateStatusGold(userState.gold);
                    }
                    if (userState.level !== oldLevel) {
                        recordOperation('levelUp', 1);
                    }
                }
            } catch { }
            return;
        }

        // 好友申请通知 (微信同玩)
        if (type.includes('FriendApplicationReceivedNotify')) {
            try {
                const notify = types.FriendApplicationReceivedNotify.decode(eventBody);
                const applications = notify.applications || [];
                if (applications.length > 0) {
                    networkEvents.emit('friendApplicationReceived', applications);
                }
            } catch { }
            return;
        }

        // 好友添加成功通知
        if (type.includes('FriendAddedNotify')) {
            try {
                const notify = types.FriendAddedNotify.decode(eventBody);
                const friends = notify.friends || [];
                if (friends.length > 0) {
                    const names = friends.map(f => f.name || f.remark || `GID:${toNum(f.gid)}`).join(', ');
                    log('好友', `新好友: ${names}`);
                }
            } catch { }
            return;
        }

        // 商品解锁通知 (升级后解锁新种子等)
        if (type.includes('GoodsUnlockNotify')) {
            try {
                const notify = types.GoodsUnlockNotify.decode(eventBody);
                const goods = notify.goods_list || [];
                if (goods.length > 0) {
                    networkEvents.emit('goodsUnlockNotify', goods);
                }
            } catch { }
            return;
        }

        // 任务状态变化通知
        if (type.includes('TaskInfoNotify')) {
            try {
                const notify = types.TaskInfoNotify.decode(eventBody);
                if (notify.task_info) {
                    networkEvents.emit('taskInfoNotify', notify.task_info);
                }
            } catch { }
            
        }

        // 其他未处理的推送类型 (调试用)
        // log('推送', `未处理类型: ${type}`);
    } catch (e) {
        logWarn('推送', `解码失败: ${e.message}`);
    }
}

// ============ 登录 ============
function buildLoginDeviceInfo(deviceProtocol) {
    const clientVersion = getClientVersion();
    const custom = deviceProtocol && deviceProtocol.enabled ? deviceProtocol : null;
    if (!custom) {
        return {
            client_version: clientVersion,
            sys_software: 'Windows',
        };
    }

    const device = resolveDeviceFingerprint(custom);
    return {
        client_version: clientVersion,
        sys_software: device.sysSoftware,
        sys_hardware: `${device.deviceBrand} ${device.deviceModel}`,
        network: 'wifi',
        memory: device.memory,
        device_id: device.deviceId,
    };
}

function buildLoginBody(deviceProtocol) {
    return Buffer.from(types.LoginRequest.encode(types.LoginRequest.create({
        sharer_id: toLong(0),
        sharer_open_id: '',
        device_info: buildLoginDeviceInfo(deviceProtocol),
        share_cfg_id: toLong(0),
        scene_id: '1234567',
        report_data: {
            callback: '', cd_extend_info: '', click_id: '', clue_token: '',
            minigame_channel: 'other-qq', minigame_platid: 2, req_id: '', trackid: '',
        },
        extra: Buffer.alloc(0),
    })).finish());
}

function buildPlayerLoginBody(deviceProtocol) {
    const isWechat = ['wx', 'wechat'].includes(CONFIG.platform);
    return Buffer.from(adoptionTypes.PlayerLoginRequest.encode(adoptionTypes.PlayerLoginRequest.fromObject({
        device_info: buildLoginDeviceInfo(deviceProtocol),
        report_data: { minigame_channel: isWechat ? 'other' : 'other-qq', minigame_platid: 2 },
        game_scene_id: 1,
    })).finish());
}

async function sendLogin(onLoginSuccess, deviceProtocol) {
    const loginSocket = ws;
    const modern = isSceneLoginVersion();
    const body = modern ? buildPlayerLoginBody(deviceProtocol) : buildLoginBody(deviceProtocol);

    await sendMsg('gamepb.userpb.UserService', modern ? 'PlayerLogin' : 'Login', body, async (err, bodyBytes, _meta) => {
        if (ws !== loginSocket) return;
        if (err) {
            log('登录', `失败: ${err.message}`);
            // 如果是验证失败，直接退出进程
            if (err.message.includes('code=')) {
                log('系统', '账号验证失败，即将停止运行...');
                networkScheduler.setTimeoutTask('login_error_exit', 1000, () => process.exit(0));
            }
            return;
        }
        try {
            const reply = (modern ? adoptionTypes.PlayerLoginReply : types.LoginReply).decode(bodyBytes);
            if (!reply.basic || toNum(reply.basic.gid) <= 0) throw new Error('登录回包缺少有效账号身份');
            userState.unlockedSceneIds = modern ? (reply.unlocked_scene_ids || []).map(Number) : [];
            userState.globalSceneId = 1;
            shareInfoState.clear();
            applyShareInfos(reply.basic?.share_infos || {});
            applyServerVersionInfo(reply.version_info);
            if (reply.basic) {
                clearWsErrorState();
                userState.gid = toNum(reply.basic.gid);
                userState.name = reply.basic.name || '未知';
                userState.level = toNum(reply.basic.level);
                userState.gold = toNum(reply.basic.gold);
                userState.exp = toNum(reply.basic.exp);
                userState.openId = String(reply.basic.open_id || '').trim();
                userState.avatar = String(reply.basic.avatar_url || '').trim();
                if (tsdkRuntime && userState.openId) {
                    tsdkRuntime.bindUser(userState.openId);
                    initialGamePackInfo = tsdkRuntime.getEncryptedInitInfo();
                    logAce('info', `ACE 用户身份已绑定：初始化凭据长度 ${initialGamePackInfo.length}`);
                }

                // 更新状态栏
                updateStatusFromLogin({
                    gid: userState.gid,
                    name: userState.name,
                    level: userState.level,
                    gold: userState.gold,
                    exp: userState.exp,
                    openId: userState.openId,
                    avatar: userState.avatar,
                });

                log('系统', `登录成功: ${userState.name} (Lv${userState.level})`);

                let loginTimeMs = 0;
                if (reply.time_now_millis) {
                    const loginTime = toNum(reply.time_now_millis);
                    loginTimeMs = loginTime > 1e12 ? loginTime : loginTime * 1000;
                    syncServerTime(loginTimeMs);
                }
                logLoginSummary(loginTimeMs);

            }

            startHeartbeat();
            startAceService();
            if (modern) {
                await loginGameScene(1);
                if (ws !== loginSocket) return;
                // 登录回包里的 unlocked_scene_ids 可能滞后或缺失（QQ 扫码会话已复现）。
                // 牧场不在列表时主动做一次场景登录探测；成功即补回解锁缓存并切回农场场景。
                if (!userState.unlockedSceneIds.includes(2)) {
                    try {
                        await loginGameScene(2);
                        log('登录', '牧场场景未随登录下发，已通过场景登录确认解锁');
                    } catch (e) {
                        logWarn('登录', `牧场场景解锁探测未通过: ${e.message}`);
                    }
                    if (ws !== loginSocket) return;
                    if (userState.globalSceneId === 2) {
                        // 恢复失败应让外层终止本次登录并重连，不能把农场留在牧场场景。
                        await loginGameScene(1);
                        if (ws !== loginSocket) return;
                    }
                }
            }
            if (onLoginSuccess) await onLoginSuccess();
        } catch (e) {
            log('登录', `登录或场景初始化失败: ${e.message}`);
            invalidateGameScene(e.message);
        }
    });
}

// ============ 心跳 ============
let lastHeartbeatResponse = Date.now();
let heartbeatMissCount = 0;
const HEARTBEAT_TIMEOUT = 30000;
const MAX_HEARTBEAT_MISS = 5;

function getGatewayHealth() {
    const now = Date.now();
    const load = getGatewayLoad();
    const result = evaluateGatewayHealth({
        connected: isConnected(),
        heartbeatAgeMs: heartbeatMissCount > 0 ? HEARTBEAT_TIMEOUT + 1 : now - lastHeartbeatResponse,
        oldestPendingAgeMs: load.oldestPendingAgeMs,
        heartbeatLimitMs: HEARTBEAT_TIMEOUT,
        pendingLimitMs: 5000,
    });
    const byPriority = {};
    for (const item of requestQueue) {
        byPriority[item.requestClass] = (byPriority[item.requestClass] || 0) + 1;
    }
    return {
        ...result,
        pending: load.pending,
        heartbeatMissCount,
        maxHeartbeatMiss: MAX_HEARTBEAT_MISS,
        traffic: trafficMeter.snapshot(60000),
        stall: stallProbe.stats(),
        load,
        queue: {
            active: load.pending,
            queued: load.queued,
            byPriority,
        },
    };
}

function startHeartbeat() {
    networkScheduler.clear('heartbeat_interval');
    lastHeartbeatResponse = Date.now();
    heartbeatMissCount = 0;

    networkScheduler.setIntervalTask('heartbeat_interval', CONFIG.heartbeatInterval, () => {
        if (!userState.gid) return;

        const timeSinceLastResponse = Date.now() - lastHeartbeatResponse;
        if (timeSinceLastResponse > HEARTBEAT_TIMEOUT) {
            heartbeatMissCount++;
            logWarn(
                '心跳',
                `连接无响应 ${Math.round(timeSinceLastResponse / 1000)}s · 未响应 ${heartbeatMissCount}/${MAX_HEARTBEAT_MISS} · 在途 ${pendingCallbacks.size} · ${trafficMeter.formatWindow(60000)} · ${describeTcpSocket()} · 停顿 ${stallProbe.summary()}`
            );
            if (heartbeatMissCount >= MAX_HEARTBEAT_MISS) {
                if (!ws || ws.readyState !== WebSocket.OPEN) {
                    log('心跳', '连接已关闭，立即重连...');
                } else {
                    logWarn('心跳', `心跳连续 ${heartbeatMissCount} 次超时，关闭连接并重连 · 停顿 ${stallProbe.summary()}`);
                    try { ws.close(); } catch { }
                }
                networkEvents.emit('disconnect', { code: 'heartbeat_timeout' });
                rejectAllPendingRequests('连接超时，已清理');
                reconnect(null);
                return;
            }
        }

        const body = buildHeartbeatBody(userState.gid);
        sendMsgAsync('gamepb.userpb.UserService', 'Heartbeat', body, 20000, { priority: 'critical', criticalLane: 'heartbeat' }).then(({ body: replyBody }) => {
            const hadMiss = heartbeatMissCount;
            lastHeartbeatResponse = Date.now();
            heartbeatMissCount = 0;
            if (hadMiss > 0) {
                log('心跳', `心跳已恢复正常（此前连续未响应 ${hadMiss} 次）`);
                networkEvents.emit('heartbeat_recovered', { previousMisses: hadMiss });
            }
            try {
                const reply = types.HeartbeatReply.decode(replyBody);
                applyServerVersionInfo(reply.version_info);
                if (reply.server_time) {
                    const serverTime = toNum(reply.server_time);
                    const serverTimeMs = serverTime > 1e12 ? serverTime : serverTime * 1000;
                    syncServerTime(serverTimeMs);
                }
            } catch { }
        }).catch(() => { });
    });
}

function buildHeartbeatBody(gid) {
    return Buffer.from(types.HeartbeatRequest.encode(types.HeartbeatRequest.create({
        gid: toLong(gid),
        client_version: getClientVersion(),
        field_3: toLong(0),
    })).finish());
}

// ============ WebSocket 连接 ============
let savedLoginCallback = null;
let savedCode = null;
let reconnectAttempts = 0;
let networkStopped = false;

function buildWebSocketHeaders(deviceProtocol) {
    const resourceVersion = String(getClientVersion() || '').split('_')[0];
    const headers = {
        'Origin': 'https://gate-obt.nqf.qq.com',
        'Referer': `https://appservice.qq.com/1112386029/${resourceVersion}/page-frame.html`,
    };
    const userAgent = resolveDeviceFingerprint(deviceProtocol).userAgent;
    if (userAgent) headers['User-Agent'] = userAgent;
    return headers;
}

const MAX_RECONNECT_ATTEMPTS = 5;
const RECONNECT_BASE_DELAY_MS = 2000;
const RECONNECT_MAX_DELAY_MS = 30000;

function closeCurrentWs({ terminate = false } = {}) {
    const current = ws;
    if (!current) return;
    ws = null;
    current.removeAllListeners();
    try {
        if (terminate && typeof current.terminate === 'function') current.terminate();
        else current.close();
    } catch { }
}

function getReconnectDelayMs() {
    const delay = RECONNECT_BASE_DELAY_MS * (2 ** Math.max(0, reconnectAttempts - 1));
    return Math.min(RECONNECT_MAX_DELAY_MS, delay);
}

function scheduleReconnect(reason) {
    if (networkStopped || !savedLoginCallback) return;
    if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        const message = `自动重连失败次数过多，已停止重连${reason ? ` (${reason})` : ''}`;
        logWarn('系统', `[WS] ${message}`);
        networkEvents.emit('reconnect_failed', {
            attempts: reconnectAttempts,
            reason: reason || '',
        });
        return;
    }

    reconnectAttempts += 1;
    const delayMs = getReconnectDelayMs();
    networkScheduler.setTimeoutTask('auto_reconnect', delayMs, () => {
        if (networkStopped || !savedLoginCallback) return;
        log('系统', `[WS] 尝试自动重连... (${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);
        reconnect(null);
    });
}

function connect(code, onLoginSuccess) {
    networkStopped = false;
    savedLoginCallback = onLoginSuccess;
    if (code) savedCode = code;
    // 获取设备协议配置
    let deviceProtocol = null;
    try {
        const store = getStoreModule();
        deviceProtocol = store.getDeviceProtocolForAccount(process.env.FARM_ACCOUNT_ID);
    // eslint-disable-next-line unused-imports/no-unused-vars
    } catch (e) {
        log('system', `failed to load device protocol config: ${e.message}`, {
            module: 'network',
            event: 'device_protocol',
            isWarn: true,
        });
    }

    let deviceFingerprint;
    try {
        deviceFingerprint = resolveDeviceFingerprint(deviceProtocol);
    } catch (error) {
        logWarn('系统', `设备协议校验失败，已中止连接：${error.message}`);
        networkEvents.emit('security_error', { message: error.message });
        return;
    }
    const clientVersion = getClientVersion();
    const url = `${CONFIG.serverUrl}?platform=${CONFIG.platform}&os=${deviceFingerprint.os}&ver=${clientVersion}&code=${savedCode}&openID=`;
    closeCurrentWs({ terminate: true });

    // 输出自定义设备信息日志
    if (deviceProtocol && deviceProtocol.enabled) {
        const deviceInfo = [
            `品牌: ${deviceProtocol.deviceBrand || '未设置'}`,
            `型号: ${deviceProtocol.deviceModel || '未设置'}`,
            `MAC: ${deviceProtocol.deviceMac || '未设置'}`,
            `设备ID: ${deviceProtocol.deviceId || '未设置'}`,
            `IMEI: ${deviceProtocol.imei || '未设置'}`,
        ].join(' | ');
        const userAgent = String(deviceProtocol.userAgent || '').trim();
        log('系统', `使用自定义设备协议登录\n${deviceInfo}\nUA: ${userAgent ? `${userAgent.substring(0, 100)}...` : '不发送'}`, {
            module: 'network',
            event: '设备协议',
        });
    }

    const socket = new WebSocket(url, {
        headers: buildWebSocketHeaders(deviceProtocol),
    });
    ws = socket;

    socket.binaryType = 'arraybuffer';

    socket.on('open', async () => {
        reconnectAttempts = 0;
        try {
            if (socket._socket && typeof socket._socket.setKeepAlive === 'function') {
                socket._socket.setKeepAlive(true, 15000);
            }
        } catch { }
        trafficMeter.reset();
        stallProbe.reset();
        startTrafficStatsLog();
        try {
            await startSecurityRuntime(deviceProtocol);
            await sendLogin(onLoginSuccess, deviceProtocol);
        } catch (error) {
            logWarn('ACE', `安全运行时启动失败，已中止登录：${error.message}`);
            networkEvents.emit('security_error', { message: error.message });
            stopSecurityRuntime('初始化失败');
            closeCurrentWs({ terminate: true });
        }
    });

    socket.on('message', (data) => {
        handleMessage(Buffer.isBuffer(data) ? data : Buffer.from(data));
    });

    socket.on('close', (code, _reason) => {
        if (ws !== socket) return;
        ws = null;
        logWarn('系统', `[WS] 连接关闭 (code=${code})`);
        networkEvents.emit('disconnect', { code });
        cleanup();
        scheduleReconnect(`close:${code}`);
    });

    socket.on('error', (err) => {
        const message = err && err.message ? String(err.message) : '';
        logWarn('系统', `[WS] 错误: ${message}`);
        const match = message.match(/Unexpected server response:\s*(\d+)/i);
        if (match) {
            const code = Number.parseInt(match[1], 10) || 0;
            if (code) {
                setWsErrorState(code, message);
                networkEvents.emit('ws_error', { code, message });
            }
        }
    });
}

function cleanup(reason = '网络清理') {
    userState.unlockedSceneIds = [];
    userState.globalSceneId = 0;
    shareInfoState.clear();
    stopSecurityRuntime(reason);
    rejectAllQueuedRequests(`请求已中断: ${reason}`);
    rejectAllPendingRequests(`请求已中断: ${reason}`);
    networkScheduler.clearAll();
    // pendingCallbacks.clear();
}

function reconnect(newCode) {
    if (networkStopped || !savedLoginCallback) return false;
    cleanup('主动重连');
    closeCurrentWs({ terminate: true });
    userState.gid = 0;
    connect(newCode || savedCode, savedLoginCallback);
    return true;
}

function stopNetwork(reason = '停止网络') {
    networkStopped = true;
    savedLoginCallback = null;
    reconnectAttempts = 0;
    stopSecurityRuntime(reason);
    rejectAllQueuedRequests(`请求已中断: ${reason}`);
    rejectAllPendingRequests(`请求已中断: ${reason}`);
    networkScheduler.clearAll();
    closeCurrentWs({ terminate: true });
    userState.gid = 0;
}

function getWs() { return ws; }
function isConnected() { return !!(ws && ws.readyState === WebSocket.OPEN); }
function getAceStatus() {
    if (aceService) return aceService.getStatus();
    return tsdkRuntime ? { running: false, runtime: tsdkRuntime.getStatus() } : null;
}

module.exports = {
    connect, reconnect, cleanup, stopNetwork, getWs, isConnected,
    loginGameScene, invalidateGameScene, applyShareInfos, getDailyShareInfo, isSceneLoginVersion,
    sendMsg, sendMsgAsync,
    getUserState,
    getWsErrorState,
    getGatewayHealth,
    getGatewayLoad,
    isGatewayIdleForBackground,
    waitForGatewayIdle,
    GatewayBusyError,
    getAceStatus,
    buildLoginDeviceInfo,
    buildLoginBody,
    buildPlayerLoginBody,
    buildHeartbeatBody,
    buildWebSocketHeaders,
    buildTsdkDeviceInfo,
    resolveDeviceFingerprint,
    extractServerClientVersion,
    applyServerVersionInfo,
    networkEvents,
    handleMessage,
    MAX_HEARTBEAT_MISS,
};
