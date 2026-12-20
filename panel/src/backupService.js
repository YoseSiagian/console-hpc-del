"use strict";

const { execFile } = require("child_process");
const fs = require("fs/promises");
const path = require("path");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);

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

function createBackupService({
  db,
  dockerService,
  rconService,
  mcDataDir = "/mc-data",
  backupsDir = "/backups",
  flushWaitMs = 3000,
}) {
  let activeTask = null;
  let schedulerTimer = null;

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

  async function enforceRetention() {
    const settings = db.getBackupSettings();
    const maxBackups = Math.max(1, Math.min(10, Number(settings.maxBackups || 4)));
    const all = db.listBackups();
    if (all.length <= maxBackups) return [];

    const toDelete = all.slice(maxBackups);
    const removed = [];
    for (const row of toDelete) {
      try {
        const filePath = safeBackupPath(row.filename);
        await fs.unlink(filePath).catch((err) => {
          if (err.code !== "ENOENT") throw err;
        });
      } catch {
        // Ignore invalid legacy names while cleaning DB
      }
      db.deleteBackupById(row.id);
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

  async function createBackupInternal({ type = "manual", createdBy = "admin" } = {}) {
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
      await rconService.sendCommand("save-off");
      try {
        await rconService.sendCommand("save-all flush");
        if (flushWaitMs > 0) {
          await new Promise((r) => setTimeout(r, flushWaitMs));
        }
        await execFileAsync("tar", ["-czf", destPath, "-C", mcDataDir, "world"]);
      } finally {
        try {
          await rconService.sendCommand("save-on");
        } catch {
          // Ensure save-on failure does not mask backup error, though logged
          console.error("[mc-panel backup] Warning: failed to re-enable save-on via RCON");
        }
      }
    } else {
      await execFileAsync("tar", ["-czf", destPath, "-C", mcDataDir, "world"]);
    }

    try {
      await fs.chmod(destPath, 0o640);
    } catch {
      // Ignore chmod error on non-POSIX FS
    }

    const st = await fs.stat(destPath);
    const created = db.insertBackup({
      filename,
      type,
      sizeBytes: st.size,
      createdAt: new Date().toISOString(),
      createdBy,
    });
    const pruned = await enforceRetention();
    return { backup: created, pruned };
  }

  async function createBackup(opts) {
    return runExclusive("backup", () => createBackupInternal(opts));
  }

  async function createSafetyBackupInternal(createdBy = "admin") {
    return createBackupInternal({ type: "pre-restore", createdBy });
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

  async function restoreBackup(id, actorUsername = "admin") {
    return runExclusive("restore", async () => {
      const row = db.getBackupById(id);
      if (!row) {
        const err = new Error("Backup not found");
        err.statusCode = 404;
        throw err;
      }
      const archivePath = safeBackupPath(row.filename);
      await fs.access(archivePath).catch(() => {
        const err = new Error("Backup archive missing on disk");
        err.statusCode = 404;
        throw err;
      });

      // Validate archive contents contain world/
      const { stdout } = await execFileAsync("tar", ["-tzf", archivePath]);
      const entries = stdout.split(/\r?\n/).filter(Boolean);
      const hasWorld = entries.some((e) => e === "world" || e === "world/" || e.startsWith("world/"));
      if (!hasWorld) {
        const err = new Error("Archive does not contain a top-level world/ folder");
        err.statusCode = 400;
        throw err;
      }
      const unsafe = entries.some((e) => e.startsWith("/") || e.includes(".."));
      if (unsafe) {
        const err = new Error("Archive contains unsafe path entries");
        err.statusCode = 400;
        throw err;
      }

      // Stop mc-server gracefully if running
      const summary = await dockerService.getServerSummary();
      if (summary.state !== "Offline") {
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
        const res = await createBackupInternal({ type: "pre-restore", createdBy: actorUsername });
        safetyBackup = res.backup;
      }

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

      return { restored: row.filename, safetyBackup };
    });
  }

  function updateSettings(payload) {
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
    return db.updateBackupSettings(out);
  }

  async function checkScheduleTick() {
    if (activeTask) return;
    const settings = db.getBackupSettings();
    if (!settings.enabled) return;
    const wib = getWibClock();
    if (
      wib.dayOfWeek === settings.dayOfWeek &&
      wib.hour === settings.hour &&
      wib.minute === settings.minute &&
      settings.lastScheduledRun !== wib.dateKey
    ) {
      db.markScheduledRun(wib.dateKey);
      try {
        await createBackup({ type: "weekly", createdBy: "scheduler" });
        console.log(`[mc-panel backup] Completed weekly scheduled backup for ${wib.dateKey} WIB`);
      } catch (err) {
        console.error("[mc-panel backup] Weekly scheduled backup failed:", err.message);
      }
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
    updateSettings,
    createBackup,
    createSafetyBackupInternal,
    runExclusive,
    deleteBackup,
    getBackupForDownload,
    restoreBackup,
    enforceRetention,
    checkScheduleTick,
    startScheduler,
    stopScheduler,
    isBusy: () => Boolean(activeTask),
  };
}

module.exports = {
  getWibClock,
  createBackupService,
};
