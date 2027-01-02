"use strict";

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const CHUNK_SIZE_BYTES = 20 * 1024 * 1024; // 20 MB per chunk (safe under Cloudflare 100 MB limit)

const PERM_LABELS = {
  view_dashboard: "Melihat status dan pemain online",
  power_start: "Menyalakan server",
  power_stop: "Mematikan dan merestart server",
  console_view: "Melihat console",
  console_send: "Mengirim perintah dan mengubah aturan game",
  players_manage: "Mengatur pemain: gamemode, teleport, kick, ban, OP, whitelist",
  config_edit: "Mengubah pengaturan server",
  backup_manage: "Mengurus backup, world, dan mod",
  files_manage: "Membuka dan mengubah semua file (setara admin server)",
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
  restore: "Pemulihan world",
  "world-upload": "Pemasangan world",
  "world-reset": "Pembuatan world baru",
  "gdrive-upload": "Unggah backup ke Google Drive",
  "file-copy": "Penyalinan file",
  "file-extract": "Ekstrak arsip",
};

// Server state from the API -> text and color in the header and the server list.
const STATE_LABELS = {
  Running: ["Menyala", "state-ok"],
  Starting: ["Sedang dinyalakan", "state-warn"],
  Offline: ["Mati", ""],
  Unavailable: ["Tidak bisa dihubungi", "state-bad"],
};

const GAMEMODES = [["survival", "Survival"], ["creative", "Creative"], ["adventure", "Adventure"], ["spectator", "Spectator"]];

let currentUser = null;
// The server being managed, as listed by /api/servers; null on the home pages.
let currentServer = null;
let statusTimer = null;
let consoleWs = null;
let toastTimer = null;
let lastServerState = "Offline";
let serverLocked = false;
let powerText = ""; // what is happening to the server while a power request runs
let statusFailures = 0;
let lastPlayers = [];
let lastOpsSet = new Set();
let lastGdriveState = { configured: false, redirectUri: "", accounts: [] };
let lastBackupSettings = {};
let activeUploadController = null;
const followedJobs = new Set();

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

function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.appendChild(use);
  return svg;
}

// A "more" button that opens a menu of [label, action, isDangerous] entries.
function moreButton(label, items) {
  const btn = h("button", { type: "button", className: "icon-btn", ariaLabel: label, title: "Pilihan lain" }, icon("more"));
  btn.addEventListener("click", (e) => {
    const box = btn.getBoundingClientRect();
    openMenu(box.right, box.bottom, items());
    e.stopPropagation();
  });
  return btn;
}

/* Asks in a dialog. Resolves to null when cancelled, otherwise to true, the typed text or the picked option.
   input: starting text    options: [value, label] pairs to pick from    optional: empty text is fine
   secret: a new password  mustType: word that has to be typed before going on */
function ask({
  title, text = "", label = "", input, options, optional = false, secret = false, mustType,
  placeholder = "", confirm = "OK", cancel = "Batal", danger = false,
}) {
  const dialog = $("#ask-dialog");
  const field = $("#ask-input");
  const select = $("#ask-select");
  const typed = input !== undefined || secret || Boolean(mustType);
  $("#ask-title").textContent = title;
  $("#ask-text").textContent = text;
  $("#ask-text").classList.toggle("hidden", !text);
  $("#ask-label").textContent = mustType ? `Ketik ${mustType} untuk melanjutkan` : label || title;
  $("#ask-field").classList.toggle("hidden", !typed && !options);
  field.classList.toggle("hidden", !typed);
  field.type = secret ? "password" : "text";
  field.autocomplete = secret ? "new-password" : "off";
  field.value = input ?? "";
  field.placeholder = placeholder;
  $("#ask-show").checked = false;
  $("#ask-show-row").classList.toggle("hidden", !secret);
  select.classList.toggle("hidden", !options);
  select.replaceChildren(...(options || []).map(([value, name]) => h("option", { value }, name)));
  $("#ask-error").classList.add("hidden");
  $("#ask-cancel").textContent = cancel;
  $("#ask-confirm").textContent = confirm;
  $("#ask-confirm").className = `btn ${danger ? "btn-danger" : "btn-primary"}`;

  const problem = () => {
    if (secret && (field.value.length < 8 || field.value.length > 128)) return "Password harus 8 sampai 128 karakter.";
    if (mustType && field.value.trim().toUpperCase() !== mustType) return `Ketik ${mustType} dulu, atau pilih Batal.`;
    if (typed && !optional && !field.value.trim()) return "Isi dulu, atau pilih Batal.";
    return "";
  };
  const form = dialog.querySelector("form");
  form.onsubmit = (e) => {
    const message = problem();
    if (!message) return;
    e.preventDefault();
    $("#ask-error").textContent = message;
    $("#ask-error").classList.remove("hidden");
    field.focus();
  };

  dialog.returnValue = "";
  dialog.showModal();
  if (typed) {
    const dot = secret ? -1 : field.value.lastIndexOf(".");
    field.focus();
    field.setSelectionRange(0, dot > 0 ? dot : field.value.length);
  } else if (options) {
    select.focus();
  } else {
    $(danger ? "#ask-cancel" : "#ask-confirm").focus();
  }
  return new Promise((resolve) => {
    dialog.addEventListener(
      "close",
      () => {
        const yes = dialog.returnValue === "yes";
        const value = secret ? field.value : field.value.trim();
        field.value = ""; // never leave a password in the page
        if (!yes) resolve(null);
        else resolve(options ? select.value : typed && !mustType ? value : true);
      },
      { once: true }
    );
  });
}

$("#ask-cancel").addEventListener("click", () => $("#ask-dialog").close());
$("#ask-show").addEventListener("change", (e) => {
  $("#ask-input").type = e.target.checked ? "text" : "password";
});

function showToast(message, isError = false) {
  const el = $("#toast");
  el.textContent = message === "Session expired" ? "Sesi berakhir. Silakan masuk lagi." : message;
  el.classList.toggle("toast-error", isError);
  el.setAttribute("role", isError ? "alert" : "status");
  el.classList.remove("hidden");
  // A modal dialog covers everything outside it, so show the message inside the open one.
  ($("dialog[open]") || document.body).appendChild(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), isError ? 8000 : 4500);
}

const numberText = (value, digits = 1) =>
  new Intl.NumberFormat("id-ID", { maximumFractionDigits: digits }).format(value);

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 KB";
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  if (bytes < mib) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes >= gib) return `${numberText(bytes / gib)} GB`;
  return `${numberText(bytes / mib, bytes >= 100 * mib ? 0 : 1)} MB`;
}

function formatDuration(sec) {
  if (!sec || sec < 60) return "Kurang dari 1 menit";
  const d = Math.floor(sec / 86400);
  const hours = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d} hari ${hours} jam`;
  return hours > 0 ? `${hours} jam ${m} menit` : `${m} menit`;
}

function formatWibDate(iso) {
  try {
    return (
      new Intl.DateTimeFormat("id-ID", {
        timeZone: "Asia/Jakarta",
        dateStyle: "medium",
        timeStyle: "short",
      }).format(new Date(iso)) + " WIB"
    );
  } catch {
    return iso;
  }
}

async function api(url, options = {}) {
  const isRawBody = options.rawBody === true;
  // `global` requests are not about the open server, such as the server list itself.
  // `server` keeps long work on the server it started on, even after the user opens another one.
  const serverId = options.global === true ? null : options.server || currentServer?.id;
  const fetchOpts = { ...options };
  delete fetchOpts.rawBody;
  delete fetchOpts.global;
  delete fetchOpts.server;

  const serverHeader = serverId ? { "X-Server": serverId } : {};
  const headers = isRawBody
    ? { ...serverHeader, ...(fetchOpts.headers || {}) }
    : { "Content-Type": "application/json", ...serverHeader, ...(fetchOpts.headers || {}) };

  let res;
  try {
    res = await fetch(url, { credentials: "same-origin", ...fetchOpts, headers });
  } catch {
    throw new Error(NETWORK_ERROR_TEXT);
  }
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
    const err = new Error(humanError(data.error, res.status));
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- Long work in the background ----------

function showJobBanner(title, detail, failed = false) {
  $("#job-title").textContent = title;
  $("#job-step").textContent = detail;
  $("#job-banner").classList.toggle("notice-bad", failed);
  $("#job-close").classList.toggle("hidden", !failed);
  $("#job-banner").classList.remove("hidden");
}

// Follows a background job until it ends. Brief connection drops do not matter: the server keeps working.
async function followJob(job, serverId = currentServer?.id) {
  const label = JOB_LABELS[job.type] || "Proses";
  const isOpen = () => currentServer?.id === serverId;
  followedJobs.add(job.id);
  try {
    while (job.status === "running") {
      if (isOpen()) showJobBanner(`${label} sedang berjalan`, `${humanStep(job.step)}. Kamu boleh membuka halaman lain.`);
      await sleep(1500);
      try {
        job = (await api(`/api/jobs/${encodeURIComponent(job.id)}`, { server: serverId })).job;
      } catch (err) {
        if (!currentUser || (err.status >= 400 && err.status < 500)) {
          if (isOpen()) $("#job-banner").classList.add("hidden");
          throw err;
        }
      }
    }
  } finally {
    followedJobs.delete(job.id);
  }
  if (job.status === "failed") {
    const reason = humanError(job.error);
    if (isOpen()) {
      await refreshStatus();
      const hint =
        job.type !== "backup" && lastServerState === "Offline" ? " Server sedang mati, tekan Nyalakan untuk memakainya lagi." : "";
      showJobBanner(`${label} gagal`, `${reason}${hint}`, true);
    }
    throw new Error(reason);
  }
  if (isOpen()) $("#job-banner").classList.add("hidden");
  return job.result;
}

async function runJob(url, body, serverId = currentServer?.id) {
  const { job } = await api(`${url}?background=1`, {
    method: "POST",
    body: JSON.stringify(body || {}),
    server: serverId,
  });
  return followJob(job, serverId);
}

async function resumeRunningJob() {
  if (!hasAnyPerm(["backup_manage", "files_manage"])) return;
  try {
    const { job } = await api("/api/jobs/current");
    // Jobs run one at a time across the panel; only follow the ones of this server.
    if (!job || (job.serverId && job.serverId !== currentServer?.id) || followedJobs.has(job.id)) return;
    await followJob(job);
    showToast(`${JOB_LABELS[job.type] || "Proses"} selesai`);
    refreshStatus();
    refreshBackups();
  } catch {
    // followJob already shows a failed job
  }
}

// ---------- Console ----------

const LOG_LINE_RE = /^\[([^\]]*\d\d:\d\d:\d\d[^\]]*)\] \[[^\]]*?\/?(TRACE|DEBUG|INFO|WARN|ERROR|FATAL)\](?: \[[^\]]*\])?:? ?(.*)$/;

// Shows time and message; the thread and source stay readable in the line's tooltip.
function renderLogLine(line) {
  const match = line.match(LOG_LINE_RE);
  if (!match) return h("div", { className: /^\s+at |Exception|^Caused by/.test(line) ? "log-error" : "" }, line || " ");
  const [, time, level, text] = match;
  const clock = time.match(/\d\d:\d\d:\d\d/)[0];
  const loud = level !== "INFO";
  const className = level === "WARN" ? "log-warn" : level === "ERROR" || level === "FATAL" ? "log-error" : "";
  return h("div", { className, title: line }, h("time", {}, `[${clock}] `), `${loud ? `[${level}] ` : ""}${text}`);
}

function addConsoleNode(node) {
  const box = $("#console-output");
  const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 24;
  box.append(node);
  while (box.childElementCount > 500) box.firstElementChild.remove();
  if (atBottom) box.scrollTop = box.scrollHeight;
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
  const socket = consoleWs;
  consoleWs.onmessage = (ev) => {
    if (consoleWs !== socket) return;
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === "clear") $("#console-output").replaceChildren();
      else if (msg.type === "system") addConsoleNode(h("div", { className: "log-warn" }, "Isi console belum bisa dibaca. Halaman ini mencoba lagi sendiri."));
      else if (msg.line) addConsoleNode(renderLogLine(msg.line));
    } catch {
      // ignore malformed ws message
    }
  };
  consoleWs.onclose = async (ev) => {
    if (consoleWs === socket) consoleWs = null;
    // A socket of a server the user has since left is not reopened.
    if (!currentServer || currentServer.id !== serverId) return;
    if (ev.code === 4401 && currentUser) {
      // The password or access changed: reload what this account may do here.
      if (!(await reloadAccess())) connectConsoleWs();
      return;
    }
    if (currentUser && hasPerm("console_view")) {
      setTimeout(() => currentServer?.id === serverId && connectConsoleWs(), 3000);
    }
  };
}

// Reopens the page when this account's access changed. Returns true when it did.
async function reloadAccess() {
  const serverId = currentServer?.id;
  const before = String(currentServer?.permissions);
  try {
    const { user } = await api("/api/auth/me");
    currentUser = user;
    await refreshServerList();
  } catch {
    showLoginView();
    return true;
  }
  if (currentServer?.id !== serverId) return true;
  const fresh = serverList.find((s) => s.id === serverId);
  if (fresh && String(fresh.permissions) === before) return false;
  stopServerActivity();
  currentServer = null;
  showToast("Izin akunmu di server ini berubah", true);
  await openRoute();
  return true;
}

// Resolves to true when the server accepted the command, so the typed text can be cleared.
async function runCommand(cmd, doneText = "Perintah dikirim") {
  const serverId = currentServer?.id;
  const shown = cmd.replace(/^\/+/, "");
  try {
    const res = await api("/api/console/command", { method: "POST", body: JSON.stringify({ command: cmd }) });
    if (currentServer?.id === serverId) {
      addConsoleNode(h("div", { className: "log-sent" }, `> ${shown}`));
      if (res.output) addConsoleNode(h("div", {}, res.output));
    }
    showToast(doneText);
    return true;
  } catch (err) {
    showToast(err.message, true);
    return false;
  }
}

async function sendFromInput(input, toCommand, doneText) {
  const text = input.value.trim();
  if (!text) return;
  const sent = await runCommand(toCommand(text), doneText);
  if (sent && input.value.trim() === text) input.value = "";
}

$("#command-form").addEventListener("submit", (e) => {
  e.preventDefault();
  sendFromInput($("#command-input"), (text) => text);
});

$("#dash-say-form").addEventListener("submit", (e) => {
  e.preventDefault();
  sendFromInput($("#dash-say-input"), (text) => `say ${text}`, "Pesan terkirim ke semua pemain");
});

$$(".quick-cmd").forEach((btn) => {
  btn.addEventListener("click", () => runCommand(btn.dataset.cmd, btn.dataset.done));
});

// ---------- Copy buttons ----------

async function copyText(text) {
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
  if (!ok) throw new Error("Copy failed");
}

function wireCopy(btn, getText) {
  const label = btn.textContent;
  let resetTimer = null;
  btn.addEventListener("click", async () => {
    const text = getText();
    if (!text) return;
    try {
      await copyText(text);
      clearTimeout(resetTimer);
      btn.textContent = "Tersalin";
      resetTimer = setTimeout(() => (btn.textContent = label), 2000);
    } catch {
      showToast(`Browser menolak menyalin. Salin sendiri: ${text}`, true);
    }
  });
  return btn;
}

const makeCopyButton = (text, ariaLabel, label = "Salin") =>
  wireCopy(h("button", { type: "button", className: "link-btn", ariaLabel }, label), () => text);

$$(".btn-copy").forEach((btn) => wireCopy(btn, () => document.getElementById(btn.dataset.copyTarget).textContent.trim()));

// Shows the chosen file name next to our own button instead of the browser's English text.
function showPickedFile(input) {
  input.closest(".file-pick").querySelector(".file-name").textContent = input.files?.[0]?.name || "Belum ada file";
}
$$(".file-pick input").forEach((input) => input.addEventListener("change", () => showPickedFile(input)));

function clearPickedFile(input) {
  input.value = "";
  showPickedFile(input);
}

// ---------- Cara Masuk ----------

// The API's standard pack texts are in English; texts an admin wrote in the manifest are kept.
const PACK_TEXTS = {
  core: ["Core NeoForge 1.21.1 mods required to join", "Mod yang wajib dipasang supaya bisa masuk: naga, dunia, pertarungan, dan obrolan suara."],
  visuals: ["Optional client-side visuals", "Tampilan lebih bagus, suara alam, musik, dan peta kecil. Boleh dilewati."],
  voxy: ["Optional ultra-long LOD terrain", "Pemandangan jauh. Pasang hanya kalau komputermu punya kartu grafis yang kuat."],
};

function renderModpack(info) {
  const address = currentServer?.publicAddress || info.serverAddress;
  const packs = info.packs || [];
  const packNames = packs.filter((p) => p.available && !p.required).map((p) => p.filename);
  const core = packs.find((p) => p.required);

  const rows = packs.map((pack) => {
    const [standard, translated] = PACK_TEXTS[pack.id] || [];
    const description = standard && pack.description?.startsWith(standard) ? translated : pack.description;
    const facts = [
      pack.required ? "Wajib" : "Opsional",
      pack.available && pack.sizeBytes > 0 ? formatBytes(pack.sizeBytes) : "",
      pack.modCount > 0 ? `${pack.modCount} mod` : "",
    ].filter(Boolean).join(", ");
    return h("div", {},
      h("div", { className: "row-main" }, h("strong", {}, pack.name), h("span", {}, facts), h("span", {}, description || "")),
      h("div", { className: "row-acts" },
        pack.sha256 ? makeCopyButton(pack.sha256, `Salin kode cek SHA-256 ${pack.name}`, "Salin kode cek") : null,
        pack.available
          ? h("a", { className: `btn${pack.required ? " btn-primary" : ""}`, href: pack.url || `/downloads/${pack.filename}`, download: pack.filename }, "Unduh")
          : h("span", { className: "muted" }, "Belum tersedia")));
  });

  const steps = h("ol", { className: "join-steps" },
    h("li", {}, "Di SKlauncher, buat profil ", h("strong", {}, info.version), " dengan RAM 4 sampai 6 GB."),
    core ? h("li", {}, "Unduh ", h("strong", {}, core.name), ", lalu ekstrak ke folder profil itu (folder ", h("code", {}, "mods"), ").") : null,
    packNames.length ? h("li", {}, "Kalau mau, ekstrak juga file yang opsional ke folder yang sama.") : null,
    h("li", {}, "Buka Minecraft, lalu masuk ke ", h("strong", {}, address || "alamat server"), "."),
    h("li", {}, "Di dalam game, tekan ", h("strong", {}, "V"), ` untuk mengatur obrolan suara (port UDP ${info.voicePort}).`));

  $("#tab-modpack-slot").replaceChildren(
    h("div", { className: "two-col" },
      h("div", { className: "card" }, h("h2", {}, "Langkah masuk ke server"), steps),
      h("div", { className: "card" },
        h("h2", {}, "Alamat dan file mod"),
        h("div", { className: "rows" },
          address ? h("div", {}, h("div", { className: "row-main" }, h("strong", {}, address), h("span", {}, "Alamat server")), makeCopyButton(address, "Salin alamat server")) : null,
          ...rows))));
}

async function refreshModpack() {
  const serverId = currentServer?.id;
  try {
    const data = await api("/api/modpack");
    if (currentServer?.id === serverId) renderModpack(data);
  } catch (err) {
    $("#tab-modpack-slot").replaceChildren(
      h("div", { className: "card empty" }, h("h2", {}, "Petunjuk belum bisa dimuat"), h("p", { className: "muted" }, err.message),
        h("button", { type: "button", className: "btn", onclick: refreshModpack }, "Coba lagi")));
  }
}

// ---------- Players ----------

async function playerAction(path, body, doneText, method = "POST") {
  try {
    await api(path, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
    showToast(doneText);
  } catch (err) {
    showToast(err.message, true);
  }
  refreshStatus();
  if (!$("#tab-players").classList.contains("hidden")) refreshPlayers();
}

function playerMenu(name, others, isOp, isRunning) {
  return [
    isRunning && ["Ubah gamemode", async () => {
      const gamemode = await ask({ title: `Gamemode ${name}`, label: "Pilih gamemode", options: GAMEMODES, confirm: "Ubah" });
      if (gamemode) playerAction("/api/players/gamemode", { username: name, gamemode }, `${name} sekarang ${gamemode}`);
    }],
    isRunning && others.length > 0 && ["Teleport", async () => {
      const target = await ask({ title: `Teleport ${name}`, label: "Ke pemain", options: others.map((p) => [p, p]), confirm: "Teleport" });
      if (target) playerAction("/api/players/tp", { username: name, target }, `${name} dipindahkan ke ${target}`);
    }],
    isOp
      ? ["Cabut OP", () => playerAction(`/api/ops/${encodeURIComponent(name)}`, null, `OP ${name} dicabut`, "DELETE")]
      : ["Jadikan OP", async () => {
          const yes = await ask({ title: `Jadikan ${name} OP?`, text: "OP bisa memakai semua perintah di dalam game.", confirm: "Jadikan OP" });
          if (yes) playerAction("/api/ops", { username: name }, `${name} sekarang OP`);
        }],
    isRunning && ["Keluarkan", async () => {
      const reason = await ask({ title: `Keluarkan ${name}?`, text: "Pemain ini masih bisa masuk lagi.", label: "Alasan, boleh kosong", input: "", optional: true, confirm: "Keluarkan", danger: true });
      if (reason !== null) playerAction("/api/players/kick", { username: name, reason }, `${name} dikeluarkan`);
    }, true],
    ["Ban", async () => {
      const reason = await ask({ title: `Ban ${name}?`, text: "Pemain ini tidak bisa masuk sampai ban-nya dicabut di halaman Pemain.", label: "Alasan, boleh kosong", input: "", optional: true, confirm: "Ban", danger: true });
      if (reason !== null) playerAction("/api/players/ban", { username: name, reason }, `${name} diban`);
    }, true],
  ].filter(Boolean);
}

function renderOnlinePlayers(ul, list, state, opsSet, online = list.length) {
  const canManage = hasPerm("players_manage");
  // Rebuilding on every refresh would take the focus away from a button in use.
  const signature = JSON.stringify([list, online, state, [...opsSet], canManage]);
  if (ul.dataset.signature === signature) return;
  ul.dataset.signature = signature;
  if (!list.length) {
    const text = online > 0 ? `${online} pemain sedang bermain, tetapi server menyembunyikan namanya.`
      : state === "Running" ? "Belum ada yang bermain. Bagikan alamat server ke temanmu."
      : state === "Starting" ? "Server sedang dinyalakan."
      : state === "Offline" ? "Server sedang mati. Nyalakan dulu supaya pemain bisa masuk."
      : "Daftar pemain belum bisa dibaca.";
    ul.replaceChildren(h("li", { className: "muted" }, text));
    return;
  }
  ul.replaceChildren(...list.map((name) => {
    const isOp = opsSet.has(name.toLowerCase());
    return h("li", {},
      h("div", { className: "row-main" }, h("strong", {}, name), isOp ? h("span", { className: "tag" }, "OP") : null),
      canManage ? moreButton(`Atur ${name}`, () => playerMenu(name, list.filter((p) => p !== name), isOp, state === "Running")) : null);
  }));
}

function renderNameList(ul, items, { emptyText, buttonLabel, onRemove, detail }) {
  if (!items?.length) {
    ul.replaceChildren(h("li", { className: "muted" }, emptyText));
    return;
  }
  ul.replaceChildren(...items.map((item) => {
    const btn = h("button", { type: "button", className: "btn", ariaLabel: `${buttonLabel} ${item.name}` }, buttonLabel);
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      await onRemove(item.name);
      btn.disabled = false;
    });
    const extra = detail?.(item);
    return h("li", {}, h("div", { className: "row-main" }, h("strong", {}, item.name), extra ? h("span", {}, extra) : null), btn);
  }));
}

async function refreshPlayers() {
  if (!hasPerm("players_manage")) return;
  const serverId = currentServer.id;
  try {
    const data = await api("/api/players");
    if (currentServer?.id !== serverId) return;
    lastOpsSet = new Set((data.ops || []).map((o) => String(o.name || "").toLowerCase()));
    showWhitelistState(Boolean(data.whitelistEnabled));
    // Accounts that may open Ringkasan see who is online there.
    $("#players-online-card").classList.toggle("hidden", hasPerm("view_dashboard"));
    renderOnlinePlayers($("#online-list"), data.online?.players || [], data.serverState, lastOpsSet, data.online?.online || 0);
    renderNameList($("#whitelist-list"), data.whitelist, {
      emptyText: "Belum ada nama di whitelist. Tambahkan pemain pertama di atas.",
      buttonLabel: "Hapus",
      onRemove: (name) => playerAction(`/api/whitelist/${encodeURIComponent(name)}`, null, `${name} dihapus dari whitelist`, "DELETE"),
    });
    renderNameList($("#ops-list"), data.ops, {
      emptyText: "Belum ada OP. Tambahkan pemain yang kamu percaya.",
      buttonLabel: "Cabut OP",
      onRemove: (name) => playerAction(`/api/ops/${encodeURIComponent(name)}`, null, `OP ${name} dicabut`, "DELETE"),
    });
    renderNameList($("#banned-list"), data.banned, {
      emptyText: "Tidak ada pemain yang diban.",
      buttonLabel: "Cabut ban",
      onRemove: (name) => playerAction(`/api/bans/${encodeURIComponent(name)}`, null, `Ban ${name} dicabut`, "DELETE"),
      detail: (b) => (b.reason ? `Alasan: ${b.reason}` : ""),
    });
  } catch (err) {
    showToast(err.message, true);
  }
}

function wireNameForm(formId, inputId, path, doneText) {
  $(formId).addEventListener("submit", async (e) => {
    e.preventDefault();
    const username = $(inputId).value.trim();
    try {
      await api(path, { method: "POST", body: JSON.stringify({ username }) });
      showToast(doneText(username));
      $(inputId).value = "";
      refreshPlayers();
    } catch (err) {
      showToast(err.message, true);
    }
  });
}
wireNameForm("#whitelist-form", "#whitelist-input", "/api/whitelist", (name) => `${name} ditambahkan ke whitelist`);
wireNameForm("#op-form", "#op-input", "/api/ops", (name) => `${name} sekarang OP`);

$("#ban-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const username = $("#ban-username-input").value.trim();
  if (!username) return;
  try {
    await api("/api/players/ban", {
      method: "POST",
      body: JSON.stringify({ username, reason: $("#ban-reason-input").value.trim() }),
    });
    showToast(`${username} diban`);
    e.target.reset();
    refreshPlayers();
  } catch (err) {
    showToast(err.message, true);
  }
});

// ---------- Server state and statistics ----------

function showWhitelistState(enabled) {
  $("#whitelist-status-text").textContent = enabled ? "Whitelist aktif" : "Whitelist tidak aktif";
  $("#players-whitelist-state").textContent = enabled ? "Aktif, hanya nama di bawah yang bisa masuk" : "Tidak aktif, siapa saja bisa masuk";
}

// The header: state, and only the power buttons that can be used right now.
function showServerState(state) {
  const changed = lastServerState !== state;
  lastServerState = state;
  const [label, color] = STATE_LABELS[state] || STATE_LABELS.Unavailable;
  $("#status-text").textContent = powerText || label;
  $("#status-text").className = `state ${powerText ? "state-warn" : color}`;
  const isUp = state === "Running" || state === "Starting";
  const isRunning = state === "Running";
  $("#btn-start").classList.toggle("hidden", !hasPerm("power_start") || state !== "Offline" || serverLocked);
  $("#btn-stop").classList.toggle("hidden", !hasPerm("power_stop") || !isUp);
  $("#btn-restart").classList.toggle("hidden", !hasPerm("power_start") || !hasPerm("power_stop") || !isUp || serverLocked);
  for (const id of ["#btn-start", "#btn-stop", "#btn-restart", "#btn-restart-now"]) $(id).disabled = Boolean(powerText);
  $("#ta-lock-banner").classList.toggle("hidden", !serverLocked || isUp);
  $("#server-down").classList.toggle("hidden", state !== "Unavailable");

  $("#command-input").disabled = !isRunning;
  $("#command-input").placeholder = isRunning ? "Ketik perintah"
    : state === "Offline" ? "Nyalakan server untuk mengirim perintah" : "Perintah bisa dikirim setelah server menyala";
  $("#command-send").classList.toggle("hidden", !isRunning);
  $("#quick-online").classList.toggle("hidden", !isRunning);
  $("#quick-offline").classList.toggle("hidden", isRunning);
  $("#quick-offline").textContent = state === "Offline"
    ? "Nyalakan server dulu untuk memakai tombol dan pesan di sini."
    : "Tombol dan pesan muncul di sini setelah server menyala.";
  $("#stats-card").classList.toggle("is-off", !isUp);
  $("#btn-refresh-tps").classList.toggle("hidden", !isRunning);

  if (changed) {
    // What can be edited depends on whether the server runs.
    if (!$("#tab-config").classList.contains("hidden")) refreshConfig();
    if (!$("#tab-files").classList.contains("hidden") && fm.view === "folder") renderFmNotice();
  }
}

function renderTps(tps, state) {
  const value = $("#stat-tps");
  const known = state === "Running" && tps && tps.tps1m !== null && tps.tps1m !== undefined;
  value.textContent = known ? numberText(Number(tps.tps1m)) : "";
  value.className = !known || tps.tps1m >= 19 ? "" : tps.tps1m >= 16 ? "state-warn" : "state-bad";
  $("#btn-refresh-tps").textContent = known ? "Perbarui" : "Baca";
  const has = (v) => v !== null && v !== undefined;
  $("#stat-tps-sub").textContent = !known ? "Normalnya 20" : [
    has(tps.tps5m) ? `5 mnt: ${numberText(Number(tps.tps5m))}` : "",
    has(tps.tps15m) ? `15 mnt: ${numberText(Number(tps.tps15m))}` : "",
    has(tps.mspt) ? `${numberText(Number(tps.mspt))} md/tick` : "",
  ].filter(Boolean).join(", ") || "Normalnya 20";
}

// Each server has its own addresses; a missing one is hidden rather than guessed.
function showAddresses(publicAddress, lanAddress) {
  $("#server-address-public").textContent = publicAddress || "";
  $("#server-address-lan").textContent = lanAddress || "";
  $("#address-public-row").classList.toggle("hidden", !publicAddress);
  $("#address-lan-row").classList.toggle("hidden", !lanAddress);
}

function renderStatus(data) {
  const { server, taLock, players, tps, whitelistEnabled, ops, worldSizeBytes, serverAddress } = data;
  lastPlayers = players?.players || [];
  if (Array.isArray(ops)) lastOpsSet = new Set(ops.map((n) => String(n).toLowerCase()));
  serverLocked = Boolean(taLock?.locked);
  $("#ta-lock-detail").textContent =
    "Komputer server sedang dipakai untuk pekerjaan lain. Tombol Nyalakan muncul lagi setelah selesai." +
    (serverLocked && currentUser.role === "admin" && taLock.container ? ` Penyebabnya container ${taLock.container}.` : "");
  showServerState(server.state);

  $("#restart-banner").classList.toggle("hidden", !data.restartNeeded);
  $("#btn-restart-now").classList.toggle("hidden", !(hasPerm("power_start") && hasPerm("power_stop")) || serverLocked);
  showWhitelistState(Boolean(whitelistEnabled));

  const online = players?.online || 0;
  const playerText = `${online} dari ${players?.max || "?"}`;
  $("#stat-players").textContent = players?.max ? playerText : "Belum terbaca";
  $("#dashboard-online-count").textContent = server.state === "Running" && players?.max ? playerText : "";
  $("#stat-uptime").textContent = formatDuration(server.uptimeSeconds);
  $("#stat-world-disk").textContent = formatBytes(worldSizeBytes);
  $("#world-size-row").classList.remove("hidden");
  renderTps(tps, server.state);
  window.mcMetrics?.updateLive(data);

  showAddresses(data.addresses?.public || serverAddress, data.addresses?.lan);
  renderOnlinePlayers($("#dashboard-online-list"), lastPlayers, server.state, lastOpsSet, online);
}

async function refreshStatus() {
  const serverId = currentServer?.id;
  if (!serverId) return;
  const isOpen = () => currentServer?.id === serverId;
  try {
    if (hasPerm("view_dashboard")) {
      const data = await api("/api/status");
      if (!isOpen()) return;
      renderStatus(data);
    } else {
      // Without the status permission the account only learns whether the server is on, as in the server list.
      await refreshServerList();
      if (!isOpen()) return;
      showServerState(serverList.find((s) => s.id === serverId)?.state || "Unavailable");
    }
    statusFailures = 0;
  } catch (err) {
    if (err.message === "Session expired" || !isOpen()) return;
    if (err.status === 403 || err.status === 404) {
      if (await reloadAccess()) return;
    }
    statusFailures += 1;
    // One missed answer is not an outage, so wait for a second one.
    if (statusFailures >= 2) showUnavailable();
  }
}

function showUnavailable() {
  lastPlayers = [];
  showServerState("Unavailable");
  $("#dashboard-online-count").textContent = "";
  renderOnlinePlayers($("#dashboard-online-list"), [], "Unavailable", lastOpsSet);
}

$("#btn-refresh-tps").addEventListener("click", async (e) => {
  const serverId = currentServer.id;
  e.target.disabled = true;
  try {
    const res = await api("/api/tps?force=1");
    if (currentServer?.id === serverId) renderTps(res, res.online ? "Running" : lastServerState);
  } catch (err) {
    showToast(err.message, true);
  }
  e.target.disabled = false;
});

// ---------- Power ----------

async function runPower(action, pendingText, doneText) {
  const serverId = currentServer.id;
  powerText = pendingText;
  showServerState(lastServerState);
  try {
    await api(`/api/power/${action}`, { method: "POST", server: serverId });
    if (doneText) showToast(doneText);
  } catch (err) {
    // The lock may have started just now; then our own explanation is clearer than the API's.
    if (err.status === 409 && action !== "stop") await refreshStatus();
    showToast(serverLocked ? $("#ta-lock-detail").textContent : err.message, true);
  }
  if (currentServer?.id !== serverId) return;
  powerText = "";
  showServerState(lastServerState);
  refreshStatus();
}

function confirmPower(action, text) {
  return ask({
    title: `${action} server sekarang?`,
    text: lastPlayers.length
      ? `Sedang bermain: ${lastPlayers.join(", ")}. Mereka akan terputus.`
      : `World disimpan dulu. ${text}`,
    confirm: action,
    danger: true,
  });
}

$("#btn-start").addEventListener("click", () => runPower("start", "Menyalakan"));
$("#btn-stop").addEventListener("click", async () => {
  if (await confirmPower("Matikan", "Tidak ada yang bisa masuk sampai server dinyalakan lagi.")) runPower("stop", "Mematikan", "Server sudah mati");
});
$("#btn-restart").addEventListener("click", async () => {
  if (await confirmPower("Restart", "Pemain bisa masuk lagi setelah server menyala.")) runPower("restart", "Merestart");
});
$("#btn-restart-now").addEventListener("click", () => $("#btn-restart").click());

// ---------- Backups ----------

const BACKUP_TYPES = { manual: "Manual", weekly: "Mingguan", "pre-restore": "Pengaman" };
const BACKUP_PLACES = { local: "di server", gdrive: "di Google Drive", both: "di server dan Google Drive" };
const DAYS = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"];

function renderGdrive(state, settings) {
  lastGdriveState = state;
  const { configured } = state;
  const accounts = Array.isArray(state.accounts) ? state.accounts : [];
  const broken = accounts.some((a) => a.lastError);
  const connectHref = `/api/gdrive/connect?server=${encodeURIComponent(currentServer.id)}`;

  $("#gdrive-sum").textContent = !configured ? "Belum disiapkan"
    : broken ? "Perlu dihubungkan ulang"
    : accounts.length ? accounts.map((a) => a.email).join(", ") : "Belum terhubung";
  $("#gdrive-sum").className = broken ? "state-warn" : "muted";
  $("#gdrive-unconfigured-notice").classList.toggle("hidden", configured);
  $("#gdrive-admin-hint").classList.toggle("hidden", currentUser.role !== "admin");
  $("#gdrive-redirect-uri").textContent = state.redirectUri || "";
  $("#gdrive-intro").classList.toggle("hidden", !configured);
  $("#btn-gdrive-connect").classList.toggle("hidden", !configured);
  $("#btn-gdrive-connect").href = connectHref;
  $("#btn-gdrive-connect").textContent = accounts.length ? "Hubungkan akun lain" : "Hubungkan akun Google Drive";
  $("#btn-create-backup-gdrive").classList.toggle("hidden", !configured || accounts.length === 0);

  $("#gdrive-accounts-list").replaceChildren(...accounts.map((acc) => {
    const remove = h("button", { type: "button", className: "btn" }, "Putuskan");
    remove.addEventListener("click", async () => {
      const yes = await ask({
        title: `Putuskan ${acc.email}?`,
        text: "Backup yang sudah ada di Google Drive tidak dihapus.",
        confirm: "Putuskan",
        danger: true,
      });
      if (!yes) return;
      try {
        await api(`/api/gdrive/accounts/${encodeURIComponent(acc.id)}`, { method: "DELETE" });
        showToast(`${acc.email} diputuskan`);
      } catch (err) {
        showToast(err.message, true);
      }
      refreshBackups();
    });
    return h("div", {},
      h("div", { className: "row-main" }, h("strong", {}, acc.email),
        h("span", { className: acc.lastError ? "bad" : "" },
          acc.lastError ? "Google menolak akses akun ini. Tekan Hubungkan ulang." : "Terhubung")),
      h("div", { className: "row-acts" },
        configured ? h("a", { className: "btn", href: connectHref }, "Hubungkan ulang") : null,
        remove));
  }));

  const form = $("#gdrive-settings-form");
  form.classList.toggle("hidden", accounts.length === 0);
  if (!accounts.length) return;
  const f = form.elements;
  f.gdriveAccountId.replaceChildren(...accounts.map((a) => h("option", { value: String(a.id) }, a.email)));
  if (accounts.some((a) => a.id === settings.gdriveAccountId)) f.gdriveAccountId.value = String(settings.gdriveAccountId);
  f.autoUploadGdrive.value = String(Boolean(settings.autoUploadGdrive));
  f.deleteLocalAfterUpload.value = String(Boolean(settings.deleteLocalAfterUpload));
  f.maxGdriveBackups.value = String(settings.maxGdriveBackups ?? 5);
}

// The Drive account and "delete here" choice as they are set in the form.
function driveChoice() {
  const f = $("#gdrive-settings-form").elements;
  return {
    accountId: Number(f.gdriveAccountId.value) || lastGdriveState.accounts[0]?.id,
    deleteLocal: f.deleteLocalAfterUpload.value === "true",
  };
}

async function backupAction(work, doneText) {
  try {
    const result = await work();
    showToast(typeof doneText === "function" ? doneText(result) : doneText);
  } catch (err) {
    showToast(err.message, true);
  }
  if (!currentServer) return;
  refreshBackups();
  refreshStatus();
}

function renderBackup(b, driveReady) {
  const storage = b.storage || "local";
  const url = `/api/backups/${encodeURIComponent(b.id)}`;
  const when = formatWibDate(b.createdAt);
  const facts = [
    BACKUP_TYPES[b.type] || b.type,
    formatBytes(b.sizeBytes),
    BACKUP_PLACES[storage] + (b.gdriveEmail ? ` (${b.gdriveEmail})` : ""),
    b.createdBy === "system" ? "dibuat otomatis" : `dibuat ${b.createdBy}`,
  ].join(", ");

  const restore = async () => {
    const yes = await ask({
      title: `Pulihkan world dari ${when}?`,
      text:
        (storage === "gdrive" ? "File diunduh dulu dari Google Drive. " : "") +
        "Server dimatikan dan world sekarang diganti. World sekarang dibackup dulu sebagai backup pengaman.",
      mustType: "PULIHKAN",
      confirm: "Pulihkan",
      danger: true,
    });
    if (yes) backupAction(() => runJob(`${url}/restore`), "World dipulihkan. Nyalakan server kalau masih mati.");
  };
  const remove = async () => {
    const from = { local: "dari server", gdrive: "dari Google Drive", both: "dari server dan Google Drive" }[storage];
    const yes = await ask({
      title: "Hapus backup ini?",
      text: `${b.filename} dihapus permanen ${from}. Ini tidak bisa dibatalkan.`,
      confirm: "Hapus",
      danger: true,
    });
    if (yes) backupAction(() => api(url, { method: "DELETE" }), "Backup dihapus");
  };
  const toDrive = () => backupAction(() => runJob(`${url}/upload-gdrive`, driveChoice()), "Backup tersimpan di Google Drive");

  return h("div", {},
    h("div", { className: "row-main", title: b.filename }, h("strong", {}, when), h("span", {}, facts)),
    h("div", { className: "row-acts" },
      storage !== "gdrive" ? h("a", { className: "btn", href: `${url}/download` }, "Unduh") : null,
      storage === "gdrive" && b.gdriveWebUrl ? h("a", { className: "btn", href: b.gdriveWebUrl, target: "_blank", rel: "noopener noreferrer" }, "Buka di Drive") : null,
      h("button", { type: "button", className: "btn", onclick: restore }, "Pulihkan"),
      moreButton(`Pilihan lain untuk backup ${when}`, () => [
        storage === "both" && b.gdriveWebUrl && ["Buka di Google Drive", () => window.open(b.gdriveWebUrl, "_blank", "noopener")],
        storage === "local" && b.type !== "pre-restore" && driveReady && ["Simpan ke Google Drive", toDrive],
        ["Hapus", remove, true],
      ].filter(Boolean))));
}

async function refreshBackups() {
  if (!currentServer || !hasPerm("backup_manage")) return;
  const serverId = currentServer.id;
  try {
    const [data, drive] = await Promise.all([
      api("/api/backups"),
      api("/api/gdrive/status").catch(() => ({ configured: false, redirectUri: "", accounts: [] })),
    ]);
    if (currentServer?.id !== serverId) return;
    const s = data.settings || {};
    lastBackupSettings = s;
    renderGdrive(drive, s);

    const f = $("#backup-settings-form").elements;
    f.enabled.value = String(Boolean(s.enabled));
    f.dayOfWeek.value = String(s.dayOfWeek ?? 0);
    f.hour.value = String(s.hour ?? 4);
    f.minute.value = String(s.minute ?? 0);
    f.maxBackups.value = String(s.maxBackups ?? 4);
    const pad = (n) => String(n ?? 0).padStart(2, "0");
    $("#backup-schedule-sum").textContent = s.enabled
      ? `${DAYS[s.dayOfWeek ?? 0]}, ${pad(s.hour)}.${pad(s.minute)} WIB`
      : "Tidak aktif";
    $("#backup-schedule-status").textContent = s.lastError
      ? `Backup otomatis ${formatWibDate(s.lastAttemptAt)} gagal: ${humanError(s.lastError)} Panel mencoba lagi tiap 30 menit sampai 2 hari setelah jadwal.`
      : s.lastSuccessAt ? `Backup otomatis terakhir: ${formatWibDate(s.lastSuccessAt)}` : "";
    $("#backup-schedule-status").className = s.lastError ? "error-text" : "muted";

    const backups = data.backups || [];
    const driveReady = drive.configured && drive.accounts?.length > 0;
    $("#backup-list").replaceChildren(...(backups.length
      ? backups.map((b) => renderBackup(b, driveReady))
      : [h("p", { className: "muted" }, "Belum ada backup. Tekan Buat backup untuk menyimpan world yang sekarang.")]));
  } catch (err) {
    showToast(err.message, true);
  }
}

async function createBackup(body, doneText) {
  const buttons = [$("#btn-create-backup"), $("#btn-create-backup-gdrive")];
  buttons.forEach((b) => (b.disabled = true));
  await backupAction(() => runJob("/api/backups", body), doneText);
  buttons.forEach((b) => (b.disabled = false));
}
$("#btn-create-backup").addEventListener("click", () => createBackup(undefined, "Backup selesai"));
$("#btn-create-backup-gdrive").addEventListener("click", () => {
  const { accountId, deleteLocal } = driveChoice();
  createBackup({ uploadToGdriveAccountId: accountId, deleteLocal }, "Backup selesai dan tersimpan di Google Drive");
});

$("#gdrive-settings-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  try {
    await api("/api/backups/settings", {
      method: "PUT",
      body: JSON.stringify({
        gdriveAccountId: f.gdriveAccountId.value ? Number(f.gdriveAccountId.value) : null,
        autoUploadGdrive: f.autoUploadGdrive.value === "true",
        deleteLocalAfterUpload: f.deleteLocalAfterUpload.value === "true",
        maxGdriveBackups: Number(f.maxGdriveBackups.value),
      }),
    });
    showToast("Pengaturan Google Drive tersimpan");
    refreshBackups();
  } catch (err) {
    showToast(err.message, true);
  }
});

$("#job-close").addEventListener("click", () => $("#job-banner").classList.add("hidden"));

$("#backup-settings-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  const settings = {
    enabled: f.enabled.value === "true",
    dayOfWeek: Number(f.dayOfWeek.value),
    hour: Number(f.hour.value),
    minute: Number(f.minute.value),
    maxBackups: Number(f.maxBackups.value),
  };
  const save = (confirmPrune) =>
    api("/api/backups/settings", { method: "PUT", body: JSON.stringify({ ...settings, confirmPrune }) });
  try {
    try {
      await save(false);
    } catch (err) {
      const files = err.data?.wouldDelete;
      if (!files) throw err;
      const yes = await ask({
        title: `Hapus ${files.length} backup lama?`,
        text: `Kalau hanya menyimpan ${settings.maxBackups} backup, file ini dihapus permanen:\n\n${files.join("\n")}`,
        confirm: "Hapus dan simpan",
        danger: true,
      });
      if (!yes) {
        showToast("Jadwal tidak disimpan. Tidak ada backup yang dihapus.");
        return;
      }
      await save(true);
    }
    showToast("Jadwal tersimpan");
    refreshBackups();
  } catch (err) {
    showToast(err.message, true);
  }
});

// ---------- World and mods ----------

$("#btn-upload-world").addEventListener("click", async () => {
  const fileInput = $("#world-upload-file");
  const file = fileInput.files?.[0];
  if (!file) return showToast("Pilih arsip .zip atau .tar.gz dulu", true);
  if (!/\.(zip|tar\.gz|tgz)$/i.test(file.name)) return showToast("Gunakan file .zip, .tar.gz, atau .tgz", true);
  const yes = await ask({
    title: "Ganti world sekarang?",
    text: `World diganti dengan isi ${file.name} (${formatBytes(file.size)}). Server dimatikan dulu dan world sekarang dibackup.`,
    confirm: "Upload dan pasang",
    danger: true,
  });
  if (!yes) return;

  // Every request names this server, so opening another one cannot send parts there.
  const server = currentServer.id;
  const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE_BYTES));
  const upload = { aborted: false, uploadId: null, sending: true };
  activeUploadController = upload;
  const bar = $("#world-upload-progress-bar");
  const status = $("#world-upload-status");
  const show = (pct, text) => {
    bar.style.width = `${pct}%`;
    status.textContent = text;
  };
  $("#btn-upload-world").disabled = true;
  $("#btn-cancel-world-upload").classList.remove("hidden");
  $("#world-upload-progress-wrap").classList.remove("hidden");
  show(0, "Mengunggah 0%");

  try {
    const init = await api("/api/world/upload/init", {
      method: "POST",
      server,
      body: JSON.stringify({ filename: file.name, totalSize: file.size, totalChunks, chunkSize: CHUNK_SIZE_BYTES }),
    });
    upload.uploadId = init.uploadId;
    for (let idx = 0; idx < totalChunks; idx += 1) {
      if (upload.aborted) throw new Error("Upload dibatalkan. World tidak berubah.");
      const start = idx * CHUNK_SIZE_BYTES;
      await api(`/api/world/upload/chunk?uploadId=${encodeURIComponent(init.uploadId)}&chunkIndex=${idx}`, {
        method: "POST",
        server,
        rawBody: true,
        headers: { "Content-Type": "application/octet-stream" },
        body: file.slice(start, Math.min(file.size, start + CHUNK_SIZE_BYTES)),
      });
      const pct = Math.round(((idx + 1) / totalChunks) * 100);
      show(pct, `Mengunggah ${pct}%`);
    }
    if (upload.aborted) throw new Error("Upload dibatalkan. World tidak berubah.");

    // From here the server owns the upload, so it can no longer be cancelled.
    upload.uploadId = null;
    upload.sending = false;
    $("#btn-cancel-world-upload").classList.add("hidden");
    show(100, "Membuat backup pengaman dan memasang world");
    await runJob("/api/world/upload/complete", { uploadId: init.uploadId }, server);
    status.textContent = "World sudah terpasang. Nyalakan server kalau masih mati.";
    clearPickedFile(fileInput);
    showToast(`World dari ${file.name} sudah terpasang`);
  } catch (err) {
    if (upload.uploadId) {
      api(`/api/world/upload/${encodeURIComponent(upload.uploadId)}`, { method: "DELETE", server }).catch(() => {});
    }
    status.textContent = err.message;
    showToast(err.message, true);
  } finally {
    activeUploadController = null;
    $("#btn-upload-world").disabled = false;
    $("#btn-cancel-world-upload").classList.add("hidden");
    if (currentServer?.id === server) {
      refreshStatus();
      refreshBackups();
    }
  }
});

$("#btn-cancel-world-upload").addEventListener("click", () => {
  if (activeUploadController) activeUploadController.aborted = true;
});

window.addEventListener("beforeunload", (e) => {
  if (activeUploadController?.sending) e.preventDefault();
});

$("#btn-reset-world").addEventListener("click", async () => {
  const levelSeed = $("#reset-world-seed").value.trim();
  const yes = await ask({
    title: "Hapus world dan mulai baru?",
    text: "Server dimatikan dan world sekarang dihapus. Backup pengaman dibuat dulu, jadi world ini masih bisa dipulihkan dari halaman Backup.",
    mustType: "RESET",
    confirm: "Hapus world",
    danger: true,
  });
  if (!yes) return;
  const btn = $("#btn-reset-world");
  btn.disabled = true;
  await backupAction(async () => {
    await runJob("/api/world/reset", { confirmText: "RESET", levelSeed });
    $("#reset-world-seed").value = "";
  }, "World dihapus. Nyalakan server untuk membuat world baru.");
  btn.disabled = false;
});

async function refreshMods() {
  if (!hasPerm("backup_manage")) return;
  const serverId = currentServer.id;
  try {
    const { mods = [] } = await api("/api/mods");
    if (currentServer?.id !== serverId) return;
    if (!mods.length) {
      $("#mods-list").replaceChildren(h("p", { className: "muted" }, "Belum ada mod. Pilih file .jar di atas untuk memasang yang pertama."));
      return;
    }
    $("#mods-list").replaceChildren(...mods.map((mod) => {
      const remove = async () => {
        const yes = await ask({ title: "Hapus mod ini?", text: `${mod.name} berhenti dipakai setelah server direstart.`, confirm: "Hapus", danger: true });
        if (!yes) return;
        try {
          await api(`/api/mods/${encodeURIComponent(mod.name)}`, { method: "DELETE" });
          showToast(`${mod.name} dihapus. Restart server supaya berlaku.`);
        } catch (err) {
          showToast(err.message, true);
        }
        refreshMods();
        refreshStatus();
      };
      return h("div", {},
        h("div", { className: "row-main" }, h("strong", {}, mod.name), h("span", {}, `${formatBytes(mod.sizeBytes)}, diubah ${formatWibDate(mod.updatedAt)}`)),
        h("button", { type: "button", className: "btn btn-risk", ariaLabel: `Hapus ${mod.name}`, onclick: remove }, "Hapus"));
    }));
  } catch (err) {
    showToast(err.message, true);
  }
}
$("#btn-refresh-mods").addEventListener("click", refreshMods);

$("#btn-upload-mod").addEventListener("click", async () => {
  const fileInput = $("#mod-upload-file");
  const file = fileInput.files?.[0];
  if (!file) return showToast("Pilih file .jar dulu", true);
  if (!/\.jar$/i.test(file.name)) return showToast("Mod harus berupa file .jar", true);
  const btn = $("#btn-upload-mod");
  btn.disabled = true;
  btn.textContent = "Mengunggah";
  try {
    await api(`/api/mods/upload?filename=${encodeURIComponent(file.name)}`, {
      method: "POST",
      rawBody: true,
      headers: { "Content-Type": "application/octet-stream" },
      body: file,
    });
    clearPickedFile(fileInput);
    showToast(`${file.name} terpasang. Restart server supaya berlaku.`);
  } catch (err) {
    showToast(err.message, true);
  }
  btn.disabled = false;
  btn.textContent = "Upload mod";
  if (!currentServer) return;
  refreshMods();
  refreshStatus();
});

function refreshFilesTab(path) {
  $("#fm-card").classList.toggle("hidden", !hasPerm("files_manage"));
  $("#files-shortcuts").classList.toggle("hidden", !hasPerm("backup_manage"));
  openFolder(path ?? fm.path, { push: false });
  refreshMods();
  refreshQuickConfigs();
}

// ---------- Users ----------

function renderPermissionCheckboxes(container, selectedPerms) {
  const set = new Set(selectedPerms || []);
  container.replaceChildren(...Object.entries(PERM_LABELS).map(([key, label]) =>
    h("label", { className: "perm-check" }, h("input", { type: "checkbox", value: key, checked: set.has(key) }), h("span", {}, label))));
}

function readCheckedPermissions(container) {
  return Array.from(container.querySelectorAll("input[type='checkbox']:checked")).map((el) => el.value);
}

async function saveUser(user, body, doneText) {
  try {
    await api(`/api/users/${encodeURIComponent(user.id)}`, { method: "PUT", body: JSON.stringify(body) });
    showToast(doneText);
  } catch (err) {
    showToast(err.message, true);
  }
  refreshUsers();
}

// Pick a server, then choose whether and how this user may use it.
function permissionEditor(user, servers) {
  const select = h("select", { ariaLabel: "Server" }, ...servers.map((s) => h("option", { value: s.id }, s.name)));
  const allowed = h("input", { type: "checkbox" });
  const box = h("div", { className: "perm-box" });
  const showServer = () => {
    const perms = user.servers?.[select.value];
    allowed.checked = Boolean(perms);
    renderPermissionCheckboxes(box, perms || PRESETS.friend);
    box.classList.toggle("hidden", !allowed.checked);
  };
  select.addEventListener("change", showServer);
  allowed.addEventListener("change", () => box.classList.toggle("hidden", !allowed.checked));
  showServer();
  const save = () => saveUser(user, { servers: { [select.value]: allowed.checked ? readCheckedPermissions(box) : null } }, `Izin ${user.username} tersimpan`);
  return h("div", { className: "perm-editor row-wide form-stack" },
    h("div", { className: "form-grid" },
      h("label", {}, h("span", {}, "Server"), select),
      h("label", { className: "check-row" }, allowed, h("span", {}, "Boleh membuka server ini"))),
    box,
    h("div", {}, h("button", { type: "button", className: "btn btn-primary", onclick: save }, "Simpan izin")));
}

function renderUser(user, servers) {
  const isSelf = user.id === currentUser.id;
  const serverName = (id) => servers.find((s) => s.id === id)?.name || id;
  const access = user.role === "admin" ? "Admin, akses penuh ke semua server"
    : Object.entries(user.servers || {}).map(([id, perms]) => `${serverName(id)}: ${perms.length} izin`).join(", ") || "Belum bisa membuka server mana pun";

  const row = h("div", {});
  const resetPassword = async () => {
    const newPassword = await ask({ title: `Password baru untuk ${user.username}`, text: "Kirim password ini ke orangnya. Sesi lamanya langsung berakhir.", label: "Password baru, minimal 8 karakter", secret: true, confirm: "Ganti password" });
    if (!newPassword) return;
    try {
      await api(`/api/users/${encodeURIComponent(user.id)}/reset-password`, { method: "POST", body: JSON.stringify({ newPassword }) });
      showToast(`Password ${user.username} diganti`);
    } catch (err) {
      showToast(err.message, true);
    }
  };
  const remove = async () => {
    if (!(await ask({ title: `Hapus akun ${user.username}?`, text: "Orang ini tidak bisa masuk lagi. Server dan world tidak berubah.", confirm: "Hapus akun", danger: true }))) return;
    try {
      await api(`/api/users/${encodeURIComponent(user.id)}`, { method: "DELETE" });
      showToast(`Akun ${user.username} dihapus`);
    } catch (err) {
      showToast(err.message, true);
    }
    refreshUsers();
  };
  const toggleEditor = (e) => {
    const open = row.querySelector(".perm-editor");
    if (open) open.remove();
    else row.append(permissionEditor(user, servers));
    e.currentTarget.setAttribute("aria-expanded", String(!open));
  };

  row.append(
    h("div", { className: "row-main" },
      h("strong", {}, user.username),
      isSelf ? h("span", { className: "tag" }, "akun kamu") : null,
      user.isActive ? null : h("span", { className: "tag state-warn" }, "dinonaktifkan"),
      h("span", {}, access)),
    h("div", { className: "row-acts" },
      user.role === "admin" ? null : h("button", { type: "button", className: "btn", ariaExpanded: "false", onclick: toggleEditor }, "Atur izin"),
      moreButton(`Pilihan lain untuk ${user.username}`, () => [
        ["Ganti password", resetPassword],
        !isSelf && [user.isActive ? "Nonaktifkan" : "Aktifkan", () =>
          saveUser(user, { isActive: !user.isActive }, `${user.username} ${user.isActive ? "dinonaktifkan" : "diaktifkan"}`)],
        !isSelf && ["Hapus akun", remove, true],
      ].filter(Boolean))));
  return row;
}

async function refreshUsers() {
  if (currentUser?.role !== "admin") return;
  try {
    const { users = [], servers = [] } = await api("/api/users");
    const pick = $("#new-user-server");
    const picked = pick.value;
    pick.replaceChildren(...servers.map((s) => h("option", { value: s.id, selected: s.id === picked }, s.name)));
    $("#users-list").replaceChildren(...users.map((u) => renderUser(u, servers)));
  } catch (err) {
    showToast(err.message, true);
  }
}

function showUserForm(open) {
  $("#create-user-card").classList.toggle("hidden", !open);
  $("#btn-add-user").setAttribute("aria-expanded", String(open));
  if (open) $("#new-user-name").focus();
}
$("#btn-add-user").addEventListener("click", () => showUserForm($("#create-user-card").classList.contains("hidden")));
$("#btn-cancel-user").addEventListener("click", () => showUserForm(false));

// An admin may do everything everywhere, so there is nothing to choose.
function showRoleFields() {
  const isAdmin = $("#new-user-role").value === "admin";
  $("#new-user-server-field").classList.toggle("hidden", isAdmin);
  $("#new-user-perm-field").classList.toggle("hidden", isAdmin);
}
$("#new-user-role").addEventListener("change", showRoleFields);

for (const [id, preset] of [["#preset-friend", "friend"], ["#preset-friend-start", "friend_start"], ["#preset-mod", "moderator"]]) {
  $(id).addEventListener("click", () => renderPermissionCheckboxes($("#new-user-perms"), PRESETS[preset]));
}

$("#create-user-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const username = $("#new-user-name").value.trim();
  const permissions = readCheckedPermissions($("#new-user-perms"));
  const serverId = $("#new-user-server").value;
  try {
    await api("/api/users", {
      method: "POST",
      body: JSON.stringify({
        username,
        password: $("#new-user-pass").value,
        role: $("#new-user-role").value,
        permissions,
        servers: serverId ? { [serverId]: permissions } : {},
      }),
    });
    $("#new-user-name").value = "";
    $("#new-user-pass").value = "";
    $("#new-user-role").value = "member";
    showRoleFields();
    showUserForm(false);
    showToast(`Akun ${username} dibuat`);
    refreshUsers();
  } catch (err) {
    showToast(err.message, true);
  }
});

$("#password-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const currentPassword = $("#pw-current").value;
  const newPassword = $("#pw-new").value;
  if (newPassword !== $("#pw-confirm").value) {
    showToast("Dua password baru tidak sama. Ketik ulang keduanya.", true);
    return;
  }
  try {
    await api("/api/auth/change-password", { method: "POST", body: JSON.stringify({ currentPassword, newPassword }) });
    e.target.reset();
    showToast("Password diganti");
  } catch (err) {
    showToast(err.message, true);
  }
});

// ---------- Opening a server and its pages ----------

// Statistics belong next to the console. Accounts without Console get them on Ringkasan.
function placeStats() {
  const allowed = hasPerm("view_dashboard");
  const onConsole = hasPerm("console_view");
  $(onConsole ? "#console-stats" : "#summary-stats").append($("#stats-card"));
  $(onConsole ? "#console-usage" : "#summary-usage").append($("#usage-block"));
  $("#stats-card").classList.toggle("hidden", !allowed);
  $("#usage-block").classList.toggle("hidden", !allowed);
  $("#console-grid").classList.toggle("no-stats", !allowed);
  $("#summary-grid").classList.toggle("no-stats", !allowed || onConsole);
  // On Ringkasan the player list already shows the count.
  $("#players-row").classList.toggle("hidden", !onConsole);
}

// Shows what the account may do on the open server.
function applyRbacVisibility() {
  $("#server-name").textContent = currentServer.name;
  $("#side-server-name").textContent = currentServer.name;
  $("#server-version").textContent = currentServer.versionLabel || "Minecraft";
  $("#whitelist-status-text").textContent = hasPerm("view_dashboard") ? "\u00a0" : "";
  document.title = `${currentServer.name} · Game Panel`;

  placeStats();
  $("#command-form").classList.toggle("hidden", !hasPerm("console_send"));
  $("#dashboard-quick-card").classList.toggle("hidden", !hasPerm("console_send"));
  $("#dashboard-online-card").classList.toggle("hidden", !hasPerm("view_dashboard"));
  $("#cfg-raw").classList.toggle("hidden", !hasPerm("files_manage"));

  defaultTab = null;
  for (const tab of $$("#nav-tabs .tab")) {
    const visible = tab.dataset.modpack ? currentServer.showModpack : hasAnyPerm(tab.dataset.perm.split(","));
    tab.classList.toggle("hidden", !visible);
    if (visible && !defaultTab) defaultTab = tab.dataset.tab;
  }
  // Someone who may only switch the server on still needs a page with the power buttons.
  if (!defaultTab && hasAnyPerm(["power_start", "power_stop"])) {
    $("#nav-tabs [data-tab=dashboard]").classList.remove("hidden");
    defaultTab = "dashboard";
  }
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

function markActive(buttons, isActive) {
  for (const btn of buttons) {
    const active = isActive(btn);
    btn.classList.toggle("active", active);
    if (active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  }
}

function activateTab(tabName, filesPath) {
  closeMenuDrawer();
  markActive($$("#nav-tabs .tab"), (t) => t.dataset.tab === tabName);
  $$(".tab-panel").forEach((p) => p.classList.toggle("hidden", p.id !== `tab-${tabName}`));
  if (tabName === "console") $("#console-output").scrollTop = $("#console-output").scrollHeight;
  if (tabName === "console" || tabName === "dashboard") window.mcMetrics?.refreshHistory();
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
  if (activeUploadController) activeUploadController.aborted = true;
  $("#server-grid").replaceChildren();
  $("#users-list").replaceChildren();
  $$("dialog[open]").forEach((d) => d.close());
  closeMenuDrawer();
  stopServerActivity();
  clearInterval(homeTimer);
  $("#shell").classList.add("hidden");
  $("#login-view").classList.remove("hidden");
  document.title = "Game Panel";
}

// After login: open the page in the address bar, or the server list.
function showAppView(user) {
  currentUser = user;
  serverList = [];
  $("#login-view").classList.add("hidden");
  $("#shell").classList.remove("hidden");
  renderPermissionCheckboxes($("#new-user-perms"), PRESETS.friend);
  openRoute();
}

// Clears what belongs to the previous server and starts from what the server list knows.
function resetServerUi(server) {
  stopServerActivity();
  window.mcMetrics?.reset();
  $("#console-output").replaceChildren();
  $("#restart-banner").classList.add("hidden");
  for (const id of ["#dashboard-online-list", "#online-list"]) {
    $(id).replaceChildren();
    delete $(id).dataset.signature;
  }
  // The server list already knows how many are online. Empty rows keep the buttons below
  // from moving, possibly under someone's finger, when the names arrive.
  const canManage = server.permissions.includes("players_manage");
  $("#dashboard-online-list").append(...Array.from({ length: server.players?.online || 1 }, () =>
    h("li", { ariaHidden: "true" }, h("span", {}, "\u00a0"), canManage ? h("span", { className: "icon-btn" }) : null)));
  for (const id of ["#stat-uptime", "#stat-world-disk", "#stat-players", "#dashboard-online-count"]) {
    $(id).textContent = "";
  }
  showAddresses(server.publicAddress, server.lanAddress);
  $("#world-size-row").classList.add("hidden");
  $("#world-upload-progress-wrap").classList.toggle("hidden", !activeUploadController);
  renderTps(null, server.state);
  serverLocked = false;
  powerText = "";
  statusFailures = 0;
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
      body: JSON.stringify({ username: $("#login-user").value.trim(), password: $("#login-pass").value }),
    });
    $("#login-pass").value = "";
    showAppView(res.user);
  } catch (err) {
    $("#login-error").textContent = err.message;
    $("#login-error").classList.remove("hidden");
  }
});

$("#btn-logout").addEventListener("click", async () => {
  if (!(await confirmLeaveServer())) return;
  await api("/api/auth/logout", { method: "POST" }).catch(() => {});
  showLoginView();
});

$$("#nav-tabs .tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    setRoute(tab.dataset.tab, tab.dataset.tab === "files" ? fm.path : "");
    activateTab(tab.dataset.tab);
  });
});

// Runs after files.js, settings.js and servers.js are loaded. Nothing is shown until we know who is logged in.
document.addEventListener("DOMContentLoaded", async () => {
  const params = new URLSearchParams(location.search);
  const connected = params.get("gdrive") === "connected";
  const driveError = params.get("gdrive_error");
  if (params.has("gdrive") || driveError) history.replaceState(null, "", location.pathname + location.hash);
  try {
    const res = await api("/api/auth/me");
    showAppView(res.user);
  } catch (err) {
    showLoginView();
    if (!err.status) showToast(err.message, true);
    else if (driveError) showToast("Masuk dulu, lalu hubungkan Google Drive lagi.", true);
    return;
  }
  if (connected) showToast("Google Drive terhubung");
  else if (driveError === "access_denied") showToast("Google Drive tidak jadi dihubungkan.", true);
  else if (driveError === "session") showToast("Sesi berakhir saat menghubungkan Google Drive. Coba lagi.", true);
  else if (driveError) showToast(humanError(driveError), true);
});
