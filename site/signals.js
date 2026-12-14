// Turn the stored extra data into a small skill adjustment for one player, and
// read the store for the players in play.
import {
  CONTEXT_FATIGUE_CAP,
  CONTEXT_FATIGUE_DAYS,
  CONTEXT_FATIGUE_FREE,
  CONTEXT_FATIGUE_PER_MATCH,
  CONTEXT_FORM_CAP,
  CONTEXT_FORM_LIMIT,
  CONTEXT_FORM_WEIGHT,
  CONTEXT_H2H_CAP,
  CONTEXT_H2H_MIN,
  CONTEXT_H2H_WEIGHT,
  CONTEXT_HEIGHT_CAP,
  CONTEXT_HEIGHT_WEIGHT,
  CONTEXT_INJURY_DAYS,
  CONTEXT_INJURY_PENALTY,
  CONTEXT_RANK_CAP,
  CONTEXT_RANK_WEIGHT,
  CONTEXT_RUST_DAYS,
  CONTEXT_RUST_PENALTY,
  CONTEXT_SURFACE_CAP,
  CONTEXT_SURFACE_MIN_MATCHES,
  CONTEXT_SURFACE_WEIGHT,
  CONTEXT_UNRANKED_FALLBACK,
} from "./config.js";
import { all, round } from "./db.js";
import { key, legacyKey } from "./context.js";

const clamp = (value, limit) => Math.max(-limit, Math.min(limit, value));

const lookupMap = (map, name, tour) => {
  if (!map || !name) return null;
  const k1 = key(name);
  if (k1 && map.has(`${k1}|${tour}`)) return map.get(`${k1}|${tour}`);
  const k2 = legacyKey(name);
  if (k2 && k2 !== k1 && map.has(`${k2}|${tour}`)) return map.get(`${k2}|${tour}`);
  return null;
};

// One player's context row, ready for the model.
export function contextFor(store, name, tour, surface) {
  const id = key(name);
  const ctx = {
    surface: surface || null,
    surface_wins: 0,
    surface_matches: 0,
    matches: 0,
    wins: 0,
    form: "",
    fatigue: 0,
    rest_days: null,
    rank: null,
    hand: null,
    height: null,
    age: null,
    injury: false,
    walkover: false,
    news: null,
  };
  if (!store || !id) return ctx;
  const record = lookupMap(store.surface, name, tour);
  if (record) {
    let matches = 0;
    let wins = 0;
    for (const value of record.values()) {
      matches += value.n;
      wins += value.w;
      if (surface && value.surface === surface) {
        ctx.surface_matches = value.n;
        ctx.surface_wins = value.w;
      }
    }
    ctx.matches = matches;
    ctx.wins = wins;
  }
  const meta = lookupMap(store.meta, name, tour);
  if (meta) {
    ctx.rank = meta.rank === null ? null : Number(meta.rank);
    ctx.hand = meta.hand || null;
    ctx.height = meta.height === null ? null : Number(meta.height);
    ctx.age = meta.age === null ? null : Number(meta.age);
  }
  const recent = lookupMap(store.recent, name, tour);
  if (recent && recent.length) {
    const days = recent.map((row) => row.day).sort();
    const last = days[days.length - 1];
    ctx.rest_days = Math.max(0, Math.round((Date.now() - Date.parse(last + "T00:00:00Z")) / 86400000));
    ctx.fatigue = days.filter(
      (day) => Date.now() - Date.parse(day + "T00:00:00Z") <= CONTEXT_FATIGUE_DAYS * 86400000
    ).length;
    ctx.form = recent
      .slice()
      .sort((a, b) => String(b.day).localeCompare(String(a.day)))
      .slice(0, CONTEXT_FORM_LIMIT)
      .map((row) => row.result)
      .join("");
  }
  const news = lookupMap(store.news, name, tour);
  if (news && news.length) {
    const fresh = news
      .filter((item) => Date.now() - Date.parse(item.ts) <= CONTEXT_INJURY_DAYS * 86400000)
      .sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
    ctx.injury = fresh.length > 0;
    ctx.walkover = fresh.some((item) => item.kind === "walkover");
    if (fresh.length) ctx.news = fresh[0].headline;
  }
  return ctx;
}

// The logit shift for one player, plus the signals that produced it.
export function skillAdjustment(ctx, h2h, oppCtx = null) {
  let adjust = 0;
  const signals = [];
  if (ctx.surface && ctx.surface_matches >= CONTEXT_SURFACE_MIN_MATCHES && ctx.matches > 0) {
    const surfaceRate = (ctx.surface_wins + 2) / (ctx.surface_matches + 4);
    const overallRate = (ctx.wins + 2) / (ctx.matches + 4);
    const delta = Math.log(surfaceRate / (1 - surfaceRate)) - Math.log(overallRate / (1 - overallRate));
    const weighted = clamp(CONTEXT_SURFACE_WEIGHT * delta, CONTEXT_SURFACE_CAP);
    if (Math.abs(weighted) >= 0.01) {
      adjust += weighted;
      signals.push("surface");
    }
  }
  if (ctx.rank > 0 && oppCtx && oppCtx.rank > 0) {
    const rankShift = clamp(CONTEXT_RANK_WEIGHT * Math.log2(oppCtx.rank / ctx.rank), CONTEXT_RANK_CAP);
    if (Math.abs(rankShift) >= 0.01) {
      adjust += rankShift;
      signals.push("rank");
    }
  } else if (oppCtx && ((ctx.rank > 0 && !(oppCtx.rank > 0)) || (!(ctx.rank > 0) && oppCtx.rank > 0))) {
    const myRank = ctx.rank > 0 ? ctx.rank : CONTEXT_UNRANKED_FALLBACK;
    const oppRank = oppCtx.rank > 0 ? oppCtx.rank : CONTEXT_UNRANKED_FALLBACK;
    const rankShift = clamp(0.08 * Math.log2(oppRank / myRank), 0.18);
    if (Math.abs(rankShift) >= 0.02) {
      adjust += rankShift;
      signals.push("rank");
    }
  }
  if (ctx.form && ctx.form.length >= 3) {
    let wSum = 0;
    let wWins = 0;
    for (let i = 0; i < Math.min(ctx.form.length, 6); i += 1) {
      const weight = 0.6 ** i;
      wSum += weight;
      if (ctx.form[i] === "W") wWins += weight;
    }
    const formRate = wSum > 0 ? wWins / wSum : 0.5;
    const formShift = clamp(CONTEXT_FORM_WEIGHT * (formRate - 0.5) * 2, CONTEXT_FORM_CAP);
    if (Math.abs(formShift) >= 0.02) {
      adjust += formShift;
      signals.push("form");
    }
  }
  if (ctx.fatigue > CONTEXT_FATIGUE_FREE) {
    adjust -= Math.min(CONTEXT_FATIGUE_CAP, (ctx.fatigue - CONTEXT_FATIGUE_FREE) * CONTEXT_FATIGUE_PER_MATCH);
    signals.push("fatigue");
  }
  if (ctx.rest_days !== null && ctx.rest_days !== undefined) {
    if (ctx.rest_days >= CONTEXT_RUST_DAYS) {
      adjust -= CONTEXT_RUST_PENALTY;
      signals.push("rest");
    } else if (ctx.rest_days === 0 && ctx.fatigue >= 3) {
      adjust -= 0.06;
      if (!signals.includes("fatigue")) signals.push("fatigue");
    }
  }
  if (
    (ctx.surface === "Hard" || ctx.surface === "Grass") &&
    ctx.height >= 150 &&
    oppCtx &&
    oppCtx.height >= 150
  ) {
    const diffCm = ctx.height - oppCtx.height;
    if (Math.abs(diffCm) >= 8) {
      adjust += clamp((diffCm / 100) * CONTEXT_HEIGHT_WEIGHT, CONTEXT_HEIGHT_CAP);
      signals.push("serve");
    }
  }
  if (ctx.injury) {
    adjust -= CONTEXT_INJURY_PENALTY;
    signals.push(ctx.walkover ? "walkover" : "injury");
  }
  if (h2h && h2h.a + h2h.b >= CONTEXT_H2H_MIN) {
    const rate = h2h.a / (h2h.a + h2h.b);
    const weighted = clamp(CONTEXT_H2H_WEIGHT * (rate - 0.5) * 2, CONTEXT_H2H_CAP);
    if (Math.abs(weighted) >= 0.01) {
      adjust += weighted;
      signals.push("h2h");
    }
  }
  return { adjust: round(adjust, 4), signals };
}

// Head-to-head for this player against the opponent, or null.
export function h2hFor(store, name, opponent, tour) {
  if (!store || !name || !opponent) return null;
  for (const fn of [key, legacyKey]) {
    const a = fn(name);
    const b = fn(opponent);
    if (!a || !b || a === b) continue;
    const direct = store.h2h.get(`${a}|${b}|${tour}`);
    if (direct) return { a: direct.a, b: direct.b };
    const reverse = store.h2h.get(`${b}|${a}|${tour}`);
    if (reverse) return { a: reverse.b, b: reverse.a };
  }
  return null;
}

let cache = { ts: 0, store: null };

export function resetContextCache() {
  cache = { ts: 0, store: null };
}

// Every extra-data row, read at most every 15 seconds.
export async function loadContext(env, ttl = 15000) {
  const store = {
    surface: new Map(),
    meta: new Map(),
    recent: new Map(),
    news: new Map(),
    h2h: new Map(),
    names: new Map(),
  };
  if (!env || !env.DB) return store;
  if (cache.store && Date.now() - cache.ts < ttl) return cache.store;
  const [surface, meta, recent, news, h2h, names] = await Promise.all([
    all(env, "SELECT player_key, tour, surface, matches, wins FROM player_surface"),
    all(env, "SELECT player_key, tour, rank, hand, height, age FROM player_meta"),
    all(env, "SELECT player_key, tour, day, result FROM player_recent"),
    all(env, "SELECT player_key, tour, kind, headline, ts FROM player_news"),
    all(env, "SELECT a_key, b_key, tour, a_wins, b_wins FROM h2h"),
    all(env, "SELECT name, surface FROM surface_names"),
  ]);
  for (const row of surface) {
    const id = `${row.player_key}|${row.tour}`;
    if (!store.surface.has(id)) store.surface.set(id, new Map());
    store.surface.get(id).set(row.surface, { surface: row.surface, n: Number(row.matches), w: Number(row.wins) });
  }
  for (const row of meta) store.meta.set(`${row.player_key}|${row.tour}`, row);
  for (const row of recent) {
    const id = `${row.player_key}|${row.tour}`;
    if (!store.recent.has(id)) store.recent.set(id, []);
    store.recent.get(id).push({ day: row.day, result: row.result });
  }
  for (const row of news) {
    const id = `${row.player_key}|${row.tour}`;
    if (!store.news.has(id)) store.news.set(id, []);
    store.news.get(id).push({ kind: row.kind, headline: row.headline, ts: row.ts });
  }
  for (const row of h2h) {
    store.h2h.set(`${row.a_key}|${row.b_key}|${row.tour}`, { a: Number(row.a_wins), b: Number(row.b_wins) });
  }
  for (const row of names) store.names.set(row.name, row.surface);
  cache = { ts: Date.now(), store };
  return store;
}
