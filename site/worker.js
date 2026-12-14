// Routes for the live board and the paper-bet dashboard.
//
// The browser cannot call Kalshi directly (Kalshi answers 403 when a browser
// Origin header is present), so this Worker makes every read-only call and
// serves the result from D1.
import { enrichStep } from "./external.js";
import { buildFeed } from "./feed.js";
import { budgetLeft, getJson, resetCalls } from "./kalshi.js";
import { runCycle } from "./engine.js";
import { attachModel } from "./model.js";
import { buildState, exportCsv, health, setPaused } from "./state.js";
import { exportSyncPayload, restoreSyncPayload } from "./sync.js";
import { getSurfacePerformance } from "./performance.js";

const FEED_CACHE_MS = 10 * 1000;

// One feed for both routes: a dashboard load calls /api/state and /api/live together.
let feedCache = { ts: 0, data: null };
let inFlightFeed = null;

async function getFeed(env) {
  const ttl = Number(env.FEED_CACHE_MS ?? FEED_CACHE_MS);
  if (feedCache.data && Date.now() - feedCache.ts < ttl) return feedCache.data;
  if (inFlightFeed) return inFlightFeed;
  inFlightFeed = (async () => {
    resetCalls();
    const data = await buildFeed(env);
    await attachModel(env, data);
    try {
      data.counts.cycle = await runCycle(env, data, { getJson, budgetLeft });
    } catch (err) {
      data.errors.push(`engine: ${err.message}`);
    }
    feedCache = { ts: Date.now(), data };
    return data;
  })();
  try {
    return await inFlightFeed;
  } finally {
    inFlightFeed = null;
  }
}

const json = (body, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/live") return json(await getFeed(env));
      // External pinger: one engine step, so the bot trades with no visitor.
      if (url.pathname === "/api/tick") {
        const data = await getFeed(env);
        return json({
          ...(await health(env)),
          match_markets: data.counts.match_markets || 0,
          priced_markets: data.counts.priced_markets || 0,
          unrated_markets: data.counts.unrated_markets || 0,
          cycle: data.counts.cycle || null,
          errors: (data.errors || []).slice(0, 3),
        });
      }
      // Extra data only: run the news read and one archive file when due. The
      // feed comes from the cache when it is warm, and enrichment makes at most
      // two outbound calls, so the gate never needs to block this route.
      if (url.pathname === "/api/enrich") {
        const data = await getFeed(env);
        const summary = await enrichStep(env, data, { budgetLeft: () => 99 });
        return json({ ...(await health(env)), enrich: summary });
      }
      if (url.pathname === "/api/state") return json(await buildState(env, await getFeed(env)));
      if (url.pathname === "/api/performance/surface") {
        return json(await getSurfacePerformance(env));
      }
      if (url.pathname === "/api/sync/export") {
        return json(await exportSyncPayload(env, feedCache.data));
      }
      if (url.pathname === "/api/sync/restore") {
        if (request.method !== "POST") return json({ error: "POST only" }, 405);
        const body = await request.json();
        return json(await restoreSyncPayload(env, body));
      }
      if (url.pathname === "/api/health") return json(await health(env));
      if (url.pathname === "/api/pause") {
        if (request.method !== "POST") return json({ error: "POST only" }, 405);
        const paused = url.searchParams.get("paused") !== "0";
        await setPaused(env, paused);
        return json({ paused });
      }
      if (url.pathname === "/api/export/archive.json") {
        const archive = await exportSyncPayload(env, feedCache.data);
        return new Response(JSON.stringify(archive, null, 2), {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "content-disposition": "attachment; filename=tennis-bot-archive.json",
            "cache-control": "no-store",
          },
        });
      }
      if (url.pathname === "/api/export/bets.csv" || url.pathname === "/api/export/predictions.csv") {
        const table = url.pathname.includes("bets") ? "bets" : "predictions";
        return new Response(await exportCsv(env, table), {
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": `attachment; filename=${table}.csv`,
            "cache-control": "no-store",
          },
        });
      }
      if (url.pathname === "/api" || url.pathname === "/api/") {
        return json({
          ...(await health(env)),
          endpoints: [
            "/api/health",
            "/api/state",
            "/api/live",
            "/api/tick",
            "/api/enrich",
            "/api/pause",
            "/api/sync/export",
            "/api/sync/restore",
            "/api/export/archive.json",
            "/api/archives",
            "/api/export/bets.csv",
            "/api/export/predictions.csv",
          ],
        });
      }
      if (url.pathname.startsWith("/api/")) {
        return json({ error: `Unknown API endpoint: ${url.pathname}` }, 404);
      }
      return env.ASSETS.fetch(request);
    } catch (err) {
      return json({ error: `${err.name}: ${err.message}` }, 502);
    }
  },
};
