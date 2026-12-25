"use strict";

const { Rcon } = require("rcon-client");

function sanitizeCommand(rawCommand) {
  if (typeof rawCommand !== "string") {
    return "";
  }
  return rawCommand.trim().replace(/^\/+/, "").trim();
}

function stripMcColors(text) {
  return String(text || "").replace(/§[0-9a-fklmnor]/gi, "");
}

function parseListOutput(raw) {
  const clean = stripMcColors(raw).trim();
  const match = clean.match(/There are (\d+) of a max of (\d+) players online:(.*)/i);
  if (!match) {
    return { online: 0, max: 0, players: [], raw: clean };
  }
  const online = Number(match[1]);
  const max = Number(match[2]);
  const tail = (match[3] || "").trim();
  const players = tail
    ? tail
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean)
    : [];
  return { online, max, players, raw: clean };
}

function isUnknownCommandOutput(raw) {
  return /unknown(?: or incomplete)? command|incorrect argument|no permission|you do not have permission/i.test(
    String(raw || "")
  );
}

function parseTpsOutput(raw) {
  const clean = stripMcColors(raw).trim();
  let tps5s = null;
  let tps1m = null;
  let tps5m = null;
  let tps15m = null;
  let mspt = null;

  if (isUnknownCommandOutput(clean)) {
    return { tps5s, tps1m, tps5m, tps15m, raw: clean };
  }

  const labeledMatch = clean.match(/TPS from last\s*([^:]+):\s*([^\r\n]+)/i);
  const neoforgeMatch =
    clean.match(/Overall:\s*Mean tick time:\s*(\d+(?:\.\d+)?)\s*ms\.\s*Mean TPS:\s*(\d+(?:\.\d+)?)/i) ||
    clean.match(/Mean tick time:\s*(\d+(?:\.\d+)?)\s*ms\.\s*Mean TPS:\s*(\d+(?:\.\d+)?)/i);

  if (labeledMatch) {
    const labels = labeledMatch[1]
      .split(",")
      .map((s) => s.trim().toLowerCase());
    const values = labeledMatch[2]
      .split(",")
      .map((s) => {
        const m = s.match(/\*?\s*(\d+(?:\.\d+)?)/);
        return m ? Number(m[1]) : null;
      });

    for (let i = 0; i < labels.length; i += 1) {
      const val = values[i];
      if (!Number.isFinite(val)) continue;
      if (labels[i] === "5s") tps5s = val;
      else if (labels[i] === "1m") tps1m = val;
      else if (labels[i] === "5m") tps5m = val;
      else if (labels[i] === "15m") tps15m = val;
    }

    if (tps1m === null) {
      const firstValid = values.find((v) => Number.isFinite(v));
      if (firstValid !== undefined) tps1m = firstValid;
    }
  } else if (neoforgeMatch) {
    const parsedMspt = Number(neoforgeMatch[1]);
    const parsedTps = Number(neoforgeMatch[2]);
    if (Number.isFinite(parsedMspt)) mspt = parsedMspt;
    if (Number.isFinite(parsedTps)) tps1m = parsedTps;
  } else {
    const afterColon = clean.includes(":") ? clean.slice(clean.indexOf(":") + 1) : clean;
    const nums = [...afterColon.matchAll(/\*?\s*(\d+(?:\.\d+)?)/g)]
      .map((m) => Number(m[1]))
      .filter((v) => Number.isFinite(v));
    if (nums.length > 0) {
      tps1m = nums[0] ?? null;
      tps5m = nums[1] ?? null;
      tps15m = nums[2] ?? null;
    }
  }

  const result = {
    tps5s,
    tps1m,
    tps5m,
    tps15m,
    raw: clean,
  };
  if (mspt !== null) {
    result.mspt = mspt;
  }
  return result;
}

function createRconService({
  host,
  port,
  password,
  timeout = 4000,
  idleTimeoutMs = 4 * 60 * 1000,
  connectFn,
}) {
  // `password` may be a function, so the password can be read when it is needed.
  const rawConnect = connectFn || ((opts) => Rcon.connect(opts));
  const connect = async (opts) =>
    rawConnect({ ...opts, password: typeof opts.password === "function" ? await opts.password() : opts.password });

  let client = null;
  let connectingPromise = null;
  let queue = Promise.resolve();
  let idleTimer = null;
  let cachedTps = null;
  let cachedTpsAt = 0;

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function resetIdleTimer() {
    clearIdleTimer();
    if (idleTimeoutMs > 0 && client) {
      idleTimer = setTimeout(() => {
        disconnect().catch(() => {});
      }, idleTimeoutMs);
      if (idleTimer.unref) idleTimer.unref();
    }
  }

  function attachClientListeners(c) {
    if (!c || typeof c.on !== "function") return;
    c.on("end", () => {
      if (client === c) {
        client = null;
        clearIdleTimer();
      }
    });
    c.on("error", () => {
      if (client === c) {
        client = null;
        clearIdleTimer();
      }
    });
  }

  async function ensureConnected() {
    if (client && (!client.socket || !client.socket.destroyed)) {
      return client;
    }
    client = null;
    if (connectingPromise) {
      return connectingPromise;
    }
    connectingPromise = (async () => {
      const c = await connect({ host, port, password, timeout });
      attachClientListeners(c);
      client = c;
      return c;
    })();
    try {
      return await connectingPromise;
    } finally {
      connectingPromise = null;
    }
  }

  async function disconnect() {
    clearIdleTimer();
    cachedTps = null;
    cachedTpsAt = 0;
    if (connectingPromise) {
      try {
        await connectingPromise;
      } catch {
        // Ignore pending connect error during disconnect
      }
    }
    const c = client;
    client = null;
    if (c && typeof c.end === "function") {
      try {
        await c.end();
      } catch {
        // Ignore close errors
      }
    }
  }

  function isTimeoutError(err) {
    return /timeout|timed out/i.test(String(err?.message || ""));
  }

  function timeoutError() {
    const err = new Error(
      "The server did not answer in time. The command may still have run, so check before sending it again."
    );
    err.statusCode = 504;
    return err;
  }

  // rcon-client fixes its timeout per connection, so slow commands get their own.
  async function sendOnOwnConnection(cmd, timeoutMs) {
    const c = await connect({ host, port, password, timeout: timeoutMs });
    // Without a listener an "error" event would crash the process.
    if (typeof c.on === "function") c.on("error", () => {});
    try {
      return await c.send(cmd);
    } catch (err) {
      throw isTimeoutError(err) ? timeoutError() : err;
    } finally {
      Promise.resolve(c.end?.()).catch(() => {});
    }
  }

  async function sendCommand(rawCommand, { timeoutMs } = {}) {
    const cmd = sanitizeCommand(rawCommand);
    if (!cmd) {
      const err = new Error("Command cannot be empty");
      err.statusCode = 400;
      throw err;
    }
    if (/[\r\n]/.test(cmd)) {
      const err = new Error("Single-line commands only");
      err.statusCode = 400;
      throw err;
    }

    const run = queue.then(async () => {
      if (timeoutMs) {
        const response = await sendOnOwnConnection(cmd, timeoutMs);
        return stripMcColors(response || "").trim();
      }
      clearIdleTimer();
      try {
        let c = await ensureConnected();
        try {
          const response = await c.send(cmd);
          return stripMcColors(response || "").trim();
        } catch (err) {
          if (client === c) {
            client = null;
          }
          const closing =
            c && typeof c.end === "function" ? c.end().catch(() => {}) : Promise.resolve();
          if (isTimeoutError(err)) {
            // It may already have run, so sending it again could run it twice.
            throw timeoutError();
          }
          await closing;
          if (cmd.toLowerCase() === "stop") {
            throw err;
          }
          c = await ensureConnected();
          const retryResponse = await c.send(cmd);
          return stripMcColors(retryResponse || "").trim();
        }
      } finally {
        if (client) {
          resetIdleTimer();
        }
      }
    });

    queue = run.catch(() => {});
    return run;
  }

  function isConnected() {
    return Boolean(client && (!client.socket || !client.socket.destroyed));
  }

  function getCachedTps() {
    if (!cachedTps) return null;
    return { ...cachedTps, cached: true };
  }

  async function getTps({ force = false, cacheTtlMs = 45_000 } = {}) {
    const now = Date.now();
    if (!force && cachedTps && now - cachedTpsAt < cacheTtlMs) {
      return { ...cachedTps, cached: true };
    }
    let parsed = { tps5s: null, tps1m: null, tps5m: null, tps15m: null, raw: "" };
    for (const cmd of ["spark tps", "neoforge tps", "tps"]) {
      const raw = await sendCommand(cmd);
      parsed = parseTpsOutput(raw);
      if (!isUnknownCommandOutput(raw) && Number.isFinite(parsed.tps1m)) {
        break;
      }
    }
    const entry = {
      ...parsed,
      updatedAt: new Date().toISOString(),
    };
    cachedTps = entry;
    cachedTpsAt = Date.now();
    return { ...entry, cached: false };
  }

  async function listPlayers() {
    const raw = await sendCommand("list");
    return parseListOutput(raw);
  }

  return {
    sendCommand,
    listPlayers,
    disconnect,
    isConnected,
    getCachedTps,
    getTps,
  };
}

module.exports = {
  sanitizeCommand,
  stripMcColors,
  parseListOutput,
  parseTpsOutput,
  createRconService,
};
