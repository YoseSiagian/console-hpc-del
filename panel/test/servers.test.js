"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const http = require("http");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { WebSocket } = require("ws");

const { createPanelDb } = require("../src/db");
const { hashPassword, createAuth } = require("../src/auth");
const serverModule = require("../src/server");

function fakeServer(name, state = "Running") {
  const sent = [];
  return {
    sent,
    deps: {
      dockerService: {
        getTaLockStatus: async () => ({ locked: false }),
        getServerState: async () => ({ state }),
        getServerSummary: async () => ({ state, cpuPercent: 0, memUsedBytes: 0, memLimitBytes: 1, uptimeSeconds: 0 }),
        createLogStream: async () => Object.assign(new EventEmitter(), { close() {} }),
      },
      rconService: {
        sendCommand: async (cmd) => {
          sent.push(cmd);
          return `${name} ran ${cmd}`;
        },
        getCachedTps: () => null,
      },
      slpService: { ping: async () => ({ online: 1, max: 5, players: [`${name}Player`] }) },
      mcDataService: {
        getWorldDiskUsage: async () => 0,
        getWhitelistEnabled: async () => false,
        readOps: async () => [],
      },
    },
  };
}

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mc-panel-servers-"));
  const dirs = { mc: path.join(root, "mc-data"), servers: path.join(root, "servers"), panel: path.join(root, "panel") };
  await fs.mkdir(dirs.mc, { recursive: true });
  await fs.mkdir(path.join(dirs.servers, "kedua"), { recursive: true });
  process.env.PANEL_SERVER_ROOTS = `${dirs.mc.replace(/\\/g, "/")},${dirs.servers.replace(/\\/g, "/")}`;

  const db = createPanelDb(dirs.panel);
  db.seedAdminIfMissing("admin", hashPassword("AdminPass123!"));
  const main = fakeServer("Main");
  const kedua = fakeServer("Kedua", "Offline");
  const auth = createAuth({ db, sessionSecret: "0123456789abcdef0123456789abcdef" });
  const { app, registry } = serverModule.createApp({
    db, auth, skipSeed: true, mcDataDir: dirs.mc, panelDataDir: dirs.panel, backupsDir: path.join(root, "backups"),
    ...main.deps,
    serverDeps: { kedua: kedua.deps },
  });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  t.after(async () => {
    delete process.env.PANEL_SERVER_ROOTS;
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  const call = async (method, url, { cookie, body, server: srv } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}), ...(srv ? { "X-Server": srv } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})), cookie: (res.headers.get("set-cookie") || "").split(";")[0] };
  };
  const login = async (u, p) => (await call("POST", "/api/auth/login", { body: { username: u, password: p } })).cookie;
  const admin = await login("admin", "AdminPass123!");
  const kedDir = path.join(dirs.servers, "kedua").replace(/\\/g, "/");
  const added = await call("POST", "/api/servers", {
    cookie: admin,
    body: { id: "kedua", name: "Server Kedua", container: "mc-kedua", dataDir: kedDir, publicAddress: "kedua.example:25566" },
  });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  return { db, dirs, main, kedua, registry, server, port, call, login, admin, kedDir };
}

test("each account only sees and opens the servers shared with it", async (t) => {
  const p = await setup(t);
  p.db.createUser({ username: "budi", passwordHash: hashPassword("BudiPass123!"), servers: { kedua: ["view_dashboard", "console_send"] } });
  const budi = await p.login("budi", "BudiPass123!");

  const adminList = (await p.call("GET", "/api/servers", { cookie: p.admin })).body.servers;
  assert.deepEqual(adminList.map((s) => [s.id, s.state]), [["main", "Running"], ["kedua", "Offline"]]);
  assert.deepEqual(adminList[0].players, { online: 1, max: 5 });
  assert.ok(adminList[1].config.container, "admins see the technical details");

  const budiList = (await p.call("GET", "/api/servers", { cookie: budi })).body.servers;
  assert.deepEqual(budiList.map((s) => [s.id, s.permissions]), [["kedua", ["view_dashboard", "console_send"]]]);
  assert.equal(budiList[0].config, undefined, "members do not see container names or folders");

  assert.equal((await p.call("GET", "/api/status", { cookie: budi, server: "main" })).status, 404);
  assert.equal((await p.call("GET", "/api/status", { cookie: budi, server: "nope" })).status, 404);
  const status = await p.call("GET", "/api/status", { cookie: budi, server: "kedua" });
  assert.deepEqual([status.status, status.body.addresses.public, status.body.server.state], [200, "kedua.example:25566", "Offline"]);
  assert.equal((await p.call("GET", "/api/status", { cookie: budi })).body.addresses.public, "kedua.example:25566", "defaults to a shared server");
});

test("commands and permissions apply to the chosen server only", async (t) => {
  const p = await setup(t);
  p.kedua.deps.dockerService.getServerSummary = async () => ({ state: "Running" });
  p.db.createUser({
    username: "budi",
    passwordHash: hashPassword("BudiPass123!"),
    servers: { main: ["view_dashboard"], kedua: ["view_dashboard", "console_send"] },
  });
  const budi = await p.login("budi", "BudiPass123!");
  const cmd = (server) => p.call("POST", "/api/console/command", { cookie: budi, server, body: { command: "list" } });
  assert.equal((await cmd("main")).status, 403);
  const ok = await cmd("kedua");
  assert.deepEqual([ok.status, ok.body.output], [200, "Kedua ran list"]);
  assert.deepEqual([p.main.sent, p.kedua.sent], [[], ["list"]]);
});

test("admins add, change and remove servers, with checks", async (t) => {
  const p = await setup(t);
  const add = (body) => p.call("POST", "/api/servers", { cookie: p.admin, body });
  const base = { id: "ketiga", name: "Tiga", container: "mc-tiga" };
  assert.equal((await add({ ...base, dataDir: "/etc" })).status, 400, "outside the allowed folders");
  assert.equal((await add({ ...base, dataDir: `${p.kedDir}/../../../x` })).status, 400);
  assert.equal((await add({ ...base, dataDir: `${p.kedDir}-missing` })).status, 400, "folder must exist");
  assert.equal((await add({ ...base, id: "Bad Id", dataDir: p.kedDir })).status, 400);
  assert.equal((await add({ ...base, container: "x;rm -rf", dataDir: p.kedDir })).status, 400);
  assert.equal((await add({ ...base, id: "kedua", dataDir: p.kedDir })).status, 409);
  assert.equal((await add({ ...base, game: "gta", dataDir: p.kedDir })).status, 400);

  p.db.createUser({ username: "budi", passwordHash: hashPassword("BudiPass123!"), permissions: [] });
  const budi = await p.login("budi", "BudiPass123!");
  assert.equal((await p.call("POST", "/api/servers", { cookie: budi, body: { ...base, dataDir: p.kedDir } })).status, 403);

  const changed = await p.call("PUT", "/api/servers/kedua", { cookie: p.admin, body: { name: "Survival", rconPort: 25576 } });
  assert.deepEqual([changed.body.server.name, changed.body.server.rconPort], ["Survival", 25576]);
  assert.equal((await p.call("PUT", "/api/servers/kedua", { cookie: p.admin, body: { rconPort: 70000 } })).status, 400);

  assert.equal((await p.call("DELETE", "/api/servers/kedua", { cookie: p.admin })).status, 200);
  assert.equal((await p.call("DELETE", "/api/servers/main", { cookie: p.admin })).status, 400, "the last server stays");
  assert.equal(await fs.stat(p.kedDir).then(() => true), true, "removing only forgets the server");
});

test("admins share servers with users, each with its own permissions", async (t) => {
  const p = await setup(t);
  const created = await p.call("POST", "/api/users", {
    cookie: p.admin,
    body: { username: "sari", password: "SariPass123!", servers: { kedua: ["view_dashboard", "power_start"] } },
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.user.servers, { kedua: ["view_dashboard", "power_start"] });
  assert.equal((await p.call("POST", "/api/users", { cookie: p.admin, body: { username: "x1y", password: "SariPass123!", servers: { nope: [] } } })).status, 400);

  const id = created.body.user.id;
  const moved = await p.call("PUT", `/api/users/${id}`, { cookie: p.admin, body: { servers: { kedua: null, main: ["view_dashboard"] } } });
  assert.deepEqual(moved.body.user.servers, { main: ["view_dashboard"] });
  const list = (await p.call("GET", "/api/users", { cookie: p.admin })).body;
  assert.deepEqual(list.servers.map((s) => s.id), ["main", "kedua"]);

  await p.call("DELETE", "/api/servers/kedua", { cookie: p.admin });
  await p.call("PUT", `/api/users/${id}`, { cookie: p.admin, body: { servers: { main: ["view_dashboard"] } } });
  assert.deepEqual(p.db.getUserById(id).servers, { main: ["view_dashboard"] });
});

test("the console only streams servers the user may watch", async (t) => {
  const p = await setup(t);
  serverModule.attachConsoleServer(p.server, { auth: createAuth({ db: p.db, sessionSecret: "0123456789abcdef0123456789abcdef" }), registry: p.registry });
  p.db.createUser({ username: "budi", passwordHash: hashPassword("BudiPass123!"), servers: { kedua: ["console_view"] } });
  const cookie = await p.login("budi", "BudiPass123!");
  const open = (server) =>
    new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${p.port}/ws/console?server=${server}`, { headers: { Cookie: cookie } });
      ws.on("open", () => { ws.close(); resolve("open"); });
      ws.on("unexpected-response", (_, res) => resolve(res.statusCode));
      ws.on("error", () => {});
    });
  assert.equal(await open("kedua"), "open");
  assert.equal(await open("main"), 403);
  assert.equal(await open("nope"), 403);
});

test("backups are kept apart per server", async (t) => {
  const p = await setup(t);
  await fs.mkdir(path.join(p.kedDir, "world"), { recursive: true });
  await fs.writeFile(path.join(p.kedDir, "world", "level.dat"), "kedua-world");
  const kedua = p.registry.get("kedua");
  const { backup } = await kedua.backupService.createBackup({ createdBy: "admin" });
  assert.equal(await fs.stat(path.join(path.dirname(p.dirs.mc), "backups", "kedua", backup.filename)).then(() => true), true);
  assert.equal((await p.call("GET", "/api/backups", { cookie: p.admin, server: "kedua" })).body.backups.length, 1);
  assert.equal(p.db.listBackups().length, 0, "main has its own list");
  assert.equal((await p.call("GET", `/api/backups/${backup.id}/download`, { cookie: p.admin, server: "main" })).status, 404, "ids from another server do not work");
});

test("a database from version 1.2 keeps its users, backups and schedule on main", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mc-panel-v12-"));
  const old = new DatabaseSync(path.join(dir, "panel.db"));
  old.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL, role TEXT NOT NULL, permissions_json TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO users VALUES (1, 'admin', 'x', 'admin', '[]', 1, 'a', 'a'), (2, 'teman', 'x', 'member', '["view_dashboard","power_start"]', 1, 'a', 'a');
    CREATE TABLE backup_settings (id INTEGER PRIMARY KEY CHECK(id = 1), enabled INTEGER NOT NULL DEFAULT 1,
      day_of_week INTEGER NOT NULL DEFAULT 0, hour INTEGER NOT NULL DEFAULT 4, minute INTEGER NOT NULL DEFAULT 0,
      max_backups INTEGER NOT NULL DEFAULT 4, last_scheduled_run TEXT, schedule_set_at TEXT, last_attempt_at TEXT,
      last_success_at TEXT, last_error TEXT);
    INSERT INTO backup_settings VALUES (1, 1, 3, 5, 15, 6, '2026-12-16', NULL, NULL, '2026-12-16T22:15:00Z', NULL);
    CREATE TABLE backups (id INTEGER PRIMARY KEY AUTOINCREMENT, filename TEXT NOT NULL UNIQUE, type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL, created_at TEXT NOT NULL, created_by TEXT NOT NULL);
    INSERT INTO backups VALUES (1, 'world-weekly-1.tar.gz', 'weekly', 10, 'a', 'scheduler');
  `);
  old.close();

  const db = createPanelDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  assert.deepEqual(db.getUserById(2).servers, { main: ["view_dashboard", "power_start"] });
  assert.deepEqual(db.getUserById(2).permissions, ["view_dashboard", "power_start"]);
  const s = db.getBackupSettings();
  assert.deepEqual([s.dayOfWeek, s.hour, s.minute, s.maxBackups, s.lastScheduledRun], [3, 5, 15, 6, "2026-12-16"]);
  assert.deepEqual(db.listBackups().map((b) => b.filename), ["world-weekly-1.tar.gz"]);
  assert.deepEqual(db.forServer("other").listBackups(), []);
});
