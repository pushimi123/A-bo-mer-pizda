// Local test of the Worker + D1 engine against the real Kalshi API.
// node:sqlite stands in for D1 so the SQL is the same SQL.
import { DatabaseSync } from "node:sqlite";
import { rmSync } from "node:fs";
import worker from "./worker.js";
import { BOT_POLL_SECONDS, PREDICT_SECONDS } from "./config.js";
import { surfaceFor } from "./context.js";
import { findArbitrageOpportunities, findHedgeOpportunities, marketMomentum } from "./arbitrage.js";
import { liveMatchPricing } from "./live_scores.js";
import { quote, skillFromFutures, tierK } from "./pricing.js";
import { evaluate } from "./model.js";
import { skillAdjustment } from "./signals.js";
import { exitDecision } from "./trading.js";
import {
  BETS_HEADERS,
  MATCHES_HEADERS,
  computeSheetAnalytics,
  filterSheetRows,
  parseBetsRows,
  parseMatchesRows,
  parseSpreadsheetId,
  planBotArchiveSync,
} from "./public/sheets-analytics.js";

const DB_FILE = "/tmp/site-engine-test.db";
try {
  rmSync(DB_FILE);
} catch {}

class Stmt {
  constructor(db, sql, args = []) {
    this.db = db;
    this.sql = sql;
    this.args = args;
  }
  bind(...args) {
    return new Stmt(this.db, this.sql, args);
  }
  async all() {
    const rows = this.db.prepare(this.sql).all(...this.args);
    return { results: rows.map((row) => ({ ...row })), success: true, meta: {} };
  }
  async first() {
    const row = this.db.prepare(this.sql).get(...this.args);
    return row ? { ...row } : null;
  }
  async run() {
    const info = this.db.prepare(this.sql).run(...this.args);
    return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }
}

class D1 {
  constructor() {
    this.db = new DatabaseSync(DB_FILE);
  }
  prepare(sql) {
    return new Stmt(this.db, sql);
  }
  async exec(text) {
    this.db.exec(text);
    return { count: 0, duration: 0 };
  }
  async batch(statements) {
    const out = [];
    for (const statement of statements) out.push(await statement.run());
    return out;
  }
}

const env = { DB: new D1(), FEED_CACHE_MS: 0, ASSETS: { fetch: async () => new Response("asset", { status: 200 }) } };
const base = "https://kalshi-tennis-board.test";
const get = async (path, init) => worker.fetch(new Request(base + path, init), env);

const problems = [];
const check = (label, ok, detail = "") => {
  if (!ok) problems.push(`${label}${detail ? `: ${detail}` : ""}`);
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
};

// ---------------------------------------------------------------- unit checks
const synthetic = {
  status: "active",
  close_time: new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
  volume: 50,
  ask: 45,
  no_ask: 58,
  mid: 46,
};
const bet = evaluate(synthetic, 0.56, 20);
check("evaluate makes a YES bet when the model beats the ask realistically", Boolean(bet) && bet.side === "yes" && bet.edge >= 0.045 && bet.edge <= 0.16, JSON.stringify(bet));
check("evaluate sizes the bet under the 9.0% cap", Boolean(bet) && bet.cost + bet.fee <= 20 * 0.09 + 0.05, bet ? `${bet.cost + bet.fee}` : "none");
check("evaluate rejects pre-match bet when independent Elo does not confirm", evaluate({ ...synthetic, elo_prob: 0.44 }, 0.56, 20) === null);
check("evaluate rejects thin pre-match volume (<25 contracts)", evaluate({ ...synthetic, volume: 12 }, 0.56, 20) === null);
check("evaluate rejects pre-match longshot underdogs (<45c)", evaluate({ ...synthetic, ask: 43, no_ask: 59, mid: 43 }, 0.52, 20) === null);
check("evaluate rejects insane pre-match model edges (>16%)", evaluate(synthetic, 0.75, 20) === null);
check("evaluate rejects a low pre-match edge (<4.5%)", evaluate({ ...synthetic, ask: 50, no_ask: 52, mid: 50 }, 0.54, 20) === null);
check("evaluate rejects when fee erodes edge below threshold", evaluate({ ...synthetic, ask: 65 }, 0.7, 20) === null);
check("evaluate rejects wide pre-match bid-ask spreads (>6c)", evaluate({ ...synthetic, bid: 38, ask: 45, no_ask: 62 }, 0.56, 20) === null);
check("tierK scales K-factor down for Challenger and ITF", tierK("KXITFMATCH") < tierK("KXATPCHALLENGERMATCH") && tierK("KXATPCHALLENGERMATCH") < tierK("KXATPMATCH"));
const closed = evaluate({ ...synthetic, close_time: new Date(Date.now() + 15 * 60 * 1000).toISOString() }, 0.56, 20);
check("evaluate rejects a market that closes in under 30m", closed === null);
const preMatch1h = evaluate({ ...synthetic, close_time: new Date(Date.now() + 60 * 60 * 1000).toISOString() }, 0.56, 20);
check("evaluate allows pre-match bets 1h before close", Boolean(preMatch1h));
const livePlay = evaluate({ ...synthetic, match_state: "in", close_time: new Date(Date.now() + 15 * 60 * 1000).toISOString() }, 0.7, 20);
check("evaluate allows live in-play bets even under 30m to close", Boolean(livePlay) && livePlay.strategy === "live");
const walkoverBlocked = evaluate({ ...synthetic, walkover: true }, 0.56, 20);
check("evaluate blocks directional bets on walkover-flagged matches", walkoverBlocked === null);
const thinLock = evaluate({ ...synthetic, ask: 93, no_ask: 9 }, 0.96, 20);
check("evaluate rejects thin sure-lock bets (<3% net edge)", thinLock === null, JSON.stringify(thinLock));
const sureLock = evaluate({ ...synthetic, ask: 91, no_ask: 11 }, 0.96, 20);
check("evaluate captures high-probability sure-lock bets up to 97c when edge >= 3%", Boolean(sureLock) && sureLock.strategy === "lock", JSON.stringify(sureLock));
const latencyArb = evaluate({ ...synthetic, ask: 90, no_ask: 12, match_state: "post" }, 0.995, 20);
check("evaluate allows post-match latency arb up to 97c", Boolean(latencyArb) && latencyArb.strategy === "latency");

// Live score, walkover, and retirement pricing checks
const liveComp = {
  state: "in",
  isLive: true,
  isFinal: false,
  isWalkover: false,
  isRetired: false,
  bestOf: 3,
  detail: "2nd Set",
  competitors: [
    { name: "Player One", winner: false, setsWon: 1, currentGames: 4, linescores: [6, 4] },
    { name: "Player Two", winner: false, setsWon: 0, currentGames: 2, linescores: [3, 2] },
  ],
};
const liveP1 = liveMatchPricing(0.5, liveComp, "Player One");
const liveP2 = liveMatchPricing(0.5, liveComp, "Player Two");
check("liveMatchPricing lifts leader win prob above pre-match", liveP1.prob > 0.8 && Math.abs(liveP1.prob + liveP2.prob - 1) < 0.001, `${liveP1.prob} + ${liveP2.prob}`);
const retComp = { ...liveComp, state: "post", isLive: false, isFinal: true, isRetired: true, competitors: [{ ...liveComp.competitors[0], winner: true }, { ...liveComp.competitors[1], winner: false }] };
check("retired match assigns 99.5% to official winner", liveMatchPricing(0.5, retComp, "Player One").prob === 0.995);
const woComp = { ...liveComp, state: "post", isLive: false, isFinal: true, isWalkover: true };
check("walkover preserves pre-match prob and flags walkover", liveMatchPricing(0.55, woComp, "Player One").walkover === true && liveMatchPricing(0.55, woComp, "Player One").prob === 0.55);

// Structural arbitrage & momentum & stats checks
const arbGroups = new Map([
  ["EV-ARB", [
    { ticker: "M-A", event_ticker: "EV-ARB", player: "Player One", tour: "ATP", status: "active", ask: 42, no_ask: 60 },
    { ticker: "M-B", event_ticker: "EV-ARB", player: "Player Two", tour: "ATP", status: "active", ask: 46, no_ask: 56 },
  ]],
]);
const arbs = findArbitrageOpportunities(arbGroups, 20, 20);
check("findArbitrageOpportunities detects cross-market dual_yes arb", arbs.length === 1 && arbs[0].kind === "dual_yes" && arbs[0].profit > 0, JSON.stringify(arbs[0]));
const sameArbGroups = new Map([
  ["EV-SAME", [{ ticker: "M-SAME", event_ticker: "EV-SAME", player: "Player One", tour: "ATP", status: "active", ask: 46, no_ask: 48 }]],
]);
const sameArbs = findArbitrageOpportunities(sameArbGroups, 20, 20);
check("findArbitrageOpportunities detects same-ticker YES+NO arb", sameArbs.length === 1 && sameArbs[0].kind === "same_yes_no" && sameArbs[0].profit > 0, JSON.stringify(sameArbs[0]));
const tinyArbs = findArbitrageOpportunities(
  new Map([["EV-TINY", [{ ticker: "M-TINY", event_ticker: "EV-TINY", player: "Player One", tour: "ATP", status: "active", ask: 47, no_ask: 48 }]]]),
  20,
  20
);
check("findArbitrageOpportunities rejects fee-eroded 1-cent arbs (<2% ROI)", tinyArbs.length === 0, JSON.stringify(tinyArbs));
const hedgeGroups = new Map([
  ["EV-HEDGE", [
    { ticker: "M-H1", event_ticker: "EV-HEDGE", player: "Player One", tour: "ATP", status: "active", ask: 55, no_ask: 46 },
    { ticker: "M-H2", event_ticker: "EV-HEDGE", player: "Player Two", tour: "ATP", status: "active", ask: 48, no_ask: 55 },
  ]],
]);
const hedges = findHedgeOpportunities(
  [{ id: 1, event_ticker: "EV-HEDGE", market_ticker: "M-H1", side: "yes", contracts: 2, cost: 0.8, fee: 0.04, strategy: "model" }],
  hedgeGroups,
  20
);
check("findHedgeOpportunities locks guaranteed profit on existing open bets", hedges.length > 0 && hedges[0].profit > 0, JSON.stringify(hedges[0]));
const mom = marketMomentum({ mid: 58, prev_price: 50, bid_size: 120, ask_size: 20 }, { mid: 52 });
check("marketMomentum scores positive steam + deep bid imbalance", mom.adjust > 0 && mom.priceDelta === 6, JSON.stringify(mom));
const thinMom = marketMomentum({ mid: 58, bid: 50, ask: 59, bid_size: 20, ask_size: 5 }, { mid: 52 });
check("marketMomentum zeroes out thin/wide-spread books", thinMom.adjust === 0 && thinMom.imbalance === 0, JSON.stringify(thinMom));
const sig = skillAdjustment({ rank: 12, form: "WWWLW", fatigue: 2, injury: false }, null, { rank: 65 });
check("skillAdjustment includes rank and form statistics", sig.signals.includes("rank") && sig.signals.includes("form") && sig.adjust > 0, JSON.stringify(sig));

const skills = skillFromFutures([
  { player: "A", tour: "ATP", event_title: "T", mid: 30 },
  { player: "B", tour: "ATP", event_title: "T", mid: 20 },
  { player: "C", tour: "ATP", event_title: "T", mid: 10 },
]);
check(
  "futures strength is centered around zero",
  Math.abs([...skills.skills.values()].reduce((s, v) => s + v, 0)) < 1e-9,
  `${[...skills.skills.values()]}`
);

// ------------------------------------------------------------- exit checks
const position = { side: "yes", price: 0.3, contracts: 10, cost: 3, fee: 0 };
const sold = exitDecision(position, { bid: 60, ask: 62 }, 0.62);
check(
  "take profit sells when the edge has gone",
  sold.sell === true && sold.reason === "take profit" && sold.ret > 0.9,
  JSON.stringify(sold)
);
const kept = exitDecision(position, { bid: 60, ask: 62 }, 0.78);
check("a bet with 5c or more of edge is held, not sold", kept.sell === false && kept.edgeNow >= 0.05, JSON.stringify(kept));
const preMatchDipHeld = exitDecision(position, { bid: 9, ask: 11 }, 0.08);
check(
  "pre-match dip is held to settlement instead of churning bid-ask fees",
  preMatchDipHeld.sell === false && preMatchDipHeld.ret <= -0.65,
  JSON.stringify(preMatchDipHeld)
);
const oneContractLiveHeld = exitDecision(
  { side: "yes", price: 0.5, contracts: 1, cost: 0.5, fee: 0.02 },
  { bid: 10, ask: 12, match_state: "in" },
  0.08
);
check(
  "single-contract live bet skips stop-loss exit fee drag",
  oneContractLiveHeld.sell === false && oneContractLiveHeld.ret <= -0.65,
  JSON.stringify(oneContractLiveHeld)
);
const liveCollapseStop = exitDecision(position, { bid: 9, ask: 11, match_state: "in" }, 0.09);
check(
  "multi-contract in-play collapse (-70%) stops out when edge breaks",
  liveCollapseStop.sell === true && liveCollapseStop.reason === "stop loss",
  JSON.stringify(liveCollapseStop)
);
const liveValueHeld = exitDecision(position, { bid: 10, ask: 12, match_state: "in" }, 0.25);
check(
  "multi-contract in-play dip is held while edge remains",
  liveValueHeld.sell === false && liveValueHeld.edgeNow >= 0.02,
  JSON.stringify(liveValueHeld)
);
const wideSpreadHold = exitDecision(position, { bid: 8, ask: 60, mid: 34, match_state: "in" }, 0.05);
check(
  "stop loss skips illiquid wide-spread bid drops when mid is healthy",
  wideSpreadHold.sell === false,
  JSON.stringify(wideSpreadHold)
);
const noSide = exitDecision({ side: "no", price: 0.4, contracts: 5, cost: 2, fee: 0 }, { bid: 55, ask: 60 }, 0.25);
check("a NO position exits at the NO bid", noSide.cents === 40, String(noSide.cents));
check("15-second refresh cadence is active", BOT_POLL_SECONDS === 15 && PREDICT_SECONDS <= 15);
check(
  "tournament surface detection covers Challenger/ITF stops",
  surfaceFor("2026 ATP Challenger Blumenau") === "Clay" && surfaceFor("2026 WTA Challenger Limoges") === "Hard"
);
const oneSidedSig = skillAdjustment({ rank: 85, rest_days: 60, surface: "Hard", height: 195 }, null, { height: 180 });
check(
  "skillAdjustment captures one-sided rank, rest layoff, and fast-surface height",
  oneSidedSig.signals.includes("rank") && oneSidedSig.signals.includes("rest") && oneSidedSig.signals.includes("serve"),
  JSON.stringify(oneSidedSig)
);
const clinchComp = {
  ...liveComp,
  competitors: [
    { name: "Player One", winner: false, setsWon: 0, currentGames: 5, linescores: [5] },
    { name: "Player Two", winner: false, setsWon: 0, currentGames: 2, linescores: [2] },
  ],
};
const earlyComp = {
  ...liveComp,
  competitors: [
    { name: "Player One", winner: false, setsWon: 0, currentGames: 2, linescores: [2] },
    { name: "Player Two", winner: false, setsWon: 0, currentGames: 0, linescores: [0] },
  ],
};
check(
  "live set DP weights 5-2 set clinch higher than 2-0",
  liveMatchPricing(0.5, clinchComp, "Player One").prob > liveMatchPricing(0.5, earlyComp, "Player One").prob
);

// --------------------------------------------------------------- live checks
// Warm a few real cycles first: the engine seeds Elo from settled results before
// it can price a match, a few series per step.
const forceCycle = async () => {
  try {
    env.DB.db.prepare("UPDATE settings SET value = '0' WHERE key = 'last_cycle_ts'").run();
  } catch {}
  return (await get("/api/live")).json();
};
for (let i = 0; i < 4; i += 1) await forceCycle();

const liveRes = await get("/api/live");
const live = await liveRes.json();
check("/api/live answers 200", liveRes.status === 200, String(liveRes.status));
check("/api/live reports no fatal error", !live.error, live.error || "");
console.log(
  `live counts: ${live.counts.match_markets} markets, ${live.counts.match_events} matches, ` +
    `${live.counts.series_total} series, ${live.counts.series_fresh} fresh, ${live.counts.futures_markets} futures, ` +
    `${live.counts.rated_players} rated players`
);
if (live.errors && live.errors.length) console.log("live errors:", live.errors.slice(0, 3));
const priced = (live.matches || []).filter((row) => row.model_prob !== null);
check("the live feed prices match markets with the engine model", priced.length > 0, `${priced.length} priced`);
check(
  "every priced row carries a probability between 0 and 1",
  priced.every((row) => row.model_prob > 0 && row.model_prob < 1 && row.ticker),
  ""
);
const sample = priced[0];
if (sample) {
  console.log(
    `sample: ${sample.event_title} | ${sample.player} bid ${sample.bid} ask ${sample.ask} mid ${sample.mid} model ${(sample.model_prob * 100).toFixed(1)}%`
  );
  const mirrored = (live.matches || []).filter(
    (row) => row.event_ticker === sample.event_ticker && row.player !== sample.player
  );
  if (mirrored.length) {
    check(
      "the two sides of one match add up to 100%",
      Math.abs(sample.model_prob + mirrored[0].model_prob - 1) < 0.002,
      `${sample.model_prob} + ${mirrored[0].model_prob}`
    );
  }
  const fromRaw = quote({
    ticker: sample.ticker,
    yes_bid_dollars: sample.bid === null ? null : String(sample.bid / 100),
    yes_ask_dollars: sample.ask === null ? null : String(sample.ask / 100),
    status: sample.status,
    close_time: sample.close_time,
  });
  check("quote() returns the same mid as the feed", fromRaw.mid === sample.mid, `${fromRaw.mid} vs ${sample.mid}`);
}

const stateRes = await get("/api/state");
const state = await stateRes.json();
check("/api/state answers 200", stateRes.status === 200, String(stateRes.status));
check("/api/state has a bankroll", Boolean(state.bankroll) && typeof state.bankroll.equity === "number", JSON.stringify(state.bankroll));
check(
  "the dashboard counts equal the live feed counts",
  state.bot.open_markets === live.counts.match_markets && state.bot.open_events === live.counts.match_events,
  `${state.bot.open_markets}/${state.bot.open_events} vs ${live.counts.match_markets}/${live.counts.match_events}`
);
check(
  "equity equals cash plus open bet value",
  Math.abs(state.bankroll.equity - (state.bankroll.cash + state.bankroll.exposure + state.bankroll.unrealized)) < 0.02,
  `${state.bankroll.equity} vs ${state.bankroll.cash} + ${state.bankroll.exposure} + ${state.bankroll.unrealized}`
);
check("the model priced markets into the prediction table", state.learning.tracked_markets > 0, String(state.learning.tracked_markets));
check(
  "the dashboard shows how much of the feed is priced",
  state.bot.priced_markets > 0 &&
    state.bot.priced_markets + state.bot.unrated_markets + state.bot.doubles_markets === state.bot.open_markets &&
    state.bot.coverage > 0 &&
    state.bot.coverage <= 1,
  `${state.bot.priced_markets} priced + ${state.bot.unrated_markets} unrated + ${state.bot.doubles_markets} doubles = ${state.bot.open_markets} (${state.bot.coverage})`
);
check(
  "the dashboard shows the Elo seed progress",
  state.bot.seed_total > 0 && state.bot.seed_done >= 0,
  `${state.bot.seed_done} of ${state.bot.seed_total} series`
);
check("the dashboard watchlist shows priced markets", state.watchlist.length > 0, `${state.watchlist.length} rows`);
check(
  "every open bet respects the edge and favorite/live rules",
  state.open_bets.every((bet) => {
    const isModel = bet.strategy === "model";
    const minReq =
      bet.strategy === "arb"
        ? 0.02
        : bet.strategy === "latency"
          ? 0.01
          : bet.strategy === "lock"
            ? bet.price >= 0.8
              ? 0.03
              : 0.045
            : bet.strategy === "live"
              ? 0.025
              : 0.045;
    const minP = isModel ? 0.45 : 0.04;
    const maxEdgeOk = isModel ? bet.edge <= 0.16 : true;
    const liveRow = (live.matches || []).find((m) => m.ticker === bet.market_ticker);
    const markOk =
      !liveRow ||
      liveRow.mid === null ||
      Math.abs(bet.mark - (bet.side === "yes" ? liveRow.mid : 100 - liveRow.mid)) < 0.2;
    return bet.edge >= minReq && maxEdgeOk && bet.price >= minP && bet.price <= 0.97 && markOk;
  }),
  JSON.stringify(state.open_bets.map((bet) => ({ strategy: bet.strategy, side: bet.side, mark: bet.mark, edge: bet.edge, price: bet.price })))
);
check("state params expose kelly_fraction", typeof state.params.kelly_fraction === "number" && state.params.kelly_fraction > 0);
check("no more than 30 open bets", state.bankroll.open_bets <= 30, String(state.bankroll.open_bets));
check("pre-match open bets capped at 6 to concentrate stake and reserve slots", state.open_bets.filter((b) => b.strategy === "model").length <= 6, String(state.open_bets.filter((b) => b.strategy === "model").length));
const directionalBets = state.open_bets.filter((bet) => bet.strategy !== "arb");
check(
  "at most one directional bet per match",
  new Set(directionalBets.map((bet) => bet.event_ticker)).size === directionalBets.length,
  JSON.stringify(directionalBets.map((bet) => bet.event_ticker))
);
const pricedWatch = state.watchlist[0];
if (pricedWatch) {
  const row = (live.matches || []).find((match) => match.ticker === pricedWatch.market_ticker);
  check(
    "the model price in the dashboard equals the live feed price",
    row && Math.abs(row.model_prob - pricedWatch.model_prob) < 0.10,
    row ? `${row.model_prob} vs ${pricedWatch.model_prob}` : "market left the feed"
  );
}
check("the dashboard has an equity curve", state.equity_curve.length > 0, String(state.equity_curve.length));
console.log(
  `state: equity $${state.bankroll.equity} cash $${state.bankroll.cash} tracked ${state.learning.tracked_markets} beta ${state.learning.beta}`
);
if (state.bot.last_error) console.log("bot last_error:", state.bot.last_error);

const apiRoot = await get("/api");
const apiRootBody = await apiRoot.json();
check("/api answers 200 JSON with endpoints", apiRoot.status === 200 && Array.isArray(apiRootBody.endpoints), String(apiRoot.status));
const apiMissing = await get("/api/unknown");
check("unknown /api route returns 404 JSON", apiMissing.status === 404, String(apiMissing.status));

const health = await (await get("/api/health")).json();
check("/api/health reports a fresh cycle", health.ok === true, JSON.stringify(health));

const tickRes = await get("/api/tick");
const tick = await tickRes.json();
check(
  "/api/tick runs a step for an external pinger",
  tickRes.status === 200 && typeof tick.match_markets === "number" && typeof tick.priced_markets === "number",
  JSON.stringify(tick).slice(0, 160)
);

const csv = await get("/api/export/predictions.csv");
const text = await csv.text();
check("the predictions CSV downloads", csv.status === 200 && text.split("\n").length > 1, `${text.split("\n").length} lines`);

const archiveRes = await get("/api/export/archive.json");
const archiveJson = await archiveRes.json();
check(
  "the full portfolio archive JSON downloads",
  archiveRes.status === 200 && Array.isArray(archiveJson.bets) && Array.isArray(archiveJson.predictions),
  String(archiveRes.status)
);

const seededRow = env.DB.db.prepare("SELECT COUNT(*) AS n FROM settled_events").get();
check("seeded matches are recorded in settled_events", Number(seededRow.n) > 0, `${seededRow.n} settled events`);

const syncExportRes = await get("/api/sync/export");
const syncExport = await syncExportRes.json();
check("/api/sync/export returns portfolio arrays", syncExportRes.status === 200 && Array.isArray(syncExport.bets) && Array.isArray(syncExport.ledger));
check(
  "/api/sync/export includes open bet value in summary.equity",
  typeof syncExport.summary?.equity === "number" && syncExport.summary.equity >= syncExport.summary.cash,
  JSON.stringify(syncExport.summary)
);

const restoreSample = {
  bets: [
    {
      bet_id: "TEST_SYNC_TICKER__yes",
      created_at: "2026-12-14T12:00:00Z",
      event_ticker: "EV-SYNC-TEST",
      market_ticker: "TEST-SYNC-TICKER",
      tour: "ATP",
      event_title: "Sync Test Match",
      player: "Sync Player",
      side: "yes",
      price: 0.5,
      contracts: 2,
      cost: 1.0,
      fee: 0.04,
      model_prob: 0.6,
      edge: 0.08,
      status: "settled",
      payout: 2.0,
      pnl: 0.96,
      settled_at: "2026-12-14T14:00:00Z",
      strategy: "model",
    },
  ],
  ledger: [
    { ts: "2026-12-14T12:00:00Z", kind: "bet", amount: -1.04, balance: 18.96, note: "Sync test bet" },
    { ts: "2026-12-14T14:00:00Z", kind: "settle", amount: 2.0, balance: 20.96, note: "Sync test settle" },
  ],
  snapshots: [
    { ts: "2026-12-14T14:05:00Z", cash: 20.96, equity: 20.96, open_exposure: 0, realized: 0.96 },
  ],
  predictions: [],
};
const restoreRes1 = await get("/api/sync/restore", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(restoreSample),
});
const restore1 = await restoreRes1.json();
const restoreRes2 = await get("/api/sync/restore", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(restoreSample),
});
const restore2 = await restoreRes2.json();
check(
  "/api/sync/restore merges cloud state idempotently without duplicating",
  restoreRes1.status === 200 && restore1.bets_added === 1 && restore2.bets_added === 0 && restore2.snapshots_added === 0,
  `${JSON.stringify(restore1)} / ${JSON.stringify(restore2)}`
);

const firestoreSample = {
  bets: [
    {
      betId: "TEST_CLOUD_TICKER__no",
      createdAtStr: "2026-12-14T13:00:00Z",
      eventTicker: "EV-CLOUD-TEST",
      marketTicker: "TEST-CLOUD-TICKER",
      tour: "WTA",
      eventTitle: "Cloud Sync Match",
      player: "Cloud Player",
      side: "no",
      price: 0.4,
      contracts: 2,
      cost: 0.8,
      fee: 0.04,
      modelProb: 0.55,
      edge: 0.13,
      status: "settled",
      payout: 2.0,
      pnl: 1.16,
      settledAtStr: "2026-12-14T15:00:00Z",
      strategy: "model",
    },
  ],
  ledger: [
    { tsStr: "2026-12-14T13:00:00Z", kind: "bet", amount: -0.84, balance: 20.12, note: "Cloud bet" },
    { tsStr: "2026-12-14T15:00:00Z", kind: "settle", amount: 2.0, balance: 22.12, note: "Cloud settle" },
  ],
  snapshots: [{ tsStr: "2026-12-14T15:05:00Z", cash: 22.12, equity: 22.12, openExposure: 0, realized: 2.12 }],
  predictions: [],
};
const fsRes1 = await get("/api/sync/restore", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(firestoreSample),
});
const fs1 = await fsRes1.json();
const fsRes2 = await get("/api/sync/restore", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(firestoreSample),
});
const fs2 = await fsRes2.json();
check(
  "/api/sync/restore restores camelCase Firestore documents idempotently",
  fsRes1.status === 200 && fs1.bets_added === 1 && fs1.snapshots_added === 1 && fs2.bets_added === 0,
  `${JSON.stringify(fs1)} / ${JSON.stringify(fs2)}`
);

const surfRes = await get("/api/performance/surface");
const surfJson = await surfRes.json();
check("/api/performance/surface returns points and summary", surfRes.status === 200 && Array.isArray(surfJson.points) && surfJson.summary);

const board = await get("/board.html");
check("board.html is served from the assets", board.status === 200, String(board.status));

// Google Sheets analytics, filtering, parsing, and archive diff tests
check(
  "parseSpreadsheetId extracts ID from full Google Sheets URL and raw ID",
  parseSpreadsheetId("https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit#gid=0") ===
    "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms" &&
    parseSpreadsheetId("1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms") === "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms"
);
const parsedBets = parseBetsRows([
  BETS_HEADERS,
  ["B1", "2026-12-01", "ATP Roland Garros", "Clay", "ATP", "Alcaraz vs Sinner", "Alcaraz", "YES", "0.50", "4", "2.04", "0.04", "0.60", "0.08", "won", "4.00", "1.96", "96.1%", "model"],
  ["B2", "2026-12-02", "ATP Wimbledon", "Grass", "ATP", "Djokovic vs Fritz", "Fritz", "YES", "0.40", "5", "2.04", "0.04", "0.48", "0.06", "lost", "0.00", "-2.04", "-100%", "model"],
  ["B3", "2026-12-03", "ATP Roland Garros", "Clay", "ATP", "Ruud vs Tsitsipas", "Ruud", "YES", "0.55", "2", "1.12", "0.02", "", "", "open", "", "", "", "manual"],
]);
const parsedMatches = parseMatchesRows([
  MATCHES_HEADERS,
  ["M1", "2026-12-01", "ATP Roland Garros", "Clay", "ATP", "Alcaraz", "Sinner", "Alcaraz", "6-4, 7-5", "0.60", "50", "settled", ""],
  ["M2", "2026-12-02", "ATP Wimbledon", "Grass", "ATP", "Djokovic", "Fritz", "Djokovic", "6-3, 6-4", "0.60", "60", "settled", ""],
]);
check("parseBetsRows and parseMatchesRows parse all rows accurately", parsedBets.length === 3 && parsedMatches.length === 2);
const clayBets = filterSheetRows(parsedBets, { surface: "Clay", tournament: "All" });
const clayMatches = filterSheetRows(parsedMatches, { surface: "Clay", tournament: "All" });
const clayStats = computeSheetAnalytics(clayBets, clayMatches, { startingBankroll: 20, isFiltered: true });
check(
  "filterSheetRows + computeSheetAnalytics computes Clay P&L, Yield, and ROI accurately",
  clayBets.length === 2 &&
    clayMatches.length === 1 &&
    clayStats.realizedPnl === 1.96 &&
    Math.abs(clayStats.yieldRate - 1.96 / 2.04) < 0.001 &&
    Math.abs(clayStats.overallRoi - 1.96 / 20) < 0.001,
  JSON.stringify(clayStats)
);
const archiveDiff = planBotArchiveSync(
  {
    bets: [
      {
        bet_id: "B1",
        created_at: "2026-12-01T10:00:00Z",
        event_ticker: "M1",
        market_ticker: "M1-ALC",
        tour: "ATP",
        event_title: "ATP Roland Garros: Alcaraz vs Sinner",
        player: "Alcaraz",
        side: "yes",
        price: 0.5,
        contracts: 4,
        cost: 2,
        fee: 0.04,
        status: "settled",
        payout: 4,
        pnl: 1.96,
      },
      {
        bet_id: "B_NEW",
        created_at: "2026-12-04T10:00:00Z",
        event_ticker: "M_NEW",
        market_ticker: "M_NEW-A",
        tour: "WTA",
        event_title: "WTA Rome: Swiatek vs Gauff",
        player: "Swiatek",
        side: "yes",
        price: 0.6,
        contracts: 2,
        cost: 1.2,
        fee: 0.02,
        status: "open",
      },
    ],
    predictions: [],
  },
  [
    {
      ticker: "M_NEW-A",
      event_ticker: "M_NEW",
      tour: "WTA",
      event_title: "WTA Rome: Swiatek vs Gauff",
      tournament: "WTA Rome",
      surface: "Clay",
      player: "Swiatek",
      opponent: "Gauff",
      model_prob: 0.68,
      mid: 60,
      match_state: "pre",
    },
  ],
  parsedBets,
  parsedMatches
);
check(
  "planBotArchiveSync deduplicates existing rows and queues only new matches/bets",
  archiveDiff.betsToAppend.length === 1 && archiveDiff.matchesToAppend.length === 1,
  JSON.stringify({ bets: archiveDiff.betsToAppend.length, matches: archiveDiff.matchesToAppend.length })
);

console.log(problems.length ? `\n${problems.length} FAILED` : "\nALL CHECKS PASSED");
process.exit(problems.length ? 1 : 0);
