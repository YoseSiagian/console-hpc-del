"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const http = require("http");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { WebSocket } = require("ws");

const { createPanelDb } = require("../src/db");
const { hashPassword, createAuth } = require("../src/auth");
const authModule = require("../src/auth");
const { createMcDataService } = require("../src/mcDataService");
const { createRconService } = require("../src/rconService");
const { createBackupService } = require("../src/backupService");
const serverModule = require("../src/server");

const DAY = 24 * 60 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check, label, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

// A panel with a temporary world. `gate.hold()` pauses stopServer so a test can act mid-operation.
async function createPanel(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mc-panel-safety-"));
  const dirs = {
    mc: path.join(root, "mc-data"),
    panel: path.join(root, "panel-data"),
    backups: path.join(root, "backups"),
  };
  const levelDat = path.join(dirs.mc, "world", "level.dat");
  await fs.mkdir(path.dirname(levelDat), { recursive: true });
  await fs.writeFile(levelDat, "world-1");

  const db = createPanelDb(dirs.panel);
  db.seedAdminIfMissing("admin", hashPassword("AdminPass123!"));
  const state = { running: false, starts: 0, failSave: false, stopGate: null };
  const dockerService = {
    getTaLockStatus: async () => ({ locked: false }),
    getServerSummary: async () => ({ state: state.running ? "Running" : "Offline" }),
    startServer: async () => {
      state.starts += 1;
      return { started: true };
    },
    stopServer: async () => {
      if (state.stopGate) await state.stopGate;
      state.running = false;
    },
    createLogStream: async () => Object.assign(new EventEmitter(), { close() {} }),
  };
  const rconService = {
    sendCommand: async (cmd) => {
      if (state.failSave && cmd === "save-off") throw new Error("RCON down");
      if (state.commandError) throw state.commandError;
      return "ok";
    },
    disconnect: async () => {},
  };
  const backups = createBackupService({
    db,
    dockerService,
    rconService,
    mcDataDir: dirs.mc,
    backupsDir: dirs.backups,
    flushWaitMs: 0,
  });
  const auth = createAuth({ db, sessionSecret: "0123456789abcdef0123456789abcdef" });
  const { app } = serverModule.createApp({
    db,
    auth,
    dockerService,
    rconService,
    backupService: backups,
    mcDataService: createMcDataService(dirs.mc),
    slpService: { ping: async () => ({ online: 0, max: 10, players: [] }) },
    mcDataDir: dirs.mc,
    panelDataDir: dirs.panel,
    backupsDir: dirs.backups,
    skipSeed: true,
  });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function call(method, url, { body, cookie, raw } = {}) {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      headers: {
        "Content-Type": raw ? "application/octet-stream" : "application/json",
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: raw || (body === undefined ? undefined : JSON.stringify(body)),
    });
    return {
      status: res.status,
      body: await res.json().catch(() => ({})),
      cookie: (res.headers.get("set-cookie") || "").split(";")[0],
    };
  }
  const login = async (username, password) =>
    (await call("POST", "/api/auth/login", { body: { username, password } })).cookie;

  return { dirs, levelDat, db, state, backups, auth, dockerService, server, port, call, login };
}

const exists = (p) => fs.access(p).then(() => true, () => false);

test("restoring the oldest backup at the limit works and keeps that backup", async (t) => {
  const p = await createPanel(t);
  p.backups.updateSettings({ maxBackups: 2 });
  const { backup: oldest } = await p.backups.createBackup();
  await fs.writeFile(p.levelDat, "world-2");
  await p.backups.createBackup();

  await p.backups.restoreBackup(oldest.id);

  assert.equal(await fs.readFile(p.levelDat, "utf8"), "world-1");
  assert.equal(await exists(path.join(p.dirs.backups, oldest.filename)), true);
  assert.ok(p.backups.listBackups().some((b) => b.id === oldest.id));
});

test("safety backups never push out real backups and have their own limit", async (t) => {
  const p = await createPanel(t);
  p.backups.updateSettings({ maxBackups: 2 });
  const first = (await p.backups.createBackup()).backup;
  const second = (await p.backups.createBackup()).backup;
  for (let i = 0; i < 4; i += 1) await p.backups.restoreBackup(second.id);

  const list = p.backups.listBackups();
  assert.deepEqual(
    list.filter((b) => b.type === "manual").map((b) => b.id),
    [second.id, first.id]
  );
  assert.equal(list.filter((b) => b.type === "pre-restore").length, 3);
});

test("lowering the backup limit needs confirmation before anything is deleted", async (t) => {
  const p = await createPanel(t);
  for (let i = 0; i < 3; i += 1) await p.backups.createBackup();
  const cookie = await p.login("admin", "AdminPass123!");

  const asked = await p.call("PUT", "/api/backups/settings", { cookie, body: { maxBackups: 1 } });
  assert.equal(asked.status, 409);
  assert.equal(asked.body.wouldDelete.length, 2);
  assert.equal(p.backups.listBackups().length, 3);
  assert.equal(p.backups.getSettings().maxBackups, 4);

  const confirmed = await p.call("PUT", "/api/backups/settings", {
    cookie,
    body: { maxBackups: 1, confirmPrune: true },
  });
  assert.equal(confirmed.status, 200);
  assert.equal(p.backups.listBackups().length, 1);
});

test("slow saves get a long timeout, and timed-out commands are not sent twice", async () => {
  const sent = [];
  const rcon = createRconService({
    host: "x",
    port: 1,
    password: "x",
    timeout: 30,
    connectFn: async ({ timeout }) => ({
      on() {},
      end: async () => {},
      send: async (cmd) => {
        sent.push(cmd);
        await sleep(Math.min(80, timeout));
        if (timeout < 80) throw new Error("Timeout for packet id 1");
        return "done";
      },
    }),
  });

  assert.equal(await rcon.sendCommand("save-all flush", { timeoutMs: 1000 }), "done");
  await assert.rejects(rcon.sendCommand("give Steve diamond"), (err) => err.statusCode === 504);
  assert.deepEqual(sent, ["save-all flush", "give Steve diamond"]);
  await rcon.disconnect();
});

test("worlds with very many files can be restored", async (t) => {
  const p = await createPanel(t);
  const { backup } = await p.backups.createBackup();

  const blocks = [];
  const addEntry = (name, content, type = "0") => {
    const data = Buffer.from(content);
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write("0000644\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
    h.write("00000000000\0", 136);
    h.write("        ", 148);
    h.write(type, 156);
    h.write("ustar\x0000", 257);
    h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(h);
    if (data.length) blocks.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
  };
  addEntry("world/level.dat", "big-world");
  // Long spellings of the same folder (GNU long-name entries): a listing over 1 MB that stays quick.
  const longName = `world/${"./".repeat(2000)}`;
  for (let i = 0; i < 300; i += 1) {
    addEntry("././@LongLink", `${longName}\0`, "L");
    addEntry(longName.slice(0, 98), "", "5");
  }
  blocks.push(Buffer.alloc(1024));
  await fs.writeFile(
    path.join(p.dirs.backups, backup.filename),
    zlib.gzipSync(Buffer.concat(blocks))
  );

  await p.backups.restoreBackup(backup.id);
  assert.equal(await fs.readFile(p.levelDat, "utf8"), "big-world");
});

test("a failed weekly backup is recorded and retried, then not repeated", async (t) => {
  const p = await createPanel(t);
  p.backups.updateSettings({ enabled: true, dayOfWeek: 0, hour: 4, minute: 0 });
  p.state.running = true;
  p.state.failSave = true;
  // First Sunday 04:00 WIB (Saturday 21:00 UTC) after the schedule was saved.
  const now = new Date();
  const saturday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 21);
  const slot = saturday + ((6 - now.getUTCDay() + 7) % 7) * DAY + 7 * DAY;

  await p.backups.checkScheduleTick(slot);
  assert.equal(p.backups.listBackups().length, 0);
  assert.ok(p.backups.getSettings().lastError);

  p.state.failSave = false;
  await p.backups.checkScheduleTick(slot + 60_000);
  assert.equal(p.backups.listBackups().length, 0, "waits before retrying");
  await p.backups.checkScheduleTick(slot + 31 * 60_000);
  assert.equal(p.backups.listBackups().length, 1);
  assert.equal(p.backups.getSettings().lastError, null);

  await p.backups.checkScheduleTick(slot + 2 * 60 * 60_000);
  assert.equal(p.backups.listBackups().length, 1, "runs once per week");
  await p.backups.checkScheduleTick(slot + 7 * DAY);
  assert.equal(p.backups.listBackups().length, 2, "runs again next week");
});

test("databases from the previous version are upgraded in place", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mc-panel-upgrade-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { DatabaseSync } = require("node:sqlite");
  const old = new DatabaseSync(path.join(dir, "panel.db"));
  old.exec(`
    CREATE TABLE backup_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1), enabled INTEGER NOT NULL DEFAULT 1,
      day_of_week INTEGER NOT NULL DEFAULT 0, hour INTEGER NOT NULL DEFAULT 4,
      minute INTEGER NOT NULL DEFAULT 0, max_backups INTEGER NOT NULL DEFAULT 4, last_scheduled_run TEXT);
    INSERT INTO backup_settings VALUES (1, 0, 3, 5, 15, 7, '2026-12-16');
  `);
  old.close();

  const db = createPanelDb(dir);
  const s = db.getBackupSettings();
  db.markScheduledFailure("x");
  assert.equal(db.getBackupSettings().lastError, "x");
  db.close();
  assert.deepEqual(
    [s.enabled, s.dayOfWeek, s.hour, s.minute, s.maxBackups, s.lastScheduledRun],
    [false, 3, 5, 15, 7, "2026-12-16"]
  );
});

test("changing a password ends other sessions but keeps the current one", async (t) => {
  const p = await createPanel(t);
  const admin = await p.login("admin", "AdminPass123!");
  const otherDevice = await p.login("admin", "AdminPass123!");
  const changed = await p.call("POST", "/api/auth/change-password", {
    cookie: admin,
    body: { currentPassword: "AdminPass123!", newPassword: "NewAdminPass1!" },
  });
  assert.equal(changed.status, 200);
  assert.equal((await p.call("GET", "/api/auth/me", { cookie: otherDevice })).status, 401);
  assert.equal((await p.call("GET", "/api/auth/me", { cookie: changed.cookie })).status, 200);
});

test("an admin password reset ends that user's sessions", async (t) => {
  const p = await createPanel(t);
  const admin = await p.login("admin", "AdminPass123!");
  const user = p.db.createUser({ username: "budi", passwordHash: hashPassword("BudiPass123!") });
  const budi = await p.login("budi", "BudiPass123!");
  assert.equal((await p.call("GET", "/api/auth/me", { cookie: budi })).status, 200);
  await p.call("POST", `/api/users/${user.id}/reset-password`, {
    cookie: admin,
    body: { newPassword: "BudiPass456!" },
  });
  assert.equal((await p.call("GET", "/api/auth/me", { cookie: budi })).status, 401);
});

test("an open console closes when the user loses access", async (t) => {
  const p = await createPanel(t);
  serverModule.attachConsoleServer(p.server, {
    auth: p.auth,
    dockerService: p.dockerService,
    checkIntervalMs: 20,
  });
  const user = p.db.createUser({
    username: "budi",
    passwordHash: hashPassword("BudiPass123!"),
    permissions: ["console_view"],
  });
  const cookie = await p.login("budi", "BudiPass123!");
  const ws = new WebSocket(`ws://127.0.0.1:${p.port}/ws/console`, { headers: { Cookie: cookie } });
  await new Promise((resolve, reject) => ws.on("open", resolve).on("error", reject));
  await sleep(80);
  assert.equal(ws.readyState, WebSocket.OPEN);

  const closed = new Promise((resolve) => ws.on("close", resolve));
  p.db.updateUser(user.id, { isActive: false });
  assert.equal(await Promise.race([closed, sleep(2000).then(() => "still open")]), 4401);
});

test("client IP headers only count when they come from a trusted proxy", () => {
  const req = (peer) => ({
    headers: { "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "203.0.113.9" },
    socket: { remoteAddress: peer },
  });
  assert.equal(authModule.getClientIp(req("172.22.44.80")), "172.22.44.80");
  assert.equal(authModule.getClientIp(req("::ffff:127.0.0.1")), "203.0.113.9");

  const trusted = authModule.createProxyTrust("172.28.0.0/16, ::1");
  assert.equal(authModule.getClientIp(req("::ffff:172.28.0.5"), trusted), "203.0.113.9");
  assert.equal(authModule.getClientIp(req("172.22.44.80"), trusted), "172.22.44.80");
  assert.throws(() => authModule.createProxyTrust("cloudflared"), /PANEL_TRUSTED_PROXIES/);
});

test("a world install runs in the background, cannot be cancelled midway, and blocks Start", async (t) => {
  const p = await createPanel(t);
  const cookie = await p.login("admin", "AdminPass123!");
  p.state.running = true;
  let release;
  p.state.stopGate = new Promise((r) => (release = r));

  // A backup archive contains world/level.dat, so it is also a valid world upload.
  p.state.running = false;
  const { backup } = await p.backups.createBackup();
  p.state.running = true;
  const archive = await fs.readFile(path.join(p.dirs.backups, backup.filename));
  await fs.writeFile(p.levelDat, "about-to-be-replaced");

  const init = await p.call("POST", "/api/world/upload/init", {
    cookie,
    body: { filename: "w.tar.gz", totalSize: archive.length, totalChunks: 1 },
  });
  const { uploadId } = init.body;
  await p.call("POST", `/api/world/upload/chunk?uploadId=${uploadId}&chunkIndex=0`, {
    cookie,
    raw: archive,
  });

  // The old version ignores ?background=1 and would hold the request, so do not wait forever.
  const started = await Promise.race([
    p.call("POST", "/api/world/upload/complete?background=1", { cookie, body: { uploadId } }),
    sleep(3000).then(() => ({ status: "request still open" })),
  ]);
  if (started.status !== 202) release();
  assert.equal(started.status, 202);
  const jobUrl = `/api/jobs/${started.body.job.id}`;
  const getJob = async () => (await p.call("GET", jobUrl, { cookie })).body.job;
  await waitFor(async () => (await getJob()).step === "Mematikan server", "the stop step");

  assert.equal((await p.call("DELETE", `/api/world/upload/${uploadId}`, { cookie })).status, 409);
  assert.equal((await p.call("POST", "/api/power/start", { cookie })).status, 409);
  assert.equal(p.state.starts, 0);
  assert.equal((await p.call("POST", "/api/backups?background=1", { cookie })).status, 409);
  assert.equal((await p.call("GET", "/api/jobs/current", { cookie })).body.job.type, "world-upload");

  release();
  const job = await waitFor(async () => {
    const j = await getJob();
    return j.status !== "running" && j;
  }, "the install to finish");
  assert.equal(job.status, "done", job.error);
  assert.equal(await fs.readFile(p.levelDat, "utf8"), "world-1");
  assert.equal((await p.call("POST", "/api/power/start", { cookie })).status, 200);
});

test("a command that times out tells the user it may still have run", async (t) => {
  const p = await createPanel(t);
  p.state.running = true;
  p.state.commandError = Object.assign(new Error("It may still have run"), { statusCode: 504 });
  const cookie = await p.login("admin", "AdminPass123!");
  const res = await p.call("POST", "/api/console/command", { cookie, body: { command: "list" } });
  assert.deepEqual([res.status, res.body.error], [504, "It may still have run"]);
});

test("a failed background job reports why", async (t) => {
  const p = await createPanel(t);
  const cookie = await p.login("admin", "AdminPass123!");
  const started = await p.call("POST", "/api/backups/999/restore?background=1", { cookie });
  assert.equal(started.status, 202);
  const job = await waitFor(async () => {
    const { body } = await p.call("GET", `/api/jobs/${started.body.job.id}`, { cookie });
    return body.job.status !== "running" && body.job;
  }, "the job to fail");
  assert.deepEqual([job.status, job.error], ["failed", "Backup not found"]);

  p.db.createUser({ username: "budi", passwordHash: hashPassword("BudiPass123!") });
  const budi = await p.login("budi", "BudiPass123!");
  assert.equal((await p.call("GET", "/api/jobs/current", { cookie: budi })).status, 403);
});
