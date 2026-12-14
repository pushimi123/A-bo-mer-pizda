// Extra data beyond Kalshi, from free public sources. The engine reads one
// archive file per step, so the Worker call budget holds and the data arrives
// over a few minutes instead of all at once.
//
// Sources:
//  - Tennis match archive (see archive.js): surface, ranking, height, hand,
//    age, head-to-head. CC BY-NC-SA 4.0, non-commercial use.
//  - BBC Sport tennis feed: headlines that flag an injury or a withdrawal.
import { ENRICH_CALLS_PER_STEP, ENRICH_MIN_BUDGET, ENRICH_NEWS_DAYS, ENRICH_NEWS_TTL, ENRICH_SEASON_TTL } from "./config.js";
import { key } from "./context.js";
import { getSetting, log, nowIso, one, run, setSetting } from "./db.js";
import { applySeason, ARCHIVE, fetchText, seasonJobs } from "./archive.js";

const NEWS_URL = "https://feeds.bbci.co.uk/sport/tennis/rss.xml";
const ESPN_NEWS_URLS = [
  "https://site.api.espn.com/apis/site/v2/sports/tennis/atp/news",
  "https://site.api.espn.com/apis/site/v2/sports/tennis/wta/news",
];

export const SOURCES = [
  {
    name: "Tennis match archive (mirror of Jeff Sackmann's data)",
    use: "surface, ranking, height, hand, age, head-to-head",
    licence: "CC BY-NC-SA 4.0",
    url: "https://github.com/Aneeshers/tennis-sackmann-archive",
  },
  {
    name: "BBC Sport tennis feed",
    use: "injury and withdrawal flags",
    licence: "BBC terms, headline links only",
    url: NEWS_URL,
  },
  {
    name: "ESPN Tennis Scoreboard & News",
    use: "live match scores, walkovers, retirements, news",
    licence: "ESPN public scoreboard & news feeds",
    url: "https://site.api.espn.com/apis/site/v2/sports/tennis/atp/scoreboard",
  },
];

const WALKOVER_RE = /\b(walkover|w\/o|withdr\w*|pull(ed|s)? out|ruled out|scratched|forfeit|will not play|won't play)\b/i;
const HURT_RE = /\b(injur\w*|withdr\w*|pull(ed|s)? out|ruled out|out of|surgery|retir\w*|illness|fitness|doubt\w*|sidelined|crocked|walkover|forfeit)\b/i;

function matchNewsArticles(articles, players) {
  const flags = [];
  const surnames = new Map();
  for (const player of players) {
    const words = (player.name || "").split(/\s+/).filter(Boolean);
    const surname = words[words.length - 1];
    if (!surname || surname.length < 4) continue;
    const id = surname.toLowerCase();
    surnames.set(id, (surnames.get(id) || 0) + 1);
  }
  for (const item of articles) {
    const title = item.title || "";
    const body = item.body || "";
    const link = item.link || "";
    if (!title || !HURT_RE.test(`${title} ${body}`)) continue;
    const kind = WALKOVER_RE.test(`${title} ${body}`) ? "walkover" : "injury";
    const haystack = `${title} ${body}`.toLowerCase();
    for (const player of players) {
      const name = player.name || "";
      const words = name.split(/\s+/).filter(Boolean);
      const surname = (words[words.length - 1] || "").toLowerCase();
      if (!surname || surname.length < 4) continue;
      const named = haystack.includes(name.toLowerCase());
      const unique = (surnames.get(surname) || 0) === 1;
      if (named || (unique && haystack.includes(surname))) {
        flags.push({ player, headline: title, link, kind });
      }
    }
  }
  return flags;
}

// Headlines -> injury and withdrawal/walkover flags for players in the live feed.
export function newsFlags(xml, players) {
  const items = [...String(xml).matchAll(/<item>([\s\S]*?)<\/item>/gi)].map((match) => match[1]);
  const text = (block, tag) => {
    const found = block.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i"));
    if (!found) return "";
    return found[1]
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .replace(/<[^>]+>/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/\s+/g, " ")
      .trim();
  };
  const articles = items.map((item) => ({
    title: text(item, "title"),
    body: text(item, "description"),
    link: text(item, "link"),
  }));
  return matchNewsArticles(articles, players);
}

async function refreshNews(env, data, stamp) {
  const players = [];
  const seen = new Set();
  for (const row of data?.matches || []) {
    if (!row.player) continue;
    const id = `${key(row.player)}|${row.tour}`;
    if (seen.has(id)) continue;
    seen.add(id);
    players.push({ name: row.player, tour: row.tour });
  }
  if (!players.length) return 0;

  const flags = [];
  try {
    const xml = await fetchText(NEWS_URL);
    flags.push(...newsFlags(xml, players));
  } catch (err) {
    data.errors.push(`news bbc: ${err.message}`);
  }
  await Promise.all(
    ESPN_NEWS_URLS.map(async (url) => {
      try {
        const res = await fetch(url, {
          headers: { Accept: "application/json", "User-Agent": "kalshi-tennis-board/1.4" },
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) return;
        const json = await res.json();
        const articles = (json.articles || []).map((a) => ({
          title: a.headline || "",
          body: a.description || "",
          link: a.links?.web?.href || "",
        }));
        flags.push(...matchNewsArticles(articles, players));
      } catch (err) {
        data.errors.push(`news espn: ${err.message}`);
      }
    })
  );

  const statements = [];
  for (const flag of flags) {
    statements.push(
      env.DB.prepare(
        "INSERT OR REPLACE INTO player_news(player_key, tour, kind, headline, link, ts) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind(key(flag.player.name), flag.player.tour, flag.kind, flag.headline, flag.link, stamp)
    );
  }
  for (let start = 0; start < statements.length; start += 40) {
    await env.DB.batch(statements.slice(start, start + 40));
  }
  await run(env, "DELETE FROM player_news WHERE ts < ?", [
    new Date(Date.now() - ENRICH_NEWS_DAYS * 86400000).toISOString(),
  ]);
  await setSetting(env, "news_ts", String(Math.floor(Date.now() / 1000)));
  await setSetting(env, "news_flags", String(flags.length));
  if (flags.length) {
    await log(env, "info", `News flags: ${flags.slice(0, 2).map((flag) => flag.headline).join(" · ")}`, stamp);
  }
  return flags.length;
}

// One enrichment step: the news feed when it is due, then one archive file.
export async function enrichStep(env, data, kalshi) {
  if (!env || !env.DB) return null;
  const stamp = nowIso();
  const now = Math.floor(Date.now() / 1000);
  const budget = kalshi && typeof kalshi.budgetLeft === "function" ? kalshi.budgetLeft() : 40;
  if (budget < ENRICH_MIN_BUDGET) return null;
  const summary = { calls: 0, news: 0, season: null, errors: [] };
  const errors = data?.errors || summary.errors;

  if (now - Number(await getSetting(env, "news_ts", "0")) >= ENRICH_NEWS_TTL) {
    summary.news = await refreshNews(env, data, stamp);
    summary.calls += 1;
  }

  for (const job of seasonJobs()) {
    if (summary.calls >= ENRICH_CALLS_PER_STEP) break;
    const setting = `season_${job.name}_ts`;
    if (now - Number(await getSetting(env, setting, "0")) < ENRICH_SEASON_TTL) continue;
    try {
      const text = await fetchText(`${ARCHIVE}/${job.file}`);
      summary.calls += 1;
      const result = await applySeason(env, job.tour, Number(job.name.split("_")[1]), text, stamp);
      await setSetting(env, setting, String(now));
      await setSetting(env, `season_${job.name}_rows`, String(result.matches));
      summary.season = { ...result, file: job.name };
      await log(
        env,
        "info",
        `Extra data: ${job.name} archive read, ${result.matches} matches, ${result.players} players, ${result.tournaments} tournaments`,
        stamp
      );
      break; // one archive file per step
    } catch (err) {
      errors.push(`archive ${job.name}: ${err.message}`);
      summary.errors.push(`${job.name}: ${err.message}`);
      break;
    }
  }

  if (summary.calls) {
    await setSetting(env, "enrich_last", stamp);
    await setSetting(
      env,
      "enrich_summary",
      JSON.stringify({ when: stamp, news: summary.news, season: summary.season ? summary.season.file : null })
    );
  }
  return summary;
}

let countCache = { ts: 0, value: null };

// Counts for the dashboard. Cached for a minute.
export async function enrichSummary(env) {
  if (!env || !env.DB) return { available: false, sources: SOURCES };
  if (countCache.value && Date.now() - countCache.ts < 60000) return countCache.value;
  const [names, profiled, rated, pairs, news, recent, stored] = await Promise.all([
    one(env, "SELECT COUNT(*) AS n FROM surface_names"),
    one(env, "SELECT COUNT(*) AS n FROM player_meta"),
    one(
      env,
      "SELECT COUNT(*) AS n FROM (SELECT player_key FROM player_surface GROUP BY player_key, tour HAVING SUM(matches) >= 8)"
    ),
    one(env, "SELECT COUNT(*) AS n FROM h2h"),
    one(env, "SELECT COUNT(*) AS n FROM player_news"),
    one(env, "SELECT COUNT(DISTINCT player_key) AS n FROM player_recent"),
    getSetting(env, "enrich_summary", ""),
  ]);
  let summary = null;
  try {
    summary = stored ? JSON.parse(stored) : null;
  } catch {
    summary = null;
  }
  const value = {
    available: true,
    tournaments: names ? Number(names.n) : 0,
    profiled_players: profiled ? Number(profiled.n) : 0,
    surface_players: rated ? Number(rated.n) : 0,
    h2h_pairs: pairs ? Number(pairs.n) : 0,
    news_flags: news ? Number(news.n) : 0,
    players_with_results: recent ? Number(recent.n) : 0,
    last_update: (await getSetting(env, "enrich_last", "")) || null,
    summary,
    sources: SOURCES,
  };
  countCache = { ts: Date.now(), value };
  return value;
}
