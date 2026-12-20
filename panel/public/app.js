"use strict";

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const CHUNK_SIZE_BYTES = 20 * 1024 * 1024; // 20 MB per chunk (safe under Cloudflare 100 MB limit)

const PERM_LABELS = {
  view_dashboard: "Lihat Status & Online Players",
  power_start: "Start Server",
  power_stop: "Stop & Restart Server",
  console_view: "Lihat Live Console",
  console_send: "Kirim Command RCON & Game Rules",
  players_manage: "Kelola Pemain (Gamemode, TP, Ban, OP, Whitelist)",
  config_edit: "Edit server.properties & Game Rules",
  backup_manage: "Kelola Backup, Upload World, Plugins & Files",
};

const PRESETS = {
  friend: ["view_dashboard", "power_start", "power_stop"],
  friend_start: ["view_dashboard", "power_start"],
  moderator: [
    "view_dashboard",
    "power_start",
    "power_stop",
    "console_view",
    "console_send",
    "players_manage",
  ],
};

const JOB_LABELS = {
  backup: "Backup world",
  restore: "Restore world",
  "world-upload": "Pemasangan world",
  "world-reset": "Reset world",
};

const CONFIG_FIELD_KEYS = [
  "view-distance",
  "simulation-distance",
  "level-seed",
  "level-type",
  "allow-nether",
  "spawn-protection",
  "difficulty",
  "gamemode",
  "force-gamemode",
  "hardcore",
  "pvp",
  "allow-flight",
  "spawn-monsters",
  "spawn-animals",
  "spawn-npcs",
  "enable-command-block",
  "max-players",
  "motd",
  "white-list",
  "enforce-whitelist",
];

let currentUser = null;
let statusTimer = null;
let consoleWs = null;
let toastTimer = null;
let lastServerState = "Offline";
let lastOpsSet = new Set();
let activeUploadController = null;

function hasPerm(perm) {
  if (!currentUser) return false;
  if (currentUser.role === "admin") return true;
  return Array.isArray(currentUser.permissions) && currentUser.permissions.includes(perm);
}

function hasAnyPerm(perms) {
  return perms.some((p) => hasPerm(p));
}

function showToast(message, isError = false) {
  const el = $("#toast");
  el.textContent = message;
  el.style.borderColor = isError ? "#ef4444" : "#3b82f6";
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 4500);
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 MB";
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  if (bytes >= gib) return `${(bytes / gib).toFixed(2)} GiB`;
  return `${(bytes / mib).toFixed(1)} MB`;
}

function formatDuration(sec) {
  if (!sec || sec <= 0) return "0m";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function formatWibDate(iso) {
  try {
    return (
      new Intl.DateTimeFormat("id-ID", {
        timeZone: "Asia/Jakarta",
        dateStyle: "medium",
        timeStyle: "medium",
      }).format(new Date(iso)) + " WIB"
    );
  } catch {
    return iso;
  }
}

async function api(url, options = {}) {
  const isRawBody = options.rawBody === true;
  const fetchOpts = { ...options };
  delete fetchOpts.rawBody;

  const headers = isRawBody
    ? { ...(fetchOpts.headers || {}) }
    : { "Content-Type": "application/json", ...(fetchOpts.headers || {}) };

  const res = await fetch(url, {
    credentials: "same-origin",
    ...fetchOpts,
    headers,
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    // ignore empty body
  }
  if (
    res.status === 401 &&
    url !== "/api/auth/login" &&
    url !== "/api/auth/me" &&
    url !== "/api/auth/change-password"
  ) {
    showLoginView();
    throw new Error("Session expired");
  }
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function showJobBanner(title, detail, failed = false) {
  $("#job-title").textContent = title;
  $("#job-step").textContent = detail;
  $("#job-banner").classList.toggle("job-failed", failed);
  $("#job-close").classList.toggle("hidden", !failed);
  $("#job-banner").classList.remove("hidden");
}

// Follows a background job until it ends. Brief connection drops do not matter: the server keeps working.
async function followJob(job) {
  const label = JOB_LABELS[job.type] || "Proses";
  while (job.status === "running") {
    showJobBanner(`${label} sedang berjalan`, `${job.step}... Aman untuk pindah tab.`);
    await sleep(1500);
    try {
      job = (await api(`/api/jobs/${encodeURIComponent(job.id)}`)).job;
    } catch (err) {
      if (!currentUser || (err.status >= 400 && err.status < 500)) {
        $("#job-banner").classList.add("hidden");
        throw err;
      }
    }
  }
  if (job.status === "failed") {
    await refreshStatus();
    const hint =
      job.type !== "backup" && lastServerState === "Offline"
        ? " Server sedang mati, tekan Start untuk menyalakan."
        : "";
    showJobBanner(`${label} gagal`, `${job.error}${hint}`, true);
    throw new Error(job.error);
  }
  $("#job-banner").classList.add("hidden");
  return job.result;
}

async function runJob(url, body) {
  const { job } = await api(`${url}?background=1`, {
    method: "POST",
    body: JSON.stringify(body || {}),
  });
  return followJob(job);
}

async function resumeRunningJob() {
  if (!hasPerm("backup_manage")) return;
  try {
    const { job } = await api("/api/jobs/current");
    if (!job) return;
    await followJob(job);
    showToast(`${JOB_LABELS[job.type] || "Proses"} selesai`);
    refreshStatus();
    refreshBackups();
  } catch {
    // followJob already shows a failed job
  }
}

function appendConsoleLine(line) {
  const box = $("#console-output");
  const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 24;
  box.textContent += (box.textContent ? "\n" : "") + line;
  const lines = box.textContent.split("\n");
  if (lines.length > 500) {
    box.textContent = lines.slice(-500).join("\n");
  }
  if (atBottom) {
    box.scrollTop = box.scrollHeight;
  }
}

function connectConsoleWs() {
  if (!hasPerm("console_view")) return;
  if (
    consoleWs &&
    (consoleWs.readyState === WebSocket.OPEN || consoleWs.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  consoleWs = new WebSocket(`${proto}//${location.host}/ws/console`);
  consoleWs.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === "clear") {
        $("#console-output").textContent = "";
      } else if (msg.line) {
        appendConsoleLine(msg.line);
      }
    } catch {
      // ignore malformed ws message
    }
  };
  consoleWs.onclose = async (ev) => {
    consoleWs = null;
    if (ev.code === 4401 && currentUser) {
      // The password or access changed. Keep the current tab unless the permissions differ.
      try {
        const { user } = await api("/api/auth/me");
        if (String(user.permissions) === String(currentUser?.permissions)) connectConsoleWs();
        else showAppView(user);
      } catch {
        showLoginView();
      }
      return;
    }
    if (
      currentUser &&
      hasPerm("console_view") &&
      !$("#app-view").classList.contains("hidden")
    ) {
      setTimeout(connectConsoleWs, 3000);
    }
  };
}

async function copyText(text) {
  if (!text || text === "-") return;
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  const ok = document.execCommand("copy");
  ta.remove();
  if (!ok) {
    throw new Error("Copy failed");
  }
}

function renderCheckIconSvg() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "3");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  const poly = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
  poly.setAttribute("points", "20 6 9 17 4 12");
  svg.appendChild(poly);
  return svg;
}

$$(".btn-copy").forEach((btn) => {
  let resetTimer = null;
  const origText = btn.textContent || "Copy";
  btn.addEventListener("click", async () => {
    const targetEl = document.getElementById(btn.dataset.copyTarget);
    const val = targetEl ? targetEl.textContent.trim() : "";
    if (!val || val === "-") return;
    try {
      await copyText(val);
      clearTimeout(resetTimer);
      btn.textContent = "";
      btn.appendChild(renderCheckIconSvg());
      btn.appendChild(document.createTextNode("Copied!"));
      btn.classList.add("btn-copied");
      showToast(`Alamat disalin: ${val}`);
      resetTimer = setTimeout(() => {
        btn.classList.remove("btn-copied");
        btn.textContent = origText;
      }, 2000);
    } catch {
      showToast("Gagal menyalin alamat", true);
    }
  });
});

function renderOnlinePlayersInteractive(ul, list, serverState, opsSet, onAfterAction) {
  ul.innerHTML = "";
  if (!list || list.length === 0) {
    const li = document.createElement("li");
    li.className = "entity-item muted";
    li.textContent = "Belum ada pemain online";
    ul.appendChild(li);
    return;
  }

  const canManage = hasPerm("players_manage");
  const isRunning = serverState === "Running";

  for (const name of list) {
    const li = document.createElement("li");
    li.className = "entity-item";

    const nameBox = document.createElement("div");
    nameBox.className = "brand-row";
    const strong = document.createElement("strong");
    strong.textContent = name;
    nameBox.appendChild(strong);
    if (opsSet.has(name.toLowerCase())) {
      const opTag = document.createElement("span");
      opTag.className = "badge badge-role";
      opTag.textContent = "OP";
      nameBox.appendChild(opTag);
    }
    li.appendChild(nameBox);

    if (canManage) {
      const actions = document.createElement("div");
      actions.className = "player-row-actions";

      // Gamemode selector
      const gmSelect = document.createElement("select");
      gmSelect.className = "player-action-select";
      gmSelect.disabled = !isRunning;
      for (const mode of ["survival", "creative", "adventure", "spectator"]) {
        const opt = document.createElement("option");
        opt.value = mode;
        opt.textContent = mode[0].toUpperCase() + mode.slice(1);
        gmSelect.appendChild(opt);
      }
      const gmBtn = document.createElement("button");
      gmBtn.type = "button";
      gmBtn.className = "btn btn-xs btn-ghost";
      gmBtn.textContent = "Set GM";
      gmBtn.disabled = !isRunning;
      gmBtn.addEventListener("click", async () => {
        try {
          await api("/api/players/gamemode", {
            method: "POST",
            body: JSON.stringify({ username: name, gamemode: gmSelect.value }),
          });
          showToast(`Gamemode ${name} -> ${gmSelect.value}`);
        } catch (err) {
          showToast(err.message, true);
        }
      });
      actions.appendChild(gmSelect);
      actions.appendChild(gmBtn);

      // Quick TP selector (if other players online)
      const others = list.filter((p) => p.toLowerCase() !== name.toLowerCase());
      if (others.length > 0) {
        const tpSelect = document.createElement("select");
        tpSelect.className = "player-action-select";
        tpSelect.disabled = !isRunning;
        for (const target of others) {
          const opt = document.createElement("option");
          opt.value = target;
          opt.textContent = `-> ${target}`;
          tpSelect.appendChild(opt);
        }
        const tpBtn = document.createElement("button");
        tpBtn.type = "button";
        tpBtn.className = "btn btn-xs btn-ghost";
        tpBtn.textContent = "TP";
        tpBtn.disabled = !isRunning;
        tpBtn.addEventListener("click", async () => {
          try {
            await api("/api/players/tp", {
              method: "POST",
              body: JSON.stringify({ username: name, target: tpSelect.value }),
            });
            showToast(`Teleport ${name} ke ${tpSelect.value}`);
          } catch (err) {
            showToast(err.message, true);
          }
        });
        actions.appendChild(tpSelect);
        actions.appendChild(tpBtn);
      }

      // OP / Deop button
      const isOp = opsSet.has(name.toLowerCase());
      const opBtn = document.createElement("button");
      opBtn.type = "button";
      opBtn.className = "btn btn-xs btn-warning";
      opBtn.textContent = isOp ? "Deop" : "OP";
      opBtn.addEventListener("click", async () => {
        try {
          if (isOp) {
            await api(`/api/ops/${encodeURIComponent(name)}`, { method: "DELETE" });
            showToast(`Removed OP from ${name}`);
          } else {
            await api("/api/ops", { method: "POST", body: JSON.stringify({ username: name }) });
            showToast(`Granted OP to ${name}`);
          }
          onAfterAction();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      actions.appendChild(opBtn);

      // Kick button
      const kickBtn = document.createElement("button");
      kickBtn.type = "button";
      kickBtn.className = "btn btn-xs btn-ghost";
      kickBtn.textContent = "Kick";
      kickBtn.disabled = !isRunning;
      kickBtn.addEventListener("click", async () => {
        const reason = prompt(`Alasan kick ${name} (opsional):`, "Kicked by admin");
        if (reason === null) return;
        try {
          await api("/api/players/kick", {
            method: "POST",
            body: JSON.stringify({ username: name, reason }),
          });
          showToast(`Kicked ${name}`);
          onAfterAction();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      actions.appendChild(kickBtn);

      // Ban button
      const banBtn = document.createElement("button");
      banBtn.type = "button";
      banBtn.className = "btn btn-xs btn-danger";
      banBtn.textContent = "Ban";
      banBtn.addEventListener("click", async () => {
        const reason = prompt(`Alasan ban ${name} (opsional):`, "Banned by admin");
        if (reason === null) return;
        try {
          await api("/api/players/ban", {
            method: "POST",
            body: JSON.stringify({ username: name, reason }),
          });
          showToast(`Banned ${name}`);
          onAfterAction();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      actions.appendChild(banBtn);

      li.appendChild(actions);
    }

    ul.appendChild(li);
  }
}

function renderTpsDisplay(tpsData, serverState) {
  const valEl = $("#stat-tps");
  const subEl = $("#stat-tps-sub");
  const btnEl = $("#btn-refresh-tps");

  if (serverState !== "Running") {
    valEl.textContent = "—";
    valEl.style.color = "";
    subEl.textContent = serverState === "Starting" ? "Server starting..." : "Server offline";
    btnEl.disabled = true;
    return;
  }

  btnEl.disabled = false;
  if (!tpsData || tpsData.tps1m === null || tpsData.tps1m === undefined) {
    valEl.textContent = "—";
    valEl.style.color = "";
    subEl.textContent = "Klik Refresh untuk baca TPS";
    return;
  }

  const tps1m = Number(tpsData.tps1m);
  valEl.textContent = tps1m.toFixed(1);
  if (tps1m >= 19.0) valEl.style.color = "#4ade80";
  else if (tps1m >= 16.0) valEl.style.color = "#facc15";
  else valEl.style.color = "#f87171";

  const parts = [];
  if (tpsData.tps5m !== null && tpsData.tps5m !== undefined) {
    parts.push(`5m: ${Number(tpsData.tps5m).toFixed(1)}`);
  }
  if (tpsData.tps15m !== null && tpsData.tps15m !== undefined) {
    parts.push(`15m: ${Number(tpsData.tps15m).toFixed(1)}`);
  }
  subEl.textContent = parts.length > 0 ? parts.join(" • ") : "Normal: 20.0";
}

function updateWhitelistStatusUi(whitelistEnabled) {
  const label = whitelistEnabled ? "Whitelist Active" : "Whitelist Off";
  const headerEl = $("#whitelist-status-text");
  if (headerEl) headerEl.textContent = label;
  const badgeEl = $("#players-whitelist-badge");
  if (badgeEl) {
    badgeEl.textContent = label;
    badgeEl.className = `badge ${whitelistEnabled ? "badge-running" : "badge-offline"}`;
  }
}

function renderStatus(data) {
  const { server, taLock, players, tps, whitelistEnabled, ops, worldSizeBytes, serverAddress } = data;
  lastServerState = server.state;
  if (Array.isArray(ops)) {
    lastOpsSet = new Set(ops.map((n) => String(n).toLowerCase()));
  }

  const badge = $("#status-badge");
  const dot = $("#status-dot");
  badge.textContent = server.state;
  badge.className = `badge badge-${server.state.toLowerCase()}`;
  dot.className = `status-dot dot-${server.state.toLowerCase()}`;

  updateWhitelistStatusUi(Boolean(whitelistEnabled));

  const locked = Boolean(taLock?.locked);
  $("#ta-lock-banner").classList.toggle("hidden", !locked);

  $("#btn-start").disabled = locked || server.state !== "Offline";
  $("#btn-restart").disabled = locked || server.state === "Offline";
  $("#btn-stop").disabled = server.state === "Offline";

  const isRunning = server.state === "Running";
  $$(".dash-online-only").forEach((el) => {
    el.disabled = !isRunning;
  });

  $("#stat-cpu").textContent = `${server.cpuPercent.toFixed(1)}%`;
  $("#stat-ram").textContent = `${formatBytes(server.memUsedBytes)} / ${formatBytes(server.memLimitBytes)}`;
  const maxPlayers = players?.max || 10;
  $("#stat-players").textContent = `${players?.online || 0} / ${maxPlayers}`;
  renderTpsDisplay(tps, server.state);
  $("#stat-uptime").textContent = `${formatDuration(server.uptimeSeconds)} • ${formatBytes(worldSizeBytes)}`;
  $("#world-size").textContent = formatBytes(worldSizeBytes);
  $("#server-address-public").textContent = data.addresses?.public || serverAddress || "mc.ifs21009.fun";
  $("#server-address-lan").textContent = data.addresses?.lan || "172.22.44.36:25565";

  renderOnlinePlayersInteractive(
    $("#dashboard-online-list"),
    players?.players || [],
    server.state,
    lastOpsSet,
    () => {
      refreshStatus();
      if (!$("#tab-players").classList.contains("hidden")) refreshPlayers();
    }
  );
}

async function refreshStatus() {
  if (!hasPerm("view_dashboard")) return;
  try {
    const data = await api("/api/status");
    renderStatus(data);
  } catch (err) {
    if (err.message !== "Session expired") {
      showToast(err.message, true);
    }
  }
}

async function refreshTpsManual(force = true) {
  if (!hasPerm("view_dashboard")) return;
  try {
    const res = await api(`/api/tps${force ? "?force=1" : ""}`);
    renderTpsDisplay(res, res.online ? "Running" : lastServerState);
  } catch (err) {
    showToast(err.message, true);
  }
}

function renderEntityList(ul, items, onRemove, emptyLabel, formatSub) {
  ul.innerHTML = "";
  if (!items || items.length === 0) {
    const li = document.createElement("li");
    li.className = "entity-item muted";
    li.textContent = emptyLabel;
    ul.appendChild(li);
    return;
  }
  for (const item of items) {
    const name = typeof item === "string" ? item : item.name;
    const li = document.createElement("li");
    li.className = "entity-item";

    const meta = document.createElement("div");
    meta.className = "stack-row-meta";
    const strong = document.createElement("strong");
    strong.textContent = name;
    meta.appendChild(strong);
    if (formatSub) {
      const subText = formatSub(item);
      if (subText) {
        const sub = document.createElement("span");
        sub.className = "muted xsmall";
        sub.textContent = subText;
        meta.appendChild(sub);
      }
    }
    li.appendChild(meta);

    const btn = document.createElement("button");
    btn.className = `btn btn-sm ${onRemove.btnClass || "btn-danger"}`;
    btn.textContent = onRemove.label;
    btn.addEventListener("click", () => onRemove.handler(name));
    li.appendChild(btn);
    ul.appendChild(li);
  }
}

async function refreshPlayers() {
  if (!hasPerm("players_manage")) return;
  try {
    const data = await api("/api/players");
    lastOpsSet = new Set((data.ops || []).map((o) => String(o.name || "").toLowerCase()));
    updateWhitelistStatusUi(Boolean(data.whitelistEnabled));

    renderOnlinePlayersInteractive(
      $("#online-list"),
      data.online?.players || [],
      data.serverState,
      lastOpsSet,
      () => {
        refreshPlayers();
        refreshStatus();
      }
    );

    renderEntityList(
      $("#whitelist-list"),
      data.whitelist || [],
      {
        label: "Remove",
        handler: async (name) => {
          await api(`/api/whitelist/${encodeURIComponent(name)}`, { method: "DELETE" });
          showToast(`Removed ${name} from whitelist`);
          refreshPlayers();
        },
      },
      "Whitelist is empty"
    );

    renderEntityList(
      $("#ops-list"),
      data.ops || [],
      {
        label: "Deop",
        handler: async (name) => {
          await api(`/api/ops/${encodeURIComponent(name)}`, { method: "DELETE" });
          showToast(`Removed OP from ${name}`);
          refreshPlayers();
        },
      },
      "No operators configured"
    );

    renderEntityList(
      $("#banned-list"),
      data.banned || [],
      {
        label: "Unban / Pardon",
        btnClass: "btn-success",
        handler: async (name) => {
          await api(`/api/bans/${encodeURIComponent(name)}`, { method: "DELETE" });
          showToast(`Unbanned ${name}`);
          refreshPlayers();
        },
      },
      "Tidak ada pemain yang di-ban",
      (b) => (b && b.reason ? `Alasan: ${b.reason}` : "")
    );
  } catch (err) {
    showToast(err.message, true);
  }
}

async function refreshGamerules() {
  if (!hasAnyPerm(["config_edit", "console_send"])) return;
  const grid = $("#gamerules-grid");
  const note = $("#gamerules-offline-note");
  try {
    const data = await api("/api/gamerules");
    const online = Boolean(data.online);
    note.classList.toggle("hidden", online);
    grid.innerHTML = "";
    for (const r of data.rules || []) {
      const card = document.createElement("div");
      card.className = "gamerule-card";

      const info = document.createElement("div");
      info.className = "gamerule-info";
      const title = document.createElement("strong");
      title.textContent = r.label;
      const desc = document.createElement("span");
      desc.className = "muted xsmall";
      desc.textContent = r.rawValue !== null ? `${r.description} • saat ini: ${r.rawValue}` : r.description;
      info.appendChild(title);
      info.appendChild(desc);

      const btn = document.createElement("button");
      btn.type = "button";
      const isOn = r.enabled === true;
      btn.className = `btn btn-sm switch-btn ${
        !online || r.enabled === null ? "btn-ghost" : isOn ? "btn-success" : "btn-danger"
      }`;
      btn.textContent = !online || r.enabled === null ? "N/A" : isOn ? "ON" : "OFF";
      btn.disabled = !online;
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          const nextState = !isOn;
          const res = await api("/api/gamerules", {
            method: "PUT",
            body: JSON.stringify({ rule: r.key, enabled: nextState }),
          });
          showToast(`${r.label}: ${res.enabled ? "ON" : "OFF"} (${res.rawValue})`);
          refreshGamerules();
        } catch (err) {
          showToast(err.message, true);
          btn.disabled = false;
        }
      });

      card.appendChild(info);
      card.appendChild(btn);
      grid.appendChild(card);
    }
  } catch (err) {
    showToast(err.message, true);
  }
}

async function refreshConfig() {
  if (hasAnyPerm(["config_edit", "console_send"])) {
    refreshGamerules();
  }
  if (!hasPerm("config_edit")) return;
  try {
    const data = await api("/api/config");
    const form = $("#config-form");
    for (const [k, v] of Object.entries(data.config || {})) {
      if (form.elements[k]) {
        form.elements[k].value = v;
      }
    }
    $("#world-size").textContent = formatBytes(data.worldSizeBytes);
  } catch (err) {
    showToast(err.message, true);
  }
}

async function refreshBackups() {
  if (!hasPerm("backup_manage")) return;
  try {
    const data = await api("/api/backups");
    const s = data.settings || {};
    const form = $("#backup-settings-form");
    form.elements.enabled.value = s.enabled ? "true" : "false";
    form.elements.dayOfWeek.value = String(s.dayOfWeek ?? 0);
    form.elements.hour.value = String(s.hour ?? 4);
    form.elements.minute.value = String(s.minute ?? 0);
    form.elements.maxBackups.value = String(s.maxBackups ?? 4);
    $("#backup-schedule-status").textContent = s.lastError
      ? `Auto-backup terakhir gagal (${formatWibDate(s.lastAttemptAt)}): ${s.lastError}. Dicoba lagi tiap 30 menit, sampai 2 hari setelah jadwal.`
      : s.lastSuccessAt
      ? `Auto-backup terakhir berhasil: ${formatWibDate(s.lastSuccessAt)}`
      : "";
    $("#backup-schedule-status").classList.toggle("error-text", Boolean(s.lastError));

    const listEl = $("#backup-list");
    listEl.innerHTML = "";
    const backups = data.backups || [];
    if (backups.length === 0) {
      const empty = document.createElement("div");
      empty.className = "stack-row muted";
      empty.textContent = "Belum ada arsip backup.";
      listEl.appendChild(empty);
      return;
    }
    for (const b of backups) {
      const row = document.createElement("div");
      row.className = "stack-row";

      const meta = document.createElement("div");
      meta.className = "stack-row-meta";
      const title = document.createElement("strong");
      title.textContent = b.filename;
      const sub = document.createElement("span");
      sub.className = "muted small";
      sub.textContent = `${formatWibDate(b.createdAt)} • ${b.type} • ${formatBytes(b.sizeBytes)} • oleh ${b.createdBy}`;
      meta.appendChild(title);
      meta.appendChild(sub);

      const actions = document.createElement("div");
      actions.className = "stack-row-actions";

      const dlLink = document.createElement("a");
      dlLink.className = "btn btn-sm btn-ghost";
      dlLink.href = `/api/backups/${encodeURIComponent(b.id)}/download`;
      dlLink.textContent = "Download";
      actions.appendChild(dlLink);

      const restoreBtn = document.createElement("button");
      restoreBtn.className = "btn btn-sm btn-warning";
      restoreBtn.textContent = "Restore";
      restoreBtn.addEventListener("click", async () => {
        if (!confirm(`Restore world dari "${b.filename}"?\n\nServer Minecraft akan dihentikan terlebih dahulu.`)) return;
        if (!confirm("Konfirmasi kedua: Folder /mc-data/world saat ini akan diganti (1 backup pengaman pre-restore akan dibuat terlebih dahulu). Lanjutkan?")) return;
        try {
          showToast("Sedang merestore backup world...");
          await runJob(`/api/backups/${encodeURIComponent(b.id)}/restore`);
          showToast(`World berhasil direstore dari ${b.filename}`);
          refreshBackups();
          refreshStatus();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      actions.appendChild(restoreBtn);

      const delBtn = document.createElement("button");
      delBtn.className = "btn btn-sm btn-danger";
      delBtn.textContent = "Delete";
      delBtn.addEventListener("click", async () => {
        if (!confirm(`Hapus permanen arsip "${b.filename}"?`)) return;
        try {
          await api(`/api/backups/${encodeURIComponent(b.id)}`, { method: "DELETE" });
          showToast(`Backup ${b.filename} dihapus`);
          refreshBackups();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      actions.appendChild(delBtn);

      row.appendChild(meta);
      row.appendChild(actions);
      listEl.appendChild(row);
    }
  } catch (err) {
    showToast(err.message, true);
  }
}

async function refreshPlugins() {
  if (!hasPerm("backup_manage")) return;
  try {
    const data = await api("/api/plugins");
    const listEl = $("#plugins-list");
    listEl.innerHTML = "";
    const plugins = data.plugins || [];
    if (plugins.length === 0) {
      const empty = document.createElement("div");
      empty.className = "stack-row muted";
      empty.textContent = "Belum ada plugin .jar terpasang.";
      listEl.appendChild(empty);
      return;
    }
    for (const p of plugins) {
      const row = document.createElement("div");
      row.className = "stack-row";

      const meta = document.createElement("div");
      meta.className = "stack-row-meta";
      const title = document.createElement("strong");
      title.textContent = p.name;
      const sub = document.createElement("span");
      sub.className = "muted xsmall";
      sub.textContent = `${formatBytes(p.sizeBytes)} • Diubah ${formatWibDate(p.updatedAt)}`;
      meta.appendChild(title);
      meta.appendChild(sub);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn btn-sm btn-danger";
      delBtn.textContent = "Delete";
      delBtn.addEventListener("click", async () => {
        if (!confirm(`Hapus plugin "${p.name}"? (Perlu Restart server agar nonaktif)`)) return;
        try {
          await api(`/api/plugins/${encodeURIComponent(p.name)}`, { method: "DELETE" });
          showToast(`Plugin ${p.name} dihapus (restart server untuk menerapkan)`);
          refreshPlugins();
        } catch (err) {
          showToast(err.message, true);
        }
      });

      row.appendChild(meta);
      row.appendChild(delBtn);
      listEl.appendChild(row);
    }
  } catch (err) {
    showToast(err.message, true);
  }
}

async function loadScopedConfigFile(relPath) {
  if (!relPath) {
    $("#scoped-config-editor").value = "";
    return;
  }
  try {
    const file = await api(`/api/files/configs/content?path=${encodeURIComponent(relPath)}`);
    $("#scoped-config-editor").value = file.content || "";
  } catch (err) {
    showToast(err.message, true);
  }
}

async function refreshScopedConfigList() {
  if (!hasPerm("backup_manage")) return;
  try {
    const data = await api("/api/files/configs");
    const select = $("#scoped-config-select");
    const previous = select.value;
    select.innerHTML = "";
    const files = data.files || [];
    if (files.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "Tidak ada file config ditemukan";
      select.appendChild(opt);
      $("#scoped-config-editor").value = "";
      return;
    }
    for (const f of files) {
      const opt = document.createElement("option");
      opt.value = f.path;
      opt.textContent = `${f.path} (${formatBytes(f.sizeBytes)})`;
      select.appendChild(opt);
    }
    if (previous && files.some((f) => f.path === previous)) {
      select.value = previous;
    }
    await loadScopedConfigFile(select.value);
  } catch (err) {
    showToast(err.message, true);
  }
}

function refreshFilesTab() {
  refreshPlugins();
  refreshScopedConfigList();
}

function renderPermissionCheckboxes(container, selectedPerms) {
  container.innerHTML = "";
  const set = new Set(selectedPerms || []);
  for (const [key, label] of Object.entries(PERM_LABELS)) {
    const lbl = document.createElement("label");
    lbl.className = "perm-check";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.value = key;
    cb.checked = set.has(key);
    const span = document.createElement("span");
    span.textContent = label;
    lbl.appendChild(cb);
    lbl.appendChild(span);
    container.appendChild(lbl);
  }
}

function readCheckedPermissions(container) {
  return Array.from(container.querySelectorAll("input[type='checkbox']:checked")).map((el) => el.value);
}

async function refreshUsers() {
  if (currentUser?.role !== "admin") return;
  try {
    const data = await api("/api/users");
    const listEl = $("#users-list");
    listEl.innerHTML = "";
    for (const u of data.users || []) {
      const row = document.createElement("div");
      row.className = "stack-row";

      const meta = document.createElement("div");
      meta.className = "stack-row-meta";
      const titleLine = document.createElement("div");
      const strong = document.createElement("strong");
      strong.textContent = u.username + " ";
      const roleSpan = document.createElement("span");
      roleSpan.className = "badge badge-role";
      roleSpan.textContent = u.role;
      const stateSpan = document.createElement("span");
      stateSpan.className = `badge ${u.isActive ? "badge-running" : "badge-offline"}`;
      stateSpan.style.marginLeft = "6px";
      stateSpan.textContent = u.isActive ? "Active" : "Disabled";
      titleLine.appendChild(strong);
      titleLine.appendChild(roleSpan);
      titleLine.appendChild(stateSpan);
      meta.appendChild(titleLine);

      const chipRow = document.createElement("div");
      chipRow.className = "chip-row";
      for (const p of u.permissions || []) {
        const chip = document.createElement("span");
        chip.className = "chip";
        chip.textContent = p;
        chipRow.appendChild(chip);
      }
      meta.appendChild(chipRow);

      const actions = document.createElement("div");
      actions.className = "stack-row-actions";

      if (u.role !== "admin") {
        const editBtn = document.createElement("button");
        editBtn.className = "btn btn-sm btn-ghost";
        editBtn.textContent = "Edit Izin";
        editBtn.addEventListener("click", () => {
          const existingEditor = row.querySelector(".inline-perm-editor");
          if (existingEditor) {
            existingEditor.remove();
            return;
          }
          const editor = document.createElement("div");
          editor.className = "inline-perm-editor";
          editor.style.width = "100%";
          const box = document.createElement("div");
          box.className = "perm-box";
          renderPermissionCheckboxes(box, u.permissions);
          const saveBtn = document.createElement("button");
          saveBtn.className = "btn btn-sm btn-primary";
          saveBtn.style.marginTop = "8px";
          saveBtn.textContent = "Simpan Izin";
          saveBtn.addEventListener("click", async () => {
            try {
              await api(`/api/users/${encodeURIComponent(u.id)}`, {
                method: "PUT",
                body: JSON.stringify({ permissions: readCheckedPermissions(box) }),
              });
              showToast(`Izin ${u.username} diperbarui`);
              refreshUsers();
            } catch (err) {
              showToast(err.message, true);
            }
          });
          editor.appendChild(box);
          editor.appendChild(saveBtn);
          row.appendChild(editor);
        });
        actions.appendChild(editBtn);
      }

      if (u.id !== currentUser.id) {
        const toggleBtn = document.createElement("button");
        toggleBtn.className = "btn btn-sm btn-ghost";
        toggleBtn.textContent = u.isActive ? "Disable" : "Enable";
        toggleBtn.addEventListener("click", async () => {
          try {
            await api(`/api/users/${encodeURIComponent(u.id)}`, {
              method: "PUT",
              body: JSON.stringify({ isActive: !u.isActive }),
            });
            showToast(`${u.username} ${u.isActive ? "dinonaktifkan" : "diaktifkan"}`);
            refreshUsers();
          } catch (err) {
            showToast(err.message, true);
          }
        });
        actions.appendChild(toggleBtn);
      }

      const resetBtn = document.createElement("button");
      resetBtn.className = "btn btn-sm btn-warning";
      resetBtn.textContent = "Reset Pass";
      resetBtn.addEventListener("click", async () => {
        const np = prompt(`Masukkan password baru untuk "${u.username}" (min. 8 karakter):`);
        if (!np) return;
        try {
          await api(`/api/users/${encodeURIComponent(u.id)}/reset-password`, {
            method: "POST",
            body: JSON.stringify({ newPassword: np }),
          });
          showToast(`Password ${u.username} berhasil direset`);
        } catch (err) {
          showToast(err.message, true);
        }
      });
      actions.appendChild(resetBtn);

      if (u.id !== currentUser.id) {
        const delBtn = document.createElement("button");
        delBtn.className = "btn btn-sm btn-danger";
        delBtn.textContent = "Delete";
        delBtn.addEventListener("click", async () => {
          if (!confirm(`Hapus user "${u.username}"?`)) return;
          try {
            await api(`/api/users/${encodeURIComponent(u.id)}`, { method: "DELETE" });
            showToast(`User ${u.username} dihapus`);
            refreshUsers();
          } catch (err) {
            showToast(err.message, true);
          }
        });
        actions.appendChild(delBtn);
      }

      row.appendChild(meta);
      row.appendChild(actions);
      listEl.appendChild(row);
    }
  } catch (err) {
    showToast(err.message, true);
  }
}

function applyRbacVisibility() {
  $("#user-badge").textContent = `${currentUser.username} (${currentUser.role})`;
  $("#account-username").textContent = currentUser.username;
  $("#account-role").textContent = currentUser.role;
  $("#account-perms").textContent = (currentUser.permissions || []).join(", ");

  $("#btn-start").classList.toggle("hidden", !hasPerm("power_start"));
  $("#btn-stop").classList.toggle("hidden", !hasPerm("power_stop"));
  $("#btn-restart").classList.toggle("hidden", !(hasPerm("power_start") && hasPerm("power_stop")));

  const canSendConsole = hasPerm("console_send");
  $("#console-quick-actions").classList.toggle("hidden", !canSendConsole);
  $("#command-form").classList.toggle("hidden", !canSendConsole);
  $("#say-form").classList.toggle("hidden", !canSendConsole);
  $("#dashboard-quick-card").classList.toggle("hidden", !canSendConsole);

  $("#gamerules-card").classList.toggle("hidden", !hasAnyPerm(["config_edit", "console_send"]));
  $("#server-props-card").classList.toggle("hidden", !hasPerm("config_edit"));

  let firstVisibleTab = null;
  $$("#nav-tabs .tab").forEach((tab) => {
    const reqPerm = tab.dataset.perm;
    const reqAdmin = tab.dataset.admin === "true";
    let visible = true;
    if (reqAdmin) {
      visible = currentUser.role === "admin";
    } else if (reqPerm) {
      const perms = reqPerm.split(",").map((s) => s.trim()).filter(Boolean);
      visible = hasAnyPerm(perms);
    }

    tab.classList.toggle("hidden", !visible);
    if (visible && !firstVisibleTab) {
      firstVisibleTab = tab.dataset.tab;
    }
  });

  activateTab(firstVisibleTab || "account");
}

function activateTab(tabName) {
  $$("#nav-tabs .tab").forEach((t) => {
    t.classList.toggle("active", t.dataset.tab === tabName);
  });
  $$(".tab-panel").forEach((p) => {
    p.classList.toggle("hidden", p.id !== `tab-${tabName}`);
  });
  if (tabName === "players") refreshPlayers();
  if (tabName === "config") refreshConfig();
  if (tabName === "backups") refreshBackups();
  if (tabName === "files") refreshFilesTab();
  if (tabName === "users") refreshUsers();
}

function showLoginView() {
  currentUser = null;
  clearInterval(statusTimer);
  $("#job-banner").classList.add("hidden");
  if (consoleWs) {
    consoleWs.close();
    consoleWs = null;
  }
  $("#app-view").classList.add("hidden");
  $("#login-view").classList.remove("hidden");
}

function showAppView(user) {
  currentUser = user;
  $("#login-view").classList.add("hidden");
  $("#app-view").classList.remove("hidden");
  $("#console-output").textContent = "";

  applyRbacVisibility();
  renderPermissionCheckboxes($("#new-user-perms"), PRESETS.friend);

  refreshStatus();
  connectConsoleWs();
  resumeRunningJob();
  clearInterval(statusTimer);
  statusTimer = setInterval(refreshStatus, 4000);
}

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#login-error").classList.add("hidden");
  try {
    const res = await api("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({
        username: $("#login-user").value.trim(),
        password: $("#login-pass").value,
      }),
    });
    $("#login-pass").value = "";
    showAppView(res.user);
  } catch (err) {
    $("#login-error").textContent = err.message;
    $("#login-error").classList.remove("hidden");
  }
});

$("#btn-logout").addEventListener("click", async () => {
  await api("/api/auth/logout", { method: "POST" }).catch(() => {});
  showLoginView();
});

$("#btn-start").addEventListener("click", async () => {
  try {
    await api("/api/power/start", { method: "POST" });
    showToast("Menyalakan mc-server...");
    refreshStatus();
  } catch (err) {
    showToast(err.message, true);
  }
});

$("#btn-stop").addEventListener("click", async () => {
  try {
    showToast("Mengirim save-all dan mematikan mc-server...");
    await api("/api/power/stop", { method: "POST" });
    showToast("mc-server berhenti bersih");
    refreshStatus();
  } catch (err) {
    showToast(err.message, true);
  }
});

$("#btn-restart").addEventListener("click", async () => {
  try {
    showToast("Merestart mc-server...");
    await api("/api/power/restart", { method: "POST" });
    showToast("mc-server direstart");
    refreshStatus();
  } catch (err) {
    showToast(err.message, true);
  }
});

$("#btn-refresh-tps").addEventListener("click", () => refreshTpsManual(true));

async function runRcon(cmd) {
  try {
    const res = await api("/api/console/command", {
      method: "POST",
      body: JSON.stringify({ command: cmd }),
    });
    appendConsoleLine(`[RCON > /${cmd.replace(/^\/+/, "")}] ${res.output || "(ok)"}`);
    showToast(`Command dijalankan: /${cmd.replace(/^\/+/, "")}`);
  } catch (err) {
    showToast(err.message, true);
  }
}

$("#command-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#command-input");
  const cmd = input.value.trim();
  if (!cmd) return;
  input.value = "";
  await runRcon(cmd);
});

$("#say-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#say-input");
  const msg = input.value.trim();
  if (!msg) return;
  input.value = "";
  await runRcon(`say ${msg}`);
});

$("#dash-say-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#dash-say-input");
  const msg = input.value.trim();
  if (!msg) return;
  input.value = "";
  await runRcon(`say ${msg}`);
});

$$(".quick-cmd").forEach((btn) => {
  btn.addEventListener("click", () => runRcon(btn.dataset.cmd));
});

$("#btn-refresh-players").addEventListener("click", refreshPlayers);

$("#whitelist-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#whitelist-input");
  try {
    await api("/api/whitelist", { method: "POST", body: JSON.stringify({ username: input.value.trim() }) });
    showToast(`Added ${input.value.trim()} to whitelist`);
    input.value = "";
    refreshPlayers();
  } catch (err) {
    showToast(err.message, true);
  }
});

$("#op-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#op-input");
  try {
    await api("/api/ops", { method: "POST", body: JSON.stringify({ username: input.value.trim() }) });
    showToast(`Granted OP to ${input.value.trim()}`);
    input.value = "";
    refreshPlayers();
  } catch (err) {
    showToast(err.message, true);
  }
});

$("#ban-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const userEl = $("#ban-username-input");
  const reasonEl = $("#ban-reason-input");
  const username = userEl.value.trim();
  if (!username) return;
  try {
    await api("/api/players/ban", {
      method: "POST",
      body: JSON.stringify({ username, reason: reasonEl.value.trim() }),
    });
    showToast(`Banned ${username}`);
    userEl.value = "";
    reasonEl.value = "";
    refreshPlayers();
  } catch (err) {
    showToast(err.message, true);
  }
});

$("#btn-refresh-gamerules").addEventListener("click", refreshGamerules);

$("#config-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const intKeys = new Set(["view-distance", "simulation-distance", "spawn-protection", "max-players"]);
  const payload = {};
  for (const key of CONFIG_FIELD_KEYS) {
    const el = form.elements[key];
    if (!el) continue;
    payload[key] = intKeys.has(key) ? Number(el.value) : el.value;
  }
  try {
    const res = await api("/api/config", { method: "PUT", body: JSON.stringify({ config: payload }) });
    $("#restart-reminder").classList.toggle("hidden", !res.restartRequired);
    updateWhitelistStatusUi(String(res.config?.["white-list"]) === "true");
    showToast("Saved server.properties");
  } catch (err) {
    showToast(err.message, true);
  }
});

$("#btn-create-backup").addEventListener("click", async () => {
  const btn = $("#btn-create-backup");
  btn.disabled = true;
  try {
    showToast("Membuat backup world...");
    const res = await runJob("/api/backups");
    showToast(`Backup selesai: ${res.backup?.filename}`);
    refreshBackups();
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

$("#job-close").addEventListener("click", () => $("#job-banner").classList.add("hidden"));

$("#btn-refresh-backups").addEventListener("click", refreshBackups);

$("#backup-settings-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const settings = {
    enabled: f.elements.enabled.value === "true",
    dayOfWeek: Number(f.elements.dayOfWeek.value),
    hour: Number(f.elements.hour.value),
    minute: Number(f.elements.minute.value),
    maxBackups: Number(f.elements.maxBackups.value),
  };
  const save = (confirmPrune) =>
    api("/api/backups/settings", {
      method: "PUT",
      body: JSON.stringify({ ...settings, confirmPrune }),
    });
  try {
    try {
      await save(false);
    } catch (err) {
      const files = err.data?.wouldDelete;
      if (!files) throw err;
      const question = `Batas ${settings.maxBackups} akan menghapus permanen ${files.length} backup ini:\n\n${files.join("\n")}\n\nLanjutkan?`;
      if (!confirm(question)) {
        showToast("Jadwal tidak disimpan, tidak ada backup yang dihapus");
        return;
      }
      await save(true);
    }
    showToast("Jadwal auto-backup disimpan");
    refreshBackups();
  } catch (err) {
    showToast(err.message, true);
  }
});

// Chunked World Uploader
$("#btn-upload-world").addEventListener("click", async () => {
  const fileInput = $("#world-upload-file");
  const file = fileInput.files?.[0];
  if (!file) {
    showToast("Pilih file arsip .zip atau .tar.gz terlebih dahulu", true);
    return;
  }
  const lower = file.name.toLowerCase();
  if (!lower.endsWith(".zip") && !lower.endsWith(".tar.gz") && !lower.endsWith(".tgz")) {
    showToast("Format tidak didukung: gunakan .zip, .tar.gz, atau .tgz", true);
    return;
  }
  if (!confirm(`Upload dan pasang world dari "${file.name}" (${formatBytes(file.size)})?\n\nServer Minecraft akan dimatikan bersih & 1 backup pengaman world lama dibuat otomatis.`)) {
    return;
  }

  const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE_BYTES));
  const uploadBtn = $("#btn-upload-world");
  const cancelBtn = $("#btn-cancel-world-upload");
  const progressWrap = $("#world-upload-progress-wrap");
  const progressBar = $("#world-upload-progress-bar");
  const statusEl = $("#world-upload-status");

  uploadBtn.disabled = true;
  cancelBtn.classList.remove("hidden");
  progressWrap.classList.remove("hidden");
  progressBar.style.width = "0%";
  statusEl.textContent = "Memulai sesi upload...";

  activeUploadController = { aborted: false, uploadId: null };

  try {
    const initRes = await api("/api/world/upload/init", {
      method: "POST",
      body: JSON.stringify({
        filename: file.name,
        totalSize: file.size,
        totalChunks,
        chunkSize: CHUNK_SIZE_BYTES,
      }),
    });
    activeUploadController.uploadId = initRes.uploadId;

    for (let idx = 0; idx < totalChunks; idx += 1) {
      if (activeUploadController.aborted) {
        throw new Error("Upload dibatalkan");
      }
      const start = idx * CHUNK_SIZE_BYTES;
      const end = Math.min(file.size, start + CHUNK_SIZE_BYTES);
      const slice = file.slice(start, end);

      statusEl.textContent = `Mengunggah chunk ${idx + 1} / ${totalChunks} (${Math.round(((idx + 1) / totalChunks) * 90)}%)...`;
      await api(
        `/api/world/upload/chunk?uploadId=${encodeURIComponent(initRes.uploadId)}&chunkIndex=${idx}`,
        {
          method: "POST",
          rawBody: true,
          headers: { "Content-Type": "application/octet-stream" },
          body: slice,
        }
      );
      const pct = Math.round(((idx + 1) / totalChunks) * 90);
      progressBar.style.width = `${pct}%`;
    }

    statusEl.textContent = "Menggabungkan arsip, membuat backup pengaman, & mengekstrak world...";
    // From here the server owns the upload, so it can no longer be cancelled.
    activeUploadController.uploadId = null;
    cancelBtn.classList.add("hidden");
    const doneRes = await runJob("/api/world/upload/complete", { uploadId: initRes.uploadId });
    progressBar.style.width = "100%";
    statusEl.textContent = `Selesai! World terpasang (root: ${doneRes.worldRoot}).`;
    fileInput.value = "";
    showToast(`World berhasil dipasang dari ${file.name}`);
    refreshStatus();
    refreshBackups();
  } catch (err) {
    if (activeUploadController?.uploadId) {
      await api(`/api/world/upload/${encodeURIComponent(activeUploadController.uploadId)}`, {
        method: "DELETE",
      }).catch(() => {});
    }
    statusEl.textContent = `Gagal: ${err.message}`;
    showToast(err.message, true);
  } finally {
    activeUploadController = null;
    uploadBtn.disabled = false;
    cancelBtn.classList.add("hidden");
  }
});

$("#btn-cancel-world-upload").addEventListener("click", () => {
  if (activeUploadController) {
    activeUploadController.aborted = true;
  }
});

// Reset World
$("#btn-reset-world").addEventListener("click", async () => {
  const seed = $("#reset-world-seed").value.trim();
  if (!confirm("Reset world sekarang?\n\nServer akan dimatikan bersih, 1 backup pengaman dibuat otomatis, lalu /mc-data/world dihapus.")) {
    return;
  }
  const typed = prompt('Konfirmasi akhir: ketik RESET untuk menghapus world saat ini dan membuat world baru:');
  if (typed !== "RESET") {
    showToast("Reset world dibatalkan", true);
    return;
  }
  const btn = $("#btn-reset-world");
  btn.disabled = true;
  try {
    showToast("Membuat safety backup dan mereset world...");
    await runJob("/api/world/reset", { confirmText: "RESET", levelSeed: seed });
    $("#reset-world-seed").value = "";
    showToast("World berhasil direset. Nyalakan server untuk generate world baru.");
    refreshStatus();
    refreshBackups();
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

// Plugin Manager
$("#btn-refresh-plugins").addEventListener("click", refreshPlugins);

$("#btn-upload-plugin").addEventListener("click", async () => {
  const fileInput = $("#plugin-upload-file");
  const file = fileInput.files?.[0];
  if (!file) {
    showToast("Pilih file plugin .jar terlebih dahulu", true);
    return;
  }
  if (!file.name.toLowerCase().endsWith(".jar")) {
    showToast("Hanya file .jar yang diperbolehkan", true);
    return;
  }
  const btn = $("#btn-upload-plugin");
  btn.disabled = true;
  try {
    await api(`/api/plugins/upload?filename=${encodeURIComponent(file.name)}`, {
      method: "POST",
      rawBody: true,
      headers: { "Content-Type": "application/octet-stream" },
      body: file,
    });
    fileInput.value = "";
    showToast(`Plugin ${file.name} terunggah (restart server untuk memuat plugin)`);
    refreshPlugins();
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

// Scoped Config File Editor
$("#scoped-config-select").addEventListener("change", (e) => {
  loadScopedConfigFile(e.target.value);
});
$("#btn-reload-scoped-config").addEventListener("click", () => {
  loadScopedConfigFile($("#scoped-config-select").value);
});
$("#btn-save-scoped-config").addEventListener("click", async () => {
  const relPath = $("#scoped-config-select").value;
  if (!relPath) return;
  const content = $("#scoped-config-editor").value;
  try {
    await api("/api/files/configs/content", {
      method: "PUT",
      body: JSON.stringify({ path: relPath, content }),
    });
    showToast(`Disimpan: ${relPath} (restart server jika perlu)`);
    refreshScopedConfigList();
  } catch (err) {
    showToast(err.message, true);
  }
});

$("#preset-friend").addEventListener("click", () => {
  renderPermissionCheckboxes($("#new-user-perms"), PRESETS.friend);
});
$("#preset-friend-start").addEventListener("click", () => {
  renderPermissionCheckboxes($("#new-user-perms"), PRESETS.friend_start);
});
$("#preset-mod").addEventListener("click", () => {
  renderPermissionCheckboxes($("#new-user-perms"), PRESETS.moderator);
});

$("#create-user-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const username = $("#new-user-name").value.trim();
    const password = $("#new-user-pass").value;
    const role = $("#new-user-role").value;
    const permissions = readCheckedPermissions($("#new-user-perms"));
    await api("/api/users", {
      method: "POST",
      body: JSON.stringify({ username, password, role, permissions }),
    });
    $("#new-user-name").value = "";
    $("#new-user-pass").value = "";
    showToast(`User ${username} berhasil dibuat`);
    refreshUsers();
  } catch (err) {
    showToast(err.message, true);
  }
});

$("#btn-refresh-users").addEventListener("click", refreshUsers);

$("#password-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const currentPassword = $("#pw-current").value;
  const newPassword = $("#pw-new").value;
  const confirmPassword = $("#pw-confirm").value;
  if (newPassword.length < 8) {
    showToast("Password baru minimal 8 karakter", true);
    return;
  }
  if (newPassword !== confirmPassword) {
    showToast("Konfirmasi password tidak cocok", true);
    return;
  }
  try {
    await api("/api/auth/change-password", {
      method: "POST",
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    $("#pw-current").value = "";
    $("#pw-new").value = "";
    $("#pw-confirm").value = "";
    showToast("Password berhasil diubah dan disimpan");
  } catch (err) {
    showToast(err.message, true);
  }
});

$$("#nav-tabs .tab").forEach((tab) => {
  tab.addEventListener("click", () => activateTab(tab.dataset.tab));
});

(async () => {
  try {
    const res = await api("/api/auth/me");
    showAppView(res.user);
  } catch {
    showLoginView();
  }
})();
