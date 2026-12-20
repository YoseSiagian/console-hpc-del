"use strict";

// File manager and text editor. Uses the helpers from app.js.

const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
const UPLOAD_PARALLEL = 3;
const ARCHIVE_RE = /\.(zip|tar\.gz|tgz)$/i;
const NOT_TEXT_RE = /\.(jar|zip|tar|tgz|mca|mcc|dat|dat_old|nbt|lock|db|png|jpg|jpeg|gif|webp|ogg|mp3|class|so|dll|exe)$|\.tar\.gz$/i;

const fm = {
  path: "",
  entries: [],
  selected: new Set(),
  clipboard: null, // { mode: "copy" | "move", paths }
  view: "folder", // "folder" | "search" | "trash"
  upload: null,
};

const joinPath = (...parts) => parts.filter(Boolean).join("/");
const baseName = (p) => p.split("/").pop();
const parentPath = (p) => p.split("/").slice(0, -1).join("/");
const query = (params) => new URLSearchParams(params).toString();
const isLockedWorld = (p) =>
  /^world(\/|$)/.test(p) && !/^world\/datapacks(\/|$)/.test(p) && lastServerState !== "Offline";

const ICON_PATHS = {
  dir: "M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  file: "M6 2h8l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zM14 2v5h5",
};

function icon(type) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", `fm-icon fm-icon-${type}`);
  svg.setAttribute("aria-hidden", "true");
  const shape = document.createElementNS(ns, "path");
  shape.setAttribute("d", ICON_PATHS[type]);
  svg.appendChild(shape);
  return svg;
}

function fmError(err) {
  if (err.message === "Session expired") return;
  const known = {
    SERVER_RUNNING: "Matikan server dulu untuk mengubah file world.",
    EXISTS: "Sudah ada file atau folder dengan nama itu.",
  };
  showToast(known[err.data?.code] || err.message, true);
}

async function fmRun(action, done) {
  try {
    await action();
    if (done) showToast(done);
  } catch (err) {
    fmError(err);
  }
  await fmReload();
}

// ---------- Editor ----------

const editorState = { instance: null, dirty: false, save: null };

function setEditorDirty(dirty) {
  editorState.dirty = dirty;
  $("#editor-dirty").classList.toggle("hidden", !dirty);
  $("#editor-save").disabled = !dirty;
}

// `load` returns { content, readOnly }. `save(text, force)` stores it.
async function openEditor({ path, load, save, note = "" }) {
  let file;
  try {
    file = await load();
  } catch (err) {
    fmError(err);
    return;
  }
  editorState.instance?.destroy();
  $("#editor-title").textContent = path;
  $("#editor-note").textContent = file.readOnly ? "Hanya bisa dibaca" : note;
  $("#editor-error").classList.add("hidden");
  $("#editor-save").classList.toggle("hidden", Boolean(file.readOnly));
  $("#editor-dialog").showModal();

  async function saveNow(force = false) {
    if (file.readOnly || (!editorState.dirty && !force)) return;
    const text = editorState.instance.getValue();
    $("#editor-save").disabled = true;
    try {
      await save(text, force);
      $("#editor-error").classList.add("hidden");
      // Typing may have continued while the save was on its way.
      setEditorDirty(editorState.instance.getValue() !== text);
      showToast(`Tersimpan: ${path}`);
      refreshStatus();
    } catch (err) {
      setEditorDirty(true);
      if (err.data?.code === "INVALID_SYNTAX") {
        $("#editor-error").textContent = err.message;
        $("#editor-error").classList.remove("hidden");
        if (err.data.line) editorState.instance.goToLine(err.data.line);
        const saveAnyway = await ask({
          title: "Ada kesalahan penulisan",
          text: `${err.message}\n\nServer bisa gagal menyala dengan file ini.`,
          confirm: "Tetap simpan",
          cancel: "Perbaiki dulu",
          danger: true,
        });
        if (saveAnyway) await saveNow(true);
      } else if (err.data?.code === "FILE_CHANGED") {
        $("#editor-error").textContent =
          "File ini sudah berubah di server sejak kamu buka. Salin editanmu, tutup, lalu buka lagi.";
        $("#editor-error").classList.remove("hidden");
      } else {
        fmError(err);
      }
    }
  }

  $("#editor-body").replaceChildren();
  editorState.save = () => saveNow();
  editorState.instance = window.PanelEditor.create($("#editor-body"), {
    content: file.content,
    filename: path,
    readOnly: file.readOnly,
    onChange: () => setEditorDirty(true),
    onSave: () => saveNow(),
  });
  setEditorDirty(false);
}

async function closeEditor() {
  if (
    editorState.dirty &&
    !(await ask({
      title: "Buang perubahan?",
      text: "Perubahan di file ini belum disimpan.",
      confirm: "Buang",
      cancel: "Lanjut edit",
      danger: true,
    }))
  ) {
    return;
  }
  editorState.instance?.destroy();
  editorState.instance = null;
  setEditorDirty(false);
  $("#editor-dialog").close();
  if (!$("#tab-files").classList.contains("hidden")) fmReload();
}

$("#editor-save").addEventListener("click", () => editorState.save?.());
$("#editor-close").addEventListener("click", closeEditor);
$("#editor-dialog").addEventListener("cancel", (e) => {
  e.preventDefault();
  closeEditor();
});

function editFile(path) {
  let version;
  return openEditor({
    path,
    note: /^(plugins|config)\/|^[^/]+\.(yml|properties)$/.test(path)
      ? "Aktif setelah server direstart"
      : "",
    load: async () => {
      const file = await api(`/api/fm/content?${query({ path })}`);
      version = file.version;
      return file;
    },
    save: async (text, force) => {
      const saved = await api(
        `/api/fm/content?${query({ path, version, ...(force ? { force: "1" } : {}) })}`,
        { method: "PUT", rawBody: true, headers: { "Content-Type": "text/plain; charset=utf-8" }, body: text }
      );
      version = saved.version;
    },
  });
}

// Shortcut for the Purpur/Paper files, also for users without full file access.
function editQuickConfig(path) {
  return openEditor({
    path,
    note: "Aktif setelah server direstart",
    load: () => api(`/api/files/configs/content?${query({ path })}`),
    save: (content, force) =>
      api("/api/files/configs/content", {
        method: "PUT",
        body: JSON.stringify({ path, content, force }),
      }),
  });
}

async function refreshQuickConfigs() {
  if (!hasPerm("backup_manage")) return;
  try {
    const { files } = await api("/api/files/configs");
    $("#quick-configs").replaceChildren(
      ...(files.length
        ? files.map((f) =>
            h("button", { type: "button", className: "btn btn-sm btn-ghost", onclick: () => editQuickConfig(f.path) }, f.path)
          )
        : [h("span", { className: "muted small" }, "Belum ada file config. Nyalakan server sekali dulu.")])
    );
  } catch (err) {
    fmError(err);
  }
}

// ---------- Browsing ----------

async function openFolder(path, { push = true } = {}) {
  if (!hasPerm("files_manage")) return;
  try {
    const { path: opened, entries } = await api(`/api/fm/list?${query({ path })}`);
    fm.path = opened;
    fm.entries = entries;
    fm.view = "folder";
    fm.selected.clear();
    $("#fm-search").value = "";
    if (push) setRoute("files", opened);
    renderFm();
  } catch (err) {
    fmError(err);
    // For example a bookmarked folder that was deleted
    if (path) await openFolder("", { push: false });
  }
}

function fmReload() {
  if (fm.view === "trash") return openTrash();
  return openFolder(fm.path, { push: false });
}

function renderBreadcrumbs() {
  const crumbs = [h("button", { type: "button", className: "fm-crumb", onclick: () => openFolder("") }, "Server Minecraft")];
  const parts = fm.path.split("/").filter(Boolean);
  parts.forEach((part, i) => {
    crumbs.push(h("span", { className: "muted" }, "/"));
    crumbs.push(
      h("button", { type: "button", className: "fm-crumb", onclick: () => openFolder(parts.slice(0, i + 1).join("/")) }, part)
    );
  });
  if (fm.view === "trash") crumbs.push(h("span", { className: "muted" }, "/"), h("span", { className: "fm-crumb" }, "Sampah"));
  $("#fm-crumbs").replaceChildren(...crumbs);
}

function renderFmNotice() {
  let text = "";
  if (fm.view === "trash") {
    text = "File di sini dihapus permanen setelah 30 hari.";
  } else if (isLockedWorld(fm.path)) {
    text = "Server sedang menyala, jadi file world hanya bisa dilihat dan diunduh. Matikan server untuk mengubahnya.";
  } else if (/^mods(\/|$)/.test(fm.path)) {
    text = "Server ini memakai Purpur, yang menjalankan plugin, bukan mod Fabric atau Forge. File di folder mods tidak akan dimuat. Taruh plugin di folder plugins.";
  }
  $("#fm-notice").textContent = text;
  $("#fm-notice").classList.toggle("hidden", !text);
}

function renderToolbar() {
  const count = fm.selected.size;
  const inFolder = fm.view === "folder";
  $("#fm-actions").classList.toggle("hidden", !inFolder || count > 0);
  $("#fm-selection").classList.toggle("hidden", count === 0 || !inFolder);
  $("#fm-selection-count").textContent = `${count} dipilih`;
  $("#fm-trash-actions").classList.toggle("hidden", fm.view !== "trash");

  const clip = fm.clipboard;
  $("#fm-clipboard").classList.toggle("hidden", !clip || !inFolder);
  if (clip) {
    const what = clip.paths.length === 1 ? baseName(clip.paths[0]) : `${clip.paths.length} item`;
    $("#fm-clipboard-text").textContent = `${clip.mode === "move" ? "Pindahkan" : "Salin"} ${what} ke folder ini?`;
  }
}

function renderFm() {
  renderBreadcrumbs();
  renderFmNotice();
  renderToolbar();
  const rows = fm.entries.map(renderEntry);
  if (fm.path) {
    rows.unshift(
      h("div", { className: "fm-row" },
        h("span", {}),
        h("button", { type: "button", className: "fm-name", onclick: () => openFolder(parentPath(fm.path)) }, icon("dir"), h("span", {}, "..")))
    );
  }
  if (fm.entries.length === 0) {
    rows.push(h("p", { className: "fm-empty muted" }, "Folder ini kosong. Tarik file ke sini untuk mengunggah."));
  }
  $("#fm-list").replaceChildren(...rows);
  const all = $("#fm-select-all");
  all.checked = fm.selected.size > 0 && fm.selected.size === fm.entries.length;
  all.indeterminate = fm.selected.size > 0 && !all.checked;
  $("#fm-head").classList.remove("hidden");
}

function renderEntry(entry) {
  const path = joinPath(fm.path, entry.name);
  const check = h("input", {
    type: "checkbox",
    checked: fm.selected.has(path),
    ariaLabel: `Pilih ${entry.name}`,
    onchange: () => {
      if (check.checked) fm.selected.add(path);
      else fm.selected.delete(path);
      renderFm();
    },
  });
  const row = h("div", { className: `fm-row${fm.selected.has(path) ? " fm-row-selected" : ""}` },
    check,
    h("button", { type: "button", className: "fm-name", title: entry.name, onclick: () => openEntry(path, entry) },
      icon(entry.type === "dir" ? "dir" : "file"), h("span", {}, entry.name)),
    h("span", { className: "fm-size muted" }, entry.type === "dir" ? "" : formatBytes(entry.size)),
    h("span", { className: "fm-date muted" }, formatWibDate(entry.modifiedAt)),
    h("button", { type: "button", className: "fm-more", ariaLabel: `Menu ${entry.name}`, onclick: (e) => {
      const box = e.currentTarget.getBoundingClientRect();
      openMenu(box.right, box.bottom, entryMenu(path, entry));
      e.stopPropagation();
    } }, "⋯"));
  row.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    openMenu(e.clientX, e.clientY, entryMenu(path, entry));
  });
  return row;
}

function openEntry(path, entry) {
  if (entry.type === "dir") return openFolder(path);
  if (!NOT_TEXT_RE.test(path)) return editFile(path);
  return ask({
    title: baseName(path),
    text: ARCHIVE_RE.test(path)
      ? "Ini arsip. Ekstrak dari menu ⋯, atau unduh sekarang?"
      : "File ini bukan teks, jadi tidak bisa diedit di sini. Unduh?",
    confirm: "Unduh",
  }).then((yes) => yes && download(path));
}

function download(path) {
  h("a", { href: `/api/fm/download?${query({ path })}`, download: "" }).click();
}

function entryMenu(path, entry) {
  const isDir = entry.type === "dir";
  return [
    isDir ? ["Buka", () => openFolder(path)] : !NOT_TEXT_RE.test(path) && ["Edit", () => editFile(path)],
    ["Unduh" + (isDir ? " (.tar.gz)" : ""), () => download(path)],
    !isDir && ARCHIVE_RE.test(path) && ["Ekstrak di sini", () => extractArchive(path)],
    ["Ganti nama", () => renameEntry(path)],
    ["Salin", () => setClipboard("copy", [path])],
    ["Pindahkan", () => setClipboard("move", [path])],
    ["Hapus", () => deleteEntries([path]), true],
  ].filter(Boolean);
}

// ---------- Context menu ----------

function openMenu(x, y, items) {
  const menu = $("#fm-menu");
  menu.replaceChildren(
    ...items.map(([label, action, danger]) =>
      h("button", { type: "button", className: danger ? "fm-menu-danger" : "", onclick: () => { closeMenu(); action(); } }, label)
    )
  );
  menu.classList.remove("hidden");
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8))}px`;
  menu.firstChild?.focus({ preventScroll: true });
}

function closeMenu() {
  $("#fm-menu").classList.add("hidden");
}

document.addEventListener("click", (e) => !e.target.closest("#fm-menu") && closeMenu());
document.addEventListener("scroll", closeMenu, true);
document.addEventListener("keydown", (e) => e.key === "Escape" && closeMenu());

// ---------- Actions ----------

async function createEntry(type) {
  const label = type === "dir" ? "folder" : "file";
  const name = await ask({
    title: `${type === "dir" ? "Folder" : "File"} baru`,
    input: "",
    placeholder: type === "dir" ? "nama-folder" : "contoh.yml",
    confirm: "Buat",
  });
  if (!name) return;
  const path = joinPath(fm.path, name);
  await fmRun(
    () => api("/api/fm/create", { method: "POST", body: JSON.stringify({ path, type }) }),
    `Berhasil membuat ${label} ${name}`
  );
  if (type === "file" && fm.entries.some((e) => e.name === name)) editFile(path);
}

async function renameEntry(path) {
  const name = await ask({ title: "Ganti nama", input: baseName(path), confirm: "Simpan" });
  if (!name || name === baseName(path)) return;
  if (/[\\/]/.test(name)) {
    showToast("Nama tidak boleh berisi garis miring", true);
    return;
  }
  const items = [{ from: path, to: joinPath(parentPath(path), name) }];
  await fmRun(() => api("/api/fm/move", { method: "POST", body: JSON.stringify({ items }) }), "Nama diganti");
}

function setClipboard(mode, paths) {
  fm.clipboard = { mode, paths };
  fm.selected.clear();
  renderFm();
  showToast("Buka folder tujuan, lalu tekan Tempel di sini");
}

async function pasteClipboard() {
  const { mode, paths } = fm.clipboard;
  const taken = new Set(fm.entries.map((e) => e.name));
  const items = paths.map((from) => {
    let name = baseName(from);
    // Copying next to the original gets a new name instead of an error.
    if (mode === "copy" && parentPath(from) === fm.path) {
      const [, stem, ext] = name.match(/^(.+?)(\.(?:tar\.gz|[^.]+))?$/) || [null, name, ""];
      for (let n = 1; taken.has(name); n += 1) name = `${stem} (${n})${ext || ""}`;
      taken.add(name);
    }
    return { from, to: joinPath(fm.path, name) };
  });
  await fmRun(async () => {
    if (mode === "copy") await runJob("/api/fm/copy", { items });
    else await api("/api/fm/move", { method: "POST", body: JSON.stringify({ items }) });
    fm.clipboard = null;
  }, mode === "copy" ? "Selesai disalin" : "Selesai dipindahkan");
}

async function deleteEntries(paths) {
  const what = paths.length === 1 ? `"${baseName(paths[0])}"` : `${paths.length} item`;
  const yes = await ask({
    title: `Hapus ${what}?`,
    text: "Dipindahkan ke Sampah dan bisa dikembalikan selama 30 hari.",
    confirm: "Hapus",
    danger: true,
  });
  if (!yes) return;
  await fmRun(
    () => api("/api/fm/delete", { method: "POST", body: JSON.stringify({ paths }) }),
    `${what} dipindahkan ke Sampah`
  );
}

function extractArchive(path) {
  return fmRun(() => runJob("/api/fm/extract", { path }), "Arsip selesai diekstrak");
}

// ---------- Trash ----------

async function openTrash() {
  try {
    const { items } = await api("/api/fm/trash");
    fm.view = "trash";
    fm.selected.clear();
    renderBreadcrumbs();
    renderFmNotice();
    renderToolbar();
    $("#fm-empty-trash").disabled = items.length === 0;
    $("#fm-head").classList.add("hidden");
    $("#fm-list").replaceChildren(
      ...(items.length
        ? items.map((item) =>
            h("div", { className: "fm-row fm-row-wide" },
              h("span", { className: "fm-name" }, icon(item.type), h("span", {}, item.path)),
              h("span", { className: "fm-date muted" }, `${formatWibDate(item.deletedAt)}, oleh ${item.deletedBy}`),
              h("button", { type: "button", className: "btn btn-sm btn-ghost", onclick: () =>
                fmRun(() => api(`/api/fm/trash/${item.id}/restore`, { method: "POST" }), `${item.path} dikembalikan`) }, "Kembalikan"),
              h("button", { type: "button", className: "btn btn-sm btn-danger", onclick: () => purge(item) }, "Hapus permanen"))
          )
        : [h("p", { className: "fm-empty muted" }, "Sampah kosong.")])
    );
  } catch (err) {
    fmError(err);
  }
}

async function purge(item) {
  const yes = await ask({
    title: item ? `Hapus permanen "${item.path}"?` : "Kosongkan Sampah?",
    text: "Ini tidak bisa dibatalkan.",
    confirm: "Hapus permanen",
    danger: true,
  });
  if (yes) {
    await fmRun(() => api(`/api/fm/trash${item ? `/${item.id}` : ""}`, { method: "DELETE" }), "Dihapus permanen");
  }
}

// ---------- Search ----------

async function runSearch() {
  const text = $("#fm-search").value.trim();
  if (text.length < 2) {
    if (fm.view === "search") fmReload();
    return;
  }
  try {
    const { results, truncated } = await api(`/api/fm/search?${query({ path: fm.path, q: text })}`);
    if ($("#fm-search").value.trim() !== text) return;
    fm.view = "search";
    fm.selected.clear();
    renderToolbar();
    $("#fm-head").classList.add("hidden");
    const rows = results.map((r) =>
      h("div", { className: "fm-row fm-row-wide" },
        h("button", { type: "button", className: "fm-name", onclick: () => openEntry(r.path, r) }, icon(r.type), h("span", {}, r.path)),
        h("button", { type: "button", className: "btn btn-sm btn-ghost", onclick: () => openFolder(parentPath(r.path)) }, "Buka lokasi"))
    );
    if (!results.length) rows.push(h("p", { className: "fm-empty muted" }, `Tidak ada nama file yang cocok dengan "${text}".`));
    if (truncated) rows.push(h("p", { className: "fm-empty muted" }, "Hanya 200 hasil pertama yang ditampilkan."));
    $("#fm-list").replaceChildren(...rows);
  } catch (err) {
    fmError(err);
  }
}

// ---------- Upload ----------

async function readDroppedEntry(entry, prefix = "") {
  const path = prefix + entry.name;
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    return [{ file, path }];
  }
  const reader = entry.createReader();
  const found = [];
  // The browser hands folders out in batches, so read until one comes back empty.
  for (;;) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) return found;
    for (const child of batch) found.push(...(await readDroppedEntry(child, `${path}/`)));
  }
}

async function uploadOne({ file, path }, dir, overwrite, upload, onProgress) {
  const uploadId = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
  let offset = 0;
  try {
    for (;;) {
      if (upload.cancelled) throw new Error("Upload dibatalkan");
      const piece = file.slice(offset, offset + UPLOAD_CHUNK_BYTES);
      const params = { path: joinPath(dir, path), uploadId, offset, size: file.size, ...(overwrite ? { overwrite: "1" } : {}) };
      let result;
      for (let attempt = 1; !result; attempt += 1) {
        try {
          result = await api(`/api/fm/upload?${query(params)}`, {
            method: "PUT",
            rawBody: true,
            headers: { "Content-Type": "application/octet-stream" },
            body: piece,
          });
        } catch (err) {
          // Retry dropped connections, not refusals.
          if (attempt === 3 || upload.cancelled || (err.status && err.status < 500)) throw err;
          await sleep(1000 * attempt);
        }
      }
      onProgress(piece.size);
      if (result.done) return;
      offset = result.offset;
    }
  } catch (err) {
    api(`/api/fm/upload/${uploadId}`, { method: "DELETE" }).catch(() => {});
    throw err;
  }
}

async function uploadFiles(files) {
  if (!files.length) return;
  if (fm.upload) {
    showToast("Tunggu upload yang sedang berjalan selesai", true);
    return;
  }
  if (fm.view !== "folder") await openFolder(fm.path);
  const dir = fm.path;
  const existing = new Set(fm.entries.map((e) => e.name));
  const clashes = [...new Set(files.map((f) => f.path.split("/")[0]))].filter((n) => existing.has(n));
  if (
    clashes.length &&
    !(await ask({
      title: "Timpa yang sudah ada?",
      text: `Sudah ada di folder ini: ${clashes.slice(0, 5).join(", ")}${clashes.length > 5 ? ", ..." : ""}\n\nFile lama yang tertimpa masuk ke Sampah.`,
      confirm: "Timpa",
      danger: true,
    }))
  ) {
    return;
  }

  const upload = { cancelled: false };
  fm.upload = upload;
  const total = files.reduce((sum, f) => sum + f.file.size, 0);
  let sent = 0;
  let finished = 0;
  const show = () => {
    const pct = total ? Math.round((sent / total) * 100) : 100;
    $("#fm-upload-bar").style.width = `${pct}%`;
    $("#fm-upload-text").textContent = `Mengunggah ${finished} dari ${files.length} file (${pct}%)`;
  };
  $("#fm-upload").classList.remove("hidden");
  show();

  const queue = [...files];
  const errors = [];
  await Promise.all(
    Array.from({ length: UPLOAD_PARALLEL }, async () => {
      while (queue.length && !upload.cancelled && errors.length < 5) {
        const item = queue.shift();
        try {
          await uploadOne(item, dir, clashes.length > 0, upload, (bytes) => {
            sent += bytes;
            show();
          });
          finished += 1;
          show();
        } catch (err) {
          if (!upload.cancelled) errors.push({ path: item.path, err });
        }
      }
    })
  );
  fm.upload = null;
  $("#fm-upload").classList.add("hidden");
  if (errors.length) {
    fmError(errors[0].err);
  } else {
    showToast(upload.cancelled ? `Dibatalkan. ${finished} file sudah terunggah.` : `${finished} file terunggah`);
  }
  refreshStatus();
  await fmReload();
}

const pickedFiles = (input) =>
  [...input.files].map((file) => ({ file, path: file.webkitRelativePath || file.name }));

for (const id of ["#fm-input-files", "#fm-input-folder"]) {
  $(id).addEventListener("change", async (e) => {
    const files = pickedFiles(e.target);
    e.target.value = "";
    await uploadFiles(files);
  });
}

const dropZone = $("#fm-card");
dropZone.addEventListener("dragover", (e) => {
  if (!e.dataTransfer.types.includes("Files")) return;
  e.preventDefault();
  dropZone.classList.add("fm-dropping");
});
dropZone.addEventListener("dragleave", (e) => {
  if (!dropZone.contains(e.relatedTarget)) dropZone.classList.remove("fm-dropping");
});
dropZone.addEventListener("drop", async (e) => {
  e.preventDefault();
  dropZone.classList.remove("fm-dropping");
  const entries = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  try {
    await uploadFiles((await Promise.all(entries.map((x) => readDroppedEntry(x)))).flat());
  } catch (err) {
    showToast(err.message, true);
  }
});

// ---------- Buttons ----------

$("#fm-new-folder").addEventListener("click", () => createEntry("dir"));
$("#fm-new-file").addEventListener("click", () => createEntry("file"));
$("#fm-upload-files").addEventListener("click", () => $("#fm-input-files").click());
$("#fm-upload-folder").addEventListener("click", () => $("#fm-input-folder").click());
$("#fm-upload-cancel").addEventListener("click", () => {
  if (fm.upload) fm.upload.cancelled = true;
});
$("#fm-reload").addEventListener("click", () => fmReload());
$("#fm-open-trash").addEventListener("click", openTrash);
$("#fm-leave-trash").addEventListener("click", () => openFolder(fm.path, { push: false }));
$("#fm-empty-trash").addEventListener("click", () => purge(null));
$("#fm-paste").addEventListener("click", pasteClipboard);
$("#fm-paste-cancel").addEventListener("click", () => {
  fm.clipboard = null;
  renderToolbar();
});
$("#fm-sel-copy").addEventListener("click", () => setClipboard("copy", [...fm.selected]));
$("#fm-sel-move").addEventListener("click", () => setClipboard("move", [...fm.selected]));
$("#fm-sel-delete").addEventListener("click", () => deleteEntries([...fm.selected]));
$("#fm-sel-clear").addEventListener("click", () => {
  fm.selected.clear();
  renderFm();
});
$("#fm-select-all").addEventListener("change", (e) => {
  fm.selected = new Set(e.target.checked ? fm.entries.map((x) => joinPath(fm.path, x.name)) : []);
  renderFm();
});

let searchTimer = null;
$("#fm-search").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 300);
});
$$("[data-fm-go]").forEach((btn) => btn.addEventListener("click", () => openFolder(btn.dataset.fmGo)));
$$("[data-fm-edit]").forEach((btn) => btn.addEventListener("click", () => editFile(btn.dataset.fmEdit)));

window.addEventListener("beforeunload", (e) => {
  if (editorState.dirty || fm.upload) e.preventDefault();
});
