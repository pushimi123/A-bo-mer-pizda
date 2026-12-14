// Surface performance breakdown chart (Hard, Clay, Grass, Other) over time using SVG.
async function renderSurfaceChart() {
  const root = document.getElementById("surfaceRechartsRoot");
  if (!root) return;
  try {
    const res = await fetch("/api/performance/surface", { cache: "no-store" });
    const json = await res.json();
    const points = json.points || [];
    const summary = json.summary || { Hard: 0, Clay: 0, Grass: 0, Other: 0 };

    if (!points.length) {
      root.innerHTML = `<div class="empty" style="padding: 20px 4px;"><strong>No settled surface trades yet.</strong> The surface performance breakdown will appear here as paper bets settle across Hard, Clay, and Grass courts.</div>`;
      return;
    }

    root.innerHTML = `
      <div style="display: flex; gap: 16px; margin-bottom: 12px; font-size: 12px; flex-wrap: wrap;">
        <div><span style="color: #c9f45c; font-weight: 600;">Hard:</span> $${summary.Hard.toFixed(2)}</div>
        <div><span style="color: #f07167; font-weight: 600;">Clay:</span> $${summary.Clay.toFixed(2)}</div>
        <div><span style="color: #59d18b; font-weight: 600;">Grass:</span> $${summary.Grass.toFixed(2)}</div>
        <div><span style="color: #8ea08f; font-weight: 600;">Other:</span> $${summary.Other.toFixed(2)}</div>
      </div>
      <div class="chart-wrap" style="height: 220px;">
        <svg id="surfaceSvg" viewBox="0 0 720 220" preserveAspectRatio="none" style="width: 100%; height: 100%; display: block;"></svg>
      </div>
    `;

    const svg = document.getElementById("surfaceSvg");
    const width = 720;
    const height = 220;
    const pad = 10;

    const allValues = [];
    for (const p of points) {
      allValues.push(p.Hard, p.Clay, p.Grass, p.Other);
    }
    let min = Math.min(0, ...allValues);
    let max = Math.max(1, ...allValues);
    if (max - min < 1) {
      min -= 0.5;
      max += 0.5;
    }
    const span = max - min;
    const x = (i) => (points.length === 1 ? pad : pad + (i / (points.length - 1)) * (width - pad * 2));
    const y = (v) => pad + (1 - (v - min) / span) * (height - pad * 2);

    const makeLine = (key) => points.map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(2)},${y(p[key] || 0).toFixed(2)}`).join(" ");

    const hardLine = makeLine("Hard");
    const clayLine = makeLine("Clay");
    const grassLine = makeLine("Grass");
    const baseY = y(0).toFixed(2);

    svg.innerHTML = `
      <line x1="${pad}" x2="${width - pad}" y1="${baseY}" y2="${baseY}" stroke="#3a4a3b" stroke-width="1" stroke-dasharray="4 5" vector-effect="non-scaling-stroke"></line>
      <path d="${hardLine}" fill="none" stroke="#c9f45c" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round" title="Hard"></path>
      <path d="${clayLine}" fill="none" stroke="#f07167" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round" title="Clay"></path>
      <path d="${grassLine}" fill="none" stroke="#59d18b" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round" title="Grass"></path>
    `;
  } catch (err) {
    root.innerHTML = `<div class="muted" style="padding: 20px;">Could not load surface performance.</div>`;
  }
}

renderSurfaceChart();
