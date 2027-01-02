"use strict";

const { EventEmitter } = require("events");

const MC_CONTAINER = "mc-server";
const DEFAULT_LOCK_CONTAINER = (process.env.RESOURCE_LOCK_CONTAINER || process.env.TA_LOCK_CONTAINER || "").trim();
const DEFAULT_LOCK_REASON = (process.env.RESOURCE_LOCK_REASON || "").trim();
const DEFAULT_MEM_LIMIT_BYTES = 5500 * 1024 * 1024;

function stripAnsiAndPrompt(line) {
  return line
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/\r/g, "")
    .replace(/^>+\.{0,4}\s?/, "")
    .trimEnd();
}

// Tools inside the Minecraft container (rcon-cli) log these two lines on every call.
// Only this exact pair from the container itself is hidden: RCON errors, failed logins
// and connections from any other address stay visible. The server's own log is untouched.
const LOCAL_RCON_NOISE_RE =
  /^\[[^\]]+\] \[[^\]]+\/INFO\](?: \[[^\]]+\])?: Thread RCON Client \/0:0:0:0:0:0:0:1 (?:started|shutting down)$/;

function isLocalRconNoise(line) {
  return LOCAL_RCON_NOISE_RE.test(line);
}

function calcCpuStats(stats) {
  const cpuDelta =
    (stats?.cpu_stats?.cpu_usage?.total_usage || 0) -
    (stats?.precpu_stats?.cpu_usage?.total_usage || 0);
  const sysDelta =
    (stats?.cpu_stats?.system_cpu_usage || 0) -
    (stats?.precpu_stats?.system_cpu_usage || 0);
  const cpuCores =
    stats?.cpu_stats?.online_cpus ||
    stats?.cpu_stats?.cpu_usage?.percpu_usage?.length ||
    1;
  if (sysDelta <= 0 || cpuDelta <= 0) {
    return { cpuPercent: 0, cpuRawPercent: 0, cpuCores };
  }
  const cpuPercent = Number(Math.min(100, Math.max(0, (cpuDelta / sysDelta) * 100)).toFixed(1));
  const cpuRawPercent = Number(((cpuDelta / sysDelta) * cpuCores * 100).toFixed(1));
  return { cpuPercent, cpuRawPercent, cpuCores };
}

function calcMemUsage(stats) {
  const raw = stats?.memory_stats?.usage || 0;
  const cache =
    stats?.memory_stats?.stats?.inactive_file ??
    stats?.memory_stats?.stats?.cache ??
    0;
  const used = raw > cache ? raw - cache : raw;
  const limit = stats?.memory_stats?.limit || DEFAULT_MEM_LIMIT_BYTES;
  return { usedBytes: used, limitBytes: limit };
}

function calcNetworkTotals(stats) {
  let rxBytes = 0;
  let txBytes = 0;
  const networks = stats?.networks;
  if (networks && typeof networks === "object") {
    for (const iface of Object.values(networks)) {
      if (!iface || typeof iface !== "object") continue;
      const rx = Number(iface.rx_bytes);
      const tx = Number(iface.tx_bytes);
      if (Number.isFinite(rx) && rx > 0) rxBytes += rx;
      if (Number.isFinite(tx) && tx > 0) txBytes += tx;
    }
  }
  return { rxBytes: Math.floor(rxBytes), txBytes: Math.floor(txBytes) };
}

function createDockerService(
  docker,
  { container: containerName = MC_CONTAINER, lockContainer, lockReason, now: nowFn = () => Date.now() } = {}
) {
  let cachedStats = null;
  let cachedStatsAt = 0;
  let prevNet = null;
  let lastNetRate = { rxBps: 0, txBps: 0 };

  const targetLock = (
    lockContainer !== undefined
      ? String(lockContainer)
      : process.env.RESOURCE_LOCK_CONTAINER || process.env.TA_LOCK_CONTAINER || ""
  ).trim();
  const activeReason = (
    lockReason !== undefined ? String(lockReason) : process.env.RESOURCE_LOCK_REASON || ""
  ).trim();

  async function getTaLockStatus() {
    if (!targetLock) {
      return { locked: false, container: null, reason: null };
    }
    try {
      const info = await docker.getContainer(targetLock).inspect();
      const running = Boolean(info?.State?.Running);
      if (running) {
        return {
          locked: true,
          container: targetLock,
          reason: activeReason || `Resource lock container (${targetLock}) is active — Server Start Locked`,
        };
      }
      return { locked: false, container: targetLock, reason: null };
    } catch (err) {
      if (err && (err.statusCode === 404 || err.status === 404)) {
        return { locked: false, container: targetLock, reason: null };
      }
      return {
        locked: false,
        container: targetLock,
        reason: null,
        checkWarning: err?.message || "Unable to inspect resource lock container",
      };
    }
  }

  // Quick check without resource statistics, for lists of servers.
  async function getServerState() {
    const info = await docker.getContainer(containerName).inspect();
    const running = Boolean(info?.State?.Running);
    const state = !running ? "Offline" : info?.State?.Health?.Status === "starting" ? "Starting" : "Running";
    return { state, startedAt: running ? info?.State?.StartedAt || null : null };
  }

  async function getServerSummary() {
    const container = docker.getContainer(containerName);
    const info = await container.inspect();
    const running = Boolean(info?.State?.Running);
    const healthStatus = info?.State?.Health?.Status || null;

    let state = "Offline";
    if (running) {
      state = healthStatus === "starting" ? "Starting" : "Running";
    }

    const startedAt = running ? info?.State?.StartedAt || null : null;
    const uptimeSeconds =
      running && startedAt
        ? Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 1000))
        : 0;

    let cpuPercent = 0;
    let cpuRawPercent = 0;
    let cpuCores = 0;
    let memUsedBytes = 0;
    let memLimitBytes = info?.HostConfig?.Memory || DEFAULT_MEM_LIMIT_BYTES;
    let netRxBytes = 0;
    let netTxBytes = 0;
    let netRxBps = 0;
    let netTxBps = 0;

    if (running) {
      const now = nowFn();
      if (!cachedStats || now - cachedStatsAt > 2000) {
        try {
          cachedStats = await container.stats({ stream: false });
          cachedStatsAt = now;
          const net = calcNetworkTotals(cachedStats);
          if (
            prevNet &&
            prevNet.startedAt === startedAt &&
            now > prevNet.at &&
            net.rxBytes >= prevNet.rxBytes &&
            net.txBytes >= prevNet.txBytes
          ) {
            const dtSec = (now - prevNet.at) / 1000;
            lastNetRate = {
              rxBps: Math.round((net.rxBytes - prevNet.rxBytes) / dtSec),
              txBps: Math.round((net.txBytes - prevNet.txBytes) / dtSec),
            };
          } else if (
            !prevNet ||
            prevNet.startedAt !== startedAt ||
            net.rxBytes < prevNet.rxBytes ||
            net.txBytes < prevNet.txBytes
          ) {
            lastNetRate = { rxBps: 0, txBps: 0 };
          }
          prevNet = { rxBytes: net.rxBytes, txBytes: net.txBytes, at: now, startedAt };
        } catch {
          // Ignore transient stats errors while starting/stopping
        }
      }
      if (cachedStats) {
        const cpu = calcCpuStats(cachedStats);
        cpuPercent = cpu.cpuPercent;
        cpuRawPercent = cpu.cpuRawPercent;
        cpuCores = cpu.cpuCores;
        const mem = calcMemUsage(cachedStats);
        memUsedBytes = mem.usedBytes;
        if (mem.limitBytes > 0) {
          memLimitBytes = mem.limitBytes;
        }
        const net = calcNetworkTotals(cachedStats);
        netRxBytes = net.rxBytes;
        netTxBytes = net.txBytes;
        netRxBps = lastNetRate.rxBps;
        netTxBps = lastNetRate.txBps;
      }
    } else {
      cachedStats = null;
      cachedStatsAt = 0;
      prevNet = null;
      lastNetRate = { rxBps: 0, txBps: 0 };
    }

    const memPercent =
      memLimitBytes > 0 ? Number(Math.min(100, (memUsedBytes / memLimitBytes) * 100).toFixed(1)) : 0;

    return {
      container: containerName,
      state,
      healthStatus,
      startedAt,
      uptimeSeconds,
      cpuPercent,
      cpuRawPercent,
      cpuCores,
      memUsedBytes,
      memLimitBytes,
      memPercent,
      netRxBytes,
      netTxBytes,
      netRxBps,
      netTxBps,
    };
  }

  async function startServer() {
    const taLock = await getTaLockStatus();
    if (taLock.locked) {
      const err = new Error(taLock.reason);
      err.statusCode = 409;
      throw err;
    }

    const container = docker.getContainer(containerName);
    const info = await container.inspect();
    if (info?.State?.Running) {
      return { alreadyRunning: true };
    }
    await container.start();
    cachedStats = null;
    return { started: true };
  }

  async function stopServer(rconSendFn) {
    const container = docker.getContainer(containerName);
    const info = await container.inspect();
    if (!info?.State?.Running) {
      return { alreadyStopped: true };
    }
    if (typeof rconSendFn === "function") {
      try {
        await rconSendFn("save-all");
        await new Promise((r) => setTimeout(r, 1200));
      } catch {
        // RCON may not be listening yet if stopped during startup
      }
    }
    await container.stop({ t: 45 });
    cachedStats = null;
    return { stopped: true };
  }

  async function restartServer(rconSendFn) {
    const taLock = await getTaLockStatus();
    if (taLock.locked) {
      const err = new Error(taLock.reason);
      err.statusCode = 409;
      throw err;
    }
    await stopServer(rconSendFn);
    const container = docker.getContainer(containerName);
    await container.start();
    cachedStats = null;
    return { restarted: true };
  }

  async function createLogStream() {
    const emitter = new EventEmitter();
    const container = docker.getContainer(containerName);
    const info = await container.inspect();
    const isTty = Boolean(info?.Config?.Tty);

    const stream = await container.logs({
      follow: true,
      stdout: true,
      stderr: true,
      tail: 500, // the page keeps 500 lines; hidden lines count here too
      timestamps: false,
    });

    let lineBuf = "";
    let frameBuf = Buffer.alloc(0);

    function emitText(text) {
      lineBuf += text;
      const parts = lineBuf.split("\n");
      lineBuf = parts.pop() || "";
      for (const raw of parts) {
        const clean = stripAnsiAndPrompt(raw);
        if (clean && !isLocalRconNoise(clean)) {
          emitter.emit("line", clean);
        }
      }
    }

    stream.on("data", (chunk) => {
      if (isTty) {
        emitText(chunk.toString("utf8"));
        return;
      }
      frameBuf = Buffer.concat([frameBuf, chunk]);
      while (frameBuf.length >= 8) {
        const payloadLen = frameBuf.readUInt32BE(4);
        if (frameBuf.length < 8 + payloadLen) {
          break;
        }
        const payload = frameBuf.subarray(8, 8 + payloadLen).toString("utf8");
        frameBuf = frameBuf.subarray(8 + payloadLen);
        emitText(payload);
      }
    });

    stream.on("end", () => {
      const rest = stripAnsiAndPrompt(lineBuf);
      if (rest.trim() && !isLocalRconNoise(rest)) {
        emitter.emit("line", rest);
      }
      emitter.emit("end");
    });

    stream.on("error", (err) => {
      emitter.emit("error", err);
    });

    emitter.close = () => {
      try {
        stream.destroy();
      } catch {
        // Ignore destroy errors
      }
    };

    return emitter;
  }

  return {
    getTaLockStatus,
    getServerState,
    getServerSummary,
    startServer,
    stopServer,
    restartServer,
    createLogStream,
  };
}

module.exports = {
  MC_CONTAINER,
  DEFAULT_LOCK_CONTAINER,
  TA_LOCK_CONTAINER: DEFAULT_LOCK_CONTAINER,
  DEFAULT_MEM_LIMIT_BYTES,
  calcCpuStats,
  calcMemUsage,
  calcNetworkTotals,
  createDockerService,
  isLocalRconNoise,
};
