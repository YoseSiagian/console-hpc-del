"use strict";

const { execFile } = require("child_process");
const crypto = require("crypto");
const fsSync = require("fs");
const fs = require("fs/promises");
const path = require("path");
const { promisify } = require("util");
const { writeAtomic } = require("./mcDataService");
const { assertValidSyntax } = require("./textValidation");

const execFileAsync = promisify(execFile);

const ALLOWED_SCOPED_CONFIG_FILES = [
  "config/voicechat/voicechat-server.properties",
  "config/neoforge-server.toml",
  "config/neoforge-common.toml",
  "config/supplementaries-common.toml",
  "config/waystones-common.toml",
  "config/bettercombat/server.json5",
  "config/spark/config.json",
];

const ALLOWED_SCOPED_CONFIG_SET = new Set(ALLOWED_SCOPED_CONFIG_FILES);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MOD_NAME_RE = /^[A-Za-z0-9._+-]{1,120}\.jar$/i;

const MAX_CHUNK_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_CHUNKS = 500;
const MAX_WORLD_UPLOAD_BYTES = 8 * 1024 * 1024 * 1024; // 8 GiB
const MAX_PLUGIN_BYTES = 120 * 1024 * 1024; // 120 MB for large NeoForge mods
const MAX_CONFIG_BYTES = 512 * 1024;
const STALE_UPLOAD_TTL_MS = 6 * 60 * 60 * 1000;

function httpError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function detectArchiveKind(filename) {
  const lower = String(filename || "").trim().toLowerCase();
  if (lower.endsWith(".zip")) return "zip";
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "tar.gz";
  return null;
}

async function listZipEntries(zipPath) {
  const fh = await fs.open(zipPath, "r");
  try {
    const stat = await fh.stat();
    if (stat.size < 22) {
      throw httpError("Invalid ZIP archive (file too small)", 400);
    }

    const tailSize = Math.min(stat.size, 65536 + 22);
    const tailOffset = stat.size - tailSize;
    const tailBuf = Buffer.allocUnsafe(tailSize);
    await fh.read(tailBuf, 0, tailSize, tailOffset);

    let eocdPos = -1;
    for (let i = tailSize - 22; i >= 0; i -= 1) {
      if (tailBuf.readUInt32LE(i) === 0x06054b50) {
        const commentLen = tailBuf.readUInt16LE(i + 20);
        if (i + 22 + commentLen <= tailSize) {
          eocdPos = i;
          break;
        }
      }
    }
    if (eocdPos === -1) {
      throw httpError("Invalid ZIP archive (End of Central Directory not found)", 400);
    }

    const diskNo = tailBuf.readUInt16LE(eocdPos + 4);
    const cdDiskNo = tailBuf.readUInt16LE(eocdPos + 6);
    const cdSize = tailBuf.readUInt32LE(eocdPos + 12);
    const cdOffset = tailBuf.readUInt32LE(eocdPos + 16);

    if (diskNo !== 0 || cdDiskNo !== 0 || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
      throw httpError("Unsupported multi-disk or Zip64 archive", 400);
    }
    if (cdSize > 32 * 1024 * 1024 || cdOffset + cdSize > stat.size) {
      throw httpError("Corrupt ZIP central directory bounds", 400);
    }

    const cdBuf = Buffer.allocUnsafe(cdSize);
    await fh.read(cdBuf, 0, cdSize, cdOffset);

    const entries = [];
    let pos = 0;
    while (pos + 46 <= cdBuf.length) {
      const sig = cdBuf.readUInt32LE(pos);
      if (sig !== 0x02014b50) {
        throw httpError("Corrupt ZIP central directory header", 400);
      }
      const creatorOs = cdBuf.readUInt8(pos + 5);
      const flags = cdBuf.readUInt16LE(pos + 8);
      const uncompressedSize = cdBuf.readUInt32LE(pos + 24);
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      const extAttr = cdBuf.readUInt32LE(pos + 38);

      const nameStart = pos + 46;
      const nameEnd = nameStart + nameLen;
      if (nameEnd > cdBuf.length) {
        throw httpError("Truncated ZIP entry filename", 400);
      }
      const name = cdBuf.subarray(nameStart, nameEnd).toString(flags & 0x800 ? "utf8" : "latin1");
      const unixMode = (extAttr >>> 16) & 0o170000;
      const isSymlink = (creatorOs === 3 || creatorOs === 19) && unixMode === 0o120000;

      entries.push({ name, isSymlink, uncompressedSize });
      pos = nameEnd + extraLen + commentLen;
    }

    return entries;
  } finally {
    await fh.close();
  }
}

async function listTarGzEntries(archivePath) {
  let tzOut;
  let tvOut;
  try {
    const [tz, tv] = await Promise.all([
      execFileAsync("tar", ["-tzf", archivePath], { maxBuffer: 32 * 1024 * 1024 }),
      execFileAsync("tar", ["-tvzf", archivePath], { maxBuffer: 32 * 1024 * 1024 }),
    ]);
    tzOut = tz.stdout;
    tvOut = tv.stdout;
  } catch (err) {
    throw httpError(`Invalid tar.gz archive: ${err.message}`, 400);
  }

  const tvLines = tvOut.split(/\r?\n/).filter(Boolean);
  for (const line of tvLines) {
    const modeChar = line.charAt(0);
    if (modeChar === "l" || modeChar === "h") {
      throw httpError("Archive contains unsafe symlink or hardlink entry", 400);
    }
  }

  return tzOut
    .split(/\r?\n/)
    .filter(Boolean)
    .map((name) => ({ name, isSymlink: false }));
}

function inspectArchiveEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw httpError("Archive is empty", 400);
  }

  const rootMatches = [];
  const nestedMatches = [];

  for (const entry of entries) {
    const rawName = typeof entry === "string" ? entry : entry?.name;
    const isSymlink = Boolean(entry && typeof entry === "object" && entry.isSymlink);

    if (isSymlink) {
      throw httpError(`Archive contains unsafe symlink entry: ${rawName || "(unknown)"}`, 400);
    }
    if (typeof rawName !== "string" || !rawName) {
      continue;
    }
    if (rawName.includes("\0")) {
      throw httpError("Archive contains null byte in entry path", 400);
    }
    if (rawName.startsWith("/") || rawName.startsWith("\\") || /^[A-Za-z]:/.test(rawName)) {
      throw httpError(`Archive contains unsafe absolute path: ${rawName}`, 400);
    }

    const slashNorm = rawName.replace(/\\/g, "/");
    const rawSegments = slashNorm.split("/");
    if (rawSegments.some((seg) => seg === "..")) {
      throw httpError(`Archive contains unsafe path traversal entry: ${rawName}`, 400);
    }

    let cleaned = slashNorm;
    while (cleaned.startsWith("./")) {
      cleaned = cleaned.slice(2);
    }
    cleaned = cleaned.replace(/\/+$/, "");

    if (!cleaned || cleaned === "." || cleaned === "__MACOSX" || cleaned.startsWith("__MACOSX/")) {
      continue;
    }

    const parts = cleaned.split("/").filter(Boolean);
    if (parts.length === 1 && parts[0] === "level.dat") {
      rootMatches.push("");
    } else if (parts.length === 2 && parts[1] === "level.dat") {
      nestedMatches.push(parts[0]);
    }
  }

  if (rootMatches.length > 0) {
    return { worldRootPrefix: "" };
  }
  if (nestedMatches.length === 1) {
    return { worldRootPrefix: nestedMatches[0] };
  }
  if (nestedMatches.length > 1) {
    throw httpError("Archive contains multiple level.dat world folders", 400);
  }
  throw httpError("Archive must contain level.dat at root or inside a single top-level folder", 400);
}

async function extractArchive(archivePath, archiveKind, destDir) {
  if (archiveKind === "tar.gz") {
    await execFileAsync("tar", ["-xzf", archivePath, "-C", destDir]);
    return;
  }
  if (process.platform === "win32") {
    await execFileAsync("tar", ["-xf", archivePath, "-C", destDir]);
    return;
  }
  await execFileAsync("unzip", ["-oq", archivePath, "-d", destDir]);
}

async function assertTreeSafeNoSymlinks(rootDir) {
  const realRoot = await fs.realpath(rootDir);
  await fs.chmod(realRoot, 0o755).catch(() => {});
  async function walk(currentDir) {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const lst = await fs.lstat(fullPath);
      if (lst.isSymbolicLink()) {
        throw httpError(`Extracted archive contains forbidden symlink: ${entry.name}`, 400);
      }
      const realEntry = await fs.realpath(fullPath);
      if (realEntry !== realRoot && !realEntry.startsWith(realRoot + path.sep)) {
        throw httpError(`Extracted entry escapes staging directory: ${entry.name}`, 400);
      }
      if (lst.isDirectory()) {
        if ((lst.mode & 0o755) !== 0o755) {
          await fs.chmod(fullPath, (lst.mode & 0o777) | 0o755).catch(() => {});
        }
        await walk(fullPath);
      } else if (lst.isFile()) {
        if ((lst.mode & 0o644) !== 0o644) {
          await fs.chmod(fullPath, (lst.mode & 0o777) | 0o644).catch(() => {});
        }
      }
    }
  }
  await walk(realRoot);
}

async function streamToFileWithLimit(readable, destPath, maxBytes, label = "Upload") {
  let receivedBytes = 0;
  await new Promise((resolve, reject) => {
    let settled = false;
    const ws = fsSync.createWriteStream(destPath);

    function fail(err) {
      if (settled) return;
      settled = true;
      readable.unpipe?.(ws);
      ws.destroy();
      reject(err);
    }

    readable.on("data", (chunk) => {
      receivedBytes += chunk.length;
      if (receivedBytes > maxBytes) {
        const err = httpError(`${label} exceeds maximum size (${maxBytes} bytes)`, 413);
        readable.destroy?.();
        fail(err);
      }
    });
    readable.on("error", fail);
    readable.on("aborted", () => fail(httpError(`${label} aborted by client`, 400)));
    ws.on("error", fail);
    ws.on("finish", () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    });

    readable.pipe(ws);
  });
  return receivedBytes;
}

function createWorldFilesService({
  mcDataDir = "/mc-data",
  panelDataDir = "/panel-data",
  dockerService,
  rconService,
  mcDataService,
  backupService,
}) {
  const tmpUploadsDir = path.join(panelDataDir, "tmp-uploads");
  const modsDir = path.join(mcDataDir, "mods");
  const worldDir = path.join(mcDataDir, "world");
  const installingIds = new Set();

  function validateUploadId(uploadId) {
    if (typeof uploadId !== "string" || !UUID_RE.test(uploadId.trim())) {
      throw httpError("Invalid uploadId", 400);
    }
    return uploadId.trim();
  }

  function validateModFilename(filename) {
    if (
      typeof filename !== "string" ||
      path.basename(filename) !== filename ||
      !MOD_NAME_RE.test(filename)
    ) {
      throw httpError("Invalid mod filename (must be safe name ending in .jar)", 400);
    }
    return filename;
  }

  async function resolveScopedConfigPath(relPath, { mustExist = false } = {}) {
    if (typeof relPath !== "string") {
      throw httpError("Invalid config file path", 400);
    }
    const cleanRel = relPath.trim().replace(/\\/g, "/");
    if (!ALLOWED_SCOPED_CONFIG_SET.has(cleanRel)) {
      throw httpError(`Config file is not in allowlist: ${cleanRel}`, 400);
    }

    const baseResolved = path.resolve(mcDataDir);
    const targetResolved = path.resolve(mcDataDir, cleanRel);
    if (!targetResolved.startsWith(baseResolved + path.sep)) {
      throw httpError("Config file path escapes mc-data directory", 403);
    }

    try {
      const lst = await fs.lstat(targetResolved);
      if (lst.isSymbolicLink()) {
        throw httpError("Symlink config files are not permitted", 403);
      }
      if (!lst.isFile()) {
        throw httpError("Config target is not a regular file", 400);
      }
    } catch (err) {
      if (err.code === "ENOENT") {
        if (mustExist) {
          throw httpError(`Config file not found: ${cleanRel}`, 404);
        }
      } else {
        throw err;
      }
    }

    return { cleanRel, targetResolved };
  }

  async function cleanupStaleUploads() {
    try {
      await fs.mkdir(tmpUploadsDir, { recursive: true });
      const entries = await fs.readdir(tmpUploadsDir, { withFileTypes: true });
      const cutoff = Date.now() - STALE_UPLOAD_TTL_MS;
      for (const entry of entries) {
        if (!entry.isDirectory() || installingIds.has(entry.name)) continue;
        const dirPath = path.join(tmpUploadsDir, entry.name);
        try {
          const st = await fs.stat(dirPath);
          if (st.mtimeMs < cutoff) {
            await fs.rm(dirPath, { recursive: true, force: true });
          }
        } catch {
          // Ignore transient cleanup error
        }
      }
    } catch {
      // Ignore top-level cleanup error
    }
  }

  async function initWorldUpload({ filename, totalSize, totalChunks, chunkSize }) {
    const cleanFilename = typeof filename === "string" ? path.basename(filename.trim()) : "";
    const archiveKind = detectArchiveKind(cleanFilename);
    if (!archiveKind) {
      throw httpError("Only .zip, .tar.gz, or .tgz world archives are supported", 400);
    }
    const sizeNum = Number(totalSize);
    const chunksNum = Number(totalChunks);
    const chunkBytes = Number(chunkSize || 20 * 1024 * 1024);

    if (!Number.isInteger(sizeNum) || sizeNum <= 0 || sizeNum > MAX_WORLD_UPLOAD_BYTES) {
      throw httpError("totalSize must be between 1 byte and 8 GiB", 400);
    }
    if (!Number.isInteger(chunksNum) || chunksNum < 1 || chunksNum > MAX_TOTAL_CHUNKS) {
      throw httpError(`totalChunks must be integer 1..${MAX_TOTAL_CHUNKS}`, 400);
    }
    if (!Number.isInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > MAX_CHUNK_BYTES) {
      throw httpError(`chunkSize must be <= ${MAX_CHUNK_BYTES} bytes`, 400);
    }

    await cleanupStaleUploads();

    const uploadId = crypto.randomUUID();
    const uploadDir = path.join(tmpUploadsDir, uploadId);
    await fs.mkdir(uploadDir, { recursive: true });
    await writeAtomic(
      path.join(uploadDir, "meta.json"),
      JSON.stringify(
        {
          uploadId,
          filename: cleanFilename,
          archiveKind,
          totalSize: sizeNum,
          totalChunks: chunksNum,
          chunkSize: chunkBytes,
          createdAt: new Date().toISOString(),
        },
        null,
        2
      ) + "\n"
    );

    return { uploadId, archiveKind, chunkSize: chunkBytes, totalChunks: chunksNum };
  }

  async function readUploadMeta(uploadId) {
    const cleanId = validateUploadId(uploadId);
    const uploadDir = path.join(tmpUploadsDir, cleanId);
    const metaPath = path.join(uploadDir, "meta.json");
    try {
      const raw = await fs.readFile(metaPath, "utf8");
      return { uploadId: cleanId, uploadDir, meta: JSON.parse(raw) };
    } catch (err) {
      if (err.code === "ENOENT") {
        throw httpError("Upload session not found or expired", 404);
      }
      throw err;
    }
  }

  async function saveWorldChunk({ uploadId, chunkIndex, stream }) {
    const { uploadDir, meta } = await readUploadMeta(uploadId);
    const idx = Number(chunkIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= meta.totalChunks) {
      throw httpError(`chunkIndex must be integer 0..${meta.totalChunks - 1}`, 400);
    }

    const tmpPart = path.join(uploadDir, `chunk-${idx}.part.tmp.${Date.now()}`);
    const finalPart = path.join(uploadDir, `chunk-${idx}.part`);
    try {
      const receivedBytes = await streamToFileWithLimit(stream, tmpPart, MAX_CHUNK_BYTES, "Chunk");
      await fs.rename(tmpPart, finalPart);
      return { uploadId: meta.uploadId, chunkIndex: idx, receivedBytes };
    } catch (err) {
      await fs.rm(tmpPart, { force: true }).catch(() => {});
      throw err;
    }
  }

  async function abortWorldUpload(uploadId) {
    const cleanId = validateUploadId(uploadId);
    if (installingIds.has(cleanId)) {
      throw httpError("This world is already being installed and can no longer be cancelled", 409);
    }
    await fs.rm(path.join(tmpUploadsDir, cleanId), { recursive: true, force: true });
    return { aborted: true, uploadId: cleanId };
  }

  async function assembleArchive(uploadDir, meta) {
    const ext = meta.archiveKind === "zip" ? ".zip" : ".tar.gz";
    const assembledPath = path.join(uploadDir, `assembled${ext}`);

    for (let i = 0; i < meta.totalChunks; i += 1) {
      const partPath = path.join(uploadDir, `chunk-${i}.part`);
      try {
        await fs.access(partPath);
      } catch {
        throw httpError(`Missing uploaded chunk #${i}`, 400);
      }
    }

    const outFh = await fs.open(assembledPath, "w");
    try {
      for (let i = 0; i < meta.totalChunks; i += 1) {
        const partPath = path.join(uploadDir, `chunk-${i}.part`);
        const inFh = await fs.open(partPath, "r");
        try {
          const buf = Buffer.allocUnsafe(1024 * 1024);
          while (true) {
            const { bytesRead } = await inFh.read(buf, 0, buf.length, null);
            if (bytesRead === 0) break;
            await outFh.write(buf, 0, bytesRead);
          }
        } finally {
          await inFh.close();
        }
        await fs.rm(partPath, { force: true });
      }
    } finally {
      await outFh.close();
    }

    return assembledPath;
  }

  async function completeWorldUpload(uploadId, actorUsername = "admin", { onStep = () => {} } = {}) {
    const { uploadDir, meta } = await readUploadMeta(uploadId);

    return backupService.runExclusive("world-upload", async () => {
      let stagingDir = null;
      const oldBackupDir = path.join(mcDataDir, `.world-old-${Date.now()}`);
      installingIds.add(meta.uploadId);

      try {
        onStep("Memeriksa arsip world");
        // 1. Assemble chunks & validate archive BEFORE touching mc-server or existing world
        const assembledPath = await assembleArchive(uploadDir, meta);
        const entries =
          meta.archiveKind === "zip"
            ? await listZipEntries(assembledPath)
            : await listTarGzEntries(assembledPath);
        const { worldRootPrefix } = inspectArchiveEntries(entries);

        // 2. Gracefully stop mc-server if online
        const summary = await dockerService.getServerSummary();
        if (summary.state !== "Offline") {
          onStep("Mematikan server");
          await dockerService.stopServer((cmd) => rconService.sendCommand(cmd));
          if (typeof rconService.disconnect === "function") {
            await rconService.disconnect().catch(() => {});
          }
        }

        // 3. Create 1 safety backup (pre-restore) if world exists
        let safetyBackup = null;
        const worldExists = await fs
          .access(worldDir)
          .then(() => true)
          .catch(() => false);
        if (worldExists) {
          const res = await backupService.createSafetyBackupInternal(actorUsername, onStep);
          safetyBackup = res.backup;
        }

        // 4. Extract into staging directory on the same mount (/mc-data)
        onStep("Memasang world baru");
        stagingDir = await fs.mkdtemp(path.join(mcDataDir, ".world-upload-tmp-"));
        await extractArchive(assembledPath, meta.archiveKind, stagingDir);
        await assertTreeSafeNoSymlinks(stagingDir);

        const extractedWorld = worldRootPrefix
          ? path.resolve(stagingDir, worldRootPrefix)
          : path.resolve(stagingDir);
        const resolvedStaging = path.resolve(stagingDir);
        if (
          extractedWorld !== resolvedStaging &&
          !extractedWorld.startsWith(resolvedStaging + path.sep)
        ) {
          throw httpError("Invalid extracted world root path", 400);
        }

        const levelDatStat = await fs.lstat(path.join(extractedWorld, "level.dat")).catch(() => null);
        if (!levelDatStat || !levelDatStat.isFile()) {
          throw httpError("Extracted world does not contain a valid level.dat file", 400);
        }

        await fs.rm(path.join(extractedWorld, "session.lock"), { force: true }).catch(() => {});

        // 5. Atomic swap into /mc-data/world
        if (worldExists) {
          await fs.rename(worldDir, oldBackupDir);
        }
        try {
          await fs.rename(extractedWorld, worldDir);
          if (extractedWorld === resolvedStaging) {
            stagingDir = null;
          }
        } catch (swapErr) {
          if (worldExists) {
            await fs.rename(oldBackupDir, worldDir).catch(() => {});
          }
          throw swapErr;
        }

        await fs.rm(oldBackupDir, { recursive: true, force: true }).catch(() => {});
        if (typeof mcDataService.invalidateWorldDiskUsage === "function") {
          mcDataService.invalidateWorldDiskUsage();
        }

        return {
          filename: meta.filename,
          worldRoot: worldRootPrefix || "(root)",
          safetyBackup,
        };
      } finally {
        if (stagingDir) {
          await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
        }
        await fs.rm(uploadDir, { recursive: true, force: true }).catch(() => {});
        installingIds.delete(meta.uploadId);
      }
    });
  }

  async function resetWorld({
    confirmText,
    levelSeed,
    actorUsername = "admin",
    onStep = () => {},
  }) {
    if (confirmText !== "RESET") {
      throw httpError('Confirmation text must be exact "RESET"', 400);
    }
    let cleanSeed;
    if (levelSeed !== undefined && levelSeed !== null) {
      if (typeof levelSeed !== "string") {
        throw httpError("levelSeed must be a string", 400);
      }
      cleanSeed = levelSeed.trim();
      if (cleanSeed.length > 100 || /[\r\n]/.test(cleanSeed)) {
        throw httpError("levelSeed must be 0-100 chars on a single line", 400);
      }
    }

    return backupService.runExclusive("world-reset", async () => {
      const summary = await dockerService.getServerSummary();
      if (summary.state !== "Offline") {
        onStep("Mematikan server");
        await dockerService.stopServer((cmd) => rconService.sendCommand(cmd));
        if (typeof rconService.disconnect === "function") {
          await rconService.disconnect().catch(() => {});
        }
      }

      let safetyBackup = null;
      const worldExists = await fs
        .access(worldDir)
        .then(() => true)
        .catch(() => false);
      if (worldExists) {
        const res = await backupService.createSafetyBackupInternal(actorUsername, onStep);
        safetyBackup = res.backup;
      }

      onStep("Menghapus world lama");
      await fs.rm(worldDir, { recursive: true, force: true });
      if (cleanSeed !== undefined) {
        await mcDataService.updateConfig({ "level-seed": cleanSeed });
      }
      if (typeof mcDataService.invalidateWorldDiskUsage === "function") {
        mcDataService.invalidateWorldDiskUsage();
      }

      return {
        reset: true,
        levelSeed: cleanSeed ?? null,
        safetyBackup,
      };
    });
  }

  async function listMods() {
    let entries = [];
    try {
      entries = await fs.readdir(modsDir, { withFileTypes: true });
    } catch (err) {
      if (err.code === "ENOENT") return [];
      throw err;
    }

    const mods = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".jar")) continue;
      const fullPath = path.join(modsDir, entry.name);
      const st = await fs.stat(fullPath);
      mods.push({
        name: entry.name,
        sizeBytes: st.size,
        updatedAt: st.mtime.toISOString(),
      });
    }
    mods.sort((a, b) => a.name.localeCompare(b.name));
    return mods;
  }

  async function uploadMod({ filename, stream }) {
    const cleanName = validateModFilename(filename);
    await fs.mkdir(modsDir, { recursive: true });
    const tmpPath = path.join(modsDir, `.upload-${Date.now()}-${cleanName}`);
    const destPath = path.join(modsDir, cleanName);

    try {
      const sizeBytes = await streamToFileWithLimit(stream, tmpPath, MAX_PLUGIN_BYTES, "Mod .jar");
      if (sizeBytes < 4) {
        throw httpError("Invalid .jar mod file (file too small)", 400);
      }
      const fh = await fs.open(tmpPath, "r");
      try {
        const magic = Buffer.allocUnsafe(4);
        await fh.read(magic, 0, 4, 0);
        if (magic[0] !== 0x50 || magic[1] !== 0x4b || magic[2] !== 0x03 || magic[3] !== 0x04) {
          throw httpError("Invalid .jar mod file (missing ZIP/JAR header)", 400);
        }
      } finally {
        await fh.close();
      }
      await fs.rename(tmpPath, destPath);
      const st = await fs.stat(destPath);
      const entry = {
        name: cleanName,
        sizeBytes: st.size,
        updatedAt: st.mtime.toISOString(),
      };
      return {
        mod: entry,
        plugin: entry,
        restartRequired: true,
      };
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  async function deleteMod(filename) {
    const cleanName = validateModFilename(filename);
    const target = path.join(modsDir, cleanName);
    try {
      await fs.unlink(target);
    } catch (err) {
      if (err.code === "ENOENT") {
        throw httpError(`Mod not found: ${cleanName}`, 404);
      }
      throw err;
    }
    return { deleted: cleanName, restartRequired: true };
  }

  async function listScopedConfigFiles() {
    const available = [];
    for (const rel of ALLOWED_SCOPED_CONFIG_FILES) {
      try {
        const { targetResolved } = await resolveScopedConfigPath(rel, { mustExist: true });
        const st = await fs.stat(targetResolved);
        available.push({
          path: rel,
          sizeBytes: st.size,
          updatedAt: st.mtime.toISOString(),
        });
      } catch {
        // Only list files that exist and pass safety checks
      }
    }
    return available;
  }

  async function readScopedConfigFile(relPath) {
    const { cleanRel, targetResolved } = await resolveScopedConfigPath(relPath, { mustExist: true });
    const st = await fs.stat(targetResolved);
    if (st.size > MAX_CONFIG_BYTES) {
      throw httpError("Config file exceeds 512 KB editor limit", 400);
    }
    const content = await fs.readFile(targetResolved, "utf8");
    return {
      path: cleanRel,
      content,
      sizeBytes: st.size,
      updatedAt: st.mtime.toISOString(),
    };
  }

  async function writeScopedConfigFile(relPath, content, { force = false } = {}) {
    if (typeof content !== "string") {
      throw httpError("Config content must be a string", 400);
    }
    if (Buffer.byteLength(content, "utf8") > MAX_CONFIG_BYTES) {
      throw httpError("Config content exceeds 512 KB editor limit", 400);
    }
    const { cleanRel, targetResolved } = await resolveScopedConfigPath(relPath, { mustExist: true });
    assertValidSyntax(cleanRel, content, force);
    await writeAtomic(targetResolved, content);
    const st = await fs.stat(targetResolved);
    return {
      ok: true,
      path: cleanRel,
      sizeBytes: st.size,
      updatedAt: st.mtime.toISOString(),
    };
  }

  return {
    initWorldUpload,
    saveWorldChunk,
    abortWorldUpload,
    completeWorldUpload,
    resetWorld,
    listMods,
    uploadMod,
    deleteMod,
    listPlugins: listMods,
    uploadPlugin: uploadMod,
    deletePlugin: deleteMod,
    listScopedConfigFiles,
    readScopedConfigFile,
    writeScopedConfigFile,
  };
}

module.exports = {
  ALLOWED_SCOPED_CONFIG_FILES,
  detectArchiveKind,
  extractArchive,
  assertTreeSafeNoSymlinks,
  streamToFileWithLimit,
  listZipEntries,
  listTarGzEntries,
  inspectArchiveEntries,
  createWorldFilesService,
};
