"use strict";

const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const ALL_PERMISSIONS = [
  "view_dashboard",
  "power_start",
  "power_stop",
  "console_view",
  "console_send",
  "players_manage",
  "config_edit",
  "backup_manage",
  "files_manage",
];

const PERMISSION_PRESETS = {
  friend: ["view_dashboard", "power_start", "power_stop"],
  moderator: [
    "view_dashboard",
    "power_start",
    "power_stop",
    "console_view",
    "console_send",
    "players_manage",
  ],
};

const DEFAULT_SERVER_ID = "main";

function sanitizePermissions(perms) {
  if (!Array.isArray(perms)) return ["view_dashboard"];
  const valid = new Set(ALL_PERMISSIONS);
  const out = [];
  for (const p of perms) {
    if (typeof p === "string" && valid.has(p) && !out.includes(p)) {
      out.push(p);
    }
  }
  return out;
}

function parsePermissions(json) {
  try {
    return sanitizePermissions(JSON.parse(json || "[]"));
  } catch {
    return [];
  }
}

// `servers` maps each server id the user may open to their permissions there.
// Admins may open every server with every permission, so their map stays empty.
function mapUser(row, serverRows = []) {
  if (!row) return null;
  const isAdmin = row.role === "admin";
  const servers = {};
  if (!isAdmin) {
    for (const r of serverRows) servers[String(r.server_id)] = parsePermissions(r.permissions_json);
  }
  const permissions = isAdmin ? [...ALL_PERMISSIONS] : servers[DEFAULT_SERVER_ID] || [];
  return {
    servers,
    id: Number(row.id),
    username: String(row.username),
    passwordHash: String(row.password_hash),
    role: String(row.role),
    permissions,
    isActive: Boolean(row.is_active),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    permissions: user.permissions,
    servers: user.servers,
    isActive: user.isActive,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

function mapSettings(row) {
  if (!row) return null;
  return {
    enabled: Boolean(row.enabled),
    dayOfWeek: Number(row.day_of_week),
    hour: Number(row.hour),
    minute: Number(row.minute),
    maxBackups: Number(row.max_backups),
    lastScheduledRun: row.last_scheduled_run ? String(row.last_scheduled_run) : null,
    scheduleSetAt: row.schedule_set_at || null,
    lastAttemptAt: row.last_attempt_at || null,
    lastSuccessAt: row.last_success_at || null,
    lastError: row.last_error || null,
    gdriveAccountId: row.gdrive_account_id ? Number(row.gdrive_account_id) : null,
    autoUploadGdrive: Boolean(row.auto_upload_gdrive),
    deleteLocalAfterUpload: Boolean(row.delete_local_after_upload),
    maxGdriveBackups: Number(row.max_gdrive_backups || 5),
  };
}

function mapServer(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    name: String(row.name),
    game: String(row.game),
    versionLabel: String(row.version_label || ""),
    container: String(row.container),
    dataDir: String(row.data_dir),
    slpHost: String(row.slp_host),
    slpPort: Number(row.slp_port),
    rconHost: String(row.rcon_host),
    rconPort: Number(row.rcon_port),
    publicAddress: String(row.public_address || ""),
    lanAddress: String(row.lan_address || ""),
    showModpack: Boolean(row.show_modpack),
    createdAt: String(row.created_at),
  };
}

function mapBackup(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    filename: String(row.filename),
    type: String(row.type),
    sizeBytes: Number(row.size_bytes),
    createdAt: String(row.created_at),
    createdBy: String(row.created_by),
    storage: String(row.storage || "local"),
    gdriveFileId: row.gdrive_file_id ? String(row.gdrive_file_id) : null,
    gdriveAccountId: row.gdrive_account_id ? Number(row.gdrive_account_id) : null,
    gdriveWebUrl: row.gdrive_web_url ? String(row.gdrive_web_url) : null,
    gdriveEmail: row.gdrive_email ? String(row.gdrive_email) : null,
  };
}

function mapGdriveAccount(row, { includeSecret = false } = {}) {
  if (!row) return null;
  const pub = {
    id: Number(row.id),
    userId: Number(row.user_id),
    email: String(row.email),
    rootFolderId: row.root_folder_id ? String(row.root_folder_id) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    lastError: row.last_error ? String(row.last_error) : null,
  };
  if (includeSecret) pub.refreshTokenEnc = String(row.refresh_token_enc);
  return pub;
}

function createPanelDb(panelDataDir = "/panel-data") {
  fs.mkdirSync(panelDataDir, { recursive: true });
  const dbPath = path.join(panelDataDir, "panel.db");
  const db = new DatabaseSync(dbPath);
  try {
    fs.chmodSync(dbPath, 0o600);
  } catch {
    // Ignore on platforms that don't support chmod
  }

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'member')),
      permissions_json TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS backup_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      enabled INTEGER NOT NULL DEFAULT 1,
      day_of_week INTEGER NOT NULL DEFAULT 0,
      hour INTEGER NOT NULL DEFAULT 4,
      minute INTEGER NOT NULL DEFAULT 0,
      max_backups INTEGER NOT NULL DEFAULT 4,
      last_scheduled_run TEXT
    );

    CREATE TABLE IF NOT EXISTS backups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL CHECK(type IN ('manual', 'weekly', 'pre-restore')),
      size_bytes INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      created_by TEXT NOT NULL
    );

    INSERT OR IGNORE INTO backup_settings (id, enabled, day_of_week, hour, minute, max_backups, last_scheduled_run)
    VALUES (1, 1, 0, 4, 0, 4, NULL);

    CREATE TABLE IF NOT EXISTS servers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      game TEXT NOT NULL DEFAULT 'minecraft',
      version_label TEXT NOT NULL DEFAULT '',
      container TEXT NOT NULL,
      data_dir TEXT NOT NULL,
      slp_host TEXT NOT NULL,
      slp_port INTEGER NOT NULL DEFAULT 25565,
      rcon_host TEXT NOT NULL,
      rcon_port INTEGER NOT NULL DEFAULT 25575,
      public_address TEXT NOT NULL DEFAULT '',
      lan_address TEXT NOT NULL DEFAULT '',
      show_modpack INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
  `);

  // Version 1.3 lets one panel manage several servers. Users, backups and the backup
  // schedule of earlier versions all belong to the first server, "main".
  const hasTable = (name) =>
    Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  if (!hasTable("user_servers")) {
    db.exec(`
      CREATE TABLE user_servers (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        server_id TEXT NOT NULL,
        permissions_json TEXT NOT NULL,
        PRIMARY KEY (user_id, server_id)
      );
      INSERT INTO user_servers (user_id, server_id, permissions_json)
        SELECT id, '${DEFAULT_SERVER_ID}', permissions_json FROM users WHERE role = 'member';
    `);
  }
  if (!db.prepare("PRAGMA table_info(backups)").all().some((c) => c.name === "server_id")) {
    db.exec(`ALTER TABLE backups ADD COLUMN server_id TEXT NOT NULL DEFAULT '${DEFAULT_SERVER_ID}'`);
  }

  const settingsColumns = new Set(
    db.prepare("PRAGMA table_info(backup_settings)").all().map((c) => c.name)
  );
  for (const column of ["schedule_set_at", "last_attempt_at", "last_success_at", "last_error"]) {
    if (!settingsColumns.has(column)) {
      db.exec(`ALTER TABLE backup_settings ADD COLUMN ${column} TEXT`);
    }
  }
  if (!hasTable("server_backup_settings")) {
    db.exec(`
      CREATE TABLE server_backup_settings (
        server_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        day_of_week INTEGER NOT NULL DEFAULT 0,
        hour INTEGER NOT NULL DEFAULT 4,
        minute INTEGER NOT NULL DEFAULT 0,
        max_backups INTEGER NOT NULL DEFAULT 4,
        last_scheduled_run TEXT,
        schedule_set_at TEXT,
        last_attempt_at TEXT,
        last_success_at TEXT,
        last_error TEXT
      );
      INSERT INTO server_backup_settings
        SELECT '${DEFAULT_SERVER_ID}', enabled, day_of_week, hour, minute, max_backups, last_scheduled_run,
               schedule_set_at, last_attempt_at, last_success_at, last_error
        FROM backup_settings WHERE id = 1;
    `);
  }

  // Google Drive per-user connected accounts & backup cloud metadata.
  db.exec(`
    CREATE TABLE IF NOT EXISTS gdrive_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      refresh_token_enc TEXT NOT NULL,
      root_folder_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_error TEXT,
      UNIQUE(user_id, email)
    );
  `);
  const sbsCols = new Set(db.prepare("PRAGMA table_info(server_backup_settings)").all().map((c) => c.name));
  if (!sbsCols.has("gdrive_account_id")) db.exec("ALTER TABLE server_backup_settings ADD COLUMN gdrive_account_id INTEGER");
  if (!sbsCols.has("auto_upload_gdrive")) db.exec("ALTER TABLE server_backup_settings ADD COLUMN auto_upload_gdrive INTEGER NOT NULL DEFAULT 0");
  if (!sbsCols.has("delete_local_after_upload")) db.exec("ALTER TABLE server_backup_settings ADD COLUMN delete_local_after_upload INTEGER NOT NULL DEFAULT 0");
  if (!sbsCols.has("max_gdrive_backups")) db.exec("ALTER TABLE server_backup_settings ADD COLUMN max_gdrive_backups INTEGER NOT NULL DEFAULT 5");

  const bkpCols = new Set(db.prepare("PRAGMA table_info(backups)").all().map((c) => c.name));
  if (!bkpCols.has("storage")) db.exec("ALTER TABLE backups ADD COLUMN storage TEXT NOT NULL DEFAULT 'local'");
  if (!bkpCols.has("gdrive_file_id")) db.exec("ALTER TABLE backups ADD COLUMN gdrive_file_id TEXT");
  if (!bkpCols.has("gdrive_account_id")) db.exec("ALTER TABLE backups ADD COLUMN gdrive_account_id INTEGER");
  if (!bkpCols.has("gdrive_web_url")) db.exec("ALTER TABLE backups ADD COLUMN gdrive_web_url TEXT");
  if (!bkpCols.has("gdrive_email")) db.exec("ALTER TABLE backups ADD COLUMN gdrive_email TEXT");

  const userServerRows = (userId) =>
    db.prepare("SELECT server_id, permissions_json FROM user_servers WHERE user_id = ?").all(Number(userId));

  // `servers` maps server ids to permissions; null removes access to that server.
  function setUserServers(userId, servers) {
    for (const [serverId, perms] of Object.entries(servers || {})) {
      if (perms === null) {
        db.prepare("DELETE FROM user_servers WHERE user_id = ? AND server_id = ?").run(Number(userId), serverId);
      } else {
        db.prepare(
          `INSERT INTO user_servers (user_id, server_id, permissions_json) VALUES (?, ?, ?)
           ON CONFLICT(user_id, server_id) DO UPDATE SET permissions_json = excluded.permissions_json`
        ).run(Number(userId), serverId, JSON.stringify(sanitizePermissions(perms)));
      }
    }
  }

  function seedAdminIfMissing(username, passwordHash) {
    if (!username || !passwordHash) return;
    const existingAdmin = db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get();
    if (existingAdmin) return;
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO users (username, password_hash, role, permissions_json, is_active, created_at, updated_at)
       VALUES (?, ?, 'admin', ?, 1, ?, ?)`
    ).run(username, passwordHash, JSON.stringify(ALL_PERMISSIONS), now, now);
  }

  function setUserPasswordByUsername(username, passwordHash, roleIfNew = "admin") {
    const now = new Date().toISOString();
    const existing = db.prepare("SELECT id FROM users WHERE username = ?").get(username);
    if (existing) {
      db.prepare("UPDATE users SET password_hash = ?, is_active = 1, updated_at = ? WHERE id = ?").run(
        passwordHash,
        now,
        existing.id
      );
      return getUserById(existing.id);
    }
    const perms = roleIfNew === "admin" ? ALL_PERMISSIONS : PERMISSION_PRESETS.friend;
    const info = db
      .prepare(
        `INSERT INTO users (username, password_hash, role, permissions_json, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)`
      )
      .run(username, passwordHash, roleIfNew, JSON.stringify(perms), now, now);
    return getUserById(info.lastInsertRowid);
  }

  const withServers = (row) => (row ? mapUser(row, userServerRows(row.id)) : null);

  function getUserById(id) {
    return withServers(db.prepare("SELECT * FROM users WHERE id = ?").get(Number(id)));
  }

  function getUserByUsername(username) {
    if (typeof username !== "string" || !username.trim()) return null;
    return withServers(db.prepare("SELECT * FROM users WHERE username = ?").get(username.trim()));
  }

  function listUsers() {
    const rows = db.prepare("SELECT * FROM users ORDER BY role ASC, id ASC").all();
    return rows.map((r) => publicUser(withServers(r)));
  }

  function createUser({ username, passwordHash, role = "member", permissions, servers }) {
    const now = new Date().toISOString();
    const cleanRole = role === "admin" ? "admin" : "member";
    const cleanPerms = cleanRole === "admin" ? ALL_PERMISSIONS : sanitizePermissions(permissions);
    const info = db
      .prepare(
        `INSERT INTO users (username, password_hash, role, permissions_json, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)`
      )
      .run(username, passwordHash, cleanRole, JSON.stringify(cleanPerms), now, now);
    if (cleanRole === "member") {
      setUserServers(info.lastInsertRowid, servers || { [DEFAULT_SERVER_ID]: cleanPerms });
    }
    return publicUser(getUserById(info.lastInsertRowid));
  }

  function updateUser(id, updates) {
    const existing = getUserById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const nextRole = updates.role === "admin" || updates.role === "member" ? updates.role : existing.role;
    const nextPerms =
      nextRole === "admin"
        ? ALL_PERMISSIONS
        : updates.permissions !== undefined
        ? sanitizePermissions(updates.permissions)
        : existing.permissions;
    const nextActive = updates.isActive !== undefined ? (updates.isActive ? 1 : 0) : existing.isActive ? 1 : 0;

    db.prepare(
      "UPDATE users SET role = ?, permissions_json = ?, is_active = ?, updated_at = ? WHERE id = ?"
    ).run(nextRole, JSON.stringify(nextPerms), nextActive, now, existing.id);
    if (nextRole === "member") {
      setUserServers(existing.id, {
        ...(updates.permissions !== undefined ? { [DEFAULT_SERVER_ID]: nextPerms } : {}),
        ...(updates.servers || {}),
      });
    }

    return publicUser(getUserById(existing.id));
  }

  function updateUserPassword(id, passwordHash) {
    const now = new Date().toISOString();
    db.prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?").run(
      passwordHash,
      now,
      Number(id)
    );
    return publicUser(getUserById(id));
  }

  function deleteUser(id) {
    const res = db.prepare("DELETE FROM users WHERE id = ?").run(Number(id));
    return res.changes > 0;
  }

  function countActiveAdmins() {
    const row = db
      .prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND is_active = 1")
      .get();
    return Number(row?.cnt || 0);
  }

  function listServers() {
    return db.prepare("SELECT * FROM servers ORDER BY created_at ASC, id ASC").all().map(mapServer);
  }

  function getServer(id) {
    return mapServer(db.prepare("SELECT * FROM servers WHERE id = ?").get(String(id)));
  }

  const SERVER_COLUMNS = {
    name: "name",
    game: "game",
    versionLabel: "version_label",
    container: "container",
    dataDir: "data_dir",
    slpHost: "slp_host",
    slpPort: "slp_port",
    rconHost: "rcon_host",
    rconPort: "rcon_port",
    publicAddress: "public_address",
    lanAddress: "lan_address",
    showModpack: "show_modpack",
  };
  const toColumnValue = (key, value) => (key === "showModpack" ? (value ? 1 : 0) : value);

  function insertServer(server) {
    const keys = Object.keys(SERVER_COLUMNS).filter((k) => server[k] !== undefined);
    db.prepare(
      `INSERT INTO servers (id, created_at, ${keys.map((k) => SERVER_COLUMNS[k]).join(", ")})
       VALUES (?, ?, ${keys.map(() => "?").join(", ")})`
    ).run(server.id, new Date().toISOString(), ...keys.map((k) => toColumnValue(k, server[k])));
    return getServer(server.id);
  }

  function updateServer(id, changes) {
    const keys = Object.keys(SERVER_COLUMNS).filter((k) => changes[k] !== undefined);
    if (keys.length > 0) {
      db.prepare(`UPDATE servers SET ${keys.map((k) => `${SERVER_COLUMNS[k]} = ?`).join(", ")} WHERE id = ?`).run(
        ...keys.map((k) => toColumnValue(k, changes[k])),
        String(id)
      );
    }
    return getServer(id);
  }

  // Only forgets the server: its container, files and backup archives stay where they are.
  function deleteServer(id) {
    db.prepare("DELETE FROM user_servers WHERE server_id = ?").run(String(id));
    db.prepare("DELETE FROM server_backup_settings WHERE server_id = ?").run(String(id));
    return db.prepare("DELETE FROM servers WHERE id = ?").run(String(id)).changes > 0;
  }

  // Backup records and the weekly schedule of one server.
  function backupStore(serverId) {
    const sid = String(serverId);

    function getBackupSettings() {
      db.prepare("INSERT OR IGNORE INTO server_backup_settings (server_id) VALUES (?)").run(sid);
      return mapSettings(db.prepare("SELECT * FROM server_backup_settings WHERE server_id = ?").get(sid));
    }

    function updateBackupSettings({
      enabled,
      dayOfWeek,
      hour,
      minute,
      maxBackups,
      gdriveAccountId,
      autoUploadGdrive,
      deleteLocalAfterUpload,
      maxGdriveBackups,
    }) {
      const current = getBackupSettings();
      const nextEnabled = enabled !== undefined ? (enabled ? 1 : 0) : current.enabled ? 1 : 0;
      const nextDay = dayOfWeek !== undefined ? Number(dayOfWeek) : current.dayOfWeek;
      const nextHour = hour !== undefined ? Number(hour) : current.hour;
      const nextMinute = minute !== undefined ? Number(minute) : current.minute;
      const nextMax = maxBackups !== undefined ? Number(maxBackups) : current.maxBackups;
      const nextGdriveAccountId =
        gdriveAccountId !== undefined
          ? gdriveAccountId === null || gdriveAccountId === ""
            ? null
            : Number(gdriveAccountId)
          : current.gdriveAccountId;
      const nextAutoUpload =
        autoUploadGdrive !== undefined ? (autoUploadGdrive ? 1 : 0) : current.autoUploadGdrive ? 1 : 0;
      const nextDeleteLocal =
        deleteLocalAfterUpload !== undefined
          ? deleteLocalAfterUpload
            ? 1
            : 0
          : current.deleteLocalAfterUpload
          ? 1
          : 0;
      const nextMaxGdrive =
        maxGdriveBackups !== undefined ? Number(maxGdriveBackups) : current.maxGdriveBackups;

      const scheduleChanged =
        Boolean(nextEnabled) !== current.enabled ||
        nextDay !== current.dayOfWeek ||
        nextHour !== current.hour ||
        nextMinute !== current.minute;

      db.prepare(
        `UPDATE server_backup_settings
         SET enabled = ?, day_of_week = ?, hour = ?, minute = ?, max_backups = ?, schedule_set_at = ?,
             gdrive_account_id = ?, auto_upload_gdrive = ?, delete_local_after_upload = ?, max_gdrive_backups = ?
         WHERE server_id = ?`
      ).run(
        nextEnabled,
        nextDay,
        nextHour,
        nextMinute,
        nextMax,
        scheduleChanged ? new Date().toISOString() : current.scheduleSetAt,
        nextGdriveAccountId,
        nextAutoUpload,
        nextDeleteLocal,
        nextMaxGdrive,
        sid
      );
      return getBackupSettings();
    }

    function markScheduledAttempt(at) {
      getBackupSettings();
      db.prepare("UPDATE server_backup_settings SET last_attempt_at = ? WHERE server_id = ?").run(at, sid);
    }

    function markScheduledSuccess(dateKey, at) {
      db.prepare(
        `UPDATE server_backup_settings SET last_scheduled_run = ?, last_success_at = ?, last_error = NULL
         WHERE server_id = ?`
      ).run(dateKey, at, sid);
    }

    function markScheduledFailure(message) {
      db.prepare("UPDATE server_backup_settings SET last_error = ? WHERE server_id = ?").run(message, sid);
    }

    function listBackups() {
      return db
        .prepare("SELECT * FROM backups WHERE server_id = ? ORDER BY id DESC")
        .all(sid)
        .map(mapBackup);
    }

    function getBackupById(id) {
      return mapBackup(
        db.prepare("SELECT * FROM backups WHERE id = ? AND server_id = ?").get(Number(id), sid)
      );
    }

    function insertBackup({ filename, type, sizeBytes, createdAt, createdBy }) {
      const info = db
        .prepare(
          `INSERT INTO backups (filename, type, size_bytes, created_at, created_by, server_id)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(filename, type, Number(sizeBytes), createdAt, createdBy, sid);
      return getBackupById(info.lastInsertRowid);
    }

    function updateBackupCloud(id, { storage, gdriveFileId, gdriveAccountId, gdriveWebUrl, gdriveEmail }) {
      db.prepare(
        `UPDATE backups
         SET storage = ?, gdrive_file_id = ?, gdrive_account_id = ?, gdrive_web_url = ?, gdrive_email = ?
         WHERE id = ? AND server_id = ?`
      ).run(
        storage || "local",
        gdriveFileId ?? null,
        gdriveAccountId ?? null,
        gdriveWebUrl ?? null,
        gdriveEmail ?? null,
        Number(id),
        sid
      );
      return getBackupById(id);
    }

    function deleteBackupById(id) {
      return db.prepare("DELETE FROM backups WHERE id = ? AND server_id = ?").run(Number(id), sid).changes > 0;
    }

    return {
      getBackupSettings,
      updateBackupSettings,
      markScheduledAttempt,
      markScheduledSuccess,
      markScheduledFailure,
      listBackups,
      getBackupById,
      insertBackup,
      updateBackupCloud,
      deleteBackupById,
    };
  }

  function listGdriveAccountsForUser(userId) {
    return db
      .prepare("SELECT * FROM gdrive_accounts WHERE user_id = ? ORDER BY id ASC")
      .all(Number(userId))
      .map((r) => mapGdriveAccount(r, { includeSecret: false }));
  }

  function listAllGdriveAccounts() {
    return db
      .prepare("SELECT * FROM gdrive_accounts ORDER BY id ASC")
      .all()
      .map((r) => mapGdriveAccount(r, { includeSecret: false }));
  }

  function getGdriveAccountById(id) {
    const row = db.prepare("SELECT * FROM gdrive_accounts WHERE id = ?").get(Number(id));
    return mapGdriveAccount(row, { includeSecret: true });
  }

  function getGdriveAccountByUserAndEmail(userId, email) {
    const row = db
      .prepare("SELECT * FROM gdrive_accounts WHERE user_id = ? AND lower(email) = lower(?)")
      .get(Number(userId), String(email || ""));
    return mapGdriveAccount(row, { includeSecret: true });
  }

  function upsertGdriveAccount({ userId, email, refreshTokenEnc, rootFolderId = null }) {
    const now = new Date().toISOString();
    const existing = getGdriveAccountByUserAndEmail(userId, email);
    if (existing) {
      db.prepare(
        `UPDATE gdrive_accounts
         SET refresh_token_enc = ?, root_folder_id = COALESCE(?, root_folder_id), updated_at = ?, last_error = NULL
         WHERE id = ?`
      ).run(refreshTokenEnc || existing.refreshTokenEnc, rootFolderId, now, existing.id);
      return mapGdriveAccount(db.prepare("SELECT * FROM gdrive_accounts WHERE id = ?").get(existing.id));
    }
    const info = db
      .prepare(
        `INSERT INTO gdrive_accounts (user_id, email, refresh_token_enc, root_folder_id, created_at, updated_at, last_error)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`
      )
      .run(Number(userId), String(email), String(refreshTokenEnc), rootFolderId, now, now);
    return mapGdriveAccount(db.prepare("SELECT * FROM gdrive_accounts WHERE id = ?").get(info.lastInsertRowid));
  }

  function updateGdriveAccountFolder(id, rootFolderId) {
    db.prepare("UPDATE gdrive_accounts SET root_folder_id = ?, updated_at = ? WHERE id = ?").run(
      rootFolderId || null,
      new Date().toISOString(),
      Number(id)
    );
  }

  function setGdriveAccountError(id, lastError) {
    db.prepare("UPDATE gdrive_accounts SET last_error = ?, updated_at = ? WHERE id = ?").run(
      lastError || null,
      new Date().toISOString(),
      Number(id)
    );
  }

  function deleteGdriveAccount(id, { userId, isAdmin = false } = {}) {
    const row = getGdriveAccountById(id);
    if (!row) {
      const err = new Error("Google Drive account not found");
      err.statusCode = 404;
      throw err;
    }
    if (!isAdmin && row.userId !== Number(userId)) {
      const err = new Error("You cannot remove another user's Google Drive account");
      err.statusCode = 403;
      throw err;
    }
    db.prepare(
      "UPDATE server_backup_settings SET gdrive_account_id = NULL, auto_upload_gdrive = 0 WHERE gdrive_account_id = ?"
    ).run(Number(id));
    db.prepare("DELETE FROM gdrive_accounts WHERE id = ?").run(Number(id));
    return { deleted: row.email };
  }

  function close() {
    db.close();
  }

  return {
    dbPath,
    seedAdminIfMissing,
    setUserPasswordByUsername,
    getUserById,
    getUserByUsername,
    listUsers,
    createUser,
    updateUser,
    updateUserPassword,
    deleteUser,
    countActiveAdmins,
    listServers,
    getServer,
    insertServer,
    updateServer,
    deleteServer,
    listGdriveAccountsForUser,
    listAllGdriveAccounts,
    getGdriveAccountById,
    getGdriveAccountByUserAndEmail,
    upsertGdriveAccount,
    updateGdriveAccountFolder,
    setGdriveAccountError,
    deleteGdriveAccount,
    // Without a server, backup functions act on "main", as before version 1.3.
    ...backupStore(DEFAULT_SERVER_ID),
    forServer: backupStore,
    close,
  };
}

module.exports = {
  DEFAULT_SERVER_ID,
  ALL_PERMISSIONS,
  PERMISSION_PRESETS,
  sanitizePermissions,
  publicUser,
  createPanelDb,
};
