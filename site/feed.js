// The live tennis feed: which Kalshi series are tennis matches, one snapshot per
// series in D1, and the grouped match rows the board and the engine share.
import { MAX_REFRESH_PER_CALL } from "./config.js";
import { ensureSchema, nowIso } from "./db.js";
import { budgetLeft, getJson, MAX_CALLS } from "./kalshi.js";
import { playerName, quote } from "./pricing.js";

const TENNIS_WORDS = ["tennis", "atp", "wta", "itf", "challenger", "davis cup", "united cup", "laver cup", "six kings"];
const PROP_WORDS = [
  "set winner", "game winner", "total", "spread", "aces", "exact", "tiebreak", "retirement",
  "rank", "#1", "advance", "compete", "qualify", "nationality", "matchup", "tournament winner",
  "grand slam", "round of elimination", "to return", "return by", "win tournament", "winner without",
  "any set", "stage",
];
const CORE_SERIES = ["KXATPMATCH", "KXWTAMATCH"];

const ACTIVE_SERIES_TTL = 15; // active/core series refresh every 15s
const EMPTY_SERIES_TTL = 300; // empty series re-check every 5m
const FUTURES_TTL = 60;
const SERIES_LIST_TTL = 6 * 3600;

const nowSeconds = () => Math.floor(Date.now() / 1000);

function isMatchSeries(series) {
  const ticker = (series.ticker || "").toLowerCase();
  const title = (series.title || "").toLowerCase();
  const text = `${ticker} ${title}`;
  if (text.includes("table tennis") || title.includes("matchup")) return false;
  if (!title.includes("match")) return false;
  if (!TENNIS_WORDS.some((word) => text.includes(word))) return false;
  return !PROP_WORDS.some((word) => title.includes(word));
}

function tourFor(series) {
  const text = `${series.ticker || ""} ${series.title || ""}`.toLowerCase();
  return text.includes("women") || text.includes("wta") ? "WTA" : "ATP";
}

export function groupEvents(markets) {
  const byEvent = new Map();
  for (const market of markets) {
    const key = market.event_ticker || market.ticker;
    if (!byEvent.has(key)) byEvent.set(key, []);
    byEvent.get(key).push(market);
  }
  const events = [];
  const seen = new Map();
  for (const [, group] of byEvent) {
    const names = [...new Set(group.map(playerName).filter(Boolean))].sort();
    if (names.length < 2) continue;
    const key = `${names.join("|")}|${group[0].close_time || ""}`;
    const title = names.slice(0, 2).join(" vs ");
    const rows = group.map((market) => ({
      ...quote(market),
      tour: market._tour,
      series: market._series,
      series_age: market._age,
      event_title: title,
    }));
    const entry = {
      title,
      tour: group[0]._tour,
      series: group[0]._series,
      close_time: group[0].close_time || null,
      rows,
      volume: rows.reduce((sum, row) => sum + row.volume, 0),
    };
    if (seen.has(key)) {
      const kept = seen.get(key);
      if (entry.volume > kept.volume) {
        events.splice(events.indexOf(kept), 1);
        seen.set(key, entry);
        events.push(entry);
      }
      continue;
    }
    seen.set(key, entry);
    events.push(entry);
  }
  events.sort((a, b) => String(a.close_time || "").localeCompare(String(b.close_time || "")));
  return events;
}

async function loadStore(env) {
  const snapshots = new Map();
  if (!env || !env.DB) return snapshots;
  await ensureSchema(env);
  const { results } = await env.DB.prepare("SELECT key, ts, body FROM series_cache")
    .all()
    .catch(() => ({ results: [] }));
  for (const row of results || []) {
    try {
      snapshots.set(row.key, { ts: Number(row.ts), value: JSON.parse(row.body) });
    } catch {
      // A corrupt row is simply refetched.
    }
  }
  return snapshots;
}

async function save(env, snapshots, key, value) {
  const ts = nowSeconds();
  snapshots.set(key, { ts, value });
  if (!env || !env.DB) return;
  try {
    await env.DB.prepare(
      "INSERT INTO series_cache(key, ts, body) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET ts = excluded.ts, body = excluded.body"
    )
      .bind(key, ts, JSON.stringify(value))
      .run();
  } catch {
    // A failed write only means the next call fetches this series again.
  }
}

async function getSeriesList(env, snapshots, errors) {
  const stamp = nowSeconds();
  const hit = snapshots.get("series-list");
  if (hit && stamp - hit.ts < SERIES_LIST_TTL) return hit.value;
  try {
    const list = (await getJson("/series", { category: "Sports", limit: 1000 })).series || [];
    const series = list.filter(isMatchSeries);
    for (const ticker of CORE_SERIES) {
      if (!series.some((item) => item.ticker === ticker)) series.push({ ticker, title: ticker });
    }
    await save(env, snapshots, "series-list", series);
    return series;
  } catch (err) {
    errors.push(`series list: ${err.message}`);
    return hit ? hit.value : CORE_SERIES.map((ticker) => ({ ticker, title: ticker }));
  }
}

async function getFutures(env, snapshots, errors) {
  const stamp = nowSeconds();
  const hit = snapshots.get("futures");
  if (hit && stamp - hit.ts < FUTURES_TTL) return { rows: hit.value, age: stamp - hit.ts };

  const rows = [];
  for (const [seriesTicker, tour] of [["KXATP", "ATP"], ["KXWTA", "WTA"]]) {
    try {
      const eventsPage = await getJson("/events", { series_ticker: seriesTicker, status: "open", limit: 200 });
      const titles = new Map(
        (eventsPage.events || []).map((event) => [event.event_ticker, event.title || event.event_ticker])
      );
      const page = await getJson("/markets", { series_ticker: seriesTicker, status: "open", limit: 200 });
      for (const market of page.markets || []) {
        rows.push({ ...quote(market), tour, event_title: titles.get(market.event_ticker) || market.event_ticker });
      }
    } catch (err) {
      errors.push(`${seriesTicker}: ${err.message}`);
    }
  }
  if (rows.length) {
    rows.sort((a, b) => (b.mid || 0) - (a.mid || 0));
    await save(env, snapshots, "futures", rows);
    return { rows, age: 0 };
  }
  return { rows: hit ? hit.value : [], age: hit ? stamp - hit.ts : null };
}

export async function buildFeed(env) {
  const stamp = nowSeconds();
  const errors = [];
  const data = {
    fetched_at: nowIso(),
    source: "Kalshi Trade API v2",
    errors,
    counts: {},
    matches: [],
    futures: [],
  };
  const snapshots = await loadStore(env);

  // Futures first: only four calls, and they must not be starved by the match scan.
  const futures = await getFutures(env, snapshots, errors);
  data.futures = futures.rows;
  data.counts.futures_markets = futures.rows.length;
  data.counts.futures_age_seconds = futures.age;
  data.counts.KXATP = futures.rows.filter((row) => row.tour === "ATP").length;
  data.counts.KXWTA = futures.rows.filter((row) => row.tour === "WTA").length;

  const series = await getSeriesList(env, snapshots, errors);
  data.counts.series_total = series.length;
  data.counts.match_series = series.length;
  data.series = series.map((item) => ({ ticker: item.ticker, title: item.title || item.ticker }));

  const ttlFor = (item, hit) =>
    hit && Array.isArray(hit.value) && hit.value.length === 0 && !CORE_SERIES.includes(item.ticker)
      ? EMPTY_SERIES_TTL
      : ACTIVE_SERIES_TTL;

  const stale = series
    .map((item) => {
      const hit = snapshots.get(`series/${item.ticker}`);
      const ttl = ttlFor(item, hit);
      const age = hit ? stamp - hit.ts : null;
      return { item, age, ttl, active: Boolean(hit && Array.isArray(hit.value) && hit.value.length > 0) };
    })
    .filter((entry) => entry.age === null || entry.age >= entry.ttl)
    .sort((a, b) => Number(b.active) - Number(a.active) || (b.age ?? 1e9) - (a.age ?? 1e9))
    .slice(0, MAX_REFRESH_PER_CALL);

  let refreshed = 0;
  for (const entry of stale) {
    if (budgetLeft() < 6) break; // keep room for settlement and the history seed
    const ticker = entry.item.ticker;
    try {
      const page = await getJson("/markets", { series_ticker: ticker, status: "open", limit: 200 });
      const markets = (page.markets || []).filter((market) => market.status === "active");
      await save(env, snapshots, `series/${ticker}`, markets);
      refreshed += 1;
    } catch (err) {
      errors.push(`${ticker}: ${err.message}`);
      if (err.message.includes("Too many subrequests")) break;
    }
  }

  const markets = [];
  let fresh = 0;
  const missing = [];
  for (const item of series) {
    const hit = snapshots.get(`series/${item.ticker}`);
    if (!hit) {
      missing.push(item.ticker);
      continue;
    }
    const age = Math.max(0, stamp - hit.ts);
    if (age < ttlFor(item, hit)) fresh += 1;
    for (const market of hit.value) {
      markets.push({ ...market, _tour: tourFor(item), _series: item.ticker, _age: age });
    }
  }

  const events = groupEvents(markets);
  data.matches = events.flatMap((event) => event.rows);
  data.counts.match_markets = markets.length;
  data.counts.match_events = events.length;
  data.counts.series_fresh = fresh;
  data.counts.series_refreshed = refreshed;
  data.counts.refresh_pending = Math.max(0, stale.length - refreshed);
  data.counts.series_pending = missing.length;
  data.counts.oldest_series_seconds = series.reduce((max, item) => {
    const hit = snapshots.get(`series/${item.ticker}`);
    return Math.max(max, hit ? Math.max(0, stamp - hit.ts) : 0);
  }, 0);
  data.counts.call_budget = budgetLeft();
  data.counts.max_calls = MAX_CALLS;
  return data;
}
