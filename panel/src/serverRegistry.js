"use strict";

const fs = require("fs/promises");
const path = require("path");

const { DEFAULT_SERVER_ID } = require("./db");
const { createDockerService } = require("./dockerService");
const { createRconService } = require("./rconService");
const { createSlpService } = require("./slpService");
const { createMcDataService } = require("./mcDataService");
const { createMetricsService } = require("./metricsService");
const { createBackupService } = require("./backupService");
const { createWorldFilesService } = require("./worldFilesService");
const { createFileManagerService } = require("./fileManagerService");

const ID_RE = /^[a-z0-9][a-z0-9-]{1,30}$/;
const CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
const ADDRESS_RE = /^[A-Za-z0-9.:-]{0,120}$/;
const GAMES = new Set(["minecraft"]);

function fail(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function cleanText(value, label, max, { required = false } = {}) {
  if (value === undefined) return undefined;
  const text = String(value ?? "").trim();
  if (required && !text) throw fail(`${label} cannot be empty`);
  if (text.length > max || /[\r\n]/.test(text)) throw fail(`${label} can have at most ${max} characters on one line`);
  return text;
}

function cleanPort(value, label) {
  if (value === undefined) return undefined;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail(`${label} must be a port from 1 to 65535`);
  return port;
}

function matching(value, re, label) {
  if (value === undefined) return undefined;
  const text = String(value ?? "").trim();
  if (!re.test(text)) throw fail(`${label} is not valid`);
  return text;
}

// The servers the panel manages, each with its own set of services.
function createServerRegistry({
  db,
  docker,
  gdriveService = null,
  panelDataDir,
  backupsRoot,
  allowedRoots,
  depsFor = () => ({}),
  env = process.env,
  onChange = () => {},
  decorate = () => {},
}) {
  const bundles = new Map();
  let schedulersRunning = false;
  const roots = allowedRoots.map((r) => path.posix.normalize(r).replace(/\/+$/, ""));

  // A server's data folder must sit inside a folder the panel container has mounted.
  async function cleanDataDir(value) {
    if (value === undefined) return undefined;
    const dir = String(value ?? "").trim();
    const normalized = path.posix.normalize(dir).replace(/\/+$/, "");
    // Linux paths in the container; drive letters only so the tests also run on Windows.
    const isAbsolute = dir.startsWith("/") || /^[A-Za-z]:\//.test(dir);
    if (!isAbsolute || dir.includes("\0") || normalized !== dir.replace(/\/+$/, "")) {
      throw fail("Data folder must be a full path such as /servers/survival");
    }
    if (!roots.some((root) => normalized === root || normalized.startsWith(`${root}/`))) {
      throw fail(`Data folder must be inside ${roots.join(" or ")}`);
    }
    const st = await fs.stat(normalized).catch(() => null);
    if (!st?.isDirectory()) throw fail(`Data folder ${normalized} does not exist in the panel container`);
    return normalized;
  }

  async function cleanInput(input, { isNew }) {
    if (!input || typeof input !== "object") throw fail("Invalid server details");
    const out = {
      name: cleanText(input.name, "Name", 60, { required: isNew || input.name !== undefined }),
      game: input.game === undefined ? undefined : String(input.game),
      versionLabel: cleanText(input.versionLabel, "Version", 60),
      container: matching(input.container, CONTAINER_RE, "Container name"),
      dataDir: await cleanDataDir(input.dataDir),
      slpHost: matching(input.slpHost, HOST_RE, "Status address"),
      slpPort: cleanPort(input.slpPort, "Status port"),
      rconHost: matching(input.rconHost, HOST_RE, "RCON address"),
      rconPort: cleanPort(input.rconPort, "RCON port"),
      publicAddress: matching(input.publicAddress, ADDRESS_RE, "Public address"),
      lanAddress: matching(input.lanAddress, ADDRESS_RE, "LAN address"),
      showModpack: input.showModpack === undefined ? undefined : Boolean(input.showModpack),
    };
    if (out.game !== undefined && !GAMES.has(out.game)) throw fail("Only Minecraft servers are supported for now");
    if (isNew) {
      out.id = matching(input.id, ID_RE, "Server id (2-31 lowercase letters, digits or -)");
      if (db.getServer(out.id)) throw fail(`A server with id ${out.id} already exists`, 409);
      for (const key of ["container", "dataDir"]) {
        if (!out[key]) throw fail(`${key === "container" ? "Container name" : "Data folder"} is required`);
      }
      out.game = out.game || "minecraft";
      out.slpHost = out.slpHost || out.container;
      out.rconHost = out.rconHost || out.container;
      out.slpPort = out.slpPort || 25565;
      out.rconPort = out.rconPort || 25575;
    }
    return out;
  }

  // itzg/minecraft-server keeps the RCON password in the container's settings and in .rcon-cli.env,
  // so the panel never has to store it.
  async function readRconPassword(config) {
    if (config.id === DEFAULT_SERVER_ID && env.RCON_PASSWORD) return env.RCON_PASSWORD;
    try {
      const info = await docker.getContainer(config.container).inspect();
      const entry = (info?.Config?.Env || []).find((e) => e.startsWith("RCON_PASSWORD="));
      if (entry) return entry.slice("RCON_PASSWORD=".length);
    } catch {
      // Fall back to the file below
    }
    const file = await fs.readFile(path.join(config.dataDir, ".rcon-cli.env"), "utf8").catch(() => "");
    return file.match(/^password=(.*)$/m)?.[1]?.trim() || "";
  }

  const metricsFile = (id) => (panelDataDir ? path.join(panelDataDir, `metrics-${id}.json`) : null);

  function build(config) {
    const deps = depsFor(config.id) || {};
    const dockerService = deps.dockerService || createDockerService(docker, { container: config.container });
    const rconService =
      deps.rconService ||
      createRconService({ host: config.rconHost, port: config.rconPort, password: () => readRconPassword(config) });
    const slpService = deps.slpService || createSlpService({ host: config.slpHost, port: config.slpPort });
    const metricsService = deps.metricsService || createMetricsService({ dockerService, slpService, file: metricsFile(config.id) });
    const mcDataService = deps.mcDataService || createMcDataService(config.dataDir);
    const backupService =
      deps.backupService ||
      createBackupService({
        db: config.id === DEFAULT_SERVER_ID ? db : db.forServer(config.id),
        dockerService,
        rconService,
        gdriveService,
        serverId: config.id,
        mcDataDir: config.dataDir,
        backupsDir: config.id === DEFAULT_SERVER_ID ? backupsRoot : path.join(backupsRoot, config.id),
      });
    const worldFilesService =
      deps.worldFilesService ||
      createWorldFilesService({
        mcDataDir: config.dataDir,
        panelDataDir,
        dockerService,
        rconService,
        mcDataService,
        backupService,
      });

    // Remembers edits that a running server only picks up after a restart.
    let restartNeededSince = 0;
    const bundle = {
      id: config.id,
      config,
      dockerService,
      rconService,
      slpService,
      metricsService,
      mcDataService,
      backupService,
      worldFilesService,
      markRestartNeeded() {
        restartNeededSince = Date.now();
      },
      needsRestart: (server) =>
        server.state !== "Offline" && restartNeededSince > (Date.parse(server.startedAt) || 0),
    };
    bundle.fileManager = createFileManagerService({
      mcDataDir: config.dataDir,
      dockerService,
      backupService,
      onChange: (rel) => onChange(bundle, rel),
    });
    decorate(bundle);
    if (schedulersRunning) {
      backupService.startScheduler?.();
      metricsService.start?.();
    }
    return bundle;
  }

  function dispose(id) {
    const bundle = bundles.get(id);
    if (!bundle) return;
    bundles.delete(id);
    bundle.backupService.stopScheduler?.();
    bundle.metricsService?.stop?.();
    bundle.rconService.disconnect?.().catch(() => {});
  }

  return {
    ensureDefault(defaults) {
      if (!db.getServer(DEFAULT_SERVER_ID)) db.insertServer({ ...defaults, id: DEFAULT_SERVER_ID });
    },
    list: () => db.listServers(),
    has: (id) => Boolean(db.getServer(id)),
    get(id) {
      if (!bundles.has(id)) {
        const config = db.getServer(id);
        if (!config) return null;
        bundles.set(id, build(config));
      }
      return bundles.get(id);
    },
    async add(input) {
      const clean = await cleanInput(input, { isNew: true });
      return db.insertServer(clean);
    },
    async update(id, input) {
      if (!db.getServer(id)) throw fail("Server not found", 404);
      const clean = await cleanInput(input, { isNew: false });
      const updated = db.updateServer(id, clean);
      dispose(id);
      return updated;
    },
    remove(id) {
      if (!db.getServer(id)) throw fail("Server not found", 404);
      if (db.listServers().length <= 1) throw fail("The last server cannot be removed");
      dispose(id);
      db.deleteServer(id);
      if (metricsFile(id)) fs.rm(metricsFile(id), { force: true }).catch(() => {});
    },
    startSchedulers() {
      schedulersRunning = true;
      for (const { id } of db.listServers()) {
        const bundle = this.get(id);
        bundle.backupService.startScheduler?.();
        bundle.metricsService?.start?.();
      }
    },
  };
}

module.exports = { createServerRegistry };
