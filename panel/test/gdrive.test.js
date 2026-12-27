"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const http = require("http");

const { createPanelDb } = require("../src/db");
const { createAuth, hashPassword } = require("../src/auth");
const { createGdriveService } = require("../src/gdriveService");
const { createBackupService } = require("../src/backupService");
const { createMcDataService } = require("../src/mcDataService");
const serverModule = require("../src/server");
const { exists } = require("./helpers");

function jsonRes(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function createMockDriveEnv({ md5Override = null, tokenError = null } = {}) {
  const files = new Map();
  const folders = [];
  const uploadSessions = new Map();
  let seq = 1;
  let lastDeletedId = null;

  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || "GET").toUpperCase();

    if (u.startsWith("https://oauth2.googleapis.com/token")) {
      const params = new URLSearchParams(init.body || "");
      if (params.get("grant_type") === "refresh_token" && tokenError) {
        return jsonRes({ error: tokenError }, 400);
      }
      return jsonRes({
        access_token: "mock-access-token",
        refresh_token: params.get("grant_type") === "authorization_code" ? "mock-refresh-token" : undefined,
        expires_in: 3600,
      });
    }

    if (u.startsWith("https://www.googleapis.com/oauth2/v2/userinfo")) {
      return jsonRes({ email: "player@gmail.com" });
    }

    if (u.startsWith("https://www.googleapis.com/upload/drive/v3/files")) {
      const sessionId = `sess-${seq++}`;
      const meta = JSON.parse(init.body || "{}");
      uploadSessions.set(sessionId, { name: meta.name, chunks: [] });
      return new Response("", {
        status: 200,
        headers: { Location: `https://mock-upload.local/${sessionId}` },
      });
    }

    if (u.startsWith("https://mock-upload.local/")) {
      const sessionId = u.split("/").pop();
      const sess = uploadSessions.get(sessionId);
      const buf = Buffer.from(init.body);
      sess.chunks.push(buf);
      const range = init.headers?.["Content-Range"] || "";
      const m = range.match(/bytes (\d+)-(\d+)\/(\d+)/);
      const end = Number(m[2]);
      const total = Number(m[3]);
      if (end + 1 < total) {
        return new Response("", { status: 308, headers: { Range: `bytes=0-${end}` } });
      }
      const full = Buffer.concat(sess.chunks);
      const md5 = md5Override || crypto.createHash("md5").update(full).digest("hex");
      const id = `file-${seq++}`;
      files.set(id, { id, name: sess.name, bytes: full, md5 });
      return jsonRes({
        id,
        name: sess.name,
        md5Checksum: md5,
        size: String(full.length),
        webViewLink: `https://drive.google.com/file/d/${id}/view`,
      });
    }

    if (u.startsWith("https://www.googleapis.com/drive/v3/files") && method === "GET") {
      if (u.includes("alt=media")) {
        const id = decodeURIComponent(u.split("/").pop().split("?")[0]);
        const f = files.get(id);
        if (!f) return jsonRes({ error: "not_found" }, 404);
        return new Response(f.bytes, { status: 200 });
      }
      if (u.includes("?q=")) {
        return jsonRes({ files: [] });
      }
      const id = decodeURIComponent(u.split("/").pop().split("?")[0]);
      const existsFolder = folders.find((f) => f.id === id);
      return existsFolder ? jsonRes(existsFolder) : jsonRes({ error: "not_found" }, 404);
    }

    if (u.startsWith("https://www.googleapis.com/drive/v3/files") && method === "POST") {
      const body = JSON.parse(init.body || "{}");
      const folder = { id: `folder-${seq++}`, name: body.name, trashed: false };
      folders.push(folder);
      return jsonRes(folder);
    }

    if (u.startsWith("https://www.googleapis.com/drive/v3/files/") && method === "DELETE") {
      const id = decodeURIComponent(u.split("/").pop().split("?")[0]);
      lastDeletedId = id;
      files.delete(id);
      return new Response("", { status: 204 });
    }

    throw new Error(`Unexpected mock fetch: ${method} ${u}`);
  };

  return { fetchImpl, files, folders, getLastDeletedId: () => lastDeletedId };
}

test("encryptToken/decryptToken round-trip and tamper rejection", () => {
  const svc = createGdriveService({ tokenKey: "super-secret-key-32bytes" });
  const enc = svc.encryptToken("1//0g_refresh_token_sample");
  assert.ok(enc.startsWith("v1:"));
  assert.equal(enc.includes("refresh_token_sample"), false);
  assert.equal(svc.decryptToken(enc), "1//0g_refresh_token_sample");

  const tampered = `${enc.slice(0, -2)}AA`;
  assert.throws(() => svc.decryptToken(tampered));
});

test("createAuthState/verifyAuthState validates HMAC signature and expiry", () => {
  let clock = 1_000_000;
  const svc = createGdriveService({ tokenKey: "state-key", now: () => clock });
  const state = svc.createAuthState({ userId: 7, serverId: "main" });
  const parsed = svc.verifyAuthState(state);
  assert.equal(parsed.userId, 7);
  assert.equal(parsed.serverId, "main");

  assert.throws(() => svc.verifyAuthState(`${state}x`));
  clock += 11 * 60 * 1000;
  assert.throws(() => svc.verifyAuthState(state));
});

test("resumable chunked upload verifies MD5 and rolls back corrupt Drive file", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mc-gdrive-md5-"));
  const db = createPanelDb(path.join(root, "panel-data"));
  t.after(async () => {
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  db.seedAdminIfMissing("admin", hashPassword("AdminPass123!"));
  const admin = db.getUserByUsername("admin");

  const filePath = path.join(root, "world-test.tar.gz");
  await fs.writeFile(filePath, crypto.randomBytes(3000));

  // Case 1: valid MD5 over 3 chunks (chunkBytes=1024)
  const goodEnv = createMockDriveEnv();
  const goodSvc = createGdriveService({
    db,
    clientId: "cid",
    clientSecret: "csec",
    redirectUri: "https://panel.test/api/gdrive/callback",
    tokenKey: "enc-key",
    fetchImpl: goodEnv.fetchImpl,
    chunkBytes: 1024,
  });
  const acc = db.upsertGdriveAccount({
    userId: admin.id,
    email: "player@gmail.com",
    refreshTokenEnc: goodSvc.encryptToken("rt-1"),
    rootFolderId: null,
  });
  const uploaded = await goodSvc.uploadBackupFile({
    accountId: acc.id,
    serverId: "main",
    filePath,
    filename: "world-test.tar.gz",
  });
  assert.ok(uploaded.fileId);
  assert.equal(goodEnv.files.size, 1);

  // Case 2: MD5 mismatch deletes corrupt file on Drive and throws
  const badEnv = createMockDriveEnv({ md5Override: "00000000000000000000000000000000" });
  const badSvc = createGdriveService({
    db,
    clientId: "cid",
    clientSecret: "csec",
    redirectUri: "https://panel.test/api/gdrive/callback",
    tokenKey: "enc-key",
    fetchImpl: badEnv.fetchImpl,
    chunkBytes: 1024,
  });
  await assert.rejects(
    () =>
      badSvc.uploadBackupFile({
        accountId: acc.id,
        serverId: "main",
        filePath,
        filename: "world-bad.tar.gz",
      }),
    /MD5/i
  );
  assert.equal(badEnv.files.size, 0);
  assert.ok(badEnv.getLastDeletedId());
});

test("invalid_grant marks account last_error cleanly without crashing", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mc-gdrive-grant-"));
  const db = createPanelDb(path.join(root, "panel-data"));
  t.after(async () => {
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  db.seedAdminIfMissing("admin", hashPassword("AdminPass123!"));
  const admin = db.getUserByUsername("admin");

  const env = createMockDriveEnv({ tokenError: "invalid_grant" });
  const svc = createGdriveService({
    db,
    clientId: "cid",
    clientSecret: "csec",
    redirectUri: "https://panel.test/api/gdrive/callback",
    tokenKey: "enc-key",
    fetchImpl: env.fetchImpl,
  });
  const acc = db.upsertGdriveAccount({
    userId: admin.id,
    email: "expired@gmail.com",
    refreshTokenEnc: svc.encryptToken("rt-old"),
  });
  await assert.rejects(() => svc.getAccessToken(acc.id), /kedaluwarsa|dicabut/i);
  const list = db.listGdriveAccountsForUser(admin.id);
  assert.match(list[0].lastError, /kedaluwarsa/i);
});

test("OAuth callback, deleteLocalAfterUpload, Drive-only restore, and RBAC work end-to-end", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mc-gdrive-e2e-"));
  const dirs = {
    mc: path.join(root, "mc-data"),
    panel: path.join(root, "panel-data"),
    backups: path.join(root, "backups"),
  };
  await fs.mkdir(path.join(dirs.mc, "world"), { recursive: true });
  await fs.writeFile(path.join(dirs.mc, "world", "level.dat"), "world-original");

  const db = createPanelDb(dirs.panel);
  db.seedAdminIfMissing("admin", hashPassword("AdminPass123!"));

  const env = createMockDriveEnv();
  const gdriveService = createGdriveService({
    db,
    clientId: "cid-123",
    clientSecret: "csec-123",
    redirectUri: "https://panel.example.com/api/gdrive/callback",
    tokenKey: "test-enc-key",
    fetchImpl: env.fetchImpl,
    chunkBytes: 1024,
  });
  const dockerService = {
    getTaLockStatus: async () => ({ locked: false }),
    getServerSummary: async () => ({ state: "Offline" }),
    startServer: async () => ({ started: true }),
    stopServer: async () => {},
  };
  const rconService = { sendCommand: async () => "ok", disconnect: async () => {} };
  const backupService = createBackupService({
    db,
    dockerService,
    rconService,
    gdriveService,
    serverId: "main",
    mcDataDir: dirs.mc,
    backupsDir: dirs.backups,
    flushWaitMs: 0,
  });
  const auth = createAuth({ db, sessionSecret: "0123456789abcdef0123456789abcdef" });
  const prevPanelUrl = process.env.PANEL_PUBLIC_URL;
  const prevContactEmail = process.env.PANEL_CONTACT_EMAIL;
  const prevAppName = process.env.PANEL_APP_NAME;
  process.env.PANEL_PUBLIC_URL = "https://panel.example.com";
  process.env.PANEL_CONTACT_EMAIL = "ops@example.com";
  process.env.PANEL_APP_NAME = "Demo MC Panel";
  const { app } = serverModule.createApp({
    db,
    auth,
    gdriveService,
    dockerService,
    rconService,
    backupService,
    mcDataService: createMcDataService(dirs.mc),
    slpService: { ping: async () => ({ online: 0, max: 10, players: [] }) },
    mcDataDir: dirs.mc,
    panelDataDir: dirs.panel,
    backupsDir: dirs.backups,
    skipSeed: true,
  });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    if (prevPanelUrl === undefined) delete process.env.PANEL_PUBLIC_URL;
    else process.env.PANEL_PUBLIC_URL = prevPanelUrl;
    if (prevContactEmail === undefined) delete process.env.PANEL_CONTACT_EMAIL;
    else process.env.PANEL_CONTACT_EMAIL = prevContactEmail;
    if (prevAppName === undefined) delete process.env.PANEL_APP_NAME;
    else process.env.PANEL_APP_NAME = prevAppName;
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  const req = async (method, url, { body, cookie, redirect = "follow" } = {}) => {
    const res = await fetch(`${base}${url}`, {
      method,
      redirect,
      headers: {
        "Content-Type": "application/json",
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      status: res.status,
      headers: res.headers,
      body: await res.json().catch(() => ({})),
      cookie: (res.headers.get("set-cookie") || "").split(";")[0],
    };
  };

  const adminCookie = (
    await req("POST", "/api/auth/login", { body: { username: "admin", password: "AdminPass123!" } })
  ).cookie;

  // Member without backup_manage gets 403
  db.createUser({
    username: "viewer",
    passwordHash: hashPassword("Pass12345!"),
    role: "member",
    permissions: ["view_dashboard"],
  });
  const viewerCookie = (
    await req("POST", "/api/auth/login", { body: { username: "viewer", password: "Pass12345!" } })
  ).cookie;
  assert.equal((await req("GET", "/api/gdrive/status", { cookie: viewerCookie })).status, 403);
  assert.equal((await req("GET", "/api/gdrive/connect", { cookie: viewerCookie, redirect: "manual" })).status, 403);

  // Connect flow -> callback saves encrypted account
  const connectRes = await req("GET", "/api/gdrive/connect?server=main", {
    cookie: adminCookie,
    redirect: "manual",
  });
  assert.equal(connectRes.status, 302);
  const authLocation = new URL(connectRes.headers.get("location"));
  const state = authLocation.searchParams.get("state");
  assert.equal(authLocation.searchParams.get("prompt"), "consent select_account");

  const cbRes = await req("GET", `/api/gdrive/callback?code=abc123&state=${encodeURIComponent(state)}`, {
    cookie: adminCookie,
    redirect: "manual",
  });
  assert.equal(cbRes.status, 302);
  assert.match(cbRes.headers.get("location"), /gdrive=connected/);

  const statusRes = await req("GET", "/api/gdrive/status", { cookie: adminCookie });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.body.accounts.length, 1);
  assert.equal(statusRes.body.accounts[0].email, "player@gmail.com");
  assert.equal(statusRes.body.accounts[0].refreshTokenEnc, undefined);
  const accountId = statusRes.body.accounts[0].id;

  // Member with backup_manage cannot use admin's Drive account
  db.createUser({
    username: "bkpuser",
    passwordHash: hashPassword("Pass12345!"),
    role: "member",
    permissions: ["view_dashboard", "backup_manage"],
  });
  const bkpCookie = (
    await req("POST", "/api/auth/login", { body: { username: "bkpuser", password: "Pass12345!" } })
  ).cookie;
  const stealRes = await req("POST", "/api/backups", {
    cookie: bkpCookie,
    body: { uploadToGdriveAccountId: accountId },
  });
  assert.equal(stealRes.status, 403);

  // Admin creates backup -> upload to Drive with deleteLocal: true
  const createdRes = await req("POST", "/api/backups", {
    cookie: adminCookie,
    body: { uploadToGdriveAccountId: accountId, deleteLocal: true },
  });
  assert.equal(createdRes.status, 200);
  const backup = createdRes.body.backup;
  assert.equal(backup.storage, "gdrive");
  assert.ok(backup.gdriveFileId);
  assert.equal(await exists(path.join(dirs.backups, backup.filename)), false);

  // Direct download returns 404 explaining it lives only on Google Drive
  const dlRes = await req("GET", `/api/backups/${backup.id}/download`, { cookie: adminCookie });
  assert.equal(dlRes.status, 404);

  // Mutate live world, then restore directly from Google Drive
  await fs.writeFile(path.join(dirs.mc, "world", "level.dat"), "world-mutated");
  const restoreRes = await req("POST", `/api/backups/${backup.id}/restore`, { cookie: adminCookie });
  assert.equal(restoreRes.status, 200);
  assert.equal(restoreRes.body.fromGdrive, true);
  assert.equal(await fs.readFile(path.join(dirs.mc, "world", "level.dat"), "utf8"), "world-original");

  // Temp downloaded archive must be cleaned up
  const leftover = (await fs.readdir(dirs.backups)).filter((n) => n.startsWith(".gdrive-restore-"));
  assert.equal(leftover.length, 0);

  // Public privacy and terms pages are accessible without login
  for (const [route, expected] of [
    ["/privacy", /Privacy Policy/i],
    ["/terms", /Terms of Service/i],
  ]) {
    const pubRes = await fetch(`${base}${route}`);
    assert.equal(pubRes.status, 200);
    assert.match(pubRes.headers.get("content-type") || "", /text\/html/i);
    const body = await pubRes.text();
    assert.match(body, expected);
    assert.equal(body.includes("{{PANEL_"), false);
    assert.match(body, /panel\.example\.com/);
    assert.match(body, /ops@example\.com/);
    assert.match(body, /Demo MC Panel/);
  }
});
