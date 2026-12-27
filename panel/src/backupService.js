"use strict";

const { execFile, spawn } = require("child_process");
const fs = require("fs/promises");
const path = require("path");
const readline = require("readline");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);

// Automatic safety backups have their own limit so they never push out real backups.
const MAX_SAFETY_BACKUPS = 3;
const FLUSH_TIMEOUT_MS = 2 * 60 * 1000;
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const SCHEDULE_CATCH_UP_MS = 2 * DAY_MS;
const SCHEDULE_RETRY_MS = 30 * 60 * 1000;

const WEEKDAY_MAP = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function getWibClock(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  }).formatToParts(date);

  const map = {};
  for (const p of parts) {
    map[p.type] = p.value;
  }
  const stamp = `${map.year}${map.month}${map.day}-${map.hour}${map.minute}${map.second}`;
  const dateKey = `${map.year}-${map.month}-${map.day}`;
  return {
    stamp,
    dateKey,
    dayOfWeek: WEEKDAY_MAP[map.weekday] ?? 0,
    hour: Number(map.hour),
    minute: Number(map.minute),
  };
}

// Most recent moment the weekly schedule was due, as a UTC timestamp.
function latestScheduledTime(settings, nowMs) {
  const wib = new Date(nowMs + WIB_OFFSET_MS);
  const daysBack = (wib.getUTCDay() - settings.dayOfWeek + 7) % 7;
  const slot =
    Date.UTC(
      wib.getUTCFullYear(),
      wib.getUTCMonth(),
      wib.getUTCDate() - daysBack,
      settings.hour,
      settings.minute
    ) - WIB_OFFSET_MS;
  return slot > nowMs ? slot - 7 * DAY_MS : slot;
}

// Streams the listing, so the number of files in a world does not matter.
async function assertRestorableArchive(archivePath) {
  const tar = spawn("tar", ["-tzf", archivePath], { stdio: ["ignore", "pipe", "ignore"] });
  const exited = new Promise((resolve, reject) => {
    tar.on("error", reject);
    tar.on("close", resolve);
  });
  exited.catch(() => {});

  let hasWorld = false;
  let hasUnsafePath = false;
  for await (const entry of readline.createInterface({ input: tar.stdout, crlfDelay: Infinity })) {
    if (entry === "world" || entry.startsWith("world/")) hasWorld = true;
    if (entry.startsWith("/") || entry.split("/").includes("..")) hasUnsafePath = true;
  }

  let problem = null;
  if ((await exited) !== 0) problem = "Backup archive is damaged and cannot be read";
  else if (!hasWorld) problem = "Archive does not contain a top-level world/ folder";
  else if (hasUnsafePath) problem = "Archive contains unsafe path entries";
  if (problem) {
    const err = new Error(problem);
    err.statusCode = 400;
    throw err;
  }
}

function createBackupService({
  db,
  dockerService,
  rconService,
  gdriveService = null,
  serverId = "main",
  mcDataDir = "/mc-data",
  backupsDir = "/backups",
  flushWaitMs = 3000,
}) {
  let activeTask = null;
  let schedulerTimer = null;
  const protectedIds = new Set();

  async function ensureDir() {
    await fs.mkdir(backupsDir, { recursive: true });
  }

  function safeBackupPath(filename) {
    if (
      typeof filename !== "string" ||
      !filename ||
      path.basename(filename) !== filename ||
      !filename.endsWith(".tar.gz")
    ) {
      const err = new Error("Invalid backup filename");
      err.statusCode = 400;
      throw err;
    }
    return path.join(backupsDir, filename);
  }

  function regularBackupsOver(maxBackups) {
    return db
      .listBackups()
      .filter((b) => b.type !== "pre-restore" && (b.storage === "local" || b.storage === "both"))
      .slice(maxBackups);
  }

  function previewRetention(maxBackups) {
    return regularBackupsOver(maxBackups)
      .filter((b) => b.storage === "local")
      .map((b) => b.filename);
  }

  async function enforceDriveRetention() {
    const settings = db.getBackupSettings();
    const maxGdrive = Math.max(1, Math.min(20, Number(settings.maxGdriveBackups || 5)));
    const over = db
      .listBackups()
      .filter((b) => b.type !== "pre-restore" && b.gdriveFileId && (b.storage === "gdrive" || b.storage === "both"))
      .slice(maxGdrive)
      .filter((b) => !protectedIds.has(b.id));

    const removed = [];
    for (const row of over) {
      if (row.gdriveFileId && row.gdriveAccountId && gdriveService?.isConfigured?.()) {
        try {
          await gdriveService.deleteDriveFile({ accountId: row.gdriveAccountId, fileId: row.gdriveFileId });
        } catch (err) {
          console.error(`[mc-panel backup] Could not prune Drive file ${row.filename}:`, err.message);
        }
      }
      if (row.storage === "both") {
        db.updateBackupCloud(row.id, {
          storage: "local",
          gdriveFileId: null,
          gdriveAccountId: null,
          gdriveWebUrl: null,
          gdriveEmail: null,
        });
      } else {
        db.deleteBackupById(row.id);
      }
      removed.push(row.filename);
    }
    return removed;
  }

  async function enforceRetention() {
    const settings = db.getBackupSettings();
    const maxBackups = Math.max(1, Math.min(10, Number(settings.maxBackups || 4)));
    const safetyBackups = db
      .listBackups()
      .filter((b) => b.type === "pre-restore" && (b.storage === "local" || b.storage === "both"));

    const toDelete = [
      ...regularBackupsOver(maxBackups),
      ...safetyBackups.slice(MAX_SAFETY_BACKUPS),
    ].filter((b) => !protectedIds.has(b.id));
    const removed = [];
    for (const row of toDelete) {
      try {
        await fs.unlink(safeBackupPath(row.filename));
      } catch (err) {
        // Keep listing a file that is still on disk; drop rows whose file is gone or name is invalid.
        if (err.code !== "ENOENT" && err.statusCode !== 400) {
          console.error(`[mc-panel backup] Could not delete ${row.filename}:`, err.message);
          continue;
        }
      }
      if (row.storage === "both" && row.gdriveFileId) {
        db.updateBackupCloud(row.id, {
          storage: "gdrive",
          gdriveFileId: row.gdriveFileId,
          gdriveAccountId: row.gdriveAccountId,
          gdriveWebUrl: row.gdriveWebUrl,
          gdriveEmail: row.gdriveEmail,
        });
      } else {
        db.deleteBackupById(row.id);
      }
      removed.push(row.filename);
    }
    return removed;
  }

  async function runExclusive(label, fn) {
    if (activeTask) {
      const err = new Error(`Another backup/restore operation is in progress (${activeTask})`);
      err.statusCode = 409;
      throw err;
    }
    activeTask = label;
    try {
      return await fn();
    } finally {
      activeTask = null;
    }
  }

  async function archiveWorld(destPath) {
    try {
      await execFileAsync("tar", ["-czf", destPath, "-C", mcDataDir, "world"]);
    } catch (err) {
      await fs.rm(destPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  async function uploadBackupRowToDrive(row, { accountId, deleteLocal = false, onStep = () => {} } = {}) {
    if (!gdriveService?.isConfigured?.()) {
      const err = new Error("Google Drive OAuth belum dikonfigurasi di server.");
      err.statusCode = 503;
      throw err;
    }
    const targetAccountId = Number(accountId);
    if (!Number.isInteger(targetAccountId) || targetAccountId <= 0) {
      const err = new Error("Pilih akun Google Drive tujuan terlebih dahulu.");
      err.statusCode = 400;
      throw err;
    }
    const filePath = safeBackupPath(row.filename);
    await fs.access(filePath).catch(() => {
      const err = new Error("Backup archive missing on local disk");
      err.statusCode = 404;
      throw err;
    });

    const uploaded = await gdriveService.uploadBackupFile({
      accountId: targetAccountId,
      serverId,
      filePath,
      filename: row.filename,
      onStep,
    });

    let updated = db.updateBackupCloud(row.id, {
      storage: "both",
      gdriveFileId: uploaded.fileId,
      gdriveAccountId: targetAccountId,
      gdriveWebUrl: uploaded.webViewLink,
      gdriveEmail: uploaded.email,
    });

    if (deleteLocal && row.type !== "pre-restore") {
      await fs.unlink(filePath).catch((err) => {
        if (err.code !== "ENOENT") throw err;
      });
      updated = db.updateBackupCloud(row.id, {
        storage: "gdrive",
        gdriveFileId: uploaded.fileId,
        gdriveAccountId: targetAccountId,
        gdriveWebUrl: uploaded.webViewLink,
        gdriveEmail: uploaded.email,
      });
    }

    await enforceDriveRetention();
    return updated;
  }

  async function createBackupInternal({
    type = "manual",
    createdBy = "admin",
    onStep = () => {},
    uploadToGdriveAccountId = null,
    deleteLocal = false,
  } = {}) {
    await ensureDir();
    const worldDir = path.join(mcDataDir, "world");
    try {
      await fs.access(worldDir);
    } catch {
      const err = new Error("World folder (/mc-data/world) does not exist yet");
      err.statusCode = 404;
      throw err;
    }

    const summary = await dockerService.getServerSummary();
    if (summary.state === "Starting") {
      const err = new Error("mc-server is still starting; wait until Running or Offline before backup");
      err.statusCode = 409;
      throw err;
    }

    const { stamp } = getWibClock();
    const suffix = Math.random().toString(36).slice(2, 6);
    const existingList = db.listBackups();
    let filename = `world-${type}-${stamp}.tar.gz`;
    if (existingList.some((b) => b.filename === filename)) {
      filename = `world-${type}-${stamp}-${suffix}.tar.gz`;
    }
    const destPath = safeBackupPath(filename);

    if (summary.state === "Running") {
      onStep("Menyimpan world");
      await rconService.sendCommand("save-off");
      try {
        await rconService.sendCommand("save-all flush", { timeoutMs: FLUSH_TIMEOUT_MS });
        if (flushWaitMs > 0) {
          await new Promise((r) => setTimeout(r, flushWaitMs));
        }
        onStep("Membuat arsip backup");
        await archiveWorld(destPath);
      } finally {
        try {
          await rconService.sendCommand("save-on");
        } catch {
          // Ensure save-on failure does not mask backup error, though logged
          console.error("[mc-panel backup] Warning: failed to re-enable save-on via RCON");
        }
      }
    } else {
      onStep("Membuat arsip backup");
      await archiveWorld(destPath);
    }

    try {
      await fs.chmod(destPath, 0o640);
    } catch {
      // Ignore chmod error on non-POSIX FS
    }

    const st = await fs.stat(destPath);
    let created = db.insertBackup({
      filename,
      type,
      sizeBytes: st.size,
      createdAt: new Date().toISOString(),
      createdBy,
    });
    const pruned = await enforceRetention();

    const settings = db.getBackupSettings();
    const explicitAccount = uploadToGdriveAccountId ? Number(uploadToGdriveAccountId) : null;
    const targetAccountId =
      explicitAccount ||
      (type !== "pre-restore" && settings.autoUploadGdrive && settings.gdriveAccountId
        ? settings.gdriveAccountId
        : null);
    const shouldDeleteLocal = explicitAccount ? Boolean(deleteLocal) : Boolean(settings.deleteLocalAfterUpload);

    let gdriveError = null;
    if (targetAccountId && gdriveService?.isConfigured?.()) {
      try {
        created = await uploadBackupRowToDrive(created, {
          accountId: targetAccountId,
          deleteLocal: shouldDeleteLocal,
          onStep,
        });
      } catch (err) {
        if (explicitAccount) throw err;
        gdriveError = err.message;
        console.error(`[mc-panel backup] Auto-upload ke Google Drive gagal (${filename}):`, err.message);
      }
    }

    return { backup: created, pruned, ...(gdriveError ? { gdriveError } : {}) };
  }

  async function uploadBackupToDrive(id, { accountId, deleteLocal = false, onStep = () => {} } = {}) {
    protectedIds.add(Number(id));
    try {
      return await runExclusive("gdrive-upload", async () => {
        const row = db.getBackupById(id);
        if (!row) {
          const err = new Error("Backup not found");
          err.statusCode = 404;
          throw err;
        }
        const backup = await uploadBackupRowToDrive(row, { accountId, deleteLocal, onStep });
        return { backup };
      });
    } finally {
      protectedIds.delete(Number(id));
    }
  }

  async function createBackup(opts) {
    return runExclusive("backup", () => createBackupInternal(opts));
  }

  async function createSafetyBackupInternal(createdBy = "admin", onStep) {
    return createBackupInternal({ type: "pre-restore", createdBy, onStep });
  }

  async function deleteBackup(id) {
    return runExclusive("delete", async () => {
      const row = db.getBackupById(id);
      if (!row) {
        const err = new Error("Backup not found");
        err.statusCode = 404;
        throw err;
      }
      const filePath = safeBackupPath(row.filename);
      await fs.unlink(filePath).catch((err) => {
        if (err.code !== "ENOENT") throw err;
      });
      if (row.gdriveFileId && row.gdriveAccountId && gdriveService?.isConfigured?.()) {
        try {
          await gdriveService.deleteDriveFile({ accountId: row.gdriveAccountId, fileId: row.gdriveFileId });
        } catch (err) {
          console.error(`[mc-panel backup] Warning: failed to delete Drive file ${row.filename}:`, err.message);
        }
      }
      db.deleteBackupById(row.id);
      return { deleted: row.filename };
    });
  }

  async function getBackupForDownload(id) {
    const row = db.getBackupById(id);
    if (!row) {
      const err = new Error("Backup not found");
      err.statusCode = 404;
      throw err;
    }
    if (row.storage === "gdrive") {
      const err = new Error("Backup ini hanya tersimpan di Google Drive. Gunakan tombol Buka di Drive.");
      err.statusCode = 404;
      throw err;
    }
    const filePath = safeBackupPath(row.filename);
    try {
      await fs.access(filePath);
    } catch {
      const err = new Error("Backup archive missing on disk");
      err.statusCode = 404;
      throw err;
    }
    return { row, filePath };
  }

  async function restoreBackup(id, actorUsername = "admin", { onStep = () => {} } = {}) {
    protectedIds.add(Number(id));
    try {
      return await runExclusive("restore", () => restoreBackupInternal(id, actorUsername, onStep));
    } finally {
      protectedIds.delete(Number(id));
    }
  }

  async function restoreBackupInternal(id, actorUsername, onStep) {
    const row = db.getBackupById(id);
    if (!row) {
      const err = new Error("Backup not found");
      err.statusCode = 404;
      throw err;
    }
    let archivePath = safeBackupPath(row.filename);
    let tempDownloadedPath = null;

    const hasLocal = await fs
      .access(archivePath)
      .then(() => true)
      .catch(() => false);

    if (!hasLocal) {
      if (row.gdriveFileId && row.gdriveAccountId && gdriveService?.isConfigured?.()) {
        await ensureDir();
        tempDownloadedPath = path.join(
          backupsDir,
          `.gdrive-restore-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.tar.gz`
        );
        await gdriveService.downloadBackupFile({
          accountId: row.gdriveAccountId,
          fileId: row.gdriveFileId,
          destPath: tempDownloadedPath,
          onStep,
        });
        archivePath = tempDownloadedPath;
      } else {
        const err = new Error("Backup archive missing on disk");
        err.statusCode = 404;
        throw err;
      }
    }

    try {
      onStep("Memeriksa arsip");
      await assertRestorableArchive(archivePath);

      // Stop mc-server gracefully if running
      const summary = await dockerService.getServerSummary();
      if (summary.state !== "Offline") {
        onStep("Mematikan server");
        await dockerService.stopServer((cmd) => rconService.sendCommand(cmd));
        if (typeof rconService.disconnect === "function") {
          await rconService.disconnect().catch(() => {});
        }
      }

      // Create 1 safety pre-restore backup if world currently exists
      const worldDir = path.join(mcDataDir, "world");
      let safetyBackup = null;
      const worldExists = await fs
        .access(worldDir)
        .then(() => true)
        .catch(() => false);
      if (worldExists) {
        const res = await createSafetyBackupInternal(actorUsername, onStep);
        safetyBackup = res.backup;
      }

      onStep("Memasang world dari backup");
      const tmpExtract = await fs.mkdtemp(path.join(mcDataDir, ".restore-tmp-"));
      const oldBackupDir = path.join(mcDataDir, `.world-old-${Date.now()}`);
      try {
        await execFileAsync("tar", ["-xzf", archivePath, "-C", tmpExtract]);
        const extractedWorld = path.join(tmpExtract, "world");
        await fs.access(extractedWorld);

        if (worldExists) {
          await fs.rename(worldDir, oldBackupDir);
        }
        try {
          await fs.rename(extractedWorld, worldDir);
        } catch (swapErr) {
          if (worldExists) {
            await fs.rename(oldBackupDir, worldDir).catch(() => {});
          }
          throw swapErr;
        }
        await fs.rm(oldBackupDir, { recursive: true, force: true });
      } finally {
        await fs.rm(tmpExtract, { recursive: true, force: true });
      }

      return { restored: row.filename, safetyBackup, fromGdrive: Boolean(tempDownloadedPath) };
    } finally {
      if (tempDownloadedPath) {
        await fs.rm(tempDownloadedPath, { force: true }).catch(() => {});
      }
    }
  }

  function validateSettings(payload) {
    if (!payload || typeof payload !== "object") {
      const err = new Error("Invalid backup settings payload");
      err.statusCode = 400;
      throw err;
    }
    const out = {};
    if (payload.enabled !== undefined) {
      out.enabled = Boolean(payload.enabled);
    }
    if (payload.dayOfWeek !== undefined) {
      const d = Number(payload.dayOfWeek);
      if (!Number.isInteger(d) || d < 0 || d > 6) {
        const err = new Error("dayOfWeek must be integer 0 (Sunday) .. 6 (Saturday)");
        err.statusCode = 400;
        throw err;
      }
      out.dayOfWeek = d;
    }
    if (payload.hour !== undefined) {
      const h = Number(payload.hour);
      if (!Number.isInteger(h) || h < 0 || h > 23) {
        const err = new Error("hour must be integer 0..23");
        err.statusCode = 400;
        throw err;
      }
      out.hour = h;
    }
    if (payload.minute !== undefined) {
      const m = Number(payload.minute);
      if (!Number.isInteger(m) || m < 0 || m > 59) {
        const err = new Error("minute must be integer 0..59");
        err.statusCode = 400;
        throw err;
      }
      out.minute = m;
    }
    if (payload.maxBackups !== undefined) {
      const maxB = Number(payload.maxBackups);
      if (!Number.isInteger(maxB) || maxB < 1 || maxB > 10) {
        const err = new Error("maxBackups must be integer 1..10");
        err.statusCode = 400;
        throw err;
      }
      out.maxBackups = maxB;
    }
    if (payload.gdriveAccountId !== undefined) {
      if (payload.gdriveAccountId === null || payload.gdriveAccountId === "") {
        out.gdriveAccountId = null;
      } else {
        const id = Number(payload.gdriveAccountId);
        if (!Number.isInteger(id) || id <= 0) {
          const err = new Error("gdriveAccountId must be a valid account id");
          err.statusCode = 400;
          throw err;
        }
        out.gdriveAccountId = id;
      }
    }
    if (payload.autoUploadGdrive !== undefined) {
      out.autoUploadGdrive = Boolean(payload.autoUploadGdrive);
    }
    if (payload.deleteLocalAfterUpload !== undefined) {
      out.deleteLocalAfterUpload = Boolean(payload.deleteLocalAfterUpload);
    }
    if (payload.maxGdriveBackups !== undefined) {
      const maxG = Number(payload.maxGdriveBackups);
      if (!Number.isInteger(maxG) || maxG < 1 || maxG > 20) {
        const err = new Error("maxGdriveBackups must be integer 1..20");
        err.statusCode = 400;
        throw err;
      }
      out.maxGdriveBackups = maxG;
    }
    return out;
  }

  function updateSettings(payload) {
    return db.updateBackupSettings(validateSettings(payload));
  }

  async function checkScheduleTick(nowMs = Date.now()) {
    if (activeTask) return;
    const settings = db.getBackupSettings();
    if (!settings.enabled) return;

    const slot = latestScheduledTime(settings, nowMs);
    const { dateKey } = getWibClock(new Date(slot));
    if (settings.lastScheduledRun === dateKey || nowMs - slot > SCHEDULE_CATCH_UP_MS) return;
    // Saving a time that already passed today should wait for next week, not run at once.
    if (settings.scheduleSetAt && slot < Date.parse(settings.scheduleSetAt) - 60_000) return;
    if (settings.lastAttemptAt) {
      const lastAttempt = Date.parse(settings.lastAttemptAt);
      if (lastAttempt >= slot && nowMs - lastAttempt < SCHEDULE_RETRY_MS) return;
    }

    const at = new Date(nowMs).toISOString();
    db.markScheduledAttempt(at);
    try {
      await createBackup({ type: "weekly", createdBy: "scheduler" });
      db.markScheduledSuccess(dateKey, at);
      console.log(`[mc-panel backup] Completed weekly scheduled backup for ${dateKey} WIB`);
    } catch (err) {
      db.markScheduledFailure(err.statusCode ? err.message : "Unexpected error, see the panel log");
      console.error("[mc-panel backup] Weekly scheduled backup failed, will retry:", err.message);
    }
  }

  function startScheduler() {
    if (schedulerTimer) return;
    schedulerTimer = setInterval(() => {
      checkScheduleTick().catch((err) => {
        console.error("[mc-panel backup] Scheduler tick error:", err.message);
      });
    }, 30_000);
    if (schedulerTimer.unref) schedulerTimer.unref();
  }

  function stopScheduler() {
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
  }

  return {
    listBackups: () => db.listBackups(),
    getSettings: () => db.getBackupSettings(),
    validateSettings,
    updateSettings,
    previewRetention,
    createBackup,
    createSafetyBackupInternal,
    uploadBackupToDrive,
    runExclusive,
    deleteBackup,
    getBackupForDownload,
    restoreBackup,
    enforceRetention,
    enforceDriveRetention,
    checkScheduleTick,
    startScheduler,
    stopScheduler,
    isBusy: () => Boolean(activeTask),
    // Starting the server while its world is being read or replaced could corrupt it.
    blocksServerStart: () => Boolean(activeTask) && activeTask !== "delete" && activeTask !== "gdrive-upload",
  };
}

module.exports = {
  getWibClock,
  createBackupService,
};
