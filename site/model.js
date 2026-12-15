// Player strength and the win probability. This is the port of app/model.py and
// the skill part of app/ratings.py, plus the bet rule from app/strategy.py.
import {
  BETA_DEFAULT,
  ELO_BLEND,
  ELO_MIN_MATCHES,
  ELO_START,
  ELO_SURFACE_BLEND,
  KELLY_FRACTION,
  MAX_ARB_STAKE_FRACTION,
  MAX_PREMATCH_EDGE,
  MAX_PREMATCH_SPREAD_CENTS,
  MAX_PRICE,
  MAX_SPREAD_CENTS,
  MAX_STAKE_FRACTION,
  MIN_EDGE,
  MIN_ELO_EDGE_CONFIRM,
  MIN_LIVE_EDGE,
  MIN_LOCK_EDGE,
  MIN_MINUTES_TO_CLOSE,
  MIN_PREMATCH_PRICE,
  MIN_PREMATCH_VOLUME,
  MIN_PRICE,
  MIN_STAKE,
  MIN_VOLUME_CONTRACTS,
} from "./config.js";
import { marketMomentum } from "./arbitrage.js";
import { surfaceFor } from "./context.js";
import { findLiveMatch, getScoreboards, liveMatchPricing } from "./live_scores.js";
import { contextFor, h2hFor, loadContext, skillAdjustment } from "./signals.js";
import { all, getSetting, round } from "./db.js";
import { feeCents, playerKey, predict, sigmoid, skillFromFutures } from "./pricing.js";

export { sigmoid, predict };

const logitProb = (p) => {
  const c = Math.min(Math.max(p, 0.005), 0.995);
  return Math.log(c / (1 - c));
};

export async function loadElo(env) {
  const rows = await all(env, "SELECT player_key, tour, rating, matches FROM elo");
  const map = new Map();
  for (const row of rows) {
    map.set(`${row.player_key}|${row.tour}`, { rating: Number(row.rating), matches: Number(row.matches) });
  }
  return map;
}

export async function loadSurfaceElo(env) {
  const rows = await all(env, "SELECT player_key, tour, surface, rating, matches FROM elo_surface");
  const map = new Map();
  for (const row of rows) {
    map.set(`${row.player_key}|${row.tour}|${row.surface}`, {
      rating: Number(row.rating),
      matches: Number(row.matches),
    });
  }
  return map;
}

export function skillFor(skills, elo, name, tour, surface = null, surfaceElo = null) {
  if (!name) return null;
  const key = `${playerKey(name)}|${tour}`;
  const futures = skills.get(key);
  const entry = elo.get(key);
  let eloSkill = null;
  if (entry && entry.matches > 0) {
    const raw = ((entry.rating - ELO_START) * Math.log(10)) / 400;
    eloSkill = raw * Math.min(1, entry.matches / ELO_MIN_MATCHES);
  }
  if (eloSkill !== null && surface && surfaceElo) {
    const sEntry = surfaceElo.get(`${key}|${surface}`);
    if (sEntry && sEntry.matches > 0) {
      const sRaw = ((sEntry.rating - ELO_START) * Math.log(10)) / 400;
      const sConf = Math.min(1, sEntry.matches / ELO_MIN_MATCHES);
      const sWeight = ELO_SURFACE_BLEND * sConf;
      eloSkill = (1 - sWeight) * eloSkill + sWeight * (sRaw * sConf);
    }
  }
  if (eloSkill !== null && futures !== undefined) return ELO_BLEND * eloSkill + (1 - ELO_BLEND) * futures;
  if (eloSkill !== null) return eloSkill;
  return futures === undefined ? null : futures;
}

// Give every match row the model probability. The board reads the same field.
export async function attachModel(env, data) {
  const beta = Number(await getSetting(env, "beta", String(BETA_DEFAULT))) || BETA_DEFAULT;
  const futures = skillFromFutures(data.futures);
  const [elo, surfaceElo, store, tickRows, scoreboards] = await Promise.all([
    env.DB ? loadElo(env) : new Map(),
    env.DB ? loadSurfaceElo(env) : new Map(),
    env.DB ? loadContext(env) : null,
    env.DB ? all(env, "SELECT market_ticker, mid, anchor_mid, volume, updated_at FROM market_ticks") : [],
    getScoreboards().catch(() => ({ byTour: { ATP: [], WTA: [] }, errors: [] })),
  ]);
  if (scoreboards.errors && scoreboards.errors.length && data.errors) {
    data.errors.push(...scoreboards.errors);
  }
  const ticks = new Map(tickRows.map((r) => [r.market_ticker, r]));
  const byEvent = new Map();
  for (const row of data.matches) {
    row.model_prob = null;
    row.skill_diff = null;
    const key = row.event_ticker || `${row.player}|${row.close_time}`;
    if (!byEvent.has(key)) byEvent.set(key, []);
    byEvent.get(key).push(row);
  }
  const nowMs = Date.now();
  for (const [, rows] of byEvent) {
    const names = [...new Set(rows.map((row) => row.player).filter(Boolean))];
    if (names.length < 2) continue;
    const tournament = rows.map((row) => row.tournament).find(Boolean) || null;
    const surface = surfaceFor(tournament, store ? store.names : null);
    const tour = rows[0].tour;
    const comp = findLiveMatch(names[0], names[1], tour, scoreboards);
    for (const row of rows) {
      const oppRow = rows.find((r) => r.player && r.player !== row.player);
      const opponent = oppRow ? oppRow.player : names.find((name) => name !== row.player);
      if (!row.player || !opponent) continue;
      row.opponent = opponent;
      row.surface = surface;
      row.tournament = tournament;
      const skillA = skillFor(futures.skills, elo, row.player, row.tour, surface, surfaceElo);
      const skillB = skillFor(futures.skills, elo, opponent, row.tour, surface, surfaceElo);
      if (skillA === null || skillB === null) continue;
      const ctxA = contextFor(store, row.player, row.tour, surface);
      const ctxB = contextFor(store, opponent, row.tour, surface);
      const adjustA = skillAdjustment(ctxA, h2hFor(store, row.player, opponent, row.tour), ctxB);
      const adjustB = skillAdjustment(ctxB, h2hFor(store, opponent, row.player, row.tour), ctxA);
      const momA = marketMomentum(row, ticks.get(row.ticker));
      const momB = oppRow ? marketMomentum(oppRow, ticks.get(oppRow.ticker)) : { adjust: 0, priceDelta: 0, imbalance: 0 };
      const netMom = (momA.adjust - momB.adjust) / 2;
      const strengthA = skillA + adjustA.adjust + netMom;
      const strengthB = skillB + adjustB.adjust - netMom;
      row.skill_diff = round(strengthA - strengthB, 6);
      const eloDiffProb = predict(skillA, skillB, beta);
      row.elo_prob = round(eloDiffProb, 6);
      const netCtx = adjustA.adjust - adjustB.adjust + netMom;
      const cappedShift = Math.max(-0.25, Math.min(0.25, netCtx));
      const rawPreProb = predict(strengthA, strengthB, beta);

      const mktA =
        row.mid !== null && row.mid !== undefined && row.mid > 0 && row.mid < 100
          ? Math.min(0.995, Math.max(0.005, Number(row.mid) / 100))
          : null;
      const mktB =
        oppRow && oppRow.mid !== null && oppRow.mid !== undefined && oppRow.mid > 0 && oppRow.mid < 100
          ? Math.min(0.995, Math.max(0.005, Number(oppRow.mid) / 100))
          : null;
      const mktPrior =
        mktA !== null && mktB !== null
          ? mktA / (mktA + mktB)
          : mktA !== null
            ? mktA
            : mktB !== null
              ? 1 - mktB
              : null;

      const minsToMatch = row.match_time ? (Date.parse(row.match_time) - nowMs) / 60000 : null;
      const kalshiLive = minsToMatch !== null && Number.isFinite(minsToMatch) && minsToMatch <= 0 && minsToMatch >= -360;
      const hasEspnScore = Boolean(comp && (comp.isLive || comp.isFinal));

      let preProb = rawPreProb;
      if (mktPrior !== null) {
        const sameSide = (eloDiffProb - 0.5) * (mktPrior - 0.5) >= 0;
        if (mktPrior <= 0.03 || mktPrior >= 0.97) {
          preProb = mktPrior;
        } else if (kalshiLive && !hasEspnScore) {
          // In-play without ESPN scoreboard: heavily anchor to live price + momentum + tiny Elo confirmation if aligned.
          const wLiveElo = sameSide ? 0.06 : 0.0;
          const liveBase = wLiveElo * logitProb(eloDiffProb) + (1 - wLiveElo) * logitProb(mktPrior);
          preProb = sigmoid(liveBase + netMom);
        } else {
          const matchesA = elo.get(`${playerKey(row.player)}|${row.tour}`)?.matches || 0;
          const matchesB = elo.get(`${playerKey(opponent)}|${row.tour}`)?.matches || 0;
          const minMatches = Math.min(matchesA, matchesB);
          const matchConf = minMatches >= 3 ? Math.min(1, (minMatches - 2) / 12) : 0;
          const wElo = sameSide ? 0.10 + 0.18 * matchConf : 0.03 + 0.09 * matchConf;
          const baseLogit = wElo * logitProb(eloDiffProb) + (1 - wElo) * logitProb(mktPrior);
          preProb = sigmoid(baseLogit + cappedShift);
        }
      }
      preProb = round(preProb, 6);

      const live = liveMatchPricing(preProb, comp, row.player);
      let finalProb = live.prob;
      if (comp && comp.isLive && mktPrior !== null) {
        finalProb = round(sigmoid(0.82 * logitProb(live.prob) + 0.18 * logitProb(mktPrior)), 6);
      }

      row.pre_prob = preProb;
      row.model_prob = finalProb;
      row.match_state = live.state;
      row.live_score = live.score;
      row.in_play_untracked = false;
      if (!hasEspnScore && kalshiLive) {
        row.match_state = "in";
        row.live_score = "In play (Kalshi)";
        row.in_play_untracked = true;
      }
      row.walkover = Boolean(live.walkover || ctxA.walkover || ctxB.walkover);
      row.retired = Boolean(live.retired);
      row.momentum = momA.priceDelta;
      row.in_match_momentum = live.momentum;

      const signals = [...adjustA.signals];
      if (Math.abs(momA.adjust) >= 0.03) signals.push("momentum");
      if (row.match_state === "in") signals.push("live");
      else if (row.match_state === "post") signals.push(live.retired ? "retired" : "final");
      if (row.walkover && !signals.includes("walkover")) signals.push("walkover");

      row.adj = round(adjustA.adjust + netMom, 4);
      row.signals = signals.join(",");
      row.form = ctxA.form || null;
      row.fatigue = ctxA.fatigue || 0;
      row.rest_days = ctxA.rest_days;
      row.rank = ctxA.rank;
      row.injury = Boolean(ctxA.injury);
    }
  }
  const eloRated = [...elo.values()].filter((entry) => entry.matches >= ELO_MIN_MATCHES).length;
  const provisional = [...elo.values()].filter((entry) => entry.matches > 0 && entry.matches < ELO_MIN_MATCHES).length;
  let priced = 0;
  let unrated = 0;
  let doubles = 0;
  for (const row of data.matches || []) {
    if (/doubles/i.test(row.series || "")) {
      doubles += 1;
    } else if (row.model_prob === null || row.model_prob === undefined) {
      unrated += 1;
    } else {
      priced += 1;
    }
  }
  data.counts.priced_markets = priced;
  data.counts.unrated_markets = unrated;
  data.counts.doubles_markets = doubles;
  data.counts.singles_markets = priced + unrated;
  const pricedRows = (data.matches || []).filter((row) => row.model_prob !== null && row.model_prob !== undefined);
  data.counts.surface_known = pricedRows.filter((row) => row.surface).length;
  data.counts.signal_markets = pricedRows.filter((row) => row.signals).length;
  data.counts.surface_signals = pricedRows.filter((row) => (row.signals || "").includes("surface")).length;
  data.counts.fatigue_signals = pricedRows.filter((row) => (row.signals || "").includes("fatigue")).length;
  data.counts.injury_signals = pricedRows.filter((row) => (row.signals || "").includes("injury")).length;
  data.counts.h2h_signals = pricedRows.filter((row) => (row.signals || "").includes("h2h")).length;
  data.counts.live_matches = (data.matches || []).filter((row) => row.match_state === "in").length;
  data.counts.walkovers = (data.matches || []).filter((row) => row.walkover).length;
  data.counts.momentum_signals = pricedRows.filter((row) => (row.signals || "").includes("momentum")).length;
  data.counts.form_known = pricedRows.filter((row) => row.form).length;
  data.counts.rated_players = futures.players + eloRated;
  data.counts.provisional_players = provisional;
  data.counts.beta = beta;
  data.counts.tournaments = futures.tournaments;
  return { beta, skills: futures.skills, elo };
}

export function minutesToClose(row) {
  if (!row.close_time) return null;
  const close = Date.parse(row.close_time);
  if (!Number.isFinite(close)) return null;
  return (close - Date.now()) / 60000;
}

export function evaluate(row, modelProb, equity) {
  if (row.status !== "active") return null;
  if (row.walkover) return null;
  const isLive = row.match_state === "in";
  const isFinal = row.match_state === "post";
  if (!isLive && !isFinal) {
    const minutes = minutesToClose(row);
    if (minutes === null || minutes < MIN_MINUTES_TO_CLOSE) return null;
  }
  const minVol = isLive || isFinal ? MIN_VOLUME_CONTRACTS : MIN_PREMATCH_VOLUME;
  if ((row.volume || 0) < minVol) return null;
  const maxSpread = isLive || isFinal ? MAX_SPREAD_CENTS : MAX_PREMATCH_SPREAD_CENTS;

  const options = [];
  if (row.ask) options.push(["yes", modelProb, row.ask]);
  if (row.no_ask) options.push(["no", 1 - modelProb, row.no_ask]);
  let best = null;
  for (const [side, prob, ask] of options) {
    if (side === "yes" && row.bid !== undefined && (row.bid === null || ask - row.bid > maxSpread)) continue;
    if (side === "no" && row.ask !== undefined && (row.ask === null || ask - (100 - row.ask) > maxSpread)) continue;
    const price = ask / 100;
    const isSureLock = prob >= 0.9 && (!row.in_play_untracked || price >= 0.86);
    if (row.in_play_untracked && !isSureLock && price < 0.5) continue;
    const minPrice = isFinal || isSureLock ? MIN_PRICE : isLive ? 0.25 : MIN_PREMATCH_PRICE;
    const maxPrice = isFinal || isSureLock ? 0.97 : MAX_PRICE;
    if (!(price >= minPrice && price <= maxPrice)) continue;
    if (!isLive && !isFinal && !isSureLock && row.elo_prob !== undefined && row.elo_prob !== null) {
      const eloProbSide = side === "yes" ? Number(row.elo_prob) : 1 - Number(row.elo_prob);
      if (eloProbSide < price + MIN_ELO_EDGE_CONFIRM) continue;
    }
    const minEdgeReq = isFinal
      ? 0.01
      : isSureLock
        ? price >= 0.8
          ? MIN_LOCK_EDGE
          : MIN_EDGE
        : isLive
          ? MIN_LIVE_EDGE
          : MIN_EDGE;
    const unitFee = 0.07 * price * (1 - price);
    const effPrice = price + unitFee;
    if (prob - effPrice < minEdgeReq) continue;
    const kelly = effPrice < 1 ? (prob - effPrice) / (1 - effPrice) : 0;
    const maxFrac = isFinal || isSureLock || isLive ? MAX_ARB_STAKE_FRACTION : MAX_STAKE_FRACTION;
    let stake = equity * Math.min(Math.max(kelly, 0) * KELLY_FRACTION, maxFrac);
    stake = Math.min(stake, equity);
    let contracts = price > 0 ? Math.floor(stake / price) : 1;
    if (contracts === 0 && price > 0 && price <= equity * maxFrac) {
      contracts = 1;
    }
    while (contracts > 0) {
      const cost = round(contracts * price, 4);
      const fee = feeCents(ask, contracts) / 100;
      if (cost + fee <= equity && cost >= MIN_STAKE) break;
      contracts -= 1;
    }
    if (contracts <= 0) continue;
    const cost = round(contracts * price, 4);
    const fee = round(feeCents(ask, contracts) / 100, 4);
    const edge = round(prob - (cost + fee) / contracts, 4);
    if (edge < minEdgeReq) continue;
    if (!isLive && !isFinal && !isSureLock && edge > MAX_PREMATCH_EDGE) continue;
    const score = (isLive || isFinal || isSureLock ? 1 : 0.5) * prob * edge;
    if (best && score <= best.score) continue;
    best = {
      side,
      price,
      price_cents: ask,
      contracts,
      cost,
      fee,
      model_prob: prob,
      edge,
      score,
      kelly: round(kelly, 4),
      strategy: isFinal ? "latency" : isLive ? "live" : isSureLock ? "lock" : "model",
    };
  }
  return best;
}
