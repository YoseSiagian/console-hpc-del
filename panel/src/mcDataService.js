"use strict";

const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");

const USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;

const ALLOWED_CONFIG_KEYS = {
  // World & Performa
  "view-distance": {
    type: "int",
    min: 2,
    max: 32,
    default: "8",
  },
  "simulation-distance": {
    type: "int",
    min: 2,
    max: 32,
    default: "6",
  },
  "level-seed": {
    type: "string",
    default: "",
    validate(val) {
      if (typeof val !== "string") return "level-seed must be a string";
      const clean = val.trim();
      if (clean.length > 100 || /[\r\n]/.test(clean)) {
        return "level-seed must be 0-100 chars on a single line";
      }
      return null;
    },
    normalize(val) {
      return val.trim();
    },
  },
  "level-type": {
    type: "enum",
    options: ["minecraft:normal", "minecraft:flat", "minecraft:amplified", "minecraft:large_biomes"],
    default: "minecraft:normal",
    escapeColons: true,
  },
  "allow-nether": {
    type: "bool",
    default: "true",
  },
  "spawn-protection": {
    type: "int",
    min: 0,
    max: 256,
    default: "16",
  },

  // Gameplay & Dunia
  difficulty: {
    type: "enum",
    options: ["peaceful", "easy", "normal", "hard"],
    default: "easy",
  },
  gamemode: {
    type: "enum",
    options: ["survival", "creative", "adventure", "spectator"],
    default: "survival",
  },
  "force-gamemode": {
    type: "bool",
    default: "false",
  },
  hardcore: {
    type: "bool",
    default: "false",
  },
  pvp: {
    type: "bool",
    default: "true",
  },
  "allow-flight": {
    type: "bool",
    default: "false",
  },
  "spawn-monsters": {
    type: "bool",
    default: "true",
  },
  "spawn-animals": {
    type: "bool",
    default: "true",
  },
  "spawn-npcs": {
    type: "bool",
    default: "true",
  },
  "enable-command-block": {
    type: "bool",
    default: "false",
  },
  "max-players": {
    type: "int",
    min: 1,
    max: 100,
    default: "10",
  },
  motd: {
    type: "string",
    default: "Server Minecraft Purpur 26.3",
    validate(val) {
      if (typeof val !== "string") return "motd must be a string";
      const clean = val.trim();
      if (!clean || clean.length > 120 || /[\r\n]/.test(clean)) {
        return "motd must be 1-120 chars on a single line";
      }
      return null;
    },
    normalize(val) {
      return val.trim();
    },
  },

  // Akses
  "white-list": {
    type: "bool",
    default: "false",
  },
  "enforce-whitelist": {
    type: "bool",
    default: "false",
  },
};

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

  async function readConfig() {
    const values = {};
    for (const [k, spec] of Object.entries(ALLOWED_CONFIG_KEYS)) {
      if (spec.default !== undefined) {
        values[k] = spec.default;
      }
    }

    let raw = "";
    try {
      raw = await fs.readFile(propsPath, "utf8");
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      return values;
    }

    for (const line of raw.split(/\r?\n/)) {
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      const k = line.slice(0, eq).trim();
      let v = line.slice(eq + 1);
      const spec = ALLOWED_CONFIG_KEYS[k];
      if (spec) {
        if (spec.escapeColons) {
          v = v.replace(/\\:/g, ":");
        }
        values[k] = v;
      }
    }
    return values;
  }

  async function updateConfig(updates) {
    if (!updates || typeof updates !== "object") {
      const err = new Error("Invalid config payload");
      err.statusCode = 400;
      throw err;
    }
    const normalized = {};
    const serialized = {};
    for (const [key, rawVal] of Object.entries(updates)) {
      const spec = ALLOWED_CONFIG_KEYS[key];
      if (!spec) {
        const err = new Error(`Unsupported config key: ${key}`);
        err.statusCode = 400;
        throw err;
      }
      if (spec.type === "string") {
        const msg = spec.validate(rawVal);
        if (msg) {
          const err = new Error(msg);
          err.statusCode = 400;
          throw err;
        }
        normalized[key] = spec.normalize(rawVal);
      } else if (spec.type === "enum") {
        let v = String(rawVal || "").trim().toLowerCase();
        if (spec.escapeColons) {
          v = v.replace(/\\:/g, ":");
        }
        if (!spec.options.includes(v)) {
          const err = new Error(`${key} must be one of: ${spec.options.join(", ")}`);
          err.statusCode = 400;
          throw err;
        }
        normalized[key] = v;
      } else if (spec.type === "bool") {
        if (rawVal === true || rawVal === "true") {
          normalized[key] = "true";
        } else if (rawVal === false || rawVal === "false") {
          normalized[key] = "false";
        } else {
          const err = new Error(`${key} must be true or false`);
          err.statusCode = 400;
          throw err;
        }
      } else if (spec.type === "int") {
        const num = Number(rawVal);
        if (!Number.isInteger(num) || num < spec.min || num > spec.max) {
          const err = new Error(`${key} must be an integer between ${spec.min} and ${spec.max}`);
          err.statusCode = 400;
          throw err;
        }
        normalized[key] = String(num);
      }
      serialized[key] = spec.escapeColons
        ? normalized[key].replace(/:/g, "\\:")
        : normalized[key];
    }

    let raw = "";
    try {
      raw = await fs.readFile(propsPath, "utf8");
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }

    const seen = new Set();
    const outLines = raw
      ? raw.split(/\r?\n/).map((line) => {
          if (!line || line.startsWith("#")) return line;
          const eq = line.indexOf("=");
          if (eq === -1) return line;
          const k = line.slice(0, eq).trim();
          if (Object.prototype.hasOwnProperty.call(serialized, k)) {
            seen.add(k);
            return `${k}=${serialized[k]}`;
          }
          return line;
        })
      : [];

    for (const [k, v] of Object.entries(serialized)) {
      if (!seen.has(k)) {
        outLines.push(`${k}=${v}`);
      }
    }
    const finalContent = outLines.join("\n").replace(/\n*$/, "\n");
    await writeAtomic(propsPath, finalContent);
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
    readConfig,
    updateConfig,
    getWhitelistEnabled,
    getWorldDiskUsage,
    invalidateWorldDiskUsage,
  };
}

module.exports = {
  ALLOWED_CONFIG_KEYS,
  validateUsername,
  offlinePlayerUuid,
  writeAtomic,
  createMcDataService,
};
