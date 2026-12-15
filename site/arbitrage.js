// Structural arbitrage across complementary Kalshi match contracts, plus
// price & orderbook momentum scoring.
import { MAX_ARB_STAKE_FRACTION, MIN_ARB_EDGE, MIN_ARB_PROFIT, MIN_STAKE } from "./config.js";
import { round } from "./db.js";
import { feeCents } from "./pricing.js";

// Compute short-term price & orderbook momentum from Kalshi market snapshot + rolling ticks.
export function marketMomentum(row, prevTick) {
  const spread =
    row.ask !== null && row.ask !== undefined && row.bid !== null && row.bid !== undefined ? row.ask - row.bid : 0;
  if (spread > 6) {
    return { adjust: 0, priceDelta: 0, imbalance: 0 };
  }

  let priceDelta = 0;
  const baseline = prevTick ? (prevTick.anchor_mid ?? prevTick.mid) : null;
  if (baseline !== null && baseline !== undefined && row.mid !== null && row.mid !== undefined) {
    priceDelta = row.mid - baseline;
  } else if (row.prev_price !== null && row.prev_price !== undefined && row.mid !== null) {
    priceDelta = row.mid - row.prev_price;
  }

  const bidSize = Number(row.bid_size) || 0;
  const askSize = Number(row.ask_size) || 0;
  const totalDepth = bidSize + askSize;
  const imbalance = totalDepth >= 100 ? (bidSize - askSize) / totalDepth : 0;

  // Tightly bounded logit adjustment: only meaningful on tight-spread, high-depth books.
  const steamBoost = Math.max(-0.04, Math.min(0.04, (priceDelta / 100) * 0.6));
  const obBoost = Math.max(-0.03, Math.min(0.03, imbalance * 0.04));
  const adjust = round(steamBoost + obBoost, 4);

  return {
    adjust,
    priceDelta: round(priceDelta, 2),
    imbalance: round(imbalance, 3),
  };
}

function sizePair(askA, askB, equity, cash) {
  const unitSum = (askA + askB) / 100;
  if (!(unitSum > 0 && unitSum < 1)) return null;
  const budget = Math.min(cash, Math.max(equity * MAX_ARB_STAKE_FRACTION, unitSum));
  let contracts = Math.floor(budget / unitSum);
  while (contracts > 0) {
    const costA = round((contracts * askA) / 100, 4);
    const feeA = round(feeCents(askA, contracts) / 100, 4);
    const costB = round((contracts * askB) / 100, 4);
    const feeB = round(feeCents(askB, contracts) / 100, 4);
    const totalCost = round(costA + feeA + costB + feeB, 4);
    const guaranteedPayout = contracts;
    const profit = round(guaranteedPayout - totalCost, 4);
    const roi = totalCost > 0 ? round(profit / totalCost, 4) : 0;
    if (totalCost <= cash && totalCost >= MIN_STAKE && roi >= MIN_ARB_EDGE && profit >= MIN_ARB_PROFIT) {
      return { contracts, costA, feeA, costB, feeB, totalCost, profit, roi };
    }
    contracts -= 1;
  }
  return null;
}

// Scan 2-player Kalshi match pairs for structural risk-free arbitrage:
// 1) Same-market YES + NO < 100c (always pays $1.00 even on walkover)
// 2) Cross-market Player A YES + Player B YES < 100c
// 3) Cross-market Player A NO + Player B NO < 100c
export function findArbitrageOpportunities(groups, equity, cash) {
  const opportunities = [];
  for (const [eventTicker, rows] of groups) {
    if (!rows || !rows.length) continue;
    const active = rows.filter((r) => r.status === "active");
    if (!active.length) continue;

    for (const row of active) {
      if (row.ask > 0 && row.no_ask > 0 && row.ask + row.no_ask < 100) {
        const sized = sizePair(row.ask, row.no_ask, equity, cash);
        if (sized) {
          opportunities.push({
            kind: "same_yes_no",
            eventTicker,
            legs: [
              { row, side: "yes", ask: row.ask, cost: sized.costA, fee: sized.feeA },
              { row, side: "no", ask: row.no_ask, cost: sized.costB, fee: sized.feeB },
            ],
            ...sized,
          });
        }
      }
    }

    if (active.length < 2) continue;
    const [a, b] = active;
    if (!a.ticker || !b.ticker || a.ticker === b.ticker) continue;

    if (a.ask > 0 && b.ask > 0 && a.ask + b.ask < 100) {
      const sized = sizePair(a.ask, b.ask, equity, cash);
      if (sized) {
        opportunities.push({
          kind: "dual_yes",
          eventTicker,
          legs: [
            { row: a, side: "yes", ask: a.ask, cost: sized.costA, fee: sized.feeA },
            { row: b, side: "yes", ask: b.ask, cost: sized.costB, fee: sized.feeB },
          ],
          ...sized,
        });
      }
    }
    if (a.no_ask > 0 && b.no_ask > 0 && a.no_ask + b.no_ask < 100) {
      const sized = sizePair(a.no_ask, b.no_ask, equity, cash);
      if (sized) {
        opportunities.push({
          kind: "dual_no",
          eventTicker,
          legs: [
            { row: a, side: "no", ask: a.no_ask, cost: sized.costA, fee: sized.feeA },
            { row: b, side: "no", ask: b.no_ask, cost: sized.costB, fee: sized.feeB },
          ],
          ...sized,
        });
      }
    }
  }
  opportunities.sort((x, y) => y.roi - x.roi);
  return opportunities;
}

// Lock in risk-free profit on existing open directional bets when the opposite
// outcome becomes cheap enough that combined entry + hedge + fees < $1.00/contract.
export function findHedgeOpportunities(openBets, groups, cash) {
  const hedges = [];
  for (const bet of openBets || []) {
    if (bet.strategy === "arb") continue;
    const rows = groups.get(bet.event_ticker);
    if (!rows || !rows.length) continue;
    const contracts = Number(bet.contracts);
    if (!(contracts > 0)) continue;
    const sunk = Number(bet.cost) + Number(bet.fee);

    for (const row of rows) {
      if (row.status !== "active") continue;
      let hedgeSide = null;
      let ask = null;
      if (row.ticker === bet.market_ticker) {
        hedgeSide = bet.side === "yes" ? "no" : "yes";
        ask = hedgeSide === "yes" ? row.ask : row.no_ask;
      } else {
        hedgeSide = bet.side;
        ask = hedgeSide === "yes" ? row.ask : row.no_ask;
      }
      if (!(ask > 0)) continue;
      const cost = round((contracts * ask) / 100, 4);
      const fee = round(feeCents(ask, contracts) / 100, 4);
      const totalOutlay = round(sunk + cost + fee, 4);
      const profit = round(contracts - totalOutlay, 4);
      if (profit >= 0.02 && cost + fee <= cash) {
        hedges.push({
          bet,
          row,
          side: hedgeSide,
          ask,
          contracts,
          cost,
          fee,
          profit,
          roi: round(profit / totalOutlay, 4),
        });
      }
    }
  }
  hedges.sort((a, b) => b.profit - a.profit);
  return hedges;
}
