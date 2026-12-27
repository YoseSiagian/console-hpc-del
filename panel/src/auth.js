"use strict";

const crypto = require("crypto");
const net = require("net");
const { publicUser } = require("./db");

const COOKIE_NAME = "mc_panel_session";
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 5;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt:${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (typeof password !== "string" || typeof storedHash !== "string") {
    return false;
  }
  const parts = storedHash.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") {
    return false;
  }
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex || expectedHex.length !== 128) {
    return false;
  }
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHex, "hex");
    if (derived.length !== expected.length) {
      return false;
    }
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

// Ties a session to the current password, so changing the password ends older sessions.
function passwordVersion(user, secret) {
  return crypto
    .createHmac("sha256", secret)
    .update(String(user.passwordHash))
    .digest("base64url")
    .slice(0, 16);
}

function signSession(user, secret) {
  const payload = Buffer.from(
    JSON.stringify({
      uid: user.id,
      u: user.username,
      pv: passwordVersion(user, secret),
      exp: Date.now() + SESSION_TTL_MS,
    }),
    "utf8"
  ).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifySessionToken(token, secret) {
  if (typeof token !== "string" || typeof secret !== "string" || !secret) {
    return null;
  }
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0) {
    return null;
  }
  const payload = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!payload || !sig) {
    return null;
  }
  const expectedSig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data || typeof data.uid !== "number" || typeof data.u !== "string" || typeof data.exp !== "number") {
      return null;
    }
    if (data.exp <= Date.now()) {
      return null;
    }
    return { uid: data.uid, username: data.u, pv: data.pv, exp: data.exp };
  } catch {
    return null;
  }
}

function parseCookies(headerValue) {
  const out = {};
  if (!headerValue || typeof headerValue !== "string") {
    return out;
  }
  for (const part of headerValue.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

const DEFAULT_TRUSTED_PROXIES = "127.0.0.1,::1";

function normalizeIp(ip) {
  return String(ip || "").replace(/^::ffff:(?=\d+\.)/i, "");
}

// Takes comma-separated IPs or CIDR ranges and returns (ip) => boolean.
function createProxyTrust(list) {
  const blocks = new net.BlockList();
  for (const item of String(list ?? DEFAULT_TRUSTED_PROXIES).split(",")) {
    const entry = item.trim();
    if (!entry) continue;
    const [address, prefix] = entry.split("/");
    const version = net.isIP(address);
    if (!version) throw new Error(`PANEL_TRUSTED_PROXIES has an invalid address: ${entry}`);
    blocks.addSubnet(
      address,
      prefix === undefined ? (version === 4 ? 32 : 128) : Number(prefix),
      version === 4 ? "ipv4" : "ipv6"
    );
  }
  return (ip) => {
    const clean = normalizeIp(ip);
    const version = net.isIP(clean);
    return version !== 0 && blocks.check(clean, version === 4 ? "ipv4" : "ipv6");
  };
}

// Anyone can send these headers, so they only count when our own proxy made the connection.
function getClientIp(req, isTrustedProxy = createProxyTrust()) {
  const peer = normalizeIp(req.socket?.remoteAddress);
  if (!isTrustedProxy(peer)) {
    return peer || "unknown";
  }
  const cfIp = req.headers?.["cf-connecting-ip"];
  if (typeof cfIp === "string" && cfIp.trim()) {
    return cfIp.trim();
  }
  return normalizeIp(req.ip) || peer;
}

function createRateLimiter({ windowMs = RATE_WINDOW_MS, maxFailures = MAX_FAILURES } = {}) {
  const attempts = new Map();

  function prune(key, now) {
    const list = attempts.get(key);
    if (!list) return [];
    const fresh = list.filter((ts) => now - ts < windowMs);
    if (fresh.length === 0) {
      attempts.delete(key);
    } else {
      attempts.set(key, fresh);
    }
    return fresh;
  }

  return {
    isBlocked(key) {
      const now = Date.now();
      const fresh = prune(key, now);
      if (fresh.length < maxFailures) {
        return { blocked: false, retryAfterSec: 0 };
      }
      const oldest = fresh[0];
      const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
      return { blocked: true, retryAfterSec };
    },
    recordFailure(key) {
      const now = Date.now();
      const fresh = prune(key, now);
      fresh.push(now);
      attempts.set(key, fresh);
    },
    reset(key) {
      attempts.delete(key);
    },
    resetAll() {
      attempts.clear();
    },
  };
}

function createAuth({ db, sessionSecret, isTrustedProxy = createProxyTrust() }) {
  if (!db || !sessionSecret) {
    throw new Error("db and sessionSecret must be provided");
  }
  const limiter = createRateLimiter();
  let warnedUntrustedProxy = false;

  function rateKey(req, username) {
    if (
      !warnedUntrustedProxy &&
      req.headers?.["cf-connecting-ip"] &&
      !isTrustedProxy(req.socket?.remoteAddress)
    ) {
      warnedUntrustedProxy = true;
      console.warn(
        `[mc-panel auth] Ignoring CF-Connecting-IP from ${normalizeIp(req.socket?.remoteAddress)}. ` +
          "If that is your Cloudflare tunnel, add it to PANEL_TRUSTED_PROXIES."
      );
    }
    const ip = getClientIp(req, isTrustedProxy);
    const userPart = String(username || "").trim().toLowerCase() || "*";
    return `${ip}:${userPart}`;
  }

  function getSessionFromRequest(req) {
    const cookies = parseCookies(req.headers?.cookie);
    const token = cookies[COOKIE_NAME];
    const parsed = verifySessionToken(token, sessionSecret);
    if (!parsed) return null;
    const user = db.getUserById(parsed.uid);
    if (!user || !user.isActive) return null;
    if (parsed.pv !== passwordVersion(user, sessionSecret)) return null;
    return user;
  }

  function requireAuth(req, res, next) {
    const user = getSessionFromRequest(req);
    if (!user) {
      return res.status(401).json({ error: "Authentication required" });
    }
    req.user = user;
    return next();
  }

  function requireAdmin(req, res, next) {
    if (!req.user) {
      return res.status(401).json({ error: "Authentication required" });
    }
    if (req.user.role !== "admin") {
      return res.status(403).json({ error: "Admin permission required" });
    }
    return next();
  }

  function requirePermission(permission) {
    return (req, res, next) => {
      if (!req.user) {
        return res.status(401).json({ error: "Authentication required" });
      }
      // Routes about one server get that server's permissions from the server middleware.
      const perms = req.serverPermissions || req.user.permissions;
      if (req.user.role === "admin" || perms.includes(permission)) {
        return next();
      }
      return res.status(403).json({ error: `Missing permission: ${permission}` });
    };
  }

  function requireAnyPermission(permissions) {
    const allowed = Array.isArray(permissions) ? permissions : [permissions];
    return (req, res, next) => {
      if (!req.user) {
        return res.status(401).json({ error: "Authentication required" });
      }
      if (
        req.user.role === "admin" ||
        allowed.some((perm) => (req.serverPermissions || req.user.permissions).includes(perm))
      ) {
        return next();
      }
      return res.status(403).json({ error: `Missing permission: ${allowed.join(" or ")}` });
    };
  }

  function buildCookieHeader(value, req, maxAgeSec) {
    const isSecure = Boolean(req.secure || req.headers["x-forwarded-proto"] === "https");
    const parts = [
      `${COOKIE_NAME}=${encodeURIComponent(value)}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${maxAgeSec}`,
    ];
    if (isSecure) {
      parts.push("Secure");
    }
    return parts.join("; ");
  }

  function handleLogin(req, res) {
    const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
    const password = req.body?.password;
    const key = rateKey(req, username);

    const blockState = limiter.isBlocked(key);
    if (blockState.blocked) {
      res.setHeader("Retry-After", String(blockState.retryAfterSec));
      return res.status(429).json({
        error: `Too many failed login attempts for this user. Try again in ${blockState.retryAfterSec}s.`,
      });
    }

    const user = db.getUserByUsername(username);
    if (!user || !user.isActive || !verifyPassword(password, user.passwordHash)) {
      limiter.recordFailure(key);
      return res.status(401).json({ error: "Invalid username or password" });
    }

    limiter.reset(key);
    const token = signSession(user, sessionSecret);
    res.setHeader("Set-Cookie", buildCookieHeader(token, req, Math.floor(SESSION_TTL_MS / 1000)));
    return res.json({ ok: true, user: publicUser(user) });
  }

  function handleChangePassword(req, res) {
    const { currentPassword, newPassword } = req.body || {};
    const activeUser = db.getUserById(req.user.id);
    if (!activeUser || !activeUser.isActive) {
      return res.status(401).json({ error: "Session user not found" });
    }
    if (!verifyPassword(currentPassword, activeUser.passwordHash)) {
      return res.status(401).json({ error: "Current password is incorrect" });
    }
    if (typeof newPassword !== "string" || newPassword.length < 8 || newPassword.length > 128) {
      return res.status(400).json({ error: "New password must be 8-128 characters" });
    }

    const nextHash = hashPassword(newPassword);
    const updated = db.updateUserPassword(activeUser.id, nextHash);
    limiter.reset(rateKey(req, activeUser.username));

    const token = signSession(db.getUserById(activeUser.id), sessionSecret);
    res.setHeader("Set-Cookie", buildCookieHeader(token, req, Math.floor(SESSION_TTL_MS / 1000)));
    return res.json({ ok: true, user: updated });
  }

  function handleLogout(req, res) {
    res.setHeader("Set-Cookie", buildCookieHeader("", req, 0));
    return res.json({ ok: true });
  }

  function handleMe(req, res) {
    const user = getSessionFromRequest(req);
    if (!user) {
      return res.status(401).json({ authenticated: false });
    }
    return res.json({ authenticated: true, user: publicUser(user) });
  }

  return {
    requireAuth,
    requireAdmin,
    requirePermission,
    requireAnyPermission,
    getSessionFromRequest,
    handleLogin,
    handleChangePassword,
    handleLogout,
    handleMe,
  };
}

module.exports = {
  COOKIE_NAME,
  hashPassword,
  verifyPassword,
  signSession,
  verifySessionToken,
  createProxyTrust,
  getClientIp,
  createRateLimiter,
  createAuth,
};
