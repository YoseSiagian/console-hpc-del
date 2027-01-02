"use strict";

// Server Config: server.properties and game rules in one searchable list. Uses the helpers from app.js.

const COMMON_SETTINGS = [
  "motd", "max-players", "difficulty", "gamemode", "white-list", "pvp", "keepInventory",
  "playersSleepingPercentage", "mobGriefing", "doDaylightCycle", "doWeatherCycle",
  "doFireTick", "view-distance", "simulation-distance",
];

const cfg = {
  items: [],
  groups: [],
  group: "common",
  online: false,
  pending: new Map(), // key -> new value
  saving: false,
};

const currentValue = (item) => cfg.pending.get(item.key) ?? item.value;

async function refreshConfig({ keepEdits = true, refresh = false } = {}) {
  if (keepEdits && cfg.pending.size > 0) return;
  $("#cfg-loading").classList.toggle("hidden", cfg.items.length > 0 && !refresh);
  try {
    const [props, rules] = await Promise.all([
      hasPerm("config_edit") ? api("/api/config") : null,
      api(`/api/gamerules${refresh ? "?refresh=1" : ""}`),
    ]);
    if (keepEdits && cfg.pending.size > 0) return;
    cfg.online = rules.online;
    cfg.groups = rules.groups;
    cfg.items = [
      ...(props?.properties || []).map((spec) => ({ ...spec, kind: "property", value: props.config[spec.key] })),
      // While the server runs, a rule without a value is one this version does not have.
      ...rules.rules.filter((r) => !rules.online || r.value !== null).map((r) => ({ ...r, kind: "rule" })),
    ];
    cfg.pending.clear();
    renderConfig();
  } catch (err) {
    if (err.message !== "Session expired") showToast(err.message, true);
  } finally {
    $("#cfg-loading").classList.add("hidden");
  }
}

function markChanged(row, item) {
  row.querySelector(".cfg-mark").textContent = cfg.pending.has(item.key) ? ", belum disimpan" : "";
}

function setPending(item, value) {
  if (value === item.value) cfg.pending.delete(item.key);
  else cfg.pending.set(item.key, value);
  const row = document.getElementById(`cfg-row-${item.key}`);
  markChanged(row, item);
  row.querySelector(".cfg-warn")?.classList.toggle("hidden", !(Number(value) > item.warnAbove));
  renderSaveBar();
}

function renderControl(item) {
  const id = `cfg-${item.key}`;
  const disabled = item.kind === "rule" && !cfg.online;
  const value = currentValue(item) ?? "";
  if (item.type === "bool") {
    const input = h("input", {
      id, type: "checkbox", className: "switch", disabled, checked: value === "true",
      onchange: () => setPending(item, String(input.checked)),
    });
    input.setAttribute("role", "switch");
    return h("label", { className: "switch-hit" }, input);
  }
  if (item.type === "enum") {
    const select = h("select", { id, disabled, onchange: () => setPending(item, select.value) },
      ...item.options.map((o) => h("option", { value: o, selected: o === value }, o.replace(/^minecraft:/, ""))));
    return select;
  }
  if (item.type === "int") {
    const input = h("input", {
      id, type: "number", disabled, value, min: item.min, max: item.max, step: 1,
      oninput: () => setPending(item, input.value.trim()),
    });
    return input;
  }
  const multi = item.maxLines > 1;
  const input = h(multi ? "textarea" : "input", {
    id, value, maxLength: item.maxLength, oninput: () => setPending(item, input.value), ...(multi ? { rows: item.maxLines } : { type: "text" }),
  });
  return input;
}

function renderSetting(item) {
  const needsRestart = item.kind === "property" && !item.live;
  const row = h("div", { id: `cfg-row-${item.key}`, className: "cfg-row" },
    h("div", { className: "cfg-info" },
      h("label", { htmlFor: `cfg-${item.key}` }, item.label),
      item.description ? h("span", { className: "muted" }, item.description) : null,
      item.warnAbove
        ? h("span", { className: "cfg-warn state-warn" }, `Di atas ${item.warnAbove} bisa membuat server lambat.`)
        : null,
      h("span", { className: "cfg-meta" }, h("code", {}, item.key), needsRestart ? ", aktif setelah restart" : "", h("span", { className: "cfg-mark" }, ""))),
    h("div", { className: `cfg-control cfg-${item.type}` }, renderControl(item)));
  markChanged(row, item);
  row.querySelector(".cfg-warn")?.classList.toggle("hidden", !(Number(currentValue(item)) > item.warnAbove));
  return row;
}

function renderConfig() {
  const text = $("#cfg-search").value.trim().toLowerCase();
  const chips = [{ id: "common", label: "Sering dipakai" }, ...cfg.groups, { id: "all", label: "Semua" }];
  $("#cfg-groups").replaceChildren(
    ...chips.map((g) => {
      const active = !text && g.id === cfg.group;
      const chip = h("button", { type: "button", className: `seg-btn${active ? " active" : ""}`, onclick: () => {
        cfg.group = g.id;
        $("#cfg-search").value = "";
        renderConfig();
      } }, g.label);
      chip.setAttribute("aria-pressed", String(active));
      return chip;
    })
  );

  let items;
  if (text) {
    items = cfg.items.filter((i) => `${i.label} ${i.key} ${i.key.replace(/[-_]/g, " ")} ${i.description}`.toLowerCase().includes(text));
  } else if (cfg.group === "common") {
    items = COMMON_SETTINGS.map((key) => cfg.items.find((i) => i.key === key)).filter(Boolean);
  } else {
    items = cfg.items.filter((i) => cfg.group === "all" || i.group === cfg.group);
  }
  $("#cfg-offline").classList.toggle("hidden", cfg.online || !items.some((i) => i.kind === "rule"));
  $("#cfg-list").replaceChildren(
    ...(items.length ? items.map(renderSetting) : [h("p", { className: "muted" }, "Tidak ada pengaturan yang cocok. Coba kata lain.")])
  );
  renderSaveBar();
}

function renderSaveBar() {
  const count = cfg.pending.size;
  $("#cfg-savebar").classList.toggle("hidden", count === 0);
  if (count === 0) return;
  const restart = cfg.items.filter((i) => cfg.pending.has(i.key) && i.kind === "property" && !i.live).length;
  const when = lastServerState === "Offline" || restart === 0 ? "" : `, ${restart} aktif setelah restart`;
  $("#cfg-savebar-text").textContent = `${count} perubahan belum disimpan${when}`;
}

async function saveConfig() {
  if (cfg.saving) return;
  const changed = cfg.items.filter((i) => cfg.pending.has(i.key));
  const invalid = changed.find((i) => {
    if (i.type !== "int") return false;
    const value = cfg.pending.get(i.key);
    return !/^-?\d+$/.test(value) || Number(value) < i.min || Number(value) > i.max;
  });
  if (invalid) {
    showToast(`${invalid.label}: isi angka dari ${invalid.min} sampai ${invalid.max}`, true);
    document.getElementById(`cfg-${invalid.key}`)?.focus();
    return;
  }

  cfg.saving = true;
  $("#cfg-save").disabled = true;
  try {
    // Values confirmed by the server stop being "unsaved", even if a later one fails.
    for (const item of changed.filter((i) => i.kind === "rule")) {
      const sent = cfg.pending.get(item.key);
      const { value } = await api("/api/gamerules", { method: "PUT", body: JSON.stringify({ rule: item.key, value: sent }) });
      item.value = value;
      if (cfg.pending.get(item.key) === sent) cfg.pending.delete(item.key);
    }
    const props = changed.filter((i) => i.kind === "property");
    if (props.length) {
      const config = Object.fromEntries(props.map((i) => [i.key, cfg.pending.get(i.key)]));
      const saved = await api("/api/config", { method: "PUT", body: JSON.stringify({ config }) });
      for (const item of props) {
        item.value = saved.config[item.key];
        if (cfg.pending.get(item.key) === config[item.key]) cfg.pending.delete(item.key);
      }
    }
    showToast("Pengaturan tersimpan");
  } catch (err) {
    showToast(err.message, true);
  } finally {
    cfg.saving = false;
    $("#cfg-save").disabled = false;
    renderConfig();
    refreshStatus();
  }
}

$("#cfg-search").addEventListener("input", renderConfig);
$("#cfg-save").addEventListener("click", saveConfig);
$("#cfg-discard").addEventListener("click", () => {
  cfg.pending.clear();
  renderConfig();
});
$("#cfg-refresh").addEventListener("click", async () => {
  if (cfg.pending.size > 0) {
    showToast("Simpan atau batalkan perubahan dulu", true);
    return;
  }
  await refreshConfig({ refresh: true });
});
$("#cfg-raw").addEventListener("click", () => editFile("server.properties"));

window.addEventListener("beforeunload", (e) => {
  if (cfg.pending.size > 0) e.preventDefault();
});
