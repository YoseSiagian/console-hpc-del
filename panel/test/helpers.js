"use strict";

const { EventEmitter } = require("events");
const http = require("http");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");

const { createPanelDb } = require("../src/db");
const { hashPassword, createAuth } = require("../src/auth");
const { createMcDataService } = require("../src/mcDataService");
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
    getServerSummary: async () => ({
      state: state.running ? "Running" : "Offline",
      startedAt: state.startedAt,
    }),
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
      if (state.onCommand) return state.onCommand(cmd);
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

module.exports = { DAY, sleep, waitFor, createPanel, exists };
