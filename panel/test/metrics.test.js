"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { calcCpuStats, calcNetworkTotals, createDockerService } = require("../src/dockerService");
const { createMetricsService } = require("../src/metricsService");
const { hashPassword } = require("../src/auth");
const { createPanel } = require("./helpers");

test("calcCpuStats normalizes CPU usage to 0-100% across host vCPUs", () => {
  const cpu = calcCpuStats({
    cpu_stats: {
      online_cpus: 8,
      cpu_usage: { total_usage: 2_000_000_000 },
      system_cpu_usage: 10_000_000_000,
    },
    precpu_stats: {
      cpu_usage: { total_usage: 1_000_000_000 },
      system_cpu_usage: 2_000_000_000,
    },
  });
  // delta = 1e9 / 8e9 = 12.5% normalized (100% single-core raw)
  assert.equal(cpu.cpuCores, 8);
  assert.equal(cpu.cpuPercent, 12.5);
  assert.equal(cpu.cpuRawPercent, 100);

  const zero = calcCpuStats({
    cpu_stats: { online_cpus: 8, cpu_usage: { total_usage: 100 }, system_cpu_usage: 100 },
    precpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 100 },
  });
  assert.equal(zero.cpuPercent, 0);
  assert.equal(zero.cpuRawPercent, 0);
});

test("calcNetworkTotals sums rx_bytes and tx_bytes across all container interfaces", () => {
  const totals = calcNetworkTotals({
    networks: {
      eth0: { rx_bytes: 1500, tx_bytes: 4000 },
      eth1: { rx_bytes: 500, tx_bytes: 1000 },
    },
  });
  assert.deepEqual(totals, { rxBytes: 2000, txBytes: 5000 });
  assert.deepEqual(calcNetworkTotals({}), { rxBytes: 0, txBytes: 0 });
});

test("createDockerService computes RX/TX speed deltas and resets on offline or counter drop", async () => {
  let clock = 10_000;
  let running = true;
  let startedAt = "2026-12-27T16:00:00Z";
  let rx = 1_000_000;
  let tx = 2_000_000;

  const fakeDocker = {
    getContainer() {
      return {
        inspect: async () => ({
          State: { Running: running, Health: { Status: "healthy" }, StartedAt: startedAt },
          HostConfig: { Memory: 12 * 1024 * 1024 * 1024 },
        }),
        stats: async () => ({
          cpu_stats: {
            online_cpus: 8,
            cpu_usage: { total_usage: 1_800_000_000 },
            system_cpu_usage: 10_000_000_000,
          },
          precpu_stats: {
            cpu_usage: { total_usage: 1_000_000_000 },
            system_cpu_usage: 2_000_000_000,
          },
          memory_stats: {
            usage: 5 * 1024 * 1024 * 1024,
            limit: 12 * 1024 * 1024 * 1024,
            stats: { inactive_file: 1 * 1024 * 1024 * 1024 },
          },
          networks: {
            eth0: { rx_bytes: rx, tx_bytes: tx },
          },
        }),
      };
    },
  };

  const svc = createDockerService(fakeDocker, { container: "mc-server", now: () => clock });

  // First sample establishes baseline -> 0 B/s
  const s1 = await svc.getServerSummary();
  assert.equal(s1.cpuPercent, 10);
  assert.equal(s1.cpuCores, 8);
  assert.equal(s1.memPercent, 33.3);
  assert.equal(s1.netRxBytes, 1_000_000);
  assert.equal(s1.netTxBytes, 2_000_000);
  assert.equal(s1.netRxBps, 0);
  assert.equal(s1.netTxBps, 0);

  // 4 seconds later, +400 KB RX and +1.2 MB TX
  clock += 4_000;
  rx += 400_000;
  tx += 1_200_000;
  const s2 = await svc.getServerSummary();
  assert.equal(s2.netRxBps, 100_000);
  assert.equal(s2.netTxBps, 300_000);

  // Counter reset (e.g., interface reset) -> 0 B/s safely without negative numbers
  clock += 4_000;
  rx = 500;
  tx = 1_000;
  const s3 = await svc.getServerSummary();
  assert.equal(s3.netRxBps, 0);
  assert.equal(s3.netTxBps, 0);

  // Container stops -> zeroes everything
  running = false;
  const s4 = await svc.getServerSummary();
  assert.equal(s4.netRxBytes, 0);
  assert.equal(s4.netTxBytes, 0);
  assert.equal(s4.netRxBps, 0);
  assert.equal(s4.netTxBps, 0);
});

test("createMetricsService caps ring buffer, filters 15m vs 1h windows, and never calls RCON", async () => {
  let clock = 1_000_000_000;
  let count = 0;
  const svc = createMetricsService({
    dockerService: {
      getServerSummary: async () => {
        count += 1;
        return {
          state: "Running",
          cpuPercent: count,
          cpuCores: 8,
          memUsedBytes: 4 * 1024 ** 3,
          memLimitBytes: 12 * 1024 ** 3,
          memPercent: 33.3,
          netRxBps: count * 100,
          netTxBps: count * 200,
          netRxBytes: count * 1000,
          netTxBytes: count * 2000,
        };
      },
    },
    slpService: { ping: async () => ({ online: 2, max: 10, players: ["a", "b"] }) },
    sampleIntervalMs: 10_000,
    maxSamples: 3,
    now: () => clock,
  });

  // Push 4 samples spanning 40 minutes to test both maxSamples cap and 15m filter
  await svc.sampleOnce(); // ts=1_000_000_000
  clock += 20 * 60 * 1000;
  await svc.sampleOnce(); // ts=+20m (outside 15m relative to +40m)
  clock += 10 * 60 * 1000;
  await svc.sampleOnce(); // ts=+30m (inside 15m)
  clock += 10 * 60 * 1000;
  await svc.sampleOnce(); // ts=+40m (inside 15m)

  const h1 = svc.getHistory({ range: "1h" });
  assert.equal(h1.range, "1h");
  assert.equal(h1.samples.length, 3);
  assert.equal(h1.latest.playersOnline, 2);
  assert.equal(h1.latest.netTxBps, 800);

  const m15 = svc.getHistory({ range: "15m" });
  assert.equal(m15.range, "15m");
  assert.equal(m15.samples.length, 2);
  assert.equal(m15.samples[0].cpuPercent, 3);
  assert.equal(m15.samples[1].cpuPercent, 4);
});

test("usage history survives a panel restart and always reports the whole period", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-panel-metrics-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "metrics-main.json");
  let clock = 1_000_000_000_000;
  const create = () => createMetricsService({ file, now: () => clock });
  const minutes = (n) => n * 60 * 1000;

  const first = create();
  for (let i = 0; i < 40; i += 1) {
    first.pushSample({ state: "Running", cpuPercent: i });
    clock += minutes(1);
  }

  // A new service stands for the panel after a restart.
  const second = create();
  const hour = second.getHistory({ range: "1h" });
  const quarter = second.getHistory({ range: "15m" });
  assert.equal(hour.samples.length, 40);
  assert.equal(quarter.samples.length, 15);
  assert.equal(hour.to - hour.from, minutes(60));
  assert.equal(quarter.to - quarter.from, minutes(15));
  assert.equal(hour.to, clock);

  // Samples older than an hour are not brought back.
  clock += minutes(50);
  assert.equal(create().getHistory().samples.length, 10);

  // A damaged file must not stop the panel.
  fs.writeFileSync(file, "{ rusak");
  const third = create();
  assert.equal(third.getHistory().samples.length, 0);
  third.pushSample({ state: "Running", cpuPercent: 5 });
  assert.equal(create().getHistory().samples.length, 1);
});

test("GET /api/metrics/history enforces auth and view_dashboard permission", async (t) => {
  const panel = await createPanel(t);

  // Unauthenticated -> 401
  const unauth = await panel.call("GET", "/api/metrics/history");
  assert.equal(unauth.status, 401);

  // Member without view_dashboard -> 403
  panel.db.createUser({
    username: "viewerless",
    passwordHash: hashPassword("Pass12345!"),
    role: "member",
    permissions: ["console_view"],
  });
  const restrictedCookie = await panel.login("viewerless", "Pass12345!");
  const forbidden = await panel.call("GET", "/api/metrics/history", { cookie: restrictedCookie });
  assert.equal(forbidden.status, 403);

  // Admin hits /api/status (seeds metrics buffer) then reads /api/metrics/history
  const adminCookie = await panel.login("admin", "AdminPass123!");
  const st = await panel.call("GET", "/api/status", { cookie: adminCookie });
  assert.equal(st.status, 200);

  const hist = await panel.call("GET", "/api/metrics/history?range=15m", { cookie: adminCookie });
  assert.equal(hist.status, 200);
  assert.equal(hist.body.range, "15m");
  assert.equal(Array.isArray(hist.body.samples), true);
  assert.equal(hist.body.samples.length, 1);
  assert.equal(hist.body.latest.state, "Offline");
});
