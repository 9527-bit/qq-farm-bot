const fs = require('node:fs');

const PROC_TCP_FILES = ['/proc/net/tcp', '/proc/net/tcp6'];

function hexIpv4ToDotted(hex) {
  const value = Number.parseInt(hex, 16);
  return [value & 255, (value >> 8) & 255, (value >> 16) & 255, (value >>> 24) & 255].join('.');
}

function parseSocketQueues(text, match) {
  const lines = String(text || '').split('\n');
  for (let i = 1; i < lines.length; i++) {
    const fields = lines[i].trim().split(/\s+/);
    if (fields.length < 10) continue;
    const local = String(fields[1]).split(':');
    const remote = String(fields[2]).split(':');
    if (Number.parseInt(local[1], 16) !== match.localPort) continue;
    if (Number.parseInt(remote[1], 16) !== match.remotePort) continue;
    if (remote[0].length === 8 && match.remoteAddress && hexIpv4ToDotted(remote[0]) !== match.remoteAddress) continue;
    const queues = String(fields[4]).split(':');
    return { txQueue: Number.parseInt(queues[0], 16) || 0, rxQueue: Number.parseInt(queues[1], 16) || 0 };
  }
  return null;
}

function readSocketQueues(localPort, remotePort, remoteAddress) {
  const match = {
    localPort: Number(localPort) || 0,
    remotePort: Number(remotePort) || 0,
    remoteAddress: String(remoteAddress || ''),
  };
  if (!match.localPort || !match.remotePort) return null;
  for (const filePath of PROC_TCP_FILES) {
    try {
      const hit = parseSocketQueues(fs.readFileSync(filePath, 'utf8'), match);
      if (hit) return hit;
    } catch {
      // 非 Linux 或权限受限时静默降级
    }
  }
  return null;
}

module.exports = { readSocketQueues, parseSocketQueues, hexIpv4ToDotted };
