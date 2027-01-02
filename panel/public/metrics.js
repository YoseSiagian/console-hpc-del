"use strict";

// Live numbers and the three usage charts. Labels are HTML so they keep their size on a phone;
// only the lines are SVG. Uses $, $$, h, api, hasPerm, formatBytes and numberText from app.js.

(() => {
  const SVG_NS = "http://www.w3.org/2000/svg";
  const POLL_MS = 10_000;
  const KIB = 1024;

  let range = "1h";
  let samples = [];
  let pollTimer = null;
  let totals = "";

  const clamp = (val, min, max) => Math.min(max, Math.max(min, val));

  function formatSpeed(bps) {
    const v = Math.max(0, Number(bps || 0));
    if (v < KIB) return `${Math.round(v)} B/dtk`;
    if (v < KIB * KIB) return `${numberText(v / KIB, v < 10 * KIB ? 1 : 0)} KB/dtk`;
    return `${numberText(v / KIB / KIB)} MB/dtk`;
  }

  function formatClock(ts) {
    return new Intl.DateTimeFormat("id-ID", {
      timeZone: "Asia/Jakarta", hour: "2-digit", minute: "2-digit", hour12: false,
    }).format(new Date(ts));
  }

  // A round top value for the internet chart, never below 16 KB so an idle line stays flat.
  function niceSpeedMax(peak) {
    let top = 16 * KIB;
    while (top < peak * 1.1) top *= 2;
    return top;
  }

  const memPercent = (s) =>
    clamp(Number(s.memPercent ?? (s.memLimitBytes > 0 ? (s.memUsedBytes / s.memLimitBytes) * 100 : 0)), 0, 100);

  function updateLive({ server }) {
    if (!server) return;
    const limit = server.memLimitBytes > 0 ? ` dari ${formatBytes(server.memLimitBytes)} (${Math.round(memPercent(server))}%)` : "";
    $("#stat-cpu").textContent = `${numberText(clamp(Number(server.cpuPercent || 0), 0, 100), 0)}%`;
    $("#stat-ram").textContent = `${formatBytes(server.memUsedBytes)}${limit}`;
    $("#stat-net-rx").textContent = formatSpeed(server.netRxBps);
    $("#stat-net-tx").textContent = formatSpeed(server.netTxBps);
    totals = server.state === "Offline" ? "" : `Internet sejak menyala: masuk ${formatBytes(server.netRxBytes)}, keluar ${formatBytes(server.netTxBytes)}`;
    $("#usage-note").textContent = totals;
  }

  function svgPath(className, d) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("class", className);
    path.setAttribute("d", d);
    return path;
  }

  // series: [{ className, value(sample), text(sample) }]
  function renderChart(container, { series, max, labels }) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 100 100");
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("aria-hidden", "true");
    svg.append(svgPath("plot-grid", "M0 0H100M0 50H100M0 100H100"));

    const area = h("div", { className: "plot-area" });
    area.append(svg);
    const first = samples[0]?.ts;
    const last = samples[samples.length - 1]?.ts;
    const xOf = (s) => (last > first ? ((s.ts - first) / (last - first)) * 100 : 100);

    if (samples.length < 2) {
      area.append(h("span", { className: "plot-empty" }, "Mengumpulkan data"));
    } else {
      for (const line of series) {
        const points = samples.map((s) => `${xOf(s).toFixed(2)} ${(100 - clamp(line.value(s) / max, 0, 1) * 100).toFixed(2)}`);
        svg.append(svgPath(line.className, `M${points.join("L")}`));
      }
      addHover(area, series, xOf);
    }
    const middle = samples.length > 2 ? (first + last) / 2 : null;
    const times = samples.length < 2 ? [] : [first, middle, last].filter(Boolean).map((ts) => h("span", {}, formatClock(ts)));
    container.replaceChildren(
      h("div", { className: "plot" },
        h("div", { className: "plot-y" }, ...labels.map((text) => h("span", {}, text))),
        area,
        h("div", { className: "plot-x" }, ...times)));
  }

  function addHover(area, series, xOf) {
    let cursor = null;
    let tip = null;
    const hide = () => {
      cursor?.remove();
      tip?.remove();
      cursor = tip = null;
    };
    const show = (e) => {
      const box = area.getBoundingClientRect();
      const at = clamp(((e.clientX - box.left) / box.width) * 100, 0, 100);
      const nearest = samples.reduce((best, s) => (Math.abs(xOf(s) - at) < Math.abs(xOf(best) - at) ? s : best));
      if (!cursor) {
        cursor = h("div", { className: "plot-cursor" });
        tip = h("div", { className: "plot-tip" });
        area.append(cursor, tip);
      }
      cursor.style.left = `${xOf(nearest)}%`;
      tip.replaceChildren(h("div", {}, `Pukul ${formatClock(nearest.ts)}`), ...series.map((line) => h("div", {}, line.text(nearest))));
      const left = clamp((xOf(nearest) / 100) * box.width - tip.offsetWidth / 2, 0, Math.max(0, box.width - tip.offsetWidth));
      tip.style.left = `${left}px`;
    };
    area.addEventListener("pointermove", show);
    area.addEventListener("pointerdown", show);
    area.addEventListener("pointerleave", hide);
  }

  function renderCharts() {
    const percent = { max: 100, labels: ["100%", "50%", "0%"] };
    renderChart($("#chart-cpu"), {
      ...percent,
      series: [{ className: "plot-line", value: (s) => Number(s.cpuPercent || 0), text: (s) => `CPU ${numberText(Number(s.cpuPercent || 0), 0)}%` }],
    });
    renderChart($("#chart-ram"), {
      ...percent,
      series: [{ className: "plot-line", value: memPercent, text: (s) => `Memori ${formatBytes(s.memUsedBytes)} (${Math.round(memPercent(s))}%)` }],
    });
    const max = niceSpeedMax(samples.reduce((top, s) => Math.max(top, s.netRxBps || 0, s.netTxBps || 0), 0));
    const size = (v) => (v >= KIB * KIB ? `${numberText(v / KIB / KIB)} MB` : `${Math.round(v / KIB)} KB`);
    renderChart($("#chart-network"), {
      max,
      labels: [size(max), size(max / 2), "0"],
      series: [
        { className: "plot-line-2", value: (s) => s.netRxBps || 0, text: (s) => `Masuk ${formatSpeed(s.netRxBps)}` },
        { className: "plot-line", value: (s) => s.netTxBps || 0, text: (s) => `Keluar ${formatSpeed(s.netTxBps)}` },
      ],
    });
  }

  async function refreshHistory() {
    if (!currentServer || !hasPerm("view_dashboard")) return;
    const serverId = currentServer.id;
    try {
      const res = await api(`/api/metrics/history?range=${range}`);
      if (currentServer?.id !== serverId) return;
      samples = Array.isArray(res.samples) ? res.samples : [];
      // Redrawing would take away the value someone is reading.
      if (!document.querySelector(".plot-tip")) renderCharts();
    } catch {
      // Keep the last charts on a short connection problem
    }
  }

  function stopPolling() {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  function startPolling() {
    stopPolling();
    refreshHistory();
    pollTimer = setInterval(() => $("#usage-block").offsetParent && refreshHistory(), POLL_MS);
  }

  function reset() {
    samples = [];
    for (const id of ["#stat-cpu", "#stat-ram", "#stat-net-rx", "#stat-net-tx", "#usage-note"]) $(id).textContent = "";
    renderCharts();
  }

  $$("[data-range]").forEach((btn) => {
    btn.addEventListener("click", () => {
      range = btn.dataset.range;
      $$("[data-range]").forEach((b) => {
        b.classList.toggle("active", b === btn);
        b.setAttribute("aria-pressed", String(b === btn));
      });
      refreshHistory();
    });
  });

  window.mcMetrics = { updateLive, refreshHistory, startPolling, stopPolling, reset };
})();
