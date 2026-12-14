// One trading step. A Site has no process, so one Worker request runs one step,
// at most once a minute: settle, seed history, sell exits, price, trade, snapshot.
import { BETA_DEFAULT, CYCLE_SECONDS, PREDICT_SECONDS, SNAPSHOT_SECONDS } from "./config.js";
import { ensureSchema, getSetting, log, nowIso, one, setSetting } from "./db.js";
import { resetContextCache } from "./signals.js";
import { enrichStep } from "./external.js";
import { attachModel } from "./model.js";
import { seedElo } from "./seeding.js";
import { settle } from "./settle.js";
import { fitBeta, manageOpen, recordPredictions, snapshot, trade, tradeArb } from "./trading.js";

async function recordTicks(env, data, stamp) {
  const rows = (data.matches || []).filter((r) => r.ticker && r.mid !== null && r.mid !== undefined);
  for (let start = 0; start < rows.length; start += 40) {
    const stmts = rows.slice(start, start + 40).map((r) =>
      env.DB.prepare(
        `INSERT INTO market_ticks(market_ticker, mid, volume, updated_at, anchor_mid, anchor_ts)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(market_ticker) DO UPDATE SET
           mid = excluded.mid,
           volume = excluded.volume,
           updated_at = excluded.updated_at,
           anchor_mid = CASE
             WHEN market_ticks.anchor_ts IS NULL OR (strftime('%s', excluded.updated_at) - strftime('%s', market_ticks.anchor_ts)) >= 180
             THEN market_ticks.mid
             ELSE market_ticks.anchor_mid
           END,
           anchor_ts = CASE
             WHEN market_ticks.anchor_ts IS NULL OR (strftime('%s', excluded.updated_at) - strftime('%s', market_ticks.anchor_ts)) >= 180
             THEN excluded.updated_at
             ELSE market_ticks.anchor_ts
           END`
      ).bind(r.ticker, r.mid, r.volume || 0, stamp, r.mid, stamp)
    );
    await env.DB.batch(stmts);
  }
}

export async function runCycle(env, data, kalshi) {
  if (!env || !env.DB) return null;
  await ensureSchema(env);
  const stamp = nowIso();
  const now = Math.floor(Date.now() / 1000);
  const paused = (await getSetting(env, "paused", "0")) === "1";
  const last = Number(await getSetting(env, "last_cycle_ts", "0")) || 0;
  if (paused || now - last < CYCLE_SECONDS) return null;
  await setSetting(env, "last_cycle_ts", String(now));
  await setSetting(env, "last_cycle", stamp);
  await setSetting(env, "cycles", String((Number(await getSetting(env, "cycles", "0")) || 0) + 1));

  // The caller may already have priced the feed; do not price it twice.
  const model =
    data.counts && data.counts.beta !== undefined
      ? { beta: Number(data.counts.beta) || BETA_DEFAULT }
      : await attachModel(env, data);

  const settled = await settle(env, kalshi, data, stamp);
  let seededPlayers = 0;
  try {
    const seed = await seedElo(env, kalshi, data, stamp);
    seededPlayers = seed.players;
    await setSetting(env, "seed_done", String(seed.done));
    await setSetting(env, "seed_total", String(seed.total));
    await setSetting(env, "seed_pending", String(seed.pending ?? 0));
  } catch (err) {
    data.errors.push(`elo seed: ${err.message}`);
  }
  // New ratings or new results change the model probabilities; recompute before trading and storing predictions.
  if (settled > 0 || seededPlayers > 0) {
    resetContextCache();
    await attachModel(env, data);
    await setSetting(env, "predicted_at", "0");
  }

  // Sell on a stop or a take profit before any new bet takes the cash.
  const exits = await manageOpen(env, data, stamp);

  const publishedAt = Number(await getSetting(env, "predicted_at", "0")) || 0;
  if (now - publishedAt >= PREDICT_SECONDS) {
    const written = await recordPredictions(env, data, stamp);
    await setSetting(env, "predicted_at", String(now));
    const lastPriceLog = Number(await getSetting(env, "price_log_ts", "0")) || 0;
    if (written > 0 && now - lastPriceLog >= 300) {
      await log(env, "info", `Priced ${written} open tennis market(s)`, stamp);
      await setSetting(env, "price_log_ts", String(now));
    }
  }

  const arbPlaced = await tradeArb(env, data, stamp);
  const placed = arbPlaced + (await trade(env, data, stamp));
  await recordTicks(env, data, stamp);

  const outcomes = await one(
    env,
    "SELECT COUNT(*) AS n FROM predictions WHERE outcome IS NOT NULL AND side_skill_diff IS NOT NULL"
  );
  const samples = outcomes ? Number(outcomes.n) : 0;
  const fittedAt = Number(await getSetting(env, "beta_fit_n", "0")) || 0;
  if (samples >= 40 && samples - fittedAt >= 25) {
    const beta = await fitBeta(env);
    if (beta) {
      await setSetting(env, "beta", beta.toFixed(5));
      await setSetting(env, "beta_fit_n", String(samples));
      await log(env, "info", `Model refit: beta=${beta.toFixed(3)} on ${samples} outcomes`, stamp);
      model.beta = beta;
    }
  }

  const lastSnapshot = Number(await getSetting(env, "snapshot_ts", "0")) || 0;
  if (now - lastSnapshot >= SNAPSHOT_SECONDS) {
    await snapshot(env, data, stamp);
    await setSetting(env, "snapshot_ts", String(now));
  }

  // Extra data for the next price: news now, one archive file per step.
  let enrich = null;
  try {
    enrich = await enrichStep(env, data, kalshi);
  } catch (err) {
    data.errors.push(`extra data: ${err.message}`);
  }
  if (enrich && enrich.calls) resetContextCache();
  await setSetting(env, "surface_known", String(data.counts.surface_known || 0));
  await setSetting(env, "signal_markets", String(data.counts.signal_markets || 0));
  await setSetting(env, "form_known", String(data.counts.form_known || 0));
  await setSetting(env, "live_matches", String(data.counts.live_matches || 0));
  await setSetting(env, "walkovers", String(data.counts.walkovers || 0));

  await setSetting(env, "open_markets", String(data.counts.match_markets || 0));
  await setSetting(env, "priced_markets", String(data.counts.priced_markets || 0));
  await setSetting(env, "unrated_markets", String(data.counts.unrated_markets || 0));
  await setSetting(env, "doubles_markets", String(data.counts.doubles_markets || 0));
  await setSetting(env, "open_events", String(data.counts.match_events || 0));
  await setSetting(env, "series_checked", String(data.counts.series_total || 0));
  await setSetting(env, "rated_players", String(data.counts.rated_players || 0));
  await setSetting(env, "beta", String(model.beta));
  const apiErrors = (data.errors || []).filter((e) => !/^(news |espn |archive |extra data:)/i.test(e));
  await setSetting(env, "last_error", apiErrors.length ? apiErrors.slice(0, 3).join(" · ") : "");
  await setSetting(env, "last_error_ts", apiErrors.length ? stamp : "");

  return { placed, settled, sold: exits.sold, enrich };
}
