const fs = require('node:fs');

const STALL_GRACE_MS = 5000;
const LOOP_DELAY_WARN_MS = 3000;
const CLOCK_SKEW_WARN_MS = 2000;
const CGROUP_CPU_STAT_PATHS = ['/sys/fs/cgroup/cpu.stat', '/sys/fs/cgroup/cpu/cpu.stat'];

function parseCpuStat(text) {
  const out = { nrThrottled: 0, throttledUs: 0 };
  for (const line of String(text || '').split('\n')) {
    const [key, value] = line.trim().split(/\s+/);
    if (key === 'nr_throttled') out.nrThrottled = Number(value) || 0;
    else if (key === 'throttled_usec') out.throttledUs = Number(value) || 0;
  }
  return out;
}

function readCgroupCpuStat() {
  for (const file of CGROUP_CPU_STAT_PATHS) {
    try {
      if (fs.existsSync(file)) return String(fs.readFileSync(file, 'utf8'));
    } catch {}
  }
  return '';
}

function createStallProbe(options = {}) {
  const intervalMs = Math.max(1000, Number(options.intervalMs) || 60000);
  const graceMs = Math.max(0, Number(options.graceMs ?? STALL_GRACE_MS));
  const loopDelayWarnMs = Math.max(0, Number(options.loopDelayWarnMs ?? LOOP_DELAY_WARN_MS));
  const clockSkewWarnMs = Math.max(0, Number(options.clockSkewWarnMs ?? CLOCK_SKEW_WARN_MS));
  const now = options.now || (() => Date.now());
  const mono = options.mono || (() => process.hrtime.bigint());
  const readCpuStat = options.readCpuStat || readCgroupCpuStat;

  let perf = null;
  try {
    perf = require('node:perf_hooks');
  } catch {}

  let eluPrev = null;
  const elu = options.elu || (() => {
    if (!perf?.performance?.eventLoopUtilization) return { idle: 0, active: 0 };
    const delta = perf.performance.eventLoopUtilization(eluPrev);
    eluPrev = perf.performance.eventLoopUtilization();
    return { idle: Number(delta?.idle) || 0, active: Number(delta?.active) || 0 };
  });

  let delayHistogram = null;
  const loopDelay = options.loopDelay || (() => {
    if (!delayHistogram && perf?.monitorEventLoopDelay) {
      try {
        delayHistogram = perf.monitorEventLoopDelay({ resolution: 20 });
        delayHistogram.enable();
      } catch {
        delayHistogram = null;
      }
    }
    if (!delayHistogram) return { maxMs: 0, p99Ms: 0 };
    const maxMs = Number(delayHistogram.max) / 1e6;
    const p99Ms = Number(delayHistogram.percentile(99)) / 1e6;
    try { delayHistogram.reset(); } catch {}
    return { maxMs: Math.round(maxMs * 10) / 10, p99Ms: Math.round(p99Ms * 10) / 10 };
  });

  let lastWall = 0;
  let lastMono = BigInt(0);
  let lastCpu = { nrThrottled: 0, throttledUs: 0 };
  let primed = false;
  let tickCount = 0;
  let stallCount = 0;
  let worstDelayMs = 0;
  let worst = null;

  function round1(v) {
    return Math.round(v * 10) / 10;
  }

  function classify(report, stallMs) {
    if (report.skewMs > clockSkewWarnMs) {
      return `时钟跳变或主机挂起（墙钟比单调钟多走 ${round1(report.skewMs / 1000)}s，单调钟不计挂起时间）`;
    }
    if (!report.stalled) return `定时器没迟到，但事件循环出现过同步阻塞（峰值 ${round1(report.loopDelayMaxMs / 1000)}s）`;
    if (report.activeMs >= stallMs * 0.6) return `事件循环被同步代码占住（活跃 ${round1(report.activeMs / 1000)}s）`;
    if (report.throttledUs > 0) return `容器 CPU 配额被打满（限流 ${round1(report.throttledUs / 1000)}ms/${report.nrThrottled} 次）`;
    if (report.activeMs < stallMs * 0.2 && report.loopDelayMaxMs < loopDelayWarnMs) {
      return '进程未被调度（虚拟机热迁移/快照/宿主抢占/cgroup 冻结，这期间什么都没跑）';
    }
    return `停顿 ${round1(stallMs / 1000)}s，证据不足以定性`;
  }

  function tick() {
    const wall = now();
    const monoNow = mono();
    if (!primed) {
      primed = true;
      lastWall = wall;
      lastMono = monoNow;
      lastCpu = parseCpuStat(readCpuStat());
      elu();
      loopDelay();
      return null;
    }
    tickCount += 1;

    const wallDeltaMs = wall - lastWall;
    const monoDeltaMs = Number((monoNow - lastMono) / BigInt(1000000));
    lastWall = wall;
    lastMono = monoNow;

    const cpu = parseCpuStat(readCpuStat());
    const throttledUs = Math.max(0, cpu.throttledUs - lastCpu.throttledUs);
    const nrThrottled = Math.max(0, cpu.nrThrottled - lastCpu.nrThrottled);
    lastCpu = cpu;

    const eluDelta = elu();
    const delay = loopDelay();
    let mem = { rss: 0, heapUsed: 0 };
    try {
      mem = process.memoryUsage();
    } catch {}

    const stalled = wallDeltaMs > intervalMs + graceMs;
    const report = {
      wallDeltaMs,
      monoDeltaMs,
      skewMs: wallDeltaMs - monoDeltaMs,
      activeMs: eluDelta.active,
      idleMs: eluDelta.idle,
      loopDelayMaxMs: delay.maxMs,
      loopDelayP99Ms: delay.p99Ms,
      throttledUs,
      nrThrottled,
      rssMb: Math.round(mem.rss / 1048576),
      heapUsedMb: Math.round(mem.heapUsed / 1048576),
      missedTicks: Math.max(0, Math.ceil(wallDeltaMs / intervalMs) - 1),
      stalled,
      cause: '',
    };
    if (stalled) {
      stallCount += 1;
      if (!worst || wallDeltaMs > worst.wallDeltaMs) worst = report;
    }
    worstDelayMs = Math.max(worstDelayMs, delay.maxMs);
    report.cause = classify(report, Math.max(0, wallDeltaMs - intervalMs));

    if (!report.stalled && report.loopDelayMaxMs < loopDelayWarnMs) return null;
    return report;
  }

  function reset() {
    primed = false;
    tickCount = 0;
    stallCount = 0;
    worstDelayMs = 0;
    worst = null;
  }

  function format(report) {
    const parts = [
      `wall=${round1(report.wallDeltaMs / 1000)}s`,
      `mono=${round1(report.monoDeltaMs / 1000)}s`,
      `活跃=${round1(report.activeMs / 1000)}s`,
      `空闲=${round1(report.idleMs / 1000)}s`,
      `loop延迟峰值=${round1(report.loopDelayMaxMs / 1000)}s`,
    ];
    if (report.nrThrottled > 0 || report.throttledUs > 0) {
      parts.push(`限流+${round1(report.throttledUs / 1000)}ms/${report.nrThrottled}次`);
    }
    parts.push(`内存[rss=${report.rssMb}MB,heap=${report.heapUsedMb}MB]`);
    parts.push(`判定=${report.cause}`);
    return parts.join(' ');
  }

  function summary() {
    if (!tickCount) return '未采样';
    const base = `采样${tickCount}次, 停顿${stallCount}次, loop延迟峰值=${round1(worstDelayMs / 1000)}s`;
    return worst
      ? `${base}; 最长 wall=${round1(worst.wallDeltaMs / 1000)}s mono=${round1(worst.monoDeltaMs / 1000)}s 判定=${worst.cause}`
      : base;
  }

  return { tick, reset, format, summary, stats: () => ({ tickCount, stallCount, worst }) };
}

module.exports = {
  STALL_GRACE_MS,
  LOOP_DELAY_WARN_MS,
  CLOCK_SKEW_WARN_MS,
  createStallProbe,
};
