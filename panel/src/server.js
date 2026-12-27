"use strict";

const fsSync = require("fs");
const fs = require("fs/promises");
const http = require("http");
const path = require("path");
const express = require("express");
const Docker = require("dockerode");
const { WebSocketServer } = require("ws");

const { createPanelDb, DEFAULT_SERVER_ID, ALL_PERMISSIONS, PERMISSION_PRESETS } = require("./db");
const { createAuth, createProxyTrust, hashPassword } = require("./auth");
const { MC_CONTAINER } = require("./dockerService");
const { createServerRegistry } = require("./serverRegistry");
const { createJobService } = require("./jobService");
const { createGdriveService } = require("./gdriveService");
const { MAX_EDIT_BYTES } = require("./fileManagerService");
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

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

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

  const publicPanelUrl = (process.env.PANEL_PUBLIC_URL || "http://localhost:3000").replace(/\/+$/, "");
  const panelAppName = (process.env.PANEL_APP_NAME || "MC Panel").trim();
  const panelContactEmail = (process.env.PANEL_CONTACT_EMAIL || "admin@example.com").trim();
  const panelHostLabel = (() => {
    try {
      return new URL(publicPanelUrl).host;
    } catch {
      return "localhost:3000";
    }
  })();
  const gdriveService =
    deps.gdriveService ||
    createGdriveService({
      db,
      clientId: process.env.GOOGLE_CLIENT_ID || "",
      clientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
      redirectUri: process.env.GDRIVE_REDIRECT_URI || `${publicPanelUrl}/api/gdrive/callback`,
      tokenKey: process.env.GDRIVE_TOKEN_KEY || process.env.PANEL_SESSION_SECRET || "mc-panel-ephemeral-gdrive-key",
    });

  const docker = new Docker({ socketPath: process.env.DOCKER_SOCKET || "/var/run/docker.sock" });
  const registry = createServerRegistry({
    db,
    docker,
    gdriveService,
    panelDataDir,
    backupsRoot: backupsDir,
    allowedRoots: (process.env.PANEL_SERVER_ROOTS || `${mcDataDir},/servers`).split(",").filter(Boolean),
    // Tests can bring their own services: for "main" directly in deps, for others in deps.serverDeps.
    depsFor: (id) =>
      id === DEFAULT_SERVER_ID
        ? {
            dockerService: deps.dockerService,
            rconService: deps.rconService,
            slpService: deps.slpService,
            mcDataService: deps.mcDataService,
            backupService: deps.backupService,
            worldFilesService: deps.worldFilesService,
          }
        : deps.serverDeps?.[id],
    onChange: (bundle, rel) => {
      if (/^(mods|plugins|config)\/|^[^/]+\.(yml|toml|jar|properties)$/.test(rel)) bundle.markRestartNeeded();
    },
    decorate: (bundle) => {
      // Live game rules (over RCON). Reading them all takes a few seconds, so keep them briefly.
      bundle.gameruleCache = null;
      bundle.readGamerules = async (startedAt, refresh) => {
        const cache = bundle.gameruleCache;
        const fresh = cache && cache.startedAt === startedAt && Date.now() - cache.at < GAMERULE_CACHE_MS;
        if (!fresh || refresh) {
          const values = {};
          for (const spec of GAMERULES) {
            values[spec.key] = parseGameruleResponse(
              await bundle.rconService.sendCommand(`gamerule ${spec.key}`),
              spec
            );
          }
          bundle.gameruleCache = { startedAt, at: Date.now(), values };
        }
        return bundle.gameruleCache.values;
      };
    },
  });
  registry.ensureDefault({
    name: process.env.MC_SERVER_NAME || "Server Minecraft",
    game: "minecraft",
    versionLabel: process.env.MC_VERSION_LABEL || MODPACK_VERSION,
    container: process.env.MC_CONTAINER || MC_CONTAINER,
    dataDir: mcDataDir,
    slpHost: process.env.MC_SLP_HOST || process.env.MC_CONTAINER || MC_CONTAINER,
    slpPort: Number(process.env.MC_SLP_PORT || 25565),
    rconHost: process.env.RCON_HOST || "mc-server",
    rconPort: Number(process.env.RCON_PORT || 25575),
    publicAddress: process.env.MC_PUBLIC_ADDRESS || "play.example.com",
    lanAddress: process.env.MC_LAN_ADDRESS || "127.0.0.1:25565",
    showModpack: process.env.MC_SHOW_MODPACK !== "false",
  });

  const canOpenServer = (user, id) => user.role === "admin" || Boolean(user.servers?.[id]);
  const permissionsOn = (user, id) => (user.role === "admin" ? [...ALL_PERMISSIONS] : user.servers?.[id] || []);

  // Picks the server a request is about: the X-Server header, ?server=, or the first one the user may open.
  function resolveServer(req, res, next) {
    const requested = String(req.get("x-server") || (typeof req.query.server === "string" ? req.query.server : ""));
    const id = requested || registry.list().map((s) => s.id).find((sid) => canOpenServer(req.user, sid));
    if (requested && (!registry.has(id) || !canOpenServer(req.user, id))) {
      return res.status(404).json({ error: "Server not found or not shared with you" });
    }
    if (id && registry.has(id)) {
      req.srv = registry.get(id);
      req.serverPermissions = permissionsOn(req.user, id);
    } else {
      req.serverPermissions = [];
      Object.defineProperty(req, "srv", {
        get() {
          const err = new Error("Choose a server first");
          err.statusCode = 400;
          throw err;
        },
      });
    }
    return next();
  }

  const requireAuth = (req, res, next) =>
    auth.requireAuth(req, res, (err) => (err ? next(err) : resolveServer(req, res, next)));

  const jobService = deps.jobService || createJobService();

  // With ?background=1 the response returns at once and the browser follows the job,
  // so a proxy timeout cannot interrupt a long backup, restore or world change.
  async function runLongTask(req, res, type, work) {
    if (req.query.background !== "1") {
      const result = await work(() => {});
      return res.json({ ok: true, ...result });
    }
    if (jobService.getCurrent() || req.srv.backupService.isBusy()) {
      return res.status(409).json({ error: "Another backup or world operation is still running" });
    }
    return res.status(202).json({ ok: true, job: jobService.start(type, req.user.username, work, req.srv.id) });
  }

  function assertServerMayStart(req) {
    if (req.srv.backupService.blocksServerStart?.() || jobService.getCurrent()?.serverId === req.srv.id) {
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
      // The modpack belongs to the first server, and this page is public.
      const main = registry.get(DEFAULT_SERVER_ID)?.config;
      const publicAddress = main?.publicAddress || process.env.MC_PUBLIC_ADDRESS || "play.example.com";
      const lanAddress = main?.lanAddress || process.env.MC_LAN_ADDRESS || "127.0.0.1:25565";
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
  app.post("/api/auth/change-password", requireAuth, auth.handleChangePassword);

  app.get(
    "/api/status",
    requireAuth,
    auth.requirePermission("view_dashboard"),
    asyncRoute(async (req, res) => {
      const [server, taLock, worldSizeBytes, whitelistEnabled] = await Promise.all([
        req.srv.dockerService.getServerSummary(),
        req.srv.dockerService.getTaLockStatus(),
        req.srv.mcDataService.getWorldDiskUsage(),
        typeof req.srv.mcDataService.getWhitelistEnabled === "function"
          ? req.srv.mcDataService.getWhitelistEnabled()
          : Promise.resolve(false),
      ]);

      let players = { online: 0, max: 0, players: [] };
      if (server.state === "Running") {
        try {
          players = await req.srv.slpService.ping();
        } catch {
          // SLP may still be warming up
        }
      } else if (
        server.state === "Offline" &&
        typeof req.srv.rconService.isConnected === "function" &&
        req.srv.rconService.isConnected() &&
        typeof req.srv.rconService.disconnect === "function"
      ) {
        await req.srv.rconService.disconnect().catch(() => {});
      }

      const tps =
        server.state === "Running" && typeof req.srv.rconService.getCachedTps === "function"
          ? req.srv.rconService.getCachedTps()
          : null;

      let ops;
      if (
        req.serverPermissions.includes("players_manage") &&
        typeof req.srv.mcDataService.readOps === "function"
      ) {
        try {
          const opsRows = await req.srv.mcDataService.readOps();
          ops = opsRows.map((o) => o.name);
        } catch {
          ops = [];
        }
      }

      const publicAddress = req.srv.config.publicAddress;
      const lanAddress = req.srv.config.lanAddress;

      req.srv.metricsService?.seedIfEmpty?.(server, players?.online || 0);

      res.json({
        server,
        taLock,
        restartNeeded: req.srv.needsRestart(server),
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
    "/api/metrics/history",
    requireAuth,
    auth.requirePermission("view_dashboard"),
    asyncRoute(async (req, res) => {
      const range = req.query.range === "15m" ? "15m" : "1h";
      const history = req.srv.metricsService.getHistory({ range });
      res.json(history);
    })
  );

  app.get(
    "/api/tps",
    requireAuth,
    auth.requirePermission("view_dashboard"),
    asyncRoute(async (req, res) => {
      const server = await req.srv.dockerService.getServerSummary();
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
      const tps = await req.srv.rconService.getTps({ force });
      return res.json({ online: true, ...tps });
    })
  );

  app.post(
    "/api/power/start",
    requireAuth,
    auth.requirePermission("power_start"),
    asyncRoute(async (req, res) => {
      assertServerMayStart(req);
      const result = await req.srv.dockerService.startServer();
      res.json({ ok: true, ...result });
    })
  );

  app.post(
    "/api/power/stop",
    requireAuth,
    auth.requirePermission("power_stop"),
    asyncRoute(async (req, res) => {
      const result = await req.srv.dockerService.stopServer((cmd) => req.srv.rconService.sendCommand(cmd));
      if (typeof req.srv.rconService.disconnect === "function") {
        await req.srv.rconService.disconnect().catch(() => {});
      }
      res.json({ ok: true, ...result });
    })
  );

  app.post(
    "/api/power/restart",
    requireAuth,
    auth.requirePermission("power_start"),
    auth.requirePermission("power_stop"),
    asyncRoute(async (req, res) => {
      assertServerMayStart(req);
      const result = await req.srv.dockerService.restartServer((cmd) => req.srv.rconService.sendCommand(cmd));
      if (typeof req.srv.rconService.disconnect === "function") {
        await req.srv.rconService.disconnect().catch(() => {});
      }
      res.json({ ok: true, ...result });
    })
  );

  app.post(
    "/api/console/command",
    requireAuth,
    auth.requirePermission("console_send"),
    asyncRoute(async (req, res) => {
      const summary = await req.srv.dockerService.getServerSummary();
      if (summary.state !== "Running") {
        return res.status(409).json({
          error:
            summary.state === "Starting"
              ? "Server is still starting; wait until status is Running."
              : "Server is offline. Start mc-server before running console commands.",
        });
      }
      const output = await req.srv.rconService.sendCommand(req.body?.command);
      res.json({ ok: true, output });
    })
  );

  app.get(
    "/api/players",
    requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => {
      const [summary, whitelist, ops, banned, whitelistEnabled] = await Promise.all([
        req.srv.dockerService.getServerSummary(),
        req.srv.mcDataService.readWhitelist(),
        req.srv.mcDataService.readOps(),
        typeof req.srv.mcDataService.readBannedPlayers === "function"
          ? req.srv.mcDataService.readBannedPlayers()
          : Promise.resolve([]),
        typeof req.srv.mcDataService.getWhitelistEnabled === "function"
          ? req.srv.mcDataService.getWhitelistEnabled()
          : Promise.resolve(false),
      ]);

      let onlineInfo = { online: 0, max: 0, players: [] };
      if (summary.state === "Running") {
        try {
          onlineInfo = await req.srv.slpService.ping();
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
    requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => {
      const username = req.srv.mcDataService.validateUsername(req.body?.username);
      const summary = await req.srv.dockerService.getServerSummary();
      if (summary.state !== "Running") {
        return res.status(409).json({ error: "Server must be Running to kick a player." });
      }
      const reason = String(req.body?.reason || "Kicked by admin")
        .replace(/[\r\n]/g, " ")
        .trim()
        .slice(0, 100);
      const output = await req.srv.rconService.sendCommand(`kick ${username} ${reason}`);
      res.json({ ok: true, output });
    })
  );

  app.post(
    "/api/players/gamemode",
    requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => {
      const username = req.srv.mcDataService.validateUsername(req.body?.username);
      const gamemode = String(req.body?.gamemode || "").trim().toLowerCase();
      if (!VALID_GAMEMODES.has(gamemode)) {
        return res.status(400).json({
          error: "Invalid gamemode (must be survival, creative, adventure, or spectator)",
        });
      }
      const summary = await req.srv.dockerService.getServerSummary();
      if (summary.state !== "Running") {
        return res.status(409).json({ error: "Server must be Running to change gamemode." });
      }
      const output = await req.srv.rconService.sendCommand(`gamemode ${gamemode} ${username}`);
      res.json({ ok: true, username, gamemode, output });
    })
  );

  app.post(
    "/api/players/tp",
    requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => {
      const username = req.srv.mcDataService.validateUsername(req.body?.username);
      const target = req.srv.mcDataService.validateUsername(req.body?.target);
      if (username.toLowerCase() === target.toLowerCase()) {
        return res.status(400).json({ error: "Target player must be different" });
      }
      const summary = await req.srv.dockerService.getServerSummary();
      if (summary.state !== "Running") {
        return res.status(409).json({ error: "Server must be Running to teleport a player." });
      }
      const output = await req.srv.rconService.sendCommand(`tp ${username} ${target}`);
      res.json({ ok: true, username, target, output });
    })
  );

  app.post(
    "/api/players/ban",
    requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => {
      const username = req.srv.mcDataService.validateUsername(req.body?.username);
      const reason =
        String(req.body?.reason || "Banned by admin")
          .replace(/[\r\n]/g, " ")
          .trim()
          .slice(0, 150) || "Banned by admin";

      const summary = await req.srv.dockerService.getServerSummary();
      if (summary.state === "Running") {
        const output = await req.srv.rconService.sendCommand(`ban ${username} ${reason}`);
        await new Promise((r) => setTimeout(r, 150));
        const banned = await req.srv.mcDataService.readBannedPlayers();
        return res.json({ ok: true, mode: "rcon", output, banned });
      }
      if (summary.state === "Starting") {
        return res.status(409).json({ error: "Server is starting; wait until Running or Offline." });
      }
      const result = await req.srv.mcDataService.banPlayerOffline(username, reason);
      return res.json({ ok: true, mode: "offline-json", banned: result.list });
    })
  );

  async function handlePardon(req, rawUsername, res) {
    const username = req.srv.mcDataService.validateUsername(rawUsername);
    const summary = await req.srv.dockerService.getServerSummary();
    if (summary.state === "Running") {
      const output = await req.srv.rconService.sendCommand(`pardon ${username}`);
      await new Promise((r) => setTimeout(r, 150));
      const banned = await req.srv.mcDataService.readBannedPlayers();
      return res.json({ ok: true, mode: "rcon", output, banned });
    }
    if (summary.state === "Starting") {
      return res.status(409).json({ error: "Server is starting; wait until Running or Offline." });
    }
    const result = await req.srv.mcDataService.pardonPlayerOffline(username);
    return res.json({ ok: true, mode: "offline-json", banned: result.list });
  }

  app.post(
    "/api/players/pardon",
    requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => handlePardon(req, req.body?.username, res))
  );

  app.delete(
    "/api/bans/:username",
    requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => handlePardon(req, req.params.username, res))
  );

  app.post(
    "/api/whitelist",
    requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => {
      const username = req.srv.mcDataService.validateUsername(req.body?.username);
      const summary = await req.srv.dockerService.getServerSummary();
      if (summary.state === "Running") {
        const output = await req.srv.rconService.sendCommand(`whitelist add ${username}`);
        await new Promise((r) => setTimeout(r, 150));
        const whitelist = await req.srv.mcDataService.readWhitelist();
        return res.json({ ok: true, mode: "rcon", output, whitelist });
      }
      if (summary.state === "Starting") {
        return res.status(409).json({ error: "Server is starting; wait until Running or Offline." });
      }
      const result = await req.srv.mcDataService.addWhitelistOffline(username);
      return res.json({ ok: true, mode: "offline-json", whitelist: result.list });
    })
  );

  app.delete(
    "/api/whitelist/:username",
    requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => {
      const username = req.srv.mcDataService.validateUsername(req.params.username);
      const summary = await req.srv.dockerService.getServerSummary();
      if (summary.state === "Running") {
        const output = await req.srv.rconService.sendCommand(`whitelist remove ${username}`);
        await new Promise((r) => setTimeout(r, 150));
        const whitelist = await req.srv.mcDataService.readWhitelist();
        return res.json({ ok: true, mode: "rcon", output, whitelist });
      }
      if (summary.state === "Starting") {
        return res.status(409).json({ error: "Server is starting; wait until Running or Offline." });
      }
      const result = await req.srv.mcDataService.removeWhitelistOffline(username);
      return res.json({ ok: true, mode: "offline-json", whitelist: result.list });
    })
  );

  app.post(
    "/api/ops",
    requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => {
      const username = req.srv.mcDataService.validateUsername(req.body?.username);
      const summary = await req.srv.dockerService.getServerSummary();
      if (summary.state === "Running") {
        const output = await req.srv.rconService.sendCommand(`op ${username}`);
        await new Promise((r) => setTimeout(r, 150));
        const ops = await req.srv.mcDataService.readOps();
        return res.json({ ok: true, mode: "rcon", output, ops });
      }
      if (summary.state === "Starting") {
        return res.status(409).json({ error: "Server is starting; wait until Running or Offline." });
      }
      const result = await req.srv.mcDataService.addOpOffline(username);
      return res.json({ ok: true, mode: "offline-json", ops: result.list });
    })
  );

  app.delete(
    "/api/ops/:username",
    requireAuth,
    auth.requirePermission("players_manage"),
    asyncRoute(async (req, res) => {
      const username = req.srv.mcDataService.validateUsername(req.params.username);
      const summary = await req.srv.dockerService.getServerSummary();
      if (summary.state === "Running") {
        const output = await req.srv.rconService.sendCommand(`deop ${username}`);
        await new Promise((r) => setTimeout(r, 150));
        const ops = await req.srv.mcDataService.readOps();
        return res.json({ ok: true, mode: "rcon", output, ops });
      }
      if (summary.state === "Starting") {
        return res.status(409).json({ error: "Server is starting; wait until Running or Offline." });
      }
      const result = await req.srv.mcDataService.removeOpOffline(username);
      return res.json({ ok: true, mode: "offline-json", ops: result.list });
    })
  );

  app.get(
    "/api/config",
    requireAuth,
    auth.requirePermission("config_edit"),
    asyncRoute(async (req, res) => {
      const [config, worldSizeBytes, summary] = await Promise.all([
        req.srv.mcDataService.readConfig(),
        req.srv.mcDataService.getWorldDiskUsage(),
        req.srv.dockerService.getServerSummary(),
      ]);
      res.json({
        config,
        groups: GROUPS,
        properties: PROPERTIES.map(({ liveCommand, ...spec }) => ({ ...spec, live: Boolean(liveCommand) })),
        worldSizeBytes,
        restartRequired: req.srv.needsRestart(summary),
      });
    })
  );

  app.put(
    "/api/config",
    requireAuth,
    auth.requirePermission("config_edit"),
    asyncRoute(async (req, res) => {
      const changes = await req.srv.mcDataService.findConfigChanges(req.body?.config || req.body);
      const summary = await req.srv.dockerService.getServerSummary();
      // Some commands make the server rewrite server.properties from memory, which would drop
      // other saved changes. So keep a copy, run the commands, and write the file last.
      const raw = await req.srv.mcDataService.readRawProperties();
      let appliedLive = 0;
      if (summary.state === "Running") {
        for (const { key, liveCommand } of PROPERTIES) {
          if (!liveCommand || !(key in changes)) continue;
          try {
            await req.srv.rconService.sendCommand(liveCommand(changes[key]));
            appliedLive += 1;
          } catch {
            // It is still saved below and applies after a restart
          }
        }
        if (appliedLive > 0) await new Promise((r) => setTimeout(r, 200));
      }
      if (Object.keys(changes).length > appliedLive) req.srv.markRestartNeeded();
      const config = await req.srv.mcDataService.updateConfig(changes, { raw });
      res.json({ ok: true, config, changed: Object.keys(changes), restartRequired: req.srv.needsRestart(summary) });
    })
  );

  app.get(
    "/api/gamerules",
    requireAuth,
    requireConfigOrConsole,
    asyncRoute(async (req, res) => {
      const summary = await req.srv.dockerService.getServerSummary();
      const online = summary.state === "Running";
      const values = online ? await req.srv.readGamerules(summary.startedAt, req.query.refresh === "1") : {};
      res.json({
        online,
        groups: GROUPS,
        rules: GAMERULES.map((spec) => ({ ...spec, value: values[spec.key] ?? null })),
      });
    })
  );

  app.put(
    "/api/gamerules",
    requireAuth,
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
      const summary = await req.srv.dockerService.getServerSummary();
      if (summary.state !== "Running") {
        return res.status(409).json({ error: "Start the server to change game rules." });
      }
      const output = await req.srv.rconService.sendCommand(`gamerule ${spec.key} ${value}`);
      const saved = parseGameruleResponse(output, spec);
      if (saved === null) {
        return res.status(502).json({ error: `The server refused this change: ${output || "no answer"}` });
      }
      if (req.srv.gameruleCache) req.srv.gameruleCache.values[spec.key] = saved;
      return res.json({ ok: true, key: spec.key, value: saved });
    })
  );

  // File manager for the whole Minecraft folder (files_manage)
  const requireFiles = [requireAuth, auth.requirePermission("files_manage")];
  const fmRoute = (handler) => [
    ...requireFiles,
    asyncRoute(async (req, res) => res.json({ ok: true, ...(await handler(req)) })),
  ];

  app.get("/api/fm/list", fmRoute((req) => req.srv.fileManager.list(req.query.path)));
  app.get("/api/fm/search", fmRoute((req) => req.srv.fileManager.search(req.query.path, req.query.q)));
  app.get("/api/fm/content", fmRoute((req) => req.srv.fileManager.readText(req.query.path)));
  app.put(
    "/api/fm/content",
    ...requireFiles,
    express.text({ type: () => true, limit: MAX_EDIT_BYTES }),
    asyncRoute(async (req, res) => {
      const result = await req.srv.fileManager.writeText(
        req.query.path,
        typeof req.body === "string" ? req.body : "",
        { version: req.query.version, force: req.query.force === "1" }
      );
      res.json({ ok: true, ...result });
    })
  );
  app.post("/api/fm/create", fmRoute((req) => req.srv.fileManager.createEntry(req.body?.path, req.body?.type)));
  app.post("/api/fm/move", fmRoute((req) => req.srv.fileManager.move(req.body?.items)));
  app.post("/api/fm/delete", fmRoute((req) => req.srv.fileManager.remove(req.body?.paths, req.user.username)));
  app.post(
    "/api/fm/copy",
    ...requireFiles,
    asyncRoute((req, res) => runLongTask(req, res, "file-copy", () => req.srv.fileManager.copy(req.body?.items)))
  );
  app.post(
    "/api/fm/extract",
    ...requireFiles,
    asyncRoute((req, res) =>
      runLongTask(req, res, "file-extract", (onStep) => req.srv.fileManager.extract(req.body?.path, { onStep }))
    )
  );
  app.put(
    "/api/fm/upload",
    fmRoute((req) =>
      req.srv.fileManager.uploadChunk({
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
  app.delete("/api/fm/upload/:id", fmRoute((req) => req.srv.fileManager.cancelUpload(req.params.id)));
  app.get("/api/fm/trash", fmRoute((req) => req.srv.fileManager.listTrash()));
  app.post("/api/fm/trash/:id/restore", fmRoute((req) => req.srv.fileManager.restoreFromTrash(req.params.id)));
  app.delete("/api/fm/trash/:id", fmRoute((req) => req.srv.fileManager.purgeTrash(req.params.id)));
  app.delete("/api/fm/trash", fmRoute((req) => req.srv.fileManager.purgeTrash()));
  app.get(
    "/api/fm/download",
    ...requireFiles,
    asyncRoute(async (req, res, next) => {
      const item = await req.srv.fileManager.openDownload(req.query.path);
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
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const result = await req.srv.worldFilesService.initWorldUpload(req.body || {});
      res.json({ ok: true, ...result });
    })
  );

  app.post(
    "/api/world/upload/chunk",
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const uploadId = req.query.uploadId || req.headers["x-upload-id"];
      const chunkIndex = req.query.chunkIndex ?? req.headers["x-chunk-index"];
      const result = await req.srv.worldFilesService.saveWorldChunk({
        uploadId,
        chunkIndex,
        stream: req,
      });
      res.json({ ok: true, ...result });
    })
  );

  app.post(
    "/api/world/upload/complete",
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute((req, res) =>
      runLongTask(req, res, "world-upload", (onStep) =>
        req.srv.worldFilesService.completeWorldUpload(req.body?.uploadId, req.user.username, { onStep })
      )
    )
  );

  app.delete(
    "/api/world/upload/:uploadId",
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const result = await req.srv.worldFilesService.abortWorldUpload(req.params.uploadId);
      res.json({ ok: true, ...result });
    })
  );

  app.post(
    "/api/world/reset",
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute((req, res) =>
      runLongTask(req, res, "world-reset", (onStep) =>
        req.srv.worldFilesService.resetWorld({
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
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const mods = await req.srv.worldFilesService.listMods();
      res.json({ mods });
    })
  );

  app.post(
    "/api/mods/upload",
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const filename = req.query.filename || req.headers["x-filename"];
      const result = await req.srv.worldFilesService.uploadMod({
        filename,
        stream: req,
      });
      req.srv.markRestartNeeded();
      res.json({ ok: true, ...result });
    })
  );

  app.delete(
    "/api/mods/:filename",
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const result = await req.srv.worldFilesService.deleteMod(req.params.filename);
      req.srv.markRestartNeeded();
      res.json({ ok: true, ...result });
    })
  );

  // Legacy aliases kept for backward compatibility
  app.get(
    "/api/plugins",
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const plugins = await req.srv.worldFilesService.listMods();
      res.json({ plugins });
    })
  );

  app.post(
    "/api/plugins/upload",
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const filename = req.query.filename || req.headers["x-filename"];
      const result = await req.srv.worldFilesService.uploadMod({
        filename,
        stream: req,
      });
      req.srv.markRestartNeeded();
      res.json({ ok: true, ...result });
    })
  );

  app.delete(
    "/api/plugins/:filename",
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const result = await req.srv.worldFilesService.deleteMod(req.params.filename);
      req.srv.markRestartNeeded();
      res.json({ ok: true, ...result });
    })
  );

  app.get(
    "/api/files/configs",
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const files = await req.srv.worldFilesService.listScopedConfigFiles();
      res.json({ files });
    })
  );

  app.get(
    "/api/files/configs/content",
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const file = await req.srv.worldFilesService.readScopedConfigFile(req.query.path);
      res.json(file);
    })
  );

  app.put(
    "/api/files/configs/content",
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const result = await req.srv.worldFilesService.writeScopedConfigFile(
        req.body?.path,
        req.body?.content,
        { force: req.body?.force === true }
      );
      req.srv.markRestartNeeded();
      res.json(result);
    })
  );

  // Progress of background backups, restores and world changes (backup_manage)
  app.get(
    "/api/jobs/current",
    requireAuth,
    requireJobs,
    (req, res) => {
      res.json({ job: jobService.getCurrent() });
    }
  );

  app.get(
    "/api/jobs/:id",
    requireAuth,
    requireJobs,
    (req, res) => {
      const job = jobService.get(req.params.id);
      if (!job) {
        return res.status(404).json({ error: "Job not found. The panel may have restarted." });
      }
      return res.json({ job });
    }
  );

  function assertGdriveAccountAccess(user, accountId) {
    const id = Number(accountId);
    if (!Number.isInteger(id) || id <= 0) {
      const err = new Error("Invalid Google Drive account id");
      err.statusCode = 400;
      throw err;
    }
    const account = db.getGdriveAccountById(id);
    if (!account) {
      const err = new Error("Google Drive account not found");
      err.statusCode = 404;
      throw err;
    }
    if (user.role !== "admin" && account.userId !== user.id) {
      const err = new Error("You cannot use another user's Google Drive account");
      err.statusCode = 403;
      throw err;
    }
    return account;
  }

  // Google Drive OAuth & connected accounts (per user, backup_manage permission)
  app.get(
    "/api/gdrive/status",
    requireAuth,
    auth.requirePermission("backup_manage"),
    (req, res) => {
      res.json({
        ...gdriveService.getPublicConfig(),
        accounts: db.listGdriveAccountsForUser(req.user.id),
      });
    }
  );

  app.get(
    "/api/gdrive/connect",
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const authUrl = gdriveService.buildAuthUrl({ userId: req.user.id, serverId: req.srv.id });
      res.redirect(authUrl);
    })
  );

  app.get(
    "/api/gdrive/callback",
    asyncRoute(async (req, res) => {
      const user = auth.getSessionFromRequest(req);
      if (!user) {
        return res.redirect("/?gdrive_error=session");
      }
      if (req.query.error) {
        const msg = String(req.query.error).slice(0, 80);
        return res.redirect(`/?gdrive_error=${encodeURIComponent(msg)}#servers`);
      }
      try {
        const { serverId } = await gdriveService.handleOAuthCallback({
          code: req.query.code,
          state: req.query.state,
          expectedUserId: user.id,
        });
        return res.redirect(`/?gdrive=connected#s/${encodeURIComponent(serverId)}/backups`);
      } catch (err) {
        const msg = String(err.message || "callback_failed").slice(0, 120);
        return res.redirect(`/?gdrive_error=${encodeURIComponent(msg)}#servers`);
      }
    })
  );

  app.delete(
    "/api/gdrive/accounts/:id",
    requireAuth,
    auth.requirePermission("backup_manage"),
    (req, res) => {
      const result = db.deleteGdriveAccount(req.params.id, {
        userId: req.user.id,
        isAdmin: req.user.role === "admin",
      });
      res.json({ ok: true, ...result });
    }
  );

  // Backups & weekly schedule (backup_manage)
  app.get(
    "/api/backups/settings",
    requireAuth,
    auth.requirePermission("backup_manage"),
    (req, res) => {
      res.json({ settings: req.srv.backupService.getSettings() });
    }
  );

  app.put(
    "/api/backups/settings",
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const validated = req.srv.backupService.validateSettings(req.body);
      if (validated.gdriveAccountId) {
        assertGdriveAccountAccess(req.user, validated.gdriveAccountId);
      }
      const { maxBackups } = validated;
      const wouldDelete =
        maxBackups === undefined ? [] : req.srv.backupService.previewRetention(maxBackups);
      if (wouldDelete.length > 0 && req.body.confirmPrune !== true) {
        return res.status(409).json({
          error: `This limit would permanently delete ${wouldDelete.length} backup(s)`,
          wouldDelete,
        });
      }
      const settings = req.srv.backupService.updateSettings(validated);
      const pruned = await req.srv.backupService.enforceRetention();
      return res.json({ ok: true, settings, pruned });
    })
  );

  app.get(
    "/api/backups",
    requireAuth,
    auth.requirePermission("backup_manage"),
    (req, res) => {
      res.json({
        backups: req.srv.backupService.listBackups(),
        settings: req.srv.backupService.getSettings(),
        busy: req.srv.backupService.isBusy(),
      });
    }
  );

  app.post(
    "/api/backups",
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute((req, res) => {
      const uploadToGdriveAccountId = req.body?.uploadToGdriveAccountId
        ? Number(req.body.uploadToGdriveAccountId)
        : null;
      if (uploadToGdriveAccountId) {
        assertGdriveAccountAccess(req.user, uploadToGdriveAccountId);
      }
      return runLongTask(req, res, "backup", (onStep) =>
        req.srv.backupService.createBackup({
          type: "manual",
          createdBy: req.user.username,
          onStep,
          uploadToGdriveAccountId,
          deleteLocal: req.body?.deleteLocal === true,
        })
      );
    })
  );

  app.post(
    "/api/backups/:id/upload-gdrive",
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute((req, res) => {
      const settings = req.srv.backupService.getSettings();
      const accountId = req.body?.accountId || settings.gdriveAccountId;
      assertGdriveAccountAccess(req.user, accountId);
      const deleteLocal =
        req.body?.deleteLocal !== undefined ? req.body.deleteLocal === true : settings.deleteLocalAfterUpload;
      return runLongTask(req, res, "gdrive-upload", (onStep) =>
        req.srv.backupService.uploadBackupToDrive(req.params.id, {
          accountId: Number(accountId),
          deleteLocal,
          onStep,
        })
      );
    })
  );

  app.get(
    "/api/backups/:id/download",
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const { row, filePath } = await req.srv.backupService.getBackupForDownload(req.params.id);
      res.download(filePath, row.filename);
    })
  );

  app.delete(
    "/api/backups/:id",
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute(async (req, res) => {
      const result = await req.srv.backupService.deleteBackup(req.params.id);
      res.json({ ok: true, ...result });
    })
  );

  app.post(
    "/api/backups/:id/restore",
    requireAuth,
    auth.requirePermission("backup_manage"),
    asyncRoute((req, res) =>
      runLongTask(req, res, "restore", (onStep) =>
        req.srv.backupService.restoreBackup(req.params.id, req.user.username, { onStep })
      )
    )
  );

  // User & permission management (admin only)
  // Servers this account may open, with a quick status for the server picker.
  app.get(
    "/api/servers",
    requireAuth,
    asyncRoute(async (req, res) => {
      const isAdmin = req.user.role === "admin";
      const servers = await Promise.all(
        registry
          .list()
          .filter((config) => canOpenServer(req.user, config.id))
          .map(async (config) => {
            const bundle = registry.get(config.id);
            let state = "Unavailable";
            let players = null;
            try {
              const docker = bundle.dockerService;
              state = (await (docker.getServerState || docker.getServerSummary).call(docker)).state;
              if (state === "Running") {
                const ping = await Promise.race([
                  bundle.slpService.ping(),
                  new Promise((_, reject) => setTimeout(() => reject(new Error("slow")), 1500)),
                ]);
                players = { online: ping.online, max: ping.max };
              }
            } catch {
              // Shown as unavailable or without a player count
            }
            const { id, name, game, versionLabel, publicAddress, lanAddress, showModpack } = config;
            return {
              id, name, game, versionLabel, publicAddress, lanAddress, showModpack, state, players,
              permissions: permissionsOn(req.user, id),
              ...(isAdmin ? { config } : {}),
            };
          })
      );
      res.json({ servers });
    })
  );

  app.post(
    "/api/servers",
    requireAuth,
    auth.requireAdmin,
    asyncRoute(async (req, res) => res.status(201).json({ ok: true, server: await registry.add(req.body) }))
  );
  app.put(
    "/api/servers/:id",
    requireAuth,
    auth.requireAdmin,
    asyncRoute(async (req, res) => res.json({ ok: true, server: await registry.update(req.params.id, req.body) }))
  );
  app.delete("/api/servers/:id", requireAuth, auth.requireAdmin, (req, res) => {
    registry.remove(req.params.id);
    res.json({ ok: true });
  });

  // { serverId: [permissions] or null } from the request, limited to servers that exist.
  function readServerAccess(body) {
    if (body?.servers === undefined) return undefined;
    if (!body.servers || typeof body.servers !== "object" || Array.isArray(body.servers)) {
      const err = new Error("servers must map server ids to permission lists");
      err.statusCode = 400;
      throw err;
    }
    for (const [id, perms] of Object.entries(body.servers)) {
      if (!registry.has(id) || (perms !== null && !Array.isArray(perms))) {
        const err = new Error(`Unknown server or invalid permissions: ${id}`);
        err.statusCode = 400;
        throw err;
      }
    }
    return body.servers;
  }

  app.get("/api/users", requireAuth, auth.requireAdmin, (req, res) => {
    res.json({
      users: db.listUsers(),
      servers: registry.list().map(({ id, name }) => ({ id, name })),
      allPermissions: ALL_PERMISSIONS,
      presets: PERMISSION_PRESETS,
    });
  });

  app.post("/api/users", requireAuth, auth.requireAdmin, (req, res) => {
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

    const servers = readServerAccess(req.body);
    const user = db.createUser({
      username,
      passwordHash: hashPassword(password),
      role,
      permissions,
      servers,
    });
    return res.status(201).json({ ok: true, user });
  });

  app.put("/api/users/:id", requireAuth, auth.requireAdmin, (req, res) => {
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
      servers: readServerAccess(req.body),
      isActive: req.body?.isActive,
    });
    return res.json({ ok: true, user });
  });

  app.post("/api/users/:id/reset-password", requireAuth, auth.requireAdmin, (req, res) => {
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

  app.delete("/api/users/:id", requireAuth, auth.requireAdmin, (req, res) => {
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

  const renderPublicPage = (filename) =>
    asyncRoute(async (_req, res) => {
      const tpl = await fs.readFile(path.join(__dirname, "../public", filename), "utf8");
      const html = tpl
        .replaceAll("{{PANEL_APP_NAME}}", escapeHtml(panelAppName))
        .replaceAll("{{PANEL_HOST}}", escapeHtml(panelHostLabel))
        .replaceAll("{{PANEL_CONTACT_EMAIL}}", escapeHtml(panelContactEmail));
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      return res.send(html);
    });

  app.get("/privacy", renderPublicPage("privacy.html"));
  app.get("/terms", renderPublicPage("terms.html"));

  const NO_CACHE_ASSETS = new Set(["index.html", "app.js", "files.js", "settings.js", "servers.js", "styles.css"]);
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

  const main = registry.get(DEFAULT_SERVER_ID);
  return {
    app,
    db,
    auth,
    registry,
    dockerService: main?.dockerService,
    rconService: main?.rconService,
    slpService: main?.slpService,
    mcDataService: main?.mcDataService,
    backupService: main?.backupService,
    worldFilesService: main?.worldFilesService,
  };
}

// With `registry`, ?server= picks the server; otherwise `dockerService` is the only one ("main").
function attachConsoleServer(server, { auth, dockerService, registry, checkIntervalMs = 3000 }) {
  const canViewConsole = (user, serverId) =>
    user.role === "admin" || Boolean(user.servers?.[serverId]?.includes("console_view"));
  const serverIdOf = (req) =>
    new URL(req.url, "http://localhost").searchParams.get("server") || DEFAULT_SERVER_ID;
  const dockerFor = (req) => (registry ? registry.get(serverIdOf(req))?.dockerService : dockerService);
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
    if (!canViewConsole(user, serverIdOf(req)) || !dockerFor(req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req, user);
    });
  });

  wss.on("connection", (ws, req) => {
    const dockerService = dockerFor(req);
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
        if (!user || !canViewConsole(user, serverIdOf(req))) {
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
  const { app, auth, registry } = createApp();
  registry.startSchedulers();

  const server = http.createServer(app);
  attachConsoleServer(server, { auth, registry });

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
