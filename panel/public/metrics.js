"use strict";

// Self-hosted SVG monitoring charts & live telemetry bar renderer for mc-panel.
// Depends on helpers from app.js: $, $$, api, formatBytes, hasPerm.

(() => {
  const SVG_NS = "http://www.w3.org/2000/svg";
  const POLL_MS = 10_000;

  let activeRange = "1h";
  let historySamples = [];
  let pollTimer = null;
  let clockTimer = null;
  let lastLiveStatus = null;

  function formatSpeed(bps) {
    const v = Math.max(0, Number(bps || 0));
    if (v < 1024) return `${Math.round(v)} B/s`;
    const kb = v / 1024;
    if (kb < 1024) return `${kb >= 100 ? kb.toFixed(0) : kb.toFixed(1)} KB/s`;
    const mb = kb / 1024;
    if (mb < 1024) return `${mb.toFixed(mb >= 10 ? 1 : 2)} MB/s`;
    return `${(mb / 1024).toFixed(2)} GB/s`;
  }

  function formatWibClock(ts, withSeconds = false) {
    try {
      return new Intl.DateTimeFormat("id-ID", {
        timeZone: "Asia/Jakarta",
        hour: "2-digit",
        minute: "2-digit",
        ...(withSeconds ? { second: "2-digit" } : {}),
        hour12: false,
      }).format(new Date(ts));
    } catch {
      const d = new Date(ts);
      const pad = (n) => String(n).padStart(2, "0");
      return withSeconds
        ? `${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`
        : `${pad(d.getHours())}.${pad(d.getMinutes())}`;
    }
  }

  function svgEl(tag, attrs = {}) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) el.setAttribute(k, String(v));
    }
    return el;
  }

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  // Smooth cubic Bezier path with clamped Y control points so steep jumps never overshoot.
  function buildSmoothPath(points, yMin, yMax) {
    if (!points.length) return "";
    if (points.length === 1) return `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
    let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
    for (let i = 0; i < points.length - 1; i++) {
      const p0 = points[i === 0 ? i : i - 1];
      const p1 = points[i];
      const p2 = points[i + 1];
      const p3 = points[i + 2 < points.length ? i + 2 : i + 1];

      const cp1x = p1.x + (p2.x - p0.x) / 6;
      const cp1y = clamp(p1.y + (p2.y - p0.y) / 6, yMin, yMax);
      const cp2x = p2.x - (p3.x - p1.x) / 6;
      const cp2y = clamp(p2.y - (p3.y - p1.y) / 6, yMin, yMax);

      d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
    }
    return d;
  }

  function niceSpeedMax(peakBps) {
    const minScale = 16 * 1024; // 16 KB/s floor when idle so axis looks sensible
    const raw = Math.max(minScale, peakBps * 1.18);
    const units = [
      1024,
      1024 * 1024,
      1024 * 1024 * 1024,
    ];
    let unit = units[0];
    if (raw >= units[2]) unit = units[2];
    else if (raw >= units[1]) unit = units[1];

    const scaled = raw / unit;
    let nice = 1;
    for (const step of [1, 2, 4, 5, 8, 10, 16, 20, 25, 32, 50, 64, 100, 128, 200, 256, 512, 1024]) {
      if (scaled <= step) {
        nice = step;
        break;
      }
      nice = Math.ceil(scaled / 100) * 100;
    }
    return nice * unit;
  }

  function updateClock() {
    const el = $("#monitor-clock");
    if (el) el.textContent = formatWibClock(Date.now(), true);
  }

  function startClock() {
    updateClock();
    if (!clockTimer) {
      clockTimer = setInterval(updateClock, 1000);
    }
  }

  function stopClock() {
    if (clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  }

  function setBar(selector, percent) {
    const el = $(selector);
    if (!el) return;
    const pct = clamp(Number(percent || 0), 0, 100);
    el.style.width = `${pct.toFixed(1)}%`;
    const track = el.parentElement;
    if (track) track.setAttribute("aria-valuenow", String(Math.round(pct)));
  }

  function updateLive(statusData) {
    if (!statusData || !statusData.server) return;
    lastLiveStatus = statusData;
    const s = statusData.server;
    const cores = Number(s.cpuCores || 0);
    const cpuPct = clamp(Number(s.cpuPercent || 0), 0, 100);
    const memUsed = Number(s.memUsedBytes || 0);
    const memLimit = Number(s.memLimitBytes || 0);
    const memPct =
      s.memPercent !== undefined && s.memPercent !== null
        ? clamp(Number(s.memPercent || 0), 0, 100)
        : memLimit > 0
          ? clamp((memUsed / memLimit) * 100, 0, 100)
          : 0;

    const cpuLabel = $("#stat-cpu-label");
    if (cpuLabel) cpuLabel.textContent = cores > 0 ? `CPU (${cores} vCPU)` : "CPU";
    const cpuEl = $("#stat-cpu");
    if (cpuEl) cpuEl.textContent = `${cpuPct.toFixed(1)}%`;
    setBar("#bar-cpu", cpuPct);

    const ramEl = $("#stat-ram");
    if (ramEl) {
      ramEl.textContent = `${formatBytes(memUsed)} / ${formatBytes(memLimit)} (${Math.round(memPct)}%)`;
    }
    setBar("#bar-ram", memPct);

    const rxEl = $("#stat-net-rx");
    if (rxEl) rxEl.textContent = formatSpeed(s.netRxBps || 0);
    const txEl = $("#stat-net-tx");
    if (txEl) txEl.textContent = formatSpeed(s.netTxBps || 0);
    const ioEl = $("#stat-net-io");
    if (ioEl) {
      ioEl.textContent = `RX ${formatBytes(s.netRxBytes || 0)} · TX ${formatBytes(s.netTxBytes || 0)}`;
    }
  }

  function renderChart({
    containerId,
    tooltipId,
    gradPrefix,
    samples,
    series,
    yMax,
    yTicks,
    formatY,
    emptyText,
    tooltipHtml,
  }) {
    const container = $(`#${containerId}`);
    const tooltip = $(`#${tooltipId}`);
    if (!container) return;

    const W = 720;
    const H = 228;
    const padL = 62;
    const padR = 16;
    const padT = 14;
    const padB = 30;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const yBottom = padT + plotH;

    const svg = svgEl("svg", {
      viewBox: `0 0 ${W} ${H}`,
      class: "chart-svg",
      preserveAspectRatio: "xMidYMid meet",
    });

    const defs = svgEl("defs");
    for (const s of series) {
      const grad = svgEl("linearGradient", {
        id: `${gradPrefix}-${s.key}`,
        x1: "0",
        y1: "0",
        x2: "0",
        y2: "1",
      });
      grad.appendChild(svgEl("stop", { offset: "0%", "stop-color": s.color, "stop-opacity": s.fillOpacity ?? 0.24 }));
      grad.appendChild(svgEl("stop", { offset: "100%", "stop-color": s.color, "stop-opacity": "0.01" }));
      defs.appendChild(grad);
    }
    svg.appendChild(defs);

    // Horizontal grid + Y-axis labels
    for (const val of yTicks) {
      const ratio = yMax > 0 ? clamp(val / yMax, 0, 1) : 0;
      const y = yBottom - ratio * plotH;
      svg.appendChild(
        svgEl("line", {
          x1: padL,
          y1: y.toFixed(1),
          x2: W - padR,
          y2: y.toFixed(1),
          stroke: "rgba(148, 163, 184, 0.14)",
          "stroke-width": "1",
          ...(val === 0 ? {} : { "stroke-dasharray": "3 4" }),
        })
      );
      const label = svgEl("text", {
        x: padL - 8,
        y: (y + 3.5).toFixed(1),
        fill: "#8b949e",
        "font-size": "10.5",
        "text-anchor": "end",
        "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      });
      label.textContent = formatY(val);
      svg.appendChild(label);
    }

    if (!samples || samples.length === 0) {
      const empty = svgEl("text", {
        x: padL + plotW / 2,
        y: padT + plotH / 2 + 4,
        fill: "#6e7681",
        "font-size": "12",
        "text-anchor": "middle",
      });
      empty.textContent = emptyText;
      svg.appendChild(empty);
      container.replaceChildren(svg);
      tooltip?.classList.add("hidden");
      return;
    }

    const tMin = samples[0].ts;
    const tMax = samples[samples.length - 1].ts;
    const tSpan = Math.max(1, tMax - tMin);

    const xFor = (sample, idx) => {
      if (samples.length === 1) return padL + plotW;
      if (tMax > tMin) return padL + ((sample.ts - tMin) / tSpan) * plotW;
      return padL + (idx / (samples.length - 1)) * plotW;
    };

    const yFor = (val) => {
      const ratio = yMax > 0 ? clamp(val / yMax, 0, 1) : 0;
      return yBottom - ratio * plotH;
    };

    // X-axis tick labels (up to 6 evenly spaced)
    const tickCount = Math.min(samples.length, 6);
    if (tickCount === 1) {
      const txt = svgEl("text", {
        x: padL + plotW,
        y: H - 9,
        fill: "#8b949e",
        "font-size": "10.5",
        "text-anchor": "end",
        "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      });
      txt.textContent = formatWibClock(samples[0].ts);
      svg.appendChild(txt);
    } else {
      for (let i = 0; i < tickCount; i++) {
        const idx = Math.round((i * (samples.length - 1)) / (tickCount - 1));
        const s = samples[idx];
        const x = xFor(s, idx);
        const anchor = i === 0 ? "start" : i === tickCount - 1 ? "end" : "middle";
        const txt = svgEl("text", {
          x: x.toFixed(1),
          y: H - 9,
          fill: "#8b949e",
          "font-size": "10.5",
          "text-anchor": anchor,
          "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        });
        txt.textContent = formatWibClock(s.ts);
        svg.appendChild(txt);
      }
    }

    // Series areas & lines
    const seriesCoords = [];
    for (const s of series) {
      const pts = samples.map((sample, idx) => ({
        x: xFor(sample, idx),
        y: yFor(Number(sample[s.key] || 0)),
      }));
      seriesCoords.push({ ...s, pts });

      if (pts.length === 1) {
        const p = pts[0];
        svg.appendChild(
          svgEl("line", {
            x1: padL,
            y1: p.y.toFixed(1),
            x2: p.x.toFixed(1),
            y2: p.y.toFixed(1),
            stroke: s.color,
            "stroke-width": "2",
            "stroke-dasharray": "4 4",
            opacity: "0.65",
          })
        );
        svg.appendChild(
          svgEl("circle", {
            cx: p.x.toFixed(1),
            cy: p.y.toFixed(1),
            r: "4",
            fill: s.color,
            stroke: "#0d1117",
            "stroke-width": "1.5",
          })
        );
      } else {
        const linePath = buildSmoothPath(pts, padT, yBottom);
        const areaPath = `${linePath} L ${pts[pts.length - 1].x.toFixed(1)} ${yBottom.toFixed(1)} L ${pts[0].x.toFixed(1)} ${yBottom.toFixed(1)} Z`;
        svg.appendChild(svgEl("path", { d: areaPath, fill: `url(#${gradPrefix}-${s.key})` }));
        svg.appendChild(
          svgEl("path", {
            d: linePath,
            fill: "none",
            stroke: s.color,
            "stroke-width": "2.2",
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
          })
        );
      }
    }

    // Interactive hover layer
    const hoverLine = svgEl("line", {
      x1: "0",
      y1: padT,
      x2: "0",
      y2: yBottom,
      stroke: "rgba(226, 232, 240, 0.35)",
      "stroke-width": "1",
      "stroke-dasharray": "3 3",
      visibility: "hidden",
    });
    svg.appendChild(hoverLine);

    const hoverDots = seriesCoords.map((sc) => {
      const dot = svgEl("circle", {
        cx: "0",
        cy: "0",
        r: "4.5",
        fill: sc.color,
        stroke: "#0b111b",
        "stroke-width": "2",
        visibility: "hidden",
      });
      svg.appendChild(dot);
      return dot;
    });

    const hit = svgEl("rect", {
      x: padL,
      y: padT,
      width: plotW,
      height: plotH,
      fill: "transparent",
      class: "chart-hit",
    });

    const hideHover = () => {
      hoverLine.setAttribute("visibility", "hidden");
      hoverDots.forEach((d) => d.setAttribute("visibility", "hidden"));
      tooltip?.classList.add("hidden");
    };

    const showHoverAtClientX = (clientX) => {
      const rect = svg.getBoundingClientRect();
      if (!rect.width) return;
      const svgX = ((clientX - rect.left) / rect.width) * W;
      let nearest = 0;
      let bestDist = Infinity;
      for (let i = 0; i < samples.length; i++) {
        const dist = Math.abs(seriesCoords[0].pts[i].x - svgX);
        if (dist < bestDist) {
          bestDist = dist;
          nearest = i;
        }
      }
      const x = seriesCoords[0].pts[nearest].x;
      hoverLine.setAttribute("x1", x.toFixed(1));
      hoverLine.setAttribute("x2", x.toFixed(1));
      hoverLine.setAttribute("visibility", "visible");
      hoverDots.forEach((dot, si) => {
        const p = seriesCoords[si].pts[nearest];
        dot.setAttribute("cx", p.x.toFixed(1));
        dot.setAttribute("cy", p.y.toFixed(1));
        dot.setAttribute("visibility", "visible");
      });

      if (tooltip) {
        tooltip.replaceChildren(...tooltipHtml(samples[nearest]));
        tooltip.classList.remove("hidden");
        const pct = (x / W) * 100;
        tooltip.style.left = `${clamp(pct, 16, 84)}%`;
      }
    };

    hit.addEventListener("pointermove", (ev) => showHoverAtClientX(ev.clientX));
    hit.addEventListener("pointerdown", (ev) => showHoverAtClientX(ev.clientX));
    hit.addEventListener("pointerleave", hideHover);
    svg.appendChild(hit);

    container.replaceChildren(svg);
  }

  function makeTooltipNodes(title, rows) {
    const nodes = [];
    const head = document.createElement("div");
    head.className = "chart-tooltip-time";
    head.textContent = title;
    nodes.push(head);

    for (const r of rows) {
      const line = document.createElement("div");
      line.className = "chart-tooltip-row";
      const dot = document.createElement("span");
      dot.className = "chart-tooltip-dot";
      dot.style.background = r.color;
      const label = document.createElement("span");
      label.textContent = r.label;
      const val = document.createElement("strong");
      val.textContent = r.value;
      line.append(dot, label, val);
      nodes.push(line);
    }
    return nodes;
  }

  function renderAllCharts() {
    const cpuTitle = $("#chart-cpu-ram-title");
    if (cpuTitle) cpuTitle.textContent = `CPU & RAM Trend (${activeRange})`;
    const netTitle = $("#chart-net-title");
    if (netTitle) netTitle.textContent = `Internet Speed Trend (${activeRange})`;

    renderChart({
      containerId: "chart-cpu-ram",
      tooltipId: "tooltip-cpu-ram",
      gradPrefix: "mc-cr",
      samples: historySamples,
      series: [
        { key: "memPercent", color: "#a855f7", fillOpacity: 0.16 },
        { key: "cpuPercent", color: "#22d3ee", fillOpacity: 0.24 },
      ],
      yMax: 100,
      yTicks: [0, 50, 100],
      formatY: (v) => `${v}%`,
      emptyText: "Menunggu data metrik CPU & RAM...",
      tooltipHtml: (s) =>
        makeTooltipNodes(`${formatWibClock(s.ts, true)} WIB · ${s.playersOnline} online`, [
          {
            color: "#22d3ee",
            label: s.cpuCores > 0 ? `CPU (${s.cpuCores} vCPU)` : "CPU",
            value: `${Number(s.cpuPercent || 0).toFixed(1)}%`,
          },
          {
            color: "#a855f7",
            label: "RAM",
            value: `${Number(s.memPercent || 0).toFixed(1)}% (${formatBytes(s.memUsedBytes)} / ${formatBytes(s.memLimitBytes)})`,
          },
        ]),
    });

    let peakBps = 0;
    for (const s of historySamples) {
      if (s.netRxBps > peakBps) peakBps = s.netRxBps;
      if (s.netTxBps > peakBps) peakBps = s.netTxBps;
    }
    const peakBadge = $("#net-peak-badge");
    if (peakBadge) peakBadge.textContent = `Peak ${formatSpeed(peakBps)}`;

    const netMax = niceSpeedMax(peakBps);
    renderChart({
      containerId: "chart-network",
      tooltipId: "tooltip-network",
      gradPrefix: "mc-net",
      samples: historySamples,
      series: [
        { key: "netRxBps", color: "#10b981", fillOpacity: 0.18 },
        { key: "netTxBps", color: "#22d3ee", fillOpacity: 0.22 },
      ],
      yMax: netMax,
      yTicks: [0, netMax / 2, netMax],
      formatY: (v) => (v === 0 ? "0" : formatSpeed(v).replace("/s", "")),
      emptyText: "Menunggu data kecepatan internet...",
      tooltipHtml: (s) =>
        makeTooltipNodes(`${formatWibClock(s.ts, true)} WIB · ${s.playersOnline} online`, [
          { color: "#10b981", label: "Download (RX)", value: formatSpeed(s.netRxBps) },
          { color: "#22d3ee", label: "Upload (TX)", value: formatSpeed(s.netTxBps) },
        ]),
    });
  }

  async function refreshHistory() {
    if (typeof hasPerm === "function" && !hasPerm("view_dashboard")) return;
    try {
      const res = await api(`/api/metrics/history?range=${encodeURIComponent(activeRange)}`);
      historySamples = Array.isArray(res.samples) ? res.samples : [];
      renderAllCharts();
    } catch {
      // Keep last rendered chart on transient errors
    }
  }

  function startPolling() {
    stopPolling();
    startClock();
    renderAllCharts();
    refreshHistory();
    pollTimer = setInterval(() => {
      if (lastLiveStatus && $("#tab-dashboard")?.classList.contains("hidden")) {
        return;
      }
      refreshHistory();
    }, POLL_MS);
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    stopClock();
  }

  function reset() {
    historySamples = [];
    lastLiveStatus = null;
    setBar("#bar-cpu", 0);
    setBar("#bar-ram", 0);
    const rx = $("#stat-net-rx");
    if (rx) rx.textContent = "0 B/s";
    const tx = $("#stat-net-tx");
    if (tx) tx.textContent = "0 B/s";
    const io = $("#stat-net-io");
    if (io) io.textContent = "RX 0 KB · TX 0 KB";
    renderAllCharts();
  }

  $$(".chart-range-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.range === "15m" ? "15m" : "1h";
      if (next === activeRange) return;
      activeRange = next;
      $$(".chart-range-btn").forEach((b) => b.classList.toggle("active", b.dataset.range === activeRange));
      refreshHistory();
    });
  });

  window.mcMetrics = {
    formatSpeed,
    updateLive,
    refreshHistory,
    startPolling,
    stopPolling,
    reset,
  };
})();
