// Settlement: read the Kalshi result for a finished event, pay the paper bets
// and record the outcome of every stored prediction.
import { ELO_START, MAX_SETTLE_EVENTS } from "./config.js";
import { surfaceFor, tournamentFromRules } from "./context.js";
import { all, cashBalance, log, one, round, run } from "./db.js";
import { playerKey, playerName, tierK } from "./pricing.js";

async function updateElo(env, eventTicker, markets, stamp) {
  const seen = await one(env, "SELECT 1 AS hit FROM settled_events WHERE event_ticker = ?", [eventTicker]);
  if (seen) return;
  const winners = markets
    .filter((market) => (market.result || "").toLowerCase() === "yes")
    .map(playerName)
    .filter(Boolean);
  const losers = markets
    .filter((market) => (market.result || "").toLowerCase() === "no")
    .map(playerName)
    .filter(Boolean);
  if (winners.length !== 1 || losers.length !== 1) return;
  const tour = eventTicker.startsWith("KXWTA") ? "WTA" : "ATP";
  const k = tierK(eventTicker);
  const rows = await all(env, "SELECT player_key, rating, matches FROM elo WHERE tour = ? AND player_key IN (?, ?)", [
    tour,
    playerKey(winners[0]),
    playerKey(losers[0]),
  ]);
  const byKey = new Map(rows.map((row) => [row.player_key, row]));
  const winnerRow = byKey.get(playerKey(winners[0]));
  const loserRow = byKey.get(playerKey(losers[0]));
  const winnerRating = winnerRow ? Number(winnerRow.rating) : ELO_START;
  const loserRating = loserRow ? Number(loserRow.rating) : ELO_START;
  const expected = 1 / (1 + 10 ** ((loserRating - winnerRating) / 400));
  const write = (name, rating, matches) =>
    run(
      env,
      "INSERT INTO elo(player_key, player, tour, rating, matches, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(player_key, tour) DO UPDATE SET rating = excluded.rating, matches = excluded.matches, updated_at = excluded.updated_at",
      [playerKey(name), name, tour, rating, matches, stamp]
    );
  await write(winners[0], winnerRating + k * (1 - expected), (winnerRow ? Number(winnerRow.matches) : 0) + 1);
  await write(losers[0], loserRating - k * (1 - expected), (loserRow ? Number(loserRow.matches) : 0) + 1);

  const surfaceTable = new Map(
    (await all(env, "SELECT name, surface FROM surface_names")).map((entry) => [entry.name, entry.surface])
  );
  let surface = null;
  for (const market of markets) {
    const tournament = tournamentFromRules(market.rules_primary || market.rules || "");
    const foundSurface = surfaceFor(tournament, surfaceTable);
    if (foundSurface) {
      surface = foundSurface;
      break;
    }
  }
  if (surface) {
    const sRows = await all(
      env,
      "SELECT player_key, rating, matches FROM elo_surface WHERE tour = ? AND surface = ? AND player_key IN (?, ?)",
      [tour, surface, playerKey(winners[0]), playerKey(losers[0])]
    );
    const sByKey = new Map(sRows.map((row) => [row.player_key, row]));
    const wsRow = sByKey.get(playerKey(winners[0]));
    const lsRow = sByKey.get(playerKey(losers[0]));
    const wsRating = wsRow ? Number(wsRow.rating) : ELO_START;
    const lsRating = lsRow ? Number(lsRow.rating) : ELO_START;
    const sExpected = 1 / (1 + 10 ** ((lsRating - wsRating) / 400));
    const writeSurface = (name, rating, matches) =>
      run(
        env,
        "INSERT INTO elo_surface(player_key, tour, surface, rating, matches, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(player_key, tour, surface) DO UPDATE SET rating = excluded.rating, matches = excluded.matches, updated_at = excluded.updated_at",
        [playerKey(name), tour, surface, rating, matches, stamp]
      );
    await writeSurface(winners[0], wsRating + k * (1 - sExpected), (wsRow ? Number(wsRow.matches) : 0) + 1);
    await writeSurface(losers[0], lsRating - k * (1 - sExpected), (lsRow ? Number(lsRow.matches) : 0) + 1);
  }

  await run(env, "INSERT OR REPLACE INTO settled_events(event_ticker, winner, loser, settled_at) VALUES (?, ?, ?, ?)", [
    eventTicker,
    winners[0],
    losers[0],
    stamp,
  ]);
  // Dated result for the fatigue and form signals (one match day per player).
  const day = stamp.slice(0, 10);
  for (const [name, result] of [[winners[0], "W"], [losers[0], "L"]]) {
    await run(
      env,
      "INSERT OR IGNORE INTO player_recent(player_key, tour, day, result) VALUES (?, ?, ?, ?)",
      [playerKey(name), tour, day, result]
    );
  }
  await log(env, "info", `Elo updated: ${winners[0]} beat ${losers[0]} (${tour}${surface ? ` · ${surface}` : ""})`, stamp);
}

const settleCheckCooldown = new Map();
const UNRESOLVED_COOLDOWN_SEC = 300;

export async function settle(env, kalshi, data, stamp) {
  const openBets = await all(env, "SELECT * FROM bets WHERE status = 'open'");
  const openEvents = new Set((data?.matches || []).map((row) => row.event_ticker).filter(Boolean));
  const nowSec = Math.floor(Date.now() / 1000);

  const dueClosed = await all(
    env,
    "SELECT DISTINCT event_ticker FROM predictions WHERE outcome IS NULL AND close_time IS NOT NULL AND close_time < ? LIMIT 20",
    [stamp]
  );
  // Catch finished matches whose event left the open Kalshi feed before Kalshi close_time.
  const unresolved = await all(
    env,
    "SELECT DISTINCT event_ticker FROM predictions WHERE outcome IS NULL LIMIT 80"
  );
  const vanished = unresolved
    .map((row) => row.event_ticker)
    .filter((ticker) => ticker && !openEvents.has(ticker));

  const eligible = (ticker) => {
    const last = settleCheckCooldown.get(ticker);
    return !last || nowSec - last >= UNRESOLVED_COOLDOWN_SEC;
  };

  const openBetEvents = [...new Set(openBets.map((bet) => bet.event_ticker))].filter(Boolean);
  const events = [
    ...new Set([
      ...openBetEvents,
      ...vanished.filter(eligible),
      ...dueClosed.map((row) => row.event_ticker).filter(eligible),
    ]),
  ]
    .filter(Boolean)
    .slice(0, MAX_SETTLE_EVENTS);

  let settled = 0;
  for (const eventTicker of events) {
    if (kalshi.budgetLeft() < 3) break;
    let markets;
    try {
      const page = await kalshi.getJson("/markets", { event_ticker: eventTicker, limit: 200 });
      markets = page.markets || [];
    } catch (err) {
      data.errors.push(`settle ${eventTicker}: ${err.message}`);
      continue;
    }
    const results = new Map(markets.map((market) => [market.ticker, (market.result || "").toLowerCase()]));
    let anyFinalResult = false;
    for (const bet of openBets) {
      if (bet.event_ticker !== eventTicker) continue;
      const result = results.get(bet.market_ticker);
      if (result !== "yes" && result !== "no") continue;
      anyFinalResult = true;
      const payout = result === bet.side ? Number(bet.contracts) : 0;
      const pnl = round(payout - bet.cost - bet.fee, 4);
      await run(env, "UPDATE bets SET status = 'settled', payout = ?, pnl = ?, settled_at = ? WHERE id = ?", [
        payout,
        pnl,
        stamp,
        bet.id,
      ]);
      const balance = round((await cashBalance(env)) + payout, 4);
      await run(env, "INSERT INTO ledger(ts, kind, amount, balance, note) VALUES (?, 'settle', ?, ?, ?)", [
        stamp,
        payout,
        balance,
        `Bet #${bet.id} ${result.toUpperCase()} ${payout ? "won" : "lost"} ${bet.player}`,
      ]);
      await log(
        env,
        "settle",
        `SETTLED ${bet.event_title} | ${bet.side.toUpperCase()} ${bet.player} -> ${result.toUpperCase()} | P&L ${
          pnl >= 0 ? "+" : ""
        }${pnl.toFixed(2)} | balance $${balance.toFixed(2)}`,
        stamp
      );
      settled += 1;
    }
    for (const market of markets) {
      const result = results.get(market.ticker);
      if (result !== "yes" && result !== "no") continue;
      anyFinalResult = true;
      await run(
        env,
        "UPDATE predictions SET outcome = ?, resolved_at = ? WHERE market_ticker = ? AND outcome IS NULL",
        [result === "yes" ? 1 : 0, stamp, market.ticker]
      );
    }
    if (anyFinalResult) {
      settleCheckCooldown.delete(eventTicker);
      await updateElo(env, eventTicker, markets, stamp);
    } else {
      settleCheckCooldown.set(eventTicker, nowSec);
    }
  }
  return settled;
}
