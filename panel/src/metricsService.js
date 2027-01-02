"use strict";

const fs = require("node:fs");

const WINDOWS_MS = { "15m": 15 * 60 * 1000, "1h": 60 * 60 * 1000 };

// `file` keeps the last hour across panel restarts. Without it the history lives in memory only.
function createMetricsService({
  dockerService,
  slpService,
  sampleIntervalMs = 10_000,
  maxSamples = 360,
  file = null,
  saveIntervalMs = 60_000,
  now = () => Date.now(),
} = {}) {
  const samples = loadSamples();
  let savedAt = 0;
  let timer = null;
  let inFlight = false;

  function loadSamples() {
    if (!file) return [];
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      const oldest = now() - WINDOWS_MS["1h"];
      return saved.filter((s) => s && Number.isFinite(s.ts) && s.ts >= oldest && s.ts <= now()).slice(-maxSamples);
    } catch {
      // No history yet, or an unreadable file: start empty.
      return [];
    }
  }

  function saveSamples() {
    if (!file) return;
    savedAt = now();
    try {
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(samples), { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
    } catch {
      // The charts keep working from memory
    }
  }

  function pushSample(summary, playersOnline = 0) {
    if (!summary || typeof summary !== "object") return null;
    const memUsedBytes = Math.max(0, Number(summary.memUsedBytes || 0));
    const memLimitBytes = Math.max(0, Number(summary.memLimitBytes || 0));
    const computedMemPct =
      memLimitBytes > 0 ? Number(Math.min(100, (memUsedBytes / memLimitBytes) * 100).toFixed(1)) : 0;

    const sample = {
      ts: now(),
      state: summary.state || "Offline",
      cpuPercent: Math.max(0, Math.min(100, Number(summary.cpuPercent || 0))),
      cpuCores: Math.max(0, Number(summary.cpuCores || 0)),
      memUsedBytes,
      memLimitBytes,
      memPercent:
        summary.memPercent !== undefined && summary.memPercent !== null
          ? Math.max(0, Math.min(100, Number(summary.memPercent || 0)))
          : computedMemPct,
      netRxBps: Math.max(0, Number(summary.netRxBps || 0)),
      netTxBps: Math.max(0, Number(summary.netTxBps || 0)),
      netRxBytes: Math.max(0, Number(summary.netRxBytes || 0)),
      netTxBytes: Math.max(0, Number(summary.netTxBytes || 0)),
      playersOnline: Math.max(0, Number(playersOnline || 0)),
    };

    samples.push(sample);
    if (samples.length > maxSamples) {
      samples.splice(0, samples.length - maxSamples);
    }
    if (now() - savedAt >= saveIntervalMs) saveSamples();
    return sample;
  }

  async function sampleOnce() {
    if (inFlight) return null;
    inFlight = true;
    try {
      const summary = await dockerService.getServerSummary();
      let playersOnline = 0;
      if (summary?.state === "Running" && typeof slpService?.ping === "function") {
        try {
          const ping = await slpService.ping();
          playersOnline = Number(ping?.online || 0);
        } catch {
          playersOnline = 0;
        }
      }
      return pushSample(summary, playersOnline);
    } catch {
      return null;
    } finally {
      inFlight = false;
    }
  }

  function seedIfEmpty(summary, playersOnline = 0) {
    if (samples.length === 0 && summary) {
      return pushSample(summary, playersOnline);
    }
    return null;
  }

  function getHistory({ range = "1h" } = {}) {
    const normalizedRange = range === "15m" ? "15m" : "1h";
    const to = now();
    const from = to - WINDOWS_MS[normalizedRange];
    const filtered = samples.filter((s) => s.ts >= from);
    return {
      range: normalizedRange,
      intervalMs: sampleIntervalMs,
      from,
      to,
      samples: filtered,
      latest: filtered.length > 0 ? filtered[filtered.length - 1] : null,
    };
  }

  function start() {
    if (timer) return;
    sampleOnce().catch(() => {});
    timer = setInterval(() => {
      sampleOnce().catch(() => {});
    }, sampleIntervalMs);
    timer.unref?.();
  }

  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
    saveSamples();
  }

  return {
    pushSample,
    sampleOnce,
    seedIfEmpty,
    getHistory,
    start,
    stop,
  };
}

module.exports = {
  createMetricsService,
};
