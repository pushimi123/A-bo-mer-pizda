const $ = (id) => document.getElementById(id);

const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const cents = (value) => (value === null || value === undefined ? "—" : `${Math.round(value)}¢`);
const midCents = (value) =>
  value === null || value === undefined ? "—" : `${Number.isInteger(value) ? value : value.toFixed(1)}¢`;
const count = (value) => (value === null || value === undefined ? "0" : Number(value).toFixed(0));

const timeUntil = (iso) => {
  if (!iso) return "—";
  const diff = (new Date(iso).getTime() - Date.now()) / 1000;
  if (Number.isNaN(diff)) return "—";
  if (diff <= 0) return "closing";
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
};

const fmtDate = (iso) => {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
};

function setStatus(ok, text) {
  $("dot").className = `dot ${ok ? "ok" : "bad"}`;
  $("liveText").textContent = text;
}

function renderMatches(data) {
  const rows = data.matches || [];
  const counts = data.counts || {};
  const table = $("matches");
  const empty = $("matchEmpty");
  const pending = counts.series_pending || 0;
  $("matchMeta").textContent =
    `${counts.match_markets || 0} open markets · ${counts.match_events || 0} matches · ` +
    `${counts.series_fresh || 0} of ${counts.series_total || 0} series fresh` +
    (pending ? ` · ${pending} series not read yet` : "");

  if (!rows.length) {
    table.innerHTML = "";
    empty.hidden = false;
    empty.innerHTML =
      "<strong>No tennis match markets to show yet.</strong> " +
      "The board reads the Kalshi series list a few at a time, so a new series can take a minute to appear.";
    return;
  }
  empty.hidden = true;

  const byEvent = new Map();
  for (const row of rows) {
    const key = row.event_ticker || `${row.event_title || ""}|${row.tour}|${row.series}|${row.close_time}`;
    const list = byEvent.get(key) || [];
    if (!list.some((item) => item.ticker === row.ticker)) list.push(row);
    byEvent.set(key, list);
  }

  const pct = (value) => (value === null || value === undefined ? "—" : `${(Number(value) * 100).toFixed(1)}%`);

  const body = [...byEvent.values()]
    .map((group) => {
      const head = group[0];
      const names = head.event_title || group.map((row) => row.player).filter(Boolean).slice(0, 2).join(" vs ");
      const liveTag = head.live_score ? ` · ${escapeHtml(head.live_score)}` : "";
      const woTag = head.walkover ? " · Walkover flag" : "";
      return (
        `<tr class="group"><td colspan="9">${escapeHtml(names || "match")} · ${escapeHtml(head.tour)}` +
        `${head.series ? " · " + escapeHtml(head.series) : ""}${liveTag}${woTag} · closes ${fmtDate(head.close_time)}</td></tr>` +
        group
          .map(
            (row) => `<tr>
            <td>${escapeHtml(row.player)}</td>
            <td class="right num">${cents(row.bid)}</td>
            <td class="right num">${cents(row.ask)}</td>
            <td class="right num">${midCents(row.mid)}</td>
            <td class="right num">${cents(row.last)}</td>
            <td class="right num">${count(row.volume)}</td>
            <td class="right num">${count(row.open_interest)}</td>
            <td class="right num">${pct(row.model_prob)}</td>
            <td class="muted">${timeUntil(row.close_time)}</td>
          </tr>`
          )
          .join("")
      );
    })
    .join("");

  table.innerHTML = `<thead><tr><th>Player</th><th class="right">Bid</th><th class="right">Ask</th><th class="right">Mid</th><th class="right">Last</th><th class="right">Volume</th><th class="right">Open interest</th><th class="right">Model</th><th>Closes in</th></tr></thead><tbody>${body}</tbody>`;
}

function renderFutures(data) {
  const rows = data.futures || [];
  const table = $("futures");
  const empty = $("futuresEmpty");
  const age = data.counts && data.counts.futures_age_seconds;
  $("futuresMeta").textContent = `${rows.length} open markets` + (age ? ` · read ${age}s ago` : "");

  if (!rows.length) {
    table.innerHTML = "";
    empty.hidden = false;
    empty.innerHTML = "<strong>No open tournament markets.</strong> Kalshi returned an empty list for KXATP and KXWTA.";
    return;
  }
  empty.hidden = true;

  const byEvent = new Map();
  for (const row of rows) {
    const list = byEvent.get(row.event_title) || [];
    list.push(row);
    byEvent.set(row.event_title, list);
  }

  const body = [...byEvent.entries()]
    .map(([title, list]) => {
      const shown = list.slice(0, 5);
      return (
        `<tr class="group"><td colspan="7">${escapeHtml(title)} · top ${shown.length} of ${list.length} by mid price</td></tr>` +
        shown
          .map(
            (row) => `<tr>
            <td>${escapeHtml(row.player)} <span class="pill tour">${escapeHtml(row.tour)}</span></td>
            <td class="right num">${cents(row.bid)}</td>
            <td class="right num">${cents(row.ask)}</td>
            <td class="right num">${midCents(row.mid)}</td>
            <td class="right num">${cents(row.last)}</td>
            <td class="right num">${count(row.volume)}</td>
            <td class="muted">${fmtDate(row.close_time)}</td>
          </tr>`
          )
          .join("")
      );
    })
    .join("");

  table.innerHTML = `<thead><tr><th>Player</th><th class="right">Bid</th><th class="right">Ask</th><th class="right">Mid</th><th class="right">Last</th><th class="right">Volume</th><th>Closes</th></tr></thead><tbody>${body}</tbody>`;
}

async function refresh() {
  try {
    const res = await fetch("/api/live", { cache: "no-store" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    renderMatches(data);
    renderFutures(data);
    const fetched = new Date(data.fetched_at);
    setStatus(true, `live · ${fetched.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`);
  } catch (err) {
    setStatus(false, `cannot reach Kalshi (${err.message})`);
  } finally {
    setTimeout(refresh, document.hidden ? 60000 : 15000);
  }
}

refresh();
