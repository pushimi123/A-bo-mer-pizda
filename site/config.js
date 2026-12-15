// Rules and constants for the paper-bet engine. These match app/config.py.

const envVal = (name) => (typeof process !== "undefined" && process.env ? process.env[name] : undefined);
const envNum = (name, fallback) => {
  const raw = envVal(name);
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
};

export const KALSHI_ENV = (envVal("KALSHI_ENV") || "prod").toLowerCase();
export const STARTING_BANKROLL = envNum("STARTING_BANKROLL", 20.0);

export const MIN_EDGE = envNum("MIN_EDGE", 0.045);
export const MIN_LIVE_EDGE = 0.025;
export const MIN_LOCK_EDGE = 0.03;
export const MAX_PREMATCH_EDGE = 0.16;
export const MIN_PRICE = 0.04;
export const MIN_PREMATCH_PRICE = 0.45;
export const MAX_PRICE = 0.92;
export const KELLY_FRACTION = envNum("KELLY_FRACTION", 0.35);
export const MAX_STAKE_FRACTION = 0.09;
export const MIN_STAKE = envNum("MIN_STAKE", 0.25);
export const MAX_OPEN_BETS = 30;
export const MAX_PREMATCH_BETS = 6;
export const LIVE_CASH_RESERVE_FRACTION = 0.45;
export const MAX_SPREAD_CENTS = 12;
export const MAX_PREMATCH_SPREAD_CENTS = 6;
export const MIN_ARB_EDGE = 0.02;
export const MIN_ARB_PROFIT = 0.02;
export const MAX_ARB_STAKE_FRACTION = 0.08;
export const MIN_MINUTES_TO_CLOSE = 30;
export const MIN_VOLUME_CONTRACTS = 1;
export const MIN_PREMATCH_VOLUME = 25;
export const MIN_ELO_EDGE_CONFIRM = 0.01;

// Exit rules: a paper position is sold before the result only on a severe
// in-play collapse (multi-contract, edge gone) or when well in profit with edge gone.
export const TAKE_PROFIT_RETURN = 0.25; // +25% of the money at risk
export const STOP_LOSS_RETURN = 0.65; // -65% live in-play stop (2+ contracts, edge gone)
export const STOP_LOSS_VALUE_RETURN = 0.65; // alias kept for compatibility
export const HOLD_EDGE = 0.05; // still 5c of edge: hold, do not sell

export const BETA_DEFAULT = 1.0;
export const ELO_K = 24;
export const ELO_K_CHALLENGER = 18;
export const ELO_K_ITF = 14;
export const ELO_START = 1500;
export const ELO_MIN_MATCHES = 5;
export const ELO_BLEND = 0.65;
export const ELO_SURFACE_BLEND = 0.35;

// Extra data beyond the Kalshi price. Each signal moves the player strength by
// a small number of logit units, and every weight is capped.
export const CONTEXT_SURFACE_MIN_MATCHES = 8; // surface record needed before it counts
export const CONTEXT_SURFACE_WEIGHT = 0.5;
export const CONTEXT_SURFACE_CAP = 0.35;
export const CONTEXT_FATIGUE_FREE = 4; // matches in 14 days with no penalty
export const CONTEXT_FATIGUE_PER_MATCH = 0.12;
export const CONTEXT_FATIGUE_CAP = 0.36;
export const CONTEXT_INJURY_PENALTY = 0.35;
export const CONTEXT_INJURY_DAYS = 21;
export const CONTEXT_H2H_MIN = 3;
export const CONTEXT_H2H_WEIGHT = 0.25;
export const CONTEXT_H2H_CAP = 0.2;
export const CONTEXT_RANK_WEIGHT = 0.12;
export const CONTEXT_RANK_CAP = 0.25;
export const CONTEXT_UNRANKED_FALLBACK = 650;
export const CONTEXT_FORM_WEIGHT = 0.35;
export const CONTEXT_FORM_CAP = 0.22;
export const CONTEXT_HEIGHT_WEIGHT = 0.6;
export const CONTEXT_HEIGHT_CAP = 0.08;
export const CONTEXT_RUST_DAYS = 45;
export const CONTEXT_RUST_PENALTY = 0.08;
export const CONTEXT_FATIGUE_DAYS = 14;
export const CONTEXT_FORM_LIMIT = 10;
export const CONTEXT_HISTORY_DAYS = 120; // recent results kept for form and fatigue

// Extra-data refresh. One season file per step, so the Worker call budget holds.
export const ENRICH_CALLS_PER_STEP = 2;
export const ENRICH_MIN_BUDGET = 6;
export const ENRICH_NEWS_TTL = 1800; // seconds between tennis news reads
export const ENRICH_SEASON_TTL = 24 * 3600;
export const ENRICH_NEWS_DAYS = 21;

export const BOT_POLL_SECONDS = 15;
export const CYCLE_SECONDS = 11; // guard allows every 15s tick even after 2-3s API latency
export const PREDICT_SECONDS = 11; // keep stored predictions synchronized every 15s cycle
export const SNAPSHOT_SECONDS = 120;
export const MAX_SETTLE_EVENTS = 6;
export const LOG_KEEP = 200;
// History seed: a few series per step, each with a few pages of settled markets,
// so full pricing coverage arrives in minutes instead of hours.
export const SEED_PAGES = 3; // pages of 1000 settled markets per series
export const SEED_SERIES_PER_STEP = 2;
export const SEED_MIN_BUDGET = 3; // calls that must be left before the seed starts
export const SEED_TTL = 7 * 24 * 3600; // reseed a series once a week
export const MAX_REFRESH_PER_CALL = 12; // active series price refreshes per step
export const TICK_SECONDS = 300; // external pinger period
