// Paper trading: mark open bets, sell them on a stop or a take profit, store
// predictions, pick bets, snapshot equity.
import { findArbitrageOpportunities, findHedgeOpportunities } from "./arbitrage.js";
import {
  BETA_DEFAULT,
  HOLD_EDGE,
  LIVE_CASH_RESERVE_FRACTION,
  MAX_OPEN_BETS,
  MAX_PREMATCH_BETS,
  STOP_LOSS_RETURN,
  TAKE_PROFIT_RETURN,
} from "./config.js";
import { all, cashBalance, log, realizedPnl, round, run } from "./db.js";
import { evaluate, sigmoid } from "./model.js";
import { feeCents } from "./pricing.js";

export async function openBetValue(env, data) {
  const bets = await all(env, "SELECT * FROM bets WHERE status = 'open'");
  const marks = new Map((data.matches || []).map((row) => [row.ticker, row.mid]));
  const stored = new Map(
    (await all(env, "SELECT market_ticker, market_price FROM predictions")).map((row) => [
      row.market_ticker,
      row.market_price,
    ])
  );
  let value = 0;
  let exposure = 0;
  for (const bet of bets) {
    const price = marks.get(bet.market_ticker) ?? stored.get(bet.market_ticker) ?? bet.price * 100;
    const share = bet.side === "yes" ? price / 100 : 1 - price / 100;
    value += Number(bet.contracts) * share;
    exposure += Number(bet.cost) + Number(bet.fee);
  }
  return { value: round(value, 4), exposure: round(exposure, 4), count: bets.length };
}

// The cents a holder gets for selling now: the YES bid, or the NO bid
// (100c minus the YES ask) for a NO position.
export function exitCents(bet, row) {
  if (!row) return null;
  if (bet.side === "yes") return row.bid === null || row.bid === undefined ? null : row.bid;
  if (row.ask === null || row.ask === undefined) return null;
  return round(100 - row.ask, 2);
}

// Hold while the model still sees an edge; sell on a stop, or on a take profit
// once the edge has gone.
export function exitDecision(bet, row, modelProb) {
  const cents = exitCents(bet, row);
  const stake = Number(bet.cost) + Number(bet.fee);
  if (cents === null || cents <= 0) return { sell: false, reason: "no price", cents: null, pnl: 0, ret: 0 };
  const value = round((Number(bet.contracts) * cents) / 100, 4);
  const pnl = round(value - stake, 4);
  const ret = stake ? round(pnl / stake, 4) : 0;
  const edgeNow =
    modelProb === null || modelProb === undefined
      ? null
      : bet.side === "yes"
        ? round(modelProb - cents / 100, 4)
        : round(1 - modelProb - cents / 100, 4);
  const spread =
    row.ask !== null && row.ask !== undefined && row.bid !== null && row.bid !== undefined ? row.ask - row.bid : 0;
  const midCents = row.mid !== null && row.mid !== undefined ? (bet.side === "yes" ? row.mid : 100 - row.mid) : cents;
  const midRet = stake ? round(((Number(bet.contracts) * midCents) / 100 - stake) / stake, 4) : ret;
  const isLive = row.match_state === "in";
  const canStopLoss = isLive && Number(bet.contracts) >= 2 && (edgeNow === null || edgeNow < 0.02);
  if (canStopLoss && ret <= -STOP_LOSS_RETURN && (spread <= 25 || midRet <= -STOP_LOSS_RETURN)) {
    return { sell: true, reason: "stop loss", cents, value, pnl, ret, edgeNow };
  }
  if (ret >= TAKE_PROFIT_RETURN && edgeNow !== null && edgeNow < HOLD_EDGE) {
    return { sell: true, reason: "take profit", cents, value, pnl, ret, edgeNow };
  }
  const holding = edgeNow !== null && edgeNow >= HOLD_EDGE ? "holding, model still sees value" : "holding";
  return { sell: false, reason: holding, cents, value, pnl, ret, edgeNow };
}

// Sell open paper bets that hit a stop or lost their edge. No order is sent.
export async function manageOpen(env, data, stamp) {
  const bets = await all(env, "SELECT * FROM bets WHERE status = 'open'");
  if (!bets.length) return { sold: 0, held: 0 };
  const rows = new Map((data.matches || []).map((row) => [row.ticker, row]));
  const stored = new Map(
    (await all(env, "SELECT market_ticker, model_prob FROM predictions")).map((row) => [
      row.market_ticker,
      row.model_prob,
    ])
  );
  let sold = 0;
  let held = 0;
  for (const bet of bets) {
    if (bet.strategy === "arb") {
      held += 1;
      continue;
    }
    const row = rows.get(bet.market_ticker);
    if (!row) continue;
    const modelProb = row.model_prob === undefined ? stored.get(bet.market_ticker) : row.model_prob;
    let decision = exitDecision(bet, row, modelProb);
    if (row.walkover && !decision.sell && decision.cents !== null && decision.ret >= -0.05) {
      decision = { ...decision, sell: true, reason: "walkover exit" };
    }
    if (!decision.sell) {
      held += 1;
      continue;
    }
    const fee = round(feeCents(decision.cents, Number(bet.contracts)) / 100, 4);
    const proceeds = round(decision.value - fee, 4);
    const pnl = round(proceeds - bet.cost - bet.fee, 4);
    await run(
      env,
      "UPDATE bets SET status = 'sold', payout = ?, pnl = ?, settled_at = ? WHERE id = ? AND status = 'open'",
      [proceeds, pnl, stamp, bet.id]
    );
    const balance = round((await cashBalance(env)) + proceeds, 4);
    await run(env, "INSERT INTO ledger(ts, kind, amount, balance, note) VALUES (?, 'sell', ?, ?, ?)", [
      stamp,
      proceeds,
      balance,
      `Sold #${bet.id} ${bet.side.toUpperCase()} ${bet.player} at ${Math.round(decision.cents)}c (${decision.reason})`,
    ]);
    await log(
      env,
      "settle",
      `${decision.reason.toUpperCase()} ${bet.event_title} | sold ${bet.side.toUpperCase()} ${bet.player} @ ${Math.round(
        decision.cents
      )}c (${(decision.ret * 100).toFixed(0)}%) | P&L ${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} | balance $${balance.toFixed(2)}`,
      stamp
    );
    sold += 1;
  }
  return { sold, held };
}

export async function recordPredictions(env, data, stamp) {
  const rows = (data.matches || []).filter((row) => row.event_ticker && row.player);
  if (!rows.length) return 0;
  let written = 0;
  for (let start = 0; start < rows.length; start += 40) {
    const chunk = rows.slice(start, start + 40);
    const statements = chunk.map((row) => {
      const isFreshPrematch =
        row.match_state !== "in" &&
        row.match_state !== "post" &&
        (row.mid === null || row.mid === undefined || (row.mid > 2 && row.mid < 98));
      return env.DB.prepare(
        `INSERT INTO predictions(market_ticker, event_ticker, tour, event_title, player, opponent,
            side_skill_diff, model_prob, market_price, close_time, match_time, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(market_ticker) DO UPDATE SET
            event_title = excluded.event_title, player = excluded.player, opponent = excluded.opponent,
            side_skill_diff = CASE WHEN predictions.model_prob IS NULL OR ? = 1 THEN excluded.side_skill_diff ELSE predictions.side_skill_diff END,
            model_prob = CASE WHEN predictions.model_prob IS NULL OR ? = 1 THEN excluded.model_prob ELSE predictions.model_prob END,
            market_price = CASE WHEN predictions.model_prob IS NULL OR ? = 1 THEN excluded.market_price ELSE predictions.market_price END,
            close_time = excluded.close_time, match_time = excluded.match_time, updated_at = excluded.updated_at`
      ).bind(
        row.ticker,
        row.event_ticker,
        row.tour,
        row.event_title || `${row.player} match`,
        row.player,
        row.opponent || null,
        row.skill_diff,
        row.model_prob,
        row.mid,
        row.close_time,
        row.match_time || null,
        stamp,
        isFreshPrematch ? 1 : 0,
        isFreshPrematch ? 1 : 0,
        isFreshPrematch ? 1 : 0
      );
    });
    await env.DB.batch(statements);
    written += chunk.length;
  }
  return written;
}

export async function fitBeta(env) {
  const samples = await all(
    env,
    "SELECT side_skill_diff AS x, outcome AS y FROM predictions WHERE outcome IS NOT NULL AND side_skill_diff IS NOT NULL AND ABS(side_skill_diff) > 0.000000001 LIMIT 2000"
  );
  if (samples.length < 40) return null;
  let beta = BETA_DEFAULT;
  for (let step = 0; step < 60; step += 1) {
    let gradient = 0;
    let hessian = 0;
    for (const sample of samples) {
      const x = Number(sample.x);
      const p = sigmoid(beta * x);
      gradient += (Number(sample.y) - p) * x;
      hessian += p * (1 - p) * x * x;
    }
    if (hessian < 1e-9) break;
    const delta = gradient / hessian;
    beta = Math.min(Math.max(beta + delta, 0.2), 3.0);
    if (Math.abs(delta) < 1e-6) break;
  }
  return beta;
}

export async function tradeArb(env, data, stamp) {
  const open = await openBetValue(env, data);
  if (open.count >= MAX_OPEN_BETS) return 0;
  const openBets = await all(env, "SELECT * FROM bets WHERE status = 'open'");
  const existingBetEvents = await all(env, "SELECT DISTINCT event_ticker, event_title FROM bets");
  const usedEvents = new Set(existingBetEvents.map((row) => row.event_ticker));
  const usedTitles = new Set(existingBetEvents.map((row) => String(row.event_title || "").trim().toLowerCase()).filter(Boolean));
  const allGroups = new Map();
  const unusedGroups = new Map();
  for (const row of data.matches || []) {
    if (!row.event_ticker) continue;
    if (!allGroups.has(row.event_ticker)) allGroups.set(row.event_ticker, []);
    allGroups.get(row.event_ticker).push(row);
    const titleKey = String(row.event_title || "").trim().toLowerCase();
    if (!usedEvents.has(row.event_ticker) && !(titleKey && usedTitles.has(titleKey))) {
      if (!unusedGroups.has(row.event_ticker)) unusedGroups.set(row.event_ticker, []);
      unusedGroups.get(row.event_ticker).push(row);
    }
  }

  let cash = await cashBalance(env);
  let equity = round(cash + open.value, 4);
  let placed = 0;
  let count = open.count;

  // 1) Dynamic hedge-lock arbitrage on existing open directional bets
  const hedges = findHedgeOpportunities(openBets, allGroups, cash);
  const hedgedIds = new Set();
  for (const h of hedges) {
    if (count >= MAX_OPEN_BETS) break;
    if (hedgedIds.has(h.bet.id)) continue;
    const debit = round(h.cost + h.fee, 4);
    if (debit > cash) continue;
    const arbGroup = `${h.bet.event_ticker}|hedge`;
    const price = h.ask / 100;
    const title = h.row.event_title || h.bet.event_title || h.bet.event_ticker;
    const inserted = await run(
      env,
      `INSERT OR IGNORE INTO bets(created_at, event_ticker, market_ticker, tour, event_title, player,
          side, price, contracts, cost, fee, model_prob, edge, status, strategy, arb_group, surface)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'arb', ?, ?)`,
      [
        stamp,
        h.bet.event_ticker,
        h.row.ticker,
        h.row.tour,
        title,
        h.row.player,
        h.side,
        price,
        h.contracts,
        h.cost,
        h.fee,
        h.row.model_prob ?? 0.5,
        h.roi,
        arbGroup,
        h.row.surface || "Hard",
      ]
    );
    if (inserted && inserted.meta && inserted.meta.changes) {
      await run(env, "UPDATE bets SET strategy = 'arb', arb_group = ? WHERE id = ?", [arbGroup, h.bet.id]);
      cash = round(cash - debit, 4);
      await run(env, "INSERT INTO ledger(ts, kind, amount, balance, note) VALUES (?, 'bet', ?, ?, ?)", [
        stamp,
        -debit,
        cash,
        `HEDGE ${h.side.toUpperCase()} ${h.contracts}x ${h.row.player} @ ${price.toFixed(2)}`,
      ]);
      await log(
        env,
        "bet",
        `HEDGE LOCK ${title}: ${h.side.toUpperCase()} ${h.contracts}x ${h.row.player} @ ${Math.round(
          h.ask
        )}c | locked +$${h.profit.toFixed(2)} (${(h.roi * 100).toFixed(1)}% ROI) | balance $${cash.toFixed(2)}`,
        stamp
      );
      hedgedIds.add(h.bet.id);
      count += 1;
      equity = round(cash + (await openBetValue(env, data)).value, 4);
      placed += 1;
    }
  }

  // 2) New paired structural arbitrage (same_yes_no, dual_yes, dual_no)
  const opportunities = findArbitrageOpportunities(unusedGroups, equity, cash);
  for (const arb of opportunities) {
    if (count + 2 > MAX_OPEN_BETS) break;
    if (usedEvents.has(arb.eventTicker)) continue;
    if (arb.totalCost > cash) continue;
    const arbGroup = `${arb.eventTicker}|${arb.kind}`;
    const title = arb.legs[0].row.event_title || arb.eventTicker;
    const legRecords = [];
    for (const leg of arb.legs) {
      const price = leg.ask / 100;
      const inserted = await run(
        env,
        `INSERT OR IGNORE INTO bets(created_at, event_ticker, market_ticker, tour, event_title, player,
            side, price, contracts, cost, fee, model_prob, edge, status, strategy, arb_group)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'arb', ?)`,
        [
          stamp,
          arb.eventTicker,
          leg.row.ticker,
          leg.row.tour,
          title,
          leg.row.player,
          leg.side,
          price,
          arb.contracts,
          leg.cost,
          leg.fee,
          leg.row.model_prob ?? 0.5,
          arb.roi,
          arbGroup,
        ]
      );
      if (inserted && inserted.meta && inserted.meta.changes) {
        legRecords.push({
          id: inserted.meta.last_row_id,
          leg,
          price,
          debit: round(leg.cost + leg.fee, 4),
        });
      }
    }
    if (legRecords.length === 2) {
      for (const rec of legRecords) {
        cash = round(cash - rec.debit, 4);
        await run(env, "INSERT INTO ledger(ts, kind, amount, balance, note) VALUES (?, 'bet', ?, ?, ?)", [
          stamp,
          -rec.debit,
          cash,
          `ARB ${rec.leg.side.toUpperCase()} ${arb.contracts}x ${rec.leg.row.player} @ ${rec.price.toFixed(2)}`,
        ]);
      }
      await log(
        env,
        "bet",
        `ARB ${title}: ${arb.kind} ${arb.contracts}x @ ${((arb.totalCost / arb.contracts) * 100).toFixed(
          1
        )}c/pair | locked +$${arb.profit.toFixed(2)} (${(arb.roi * 100).toFixed(1)}% ROI) | balance $${cash.toFixed(2)}`,
        stamp
      );
      usedEvents.add(arb.eventTicker);
      count += 2;
      equity = round(cash + (await openBetValue(env, data)).value, 4);
      placed += 2;
    } else {
      for (const rec of legRecords) {
        await run(env, "DELETE FROM bets WHERE id = ?", [rec.id]);
      }
    }
  }
  return placed;
}

export async function trade(env, data, stamp) {
  const open = await openBetValue(env, data);
  if (open.count >= MAX_OPEN_BETS) return 0;
  const openBets = await all(env, "SELECT strategy FROM bets WHERE status = 'open'");
  let prematchCount = openBets.filter((row) => (row.strategy || "model") === "model").length;
  const existingBetEvents = await all(env, "SELECT DISTINCT event_ticker, event_title FROM bets");
  const usedEvents = new Set(existingBetEvents.map((row) => row.event_ticker));
  const usedTitles = new Set(existingBetEvents.map((row) => String(row.event_title || "").trim().toLowerCase()).filter(Boolean));
  const groups = new Map();
  for (const row of data.matches || []) {
    if (!row.event_ticker) continue;
    if (!groups.has(row.event_ticker)) groups.set(row.event_ticker, []);
    groups.get(row.event_ticker).push(row);
  }
  let cash = await cashBalance(env);
  let equity = round(cash + open.value, 4);
  let placed = 0;
  let count = open.count;

  const candidates = [];
  for (const [eventTicker, rows] of groups) {
    const titleKey = String(rows[0]?.event_title || "").trim().toLowerCase();
    if (usedEvents.has(eventTicker) || (titleKey && usedTitles.has(titleKey))) continue;
    let best = null;
    for (const row of rows) {
      if (row.model_prob === null || row.model_prob === undefined) continue;
      const candidate = evaluate(row, row.model_prob, equity);
      if (candidate && (!best || (candidate.score || candidate.edge) > (best.score || best.edge))) {
        best = { ...candidate, row };
      }
    }
    if (best) candidates.push({ eventTicker, rows, best });
  }
  candidates.sort(
    (a, b) =>
      (b.best.score || b.best.edge) - (a.best.score || a.best.edge) ||
      (b.best.row.volume || 0) - (a.best.row.volume || 0)
  );

  for (const item of candidates) {
    if (count >= MAX_OPEN_BETS) break;
    const { eventTicker, rows } = item;
    let { best } = item;
    const strategy = best.strategy || "model";
    const isPrematch = strategy === "model";
    if (isPrematch && prematchCount >= MAX_PREMATCH_BETS) continue;

    let debit = round(best.cost + best.fee, 4);
    const availableCash = isPrematch ? Math.max(0, round(cash - equity * LIVE_CASH_RESERVE_FRACTION, 4)) : cash;
    if (debit > availableCash) {
      if (isPrematch) continue;
      const resized = evaluate(best.row, best.row.model_prob, availableCash);
      if (!resized) continue;
      best = { ...resized, row: best.row };
      debit = round(best.cost + best.fee, 4);
      if (debit > availableCash) continue;
    }
    const title = rows[0].event_title || `${best.row.player} match`;
    const inserted = await run(
      env,
      `INSERT OR IGNORE INTO bets(created_at, event_ticker, market_ticker, tour, event_title, player,
          side, price, contracts, cost, fee, model_prob, edge, status, strategy, surface)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      [
        stamp,
        eventTicker,
        best.row.ticker,
        best.row.tour,
        title,
        best.row.player,
        best.side,
        best.price,
        best.contracts,
        best.cost,
        best.fee,
        best.model_prob,
        best.edge,
        strategy,
        best.row.surface || "Hard",
      ]
    );
    if (!inserted || !inserted.meta || !inserted.meta.changes) continue;
    cash = round(cash - debit, 4);
    await run(env, "INSERT INTO ledger(ts, kind, amount, balance, note) VALUES (?, 'bet', ?, ?, ?)", [
      stamp,
      -debit,
      cash,
      `${best.side.toUpperCase()} ${best.contracts}x ${best.row.player} @ ${best.price.toFixed(2)}`,
    ]);
    const edgeText = `${best.edge >= 0 ? "+" : ""}${(best.edge * 100).toFixed(1)}%`;
    const tag = strategy === "model" ? "BET" : `BET [${strategy.toUpperCase()}]`;
    await log(
      env,
      "bet",
      `${tag} ${title}: ${best.side.toUpperCase()} ${best.contracts}x ${best.row.player} @ ${Math.round(
        best.price_cents
      )}c | model ${(best.model_prob * 100).toFixed(1)}% vs ${(best.price * 100).toFixed(1)}% (net edge ${edgeText}) | balance $${cash.toFixed(
        2
      )}`,
      stamp
    );
    usedEvents.add(eventTicker);
    if (title) usedTitles.add(title.trim().toLowerCase());
    if (isPrematch) prematchCount += 1;
    count += 1;
    equity = round(cash + (await openBetValue(env, data)).value, 4);
    placed += 1;
  }
  return placed;
}

export async function snapshot(env, data, stamp) {
  const open = await openBetValue(env, data);
  const cash = await cashBalance(env);
  await run(env, "INSERT INTO snapshots(ts, cash, equity, open_exposure, realized) VALUES (?, ?, ?, ?, ?)", [
    stamp,
    round(cash, 4),
    round(cash + open.value, 4),
    open.exposure,
    round(await realizedPnl(env), 4),
  ]);
}
