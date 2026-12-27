"use strict";

// Home pages (server list, users, account) and moving in and out of a server. Uses app.js helpers.

let serverList = [];
let homeTimer = null;

const STATE_LABELS = {
  Running: ["running", "Menyala"],
  Starting: ["starting", "Sedang menyala"],
  Offline: ["offline", "Mati"],
  Unavailable: ["offline", "Tidak terjangkau"],
};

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
  const busy = cfg.pending.size > 0 || editorState.dirty || fm.upload;
  if (!busy) return true;
  return Boolean(
    await ask({
      title: "Tinggalkan server ini?",
      text: fm.upload
        ? "Upload yang sedang berjalan akan dibatalkan."
        : "Ada perubahan yang belum disimpan dan akan hilang.",
      confirm: "Tinggalkan",
      cancel: "Tetap di sini",
      danger: true,
    })
  );
}

function renderHomeUser() {
  const isAdmin = currentUser.role === "admin";
  $("#home-user-badge").textContent = `${currentUser.username} (${currentUser.role})`;
  $("#account-username").textContent = currentUser.username;
  $("#account-role").textContent = currentUser.role;
  $("#account-perms").textContent = isAdmin
    ? "semua izin di semua server"
    : Object.entries(currentUser.servers || {})
        .map(([id, perms]) => `${serverList.find((s) => s.id === id)?.name || id}: ${perms.join(", ") || "tanpa izin"}`)
        .join(" | ") || "belum ada server";
}

async function showHome(section, { push = true } = {}) {
  if (!(await confirmLeaveServer())) return;
  if (fm.upload) fm.upload.cancelled = true;
  stopServerActivity();
  currentServer = null;
  const isAdmin = currentUser.role === "admin";
  const page = section === "users" ? (isAdmin ? "users" : "servers") : section === "account" ? "account" : "servers";

  $("#app-view").classList.add("hidden");
  $("#home-view").classList.remove("hidden");
  document.title = "Game Panel";
  $$("#home-tabs .tab").forEach((tab) => {
    tab.classList.toggle("hidden", tab.dataset.admin === "true" && !isAdmin);
    tab.classList.toggle("active", tab.dataset.home === page);
  });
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
  renderHomeUser();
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
  const [stateClass, stateLabel] = STATE_LABELS[server.state] || STATE_LABELS.Unavailable;
  const open = () => enterServer(server.id);
  const card = h("article", { className: "server-card" },
    h("div", { className: "server-card-head" },
      h("span", { className: `status-dot dot-${stateClass}` }),
      h("h2", {}, server.name),
      h("span", { className: `badge badge-${stateClass}` }, stateLabel)),
    h("p", { className: "muted small" }, server.versionLabel || "Minecraft"),
    h("p", { className: "server-card-players" },
      server.players ? `${server.players.online} / ${server.players.max} pemain online` : server.state === "Running" ? "Jumlah pemain belum terbaca" : "Tidak ada yang bermain"),
    server.publicAddress
      ? h("div", { className: "address-box" }, h("code", {}, server.publicAddress),
          makeCopyButton(server.publicAddress, "Salin", "Alamat disalin", "btn btn-sm btn-ghost"))
      : null,
    h("div", { className: "server-card-actions" },
      h("button", { type: "button", className: "btn btn-primary", onclick: open }, "Kelola server"),
      currentUser.role === "admin"
        ? h("button", { type: "button", className: "btn btn-ghost", onclick: () => openServerDialog(server) }, "Edit")
        : null));
  return card;
}

function renderServerGrid() {
  const cards = serverList.map(renderServerCard);
  if (currentUser.role === "admin") {
    cards.push(h("button", { type: "button", className: "server-card server-card-add", onclick: () => openServerDialog(null) },
      h("strong", {}, "+ Tambah server"),
      h("span", { className: "muted small" }, "Daftarkan server Minecraft lain yang sudah berjalan di Docker.")));
  } else if (cards.length === 0) {
    cards.push(h("p", { className: "muted" }, "Belum ada server yang dibagikan ke akunmu. Minta admin memberi akses."));
  }
  $("#server-grid").replaceChildren(...cards);
}

async function enterServer(id, tab, path, { push = true } = {}) {
  if (currentServer?.id === id) {
    openServerTab(tab || defaultTab, path);
    return;
  }
  if (!(await confirmLeaveServer())) return;
  if (fm.upload) fm.upload.cancelled = true;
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

  resetServerUi();
  stopHomeRefresh();
  currentServer = server;
  $("#home-view").classList.add("hidden");
  $("#app-view").classList.remove("hidden");
  applyRbacVisibility();
  if (!defaultTab) {
    showToast("Akunmu belum punya izin apa pun di server ini", true);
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
  statusTimer = setInterval(refreshStatus, 4000);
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
  $("#server-dialog").showModal();
  (server ? form.elements.name : form.elements.id).focus();
}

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
    showToast(editingServer ? "Server diperbarui" : `Server ${body.name} ditambahkan`);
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
    text: "Container, file world dan arsip backup-nya tidak dihapus. Akses pengguna ke server ini dicabut.",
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

$$("#home-tabs .tab").forEach((tab) => tab.addEventListener("click", () => showHome(tab.dataset.home)));
$("#btn-servers").addEventListener("click", () => showHome("servers"));
$("#btn-home-logout").addEventListener("click", () => $("#btn-logout").click());
