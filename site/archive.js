// The tennis match archive: one season CSV per tour per year. It gives court
// surface, ranking, height, hand, age and head-to-head.
//
// Source: an archival mirror of Jeff Sackmann's ATP/WTA data, CC BY-NC-SA 4.0.
// Paper trading is non-commercial use. The mirror ends in May 2026, so these
// are long-run records, not this season's matches.
import { key } from "./context.js";
import { nowIso } from "./db.js";

export const ARCHIVE = "https://raw.githubusercontent.com/Aneeshers/tennis-sackmann-archive/main";
const FETCH_TIMEOUT_MS = 20000;

export async function fetchText(url) {
  const res = await fetch(url, {
    headers: {
      Accept: "text/csv, application/xml, text/xml, */*",
      "User-Agent": "kalshi-tennis-board/1.3 (+paper trading research)",
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.text();
}

export function seasonJobs(now = new Date()) {
  const year = now.getUTCFullYear();
  const jobs = [];
  for (const tour of ["atp", "wta"]) {
    for (const value of [year, year - 1]) {
      jobs.push({ name: `${tour}_${value}`, tour: tour.toUpperCase(), file: `${tour}/${tour}_matches_${value}.csv` });
    }
  }
  return jobs;
}

// A small CSV reader: quoted fields, doubled quotes, CRLF.
export function parseCsv(text) {
  const rows = [];
  let field = "";
  let row = [];
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (char !== "\r") field += char;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const toObjects = (rows) => {
  if (rows.length < 2) return [];
  const head = rows[0].map((name) => name.trim().toLowerCase());
  const out = [];
  for (const row of rows.slice(1)) {
    if (!row.length || (row.length === 1 && !row[0])) continue;
    const item = {};
    for (let i = 0; i < head.length; i += 1) item[head[i]] = row[i] === undefined ? "" : row[i];
    out.push(item);
  }
  return out;
};

const number = (value) => {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const dayOf = (value) => {
  const text = String(value || "");
  if (/^\d{8}$/.test(text)) return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  return null;
};

async function writeAll(env, statements) {
  for (let start = 0; start < statements.length; start += 40) {
    await env.DB.batch(statements.slice(start, start + 40));
  }
}

// One season file -> per-surface records, player profiles, head-to-head and
// the tournament surface table. Writes are additive, so the caller reads a
// file at most once a day.
export async function applySeason(env, tour, year, text, stamp = nowIso()) {
  const rows = toObjects(parseCsv(text));
  if (!rows.length) return { matches: 0, players: 0, pairs: 0, tournaments: 0 };

  const players = new Map();
  const pairs = new Map();
  const tournaments = new Map();

  const addPlayer = (name, surface, won, row, side) => {
    const id = key(name);
    if (!id) return;
    if (!players.has(id)) {
      players.set(id, { name, surfaces: new Map(), matches: 0, wins: 0, last: "", meta: {} });
    }
    const player = players.get(id);
    player.matches += 1;
    player.wins += won ? 1 : 0;
    if (surface) {
      if (!player.surfaces.has(surface)) player.surfaces.set(surface, { n: 0, w: 0 });
      const record = player.surfaces.get(surface);
      record.n += 1;
      record.w += won ? 1 : 0;
    }
    const day = dayOf(row.tourney_date);
    if (day && day >= player.last) {
      player.last = day;
      player.meta = {
        rank: number(row[`${side}_rank`]),
        hand: row[`${side}_hand`] || null,
        height: number(row[`${side}_ht`]),
        age: number(row[`${side}_age`]),
      };
    }
  };

  for (const row of rows) {
    const surface = (row.surface || "").trim() || null;
    const winner = row.winner_name;
    const loser = row.loser_name;
    if (!winner || !loser) continue;
    if (row.tourney_name && surface) tournaments.set(row.tourney_name, surface);
    addPlayer(winner, surface, true, row, "winner");
    addPlayer(loser, surface, false, row, "loser");
    const a = key(winner);
    const b = key(loser);
    if (a && b) {
      const first = a <= b ? a : b;
      const second = a <= b ? b : a;
      const id = `${first}|${second}`;
      if (!pairs.has(id)) pairs.set(id, { first, second, a_wins: 0, b_wins: 0 });
      const pair = pairs.get(id);
      if (a === first) pair.a_wins += 1;
      else pair.b_wins += 1;
    }
  }

  const statements = [];
  for (const [id, player] of players) {
    for (const [surface, record] of player.surfaces) {
      statements.push(
        env.DB.prepare(
          `INSERT INTO player_surface(player_key, tour, surface, matches, wins, updated_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(player_key, tour, surface) DO UPDATE SET
             matches = matches + excluded.matches, wins = wins + excluded.wins, updated_at = excluded.updated_at`
        ).bind(id, tour, surface, record.n, record.w, stamp)
      );
    }
    statements.push(
      env.DB.prepare(
        `INSERT INTO player_meta(player_key, tour, player, rank, hand, height, age, last_match, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(player_key, tour) DO UPDATE SET
           player = excluded.player, rank = excluded.rank, hand = excluded.hand, height = excluded.height,
           age = excluded.age, last_match = excluded.last_match, updated_at = excluded.updated_at
         WHERE excluded.last_match >= player_meta.last_match`
      ).bind(
        id,
        tour,
        player.name,
        player.meta.rank ?? null,
        player.meta.hand ?? null,
        player.meta.height ?? null,
        player.meta.age ?? null,
        player.last || null,
        stamp
      )
    );
  }
  for (const pair of pairs.values()) {
    if (pair.a_wins + pair.b_wins < 2) continue; // one meeting says little
    statements.push(
      env.DB.prepare(
        `INSERT INTO h2h(a_key, b_key, tour, a_wins, b_wins, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(a_key, b_key, tour) DO UPDATE SET
           a_wins = a_wins + excluded.a_wins, b_wins = b_wins + excluded.b_wins, updated_at = excluded.updated_at`
      ).bind(pair.first, pair.second, tour, pair.a_wins, pair.b_wins, stamp)
    );
  }
  for (const [name, surface] of tournaments) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO surface_names(name, tour, surface, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(name, tour) DO UPDATE SET surface = excluded.surface, updated_at = excluded.updated_at`
      ).bind(name.toLowerCase().trim(), tour, surface, stamp)
    );
  }
  await writeAll(env, statements);
  return { matches: rows.length, players: players.size, pairs: pairs.size, tournaments: tournaments.size, tour, year };
}
