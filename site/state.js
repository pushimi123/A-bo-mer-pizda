// Dashboard state, CSV export and health, all read from D1.
import {
  BOT_POLL_SECONDS,
  BETA_DEFAULT,
  HOLD_EDGE,
  KALSHI_ENV,
  KELLY_FRACTION,
  LIVE_CASH_RESERVE_FRACTION,
  MAX_OPEN_BETS,
  MAX_PREMATCH_BETS,
  MAX_PREMATCH_SPREAD_CENTS,
  MAX_PRICE,
  MAX_SPREAD_CENTS,
  MAX_STAKE_FRACTION,
  MIN_ARB_EDGE,
  MIN_ARB_PROFIT,
  MIN_EDGE,
  MIN_ELO_EDGE_CONFIRM,
  MIN_LIVE_EDGE,
  MIN_LOCK_EDGE,
  MIN_MINUTES_TO_CLOSE,
  MIN_PREMATCH_PRICE,
  MIN_PREMATCH_VOLUME,
  MIN_PRICE,
  STARTING_BANKROLL,
  STOP_LOSS_RETURN,
  STOP_LOSS_VALUE_RETURN,
  TAKE_PROFIT_RETURN,
} from "./config.js";
import { all, cashBalance, ensureSchema, log, nowIso, one, realizedPnl, round } from "./db.js";
import { enrichSummary } from "./external.js";

export async function buildState(env, data) {
  if (!env || !env.DB) return { error: "D1 database is not bound" };
  await ensureSchema(env);
  const settings = {};
  for (const row of await all(env, "SELECT key, value FROM settings")) settings[row.key] = row.value;

  const bets = await all(env, "SELECT * FROM bets ORDER BY id DESC");
  const openBets = bets
    .filter((bet) => bet.status === "open")
    .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")) || b.id - a.id);
  const settledBets = bets
    .filter((bet) => bet.status === "settled" || bet.status === "sold")
    .sort(
      (a, b) =>
        String(b.settled_at || b.created_at || "").localeCompare(String(a.settled_at || a.created_at || "")) ||
        b.id - a.id
    )
    .slice(0, 200);
  const marks = new Map((data.matches || []).map((row) => [row.ticker, row.mid]));
  const stored = new Map(
    (await all(env, "SELECT market_ticker, market_price FROM predictions")).map((row) => [
      row.market_ticker,
      row.market_price,
    ])
  );

  const extra = new Map((data.matches || []).map((row) => [row.ticker, row]));
  const openRows = openBets.map((bet) => {
    const price = marks.get(bet.market_ticker) ?? stored.get(bet.market_ticker) ?? bet.price * 100;
    const context = extra.get(bet.market_ticker);
    const share = bet.side === "yes" ? price / 100 : 1 - price / 100;
    const value = Number(bet.contracts) * share;
    const unrealized = round(value - bet.cost - bet.fee, 4);
    return {
      id: bet.id,
      created_at: bet.created_at,
      event_ticker: bet.event_ticker,
      market_ticker: bet.market_ticker,
      tour: bet.tour,
      event_title: bet.event_title,
      player: bet.player,
      side: bet.side,
      price: bet.price,
      contracts: bet.contracts,
      cost: bet.cost,
      fee: bet.fee,
      model_prob: bet.model_prob,
      edge: bet.edge,
      mark: round(share * 100, 1),
      value: round(value, 4),
      unrealized,
      return_pct: bet.cost ? round(unrealized / (bet.cost + bet.fee), 4) : 0,
      strategy: bet.strategy || "model",
      surface: context ? context.surface : null,
      live_score: context ? context.live_score : null,
      walkover: context ? Boolean(context.walkover) : false,
      signals: context ? context.signals || "" : "",
      form: context ? context.form : null,
      fatigue: context ? context.fatigue : null,
    };
  });

  // Priced markets where extra data moved the model, strongest first.
  const contextMarkets = (data.matches || [])
    .filter((row) => row.model_prob !== null && row.model_prob !== undefined && row.signals)
    .sort((a, b) => Math.abs(Number(b.adj) || 0) - Math.abs(Number(a.adj) || 0))
    .slice(0, 12)
    .map((row) => ({
      market_ticker: row.ticker,
      event_title: row.event_title,
      tour: row.tour,
      player: row.player,
      model_prob: row.model_prob,
      mid: row.mid,
      surface: row.surface || null,
      tournament: row.tournament || null,
      signals: row.signals || "",
      form: row.form || null,
      fatigue: Number(row.fatigue) || 0,
      rank: row.rank === null || row.rank === undefined ? null : Number(row.rank),
      injury: Boolean(row.injury),
      walkover: Boolean(row.walkover),
      live_score: row.live_score || null,
      match_state: row.match_state || null,
      momentum: Number(row.momentum) || 0,
      adj: Number(row.adj) || 0,
    }));

  const cash = await cashBalance(env);
  const exposure = round(openRows.reduce((sum, bet) => sum + bet.cost + bet.fee, 0), 4);
  const openValue = round(openRows.reduce((sum, bet) => sum + bet.value, 0), 4);
  const equity = round(cash + openValue, 4);
  const realized = round(await realizedPnl(env), 4);
  const feesRow = await one(env, "SELECT COALESCE(SUM(fee), 0) AS f FROM bets");
  const totalFees = feesRow ? round(Number(feesRow.f), 4) : 0;
  const totals = await one(
    env,
    "SELECT COUNT(*) AS total, SUM(CASE WHEN status IN ('settled', 'sold') THEN 1 ELSE 0 END) AS settled, SUM(CASE WHEN status = 'sold' THEN 1 ELSE 0 END) AS sold, SUM(CASE WHEN status IN ('settled', 'sold') AND payout > cost + fee THEN 1 ELSE 0 END) AS wins FROM bets"
  );
  const settledCount = totals && totals.settled ? Number(totals.settled) : 0;
  const wins = totals && totals.wins ? Number(totals.wins) : 0;
  const soldCount = totals && totals.sold ? Number(totals.sold) : 0;
  const winRate = settledCount ? round(wins / settledCount, 4) : null;

  const calibration = (
    await all(
      env,
      `SELECT MIN(CAST(model_prob * 10 AS INTEGER), 9) AS bucket, COUNT(*) AS n,
              AVG(model_prob) AS predicted, AVG(outcome) AS actual
       FROM predictions WHERE outcome IS NOT NULL AND model_prob IS NOT NULL GROUP BY bucket ORDER BY bucket`
    )
  ).map((row) => ({
    label: `${Number(row.bucket) * 10}-${Number(row.bucket) * 10 + 10}%`,
    n: Number(row.n),
    predicted: round(Number(row.predicted), 4),
    actual: round(Number(row.actual), 4),
  }));

  const brierRow = await one(
    env,
    "SELECT AVG((model_prob - outcome) * (model_prob - outcome)) AS brier, COUNT(*) AS n FROM predictions WHERE outcome IS NOT NULL AND model_prob IS NOT NULL"
  );

  const curve = (await all(env, "SELECT ts, equity FROM snapshots ORDER BY ts DESC, id DESC LIMIT 400")).reverse();

  const watchlist = (
    await all(
      env,
      `SELECT market_ticker, event_title, tour, player, model_prob, market_price, close_time, updated_at
       FROM predictions WHERE outcome IS NULL AND model_prob IS NOT NULL AND market_price IS NOT NULL`
    )
  )
    .map((row) => {
      const live = extra.get(row.market_ticker);
      const modelProb =
        live && live.model_prob !== null && live.model_prob !== undefined
          ? Number(live.model_prob)
          : Number(row.model_prob);
      const marketPrice =
        live && live.mid !== null && live.mid !== undefined ? Number(live.mid) : Number(row.market_price);
      return {
        ...row,
        model_prob: modelProb,
        market_price: marketPrice,
        edge: round(modelProb - marketPrice / 100, 4),
      };
    })
    .sort((a, b) => b.edge - a.edge)
    .slice(0, 40);

  const trackedRow = await one(env, "SELECT COUNT(*) AS n FROM predictions");
  const logs = await all(env, "SELECT ts, level, message FROM log ORDER BY id DESC LIMIT 80");
  const beta = Number(settings.beta || BETA_DEFAULT);
  const enrich = await enrichSummary(env);
  const surfaceKnown = Number(settings.surface_known || 0);
  const signalMarkets = Number(settings.signal_markets || 0);

  return {
    now: nowIso(),
    paper: true,
    paused: settings.paused === "1",
    bot: {
      last_cycle: settings.last_cycle || null,
      cycles: Number(settings.cycles || 0),
      open_markets: Number(settings.open_markets || (data.counts.match_markets || 0)),
      open_events: Number(settings.open_events || (data.counts.match_events || 0)),
      priced_markets: Number(settings.priced_markets || 0),
      unrated_markets: Number(settings.unrated_markets || 0),
      coverage: round(
        Number(settings.priced_markets || 0) /
          Math.max(1, Number(settings.priced_markets || 0) + Number(settings.unrated_markets || 0)),
        4
      ),
      doubles_markets: Number(settings.doubles_markets || 0),
      surface_known: surfaceKnown,
      signal_markets: signalMarkets,
      form_known: Number(settings.form_known || 0),
      live_matches: Number(settings.live_matches || 0),
      walkovers: Number(settings.walkovers || 0),
      seed_done: Number(settings.seed_done || 0),
      seed_total: Number(settings.seed_total || 0),
      series_checked: Number(settings.series_checked || 0),
      rated_players: Number(settings.rated_players || 0),
      beta,
      last_error: settings.last_error || null,
      last_error_ts: settings.last_error_ts || null,
      poll_seconds: BOT_POLL_SECONDS,
      runtime: "Node.js + SQLite",
    },
    bankroll: {
      starting: STARTING_BANKROLL,
      cash: round(cash, 4),
      equity,
      realized,
      unrealized: round(openValue - exposure, 4),
      exposure,
      total_fees: totalFees,
      open_bets: openRows.length,
      total_bets: totals ? Number(totals.total) : 0,
      settled_bets: settledCount,
      sold_bets: soldCount,
      wins,
      win_rate: winRate,
      roi: round((equity - STARTING_BANKROLL) / STARTING_BANKROLL, 4),
    },
    open_bets: openRows,
    context_markets: contextMarkets,
    enrich,
    history: settledBets.map((bet) => ({
      id: bet.id,
      settled_at: bet.settled_at,
      event_title: bet.event_title,
      tour: bet.tour,
      player: bet.player,
      side: bet.side,
      price: bet.price,
      contracts: bet.contracts,
      model_prob: bet.model_prob,
      edge: bet.edge,
      payout: bet.payout,
      pnl: bet.pnl,
      kind: bet.status,
    })),
    watchlist,
    calibration,
    learning: {
      brier: brierRow && brierRow.brier !== null ? round(Number(brierRow.brier), 4) : null,
      samples: brierRow ? Number(brierRow.n) : 0,
      tracked_markets: trackedRow ? Number(trackedRow.n) : 0,
      rated_players: Number(settings.rated_players || 0),
      beta,
    },
    equity_curve: curve.length
      ? curve.map((row) => ({ ts: row.ts, equity: Number(row.equity) }))
      : [{ ts: nowIso(), equity: STARTING_BANKROLL }],
    log: logs,
    params: {
      min_edge: MIN_EDGE,
      min_live_edge: MIN_LIVE_EDGE,
      min_lock_edge: MIN_LOCK_EDGE,
      min_arb_edge: MIN_ARB_EDGE,
      min_arb_profit: MIN_ARB_PROFIT,
      min_price: MIN_PRICE,
      min_prematch_price: MIN_PREMATCH_PRICE,
      max_price: MAX_PRICE,
      kelly_fraction: KELLY_FRACTION,
      max_stake_fraction: MAX_STAKE_FRACTION,
      max_open_bets: MAX_OPEN_BETS,
      max_prematch_bets: MAX_PREMATCH_BETS,
      live_cash_reserve: LIVE_CASH_RESERVE_FRACTION,
      max_spread_cents: MAX_SPREAD_CENTS,
      max_prematch_spread_cents: MAX_PREMATCH_SPREAD_CENTS,
      min_prematch_volume: MIN_PREMATCH_VOLUME,
      min_elo_edge_confirm: MIN_ELO_EDGE_CONFIRM,
      min_minutes_to_close: MIN_MINUTES_TO_CLOSE,
      take_profit_return: TAKE_PROFIT_RETURN,
      stop_loss_return: STOP_LOSS_RETURN,
      stop_loss_value_return: STOP_LOSS_VALUE_RETURN,
      hold_edge: HOLD_EDGE,
    },
    account: null,
    kalshi_env: KALSHI_ENV,
  };
}

export async function setPaused(env, paused) {
  await ensureSchema(env);
  const value = paused ? "1" : "0";
  await env.DB.prepare(
    "INSERT INTO settings(key, value) VALUES ('paused', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  )
    .bind(value)
    .run();
  await log(env, "info", paused ? "Bot paused by user" : "Bot resumed by user", nowIso());
  return paused;
}

export async function exportCsv(env, table) {
  await ensureSchema(env);
  const rows =
    table === "bets"
      ? await all(env, "SELECT * FROM bets ORDER BY id")
      : await all(env, "SELECT * FROM predictions ORDER BY updated_at DESC LIMIT 20000");
  if (!rows.length) return "\n";
  const columns = Object.keys(rows[0]);
  const escape = (value) => {
    const text = value === null || value === undefined ? "" : String(value);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [columns.join(","), ...rows.map((row) => columns.map((column) => escape(row[column])).join(","))].join("\n");
}

export async function health(env) {
  if (!env || !env.DB) return { ok: false, error: "D1 database is not bound" };
  await ensureSchema(env);
  const settings = {};
  for (const row of await all(env, "SELECT key, value FROM settings")) settings[row.key] = row.value;
  const seconds = settings.last_cycle ? (Date.now() - Date.parse(settings.last_cycle)) / 1000 : null;
  return {
    ok: seconds !== null && seconds < 300,
    seed_pending: Number(settings.seed_pending || 0),
    priced_markets: Number(settings.priced_markets || 0),
    unrated_markets: Number(settings.unrated_markets || 0),
    last_cycle: settings.last_cycle || null,
    cycles: Number(settings.cycles || 0),
    seconds_since_cycle: seconds === null ? null : Math.round(seconds),
    last_error: settings.last_error || null,
    paused: settings.paused === "1",
  };
}
