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

function mapUser(row) {
  if (!row) return null;
  let parsedPerms = [];
  try {
    parsedPerms = JSON.parse(row.permissions_json || "[]");
  } catch {
    parsedPerms = [];
  }
  const permissions = row.role === "admin" ? [...ALL_PERMISSIONS] : sanitizePermissions(parsedPerms);
  return {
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
  };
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
  `);

  const settingsColumns = new Set(
    db.prepare("PRAGMA table_info(backup_settings)").all().map((c) => c.name)
  );
  for (const column of ["schedule_set_at", "last_attempt_at", "last_success_at", "last_error"]) {
    if (!settingsColumns.has(column)) {
      db.exec(`ALTER TABLE backup_settings ADD COLUMN ${column} TEXT`);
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

  function getUserById(id) {
    return mapUser(db.prepare("SELECT * FROM users WHERE id = ?").get(Number(id)));
  }

  function getUserByUsername(username) {
    if (typeof username !== "string" || !username.trim()) return null;
    return mapUser(db.prepare("SELECT * FROM users WHERE username = ?").get(username.trim()));
  }

  function listUsers() {
    const rows = db.prepare("SELECT * FROM users ORDER BY role ASC, id ASC").all();
    return rows.map((r) => publicUser(mapUser(r)));
  }

  function createUser({ username, passwordHash, role = "member", permissions }) {
    const now = new Date().toISOString();
    const cleanRole = role === "admin" ? "admin" : "member";
    const cleanPerms = cleanRole === "admin" ? ALL_PERMISSIONS : sanitizePermissions(permissions);
    const info = db
      .prepare(
        `INSERT INTO users (username, password_hash, role, permissions_json, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)`
      )
      .run(username, passwordHash, cleanRole, JSON.stringify(cleanPerms), now, now);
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

  function getBackupSettings() {
    return mapSettings(db.prepare("SELECT * FROM backup_settings WHERE id = 1").get());
  }

  function updateBackupSettings({ enabled, dayOfWeek, hour, minute, maxBackups }) {
    const current = getBackupSettings();
    const nextEnabled = enabled !== undefined ? (enabled ? 1 : 0) : current.enabled ? 1 : 0;
    const nextDay = dayOfWeek !== undefined ? Number(dayOfWeek) : current.dayOfWeek;
    const nextHour = hour !== undefined ? Number(hour) : current.hour;
    const nextMinute = minute !== undefined ? Number(minute) : current.minute;
    const nextMax = maxBackups !== undefined ? Number(maxBackups) : current.maxBackups;

    const scheduleChanged =
      Boolean(nextEnabled) !== current.enabled ||
      nextDay !== current.dayOfWeek ||
      nextHour !== current.hour ||
      nextMinute !== current.minute;

    db.prepare(
      `UPDATE backup_settings
       SET enabled = ?, day_of_week = ?, hour = ?, minute = ?, max_backups = ?, schedule_set_at = ?
       WHERE id = 1`
    ).run(
      nextEnabled,
      nextDay,
      nextHour,
      nextMinute,
      nextMax,
      scheduleChanged ? new Date().toISOString() : current.scheduleSetAt
    );
    return getBackupSettings();
  }

  function markScheduledAttempt(at) {
    db.prepare("UPDATE backup_settings SET last_attempt_at = ? WHERE id = 1").run(at);
  }

  function markScheduledSuccess(dateKey, at) {
    db.prepare(
      "UPDATE backup_settings SET last_scheduled_run = ?, last_success_at = ?, last_error = NULL WHERE id = 1"
    ).run(dateKey, at);
  }

  function markScheduledFailure(message) {
    db.prepare("UPDATE backup_settings SET last_error = ? WHERE id = 1").run(message);
  }

  function listBackups() {
    return db
      .prepare("SELECT * FROM backups ORDER BY id DESC")
      .all()
      .map(mapBackup);
  }

  function getBackupById(id) {
    return mapBackup(db.prepare("SELECT * FROM backups WHERE id = ?").get(Number(id)));
  }

  function insertBackup({ filename, type, sizeBytes, createdAt, createdBy }) {
    const info = db
      .prepare(
        `INSERT INTO backups (filename, type, size_bytes, created_at, created_by)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(filename, type, Number(sizeBytes), createdAt, createdBy);
    return getBackupById(info.lastInsertRowid);
  }

  function deleteBackupById(id) {
    const res = db.prepare("DELETE FROM backups WHERE id = ?").run(Number(id));
    return res.changes > 0;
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
    getBackupSettings,
    updateBackupSettings,
    markScheduledAttempt,
    markScheduledSuccess,
    markScheduledFailure,
    listBackups,
    getBackupById,
    insertBackup,
    deleteBackupById,
    close,
  };
}

module.exports = {
  ALL_PERMISSIONS,
  PERMISSION_PRESETS,
  sanitizePermissions,
  publicUser,
  createPanelDb,
};
