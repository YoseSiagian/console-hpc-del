"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFile } = require("child_process");
const { EventEmitter } = require("events");
const http = require("http");
const net = require("net");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { promisify } = require("util");
const zlib = require("zlib");

const execFileAsync = promisify(execFile);

const { createPanelDb, ALL_PERMISSIONS } = require("../src/db");
const { hashPassword, verifyPassword, createAuth } = require("../src/auth");
const { createDockerService } = require("../src/dockerService");
const { createMcDataService, offlinePlayerUuid } = require("../src/mcDataService");
const {
  sanitizeCommand,
  parseListOutput,
  parseTpsOutput,
  createRconService,
} = require("../src/rconService");
const {
  encodeVarInt,
  decodeVarInt,
  encodeMcString,
  parseSlpResponse,
  createSlpService,
} = require("../src/slpService");
const { createBackupService } = require("../src/backupService");
const { inspectArchiveEntries, listZipEntries } = require("../src/worldFilesService");
const { createApp } = require("../src/server");

function startTestServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function buildStoredZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || "", "utf8");
    const crc = zlib.crc32(dataBuf) >>> 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 flag
    lfh.writeUInt16LE(0, 8); // compression: store
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(dataBuf.length, 18);
    lfh.writeUInt32LE(dataBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const localRecord = Buffer.concat([lfh, nameBuf, dataBuf]);
    localParts.push(localRecord);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt8(20, 4);
    cdh.writeUInt8(entry.creatorOs ?? 3, 5); // 3 = Unix
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(0, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(dataBuf.length, 20);
    cdh.writeUInt32LE(dataBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(entry.extAttr ?? ((0o100644 << 16) >>> 0), 38);
    cdh.writeUInt32LE(offset, 42);

    cdParts.push(Buffer.concat([cdh, nameBuf]));
    offset += localRecord.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test("Resource Anti-OOM Lock returns 409 when lock container is running and allows start on 404", async () => {
  const tmpPanel = await fs.mkdtemp(path.join(os.tmpdir(), "mc-panel-db1-"));
  const db = createPanelDb(tmpPanel);
  const adminHash = hashPassword("StrongPass123!");
  db.seedAdminIfMissing("admin", adminHash);

  let lockRunning = true;
  let mcStarted = false;
  const mockDocker = {
    getContainer(name) {
      if (name === "gpu-worker") {
        return {
          inspect: async () => {
            if (!lockRunning) {
              const err = new Error("Not found");
              err.statusCode = 404;
              throw err;
            }
            return { State: { Running: true } };
          },
        };
      }
      return {
        inspect: async () => ({ State: { Running: mcStarted }, HostConfig: { Memory: 5500 * 1024 * 1024 } }),
        start: async () => {
          mcStarted = true;
        },
      };
    },
  };

  const { app } = createApp({
    db,
    skipSeed: true,
    auth: createAuth({ db, sessionSecret: "0123456789abcdef0123456789abcdef" }),
    dockerService: createDockerService(mockDocker, { lockContainer: "gpu-worker" }),
    rconService: { sendCommand: async () => "", listPlayers: async () => ({ online: 0, max: 10, players: [] }) },
    slpService: { ping: async () => ({ online: 0, max: 10, players: [] }) },
    mcDataService: { getWorldDiskUsage: async () => 0 },
  });

  const { server, baseUrl } = await startTestServer(app);
  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
      body: JSON.stringify({ username: "admin", password: "StrongPass123!" }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get("set-cookie").split(";")[0];

    const lockedStart = await fetch(`${baseUrl}/api/power/start`, {
      method: "POST",
      headers: { Cookie: cookie },
    });
    assert.equal(lockedStart.status, 409);
    assert.equal(mcStarted, false);

    lockRunning = false;
    const unlockedStart = await fetch(`${baseUrl}/api/power/start`, {
      method: "POST",
      headers: { Cookie: cookie },
    });
    assert.equal(unlockedStart.status, 200);
    assert.equal(mcStarted, true);
  } finally {
    server.close();
    db.close();
    await fs.rm(tmpPanel, { recursive: true, force: true });
  }
});

test("Rate limiter keys by CF-Connecting-IP + username and change-password persists in SQLite", async () => {
  const tmpPanel = await fs.mkdtemp(path.join(os.tmpdir(), "mc-panel-db2-"));
  const db = createPanelDb(tmpPanel);
  db.seedAdminIfMissing("admin", hashPassword("InitialPass1!"));
  db.createUser({
    username: "budi",
    passwordHash: hashPassword("BudiPass123!"),
    role: "member",
    permissions: ["view_dashboard", "power_start"],
  });

  const make = (useDb) =>
    createApp({
      db: useDb,
      skipSeed: true,
      auth: createAuth({ db: useDb, sessionSecret: "fedcba9876543210fedcba9876543210" }),
      dockerService: {
        getTaLockStatus: async () => ({ locked: false }),
        getServerSummary: async () => ({ state: "Offline", cpuPercent: 0, memUsedBytes: 0, memLimitBytes: 1000, uptimeSeconds: 0 }),
      },
      rconService: { sendCommand: async () => "", listPlayers: async () => ({ online: 0, max: 10, players: [] }) },
      slpService: { ping: async () => ({ online: 0, max: 10, players: [] }) },
      mcDataService: { getWorldDiskUsage: async () => 1234 },
    });

  const { server, baseUrl } = await startTestServer(make(db).app);
  try {
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.77" },
        body: JSON.stringify({ username: "budi", password: "wrong" }),
      });
      assert.equal(r.status, 401);
    }
    const budiBlocked = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.77" },
      body: JSON.stringify({ username: "budi", password: "BudiPass123!" }),
    });
    assert.equal(budiBlocked.status, 429);

    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.77" },
      body: JSON.stringify({ username: "admin", password: "InitialPass1!" }),
    });
    assert.equal(adminLogin.status, 200);
    const cookie = adminLogin.headers.get("set-cookie").split(";")[0];

    const ch = await fetch(`${baseUrl}/api/auth/change-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ currentPassword: "InitialPass1!", newPassword: "NewAdminPass99!" }),
    });
    assert.equal(ch.status, 200);
  } finally {
    server.close();
    db.close();
  }

  const db2 = createPanelDb(tmpPanel);
  const { server: server2, baseUrl: baseUrl2 } = await startTestServer(make(db2).app);
  try {
    const oldTry = await fetch(`${baseUrl2}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.77" },
      body: JSON.stringify({ username: "admin", password: "InitialPass1!" }),
    });
    assert.equal(oldTry.status, 401);

    const newTry = await fetch(`${baseUrl2}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.77" },
      body: JSON.stringify({ username: "ADMIN", password: "NewAdminPass99!" }),
    });
    assert.equal(newTry.status, 200);
    const body = await newTry.json();
    assert.deepEqual(body.user.permissions, ALL_PERMISSIONS);
  } finally {
    server2.close();
    db2.close();
    await fs.rm(tmpPanel, { recursive: true, force: true });
  }
});

test("Granular RBAC permissions return 403 for unauthorized endpoints including new routes", async () => {
  const tmpPanel = await fs.mkdtemp(path.join(os.tmpdir(), "mc-panel-rbac-"));
  const db = createPanelDb(tmpPanel);
  db.seedAdminIfMissing("admin", hashPassword("AdminPass123!"));
  db.createUser({
    username: "teman",
    passwordHash: hashPassword("TemanPass123!"),
    role: "member",
    permissions: ["view_dashboard", "power_start"],
  });

  let started = false;
  const { app } = createApp({
    db,
    skipSeed: true,
    auth: createAuth({ db, sessionSecret: "abcd1234abcd1234abcd1234abcd1234" }),
    dockerService: {
      getTaLockStatus: async () => ({ locked: false }),
      getServerSummary: async () => ({ state: "Offline", cpuPercent: 0, memUsedBytes: 0, memLimitBytes: 1000, uptimeSeconds: 0 }),
      startServer: async () => {
        started = true;
        return { started: true };
      },
    },
    rconService: { sendCommand: async () => "", listPlayers: async () => ({ online: 0, max: 10, players: [] }) },
    slpService: { ping: async () => ({ online: 0, max: 10, players: [] }) },
    mcDataService: { getWorldDiskUsage: async () => 512, readConfig: async () => ({}) },
  });

  const { server, baseUrl } = await startTestServer(app);
  try {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "teman", password: "TemanPass123!" }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];

    const stRes = await fetch(`${baseUrl}/api/status`, { headers: { Cookie: cookie } });
    assert.equal(stRes.status, 200);

    const startRes = await fetch(`${baseUrl}/api/power/start`, { method: "POST", headers: { Cookie: cookie } });
    assert.equal(startRes.status, 200);
    assert.equal(started, true);

    for (const [method, endpoint] of [
      ["POST", "/api/power/stop"],
      ["POST", "/api/console/command"],
      ["GET", "/api/players"],
      ["POST", "/api/players/gamemode"],
      ["POST", "/api/players/ban"],
      ["GET", "/api/config"],
      ["GET", "/api/gamerules"],
      ["PUT", "/api/gamerules"],
      ["GET", "/api/backups"],
      ["POST", "/api/world/upload/init"],
      ["POST", "/api/world/reset"],
      ["GET", "/api/mods"],
      ["GET", "/api/plugins"],
      ["GET", "/api/files/configs"],
      ["GET", "/api/users"],
    ]) {
      const denied = await fetch(`${baseUrl}${endpoint}`, {
        method,
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: method === "POST" || method === "PUT" ? JSON.stringify({}) : undefined,
      });
      assert.equal(denied.status, 403, `Expected 403 on ${method} ${endpoint}`);
    }
  } finally {
    server.close();
    db.close();
    await fs.rm(tmpPanel, { recursive: true, force: true });
  }
});

test("Backups create tar.gz, enforce max retention, restore cleanly, and utilities work", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "mc-panel-bkp-"));
  const panelDir = path.join(tmpRoot, "panel-data");
  const mcDataDir = path.join(tmpRoot, "mc-data");
  const backupsDir = path.join(tmpRoot, "backups");
  await fs.mkdir(path.join(mcDataDir, "world"), { recursive: true });
  await fs.writeFile(path.join(mcDataDir, "world", "level.dat"), "v1-world-content", "utf8");

  const db = createPanelDb(panelDir);
  const rconCalls = [];
  let running = true;
  const backupSvc = createBackupService({
    db,
    mcDataDir,
    backupsDir,
    flushWaitMs: 0,
    dockerService: {
      getServerSummary: async () => ({ state: running ? "Running" : "Offline" }),
      stopServer: async () => {
        running = false;
        return { stopped: true };
      },
    },
    rconService: {
      sendCommand: async (cmd) => {
        rconCalls.push(cmd);
        return "ok";
      },
    },
  });

  try {
    backupSvc.updateSettings({ maxBackups: 2, dayOfWeek: 3, hour: 15, minute: 30, enabled: true });
    const b1 = await backupSvc.createBackup({ type: "manual", createdBy: "admin" });
    assert.ok(b1.backup.filename.endsWith(".tar.gz"));
    assert.deepEqual(rconCalls, ["save-off", "save-all flush", "save-on"]);

    running = false;
    await fs.writeFile(path.join(mcDataDir, "world", "level.dat"), "v2-world-content", "utf8");
    await backupSvc.createBackup({ type: "manual", createdBy: "admin" });
    await fs.writeFile(path.join(mcDataDir, "world", "level.dat"), "v3-world-content", "utf8");
    const b3 = await backupSvc.createBackup({ type: "manual", createdBy: "admin" });
    assert.equal(b3.pruned.length, 1);
    assert.equal(backupSvc.listBackups().length, 2);

    await fs.writeFile(path.join(mcDataDir, "world", "level.dat"), "v4-corrupted", "utf8");
    await backupSvc.restoreBackup(b3.backup.id, "admin");
    const restoredContent = await fs.readFile(path.join(mcDataDir, "world", "level.dat"), "utf8");
    assert.equal(restoredContent, "v3-world-content");
    // Two real backups plus the safety backup, which has its own limit
    assert.deepEqual(
      backupSvc.listBackups().map((b) => b.type),
      ["pre-restore", "manual", "manual"]
    );

    assert.equal(sanitizeCommand("  /time set day "), "time set day");
    assert.deepEqual(parseListOutput("There are 1 of a max of 10 players online: Steve"), {
      online: 1,
      max: 10,
      players: ["Steve"],
      raw: "There are 1 of a max of 10 players online: Steve",
    });
    assert.equal(offlinePlayerUuid("Steve"), "5627dd98-e6be-3c21-b8a8-e92344183641");
    assert.equal(verifyPassword("abc", hashPassword("abc")), true);
  } finally {
    db.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("Status exposes public/lan addresses and static assets enforce no-cache headers", async () => {
  const tmpPanel = await fs.mkdtemp(path.join(os.tmpdir(), "mc-panel-addr-"));
  const db = createPanelDb(tmpPanel);
  db.seedAdminIfMissing("admin", hashPassword("AdminPass123!"));

  const { app } = createApp({
    db,
    skipSeed: true,
    auth: createAuth({ db, sessionSecret: "0123456789abcdef0123456789abcdef" }),
    dockerService: {
      getTaLockStatus: async () => ({ locked: false }),
      getServerSummary: async () => ({ state: "Offline", cpuPercent: 0, memUsedBytes: 0, memLimitBytes: 1000, uptimeSeconds: 0 }),
    },
    rconService: { sendCommand: async () => "", listPlayers: async () => ({ online: 0, max: 10, players: [] }) },
    slpService: { ping: async () => ({ online: 0, max: 10, players: [] }) },
    mcDataService: { getWorldDiskUsage: async () => 0 },
  });

  const { server, baseUrl } = await startTestServer(app);
  try {
    for (const assetPath of ["/", "/index.html", "/app.js", "/styles.css"]) {
      const assetRes = await fetch(`${baseUrl}${assetPath}`);
      assert.equal(assetRes.status, 200, `Expected 200 on ${assetPath}`);
      assert.equal(assetRes.headers.get("cache-control"), "no-cache, no-store, must-revalidate", `Expected no-cache on ${assetPath}`);
    }

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "AdminPass123!" }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get("set-cookie").split(";")[0];

    const stRes = await fetch(`${baseUrl}/api/status`, { headers: { Cookie: cookie } });
    assert.equal(stRes.status, 200);
    const st = await stRes.json();
    assert.equal(st.addresses.public, "play.example.com");
    assert.equal(st.addresses.lan, "127.0.0.1:25565");
    assert.equal(st.serverAddress, "play.example.com");
  } finally {
    server.close();
    db.close();
    await fs.rm(tmpPanel, { recursive: true, force: true });
  }
});

test("SLP protocol parser pings mock TCP Minecraft server and /api/status triggers 0 RCON calls", async () => {
  for (const n of [0, 1, 127, 128, 300, 25565, 65535]) {
    const enc = encodeVarInt(n);
    const dec = decodeVarInt(enc, 0);
    assert.equal(dec.value, n);
    assert.equal(dec.length, enc.length);
  }
  assert.equal(decodeVarInt(Buffer.from([0x80]), 0), null);

  const sampleJson = {
    version: { name: "Purpur 26.3", protocol: 775 },
    players: { max: 10, online: 2, sample: [{ name: "Alex", id: "1" }, { name: "Budi", id: "2" }] },
  };
  assert.deepEqual(parseSlpResponse(sampleJson), {
    online: 2,
    max: 10,
    players: ["Alex", "Budi"],
    version: "Purpur 26.3",
    raw: sampleJson,
  });

  // Start mock TCP SLP server
  const slpServer = net.createServer((socket) => {
    socket.once("data", () => {
      const jsonStr = encodeMcString(JSON.stringify(sampleJson));
      const body = Buffer.concat([encodeVarInt(0x00), jsonStr]);
      const packet = Buffer.concat([encodeVarInt(body.length), body]);
      socket.end(packet);
    });
  });

  await new Promise((resolve) => slpServer.listen(0, "127.0.0.1", resolve));
  const slpPort = slpServer.address().port;

  const tmpPanel = await fs.mkdtemp(path.join(os.tmpdir(), "mc-panel-slp-"));
  const tmpMc = await fs.mkdtemp(path.join(os.tmpdir(), "mc-data-slp-"));
  await fs.writeFile(path.join(tmpMc, "server.properties"), "white-list=false\n", "utf8");
  const db = createPanelDb(tmpPanel);
  db.seedAdminIfMissing("admin", hashPassword("AdminPass123!"));

  let rconCallCount = 0;
  const slpSvc = createSlpService({ host: "127.0.0.1", port: slpPort, timeout: 2000 });
  const { app } = createApp({
    db,
    mcDataDir: tmpMc,
    panelDataDir: tmpPanel,
    skipSeed: true,
    auth: createAuth({ db, sessionSecret: "0123456789abcdef0123456789abcdef" }),
    dockerService: {
      getTaLockStatus: async () => ({ locked: false }),
      getServerSummary: async () => ({ state: "Running", cpuPercent: 12.3, memUsedBytes: 1024, memLimitBytes: 5500 * 1024 * 1024, uptimeSeconds: 90 }),
    },
    rconService: {
      sendCommand: async () => {
        rconCallCount += 1;
        return "";
      },
      listPlayers: async () => {
        rconCallCount += 1;
        return { online: 0, max: 10, players: [] };
      },
      getCachedTps: () => ({ tps1m: 20.0, tps5m: 20.0, tps15m: 20.0 }),
    },
    slpService: slpSvc,
    mcDataService: createMcDataService(tmpMc),
  });

  const { server, baseUrl } = await startTestServer(app);
  try {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "AdminPass123!" }),
    });
    const cookie = login.headers.get("set-cookie").split(";")[0];

    for (let i = 0; i < 4; i += 1) {
      const stRes = await fetch(`${baseUrl}/api/status`, { headers: { Cookie: cookie } });
      assert.equal(stRes.status, 200);
      const st = await stRes.json();
      assert.equal(st.players.online, 2);
      assert.equal(st.players.max, 10);
      assert.deepEqual(st.players.players, ["Alex", "Budi"]);
      assert.equal(st.whitelistEnabled, false);
      assert.equal(st.tps.tps1m, 20.0);
    }
    assert.equal(rconCallCount, 0, "Status polling must NEVER invoke RCON");
  } finally {
    server.close();
    slpServer.close();
    db.close();
    await fs.rm(tmpPanel, { recursive: true, force: true });
    await fs.rm(tmpMc, { recursive: true, force: true });
  }
});

test("Persistent RCON reuses single connection, serializes commands, auto-reconnects, and parses TPS", async () => {
  // Paper/Purpur format
  assert.deepEqual(parseTpsOutput("§6TPS from last 1m, 5m, 15m: §a*20.0, §a*19.8, §e19.5"), {
    tps5s: null,
    tps1m: 20.0,
    tps5m: 19.8,
    tps15m: 19.5,
    raw: "TPS from last 1m, 5m, 15m: *20.0, *19.8, 19.5",
  });
  // Spark format (5s, 10s, 1m, 5m, 15m)
  assert.deepEqual(parseTpsOutput("TPS from last 5s, 10s, 1m, 5m, 15m: *20.0, 20.0, 19.9, 19.7, 19.4"), {
    tps5s: 20.0,
    tps1m: 19.9,
    tps5m: 19.7,
    tps15m: 19.4,
    raw: "TPS from last 5s, 10s, 1m, 5m, 15m: *20.0, 20.0, 19.9, 19.7, 19.4",
  });
  // NeoForge /neoforge tps format
  assert.deepEqual(parseTpsOutput("Overall: Mean tick time: 12.345 ms. Mean TPS: 20.000"), {
    tps5s: null,
    tps1m: 20.0,
    tps5m: null,
    tps15m: null,
    mspt: 12.345,
    raw: "Overall: Mean tick time: 12.345 ms. Mean TPS: 20.000",
  });
  // Unknown command must not produce a fake numeric TPS
  assert.deepEqual(parseTpsOutput("Unknown or incomplete command: spark tps at position 0"), {
    tps5s: null,
    tps1m: null,
    tps5m: null,
    tps15m: null,
    raw: "Unknown or incomplete command: spark tps at position 0",
  });

  let connectCount = 0;
  let activeOverlap = 0;
  let maxOverlap = 0;
  let failNextSend = false;
  const tpsResponses = {
    "spark tps": "TPS from last 5s, 10s, 1m, 5m, 15m: *20.0, 20.0, *20.0, *19.9, *19.8",
    "neoforge tps": "Overall: Mean tick time: 11.200 ms. Mean TPS: 20.000",
    tps: "TPS from last 1m, 5m, 15m: 20.0, 19.9, 19.8",
  };
  const tpsCmdOrder = [];

  const rconSvc = createRconService({
    host: "127.0.0.1",
    port: 25575,
    password: "secret",
    idleTimeoutMs: 60,
    connectFn: async () => {
      connectCount += 1;
      const emitter = new EventEmitter();
      emitter.send = async (cmd) => {
        activeOverlap += 1;
        maxOverlap = Math.max(maxOverlap, activeOverlap);
        await new Promise((r) => setTimeout(r, 8));
        activeOverlap -= 1;
        if (failNextSend) {
          failNextSend = false;
          throw new Error("Socket closed unexpectedly");
        }
        if (cmd in tpsResponses) {
          tpsCmdOrder.push(cmd);
          return tpsResponses[cmd];
        }
        return `ok:${cmd}`;
      };
      emitter.end = async () => {
        emitter.emit("end");
      };
      return emitter;
    },
  });

  const [r1, r2, r3] = await Promise.all([
    rconSvc.sendCommand("say one"),
    rconSvc.sendCommand("say two"),
    rconSvc.sendCommand("time set day"),
  ]);
  assert.equal(r1, "ok:say one");
  assert.equal(r2, "ok:say two");
  assert.equal(r3, "ok:time set day");
  assert.equal(connectCount, 1);
  assert.equal(maxOverlap, 1);
  assert.equal(rconSvc.isConnected(), true);

  // Simulate dropped socket -> automatic reconnect & retry
  failNextSend = true;
  const r4 = await rconSvc.sendCommand("weather clear");
  assert.equal(r4, "ok:weather clear");
  assert.equal(connectCount, 2);

  // TPS caching (spark tps tried first)
  const tps1 = await rconSvc.getTps();
  assert.equal(tps1.tps1m, 20.0);
  assert.equal(tps1.tps5s, 20.0);
  assert.equal(tps1.cached, false);
  assert.deepEqual(tpsCmdOrder, ["spark tps"]);
  const tps2 = await rconSvc.getTps();
  assert.equal(tps2.cached, true);
  assert.equal(connectCount, 2);

  // Fallback: spark unknown -> neoforge tps succeeds
  tpsCmdOrder.length = 0;
  tpsResponses["spark tps"] = "Unknown or incomplete command";
  const tpsNeo = await rconSvc.getTps({ force: true });
  assert.equal(tpsNeo.tps1m, 20.0);
  assert.equal(tpsNeo.mspt, 11.2);
  assert.deepEqual(tpsCmdOrder, ["spark tps", "neoforge tps"]);

  // Fallback: spark & neoforge unknown -> tps succeeds
  tpsCmdOrder.length = 0;
  tpsResponses["neoforge tps"] = "Unknown command";
  const tpsLegacy = await rconSvc.getTps({ force: true });
  assert.equal(tpsLegacy.tps1m, 20.0);
  assert.equal(tpsLegacy.tps5m, 19.9);
  assert.deepEqual(tpsCmdOrder, ["spark tps", "neoforge tps", "tps"]);

  // Wait past idleTimeoutMs (60ms) -> auto-disconnects
  await new Promise((r) => setTimeout(r, 110));
  assert.equal(rconSvc.isConnected(), false);

  // Next command reconnects cleanly
  const r5 = await rconSvc.sendCommand("save-all");
  assert.equal(r5, "ok:save-all");
  assert.equal(connectCount, 3);
  await rconSvc.disconnect();
});

test("Expanded server.properties, level-type escaping, banned players, and Live Game Rules work", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "mc-panel-cfg-"));
  const panelDir = path.join(tmpRoot, "panel-data");
  const mcDataDir = path.join(tmpRoot, "mc-data");
  await fs.mkdir(mcDataDir, { recursive: true });
  await fs.writeFile(
    path.join(mcDataDir, "server.properties"),
    "motd=Old MOTD\nview-distance=8\nlevel-type=minecraft\\:normal\nwhite-list=false\n",
    "utf8"
  );

  const db = createPanelDb(panelDir);
  db.seedAdminIfMissing("admin", hashPassword("AdminPass123!"));

  const rconHistory = [];
  const gameruleState = {
    keepInventory: "false",
    playersSleepingPercentage: "100",
    mobGriefing: "true",
    doDaylightCycle: "true",
    doWeatherCycle: "true",
    doFireTick: "true",
  };

  let running = true;
  const mcDataSvc = createMcDataService(mcDataDir);
  const { app } = createApp({
    db,
    mcDataDir,
    panelDataDir: panelDir,
    skipSeed: true,
    auth: createAuth({ db, sessionSecret: "0123456789abcdef0123456789abcdef" }),
    dockerService: {
      getTaLockStatus: async () => ({ locked: false }),
      getServerSummary: async () => ({ state: running ? "Running" : "Offline", cpuPercent: 0, memUsedBytes: 0, memLimitBytes: 1000, uptimeSeconds: 10 }),
    },
    rconService: {
      sendCommand: async (cmd) => {
        rconHistory.push(cmd);
        const q = cmd.match(/^gamerule\s+(\S+)$/);
        if (q) {
          return `Gamerule ${q[1]} is currently set to: ${gameruleState[q[1]]}`;
        }
        const s = cmd.match(/^gamerule\s+(\S+)\s+(\S+)$/);
        if (s) {
          gameruleState[s[1]] = s[2];
          return `Gamerule ${s[1]} is now set to: ${s[2]}`;
        }
        return `executed ${cmd}`;
      },
      getCachedTps: () => null,
    },
    slpService: { ping: async () => ({ online: 1, max: 10, players: ["Steve"] }) },
    mcDataService: mcDataSvc,
  });

  const { server, baseUrl } = await startTestServer(app);
  try {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "AdminPass123!" }),
    });
    const cookie = login.headers.get("set-cookie").split(";")[0];

    // Expanded server.properties + MC 1.21.1 restored keys + level-type \: escaping
    const putCfg = await fetch(`${baseUrl}/api/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        config: {
          "view-distance": 14,
          "simulation-distance": 10,
          "level-seed": "my-seed-2026",
          "level-type": "minecraft:amplified",
          "allow-flight": true,
          pvp: false,
          "allow-nether": true,
          "spawn-monsters": true,
          "spawn-animals": true,
          "spawn-npcs": true,
          "enable-command-block": false,
          "white-list": false,
          "enforce-whitelist": false,
        },
      }),
    });
    assert.equal(putCfg.status, 200);
    const cfgBody = await putCfg.json();
    assert.equal(cfgBody.config["level-type"], "minecraft:amplified");
    assert.equal(cfgBody.config["view-distance"], "14");
    assert.equal(cfgBody.config["allow-flight"], "true");
    assert.equal(cfgBody.config.pvp, "false");
    assert.equal(cfgBody.config["allow-nether"], "true");

    const rawProps = await fs.readFile(path.join(mcDataDir, "server.properties"), "utf8");
    assert.match(rawProps, /level-type=minecraft\\:amplified/);

    // Live Game Rules (MC 1.21.1 camelCase, no minecraft: prefix)
    const grGet = await fetch(`${baseUrl}/api/gamerules`, { headers: { Cookie: cookie } });
    assert.equal(grGet.status, 200);
    const grData = await grGet.json();
    assert.equal(grData.online, true);
    assert.equal(grData.rules.find((r) => r.key === "keepInventory").value, "false");
    assert.equal(grData.rules.find((r) => r.key === "doFireTick").value, "true");
    assert.equal(grData.rules.find((r) => r.key === "forgiveDeadPlayers").value, null, "unknown answers are not guessed");

    const grSet1 = await fetch(`${baseUrl}/api/gamerules`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ rule: "keepInventory", value: "true" }),
    });
    assert.equal(grSet1.status, 200);
    assert.equal((await grSet1.json()).value, "true");
    assert.equal(gameruleState.keepInventory, "true");

    const grSet2 = await fetch(`${baseUrl}/api/gamerules`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ rule: "playersSleepingPercentage", value: 0 }),
    });
    assert.equal(grSet2.status, 200);
    assert.equal(gameruleState.playersSleepingPercentage, "0");

    // Gamemode, TP, Ban & Pardon
    const gmRes = await fetch(`${baseUrl}/api/players/gamemode`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ username: "Steve", gamemode: "creative" }),
    });
    assert.equal(gmRes.status, 200);
    assert.ok(rconHistory.includes("gamemode creative Steve"));

    const tpRes = await fetch(`${baseUrl}/api/players/tp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ username: "Steve", target: "Alex" }),
    });
    assert.equal(tpRes.status, 200);
    assert.ok(rconHistory.includes("tp Steve Alex"));

    // Offline ban/pardon test
    running = false;
    const banRes = await fetch(`${baseUrl}/api/players/ban`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ username: "Griefer", reason: "TNT" }),
    });
    assert.equal(banRes.status, 200);
    const banJson = await banRes.json();
    assert.equal(banJson.banned.length, 1);
    assert.equal(banJson.banned[0].name, "Griefer");

    const unbanRes = await fetch(`${baseUrl}/api/bans/Griefer`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    assert.equal(unbanRes.status, 200);
    assert.equal((await unbanRes.json()).banned.length, 0);
  } finally {
    server.close();
    db.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("Chunked World Upload normalizes nested/root archives, guards zip-slip, creates safety backup, and supports reset", async () => {
  // Unit assertions for zip-slip & normalization
  assert.deepEqual(
    inspectArchiveEntries([{ name: "MyOldWorld/" }, { name: "MyOldWorld/level.dat" }, { name: "MyOldWorld/region/r.0.0.mca" }]),
    { worldRootPrefix: "MyOldWorld" }
  );
  assert.deepEqual(
    inspectArchiveEntries([{ name: "./level.dat" }, { name: "./DIM-1/region/r.0.0.mca" }]),
    { worldRootPrefix: "" }
  );
  assert.throws(
    () => inspectArchiveEntries([{ name: "../evil.txt" }, { name: "level.dat" }]),
    /path traversal/i
  );
  assert.throws(
    () => inspectArchiveEntries([{ name: "world/link", isSymlink: true }, { name: "world/level.dat" }]),
    /symlink/i
  );
  assert.throws(
    () => inspectArchiveEntries([{ name: "not-a-world/readme.txt" }]),
    /level\.dat/i
  );

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "mc-panel-world-"));
  const panelDir = path.join(tmpRoot, "panel-data");
  const mcDataDir = path.join(tmpRoot, "mc-data");
  const backupsDir = path.join(tmpRoot, "backups");
  await fs.mkdir(path.join(mcDataDir, "world"), { recursive: true });
  await fs.writeFile(path.join(mcDataDir, "world", "level.dat"), "ORIGINAL-WORLD-DATA", "utf8");
  await fs.writeFile(path.join(mcDataDir, "server.properties"), "level-seed=\nwhite-list=false\n", "utf8");

  const db = createPanelDb(panelDir);
  db.seedAdminIfMissing("admin", hashPassword("AdminPass123!"));

  let running = true;
  const mockDocker = {
    getTaLockStatus: async () => ({ locked: false }),
    getServerSummary: async () => ({ state: running ? "Running" : "Offline", cpuPercent: 0, memUsedBytes: 0, memLimitBytes: 1000, uptimeSeconds: 0 }),
    stopServer: async () => {
      running = false;
      return { stopped: true };
    },
  };
  const mockRcon = { sendCommand: async () => "ok", disconnect: async () => {} };
  const mcDataSvc = createMcDataService(mcDataDir);
  const backupSvc = createBackupService({
    db,
    dockerService: mockDocker,
    rconService: mockRcon,
    mcDataDir,
    backupsDir,
    flushWaitMs: 0,
  });

  const { app } = createApp({
    db,
    mcDataDir,
    panelDataDir: panelDir,
    backupsDir,
    skipSeed: true,
    auth: createAuth({ db, sessionSecret: "0123456789abcdef0123456789abcdef" }),
    dockerService: mockDocker,
    rconService: mockRcon,
    slpService: { ping: async () => ({ online: 0, max: 10, players: [] }) },
    mcDataService: mcDataSvc,
    backupService: backupSvc,
  });

  const { server, baseUrl } = await startTestServer(app);
  try {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "AdminPass123!" }),
    });
    const cookie = login.headers.get("set-cookie").split(";")[0];

    async function uploadInChunks(filename, buf, chunkSize) {
      const totalChunks = Math.max(1, Math.ceil(buf.length / chunkSize));
      const initRes = await fetch(`${baseUrl}/api/world/upload/init`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ filename, totalSize: buf.length, totalChunks, chunkSize }),
      });
      assert.equal(initRes.status, 200);
      const { uploadId } = await initRes.json();

      for (let idx = 0; idx < totalChunks; idx += 1) {
        const part = buf.subarray(idx * chunkSize, (idx + 1) * chunkSize);
        const chunkRes = await fetch(
          `${baseUrl}/api/world/upload/chunk?uploadId=${uploadId}&chunkIndex=${idx}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream", Cookie: cookie },
            body: part,
          }
        );
        assert.equal(chunkRes.status, 200);
      }

      return fetch(`${baseUrl}/api/world/upload/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ uploadId }),
      });
    }

    // 1. Reject zip-slip archive without touching ORIGINAL-WORLD-DATA or stopping server
    const evilZip = buildStoredZip([
      { name: "MyWorld/level.dat", data: "x" },
      { name: "../../evil.txt", data: "pwned" },
    ]);
    const evilComplete = await uploadInChunks("evil.zip", evilZip, 80);
    assert.equal(evilComplete.status, 400);
    assert.equal(running, true, "Server must not stop when archive validation fails");
    assert.equal(await fs.readFile(path.join(mcDataDir, "world", "level.dat"), "utf8"), "ORIGINAL-WORLD-DATA");

    // 2. Upload valid nested ZIP across 3 chunks
    const validZip = buildStoredZip([
      { name: "MyOldWorld/level.dat", data: "NEW-ZIP-WORLD-V2" },
      { name: "MyOldWorld/region/r.0.0.mca", data: "chunk-data" },
    ]);
    const zipPathCheck = path.join(tmpRoot, "check.zip");
    await fs.writeFile(zipPathCheck, validZip);
    assert.equal((await listZipEntries(zipPathCheck)).length, 2);

    const okZipRes = await uploadInChunks("MyOldWorld.zip", validZip, 90);
    assert.equal(okZipRes.status, 200);
    const okZipJson = await okZipRes.json();
    assert.equal(okZipJson.worldRoot, "MyOldWorld");
    assert.equal(okZipJson.safetyBackup.type, "pre-restore");
    assert.equal(running, false);
    assert.equal(await fs.readFile(path.join(mcDataDir, "world", "level.dat"), "utf8"), "NEW-ZIP-WORLD-V2");

    // Verify tmp-uploads is cleaned up
    const remainingTmp = await fs.readdir(path.join(panelDir, "tmp-uploads"));
    assert.equal(remainingTmp.length, 0);

    // 3. Upload valid root .tar.gz across 2 chunks
    const tarSrcDir = path.join(tmpRoot, "tar-src");
    await fs.mkdir(tarSrcDir, { recursive: true });
    await fs.writeFile(path.join(tarSrcDir, "level.dat"), "ROOT-TAR-WORLD-V3", "utf8");
    const tarFile = path.join(tmpRoot, "root-world.tar.gz");
    await execFileAsync("tar", ["-czf", tarFile, "-C", tarSrcDir, "level.dat"]);
    const tarBuf = await fs.readFile(tarFile);

    const okTarRes = await uploadInChunks("root-world.tar.gz", tarBuf, Math.ceil(tarBuf.length / 2));
    assert.equal(okTarRes.status, 200);
    assert.equal((await okTarRes.json()).worldRoot, "(root)");
    assert.equal(await fs.readFile(path.join(mcDataDir, "world", "level.dat"), "utf8"), "ROOT-TAR-WORLD-V3");

    // 4. Reset world with optional seed
    const resetRes = await fetch(`${baseUrl}/api/world/reset`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ confirmText: "RESET", levelSeed: "987654321" }),
    });
    assert.equal(resetRes.status, 200);
    await assert.rejects(fs.access(path.join(mcDataDir, "world")));
    const propsAfter = await fs.readFile(path.join(mcDataDir, "server.properties"), "utf8");
    assert.match(propsAfter, /level-seed=987654321/);
  } finally {
    server.close();
    db.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("Mods Manager validates .jar files in mods/ (with /api/plugins alias) and Scoped Config Editor enforces NeoForge allowlist", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "mc-panel-files-"));
  const panelDir = path.join(tmpRoot, "panel-data");
  const mcDataDir = path.join(tmpRoot, "mc-data");
  await fs.mkdir(path.join(mcDataDir, "config", "voicechat"), { recursive: true });
  await fs.mkdir(path.join(mcDataDir, "config", "spark"), { recursive: true });
  await fs.writeFile(path.join(mcDataDir, "config", "neoforge-server.toml"), "[server]\nremoveErroringBlockEntities = false\n", "utf8");
  await fs.writeFile(path.join(mcDataDir, "config", "voicechat", "voicechat-server.properties"), "port=24454\n", "utf8");
  await fs.writeFile(path.join(mcDataDir, "config", "spark", "config.json"), '{"backgroundProfiler": true}\n', "utf8");
  await fs.writeFile(path.join(mcDataDir, "purpur.yml"), "verbose: false\n", "utf8");
  await fs.writeFile(path.join(mcDataDir, "server.properties"), "rcon.password=topsecret\n", "utf8");

  const db = createPanelDb(panelDir);
  db.seedAdminIfMissing("admin", hashPassword("AdminPass123!"));

  const { app } = createApp({
    db,
    mcDataDir,
    panelDataDir: panelDir,
    skipSeed: true,
    auth: createAuth({ db, sessionSecret: "0123456789abcdef0123456789abcdef" }),
    dockerService: {
      getTaLockStatus: async () => ({ locked: false }),
      getServerSummary: async () => ({ state: "Offline", cpuPercent: 0, memUsedBytes: 0, memLimitBytes: 1000, uptimeSeconds: 0 }),
    },
    rconService: { sendCommand: async () => "" },
    slpService: { ping: async () => ({ online: 0, max: 10, players: [] }) },
    mcDataService: createMcDataService(mcDataDir),
  });

  const { server, baseUrl } = await startTestServer(app);
  try {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "AdminPass123!" }),
    });
    const cookie = login.headers.get("set-cookie").split(";")[0];

    // Reject non-.jar and fake magic bytes
    const badExt = await fetch(`${baseUrl}/api/mods/upload?filename=bad.txt`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", Cookie: cookie },
      body: Buffer.from("PK\x03\x04hello"),
    });
    assert.equal(badExt.status, 400);

    const badMagic = await fetch(`${baseUrl}/api/mods/upload?filename=fake.jar`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", Cookie: cookie },
      body: Buffer.from("NOT-A-JAR-FILE"),
    });
    assert.equal(badMagic.status, 400);

    // Valid .jar upload via /api/mods, stored in /mc-data/mods/, visible via both /api/mods and /api/plugins alias
    const validJar = buildStoredZip([{ name: "META-INF/neoforge.mods.toml", data: 'modId="demo"\n' }]);
    const upJar = await fetch(`${baseUrl}/api/mods/upload?filename=DemoMod-1.0.jar`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", Cookie: cookie },
      body: validJar,
    });
    assert.equal(upJar.status, 200);
    await fs.access(path.join(mcDataDir, "mods", "DemoMod-1.0.jar"));

    const listRes = await fetch(`${baseUrl}/api/mods`, { headers: { Cookie: cookie } });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.mods.length, 1);
    assert.equal(listJson.mods[0].name, "DemoMod-1.0.jar");

    const aliasListJson = await (await fetch(`${baseUrl}/api/plugins`, { headers: { Cookie: cookie } })).json();
    assert.equal(aliasListJson.plugins.length, 1);
    assert.equal(aliasListJson.plugins[0].name, "DemoMod-1.0.jar");

    const delRes = await fetch(`${baseUrl}/api/mods/DemoMod-1.0.jar`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    assert.equal(delRes.status, 200);
    assert.equal((await (await fetch(`${baseUrl}/api/mods`, { headers: { Cookie: cookie } })).json()).mods.length, 0);

    // Scoped config allowlist (NeoForge 1.21.1)
    const cfgList = await (await fetch(`${baseUrl}/api/files/configs`, { headers: { Cookie: cookie } })).json();
    assert.deepEqual(
      cfgList.files.map((f) => f.path),
      [
        "config/voicechat/voicechat-server.properties",
        "config/neoforge-server.toml",
        "config/spark/config.json",
      ]
    );

    const readOk = await fetch(`${baseUrl}/api/files/configs/content?path=config/neoforge-server.toml`, {
      headers: { Cookie: cookie },
    });
    assert.equal(readOk.status, 200);
    assert.equal((await readOk.json()).content, "[server]\nremoveErroringBlockEntities = false\n");

    const writeOk = await fetch(`${baseUrl}/api/files/configs/content`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ path: "config/neoforge-server.toml", content: "[server]\nremoveErroringBlockEntities = true\n" }),
    });
    assert.equal(writeOk.status, 200);
    assert.equal(
      await fs.readFile(path.join(mcDataDir, "config", "neoforge-server.toml"), "utf8"),
      "[server]\nremoveErroringBlockEntities = true\n"
    );

    for (const forbidden of ["purpur.yml", "../server.properties", "server.properties", ".env", "../../etc/passwd", "ops.json"]) {
      const blockedRead = await fetch(
        `${baseUrl}/api/files/configs/content?path=${encodeURIComponent(forbidden)}`,
        { headers: { Cookie: cookie } }
      );
      assert.ok(blockedRead.status === 400 || blockedRead.status === 403, `Expected block for ${forbidden}`);
    }
  } finally {
    server.close();
    db.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("Public modpack manifest and downloads allowlist work without auth and block traversal", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "mc-panel-modpack-"));
  const panelDir = path.join(tmpRoot, "panel-data");
  const downloadsDir = path.join(tmpRoot, "downloads");
  await fs.mkdir(downloadsDir, { recursive: true });

  const coreZip = buildStoredZip([{ name: "mods/dragon.jar", data: "fake-dragon-mod" }]);
  await fs.writeFile(path.join(downloadsDir, "HTTYD-Core-Required.zip"), coreZip);
  await fs.writeFile(path.join(downloadsDir, "evil.zip"), Buffer.from("should-not-download"));
  await fs.writeFile(
    path.join(downloadsDir, "modpack-manifest.json"),
    JSON.stringify({
      version: "Minecraft 1.21.1 · NeoForge 21.1.268",
      voicePort: 24454,
      secretField: "MUST_NOT_LEAK",
      packs: [
        {
          id: "core",
          filename: "HTTYD-Core-Required.zip",
          name: "HTTYD Core Pack",
          badge: "Required",
          required: true,
          description: "Required core mods",
          modCount: 42,
          sha256: "a".repeat(64),
          hostPath: "/root/secret/path",
        },
        {
          id: "evil",
          filename: "evil.zip",
          name: "Evil Pack",
        },
      ],
    }),
    "utf8"
  );

  const db = createPanelDb(panelDir);
  db.seedAdminIfMissing("admin", hashPassword("AdminPass123!"));

  const { app } = createApp({
    db,
    panelDataDir: panelDir,
    downloadsDir,
    skipSeed: true,
    auth: createAuth({ db, sessionSecret: "0123456789abcdef0123456789abcdef" }),
    dockerService: {
      getTaLockStatus: async () => ({ locked: false }),
      getServerSummary: async () => ({ state: "Offline", cpuPercent: 0, memUsedBytes: 0, memLimitBytes: 1000, uptimeSeconds: 0 }),
    },
    rconService: { sendCommand: async () => "" },
    slpService: { ping: async () => ({ online: 0, max: 10, players: [] }) },
    mcDataService: { getWorldDiskUsage: async () => 0 },
  });

  const { server, baseUrl } = await startTestServer(app);
  try {
    // 1. /api/modpack works without login and leaks no unexpected/secret fields
    const metaRes = await fetch(`${baseUrl}/api/modpack`);
    assert.equal(metaRes.status, 200);
    const meta = await metaRes.json();
    assert.equal(meta.version, "Minecraft 1.21.1 · NeoForge 21.1.268");
    assert.equal(meta.serverAddress, "play.example.com");
    assert.equal(meta.voicePort, 24454);
    assert.equal("secretField" in meta, false);
    assert.equal(meta.packs.length, 3);
    assert.equal(meta.packs.some((p) => p.filename === "evil.zip"), false);

    const core = meta.packs.find((p) => p.filename === "HTTYD-Core-Required.zip");
    assert.equal(core.available, true);
    assert.equal(core.sizeBytes, coreZip.length);
    assert.equal(core.modCount, 42);
    assert.equal(core.sha256, "a".repeat(64));
    assert.equal(core.url, "/downloads/HTTYD-Core-Required.zip");
    assert.equal("hostPath" in core, false);

    const visuals = meta.packs.find((p) => p.filename === "HTTYD-Visuals-QoL-Optional.zip");
    assert.equal(visuals.available, false);
    assert.equal(visuals.sizeBytes, 0);

    // 2. Allowed ZIP streams properly with Content-Type: application/zip and HEAD works
    const headRes = await fetch(`${baseUrl}/downloads/HTTYD-Core-Required.zip`, { method: "HEAD" });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("content-type"), "application/zip");
    assert.equal(headRes.headers.get("content-length"), String(coreZip.length));
    assert.equal(headRes.headers.get("x-content-type-options"), "nosniff");

    const dlRes = await fetch(`${baseUrl}/downloads/HTTYD-Core-Required.zip`);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get("content-type"), "application/zip");
    assert.match(dlRes.headers.get("content-disposition"), /attachment;\s*filename="HTTYD-Core-Required\.zip"/);
    assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), coreZip);

    // 3. Disallowed & traversal paths return 404
    for (const badPath of [
      "/downloads/evil.zip",
      "/downloads/HTTYD-Visuals-QoL-Optional.zip",
      "/downloads/..%2Fpanel.db",
      "/downloads/../panel.db",
      "/downloads/modpack-manifest.json",
    ]) {
      const badRes = await fetch(`${baseUrl}${badPath}`);
      assert.equal(badRes.status, 404, `Expected 404 for ${badPath}`);
    }
  } finally {
    server.close();
    db.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
