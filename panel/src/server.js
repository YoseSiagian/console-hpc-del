"use strict";

const fsSync = require("fs");
const fs = require("fs/promises");
const http = require("http");
const path = require("path");
const express = require("express");
const Docker = require("dockerode");
const { WebSocketServer } = require("ws");

const { createPanelDb, ALL_PERMISSIONS, PERMISSION_PRESETS } = require("./db");
const { createAuth, createProxyTrust, hashPassword } = require("./auth");
const { createDockerService } = require("./dockerService");
const { createRconService } = require("./rconService");
const { createSlpService } = require("./slpService");
const { createMcDataService } = require("./mcDataService");
const { createBackupService } = require("./backupService");
const { createJobService } = require("./jobService");
const { createWorldFilesService } = require("./worldFilesService");
const { MAX_EDIT_BYTES, createFileManagerService } = require("./fileManagerService");
const { GROUPS, PROPERTIES, GAMERULES } = require("./settingsCatalog");

const PANEL_USERNAME_RE = /^[A-Za-z0-9_.-]{3,32}$/;
const VALID_GAMEMODES = new Set(["survival", "creative", "adventure", "spectator"]);
const MODPACK_VERSION = "Minecraft 1.21.1 · NeoForge 21.1.268";
const MODPACK_VOICE_PORT = 24454;

const ALLOWED_MODPACK_FILES = new Set([
  "HTTYD-Core-Required.zip",
  "HTTYD-Visuals-QoL-Optional.zip",
  "HTTYD-Voxy-Addon-Optional.zip",
]);

const DEFAULT_MODPACK_PACKS = [
  {
    id: "core",
    filename: "HTTYD-Core-Required.zip",
    name: "HTTYD Core Pack",
    badge: "Required",
    required: true,
    description: "Core NeoForge 1.21.1 mods required to join the server (dragons, worldgen, combat, voice chat, optimizations).",
    modCount: null,
    sha256: null,
  },
  {
    id: "visuals",
    filename: "HTTYD-Visuals-QoL-Optional.zip",
    name: "Visuals, QoL & Music",
    badge: "Optional",
    required: false,
    description: "Optional client-side visuals, ambient sounds, music, minimap, and quality-of-life extras.",
    modCount: null,
    sha256: null,
  },
  {
    id: "voxy",
    filename: "HTTYD-Voxy-Addon-Optional.zip",
    name: "Voxy Distant Terrain",
    badge: "Optional — GPU",
    required: false,
    description: "Optional ultra-long LOD terrain addon. Recommended only for dedicated GPUs.",
    modCount: null,
    sha256: null,
  },
];

function findGameruleSpec(name) {
  const key = String(name || "").trim().toLowerCase().replace(/^minecraft:/, "");
  return GAMERULES.find((r) => r.key.toLowerCase() === key) || null;
}

// Returns null when the server did not answer with a value of the expected kind.
function parseGameruleResponse(output, spec) {
  // Purpur 26.3 says "... is currently set to true"; older versions add a colon.
  const value = String(output || "").match(/\bset to:?\s+(\S+)/i)?.[1];
  const valid = spec.type === "bool" ? /^(true|false)$/ : /^-?\d+$/;
  return value && valid.test(value) ? value : null;
}

const GAMERULE_CACHE_MS = 30_000;

function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function createApp(deps = {}) {
  const mcDataDir = deps.mcDataDir || process.env.MC_DATA_DIR || "/mc-data";
  const panelDataDir = deps.panelDataDir || process.env.PANEL_DATA_DIR || "/panel-data";
  const backupsDir = deps.backupsDir || process.env.BACKUPS_DIR || "/backups";
  const downloadsDir = deps.downloadsDir || process.env.DOWNLOADS_DIR || "/downloads";

  const db = deps.db || createPanelDb(panelDataDir);
  if (!deps.skipSeed) {
    db.seedAdminIfMissing(process.env.PANEL_USER || "admin", process.env.PANEL_PASSWORD_HASH || "");
  }

  const isTrustedProxy = createProxyTrust(process.env.PANEL_TRUSTED_PROXIES);
  const auth =
    deps.auth ||
    createAuth({
      db,
      sessionSecret: process.env.PANEL_SESSION_SECRET,
      isTrustedProxy,
    });

  const dockerService =
    deps.dockerService ||
    createDockerService(new Docker({ socketPath: process.env.DOCKER_SOCKET || "/var/run/docker.sock" }));

  const rconService =
    deps.rconService ||
    createRconService({
      host: process.env.RCON_HOST || "mc-server",
      port: Number(process.env.RCON_PORT || 25575),
      password: process.env.RCON_PASSWORD || "",
    });

  const slpService =
    deps.slpService ||
    createSlpService({
      host: process.env.MC_SLP_HOST || "172.28.0.3",
      port: Number(process.env.MC_SLP_PORT || 25565),
    });

  const mcDataService = deps.mcDataService || createMcDataService(mcDataDir);
  const backupService =
    deps.backupService ||
    createBackupService({
      db,
      dockerService,
      rconService,
      mcDataDir,
      backupsDir,
    });

  const worldFilesService =
    deps.worldFilesService ||
    createWorldFilesService({
      mcDataDir,
      panelDataDir,
      dockerService,
      rconService,
      mcDataService,
      backupService,
    });

  // Remembers edits that a running server only picks up after a restart.
  let restartNeededSince = 0;
  const markRestartNeeded = () => {
    restartNeededSince = Date.now();
  };
  const needsRestart = (server) =>
    server.state !== "Offline" && restartNeededSince > (Date.parse(server.startedAt) || 0);

  const fileManager = createFileManagerService({
    mcDataDir,
    dockerService,
    backupService,
    onChange: (rel) => {
      if (/^(mods|plugins|config)\/|^[^/]+\.(yml|toml|jar|properties)$/.test(rel)) markRestartNeeded();
    },
  });

  const jobService = deps.jobService || createJobService();

  // With ?background=1 the response returns at once and the browser follows the job,
  // so a proxy timeout cannot interrupt a long backup, restore or world change.
  async function runLongTask(req, res, type, work) {
    if (req.query.background !== "1") {
      const result = await work(() => {});
      return res.json({ ok: true, ...result });
    }
    if (jobService.getCurrent() || backupService.isBusy()) {
      return res.status(409).json({ error: "Another backup or world operation is still running" });
    }
    return res.status(202).json({ ok: true, job: jobService.start(type, req.user.username, work) });
  }

  function assertServerMayStart() {
    if (backupService.blocksServerStart?.() || jobService.getCurrent()) {
      const err = new Error("A backup or world change is still running. Start the server when it is done.");
      err.statusCode = 409;
      throw err;
    }
  }

  const requireConfigOrConsole =
    typeof auth.requireAnyPermission === "function"
      ? auth.requireAnyPermission(["config_edit", "console_send"])
      : auth.requirePermission("config_edit");

  const requireJobs = auth.requireAnyPermission(["backup_manage", "files_manage"]);

  const app = express();
  app.set("trust proxy", isTrustedProxy);
  app.disable("x-powered-by");
  app.use(express.json({ limit: "512kb" }));

  app.get("/api/health", (req, res) => {
    res.json({ ok: true });
  });

  // Public modpack metadata & downloads (no auth required, no secrets exposed)
  app.get(
    "/api/modpack",
    asyncRoute(async (req, res) => {
      const publicAddress = process.env.MC_PUBLIC_ADDRESS || "mc.ifs21009.fun";
      const lanAddress = process.env.MC_LAN_ADDRESS || "172.22.44.36:25565";
      const manifestMap = new Map();

      let version = MODPACK_VERSION;
      let voicePort = MODPACK_VOICE_PORT;
      try {
        const manifestPath = path.join(downloadsDir, "modpack-manifest.json");
        const raw = await fs.readFile(manifestPath, "utf8");
        const parsed = JSON.parse(raw);
        if (typeof parsed?.version === "string" && parsed.version.trim()) {
          version = parsed.version.trim().slice(0, 80);
        }
        if (Number.isInteger(Number(parsed?.voicePort)) && Number(parsed.voicePort) > 0) {
          voicePort = Number(parsed.voicePort);
        }
        const entries = Array.isArray(parsed?.packs) ? parsed.packs : [];
        for (const entry of entries) {
          if (entry && typeof entry.filename === "string" && ALLOWED_MODPACK_FILES.has(entry.filename)) {
            manifestMap.set(entry.filename, entry);
          }
        }
      } catch {
        // Manifest optional; fall back to defaults and live file stats
      }

      const baseDir = path.resolve(downloadsDir);
      const packs = [];
      for (const fallback of DEFAULT_MODPACK_PACKS) {
        const meta = manifestMap.get(fallback.filename) || {};
        const filePath = path.resolve(baseDir, fallback.filename);
        let available = false;
        let sizeBytes = 0;
        if (filePath.startsWith(baseDir + path.sep)) {
          try {
            const st = await fs.lstat(filePath);
            if (!st.isSymbolicLink() && st.isFile()) {
              available = true;
              sizeBytes = st.size;
            }
          } catch {
            available = false;
          }
        }

        const modCountRaw = meta.modCount ?? meta.modsCount ?? meta.count;
        const modCount = Number.isInteger(Number(modCountRaw)) && Number(modCountRaw) >= 0
          ? Number(modCountRaw)
          : fallback.modCount;
        const sha256 = typeof meta.sha256 === "string" && /^[0-9a-f]{64}$/i.test(meta.sha256.trim())
          ? meta.sha256.trim().toLowerCase()
          : fallback.sha256;

        packs.push({
          id: typeof meta.id === "string" && meta.id.trim() ? meta.id.trim().slice(0, 32) : fallback.id,
          filename: fallback.filename,
          name: typeof meta.name === "string" && meta.name.trim() ? meta.name.trim().slice(0, 80) : fallback.name,
          badge: typeof meta.badge === "string" && meta.badge.trim() ? meta.badge.trim().slice(0, 40) : fallback.badge,
          required: typeof meta.required === "boolean" ? meta.required : fallback.required,
          description:
            typeof meta.description === "string" && meta.description.trim()
              ? meta.description.trim().slice(0, 240)
              : fallback.description,
          modCount,
          sha256,
          available,
          sizeBytes,
          url: `/downloads/${fallback.filename}`,
        });
      }

      res.setHeader("Cache-Control", "no-cache");
      res.json({
        version,
        serverAddress: publicAddress,
        lanAddress,
        voicePort,
        packs,
      });
    })
  );

  app.get("/downloads/:filename", (req, res) => {
    const filename = req.params.filename;
    if (!ALLOWED_MODPACK_FILES.has(filename)) {
      return res.status(404).json({ error: "File not found" });
    }
    const baseDir = path.resolve(downloadsDir);
    const filePath = path.resolve(baseDir, filename);
    if (!filePath.startsWith(baseDir + path.sep)) {
      return res.status(404).json({ error: "File not found" });
    }

    let st;
    try {
      st = fsSync.lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return res.status(404).json({ error: "File not found" });
      }
    } catch {
      return res.status(404).json({ error: "File not found" });
    }

    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Content-Length", String(st.size));
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("X-Content-Type-Options", "nosniff");

    if (req.method === "HEAD") {
      return res.end();
    }

    const stream = fsSync.createReadStream(filePath);
    stream.on("error", () => {
      if (!res.headersSent) res.status(500).end();
      else res.destroy();
    });
    res.on("close", () => stream.destroy());
    return stream.pipe(res);
  });

  app.post("/api/auth/login", auth.handleLogin);
  app.post("/api/auth/logout", auth.handleLogout);
  app.get("/api/auth/me", auth.handleMe);
  app.post("/api/auth/change-password", auth.requireAuth, auth.handleChangePassword);

  app.get(
    "/api/status",
    auth.requireAuth,
    auth.requirePermission("view_dashboard"),
    asyncRoute(async (req, res) => {
      const [server, taLock, worldSizeBytes, whitelistEnabled] = await Promise.all([
        dockerService.getServerSummary(),
        dockerService.getTaLockStatus(),
        mcDataService.getWorldDiskUsage(),
        typeof mcDataService.getWhitelistEnabled === "function"
          ? mcDataService.getWhitelistEnabled()
          : Promise.resolve(false),
      ]);

      let players = { online: 0, max: 0, players: [] };
      if (server.state === "Running") {
        try {
          players = await slpService.ping();
        } catch {
          // SLP may still be warming up
        }
      } else if (
        server.state === "Offline" &&
        typeof rconService.isConnected === "function" &&
        rconService.isConnected() &&
        typeof rconService.disconnect === "function"
      ) {
        await rconService.disconnect().catch(() => {});
      }

      const tps =
        server.state === "Running" && typeof rconService.getCachedTps === "function"
          ? rconService.getCachedTps()
          : null;

      let ops;
      if (
        (req.user.role === "admin" || req.user.permissions.includes("players_manage")) &&
        typeof mcDataService.readOps === "function"
      ) {
        try {
          const opsRows = await mcDataService.readOps();
          ops = opsRows.map((o) => o.name);
        } catch {
          ops = [];
        }
      }

      const publicAddress = process.env.MC_PUBLIC_ADDRESS || "mc.ifs21009.fun";
      const lanAddress = process.env.MC_LAN_ADDRESS || "172.22.44.36:25565";

      res.json({
        server,
        taLock,
        restartNeeded: needsRestart(server),
        players,
        tps,
        whitelistEnabled,
        ...(ops !== undefined ? { ops } : {}),
        worldSizeBytes,
        serverAddress: publicAddress,
        addresses: {
          public: publicAddress,
          lan: lanAddress,
        },
      });
    })
  );

  app.get(
    "/api/tps",
    auth.requireAuth,
    auth.requirePermission("view_dashboard"),
    asyncRoute(async (req, res) => {
      const server = await dockerService.getServerSummary();
      if (server.state !== "Running") {
        return res.json({
          online: false,
          tps5s: null,
          tps1m: null,
          tps5m: null,
          tps15m: null,
        });
      }
      const force = req.query.force === "1" || req.query.force === "true";
      const tps = await rconService.getTps({ force });
      return res.json({ online: true, ...tps });
    })
  );

  app.post(
    "/api/power/start",
    auth.requireAuth,
    auth.requirePermission("power_start"),
    asyncRoute(async (req, res) => {
      assertServerMayStart();
      const result = await dockerService.startServer();
      res.json({ ok: true, ...result });
    })
  );

  app.post(
    "/api/power/stop",
    auth.requireAuth,
    auth.requirePermission("power_stop"),
    asyncRoute(async (req, res) => {
      const result = await dockerService.stopServer((cmd) => rconService.sendCommand(cmd));
      if (typeof rconService.disconnect === "function") {
        await rconService.disconnect().catch(() => {});
      }
      res.json({ ok: true, ...result });
    })
  );

  app.post(
    "/api/power/restart",
    auth.requireAuth,
    auth.requirePermission("power_start"),
    auth.requirePermission("power_stop"),
    asyncRoute(async (req, res) => {
      assertServerMayStart();
      const result = await dockerService.restartServer((cmd) => rconService.sendCommand(cmd));
      if (typeof rconService.disconnect === "function") {
        await rconService.disconnect().catch(() => {});
      }
      res.json({ ok: true, ...result });
    })
  );

  app.post(
    "/api/console/command",
    auth.requireAuth,
    auth.requirePermission("console_send"),
    asyncRoute(async (req, res) => {
      const summary = await dockerService.getServerSummary();
      if (summary.state !== "Running") {
        return res.status(409).json({
          error:
            summary.state === "Starting"
              ? "Server is still starting; wait until status is Running."
              : "Server is offline. Start mc-server before running console commands.",
        });
      }
      const output = await rconService.sendCommand(req.body?.command);
      res.json({ ok: true, output });
    })
  );

  app.get(
    "/api/players",
    auth.requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => {
      const [summary, whitelist, ops, banned, whitelistEnabled] = await Promise.all([
        dockerService.getServerSummary(),
        mcDataService.readWhitelist(),
        mcDataService.readOps(),
        typeof mcDataService.readBannedPlayers === "function"
          ? mcDataService.readBannedPlayers()
          : Promise.resolve([]),
        typeof mcDataService.getWhitelistEnabled === "function"
          ? mcDataService.getWhitelistEnabled()
          : Promise.resolve(false),
      ]);

      let onlineInfo = { online: 0, max: 0, players: [] };
      if (summary.state === "Running") {
        try {
          onlineInfo = await slpService.ping();
        } catch {
          // Ignore transient SLP error
        }
      }

      res.json({
        serverState: summary.state,
        online: onlineInfo,
        whitelist,
        ops,
        banned,
        whitelistEnabled,
      });
    })
  );

  app.post(
    "/api/players/kick",
    auth.requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => {
      const username = mcDataService.validateUsername(req.body?.username);
      const summary = await dockerService.getServerSummary();
      if (summary.state !== "Running") {
        return res.status(409).json({ error: "Server must be Running to kick a player." });
      }
      const reason = String(req.body?.reason || "Kicked by admin")
        .replace(/[\r\n]/g, " ")
        .trim()
        .slice(0, 100);
      const output = await rconService.sendCommand(`kick ${username} ${reason}`);
      res.json({ ok: true, output });
    })
  );

  app.post(
    "/api/players/gamemode",
    auth.requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => {
      const username = mcDataService.validateUsername(req.body?.username);
      const gamemode = String(req.body?.gamemode || "").trim().toLowerCase();
      if (!VALID_GAMEMODES.has(gamemode)) {
        return res.status(400).json({
          error: "Invalid gamemode (must be survival, creative, adventure, or spectator)",
        });
      }
      const summary = await dockerService.getServerSummary();
      if (summary.state !== "Running") {
        return res.status(409).json({ error: "Server must be Running to change gamemode." });
      }
      const output = await rconService.sendCommand(`gamemode ${gamemode} ${username}`);
      res.json({ ok: true, username, gamemode, output });
    })
  );

  app.post(
    "/api/players/tp",
    auth.requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => {
      const username = mcDataService.validateUsername(req.body?.username);
      const target = mcDataService.validateUsername(req.body?.target);
      if (username.toLowerCase() === target.toLowerCase()) {
        return res.status(400).json({ error: "Target player must be different" });
      }
      const summary = await dockerService.getServerSummary();
      if (summary.state !== "Running") {
        return res.status(409).json({ error: "Server must be Running to teleport a player." });
      }
      const output = await rconService.sendCommand(`tp ${username} ${target}`);
      res.json({ ok: true, username, target, output });
    })
  );

  app.post(
    "/api/players/ban",
    auth.requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => {
      const username = mcDataService.validateUsername(req.body?.username);
      const reason =
        String(req.body?.reason || "Banned by admin")
          .replace(/[\r\n]/g, " ")
          .trim()
          .slice(0, 150) || "Banned by admin";

      const summary = await dockerService.getServerSummary();
      if (summary.state === "Running") {
        const output = await rconService.sendCommand(`ban ${username} ${reason}`);
        await new Promise((r) => setTimeout(r, 150));
        const banned = await mcDataService.readBannedPlayers();
        return res.json({ ok: true, mode: "rcon", output, banned });
      }
      if (summary.state === "Starting") {
        return res.status(409).json({ error: "Server is starting; wait until Running or Offline." });
      }
      const result = await mcDataService.banPlayerOffline(username, reason);
      return res.json({ ok: true, mode: "offline-json", banned: result.list });
    })
  );

  async function handlePardon(rawUsername, res) {
    const username = mcDataService.validateUsername(rawUsername);
    const summary = await dockerService.getServerSummary();
    if (summary.state === "Running") {
      const output = await rconService.sendCommand(`pardon ${username}`);
      await new Promise((r) => setTimeout(r, 150));
      const banned = await mcDataService.readBannedPlayers();
      return res.json({ ok: true, mode: "rcon", output, banned });
    }
    if (summary.state === "Starting") {
      return res.status(409).json({ error: "Server is starting; wait until Running or Offline." });
    }
    const result = await mcDataService.pardonPlayerOffline(username);
    return res.json({ ok: true, mode: "offline-json", banned: result.list });
  }

  app.post(
    "/api/players/pardon",
    auth.requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => handlePardon(req.body?.username, res))
  );

  app.delete(
    "/api/bans/:username",
    auth.requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => handlePardon(req.params.username, res))
  );

  app.post(
    "/api/whitelist",
    auth.requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => {
      const username = mcDataService.validateUsername(req.body?.username);
      const summary = await dockerService.getServerSummary();
      if (summary.state === "Running") {
        const output = await rconService.sendCommand(`whitelist add ${username}`);
        await new Promise((r) => setTimeout(r, 150));
        const whitelist = await mcDataService.readWhitelist();
        return res.json({ ok: true, mode: "rcon", output, whitelist });
      }
      if (summary.state === "Starting") {
        return res.status(409).json({ error: "Server is starting; wait until Running or Offline." });
      }
      const result = await mcDataService.addWhitelistOffline(username);
      return res.json({ ok: true, mode: "offline-json", whitelist: result.list });
    })
  );

  app.delete(
    "/api/whitelist/:username",
    auth.requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => {
      const username = mcDataService.validateUsername(req.params.username);
      const summary = await dockerService.getServerSummary();
      if (summary.state === "Running") {
        const output = await rconService.sendCommand(`whitelist remove ${username}`);
        await new Promise((r) => setTimeout(r, 150));
        const whitelist = await mcDataService.readWhitelist();
        return res.json({ ok: true, mode: "rcon", output, whitelist });
      }
      if (summary.state === "Starting") {
        return res.status(409).json({ error: "Server is starting; wait until Running or Offline." });
      }
      const result = await mcDataService.removeWhitelistOffline(username);
      return res.json({ ok: true, mode: "offline-json", whitelist: result.list });
    })
  );

  app.post(
    "/api/ops",
    auth.requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => {
      const username = mcDataService.validateUsername(req.body?.username);
      const summary = await dockerService.getServerSummary();
      if (summary.state === "Running") {
        const output = await rconService.sendCommand(`op ${username}`);
        await new Promise((r) => setTimeout(r, 150));
        const ops = await mcDataService.readOps();
        return res.json({ ok: true, mode: "rcon", output, ops });
      }
      if (summary.state === "Starting") {
        return res.status(409).json({ error: "Server is starting; wait until Running or Offline." });
      }
      const result = await mcDataService.addOpOffline(username);
      return res.json({ ok: true, mode: "offline-json", ops: result.list });
    })
  );

  app.delete(
    "/api/ops/:username",
    auth.requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => {
      const username = mcDataService.validateUsername(req.params.username);
      const summary = await dockerService.getServerSummary();
      if (summary.state === "Running") {
        const output = await rconService.sendCommand(`deop ${username}`);
        await new Promise((r) => setTimeout(r, 150));
        const ops = await mcDataService.readOps();
        return res.json({ ok: true, mode: "rcon", output, ops });
      }
      if (summary.state === "Starting") {
        return res.status(409).json({ error: "Server is starting; wait until Running or Offline." });
      }
      const result = await mcDataService.removeOpOffline(username);
      return res.json({ ok: true, mode: "offline-json", ops: result.list });
    })
  );

  app.get(
    "/api/config",
    auth.requireAuth,
    auth.requirePermission("config_edit"),
    asyncRoute(async (req, res) => {
      const [config, worldSizeBytes, summary] = await Promise.all([
        mcDataService.readConfig(),
        mcDataService.getWorldDiskUsage(),
        dockerService.getServerSummary(),
      ]);
      res.json({
        config,
        groups: GROUPS,
        properties: PROPERTIES.map(({ liveCommand, ...spec }) => ({ ...spec, live: Boolean(liveCommand) })),
        worldSizeBytes,
        restartRequired: needsRestart(summary),
      });
    })
  );

  app.put(
    "/api/config",
    auth.requireAuth,
    auth.requirePermission("config_edit"),
    asyncRoute(async (req, res) => {
      const changes = await mcDataService.findConfigChanges(req.body?.config || req.body);
      const summary = await dockerService.getServerSummary();
      // Some commands make the server rewrite server.properties from memory, which would drop
      // other saved changes. So keep a copy, run the commands, and write the file last.
      const raw = await mcDataService.readRawProperties();
      let appliedLive = 0;
      if (summary.state === "Running") {
        for (const { key, liveCommand } of PROPERTIES) {
          if (!liveCommand || !(key in changes)) continue;
          try {
            await rconService.sendCommand(liveCommand(changes[key]));
            appliedLive += 1;
          } catch {
            // It is still saved below and applies after a restart
          }
        }
        if (appliedLive > 0) await new Promise((r) => setTimeout(r, 200));
      }
      if (Object.keys(changes).length > appliedLive) markRestartNeeded();
      const config = await mcDataService.updateConfig(changes, { raw });
      res.json({ ok: true, config, changed: Object.keys(changes), restartRequired: needsRestart(summary) });
    })
  );

  // Live game rules (over RCON). Reading them all takes a few seconds, so keep them briefly.
  let gameruleCache = null;

  async function readGamerules(startedAt, refresh) {
    const fresh =
      gameruleCache &&
      gameruleCache.startedAt === startedAt &&
      Date.now() - gameruleCache.at < GAMERULE_CACHE_MS;
    if (!fresh || refresh) {
      const values = {};
      for (const spec of GAMERULES) {
        values[spec.key] = parseGameruleResponse(
          await rconService.sendCommand(`gamerule ${spec.key}`),
          spec
        );
      }
      gameruleCache = { startedAt, at: Date.now(), values };
    }
    return gameruleCache.values;
  }

  app.get(
    "/api/gamerules",
    auth.requireAuth,
    requireConfigOrConsole,
    asyncRoute(async (req, res) => {
      const summary = await dockerService.getServerSummary();
      const online = summary.state === "Running";
      const values = online ? await readGamerules(summary.startedAt, req.query.refresh === "1") : {};
      res.json({
        online,
        groups: GROUPS,
        rules: GAMERULES.map((spec) => ({ ...spec, value: values[spec.key] ?? null })),
      });
    })
  );

  app.put(
    "/api/gamerules",
    auth.requireAuth,
    requireConfigOrConsole,
    asyncRoute(async (req, res) => {
      const spec = findGameruleSpec(req.body?.rule);
      if (!spec) {
        return res.status(400).json({ error: "Unsupported gamerule key" });
      }
      const value = String(req.body?.value ?? "").trim().toLowerCase();
      if (spec.type === "bool" && value !== "true" && value !== "false") {
        return res.status(400).json({ error: `${spec.key} must be true or false` });
      }
      if (spec.type === "int" && (!/^\d{1,10}$/.test(value) || Number(value) > spec.max)) {
        return res.status(400).json({ error: `${spec.key} must be a whole number from 0 to ${spec.max}` });
      }
      const summary = await dockerService.getServerSummary();
      if (summary.state !== "Running") {
        return res.status(409).json({ error: "Start the server to change game rules." });
      }
      const output = await rconService.sendCommand(`gamerule ${spec.key} ${value}`);
      const saved = parseGameruleResponse(output, spec);
      if (saved === null) {
        return res.status(502).json({ error: `The server refused this change: ${output || "no answer"}` });
      }
      if (gameruleCache) gameruleCache.values[spec.key] = saved;
      return res.json({ ok: true, key: spec.key, value: saved });
    })
  );

  // File manager for the whole Minecraft folder (files_manage)
  const requireFiles = [auth.requireAuth, auth.requirePermission("files_manage")];
  const fmRoute = (handler) => [
    ...requireFiles,
    asyncRoute(async (req, res) => res.json({ ok: true, ...(await handler(req)) })),
  ];

  app.get("/api/fm/list", fmRoute((req) => fileManager.list(req.query.path)));
  app.get("/api/fm/search", fmRoute((req) => fileManager.search(req.query.path, req.query.q)));
  app.get("/api/fm/content", fmRoute((req) => fileManager.readText(req.query.path)));
  app.put(
    "/api/fm/content",
    ...requireFiles,
    express.text({ type: () => true, limit: MAX_EDIT_BYTES }),
    asyncRoute(async (req, res) => {
      const result = await fileManager.writeText(
        req.query.path,
        typeof req.body === "string" ? req.body : "",
        { version: req.query.version, force: req.query.force === "1" }
      );
      res.json({ ok: true, ...result });
    })
  );
  app.post("/api/fm/create", fmRoute((req) => fileManager.createEntry(req.body?.path, req.body?.type)));
  app.post("/api/fm/move", fmRoute((req) => fileManager.move(req.body?.items)));
  app.post("/api/fm/delete", fmRoute((req) => fileManager.remove(req.body?.paths, req.user.username)));
  app.post(
    "/api/fm/copy",
    ...requireFiles,
    asyncRoute((req, res) => runLongTask(req, res, "file-copy", () => fileManager.copy(req.body?.items)))
  );
  app.post(
    "/api/fm/extract",
    ...requireFiles,
    asyncRoute((req, res) =>
      runLongTask(req, res, "file-extract", (onStep) => fileManager.extract(req.body?.path, { onStep }))
    )
  );
  app.put(
    "/api/fm/upload",
    fmRoute((req) =>
      fileManager.uploadChunk({
        path: req.query.path,
        uploadId: req.query.uploadId,
        offset: req.query.offset,
        size: req.query.size,
        overwrite: req.query.overwrite === "1",
        actor: req.user.username,
        stream: req,
      })
    )
  );
  app.delete("/api/fm/upload/:id", fmRoute((req) => fileManager.cancelUpload(req.params.id)));
  app.get("/api/fm/trash", fmRoute(() => fileManager.listTrash()));
  app.post("/api/fm/trash/:id/restore", fmRoute((req) => fileManager.restoreFromTrash(req.params.id)));
  app.delete("/api/fm/trash/:id", fmRoute((req) => fileManager.purgeTrash(req.params.id)));
  app.delete("/api/fm/trash", fmRoute(() => fileManager.purgeTrash()));
  app.get(
    "/api/fm/download",
    ...requireFiles,
    asyncRoute(async (req, res, next) => {
      const item = await fileManager.openDownload(req.query.path);
      if (item.kind === "file") {
        return res.download(item.abs, item.name, { dotfiles: "allow" }, (err) => {
          if (err && !res.headersSent) next(err);
        });
      }
      res.attachment(item.name);
      const tar = item.start();
      // Cut the connection on failure, so a broken archive is not mistaken for a complete one.
      tar.on("error", () => res.destroy());
      tar.on("close", (code) => (code === 0 ? res.end() : res.destroy()));
      res.on("close", () => tar.kill());
      return tar.stdout.pipe(res, { end: false });
    })
  );

  // Files, Chunked World Upload, World Reset, Plugins & Scoped Config Editor (backup_manage)
  app.post(
    "/api/world/upload/init",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const result = await worldFilesService.initWorldUpload(req.body || {});
      res.json({ ok: true, ...result });
    })
  );

  app.post(
    "/api/world/upload/chunk",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const uploadId = req.query.uploadId || req.headers["x-upload-id"];
      const chunkIndex = req.query.chunkIndex ?? req.headers["x-chunk-index"];
      const result = await worldFilesService.saveWorldChunk({
        uploadId,
        chunkIndex,
        stream: req,
      });
      res.json({ ok: true, ...result });
    })
  );

  app.post(
    "/api/world/upload/complete",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute((req, res) =>
      runLongTask(req, res, "world-upload", (onStep) =>
        worldFilesService.completeWorldUpload(req.body?.uploadId, req.user.username, { onStep })
      )
    )
  );

  app.delete(
    "/api/world/upload/:uploadId",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const result = await worldFilesService.abortWorldUpload(req.params.uploadId);
      res.json({ ok: true, ...result });
    })
  );

  app.post(
    "/api/world/reset",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute((req, res) =>
      runLongTask(req, res, "world-reset", (onStep) =>
        worldFilesService.resetWorld({
          confirmText: req.body?.confirmText,
          levelSeed: req.body?.levelSeed,
          actorUsername: req.user.username,
          onStep,
        })
      )
    )
  );

  app.get(
    "/api/mods",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const mods = await worldFilesService.listMods();
      res.json({ mods });
    })
  );

  app.post(
    "/api/mods/upload",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const filename = req.query.filename || req.headers["x-filename"];
      const result = await worldFilesService.uploadMod({
        filename,
        stream: req,
      });
      markRestartNeeded();
      res.json({ ok: true, ...result });
    })
  );

  app.delete(
    "/api/mods/:filename",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const result = await worldFilesService.deleteMod(req.params.filename);
      markRestartNeeded();
      res.json({ ok: true, ...result });
    })
  );

  // Legacy aliases kept for backward compatibility
  app.get(
    "/api/plugins",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const plugins = await worldFilesService.listMods();
      res.json({ plugins });
    })
  );

  app.post(
    "/api/plugins/upload",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const filename = req.query.filename || req.headers["x-filename"];
      const result = await worldFilesService.uploadMod({
        filename,
        stream: req,
      });
      markRestartNeeded();
      res.json({ ok: true, ...result });
    })
  );

  app.delete(
    "/api/plugins/:filename",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const result = await worldFilesService.deleteMod(req.params.filename);
      markRestartNeeded();
      res.json({ ok: true, ...result });
    })
  );

  app.get(
    "/api/files/configs",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const files = await worldFilesService.listScopedConfigFiles();
      res.json({ files });
    })
  );

  app.get(
    "/api/files/configs/content",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const file = await worldFilesService.readScopedConfigFile(req.query.path);
      res.json(file);
    })
  );

  app.put(
    "/api/files/configs/content",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const result = await worldFilesService.writeScopedConfigFile(
        req.body?.path,
        req.body?.content,
        { force: req.body?.force === true }
      );
      markRestartNeeded();
      res.json(result);
    })
  );

  // Progress of background backups, restores and world changes (backup_manage)
  app.get(
    "/api/jobs/current",
    auth.requireAuth,
    requireJobs,
    (req, res) => {
      res.json({ job: jobService.getCurrent() });
    }
  );

  app.get(
    "/api/jobs/:id",
    auth.requireAuth,
    requireJobs,
    (req, res) => {
      const job = jobService.get(req.params.id);
      if (!job) {
        return res.status(404).json({ error: "Job not found. The panel may have restarted." });
      }
      return res.json({ job });
    }
  );

  // Backups & weekly schedule (backup_manage)
  app.get(
    "/api/backups/settings",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    (req, res) => {
      res.json({ settings: backupService.getSettings() });
    }
  );

  app.put(
    "/api/backups/settings",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const { maxBackups } = backupService.validateSettings(req.body);
      const wouldDelete =
        maxBackups === undefined ? [] : backupService.previewRetention(maxBackups);
      if (wouldDelete.length > 0 && req.body.confirmPrune !== true) {
        return res.status(409).json({
          error: `This limit would permanently delete ${wouldDelete.length} backup(s)`,
          wouldDelete,
        });
      }
      const settings = backupService.updateSettings(req.body);
      const pruned = await backupService.enforceRetention();
      return res.json({ ok: true, settings, pruned });
    })
  );

  app.get(
    "/api/backups",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    (req, res) => {
      res.json({
        backups: backupService.listBackups(),
        settings: backupService.getSettings(),
        busy: backupService.isBusy(),
      });
    }
  );

  app.post(
    "/api/backups",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute((req, res) =>
      runLongTask(req, res, "backup", (onStep) =>
        backupService.createBackup({ type: "manual", createdBy: req.user.username, onStep })
      )
    )
  );

  app.get(
    "/api/backups/:id/download",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const { row, filePath } = await backupService.getBackupForDownload(req.params.id);
      res.download(filePath, row.filename);
    })
  );

  app.delete(
    "/api/backups/:id",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const result = await backupService.deleteBackup(req.params.id);
      res.json({ ok: true, ...result });
    })
  );

  app.post(
    "/api/backups/:id/restore",
    auth.requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute((req, res) =>
      runLongTask(req, res, "restore", (onStep) =>
        backupService.restoreBackup(req.params.id, req.user.username, { onStep })
      )
    )
  );

  // User & permission management (admin only)
  app.get("/api/users", auth.requireAuth, auth.requireAdmin, (req, res) => {
    res.json({
      users: db.listUsers(),
      allPermissions: ALL_PERMISSIONS,
      presets: PERMISSION_PRESETS,
    });
  });

  app.post("/api/users", auth.requireAuth, auth.requireAdmin, (req, res) => {
    const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
    const password = req.body?.password;
    const role = req.body?.role === "admin" ? "admin" : "member";
    const permissions = req.body?.permissions || PERMISSION_PRESETS.friend;

    if (!PANEL_USERNAME_RE.test(username)) {
      return res.status(400).json({ error: "Username must be 3-32 chars (letters, digits, _ . -)" });
    }
    if (typeof password !== "string" || password.length < 8 || password.length > 128) {
      return res.status(400).json({ error: "Password must be 8-128 characters" });
    }
    if (db.getUserByUsername(username)) {
      return res.status(409).json({ error: "Username already exists" });
    }

    const user = db.createUser({
      username,
      passwordHash: hashPassword(password),
      role,
      permissions,
    });
    return res.status(201).json({ ok: true, user });
  });

  app.put("/api/users/:id", auth.requireAuth, auth.requireAdmin, (req, res) => {
    const targetId = Number(req.params.id);
    const existing = db.getUserById(targetId);
    if (!existing) {
      return res.status(404).json({ error: "User not found" });
    }
    if (targetId === req.user.id) {
      if (req.body?.isActive === false) {
        return res.status(400).json({ error: "Cannot deactivate your own admin account" });
      }
      if (req.body?.role && req.body.role !== "admin") {
        return res.status(400).json({ error: "Cannot demote your own admin account" });
      }
    }
    if (
      existing.role === "admin" &&
      existing.isActive &&
      (req.body?.isActive === false || req.body?.role === "member") &&
      db.countActiveAdmins() <= 1
    ) {
      return res.status(400).json({ error: "At least one active admin is required" });
    }

    const user = db.updateUser(targetId, {
      role: req.body?.role,
      permissions: req.body?.permissions,
      isActive: req.body?.isActive,
    });
    return res.json({ ok: true, user });
  });

  app.post("/api/users/:id/reset-password", auth.requireAuth, auth.requireAdmin, (req, res) => {
    const targetId = Number(req.params.id);
    const existing = db.getUserById(targetId);
    if (!existing) {
      return res.status(404).json({ error: "User not found" });
    }
    const newPassword = req.body?.newPassword;
    if (typeof newPassword !== "string" || newPassword.length < 8 || newPassword.length > 128) {
      return res.status(400).json({ error: "New password must be 8-128 characters" });
    }
    const user = db.updateUserPassword(targetId, hashPassword(newPassword));
    return res.json({ ok: true, user });
  });

  app.delete("/api/users/:id", auth.requireAuth, auth.requireAdmin, (req, res) => {
    const targetId = Number(req.params.id);
    if (targetId === req.user.id) {
      return res.status(400).json({ error: "Cannot delete your own logged-in account" });
    }
    const existing = db.getUserById(targetId);
    if (!existing) {
      return res.status(404).json({ error: "User not found" });
    }
    if (existing.role === "admin" && existing.isActive && db.countActiveAdmins() <= 1) {
      return res.status(400).json({ error: "Cannot delete the last active admin" });
    }
    db.deleteUser(targetId);
    return res.json({ ok: true });
  });

  const NO_CACHE_ASSETS = new Set(["index.html", "app.js", "files.js", "settings.js", "styles.css"]);
  app.use(
    express.static(path.join(__dirname, "../public"), {
      etag: false,
      lastModified: false,
      setHeaders: (res, filePath) => {
        if (NO_CACHE_ASSETS.has(path.basename(filePath))) {
          res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
          res.setHeader("Pragma", "no-cache");
          res.setHeader("Expires", "0");
        }
      },
    })
  );

  app.use((err, req, res, _next) => {
    const status = err?.statusCode || 500;
    // 504 is our own "no answer in time" error, which tells the user what to check.
    const message = status >= 500 && status !== 504 ? "Internal server error" : err.message;
    if (status >= 500) {
      console.error("[mc-panel error]", err);
    }
    res.status(status).json({ error: message, ...(err?.details || {}) });
  });

  return {
    app,
    db,
    auth,
    dockerService,
    rconService,
    slpService,
    mcDataService,
    backupService,
    worldFilesService,
  };
}

function attachConsoleServer(server, { auth, dockerService, checkIntervalMs = 3000 }) {
  const canViewConsole = (user) =>
    user.role === "admin" || user.permissions.includes("console_view");
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname !== "/ws/console") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    const user = auth.getSessionFromRequest(req);
    if (!user) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!canViewConsole(user)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req, user);
    });
  });

  wss.on("connection", (ws, req) => {
    let closed = false;
    let activeStream = null;
    let watcherTimer = null;
    let lastStartedAt = null;

    function sendJson(obj) {
      if (ws.readyState === 1) {
        ws.send(JSON.stringify(obj));
      }
    }

    async function attachStream() {
      if (closed) return;
      if (activeStream) {
        activeStream.close();
        activeStream = null;
      }
      try {
        const stream = await dockerService.createLogStream();
        if (closed) {
          stream.close();
          return;
        }
        activeStream = stream;
        stream.on("line", (line) => sendJson({ type: "log", line }));
        stream.on("end", () => {
          if (activeStream === stream) {
            activeStream = null;
          }
        });
        stream.on("error", () => {
          if (activeStream === stream) {
            activeStream = null;
          }
        });
      } catch (err) {
        sendJson({ type: "system", line: `[console] Unable to attach logs: ${err.message}` });
      }
    }

    attachStream();

    watcherTimer = setInterval(async () => {
      if (closed) return;
      try {
        // Access can be revoked while the console is open.
        const user = auth.getSessionFromRequest(req);
        if (!user || !canViewConsole(user)) {
          ws.close(4401, "Access ended");
          return;
        }
        const summary = await dockerService.getServerSummary();
        if (summary.state !== "Offline" && (!activeStream || (summary.startedAt && summary.startedAt !== lastStartedAt))) {
          lastStartedAt = summary.startedAt;
          sendJson({ type: "clear" });
          await attachStream();
        }
      } catch {
        // Ignore transient poll errors
      }
    }, checkIntervalMs);

    ws.on("close", () => {
      closed = true;
      if (watcherTimer) clearInterval(watcherTimer);
      if (activeStream) activeStream.close();
    });
  });
}

function startServer() {
  const { app, auth, dockerService, backupService } = createApp();
  backupService.startScheduler();

  const server = http.createServer(app);
  attachConsoleServer(server, { auth, dockerService });

  const port = Number(process.env.PORT || 3000);
  server.listen(port, "0.0.0.0", () => {
    console.log(`[mc-panel] listening on 0.0.0.0:${port}`);
  });
}

if (require.main === module) {
  startServer();
}

module.exports = {
  findGameruleSpec,
  parseGameruleResponse,
  createApp,
  attachConsoleServer,
};
