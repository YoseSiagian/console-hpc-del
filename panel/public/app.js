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
  backup_manage: "Kelola Backup, Upload World & Mods",
  files_manage: "File Manager (akses penuh, setara admin server)",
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
  "gdrive-upload": "Upload backup ke Google Drive",
  "file-copy": "Menyalin file",
  "file-extract": "Mengekstrak arsip",
};

let currentUser = null;
// The server being managed, as listed by /api/servers; null on the home pages.
let currentServer = null;
let statusTimer = null;
let consoleWs = null;
let toastTimer = null;
let lastServerState = "Offline";
let lastPlayers = [];
let lastOpsSet = new Set();
let lastGdriveState = { configured: false, redirectUri: "", accounts: [] };
let lastBackupSettings = {};
let activeUploadController = null;

// Permissions are per server: what the account may do on the open server.
function hasPerm(perm) {
  if (!currentUser) return false;
  if (currentUser.role === "admin") return true;
  return Boolean(currentServer?.permissions?.includes(perm));
}

function hasAnyPerm(perms) {
  return perms.some((p) => hasPerm(p));
}

// Builds an element: h("button", { className: "btn", onclick }, "Text")
function h(tag, props, ...children) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...children.filter((c) => c !== null && c !== undefined && c !== ""));
  return el;
}

// Resolves to true (or the typed text when `input` is given), or null when cancelled.
function ask({ title, text = "", input, placeholder = "", confirm = "OK", cancel = "Batal", danger = false }) {
  const dialog = $("#ask-dialog");
  const field = $("#ask-input");
  $("#ask-title").textContent = title;
  $("#ask-text").textContent = text;
  $("#ask-text").classList.toggle("hidden", !text);
  field.classList.toggle("hidden", input === undefined);
  field.value = input ?? "";
  field.placeholder = placeholder;
  $("#ask-cancel").textContent = cancel;
  $("#ask-confirm").textContent = confirm;
  $("#ask-confirm").className = `btn ${danger ? "btn-danger" : "btn-primary"}`;
  dialog.returnValue = "";
  dialog.showModal();
  if (input !== undefined) {
    const dot = field.value.lastIndexOf(".");
    field.focus();
    field.setSelectionRange(0, dot > 0 ? dot : field.value.length);
  } else {
    $(danger ? "#ask-cancel" : "#ask-confirm").focus();
  }
  return new Promise((resolve) => {
    dialog.addEventListener(
      "close",
      () => {
        const yes = dialog.returnValue === "yes";
        resolve(yes ? (input === undefined ? true : field.value.trim() || null) : null);
      },
      { once: true }
    );
  });
}

$("#ask-cancel").addEventListener("click", () => $("#ask-dialog").close());

function showToast(message, isError = false) {
  const el = $("#toast");
  el.textContent = message;
  el.classList.toggle("toast-error", isError);
  el.classList.remove("hidden");
  // A modal dialog covers everything outside it, so show the message inside the open one.
  ($("dialog[open]") || document.body).appendChild(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), isError ? 8000 : 4500);
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 KB";
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  if (bytes < mib) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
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
  // `global` requests are not about the open server, such as the server list itself.
  const isGlobal = options.global === true;
  const fetchOpts = { ...options };
  delete fetchOpts.rawBody;
  delete fetchOpts.global;

  const serverHeader = currentServer && !isGlobal ? { "X-Server": currentServer.id } : {};
  const headers = isRawBody
    ? { ...serverHeader, ...(fetchOpts.headers || {}) }
    : { "Content-Type": "application/json", ...serverHeader, ...(fetchOpts.headers || {}) };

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
    // Jobs run one at a time across the panel; only follow the ones of this server.
    if (!job || (job.serverId && job.serverId !== currentServer?.id)) return;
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
  const serverId = currentServer.id;
  consoleWs = new WebSocket(`${proto}//${location.host}/ws/console?server=${encodeURIComponent(serverId)}`);
  consoleWs.serverId = serverId;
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
  const socket = consoleWs;
  consoleWs.onclose = async (ev) => {
    if (consoleWs === socket) consoleWs = null;
    // A socket of a server the user has since left is not reopened.
    if (!currentServer || currentServer.id !== serverId) return;
    if (ev.code === 4401 && currentUser) {
      // The password or access changed: reload what this account may do here.
      try {
        const { user } = await api("/api/auth/me");
        currentUser = user;
        await refreshServerList();
        const fresh = serverList.find((s) => s.id === serverId);
        if (fresh && String(fresh.permissions) === String(currentServer.permissions)) connectConsoleWs();
        else openRoute();
      } catch {
        showLoginView();
      }
      return;
    }
    if (currentUser && hasPerm("console_view")) {
      setTimeout(() => currentServer?.id === serverId && connectConsoleWs(), 3000);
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

function makeCopyButton(value, label = "Copy", toastLabel = "Disalin", btnClass = "btn btn-sm btn-primary") {
  const btn = h("button", { type: "button", className: btnClass }, label);
  let resetTimer = null;
  btn.addEventListener("click", async () => {
    const val = String(value || "").trim();
    if (!val || val === "-") return;
    try {
      await copyText(val);
      clearTimeout(resetTimer);
      btn.textContent = "";
      btn.appendChild(renderCheckIconSvg());
      btn.appendChild(document.createTextNode("Copied!"));
      btn.classList.add("btn-copied");
      showToast(`${toastLabel}: ${val}`);
      resetTimer = setTimeout(() => {
        btn.classList.remove("btn-copied");
        btn.textContent = label;
      }, 2000);
    } catch {
      showToast("Gagal menyalin", true);
    }
  });
  return btn;
}

const DEFAULT_MODPACK_DATA = {
  version: "Minecraft 1.21.1 · NeoForge 21.1.268",
  serverAddress: "play.example.com",
  lanAddress: "127.0.0.1:25565",
  voicePort: 24454,
  packs: [
    {
      id: "core",
      filename: "HTTYD-Core-Required.zip",
      name: "HTTYD Core Pack",
      badge: "Required",
      required: true,
      description: "Core NeoForge 1.21.1 mods required to join the server (dragons, worldgen, combat, voice chat, optimizations).",
      modCount: null,
      sha256: null,
      available: false,
      sizeBytes: 0,
      url: "/downloads/HTTYD-Core-Required.zip",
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
      available: false,
      sizeBytes: 0,
      url: "/downloads/HTTYD-Visuals-QoL-Optional.zip",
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
      available: false,
      sizeBytes: 0,
      url: "/downloads/HTTYD-Voxy-Addon-Optional.zip",
    },
  ],
};

let lastModpackData = DEFAULT_MODPACK_DATA;

function renderModpackCard(container, data) {
  if (!container) return;
  const info = data || DEFAULT_MODPACK_DATA;
  const serverAddress = info.serverAddress || "play.example.com";
  const versionText = info.version || "Minecraft 1.21.1 · NeoForge 21.1.268";
  const voicePort = info.voicePort || 24454;
  const packs = Array.isArray(info.packs) && info.packs.length ? info.packs : DEFAULT_MODPACK_DATA.packs;

  const ipBar = h("div", { className: "modpack-ip-bar" },
    h("div", {},
      h("span", { className: "address-label" }, "Server Address (Public)"),
      h("div", { className: "address-box" },
        h("code", {}, serverAddress),
        makeCopyButton(serverAddress, "Copy IP", "Alamat disalin", "btn btn-sm btn-primary")
      )
    )
  );

  const packCards = packs.map((pack) => {
    const isGpu = /gpu/i.test(pack.badge || "");
    const badgeClass = pack.required ? "badge badge-running" : isGpu ? "badge badge-warn" : "badge badge-role";

    const metaParts = [];
    if (pack.available && pack.sizeBytes > 0) {
      metaParts.push(h("span", {}, formatBytes(pack.sizeBytes)));
    }
    if (Number.isInteger(pack.modCount) && pack.modCount > 0) {
      metaParts.push(h("span", {}, `${pack.modCount} mods`));
    }
    if (pack.sha256) {
      const shortSha = pack.sha256.slice(0, 12);
      metaParts.push(
        h("span", { className: "modpack-sha", title: `SHA-256: ${pack.sha256}` },
          h("code", {}, shortSha),
          makeCopyButton(pack.sha256, "Copy SHA", "SHA-256 disalin", "btn btn-xs btn-ghost")
        )
      );
    }

    const actionEl = pack.available
      ? h("a", {
          className: `btn btn-sm ${pack.required ? "btn-primary" : "btn-ghost"} full-width`,
          href: pack.url || `/downloads/${pack.filename}`,
          download: pack.filename,
        }, `Download ${pack.filename.endsWith(".zip") ? ".zip" : ""}`.trim())
      : h("span", { className: "modpack-pending" }, "Preparing bundle...");

    return h("article", { className: "modpack-pack" },
      h("div", { className: "modpack-pack-head" },
        h("strong", {}, pack.name),
        h("span", { className: badgeClass }, pack.badge || (pack.required ? "Required" : "Optional"))
      ),
      h("p", { className: "modpack-pack-desc" }, pack.description || ""),
      metaParts.length ? h("div", { className: "modpack-pack-meta" }, ...metaParts) : null,
      actionEl
    );
  });

  const setup = h("div", { className: "modpack-setup" },
    h("h3", {}, "SKlauncher Quick Setup (4 Langkah)"),
    h("ol", { className: "modpack-steps" },
      h("li", {}, "Create a ", h("strong", {}, "Minecraft 1.21.1 · NeoForge "), h("code", {}, "21.1.268"), " profile in SKlauncher with ", h("strong", {}, "4–6 GB RAM"), "."),
      h("li", {}, "Download & unzip ", h("code", {}, "HTTYD-Core-Required.zip"), " into your instance folder (", h("code", {}, "mods/"), ")."),
      h("li", {}, h("em", {}, "(Optional)"), " Unzip ", h("code", {}, "HTTYD-Visuals-QoL-Optional.zip"), " (and/or ", h("code", {}, "HTTYD-Voxy-Addon-Optional.zip"), " for strong GPUs) into the same folder."),
      h("li", {}, "Join ", h("code", {}, serverAddress), " and press ", h("code", {}, "V"), " in-game to configure Simple Voice Chat.")
    )
  );

  const card = h("div", { className: "card modpack-card" },
    h("div", { className: "card-header" },
      h("h2", {}, "Join & Modpack Downloads"),
      h("div", { className: "modpack-badges" },
        h("span", { className: "badge badge-role" }, versionText),
        h("span", { className: "badge badge-running" }, `Voice Chat UDP ${voicePort}`)
      )
    ),
    ipBar,
    h("div", { className: "modpack-grid" }, ...packCards),
    setup
  );

  container.replaceChildren(card);
}

function renderAllModpackSlots(data) {
  lastModpackData = data || DEFAULT_MODPACK_DATA;
  renderModpackCard($("#tab-modpack-slot"), lastModpackData);
}

async function refreshModpack() {
  try {
    const data = await api("/api/modpack");
    renderAllModpackSlots(data);
  } catch {
    renderAllModpackSlots(lastModpackData);
  }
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
  // Rebuilding on every refresh would reset a menu the user is choosing from.
  const signature = JSON.stringify([list, serverState, [...opsSet], hasPerm("players_manage")]);
  if (ul.dataset.signature === signature) return;
  ul.dataset.signature = signature;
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
  if (tpsData.mspt !== null && tpsData.mspt !== undefined) {
    parts.push(`MSPT: ${Number(tpsData.mspt).toFixed(1)} ms`);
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
  const stateChanged = lastServerState !== server.state;
  lastServerState = server.state;
  lastPlayers = players?.players || [];
  $("#restart-banner").classList.toggle("hidden", !data.restartNeeded);
  $("#btn-restart-now").classList.toggle("hidden", !(hasPerm("power_start") && hasPerm("power_stop")));
  if (stateChanged) {
    // What can be edited depends on whether the server runs.
    if (!$("#tab-config").classList.contains("hidden")) refreshConfig();
    if (!$("#tab-files").classList.contains("hidden") && fm.view === "folder") renderFmNotice();
  }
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
  const lockBanner = $("#ta-lock-banner");
  lockBanner.classList.toggle("hidden", !locked);
  if (locked) {
    const titleEl = $("#ta-lock-title");
    const detailEl = $("#ta-lock-detail");
    if (titleEl) {
      titleEl.textContent = taLock?.reason || "Resource Lock Active — Server Start Locked";
    }
    if (detailEl) {
      detailEl.textContent = taLock?.container
        ? `Container ${taLock.container} sedang aktif di host. Tombol Start/Restart dikunci sementara untuk mencegah OOM.`
        : "Tombol Start/Restart dikunci sementara untuk mencegah OOM.";
    }
  }

  $("#btn-start").disabled = locked || server.state !== "Offline";
  $("#btn-restart").disabled = locked || server.state === "Offline";
  $("#btn-stop").disabled = server.state === "Offline";

  const isRunning = server.state === "Running";
  $$(".dash-online-only").forEach((el) => {
    el.disabled = !isRunning;
  });

  const memPercent =
    server.memPercent !== undefined && server.memPercent !== null
      ? Number(server.memPercent)
      : server.memLimitBytes > 0
        ? (server.memUsedBytes / server.memLimitBytes) * 100
        : 0;
  $("#stat-cpu").textContent = `${server.cpuPercent.toFixed(1)}%`;
  $("#stat-ram").textContent = `${formatBytes(server.memUsedBytes)} / ${formatBytes(server.memLimitBytes)} (${Math.round(memPercent)}%)`;
  const maxPlayers = players?.max || 10;
  $("#stat-players").textContent = `${players?.online || 0} / ${maxPlayers}`;
  renderTpsDisplay(tps, server.state);
  const worldDiskEl = $("#stat-world-disk");
  if (worldDiskEl) worldDiskEl.textContent = formatBytes(worldSizeBytes);
  $("#stat-uptime").textContent = formatDuration(server.uptimeSeconds);
  window.mcMetrics?.updateLive(data);
  // Each server has its own addresses; a missing one is hidden rather than guessed.
  const publicAddress = data.addresses?.public || serverAddress || "";
  const lanAddress = data.addresses?.lan || "";
  $("#server-address-public").textContent = publicAddress || "-";
  $("#server-address-lan").textContent = lanAddress || "-";
  $("#address-public-row").classList.toggle("hidden", !publicAddress);
  $("#address-lan-row").classList.toggle("hidden", !lanAddress);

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
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        await onRemove.handler(name);
      } catch (err) {
        showToast(err.message, true);
        btn.disabled = false;
      }
    });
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

function renderGdriveSection(gdriveData, backupSettings) {
  lastGdriveState = gdriveData || { configured: false, redirectUri: "", accounts: [] };
  const accounts = Array.isArray(lastGdriveState.accounts) ? lastGdriveState.accounts : [];
  const connectBtn = $("#btn-gdrive-connect");
  const unconfNotice = $("#gdrive-unconfigured-notice");
  const uriEl = $("#gdrive-redirect-uri");
  const listEl = $("#gdrive-accounts-list");
  const form = $("#gdrive-settings-form");
  const backupDriveBtn = $("#btn-create-backup-gdrive");

  const connectHref = currentServer
    ? `/api/gdrive/connect?server=${encodeURIComponent(currentServer.id)}`
    : "#";
  if (connectBtn) {
    connectBtn.href = connectHref;
    connectBtn.classList.toggle("disabled", !lastGdriveState.configured);
    connectBtn.setAttribute("aria-disabled", String(!lastGdriveState.configured));
  }
  if (uriEl && lastGdriveState.redirectUri) {
    uriEl.textContent = lastGdriveState.redirectUri;
  }
  if (unconfNotice) {
    unconfNotice.classList.toggle("hidden", Boolean(lastGdriveState.configured));
  }

  if (listEl) {
    listEl.innerHTML = "";
    if (accounts.length === 0) {
      const empty = document.createElement("div");
      empty.className = "stack-row muted small";
      empty.textContent = lastGdriveState.configured
        ? "Belum ada akun Google Drive yang terhubung. Klik tombol di atas untuk memilih akun Anda."
        : "Setelah OAuth dikonfigurasi, setiap user dapat memilih akun Google Drive masing-masing di sini.";
      listEl.appendChild(empty);
    } else {
      for (const acc of accounts) {
        const row = document.createElement("div");
        row.className = "stack-row gdrive-account-row";

        const meta = document.createElement("div");
        meta.className = "stack-row-meta";
        const titleRow = document.createElement("div");
        titleRow.className = "brand-row";
        const title = document.createElement("strong");
        title.textContent = acc.email;
        const badge = document.createElement("span");
        badge.className = `badge ${acc.lastError ? "badge-warn" : "badge-running"}`;
        badge.textContent = acc.lastError ? "Perlu Login Ulang" : "Terhubung";
        titleRow.append(title, badge);
        meta.appendChild(titleRow);

        const sub = document.createElement("span");
        sub.className = `small ${acc.lastError ? "error-text" : "muted"}`;
        sub.style.marginBottom = "0";
        sub.textContent = acc.lastError || `Folder: MC-Panel-Backups/${currentServer?.id || "main"}`;
        meta.appendChild(sub);

        const actions = document.createElement("div");
        actions.className = "stack-row-actions";
        if (lastGdriveState.configured) {
          const reauth = document.createElement("a");
          reauth.className = "btn btn-sm btn-ghost";
          reauth.href = connectHref;
          reauth.textContent = "Hubungkan Ulang";
          actions.appendChild(reauth);
        }
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "btn btn-sm btn-danger";
        delBtn.textContent = "Putuskan";
        delBtn.addEventListener("click", async () => {
          if (!confirm(`Putuskan akun Google Drive "${acc.email}" dari panel? File backup yang sudah ada di Drive tidak dihapus.`)) return;
          try {
            await api(`/api/gdrive/accounts/${encodeURIComponent(acc.id)}`, { method: "DELETE" });
            showToast(`Akun Google Drive ${acc.email} diputuskan`);
            refreshBackups();
          } catch (err) {
            showToast(err.message, true);
          }
        });
        actions.appendChild(delBtn);

        row.append(meta, actions);
        listEl.appendChild(row);
      }
    }
  }

  if (form) {
    form.classList.toggle("hidden", accounts.length === 0);
    if (accounts.length > 0) {
      const sel = form.elements.gdriveAccountId;
      sel.innerHTML = "";
      for (const acc of accounts) {
        const opt = document.createElement("option");
        opt.value = String(acc.id);
        opt.textContent = acc.email;
        sel.appendChild(opt);
      }
      if (backupSettings?.gdriveAccountId && accounts.some((a) => a.id === backupSettings.gdriveAccountId)) {
        sel.value = String(backupSettings.gdriveAccountId);
      }
      form.elements.autoUploadGdrive.value = backupSettings?.autoUploadGdrive ? "true" : "false";
      form.elements.deleteLocalAfterUpload.value = backupSettings?.deleteLocalAfterUpload ? "true" : "false";
      form.elements.maxGdriveBackups.value = String(backupSettings?.maxGdriveBackups ?? 5);
    }
  }

  if (backupDriveBtn) {
    backupDriveBtn.classList.toggle("hidden", !(lastGdriveState.configured && accounts.length > 0));
  }
}

async function refreshGdrive(backupSettings = lastBackupSettings) {
  if (!hasPerm("backup_manage")) return;
  try {
    const data = await api("/api/gdrive/status");
    renderGdriveSection(data, backupSettings);
  } catch {
    renderGdriveSection({ configured: false, redirectUri: "", accounts: [] }, backupSettings);
  }
}

async function refreshBackups() {
  if (!hasPerm("backup_manage")) return;
  try {
    const [data, gdriveData] = await Promise.all([
      api("/api/backups"),
      api("/api/gdrive/status").catch(() => ({ configured: false, redirectUri: "", accounts: [] })),
    ]);
    const s = data.settings || {};
    lastBackupSettings = s;
    renderGdriveSection(gdriveData, s);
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
    const connectedAccounts = gdriveData?.accounts || [];
    for (const b of backups) {
      const row = document.createElement("div");
      row.className = "stack-row";

      const meta = document.createElement("div");
      meta.className = "stack-row-meta";
      const titleRow = document.createElement("div");
      titleRow.className = "brand-row";
      const title = document.createElement("strong");
      title.textContent = b.filename;
      const storage = b.storage || "local";
      const locBadge = document.createElement("span");
      locBadge.className = `badge ${storage === "gdrive" ? "badge-gdrive" : storage === "both" ? "badge-both" : "badge-hpc"}`;
      locBadge.textContent = storage === "gdrive" ? "Google Drive" : storage === "both" ? "HPC + Drive" : "HPC";
      titleRow.append(title, locBadge);

      const sub = document.createElement("span");
      sub.className = "muted small";
      const driveInfo = b.gdriveEmail ? ` • Drive: ${b.gdriveEmail}` : "";
      sub.textContent = `${formatWibDate(b.createdAt)} • ${b.type} • ${formatBytes(b.sizeBytes)} • oleh ${b.createdBy}${driveInfo}`;
      meta.appendChild(titleRow);
      meta.appendChild(sub);

      const actions = document.createElement("div");
      actions.className = "stack-row-actions";

      if (storage !== "gdrive") {
        const dlLink = document.createElement("a");
        dlLink.className = "btn btn-sm btn-ghost";
        dlLink.href = `/api/backups/${encodeURIComponent(b.id)}/download`;
        dlLink.textContent = "Download";
        actions.appendChild(dlLink);
      }

      if (b.gdriveWebUrl) {
        const driveLink = document.createElement("a");
        driveLink.className = "btn btn-sm btn-ghost";
        driveLink.href = b.gdriveWebUrl;
        driveLink.target = "_blank";
        driveLink.rel = "noopener noreferrer";
        driveLink.textContent = "Buka di Drive";
        actions.appendChild(driveLink);
      }

      if (storage === "local" && b.type !== "pre-restore" && gdriveData?.configured && connectedAccounts.length > 0) {
        const upBtn = document.createElement("button");
        upBtn.type = "button";
        upBtn.className = "btn btn-sm btn-success";
        upBtn.textContent = "Upload ke Drive";
        upBtn.addEventListener("click", async () => {
          const selectedId =
            Number($("#gdrive-settings-form")?.elements?.gdriveAccountId?.value) ||
            connectedAccounts[0].id;
          const deleteLocal = $("#gdrive-settings-form")?.elements?.deleteLocalAfterUpload?.value === "true";
          try {
            showToast("Mengunggah backup ke Google Drive...");
            await runJob(`/api/backups/${encodeURIComponent(b.id)}/upload-gdrive`, {
              accountId: selectedId,
              deleteLocal,
            });
            showToast(`Backup ${b.filename} terunggah & terverifikasi MD5 di Google Drive`);
            refreshBackups();
          } catch (err) {
            showToast(err.message, true);
          }
        });
        actions.appendChild(upBtn);
      }

      const restoreBtn = document.createElement("button");
      restoreBtn.className = "btn btn-sm btn-warning";
      restoreBtn.textContent = "Restore";
      restoreBtn.addEventListener("click", async () => {
        const srcHint = storage === "gdrive" ? "\n(File akan diunduh dari Google Drive terlebih dahulu.)" : "";
        if (!confirm(`Restore world dari "${b.filename}"?${srcHint}\n\nServer Minecraft akan dihentikan terlebih dahulu.`)) return;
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
        const scopeHint = storage === "both" ? " (dari HPC & Google Drive)" : storage === "gdrive" ? " (dari Google Drive)" : "";
        if (!confirm(`Hapus permanen arsip "${b.filename}"${scopeHint}?`)) return;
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

async function refreshMods() {
  if (!hasPerm("backup_manage")) return;
  try {
    const data = await api("/api/mods");
    const listEl = $("#mods-list");
    listEl.innerHTML = "";
    const mods = data.mods || [];
    if (mods.length === 0) {
      const empty = document.createElement("div");
      empty.className = "stack-row muted";
      empty.textContent = "Belum ada mod .jar terpasang.";
      listEl.appendChild(empty);
      return;
    }
    for (const m of mods) {
      const row = document.createElement("div");
      row.className = "stack-row";

      const meta = document.createElement("div");
      meta.className = "stack-row-meta";
      const title = document.createElement("strong");
      title.textContent = m.name;
      const sub = document.createElement("span");
      sub.className = "muted xsmall";
      sub.textContent = `${formatBytes(m.sizeBytes)} • Diubah ${formatWibDate(m.updatedAt)}`;
      meta.appendChild(title);
      meta.appendChild(sub);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn btn-sm btn-danger";
      delBtn.textContent = "Delete";
      delBtn.addEventListener("click", async () => {
        if (!confirm(`Hapus mod "${m.name}"? (Perlu Restart server agar nonaktif)`)) return;
        try {
          await api(`/api/mods/${encodeURIComponent(m.name)}`, { method: "DELETE" });
          showToast(`Mod ${m.name} dihapus (restart server untuk menerapkan)`);
          refreshMods();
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

function refreshFilesTab(path) {
  $("#fm-card").classList.toggle("hidden", !hasPerm("files_manage"));
  $("#files-shortcuts").classList.toggle("hidden", !hasPerm("backup_manage"));
  openFolder(path ?? fm.path, { push: false });
  refreshMods();
  refreshQuickConfigs();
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
    const servers = data.servers || [];
    const serverName = (id) => servers.find((s) => s.id === id)?.name || id;
    const pick = $("#new-user-server");
    const picked = pick.value;
    pick.replaceChildren(...servers.map((s) => h("option", { value: s.id, selected: s.id === picked }, s.name)));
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
      const access = u.role === "admin" ? [["Semua server", "akses penuh"]] : Object.entries(u.servers || {})
        .map(([id, perms]) => [serverName(id), `${perms.length} izin`]);
      if (!access.length) access.push(["Belum ada server", ""]);
      for (const [name, detail] of access) {
        chipRow.appendChild(h("span", { className: "chip", title: detail }, detail ? `${name}: ${detail}` : name));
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
          // Pick a server, then choose whether and how this user may use it.
          const select = h("select", { ariaLabel: "Server" },
            ...servers.map((s) => h("option", { value: s.id }, s.name)));
          const allowed = h("input", { type: "checkbox" });
          const box = document.createElement("div");
          box.className = "perm-box";
          const showServer = () => {
            const perms = u.servers?.[select.value];
            allowed.checked = Boolean(perms);
            renderPermissionCheckboxes(box, perms || PRESETS.friend);
            box.classList.toggle("hidden", !allowed.checked);
          };
          select.addEventListener("change", showServer);
          allowed.addEventListener("change", () => box.classList.toggle("hidden", !allowed.checked));
          showServer();
          editor.appendChild(h("div", { className: "quick-actions" }, select,
            h("label", { className: "checkbox-row" }, allowed, h("span", {}, "Boleh membuka server ini"))));
          const saveBtn = document.createElement("button");
          saveBtn.className = "btn btn-sm btn-primary";
          saveBtn.style.marginTop = "8px";
          saveBtn.textContent = "Simpan Izin";
          saveBtn.addEventListener("click", async () => {
            try {
              await api(`/api/users/${encodeURIComponent(u.id)}`, {
                method: "PUT",
                body: JSON.stringify({ servers: { [select.value]: allowed.checked ? readCheckedPermissions(box) : null } }),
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

// Shows what the account may do on the open server.
function applyRbacVisibility() {
  $("#user-badge").textContent = `${currentUser.username} (${currentUser.role})`;
  $("#server-name").textContent = currentServer.name;
  $("#server-version").textContent = currentServer.versionLabel || "Minecraft";
  document.title = `${currentServer.name} · Game Panel`;

  $("#btn-start").classList.toggle("hidden", !hasPerm("power_start"));
  $("#btn-stop").classList.toggle("hidden", !hasPerm("power_stop"));
  $("#btn-restart").classList.toggle("hidden", !(hasPerm("power_start") && hasPerm("power_stop")));

  const canSendConsole = hasPerm("console_send");
  $("#console-quick-actions").classList.toggle("hidden", !canSendConsole);
  $("#command-form").classList.toggle("hidden", !canSendConsole);
  $("#say-form").classList.toggle("hidden", !canSendConsole);
  $("#dashboard-quick-card").classList.toggle("hidden", !canSendConsole);

  $("#cfg-raw").classList.toggle("hidden", !hasPerm("files_manage"));

  let firstVisibleTab = null;
  $$("#nav-tabs .tab").forEach((tab) => {
    const reqPerm = tab.dataset.perm;
    let visible = true;
    if (tab.dataset.modpack === "true") {
      visible = currentServer.showModpack;
    } else if (reqPerm) {
      const perms = reqPerm.split(",").map((s) => s.trim()).filter(Boolean);
      visible = hasAnyPerm(perms);
    }

    tab.classList.toggle("hidden", !visible);
    if (visible && !firstVisibleTab) {
      firstVisibleTab = tab.dataset.tab;
    }
  });

  defaultTab = firstVisibleTab;
}

// The address bar remembers the page, server, tab and folder, so refresh and Back work:
// #servers, #users, #account, or #s/<server>/<tab>/<folder...>.
let defaultTab = null;

function setRoute(tab, path = "") {
  const parts = currentServer ? ["s", currentServer.id, tab, ...path.split("/").filter(Boolean)] : [tab];
  const hash = `#${parts.map(encodeURIComponent).join("/")}`;
  if (location.hash !== hash) history.pushState(null, "", hash);
}

function openRoute() {
  let parts = [];
  try {
    parts = location.hash.slice(1).split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    // A damaged address opens the server list
  }
  if (parts[0] === "s" && parts[1]) return enterServer(parts[1], parts[2], parts.slice(3).join("/"), { push: false });
  return showHome(parts[0], { push: false });
}

window.addEventListener("popstate", () => currentUser && openRoute());

function openServerTab(tabName, filesPath) {
  const tab = $$("#nav-tabs .tab").find((t) => t.dataset.tab === tabName && !t.classList.contains("hidden"));
  activateTab(tab ? tabName : defaultTab, tab ? filesPath : undefined);
}

function activateTab(tabName, filesPath) {
  $$("#nav-tabs .tab").forEach((t) => {
    t.classList.toggle("active", t.dataset.tab === tabName);
    if (t.dataset.tab === tabName) {
      const nav = t.parentElement;
      nav.scrollLeft = t.offsetLeft - nav.offsetLeft - (nav.clientWidth - t.offsetWidth) / 2;
    }
  });
  $$(".tab-panel").forEach((p) => {
    p.classList.toggle("hidden", p.id !== `tab-${tabName}`);
  });
  if (tabName === "dashboard") window.mcMetrics?.refreshHistory();
  if (tabName === "players") refreshPlayers();
  if (tabName === "config") refreshConfig();
  if (tabName === "backups") refreshBackups();
  if (tabName === "files") refreshFilesTab(filesPath);
  if (tabName === "modpack") refreshModpack();
}

function stopServerActivity() {
  clearInterval(statusTimer);
  window.mcMetrics?.stopPolling();
  $("#job-banner").classList.add("hidden");
  if (consoleWs) {
    consoleWs.close();
    consoleWs = null;
  }
}

function showLoginView() {
  currentUser = null;
  currentServer = null;
  // Nothing of the previous account may carry over to the next one.
  serverList = [];
  $("#server-grid").replaceChildren();
  $("#users-list").replaceChildren();
  $$("dialog[open]").forEach((d) => d.close());
  stopServerActivity();
  clearInterval(homeTimer);
  $("#app-view").classList.add("hidden");
  $("#home-view").classList.add("hidden");
  $("#login-view").classList.remove("hidden");
  document.title = "Game Panel";
}

// After login: open the page in the address bar, or the server list.
function showAppView(user) {
  currentUser = user;
  serverList = [];
  $("#login-view").classList.add("hidden");
  renderPermissionCheckboxes($("#new-user-perms"), PRESETS.friend);
  openRoute();
}

// Clears what belongs to the previous server before another one opens.
function resetServerUi() {
  stopServerActivity();
  window.mcMetrics?.reset();
  $("#console-output").textContent = "";
  $("#restart-banner").classList.add("hidden");
  $("#ta-lock-banner").classList.add("hidden");
  for (const id of ["#dashboard-online-list", "#online-list"]) {
    $(id).replaceChildren();
    delete $(id).dataset.signature;
  }
  lastServerState = "Offline";
  lastPlayers = [];
  lastOpsSet = new Set();
  Object.assign(fm, { path: "", entries: [], clipboard: null, view: "folder" });
  fm.selected.clear();
  cfg.items = [];
  cfg.pending.clear();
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

function confirmPower(action, confirmLabel) {
  return ask({
    title: `${action} server sekarang?`,
    text: lastPlayers.length
      ? `Sedang bermain: ${lastPlayers.join(", ")}. Mereka akan terputus.`
      : "World disimpan dulu. Tidak ada pemain online.",
    confirm: confirmLabel,
    danger: true,
  });
}

$("#btn-stop").addEventListener("click", async () => {
  if (!(await confirmPower("Matikan", "Matikan"))) return;
  try {
    showToast("Mengirim save-all dan mematikan mc-server...");
    await api("/api/power/stop", { method: "POST" });
    showToast("mc-server berhenti bersih");
    refreshStatus();
  } catch (err) {
    showToast(err.message, true);
  }
});

$("#btn-restart-now").addEventListener("click", () => $("#btn-restart").click());

$("#btn-restart").addEventListener("click", async () => {
  if (!(await confirmPower("Restart", "Restart"))) return;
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

$("#btn-create-backup-gdrive").addEventListener("click", async () => {
  const accounts = lastGdriveState?.accounts || [];
  if (!lastGdriveState?.configured || accounts.length === 0) {
    showToast("Hubungkan akun Google Drive terlebih dahulu", true);
    return;
  }
  const form = $("#gdrive-settings-form");
  const accountId = Number(form?.elements?.gdriveAccountId?.value) || accounts[0].id;
  const deleteLocal = form?.elements?.deleteLocalAfterUpload?.value === "true";
  const btn = $("#btn-create-backup-gdrive");
  btn.disabled = true;
  try {
    showToast("Membuat backup world & mengunggah ke Google Drive...");
    const res = await runJob("/api/backups", { uploadToGdriveAccountId: accountId, deleteLocal });
    showToast(`Backup selesai & terunggah ke Google Drive: ${res.backup?.filename}`);
    refreshBackups();
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

$("#btn-gdrive-connect").addEventListener("click", (e) => {
  if (!lastGdriveState?.configured) {
    e.preventDefault();
    showToast("Google Drive OAuth belum dikonfigurasi di server (.env)", true);
  }
});

$("#gdrive-settings-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    await api("/api/backups/settings", {
      method: "PUT",
      body: JSON.stringify({
        gdriveAccountId: f.elements.gdriveAccountId.value ? Number(f.elements.gdriveAccountId.value) : null,
        autoUploadGdrive: f.elements.autoUploadGdrive.value === "true",
        deleteLocalAfterUpload: f.elements.deleteLocalAfterUpload.value === "true",
        maxGdriveBackups: Number(f.elements.maxGdriveBackups.value),
      }),
    });
    showToast("Pengaturan Google Drive disimpan");
    refreshBackups();
  } catch (err) {
    showToast(err.message, true);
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

// Mods Manager
$("#btn-refresh-mods").addEventListener("click", refreshMods);

$("#btn-upload-mod").addEventListener("click", async () => {
  const fileInput = $("#mod-upload-file");
  const file = fileInput.files?.[0];
  if (!file) {
    showToast("Pilih file mod .jar terlebih dahulu", true);
    return;
  }
  if (!file.name.toLowerCase().endsWith(".jar")) {
    showToast("Hanya file .jar yang diperbolehkan", true);
    return;
  }
  const btn = $("#btn-upload-mod");
  btn.disabled = true;
  try {
    await api(`/api/mods/upload?filename=${encodeURIComponent(file.name)}`, {
      method: "POST",
      rawBody: true,
      headers: { "Content-Type": "application/octet-stream" },
      body: file,
    });
    fileInput.value = "";
    showToast(`Mod ${file.name} terunggah (restart server untuk memuat mod)`);
    refreshMods();
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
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
    const serverId = $("#new-user-server").value;
    await api("/api/users", {
      method: "POST",
      body: JSON.stringify({ username, password, role, permissions, servers: serverId ? { [serverId]: permissions } : {} }),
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
  tab.addEventListener("click", () => {
    setRoute(tab.dataset.tab, tab.dataset.tab === "files" ? fm.path : "");
    activateTab(tab.dataset.tab);
  });
});

// Runs after files.js and settings.js are loaded.
document.addEventListener("DOMContentLoaded", async () => {
  const params = new URLSearchParams(location.search);
  const gdriveStatus = params.get("gdrive");
  const gdriveErr = params.get("gdrive_error");
  if (gdriveStatus || gdriveErr) {
    history.replaceState(null, "", location.pathname + location.hash);
  }
  try {
    const res = await api("/api/auth/me");
    showAppView(res.user);
    if (gdriveStatus === "connected") {
      showToast("Akun Google Drive berhasil terhubung!");
    } else if (gdriveErr) {
      const msg =
        gdriveErr === "session"
          ? "Sesi login habis saat menghubungkan Google Drive. Silakan login ulang."
          : gdriveErr === "access_denied"
          ? "Akses Google Drive dibatalkan."
          : `Gagal menghubungkan Google Drive: ${gdriveErr}`;
      showToast(msg, true);
    }
  } catch {
    showLoginView();
    if (gdriveErr) {
      showToast("Silakan login dulu sebelum menghubungkan Google Drive.", true);
    }
  }
});
