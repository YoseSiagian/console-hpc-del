"use strict";

const { spawn } = require("child_process");
const crypto = require("crypto");
const fsSync = require("fs");
const fs = require("fs/promises");
const path = require("path");
const { pipeline } = require("stream/promises");
const { promisify } = require("util");
const zlib = require("zlib");
const { assertValidSyntax } = require("./textValidation");
const {
  detectArchiveKind,
  listZipEntries,
  listTarGzEntries,
  extractArchive,
  assertTreeSafeNoSymlinks,
  streamToFileWithLimit,
} = require("./worldFilesService");

const gunzip = promisify(zlib.gunzip);

const TRASH_DIR = ".panel-trash";
const TMP_DIR = ".panel-tmp";
const RESERVED = new Set([TRASH_DIR, TMP_DIR]);
const WORLD_DIR = "world";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRASH_ID_RE = /^\d{13}-[0-9a-f]{8}$/;

const MAX_EDIT_BYTES = 2 * 1024 * 1024;
const MAX_CHUNK_BYTES = 25 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024 * 1024;
const MAX_SEARCH_RESULTS = 200;
const STALE_UPLOAD_MS = 6 * 60 * 60 * 1000;
const TRASH_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

function fail(message, statusCode = 400, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.details = { code };
  return err;
}

// Turns a user path into clean segments. Anything that could leave the server folder is refused.
function toSegments(relPath) {
  if (typeof relPath !== "string" || relPath.includes("\0")) throw fail("Invalid path");
  const segments = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
  if (segments.some((s) => s === "." || s === ".." || s.length > 255)) throw fail("Invalid path");
  if (RESERVED.has(segments[0])) throw fail("That folder is used by the panel", 403);
  return segments;
}

function createFileManagerService({ mcDataDir, dockerService, backupService, onChange = () => {} }) {
  const root = path.resolve(mcDataDir);
  const trashRoot = path.join(root, TRASH_DIR);
  const tmpRoot = path.join(root, TMP_DIR);

  // Resolves a path and refuses to walk through symbolic links.
  async function resolve(relPath) {
    const segments = toSegments(relPath);
    let current = root;
    for (const segment of segments) {
      current = path.join(current, segment);
      const st = await fs.lstat(current).catch((err) => {
        if (err.code === "ENOENT") return null;
        if (err.code === "ENOTDIR") throw fail("Part of that path is a file, not a folder");
        throw err;
      });
      if (!st) break;
      if (st.isSymbolicLink()) throw fail("Symbolic links are not supported", 403);
    }
    return { rel: segments.join("/"), abs: path.join(root, ...segments), segments };
  }

  async function resolveExisting(relPath) {
    const target = await resolve(relPath);
    const st = await fs.lstat(target.abs).catch(() => null);
    if (!st) throw fail(`Not found: ${target.rel || "/"}`, 404);
    return { ...target, st };
  }

  async function exists(abs) {
    return fs.lstat(abs).then(() => true, () => false);
  }

  // A running server keeps the world in memory, so outside edits would corrupt it or be lost.
  // Datapacks are the exception: they are only read on start and /reload.
  async function assertWritable(...targets) {
    for (const { segments } of targets) {
      if (segments.length === 0) throw fail("The main folder itself cannot be changed");
    }
    const touchesWorld = targets.some(
      ({ segments }) => segments[0] === WORLD_DIR && segments[1] !== "datapacks"
    );
    if (!touchesWorld) return;
    if (backupService.blocksServerStart?.()) {
      throw fail("A backup or world change is running. Try again when it is done.", 409);
    }
    const summary = await dockerService.getServerSummary();
    if (summary.state !== "Offline") {
      throw fail("Stop the server before changing world files.", 409, "SERVER_RUNNING");
    }
  }

  async function list(relPath) {
    const dir = await resolveExisting(relPath || "");
    if (!dir.st.isDirectory()) throw fail("That is not a folder");
    const entries = [];
    for (const entry of await fs.readdir(dir.abs, { withFileTypes: true })) {
      if (dir.segments.length === 0 && RESERVED.has(entry.name)) continue;
      const st = await fs.lstat(path.join(dir.abs, entry.name)).catch(() => null);
      if (!st) continue;
      entries.push({
        name: entry.name,
        type: st.isDirectory() ? "dir" : st.isFile() ? "file" : "other",
        size: st.isFile() ? st.size : null,
        modifiedAt: st.mtime.toISOString(),
      });
    }
    entries.sort(
      (a, b) =>
        (a.type === "dir" ? 0 : 1) - (b.type === "dir" ? 0 : 1) ||
        a.name.localeCompare(b.name, "en", { numeric: true, sensitivity: "base" })
    );
    return { path: dir.rel, entries };
  }

  async function search(relPath, query) {
    const needle = String(query || "").trim().toLowerCase();
    if (needle.length < 2) throw fail("Type at least 2 characters");
    const start = await resolveExisting(relPath || "");
    const results = [];
    const queue = [start.segments];
    while (queue.length > 0 && results.length < MAX_SEARCH_RESULTS) {
      const segments = queue.shift();
      const entries = await fs
        .readdir(path.join(root, ...segments), { withFileTypes: true })
        .catch(() => []);
      for (const entry of entries) {
        if (segments.length === 0 && RESERVED.has(entry.name)) continue;
        const next = [...segments, entry.name];
        if (entry.isDirectory()) queue.push(next);
        if (entry.name.toLowerCase().includes(needle) && results.length < MAX_SEARCH_RESULTS) {
          results.push({ path: next.join("/"), type: entry.isDirectory() ? "dir" : "file" });
        }
      }
    }
    return { results, truncated: results.length >= MAX_SEARCH_RESULTS };
  }

  const versionOf = (st) => `${Math.round(st.mtimeMs)}-${st.size}`;

  async function readText(relPath) {
    const file = await resolveExisting(relPath);
    if (!file.st.isFile()) throw fail("That is not a file");
    if (file.st.size > MAX_EDIT_BYTES) {
      throw fail("This file is too big to open here (2 MB limit). Download it instead.", 413);
    }
    let data = await fs.readFile(file.abs);
    const readOnly = file.rel.toLowerCase().endsWith(".gz");
    if (readOnly) {
      data = await gunzip(data, { maxOutputLength: MAX_EDIT_BYTES }).catch(() => {
        throw fail("This compressed file cannot be shown here. Download it instead.", 415);
      });
    }
    const content = data.toString("utf8");
    if (data.includes(0) || !Buffer.from(content, "utf8").equals(data)) {
      throw fail("This is not a text file, so it cannot be edited here.", 415);
    }
    return { path: file.rel, content, readOnly, version: versionOf(file.st) };
  }

  async function writeText(relPath, content, { version, force } = {}) {
    if (Buffer.byteLength(content) > MAX_EDIT_BYTES) throw fail("This file is over the 2 MB limit", 413);
    const file = await resolveExisting(relPath);
    if (!file.st.isFile()) throw fail("That is not a file");
    await assertWritable(file);
    if (version && version !== versionOf(file.st)) {
      throw fail("This file changed on the server after you opened it.", 409, "FILE_CHANGED");
    }
    assertValidSyntax(file.segments.at(-1), content, force);

    const tmp = path.join(path.dirname(file.abs), `.${crypto.randomUUID()}.tmp`);
    try {
      await fs.writeFile(tmp, content, { mode: file.st.mode & 0o777 });
      await fs.rename(tmp, file.abs);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    onChange(file.rel);
    return { path: file.rel, version: versionOf(await fs.lstat(file.abs)) };
  }

  async function assertFree(target) {
    if (await exists(target.abs)) throw fail(`${target.rel} already exists`, 409, "EXISTS");
  }

  async function createEntry(relPath, type) {
    const target = await resolve(relPath);
    await assertWritable(target);
    await assertFree(target);
    if (type === "dir") {
      await fs.mkdir(target.abs, { recursive: true });
    } else {
      await fs.mkdir(path.dirname(target.abs), { recursive: true });
      await fs.writeFile(target.abs, "", { flag: "wx" });
    }
    onChange(target.rel);
    return { path: target.rel };
  }

  async function resolveTransfers(items) {
    if (!Array.isArray(items) || items.length === 0 || items.length > 1000) throw fail("Nothing selected");
    const transfers = [];
    const destinations = new Set();
    for (const item of items) {
      const from = await resolveExisting(item?.from);
      const to = await resolve(item?.to);
      if (from.segments.length === 0 || to.segments.length === 0) {
        throw fail("The main folder itself cannot be changed");
      }
      if (to.abs === from.abs || to.abs.startsWith(from.abs + path.sep)) {
        throw fail(`${from.rel} cannot be placed inside itself`);
      }
      if (destinations.has(to.abs)) throw fail(`Two items would both become ${to.rel}`);
      destinations.add(to.abs);
      await assertFree(to);
      const parent = await fs.lstat(path.dirname(to.abs)).catch(() => null);
      if (!parent?.isDirectory()) throw fail("The destination folder does not exist", 404);
      transfers.push({ from, to });
    }
    return transfers;
  }

  async function move(items) {
    const transfers = await resolveTransfers(items);
    await assertWritable(...transfers.flatMap(({ from, to }) => [from, to]));
    for (const { from, to } of transfers) {
      await fs.rename(from.abs, to.abs);
      onChange(from.rel);
      onChange(to.rel);
    }
    return { moved: transfers.length };
  }

  async function copy(items) {
    const transfers = await resolveTransfers(items);
    await assertWritable(...transfers.map(({ to }) => to));
    for (const { from, to } of transfers) {
      try {
        await fs.cp(from.abs, to.abs, { recursive: true, errorOnExist: true, force: false });
      } catch (err) {
        await fs.rm(to.abs, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
      onChange(to.rel);
    }
    return { copied: transfers.length };
  }

  async function moveToTrash(target, actor) {
    const id = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const dir = path.join(trashRoot, id);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "meta.json"),
      JSON.stringify({ path: target.rel, deletedAt: new Date().toISOString(), deletedBy: actor })
    );
    try {
      await fs.rename(target.abs, path.join(dir, "item"));
    } catch (err) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
    return id;
  }

  async function remove(paths, actor) {
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > 1000) throw fail("Nothing selected");
    const targets = [];
    for (const p of paths) targets.push(await resolveExisting(p));
    await assertWritable(...targets);
    for (const target of targets) {
      await moveToTrash(target, actor);
      onChange(target.rel);
    }
    await removeExpiredTrash();
    return { deleted: targets.length };
  }

  async function listTrash() {
    const ids = await fs.readdir(trashRoot).catch(() => []);
    const items = [];
    for (const id of ids.filter((x) => TRASH_ID_RE.test(x)).sort().reverse()) {
      try {
        const meta = JSON.parse(await fs.readFile(path.join(trashRoot, id, "meta.json"), "utf8"));
        const st = await fs.lstat(path.join(trashRoot, id, "item"));
        items.push({
          id,
          path: String(meta.path),
          deletedAt: String(meta.deletedAt),
          deletedBy: String(meta.deletedBy),
          type: st.isDirectory() ? "dir" : "file",
          size: st.isFile() ? st.size : null,
        });
      } catch {
        // Skip an incomplete trash entry
      }
    }
    return { items };
  }

  async function removeExpiredTrash() {
    const ids = await fs.readdir(trashRoot).catch(() => []);
    for (const id of ids) {
      if (TRASH_ID_RE.test(id) && Date.now() - Number(id.slice(0, 13)) > TRASH_KEEP_MS) {
        await fs.rm(path.join(trashRoot, id), { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async function restoreFromTrash(id) {
    const item = (await listTrash()).items.find((x) => x.id === id);
    if (!item) throw fail("That item is no longer in the trash", 404);
    const target = await resolve(item.path);
    await assertWritable(target);
    await assertFree(target);
    await fs.mkdir(path.dirname(target.abs), { recursive: true });
    await fs.rename(path.join(trashRoot, id, "item"), target.abs);
    await fs.rm(path.join(trashRoot, id), { recursive: true, force: true });
    onChange(target.rel);
    return { path: target.rel };
  }

  // Without an id this empties the whole trash.
  async function purgeTrash(id) {
    if (id !== undefined && !TRASH_ID_RE.test(String(id))) throw fail("Invalid trash item");
    await fs.rm(id === undefined ? trashRoot : path.join(trashRoot, id), {
      recursive: true,
      force: true,
    });
    return { purged: true };
  }

  async function removeStaleUploads() {
    for (const name of await fs.readdir(tmpRoot).catch(() => [])) {
      const abs = path.join(tmpRoot, name);
      const st = await fs.stat(abs).catch(() => null);
      if (st && Date.now() - st.mtimeMs > STALE_UPLOAD_MS) {
        await fs.rm(abs, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  // Files arrive in order, in pieces small enough for Cloudflare. The last piece puts the file in place.
  async function uploadChunk({ path: relPath, uploadId, offset, size, overwrite, actor, stream }) {
    const total = Number(size);
    const start = Number(offset);
    if (!UUID_RE.test(String(uploadId))) throw fail("Invalid upload id");
    if (!Number.isSafeInteger(total) || total < 0 || total > MAX_UPLOAD_BYTES) {
      throw fail("Files can be at most 8 GiB", 413);
    }
    if (!Number.isSafeInteger(start) || start < 0 || start > total) throw fail("Invalid upload position");

    const target = await resolve(relPath);
    await assertWritable(target);
    const existing = await fs.lstat(target.abs).catch(() => null);
    if (existing?.isDirectory()) throw fail(`${target.rel} is already a folder`, 409);
    if (existing && !overwrite) throw fail(`${target.rel} already exists`, 409, "EXISTS");

    await fs.mkdir(tmpRoot, { recursive: true });
    const partial = path.join(tmpRoot, `${uploadId}.upload`);
    if (start === 0) {
      await removeStaleUploads();
      await fs.writeFile(partial, "");
    }
    const st = await fs.stat(partial).catch(() => null);
    if (!st || st.size < start) throw fail("The upload was interrupted. Start it again.", 409);
    // A retried piece replaces whatever part of it arrived the first time.
    if (st.size > start) await fs.truncate(partial, start);

    const piece = path.join(tmpRoot, `${uploadId}.piece`);
    let received;
    try {
      received = await streamToFileWithLimit(
        stream,
        piece,
        Math.min(MAX_CHUNK_BYTES, total - start),
        "Upload"
      );
      await pipeline(fsSync.createReadStream(piece), fsSync.createWriteStream(partial, { flags: "a" }));
    } finally {
      await fs.rm(piece, { force: true }).catch(() => {});
    }
    if (start + received < total) return { done: false, offset: start + received };

    await fs.mkdir(path.dirname(target.abs), { recursive: true });
    if (existing) await moveToTrash(target, actor);
    await fs.rename(partial, target.abs);
    onChange(target.rel);
    return { done: true, path: target.rel };
  }

  async function cancelUpload(uploadId) {
    if (!UUID_RE.test(String(uploadId))) throw fail("Invalid upload id");
    await fs.rm(path.join(tmpRoot, `${uploadId}.upload`), { force: true });
    return { cancelled: true };
  }

  // Extracts next to the archive, into a new folder named after it.
  async function extract(relPath, { onStep = () => {} } = {}) {
    const archive = await resolveExisting(relPath);
    const name = archive.segments.at(-1);
    const kind = detectArchiveKind(name);
    if (!archive.st.isFile() || !kind) throw fail("Only .zip, .tar.gz and .tgz files can be extracted");
    const folder = name.replace(/\.(zip|tar\.gz|tgz)$/i, "") || "extracted";
    const target = await resolve([...archive.segments.slice(0, -1), folder].join("/"));
    await assertWritable(target);
    await assertFree(target);

    onStep("Memeriksa arsip");
    const entries =
      kind === "zip" ? await listZipEntries(archive.abs) : await listTarGzEntries(archive.abs);
    for (const { name: entry, isSymlink } of entries) {
      const clean = entry.replace(/\\/g, "/");
      if (isSymlink || clean.startsWith("/") || /^[A-Za-z]:/.test(clean) || clean.split("/").includes("..")) {
        throw fail(`The archive contains an unsafe entry: ${entry}`);
      }
    }

    onStep("Mengekstrak");
    await fs.mkdir(tmpRoot, { recursive: true });
    const staging = await fs.mkdtemp(path.join(tmpRoot, "extract-"));
    try {
      await extractArchive(archive.abs, kind, staging);
      await assertTreeSafeNoSymlinks(staging);
      await fs.rename(staging, target.abs);
    } finally {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
    onChange(target.rel);
    return { path: target.rel };
  }

  // Files download as they are, folders as a .tar.gz made on the fly.
  async function openDownload(relPath) {
    const target = await resolveExisting(relPath);
    const name = target.segments.at(-1) || "minecraft-server";
    if (target.st.isFile()) return { kind: "file", abs: target.abs, name };
    if (!target.st.isDirectory()) throw fail("That cannot be downloaded");
    const isRoot = target.segments.length === 0;
    const items = isRoot
      ? (await fs.readdir(root)).filter((entry) => !RESERVED.has(entry))
      : [name];
    const args = ["-czf", "-", "-C", isRoot ? root : path.dirname(target.abs)];
    args.push(...items.map((entry) => `./${entry}`));
    return {
      kind: "dir",
      name: `${name}.tar.gz`,
      start: () => spawn("tar", args, { stdio: ["ignore", "pipe", "ignore"] }),
    };
  }

  return {
    list,
    search,
    readText,
    writeText,
    createEntry,
    move,
    copy,
    remove,
    listTrash,
    restoreFromTrash,
    purgeTrash,
    uploadChunk,
    cancelUpload,
    extract,
    openDownload,
  };
}

module.exports = { MAX_EDIT_BYTES, createFileManagerService };
