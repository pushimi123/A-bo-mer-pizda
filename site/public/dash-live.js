// The live Kalshi card and the status dot.
import { $, escapeHtml, fmtDate, fmtMid, fmtPct, fmtPrice, timeAgo, timeUntil } from "./dash-format.js";

export function renderLive(data) {
  const counts = data.counts || {};
  const matchCount = counts.match_markets || 0;
  const eventCount = counts.match_events || 0;
  const futuresCount = (counts.KXATP || 0) + (counts.KXWTA || 0);
  $("liveMeta").textContent = `${data.source} · fetched ${timeAgo(data.fetched_at)}`;
  $("futuresCount").textContent = `${futuresCount} open markets`;
  const priced = counts.priced_markets || 0;
  const share = matchCount ? Math.round((priced / matchCount) * 100) : 0;
  $("matchCount").textContent =
    `${priced} of ${matchCount} markets priced (${share}%) · ${eventCount} matches · ${counts.series_total || 0} tennis series watched`;

  const futures = data.futures || [];
  const futuresTable = $("futures");
  const futuresEmpty = $("futuresEmpty");
  if (!futures.length) {
    futuresTable.innerHTML = "";
    futuresEmpty.hidden = false;
    futuresEmpty.innerHTML =
      data.errors && data.errors.length
        ? `<strong>Kalshi request failed.</strong> ${escapeHtml(data.errors.join(" · "))}`
        : "<strong>No open tournament markets.</strong> Kalshi returned an empty list for KXATP and KXWTA.";
  } else {
    futuresEmpty.hidden = true;
    const groups = new Map();
    for (const row of futures) {
      if (!groups.has(row.event_title)) groups.set(row.event_title, []);
      groups.get(row.event_title).push(row);
    }
    const body = [...groups.entries()]
      .map(([title, allRows]) => {
        const total = allRows[0].event_total || allRows.length;
        const rows = allRows.slice(0, 5);
        return (
          `<tr class="group"><td colspan="8">${escapeHtml(title)} · top ${rows.length} of ${total} by mid price</td></tr>` +
          rows
            .map(
              (r) => `<tr>
            <td>${escapeHtml(r.player)} <span class="pill tour">${escapeHtml(r.tour)}</span></td>
            <td class="right num">${fmtPrice(r.bid)}</td>
            <td class="right num">${fmtPrice(r.ask)}</td>
            <td class="right num">${fmtMid(r.mid)}</td>
            <td class="right num">${fmtPrice(r.last)}</td>
            <td class="right num">${r.volume ? r.volume.toFixed(0) : "0"}</td>
            <td class="right num">${r.open_interest ? r.open_interest.toFixed(0) : "0"}</td>
            <td class="muted">${fmtDate(r.close_time)}</td>
          </tr>`
            )
            .join("")
        );
      })
      .join("");
    futuresTable.innerHTML = `<thead><tr><th>Player</th><th class="right">Bid</th><th class="right">Ask</th><th class="right">Mid</th><th class="right">Last</th><th class="right">Volume</th><th class="right">Open interest</th><th>Closes</th></tr></thead><tbody>${body}</tbody>`;
  }

  const matches = data.matches || [];
  const matchTable = $("matches");
  const matchEmpty = $("matchEmpty");
  if (!matches.length) {
    matchTable.innerHTML = "";
    matchEmpty.hidden = false;
    matchEmpty.innerHTML =
      `<strong>Kalshi returned 0 active tennis match markets.</strong> The bot watched ${counts.series_total || 0} tennis series. ` +
      `It polls again every 15s and prices matches as soon as they are listed.`;
  } else {
    matchEmpty.hidden = true;
    const byEvent = new Map();
    for (const row of matches) {
      const key = row.event_ticker || `${row.event_title}|${row.close_time}`;
      if (!byEvent.has(key)) byEvent.set(key, []);
      byEvent.get(key).push(row);
    }
    const body = [...byEvent.values()]
      .map((rows) => {
        const head = rows[0];
        const liveTag = head.live_score ? ` · ${escapeHtml(head.live_score)}` : "";
        const woTag = head.walkover ? " · Walkover flag" : "";
        return (
          `<tr class="group"><td colspan="9">${escapeHtml(head.event_title)} · ${head.tour}${head.series ? " · " + escapeHtml(head.series) : ""}${liveTag}${woTag} · closes ${fmtDate(head.close_time)}</td></tr>` +
          rows
            .map(
              (r) => `<tr>
            <td>${escapeHtml(r.player)}</td>
            <td class="right num">${fmtPrice(r.bid)}</td>
            <td class="right num">${fmtPrice(r.ask)}</td>
            <td class="right num">${fmtMid(r.mid)}</td>
            <td class="right num">${fmtPrice(r.last)}</td>
            <td class="right num">${r.volume ? r.volume.toFixed(0) : "0"}</td>
            <td class="right num">${r.open_interest ? r.open_interest.toFixed(0) : "0"}</td>
            <td class="right num">${fmtPct(r.model_prob, 1)}</td>
            <td class="muted">${timeUntil(r.close_time)}</td>
          </tr>`
            )
            .join("")
        );
      })
      .join("");
    matchTable.innerHTML = `<thead><tr><th>Player</th><th class="right">Bid</th><th class="right">Ask</th><th class="right">Mid</th><th class="right">Last</th><th class="right">Volume</th><th class="right">Open interest</th><th class="right">Model</th><th>Closes in</th></tr></thead><tbody>${body}</tbody>`;
  }
}

export async function refreshLive() {
  try {
    const res = await fetch("/api/live", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    renderLive(await res.json());
  } catch (err) {
    $("liveMeta").textContent = `cannot reach Kalshi feed (${err.message})`;
  } finally {
    setTimeout(refreshLive, document.hidden ? 60000 : 15000);
  }
}

export function renderStatus(state) {
  const live = $("liveState");
  const dot = live.querySelector(".dot");
  const text = $("liveText");
  const bot = state.bot;
  const errorFresh =
    Boolean(bot.last_error) && bot.last_error_ts && Date.now() - new Date(bot.last_error_ts).getTime() < 5 * 60 * 1000;
  dot.className = "dot";
  if (state.paused) {
    dot.classList.add("bad");
    text.textContent = "paused";
  } else if (errorFresh) {
    dot.classList.add("bad");
    text.textContent = "API error — retrying";
  } else {
    dot.classList.add("ok");
    text.textContent = `live · checked ${timeAgo(bot.last_cycle)} · ${bot.priced_markets}/${bot.open_markets} priced`;
  }
  $("pauseBtn").textContent = state.paused ? "Resume" : "Pause";
  live.title = bot.last_error || "";
}
