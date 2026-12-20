"use strict";

const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");
const { PROPERTIES } = require("./settingsCatalog");

const USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;

const PROPERTY_SPECS = new Map(PROPERTIES.map((spec) => [spec.key, spec]));

function configError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function unescapeProperty(value) {
  return value.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, c) => {
    if (c.length === 5) return String.fromCharCode(parseInt(c.slice(1), 16));
    return { n: "\n", r: "\r", t: "\t", f: "\f" }[c] ?? c;
  });
}

function escapeProperty(value) {
  return value
    .replace(/[\\:=#!]/g, "\\$&")
    .replace(/\n/g, "\\n")
    .replace(/^ /, "\\ ")
    .replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function normalizeProperty(spec, rawValue) {
  const value = String(rawValue ?? "").replace(/\r\n?/g, "\n").trim();
  if (spec.type === "bool") {
    if (value !== "true" && value !== "false") throw configError(`${spec.key} must be true or false`);
  } else if (spec.type === "enum") {
    if (!spec.options.includes(value)) {
      throw configError(`${spec.key} must be one of: ${spec.options.join(", ")}`);
    }
  } else if (spec.type === "int") {
    const num = Number(value);
    if (value === "" || !Number.isInteger(num) || num < spec.min || num > spec.max) {
      throw configError(`${spec.key} must be a whole number from ${spec.min} to ${spec.max}`);
    }
    return String(num);
  } else {
    const maxLines = spec.maxLines || 1;
    if (value.length > spec.maxLength || value.split("\n").length > maxLines) {
      throw configError(`${spec.key} can have at most ${spec.maxLength} characters on ${maxLines} line(s)`);
    }
    if (spec.required && !value) throw configError(`${spec.key} cannot be empty`);
  }
  return value;
}

function validateUsername(name) {
  if (typeof name !== "string" || !USERNAME_RE.test(name.trim())) {
    const err = new Error("Invalid Minecraft username (3-16 chars: letters, digits, underscore)");
    err.statusCode = 400;
    throw err;
  }
  return name.trim();
}

function offlinePlayerUuid(username) {
  const hash = crypto.createHash("md5").update(`OfflinePlayer:${username}`, "utf8").digest();
  hash[6] = (hash[6] & 0x0f) | 0x30;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function readJsonArray(filePath) {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (err.code === "ENOENT") {
      return [];
    }
    throw err;
  }
}

async function writeAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`
  );
  await fs.writeFile(tmpPath, content, "utf8");
  await fs.rename(tmpPath, filePath);
}

async function dirSizeBytes(targetPath) {
  let total = 0;
  let entries;
  try {
    entries = await fs.readdir(targetPath, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return 0;
    throw err;
  }
  for (const entry of entries) {
    const full = path.join(targetPath, entry.name);
    if (entry.isDirectory()) {
      total += await dirSizeBytes(full);
    } else if (entry.isFile()) {
      try {
        const st = await fs.stat(full);
        total += st.size;
      } catch {
        // Ignore transient missing file
      }
    }
  }
  return total;
}

function createMcDataService(dataDir = "/mc-data") {
  const whitelistPath = path.join(dataDir, "whitelist.json");
  const opsPath = path.join(dataDir, "ops.json");
  const bannedPlayersPath = path.join(dataDir, "banned-players.json");
  const propsPath = path.join(dataDir, "server.properties");
  const worldDir = path.join(dataDir, "world");

  let cachedWorldSize = null;
  let cachedWorldAt = 0;
  let cachedWhitelist = null;
  let cachedWhitelistAt = 0;

  async function readWhitelist() {
    return readJsonArray(whitelistPath);
  }

  async function addWhitelistOffline(rawName) {
    const name = validateUsername(rawName);
    const list = await readWhitelist();
    if (list.some((p) => String(p.name || "").toLowerCase() === name.toLowerCase())) {
      return { list, added: false, name };
    }
    list.push({ uuid: offlinePlayerUuid(name), name });
    await writeAtomic(whitelistPath, JSON.stringify(list, null, 2) + "\n");
    return { list, added: true, name };
  }

  async function removeWhitelistOffline(rawName) {
    const name = validateUsername(rawName);
    const list = await readWhitelist();
    const filtered = list.filter(
      (p) => String(p.name || "").toLowerCase() !== name.toLowerCase()
    );
    const removed = filtered.length !== list.length;
    if (removed) {
      await writeAtomic(whitelistPath, JSON.stringify(filtered, null, 2) + "\n");
    }
    return { list: filtered, removed, name };
  }

  async function readOps() {
    return readJsonArray(opsPath);
  }

  async function addOpOffline(rawName) {
    const name = validateUsername(rawName);
    const list = await readOps();
    if (list.some((p) => String(p.name || "").toLowerCase() === name.toLowerCase())) {
      return { list, added: false, name };
    }
    list.push({
      uuid: offlinePlayerUuid(name),
      name,
      level: 4,
      bypassesPlayerLimit: false,
    });
    await writeAtomic(opsPath, JSON.stringify(list, null, 2) + "\n");
    return { list, added: true, name };
  }

  async function removeOpOffline(rawName) {
    const name = validateUsername(rawName);
    const list = await readOps();
    const filtered = list.filter(
      (p) => String(p.name || "").toLowerCase() !== name.toLowerCase()
    );
    const removed = filtered.length !== list.length;
    if (removed) {
      await writeAtomic(opsPath, JSON.stringify(filtered, null, 2) + "\n");
    }
    return { list: filtered, removed, name };
  }

  async function readBannedPlayers() {
    return readJsonArray(bannedPlayersPath);
  }

  async function banPlayerOffline(rawName, rawReason = "Banned by admin") {
    const name = validateUsername(rawName);
    const reason =
      String(rawReason || "Banned by admin")
        .replace(/[\r\n]/g, " ")
        .trim()
        .slice(0, 150) || "Banned by admin";
    const list = await readBannedPlayers();
    if (list.some((p) => String(p.name || "").toLowerCase() === name.toLowerCase())) {
      return { list, added: false, name };
    }
    list.push({
      uuid: offlinePlayerUuid(name),
      name,
      created: new Date().toISOString(),
      source: "mc-panel",
      expires: "forever",
      reason,
    });
    await writeAtomic(bannedPlayersPath, JSON.stringify(list, null, 2) + "\n");
    return { list, added: true, name };
  }

  async function pardonPlayerOffline(rawName) {
    const name = validateUsername(rawName);
    const list = await readBannedPlayers();
    const filtered = list.filter(
      (p) => String(p.name || "").toLowerCase() !== name.toLowerCase()
    );
    const removed = filtered.length !== list.length;
    if (removed) {
      await writeAtomic(bannedPlayersPath, JSON.stringify(filtered, null, 2) + "\n");
    }
    return { list: filtered, removed, name };
  }

  async function readRawProperties() {
    return fs.readFile(propsPath, "utf8").catch((err) => {
      if (err.code === "ENOENT") return "";
      throw err;
    });
  }

  async function readConfig() {
    const values = {};
    for (const spec of PROPERTIES) values[spec.key] = spec.default;
    for (const line of (await readRawProperties()).split(/\r?\n/)) {
      const eq = line.indexOf("=");
      if (eq === -1 || line.startsWith("#")) continue;
      const key = line.slice(0, eq).trim();
      if (PROPERTY_SPECS.has(key)) values[key] = unescapeProperty(line.slice(eq + 1));
    }
    return values;
  }

  function normalizeUpdates(updates) {
    if (!updates || typeof updates !== "object") throw configError("Invalid config payload");
    return Object.entries(updates).map(([key, rawValue]) => {
      const spec = PROPERTY_SPECS.get(key);
      if (!spec) throw configError(`Unsupported config key: ${key}`);
      return [key, normalizeProperty(spec, rawValue)];
    });
  }

  // Returns only the settings that really differ from the file.
  async function findConfigChanges(updates) {
    const current = await readConfig();
    return Object.fromEntries(
      normalizeUpdates(updates).filter(([key, value]) => value !== current[key])
    );
  }

  // `raw` lets a caller base the result on an earlier copy of the file.
  async function updateConfig(updates, { raw } = {}) {
    const pending = new Map(normalizeUpdates(updates));
    const lines = (raw ?? (await readRawProperties())).replace(/\s*$/, "").split(/\r?\n/);
    const out = lines.map((line) => {
      const eq = line.indexOf("=");
      const key = eq === -1 || line.startsWith("#") ? null : line.slice(0, eq).trim();
      if (!pending.has(key)) return line;
      const value = pending.get(key);
      pending.delete(key);
      return `${key}=${escapeProperty(value)}`;
    });
    for (const [key, value] of pending) out.push(`${key}=${escapeProperty(value)}`);
    await writeAtomic(propsPath, `${out.join("\n").trimStart()}\n`);
    cachedWhitelist = null;
    cachedWhitelistAt = 0;
    return readConfig();
  }

  async function getWhitelistEnabled() {
    const now = Date.now();
    if (cachedWhitelist !== null && now - cachedWhitelistAt < 3000) {
      return cachedWhitelist;
    }
    let enabled = false;
    try {
      const raw = await fs.readFile(propsPath, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        if (!line || line.startsWith("#")) continue;
        const eq = line.indexOf("=");
        if (eq === -1) continue;
        if (line.slice(0, eq).trim() === "white-list") {
          enabled = line.slice(eq + 1).trim().toLowerCase() === "true";
          break;
        }
      }
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    cachedWhitelist = enabled;
    cachedWhitelistAt = now;
    return enabled;
  }

  async function getWorldDiskUsage() {
    const now = Date.now();
    if (cachedWorldSize !== null && now - cachedWorldAt < 30_000) {
      return cachedWorldSize;
    }
    const bytes = await dirSizeBytes(worldDir);
    cachedWorldSize = bytes;
    cachedWorldAt = now;
    return bytes;
  }

  function invalidateWorldDiskUsage() {
    cachedWorldSize = null;
    cachedWorldAt = 0;
  }

  return {
    validateUsername,
    offlinePlayerUuid,
    readWhitelist,
    addWhitelistOffline,
    removeWhitelistOffline,
    readOps,
    addOpOffline,
    removeOpOffline,
    readBannedPlayers,
    banPlayerOffline,
    pardonPlayerOffline,
    readRawProperties,
    readConfig,
    findConfigChanges,
    updateConfig,
    getWhitelistEnabled,
    getWorldDiskUsage,
    invalidateWorldDiskUsage,
  };
}

module.exports = {
  validateUsername,
  offlinePlayerUuid,
  writeAtomic,
  createMcDataService,
};
