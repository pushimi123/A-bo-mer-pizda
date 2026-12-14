// D1 storage for the site engine. The tables match app/db.py in shape, so the
// same rules and the same reports work on both runtimes.
import { LOG_KEEP, STARTING_BANKROLL } from "./config.js";

// One statement per entry: D1 runs these as a batch, and D1 exec() does not take
// a schema that spans several lines.
export const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, kind TEXT NOT NULL, amount REAL NOT NULL, balance REAL NOT NULL, note TEXT)",
  "CREATE TABLE IF NOT EXISTS bets (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, event_ticker TEXT NOT NULL, market_ticker TEXT NOT NULL, tour TEXT, event_title TEXT, player TEXT, side TEXT NOT NULL, price REAL NOT NULL, contracts REAL NOT NULL, cost REAL NOT NULL, fee REAL NOT NULL DEFAULT 0, model_prob REAL, edge REAL, status TEXT NOT NULL DEFAULT 'open', payout REAL, pnl REAL, settled_at TEXT, UNIQUE(market_ticker, side))",
  "CREATE TABLE IF NOT EXISTS predictions (market_ticker TEXT PRIMARY KEY, event_ticker TEXT NOT NULL, tour TEXT, event_title TEXT, player TEXT, opponent TEXT, side_skill_diff REAL, model_prob REAL, market_price REAL, close_time TEXT, match_time TEXT, updated_at TEXT, outcome INTEGER, resolved_at TEXT)",
  "CREATE TABLE IF NOT EXISTS elo (player_key TEXT NOT NULL, player TEXT NOT NULL, tour TEXT NOT NULL, rating REAL NOT NULL, matches INTEGER NOT NULL DEFAULT 0, updated_at TEXT, PRIMARY KEY (player_key, tour))",
  "CREATE TABLE IF NOT EXISTS elo_surface (player_key TEXT NOT NULL, tour TEXT NOT NULL, surface TEXT NOT NULL, rating REAL NOT NULL, matches INTEGER NOT NULL DEFAULT 0, updated_at TEXT, PRIMARY KEY (player_key, tour, surface))",
  "CREATE TABLE IF NOT EXISTS settled_events (event_ticker TEXT PRIMARY KEY, winner TEXT, loser TEXT, settled_at TEXT)",
  "CREATE TABLE IF NOT EXISTS seed_series (ticker TEXT PRIMARY KEY, ts INTEGER NOT NULL, since TEXT)",
  "CREATE TABLE IF NOT EXISTS snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, cash REAL NOT NULL, equity REAL NOT NULL, open_exposure REAL NOT NULL, realized REAL NOT NULL)",
  "CREATE TABLE IF NOT EXISTS log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_bets_status ON bets(status)",
  "CREATE INDEX IF NOT EXISTS idx_log_id ON log(id DESC)",
  "CREATE TABLE IF NOT EXISTS series_cache (key TEXT PRIMARY KEY, ts INTEGER NOT NULL, body TEXT NOT NULL)",
  // Extra data beyond the Kalshi price.
  "CREATE TABLE IF NOT EXISTS player_surface (player_key TEXT NOT NULL, tour TEXT NOT NULL, surface TEXT NOT NULL, matches INTEGER NOT NULL DEFAULT 0, wins INTEGER NOT NULL DEFAULT 0, updated_at TEXT, PRIMARY KEY (player_key, tour, surface))",
  "CREATE TABLE IF NOT EXISTS player_meta (player_key TEXT NOT NULL, tour TEXT NOT NULL, player TEXT, rank INTEGER, hand TEXT, height INTEGER, age REAL, last_match TEXT, updated_at TEXT, PRIMARY KEY (player_key, tour))",
  "CREATE TABLE IF NOT EXISTS surface_names (name TEXT NOT NULL, tour TEXT NOT NULL, surface TEXT NOT NULL, updated_at TEXT, PRIMARY KEY (name, tour))",
  "CREATE TABLE IF NOT EXISTS player_recent (player_key TEXT NOT NULL, tour TEXT NOT NULL, day TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY (player_key, tour, day))",
  "CREATE TABLE IF NOT EXISTS h2h (a_key TEXT NOT NULL, b_key TEXT NOT NULL, tour TEXT NOT NULL, a_wins INTEGER NOT NULL DEFAULT 0, b_wins INTEGER NOT NULL DEFAULT 0, updated_at TEXT, PRIMARY KEY (a_key, b_key, tour))",
  "CREATE TABLE IF NOT EXISTS player_news (player_key TEXT NOT NULL, tour TEXT NOT NULL, kind TEXT NOT NULL, headline TEXT NOT NULL, link TEXT, ts TEXT NOT NULL, PRIMARY KEY (player_key, tour, headline))",
  "CREATE TABLE IF NOT EXISTS market_ticks (market_ticker TEXT PRIMARY KEY, mid REAL, volume REAL, updated_at TEXT, anchor_mid REAL, anchor_ts TEXT)",
];

let schemaReady = false;

export const round = (value, digits = 4) => Math.round(value * 10 ** digits) / 10 ** digits;

export function nowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export const sql = (env, text, args = []) => env.DB.prepare(text).bind(...args);

export async function all(env, text, args = []) {
  const result = await sql(env, text, args).all();
  return result.results || [];
}

export async function one(env, text, args = []) {
  return await sql(env, text, args).first();
}

export async function run(env, text, args = []) {
  return await sql(env, text, args).run();
}

export async function ensureSchema(env) {
  if (!env || !env.DB || schemaReady) return;
  const statements = SCHEMA.map((text) => env.DB.prepare(text));
  statements.push(env.DB.prepare("INSERT OR IGNORE INTO settings(key, value) VALUES ('paused', '0')"));
  await env.DB.batch(statements);
  for (const ddl of [
    "ALTER TABLE seed_series ADD COLUMN cursor TEXT",
    "ALTER TABLE bets ADD COLUMN strategy TEXT DEFAULT 'model'",
    "ALTER TABLE bets ADD COLUMN arb_group TEXT",
    "ALTER TABLE bets ADD COLUMN surface TEXT DEFAULT 'Hard'",
    "ALTER TABLE predictions ADD COLUMN match_time TEXT",
    "ALTER TABLE market_ticks ADD COLUMN anchor_mid REAL",
    "ALTER TABLE market_ticks ADD COLUMN anchor_ts TEXT",
  ]) {
    try {
      await env.DB.prepare(ddl).run();
    } catch {
      // The column is already there.
    }
  }
  try {
    const tbl = await one(env, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bets'");
    if (tbl && tbl.sql && tbl.sql.includes("market_ticker TEXT NOT NULL UNIQUE")) {
      await env.DB.batch([
        env.DB.prepare("ALTER TABLE bets RENAME TO bets_old"),
        env.DB.prepare(SCHEMA[2]),
        env.DB.prepare("ALTER TABLE bets ADD COLUMN strategy TEXT DEFAULT 'model'"),
        env.DB.prepare("ALTER TABLE bets ADD COLUMN arb_group TEXT"),
        env.DB.prepare(
          "INSERT INTO bets(id, created_at, event_ticker, market_ticker, tour, event_title, player, side, price, contracts, cost, fee, model_prob, edge, status, payout, pnl, settled_at, strategy, arb_group) SELECT id, created_at, event_ticker, market_ticker, tour, event_title, player, side, price, contracts, cost, fee, model_prob, edge, status, payout, pnl, settled_at, COALESCE(strategy, 'model'), arb_group FROM bets_old"
        ),
        env.DB.prepare("DROP TABLE bets_old"),
      ]);
    }
  } catch {
    // Migration already applied or unsupported.
  }
  schemaReady = true;
}

export async function getSetting(env, key, fallback = "") {
  const row = await one(env, "SELECT value FROM settings WHERE key = ?", [key]);
  return row ? row.value : fallback;
}

export async function setSetting(env, key, value) {
  await run(
    env,
    "INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [key, String(value)]
  );
}

export async function log(env, level, message, stamp) {
  await run(env, "INSERT INTO log(ts, level, message) VALUES (?, ?, ?)", [stamp, level, String(message).slice(0, 2000)]);
  await run(env, "DELETE FROM log WHERE id NOT IN (SELECT id FROM log ORDER BY id DESC LIMIT ?)", [LOG_KEEP]);
}

export async function cashBalance(env) {
  const row = await one(env, "SELECT balance FROM ledger ORDER BY ts DESC, id DESC LIMIT 1");
  return row ? Number(row.balance) : STARTING_BANKROLL;
}

export async function realizedPnl(env) {
  const row = await one(env, "SELECT COALESCE(SUM(pnl), 0) AS s FROM bets WHERE status IN ('settled', 'sold')");
  return row ? Number(row.s) : 0;
}
