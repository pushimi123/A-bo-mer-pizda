// Performance breakdown over time grouped by tournament surface type (Clay, Grass, Hard).
import { all, ensureSchema, round } from "./db.js";

export async function getSurfacePerformance(env) {
  if (!env || !env.DB) return { points: [], summary: { Hard: 0, Clay: 0, Grass: 0, Other: 0 } };
  await ensureSchema(env);
  const bets = await all(
    env,
    "SELECT created_at, settled_at, pnl, surface, event_title FROM bets WHERE status IN ('settled', 'sold') ORDER BY COALESCE(settled_at, created_at) ASC"
  );
  if (!bets.length) {
    return { points: [], summary: { Hard: 0, Clay: 0, Grass: 0, Other: 0 } };
  }

  let runningHard = 0;
  let runningClay = 0;
  let runningGrass = 0;
  let runningOther = 0;

  const pointsMap = new Map();

  for (const bet of bets) {
    const ts = (bet.settled_at || bet.created_at || "").slice(0, 10);
    if (!ts) continue;
    const pnl = Number(bet.pnl) || 0;
    const surf = (bet.surface || "").trim();
    if (surf === "Clay") runningClay += pnl;
    else if (surf === "Grass") runningGrass += pnl;
    else if (surf === "Hard") runningHard += pnl;
    else runningOther += pnl;

    pointsMap.set(ts, {
      date: ts.slice(5),
      Hard: round(runningHard, 2),
      Clay: round(runningClay, 2),
      Grass: round(runningGrass, 2),
      Other: round(runningOther, 2),
    });
  }

  const points = [...pointsMap.values()];
  return {
    points,
    summary: {
      Hard: round(runningHard, 2),
      Clay: round(runningClay, 2),
      Grass: round(runningGrass, 2),
      Other: round(runningOther, 2),
    },
  };
}
