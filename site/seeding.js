// Build Elo from settled Kalshi results. There is no long-running process, so
// the seed grows in small steps: a few series per step, each with a few pages of
// settled markets, in whatever call budget the price refresh left free.
// Each series keeps its page cursor, so every step walks older history instead
// of reading the newest page again.
import {
  CONTEXT_HISTORY_DAYS,
  ELO_START,
  SEED_MIN_BUDGET,
  SEED_PAGES,
  SEED_SERIES_PER_STEP,
  SEED_TTL,
} from "./config.js";
import { surfaceFor, tournamentFromRules } from "./context.js";
import { all, getSetting, log, one, run, setSetting } from "./db.js";
import { playerKey, playerName, tierK } from "./pricing.js";

const SEED_RETRY = 120; // deepen a series that still has unrated open matches every 2 min

export async function seedElo(env, kalshi, data, stamp) {
  if (!env.DB) return { players: 0, series: 0, done: 0, total: 0, pending: 0 };
  // One-time backfill: the dated results that feed fatigue and form were added
  // after the first seed, so read the newest pages again once.
  if (!(await getSetting(env, "recent_backfill", ""))) {
    await run(env, "UPDATE seed_series SET ts = 0, cursor = NULL");
    await setSetting(env, "recent_backfill", "1");
  }
  const seeded = new Map(
    (await all(env, "SELECT ticker, ts, since, cursor FROM seed_series")).map((row) => [row.ticker, row])
  );
  const now = Math.floor(Date.now() / 1000);

  const unrated = new Map();
  for (const row of data.matches || []) {
    if (!row.series || /doubles/i.test(row.series)) continue;
    if (row.model_prob === null || row.model_prob === undefined) {
      unrated.set(row.series, (unrated.get(row.series) || 0) + 1);
    }
  }

  // Series with unrated open matches first, then series never seeded, then stale.
  const candidates = (data.series || [])
    .filter((series) => {
      const text = `${series.ticker} ${series.title || ""}`.toLowerCase();
      if (text.includes("doubles")) return false; // pairs are not single players
      const row = seeded.get(series.ticker);
      const ago = row ? now - Number(row.ts) : Infinity;
      // An empty cursor means the whole settled history of this series is read.
      const exhausted = Boolean(row && row.cursor === "");
      if (unrated.get(series.ticker)) return !exhausted && ago > SEED_RETRY;
      return !row || ago > SEED_TTL;
    })
    .map((series) => ({ series, weight: (unrated.get(series.ticker) || 0) * 10 }))
    .sort((a, b) => b.weight - a.weight)
    .map((entry) => entry.series);

  let players = 0;
  let done = 0;
  for (const series of candidates.slice(0, SEED_SERIES_PER_STEP)) {
    if (kalshi.budgetLeft() < SEED_MIN_BUDGET) break;
    const added = await seedSeries(env, kalshi, series, seeded.get(series.ticker), unrated, stamp, now);
    if (added >= 0) done += 1;
    players += added;
  }

  const seededCount = await one(env, "SELECT COUNT(*) AS n FROM seed_series");
  const singles = (data.series || []).filter((series) => !/doubles/i.test(`${series.ticker} ${series.title || ""}`));
  return {
    players,
    pending: candidates.length,
    budget: kalshi.budgetLeft(),
    series: done,
    done: seededCount ? Number(seededCount.n) : 0,
    total: singles.length,
  };
}

// Dated results feed the fatigue and form signals. Only recent days matter, and
// they are stored for every result read, not only the new ones.
function recentWrites(env, played, tour) {
  const cutoff = new Date(Date.now() - CONTEXT_HISTORY_DAYS * 86400000).toISOString().slice(0, 10);
  const statements = [];
  for (const event of played) {
    const day = String(event.close || "").slice(0, 10);
    if (!day || day < cutoff) continue;
    const [a, b] = event.rows;
    const winner = a.result === "yes" ? a : b;
    const loser = a.result === "yes" ? b : a;
    for (const [entry, result] of [[winner, "W"], [loser, "L"]]) {
      if (!entry.name) continue;
      statements.push(
        env.DB.prepare(
          "INSERT OR IGNORE INTO player_recent(player_key, tour, day, result) VALUES (?, ?, ?, ?)"
        ).bind(playerKey(entry.name), tour, day, result)
      );
    }
  }
  return statements;
}

// Returns the number of players written, or -1 when the series had no new matches.
async function seedSeries(env, kalshi, series, known, unrated, stamp, now) {
  const ticker = series.ticker;
  const tour = /wta|women/i.test(`${ticker} ${series.title || ""}`) ? "WTA" : "ATP";
  const since = known && known.since ? known.since : "";

  const markets = [];
  let next = known && known.cursor ? known.cursor : null;
  let end = next === null && Boolean(known); // history was already read to the end
  const pages = Math.min(SEED_PAGES, Math.max(1, kalshi.budgetLeft() - 2));
  for (let page = 0; page < pages; page += 1) {
    if (kalshi.budgetLeft() < 2) break;
    const answer = await kalshi.getJson("/markets", {
      series_ticker: ticker,
      status: "settled",
      limit: 1000,
      cursor: next,
    });
    markets.push(...(answer.markets || []));
    next = answer.cursor || null;
    if (!next) {
      end = true;
      break;
    }
  }
  const mark = end ? "" : next;
  if (!markets.length) {
    await run(
      env,
      "INSERT INTO seed_series(ticker, ts, since, cursor) VALUES (?, ?, ?, ?) ON CONFLICT(ticker) DO UPDATE SET ts = excluded.ts, cursor = excluded.cursor",
      [ticker, now, since, mark]
    );
    return 0;
  }

  const surfaceTable = new Map(
    (await all(env, "SELECT name, surface FROM surface_names")).map((entry) => [entry.name, entry.surface])
  );
  const alreadyLearned = new Set(
    (await all(env, "SELECT event_ticker FROM settled_events WHERE event_ticker LIKE ?", [`${ticker}%`])).map(
      (entry) => entry.event_ticker
    )
  );
  const events = new Map();
  for (const market of markets) {
    const result = (market.result || "").toLowerCase();
    if (result !== "yes" && result !== "no") continue;
    const key = market.event_ticker || market.ticker;
    const close = market.close_time || "";
    if (!events.has(key)) {
      events.set(key, {
        eventTicker: key,
        close,
        surface: null,
        rows: [],
        known: alreadyLearned.has(key) || Boolean(since && close <= since),
      });
    }
    const entry = events.get(key);
    if (close > entry.close) entry.close = close;
    if (!entry.surface) {
      const tournament = tournamentFromRules(market.rules_primary || market.rules || "");
      entry.surface = surfaceFor(tournament, surfaceTable);
    }
    entry.rows.push({ name: playerName(market), result });
  }

  const played = [...events.values()]
    .filter((entry) => entry.rows.length === 2 && entry.rows[0].result !== entry.rows[1].result)
    .sort((a, b) => String(a.close).localeCompare(String(b.close)));
  // Elo counts each result once; the dated-result table can take any result it
  // has not stored yet, so a re-read of the newest pages fills fatigue.
  const fresh = played.filter((entry) => !entry.known);
  if (!fresh.length) {
    const recent = recentWrites(env, played, tour);
    for (let start = 0; start < recent.length; start += 50) {
      await env.DB.batch(recent.slice(start, start + 50));
    }
    await run(
      env,
      "INSERT INTO seed_series(ticker, ts, since, cursor) VALUES (?, ?, ?, ?) ON CONFLICT(ticker) DO UPDATE SET ts = excluded.ts, cursor = excluded.cursor",
      [ticker, now, since, mark]
    );
    if (recent.length) {
      await log(env, "info", `Dated results: ${played.length} recent ${ticker} matches stored`, stamp);
    }
    return -1;
  }

  const names = new Map();
  for (const event of fresh) {
    for (const entry of event.rows) {
      if (entry.name) names.set(playerKey(entry.name), entry.name);
    }
  }
  const ratings = new Map();
  const surfaceRatings = new Map();
  const keys = [...names.keys()];
  // D1 allows about 100 bound values per statement, so keep the IN list short.
  for (let start = 0; start < keys.length; start += 50) {
    const chunk = keys.slice(start, start + 50);
    const placeholders = chunk.map(() => "?").join(",");
    const [found, foundSurface] = await Promise.all([
      all(env, `SELECT player_key, rating, matches FROM elo WHERE tour = ? AND player_key IN (${placeholders})`, [
        tour,
        ...chunk,
      ]),
      all(
        env,
        `SELECT player_key, surface, rating, matches FROM elo_surface WHERE tour = ? AND player_key IN (${placeholders})`,
        [tour, ...chunk]
      ),
    ]);
    for (const entry of found) {
      ratings.set(entry.player_key, { rating: Number(entry.rating), matches: Number(entry.matches) });
    }
    for (const entry of foundSurface) {
      surfaceRatings.set(`${entry.player_key}|${entry.surface}`, {
        rating: Number(entry.rating),
        matches: Number(entry.matches),
      });
    }
  }

  const k = tierK(ticker);
  const settledWrites = [];
  for (const event of fresh) {
    const [a, b] = event.rows;
    if (!a.name || !b.name) continue;
    const winner = a.result === "yes" ? a : b;
    const loser = a.result === "yes" ? b : a;
    const winnerKey = playerKey(winner.name);
    const loserKey = playerKey(loser.name);
    const winnerRow = ratings.get(winnerKey) || { rating: ELO_START, matches: 0 };
    const loserRow = ratings.get(loserKey) || { rating: ELO_START, matches: 0 };
    const expected = 1 / (1 + 10 ** ((loserRow.rating - winnerRow.rating) / 400));
    winnerRow.rating += k * (1 - expected);
    winnerRow.matches += 1;
    loserRow.rating -= k * (1 - expected);
    loserRow.matches += 1;
    ratings.set(winnerKey, winnerRow);
    ratings.set(loserKey, loserRow);

    if (event.surface) {
      const wsKey = `${winnerKey}|${event.surface}`;
      const lsKey = `${loserKey}|${event.surface}`;
      const wsRow = surfaceRatings.get(wsKey) || { rating: ELO_START, matches: 0 };
      const lsRow = surfaceRatings.get(lsKey) || { rating: ELO_START, matches: 0 };
      const sExpected = 1 / (1 + 10 ** ((lsRow.rating - wsRow.rating) / 400));
      wsRow.rating += k * (1 - sExpected);
      wsRow.matches += 1;
      lsRow.rating -= k * (1 - sExpected);
      lsRow.matches += 1;
      surfaceRatings.set(wsKey, wsRow);
      surfaceRatings.set(lsKey, lsRow);
    }

    settledWrites.push(
      env.DB.prepare(
        "INSERT OR IGNORE INTO settled_events(event_ticker, winner, loser, settled_at) VALUES (?, ?, ?, ?)"
      ).bind(event.eventTicker, winner.name, loser.name, event.close || stamp)
    );
  }

  const writes = [...ratings.entries()].map(([key, value]) =>
    env.DB.prepare(
      `INSERT INTO elo(player_key, player, tour, rating, matches, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(player_key, tour) DO UPDATE SET rating = excluded.rating, matches = excluded.matches, updated_at = excluded.updated_at`
    ).bind(key, names.get(key) || key, tour, value.rating, value.matches, stamp)
  );
  for (const [compound, value] of surfaceRatings.entries()) {
    const [pKey, surface] = compound.split("|");
    writes.push(
      env.DB.prepare(
        `INSERT INTO elo_surface(player_key, tour, surface, rating, matches, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(player_key, tour, surface) DO UPDATE SET rating = excluded.rating, matches = excluded.matches, updated_at = excluded.updated_at`
      ).bind(pKey, tour, surface, value.rating, value.matches, stamp)
    );
  }
  writes.push(...settledWrites, ...recentWrites(env, played, tour));
  for (let start = 0; start < writes.length; start += 50) {
    await env.DB.batch(writes.slice(start, start + 50));
  }

  await run(
    env,
    "INSERT INTO seed_series(ticker, ts, since, cursor) VALUES (?, ?, ?, ?) ON CONFLICT(ticker) DO UPDATE SET ts = excluded.ts, since = excluded.since, cursor = excluded.cursor",
    [ticker, now, since, mark]
  );
  await log(
    env,
    "info",
    `Elo seeded from ${fresh.length} settled ${ticker} matches (K=${k}): ${ratings.size} ${tour} players, ${
      played.length
    } dated results stored (${unrated.get(ticker) || 0} open markets waiting)`,
    stamp
  );
  return ratings.size;
}
