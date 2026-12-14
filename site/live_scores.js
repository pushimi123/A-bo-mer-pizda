// Live tennis scores, match status, walkover/retirement detection, and in-play
// win-probability modeling from ESPN's public ATP and WTA scoreboard feeds.
import { playerKey, predict, sigmoid } from "./pricing.js";

const SCOREBOARD_URLS = {
  ATP: "https://site.api.espn.com/apis/site/v2/sports/tennis/atp/scoreboard",
  WTA: "https://site.api.espn.com/apis/site/v2/sports/tennis/wta/scoreboard",
};
const CACHE_MS = 12 * 1000;
const TIMEOUT_MS = 8000;

let cache = { ts: 0, byTour: { ATP: [], WTA: [] }, errors: [] };

const logit = (p) => {
  const clamped = Math.min(Math.max(p, 0.005), 0.995);
  return Math.log(clamped / (1 - clamped));
};

// Match player names flexibly across ESPN and Kalshi (e.g. "J. Sinner" vs "Jannik Sinner").
export function samePlayer(nameA, nameB) {
  const a = playerKey(nameA);
  const b = playerKey(nameB);
  if (!a || !b) return false;
  if (a === b) return true;
  const wa = a.split(" ");
  const wb = b.split(" ");
  if (wa.length < 2 || wb.length < 2) return false;
  const lastA = wa[wa.length - 1];
  const lastB = wb[wb.length - 1];
  if (lastA !== lastB || lastA.length < 3) return false;
  return wa[0][0] === wb[0][0];
}

function parseCompetition(comp, tour, eventName) {
  const type = comp?.status?.type || {};
  const state = type.state || "pre";
  const statusName = String(type.name || "");
  const detail = String(type.shortDetail || type.detail || type.description || "");
  const text = `${statusName} ${detail}`.toLowerCase();
  const isWalkover = /walkover|w\/o|cancel/.test(text);
  const isRetired = /retir|default|disqual/.test(text);

  const competitors = (comp.competitors || []).map((c) => {
    const name = c.athlete?.displayName || c.roster?.displayName || c.team?.displayName || "";
    const lines = Array.isArray(c.linescores) ? c.linescores : [];
    const setsWon = lines.filter((s) => s.winner === true).length;
    const latest = lines.length ? lines[lines.length - 1] : null;
    const currentGames = latest && Number.isFinite(Number(latest.value)) ? Number(latest.value) : 0;
    return {
      name,
      key: playerKey(name),
      winner: Boolean(c.winner),
      setsWon,
      currentGames,
      linescores: lines.map((s) => Number(s.value ?? 0)),
      rank: Number(c.curatedRank?.current) || null,
    };
  });
  if (competitors.length !== 2 || !competitors[0].name || !competitors[1].name) return null;

  const maxSets = Math.max(competitors[0].setsWon, competitors[1].setsWon);
  const bestOf = maxSets >= 3 || /grand slam|roland garros|wimbledon|us open|australian open/i.test(eventName || "") ? 5 : 3;
  const scoreText = competitors[0].linescores.length
    ? competitors[0].linescores.map((g, i) => `${g}-${competitors[1].linescores[i] ?? 0}`).join(", ")
    : detail || state;

  return {
    id: comp.id,
    tour,
    eventName: eventName || "",
    state,
    statusName,
    detail,
    scoreText,
    isLive: state === "in",
    isFinal: state === "post" || Boolean(type.completed),
    isWalkover,
    isRetired,
    bestOf,
    competitors,
  };
}

export async function getScoreboards(force = false) {
  if (!force && cache.ts && Date.now() - cache.ts < CACHE_MS) return cache;
  const byTour = { ATP: [], WTA: [] };
  const errors = [];
  await Promise.all(
    Object.entries(SCOREBOARD_URLS).map(async ([tour, url]) => {
      try {
        const res = await fetch(url, {
          headers: { Accept: "application/json", "User-Agent": "kalshi-tennis-board/1.4" },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        for (const ev of json.events || []) {
          const groups = Array.isArray(ev.groupings) && ev.groupings.length ? ev.groupings : [{ competitions: ev.competitions || [] }];
          for (const g of groups) {
            const slug = String(g.grouping?.slug || "").toLowerCase();
            if (slug.includes("doubles")) continue;
            for (const comp of g.competitions || []) {
              const parsed = parseCompetition(comp, tour, ev.name || ev.shortName || "");
              if (parsed) byTour[tour].push(parsed);
            }
          }
        }
      } catch (err) {
        errors.push(`espn ${tour}: ${err.message}`);
      }
    })
  );
  cache = { ts: Date.now(), byTour, errors };
  return cache;
}

export function findLiveMatch(playerA, playerB, tour, scoreboards) {
  if (!scoreboards || !scoreboards.byTour) return null;
  const pool = [...(scoreboards.byTour[tour] || []), ...(scoreboards.byTour[tour === "ATP" ? "WTA" : "ATP"] || [])];
  for (const comp of pool) {
    const [c0, c1] = comp.competitors;
    if ((samePlayer(playerA, c0.name) && samePlayer(playerB, c1.name)) || (samePlayer(playerA, c1.name) && samePlayer(playerB, c0.name))) {
      return comp;
    }
  }
  return null;
}

// Exact game-by-game Markov set win probability from (gA, gB), preserving A/B symmetry.
function setProbFromGames(gA, gB, pGame, pTiebreak) {
  const memo = new Map();
  const solve = (a, b) => {
    if ((a >= 6 && a - b >= 2) || a >= 7) return 1;
    if ((b >= 6 && b - a >= 2) || b >= 7) return 0;
    if (a === 6 && b === 6) return pTiebreak;
    const key = `${a}|${b}`;
    if (memo.has(key)) return memo.get(key);
    const val = pGame * solve(a + 1, b) + (1 - pGame) * solve(a, b + 1);
    memo.set(key, val);
    return val;
  };
  return solve(Math.max(0, Math.min(7, gA)), Math.max(0, Math.min(7, gB)));
}

// Live tennis set/match win probability via dynamic programming over remaining sets.
function matchProbFromSets(setsNeeded, setsA, setsB, pCurrentSet, pFutureSet) {
  const memo = new Map();
  const solve = (a, b, isFirst) => {
    if (a >= setsNeeded) return 1;
    if (b >= setsNeeded) return 0;
    const key = `${a}|${b}|${isFirst ? 1 : 0}`;
    if (memo.has(key)) return memo.get(key);
    const pSet = isFirst ? pCurrentSet : pFutureSet;
    const val = pSet * solve(a + 1, b, false) + (1 - pSet) * solve(a, b + 1, false);
    memo.set(key, val);
    return val;
  };
  return solve(setsA, setsB, true);
}

// Compute live match win probability and in-match momentum for `playerName`.
export function liveMatchPricing(preProb, comp, playerName) {
  if (!comp) return { prob: preProb, state: null, score: null, walkover: false, retired: false, momentum: 0 };
  const idx = comp.competitors.findIndex((c) => samePlayer(c.name, playerName));
  if (idx === -1) return { prob: preProb, state: null, score: null, walkover: false, retired: false, momentum: 0 };
  const me = comp.competitors[idx];
  const opp = comp.competitors[1 - idx];

  // Format score from this player's perspective.
  const score = me.linescores.length
    ? me.linescores.map((g, i) => `${g}-${opp.linescores[i] ?? 0}`).join(", ")
    : comp.detail || comp.state;

  // Walkover / cancellation prior to first point -> Kalshi resolves to fair price; do not force 0/1.
  if (comp.isWalkover) {
    return { prob: preProb, state: comp.state, score: "Walkover", walkover: true, retired: false, momentum: 0 };
  }

  // Completed match or post-first-point retirement -> official winner resolves to 100c YES.
  if (comp.isFinal && (me.winner || opp.winner)) {
    return {
      prob: me.winner ? 0.995 : 0.005,
      state: "post",
      score: comp.isRetired ? `${score} (Ret.)` : `${score} (Final)`,
      walkover: false,
      retired: comp.isRetired,
      momentum: me.winner ? 1 : -1,
    };
  }

  if (!comp.isLive) {
    return { prob: preProb, state: comp.state, score: comp.detail || "Scheduled", walkover: false, retired: false, momentum: 0 };
  }

  // Live in-play pricing: combine pre-match skill with exact game-by-game DP + recent-set momentum.
  const baseLogit = logit(preProb);
  const completedSets = Math.min(me.linescores.length, opp.linescores.length) - (me.setsWon + opp.setsWon < comp.bestOf ? 1 : 0);
  let lastSetMargin = 0;
  if (completedSets >= 1 && me.linescores[completedSets - 1] !== undefined) {
    lastSetMargin = me.linescores[completedSets - 1] - (opp.linescores[completedSets - 1] ?? 0);
  }
  const gameLead = me.currentGames - opp.currentGames;
  const inMatchMomentum = Math.max(-0.35, Math.min(0.35, 0.06 * lastSetMargin + 0.08 * gameLead));
  const pFutureSet = sigmoid(0.75 * baseLogit + 0.25 * (0.06 * lastSetMargin));
  const pGame = sigmoid(0.33 * logit(pFutureSet) + 0.14 * inMatchMomentum);
  const pTiebreak = sigmoid(1.05 * logit(pFutureSet) + 0.35 * inMatchMomentum);
  const pCurrentSet = setProbFromGames(me.currentGames, opp.currentGames, pGame, pTiebreak);
  const setsNeeded = Math.ceil(comp.bestOf / 2);
  const rawLive = matchProbFromSets(setsNeeded, me.setsWon, opp.setsWon, pCurrentSet, pFutureSet);
  const prob = Math.min(0.99, Math.max(0.01, Math.round(rawLive * 1e6) / 1e6));

  return {
    prob,
    state: "in",
    score,
    walkover: false,
    retired: false,
    momentum: Math.round(inMatchMomentum * 100) / 100,
  };
}
