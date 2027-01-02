"use strict";

// Home pages (server list, users, account) and moving in and out of a server. Uses app.js helpers.

let serverList = [];
let homeTimer = null;

async function refreshServerList() {
  serverList = (await api("/api/servers", { global: true })).servers || [];
  return serverList;
}

function stopHomeRefresh() {
  clearInterval(homeTimer);
  homeTimer = null;
}

// Unsaved settings, an open edited file or an upload would be lost when leaving a server.
async function confirmLeaveServer() {
  if (!currentServer) return true;
  const uploading = Boolean(fm.upload || activeUploadController?.sending);
  if (!uploading && cfg.pending.size === 0 && !editorState.dirty) return true;
  const yes = await ask({
    title: "Tinggalkan server ini?",
    text: uploading
      ? "Upload yang sedang berjalan akan dibatalkan."
      : "Ada perubahan yang belum disimpan dan akan hilang.",
    confirm: "Tinggalkan",
    cancel: "Tetap di sini",
    danger: true,
  });
  return Boolean(yes);
}

function cancelUploads() {
  if (fm.upload) fm.upload.cancelled = true;
  if (activeUploadController?.sending) activeUploadController.aborted = true;
}

function renderAccount() {
  const isAdmin = currentUser.role === "admin";
  $("#account-username").textContent = currentUser.username;
  $("#account-role").textContent = isAdmin ? "Admin, akses penuh ke semua server" : "Anggota";
  const servers = isAdmin ? [] : Object.entries(currentUser.servers || {});
  $("#account-perms").replaceChildren(...servers.map(([id, perms]) =>
    h("div", {}, h("div", { className: "row-main" },
      h("strong", {}, serverList.find((s) => s.id === id)?.name || id),
      ...(perms.length ? perms.map((p) => h("span", {}, PERM_LABELS[p] || p)) : [h("span", {}, "Belum punya izin")])))));
  if (!isAdmin && !servers.length) {
    $("#account-perms").replaceChildren(h("p", { className: "muted" }, "Belum ada server yang dibagikan ke akunmu. Minta admin memberi akses."));
  }
}

async function showHome(section, { push = true } = {}) {
  if (!(await confirmLeaveServer())) return;
  cancelUploads();
  stopServerActivity();
  currentServer = null;
  const isAdmin = currentUser.role === "admin";
  const buttons = $$("[data-home]");
  for (const btn of buttons) btn.classList.toggle("hidden", btn.dataset.admin === "true" && !isAdmin);
  // An unknown page, or one this account may not open, becomes the server list.
  const current = buttons.find((btn) => btn.dataset.home === section && !btn.classList.contains("hidden")) || buttons[0];
  const page = current.dataset.home;

  $("#app-view").classList.add("hidden");
  $("#home-view").classList.remove("hidden");
  showSideMenu(false);
  markActive(buttons, (btn) => btn === current);
  $("#home-title").textContent = current.textContent.trim();
  document.title = `${current.textContent.trim()} · Game Panel`;
  $$("[data-home-action]").forEach((btn) => btn.classList.toggle("hidden", btn.dataset.homeAction !== page || !isAdmin));
  showUserForm(false);
  $$(".home-panel").forEach((panel) => panel.classList.toggle("hidden", panel.id !== `home-${page}`));
  if (push) setRoute(page);

  stopHomeRefresh();
  try {
    await refreshServerList();
  } catch (err) {
    if (err.message !== "Session expired") showToast(err.message, true);
  }
  // Another page may have opened while the list was loading.
  if (currentServer || !currentUser || $("#home-view").classList.contains("hidden")) return;
  renderAccount();
  if (page === "servers") {
    renderServerGrid();
    stopHomeRefresh();
    homeTimer = setInterval(async () => {
      try {
        await refreshServerList();
        renderServerGrid();
      } catch {
        // Try again on the next round
      }
    }, 10000);
  }
  if (page === "users") refreshUsers();
}

function renderServerCard(server) {
  const [stateText, stateColor] = STATE_LABELS[server.state] || STATE_LABELS.Unavailable;
  const isRunning = server.state === "Running";
  const fact = (name, ...value) => h("div", {}, h("dt", {}, name), h("dd", {}, ...value));
  return h("article", { className: "card server-card" },
    h("header", {}, h("h2", {}, server.name), h("span", { className: `state ${stateColor}` }, stateText)),
    h("dl", {},
      fact("Versi", server.versionLabel || "Minecraft"),
      isRunning ? fact("Pemain", server.players ? `${server.players.online} dari ${server.players.max}` : "Belum terbaca") : null,
      server.publicAddress
        ? fact("Alamat", server.publicAddress, makeCopyButton(server.publicAddress, `Salin alamat ${server.name}`))
        : null),
    h("div", { className: "btn-row" },
      h("button", { type: "button", className: "btn", ariaLabel: `Buka ${server.name}`, onclick: () => enterServer(server.id) }, "Buka"),
      currentUser.role === "admin"
        ? h("button", { type: "button", className: "btn", ariaLabel: `Edit ${server.name}`, onclick: () => openServerDialog(server) }, "Edit")
        : null));
}

let gridSignature = "";

function renderServerGrid() {
  // Redrawing an unchanged list would take the focus away every 10 seconds.
  const signature = JSON.stringify([currentUser.id, serverList]);
  if (signature === gridSignature && $("#server-grid").childElementCount) return;
  gridSignature = signature;
  const isAdmin = currentUser.role === "admin";
  if (serverList.length) return $("#server-grid").replaceChildren(...serverList.map(renderServerCard));
  $("#server-grid").replaceChildren(
    h("div", { className: "card empty" },
      h("h2", {}, "Belum ada server"),
      h("p", { className: "muted" }, isAdmin
        ? "Jalankan server Minecraft di Docker, lalu daftarkan di sini."
        : "Minta admin membagikan servernya ke akunmu. Setelah itu server muncul di sini."),
      isAdmin ? h("button", { type: "button", className: "btn btn-primary", onclick: () => openServerDialog(null) }, "Tambah server") : null));
}

async function enterServer(id, tab, path, { push = true } = {}) {
  if (currentServer?.id === id) {
    openServerTab(tab || defaultTab, path);
    return;
  }
  if (!(await confirmLeaveServer())) return;
  cancelUploads();
  stopServerActivity();
  currentServer = null;
  // Always ask the server: permissions may have changed since the list was loaded.
  try {
    await refreshServerList();
  } catch {
    // Handled below as a missing server
  }
  const server = serverList.find((s) => s.id === id);
  if (!server) {
    showToast("Server itu tidak ada atau tidak dibagikan ke akunmu", true);
    return showHome("servers");
  }

  resetServerUi(server);
  stopHomeRefresh();
  currentServer = server;
  $("#home-view").classList.add("hidden");
  $("#app-view").classList.remove("hidden");
  showSideMenu(true);
  applyRbacVisibility();
  showServerState(server.state);
  if (!defaultTab) {
    showToast("Akunmu belum punya izin di server ini. Minta admin menambah izinnya.", true);
    return showHome("servers");
  }
  openServerTab(tab || defaultTab, path);
  const active = $("#nav-tabs .tab.active")?.dataset.tab;
  if (push) setRoute(active, active === "files" ? path || "" : "");
  else history.replaceState(null, "", location.hash);

  refreshStatus();
  window.mcMetrics?.startPolling();
  connectConsoleWs();
  resumeRunningJob();
  // The server list, used without the status permission, is heavier to build.
  statusTimer = setInterval(refreshStatus, hasPerm("view_dashboard") ? 4000 : 10000);
}

// ---------- Admin: add, edit and remove servers ----------

let editingServer = null;

function openServerDialog(server) {
  editingServer = server;
  const form = $("#server-form");
  form.reset();
  const config = server?.config || {};
  for (const [key, value] of Object.entries(config)) {
    const field = form.elements[key];
    if (!field) continue;
    if (field.type === "checkbox") field.checked = Boolean(value);
    else field.value = value ?? "";
  }
  form.elements.id.readOnly = Boolean(server);
  $("#server-dialog-title").textContent = server ? `Edit ${server.name}` : "Tambah server";
  $("#server-delete").classList.toggle("hidden", !server);
  $("#server-form-error").classList.add("hidden");
  form.querySelector("details").open = false;
  $("#server-dialog").showModal();
  form.elements.name.focus();
}

// A mistake inside the closed part has to become visible.
$("#server-form").addEventListener("invalid", (e) => {
  const fold = e.target.closest("details");
  if (fold) fold.open = true;
}, true);

$("#server-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const body = {};
  for (const field of form.elements) {
    if (!field.name || (editingServer && field.name === "id")) continue;
    if (field.type === "checkbox") body[field.name] = field.checked;
    else if (field.value.trim() !== "") body[field.name] = field.type === "number" ? Number(field.value) : field.value.trim();
  }
  try {
    if (editingServer) {
      await api(`/api/servers/${encodeURIComponent(editingServer.id)}`, { method: "PUT", body: JSON.stringify(body) });
    } else {
      await api("/api/servers", { method: "POST", body: JSON.stringify(body) });
    }
    $("#server-dialog").close();
    showToast(editingServer ? "Perubahan server tersimpan" : `Server ${body.name} ditambahkan`);
    await refreshServerList();
    renderServerGrid();
  } catch (err) {
    $("#server-form-error").textContent = err.message;
    $("#server-form-error").classList.remove("hidden");
  }
});

$("#server-cancel").addEventListener("click", () => $("#server-dialog").close());

$("#server-delete").addEventListener("click", async () => {
  const server = editingServer;
  $("#server-dialog").close();
  const yes = await ask({
    title: `Hapus ${server.name} dari panel?`,
    text: "Server, world, dan backup-nya tidak dihapus. Pengguna lain tidak bisa membukanya lagi dari panel ini.",
    confirm: "Hapus dari panel",
    danger: true,
  });
  if (!yes) return;
  try {
    await api(`/api/servers/${encodeURIComponent(server.id)}`, { method: "DELETE" });
    showToast(`${server.name} dihapus dari panel`);
    await refreshServerList();
    renderServerGrid();
  } catch (err) {
    showToast(err.message, true);
  }
});

// ---------- Navigation ----------

// The sidebar holds the menu of the open server, or the one of the pages outside it.
function showSideMenu(inServer) {
  $("#side-server").classList.toggle("hidden", !inServer);
  $("#nav-tabs").classList.toggle("hidden", !inServer);
  $("#home-tabs").classList.toggle("hidden", inServer);
  if (inServer) markActive($$("[data-home]"), () => false);
  closeMenuDrawer();
}

// On small screens the sidebar is a drawer. styles.css uses the same width.
const wideScreen = window.matchMedia("(min-width: 960px)");
let menuOpener = null;

function setMenuDrawer(open) {
  document.body.classList.toggle("menu-open", open);
  $(".page:not(.hidden)")?.toggleAttribute("inert", open);
  $$(".menu-btn").forEach((btn) => btn.setAttribute("aria-expanded", String(open)));
  if (open) $("#menu-close").focus();
  else menuOpener?.focus();
}

function closeMenuDrawer() {
  if (!document.body.classList.contains("menu-open")) return;
  menuOpener = null; // the page changed, so the focus does not go back
  $$(".page").forEach((page) => page.removeAttribute("inert"));
  setMenuDrawer(false);
}

$$(".menu-btn").forEach((btn) => btn.addEventListener("click", () => {
  menuOpener = btn;
  setMenuDrawer(true);
}));
$("#menu-close").addEventListener("click", () => setMenuDrawer(false));
$("#side-veil").addEventListener("click", () => setMenuDrawer(false));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && document.body.classList.contains("menu-open")) setMenuDrawer(false);
});
wideScreen.addEventListener("change", closeMenuDrawer);

$$("[data-home]").forEach((btn) => btn.addEventListener("click", () => {
  closeMenuDrawer();
  showHome(btn.dataset.home);
}));
$("#btn-servers").addEventListener("click", () => {
  closeMenuDrawer();
  showHome("servers");
});
$("#btn-add-server").addEventListener("click", () => openServerDialog(null));
