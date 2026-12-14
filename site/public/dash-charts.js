// Equity curve and calibration bars.
import { $, escapeHtml, fmtMoney, fmtPct } from "./dash-format.js";

export function renderChart(points, starting) {
  const svg = $("equityChart");
  const width = 720;
  const height = 220;
  const pad = 10;
  if (!points.length) {
    svg.innerHTML = "";
    return;
  }
  const values = points.map((p) => p.equity);
  let min = Math.min(...values, starting);
  let max = Math.max(...values, starting);
  if (max - min < 0.5) {
    min -= 0.5;
    max += 0.5;
  }
  const span = max - min;
  const x = (i) => (points.length === 1 ? pad : pad + (i / (points.length - 1)) * (width - pad * 2));
  const y = (v) => pad + (1 - (v - min) / span) * (height - pad * 2);

  const line = points.map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(2)},${y(p.equity).toFixed(2)}`).join(" ");
  const area = `${line} L${x(points.length - 1).toFixed(2)},${height - pad} L${x(0).toFixed(2)},${height - pad} Z`;
  const baseY = y(starting).toFixed(2);
  const last = points[points.length - 1];

  svg.innerHTML = `
    <defs>
      <linearGradient id="fill" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#c9f45c" stop-opacity="0.28"/>
        <stop offset="100%" stop-color="#c9f45c" stop-opacity="0"/>
      </linearGradient>
    </defs>
    <path d="${area}" fill="url(#fill)"></path>
    <line x1="${pad}" x2="${width - pad}" y1="${baseY}" y2="${baseY}" stroke="#3a4a3b" stroke-width="1" stroke-dasharray="4 5" vector-effect="non-scaling-stroke"></line>
    <path d="${line}" fill="none" stroke="#c9f45c" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"></path>
    <circle cx="${x(points.length - 1).toFixed(2)}" cy="${y(last.equity).toFixed(2)}" r="4" fill="#c9f45c"></circle>`;

  const low = Math.min(...values);
  const high = Math.max(...values);
  $("curveRange").textContent = `low ${fmtMoney(low)} · high ${fmtMoney(high)} · ${points.length} points`;
  $("curveRange").className = "muted";
}

export function renderCalibration(rows) {
  const box = $("calibration");
  if (!rows.length) {
    box.innerHTML = `<div class="cal-empty">Calibration appears after tennis markets resolve. The bot records every prediction, then compares it with the result.</div>`;
    return;
  }
  box.innerHTML = rows
    .map((row) => {
      const predicted = Math.max(0, Math.min(1, row.predicted));
      const actual = Math.max(0, Math.min(1, row.actual));
      return `<div class="cal-row">
        <span class="num">${escapeHtml(row.label)}</span>
        <div class="bar-track" title="predicted ${fmtPct(predicted)} · actual ${fmtPct(actual)} · n=${row.n}">
          <div class="bar-fill" style="width:${(predicted * 100).toFixed(1)}%"></div>
          <div class="bar-actual" style="left:${(actual * 100).toFixed(1)}%"></div>
        </div>
        <span class="num right">${fmtPct(actual)} · ${row.n}</span>
      </div>`;
    })
    .join("");
}
