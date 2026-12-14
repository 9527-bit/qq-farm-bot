const crypto = require('node:crypto');
const WebSocket = require('ws');

const APPSTORE_GUID_SUBSCRIBE_URL = 'wss://yybadaccessuse.3g.qq.com/pcyyb/subscribe';
const DEFAULT_GUID_REGISTER_TIMEOUT_MS = 12000;
const GUID_PATTERN = /^[a-f0-9]{32}$/;

function createAppStoreGuid() {
  return crypto.randomBytes(16).toString('hex');
}

/** Activate the App Store OAuth session GUID using the YYB subscribe PING/PONG handshake. */
function registerAppStoreGuid(guid, options = {}) {
  const value = String(guid || '');
  if (!GUID_PATTERN.test(value)) {
    return Promise.reject(new TypeError('App Store GUID must be 32 lowercase hexadecimal characters'));
  }

  const url = String(options.url || APPSTORE_GUID_SUBSCRIBE_URL);
  const timeoutMs = Math.max(100, Number(options.timeoutMs) || DEFAULT_GUID_REGISTER_TIMEOUT_MS);
  const WebSocketImpl = options.WebSocket || WebSocket;
  const pingPayload = JSON.stringify({ guid: value, type: 2 });

  return new Promise((resolve, reject) => {
    let socket;
    let timer;
    let settled = false;

    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (socket) {
        socket.removeAllListeners('open');
        socket.removeAllListeners('pong');
        socket.removeAllListeners('error');
        socket.removeAllListeners('close');
        try { socket.terminate(); } catch {}
      }
      if (error) reject(error);
      else resolve();
    };

    try {
      socket = new WebSocketImpl(url, {
        handshakeTimeout: timeoutMs,
        perMessageDeflate: false,
      });
    } catch (error) {
      reject(error);
      return;
    }

    timer = setTimeout(() => {
      finish(new Error('App Store GUID activation timed out waiting for PONG'));
    }, timeoutMs);
    timer.unref?.();

    socket.once('open', () => {
      try {
        socket.ping(pingPayload);
      } catch (error) {
        finish(error);
      }
    });
    socket.once('pong', () => finish());
    socket.once('error', error => finish(error));
    socket.once('close', () => finish(new Error('App Store GUID activation closed before PONG')));
  });
}

module.exports = {
  APPSTORE_GUID_SUBSCRIBE_URL,
  DEFAULT_GUID_REGISTER_TIMEOUT_MS,
  createAppStoreGuid,
  registerAppStoreGuid,
};
