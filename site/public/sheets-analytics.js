// Pure helpers for Google Sheets 'Matches' and 'Bets' parsing, filtering,
// surface/tournament inference, bot archive diffing, and ROI / Yield / P&L math.

export const MATCHES_TAB = "Matches";
export const BETS_TAB = "Bets";

export const MATCHES_HEADERS = Object.freeze([
  "match_id",
  "date",
  "tournament",
  "surface",
  "tour",
  "player_a",
  "player_b",
  "winner",
  "score",
  "model_prob_a",
  "market_price_a",
  "status",
  "notes",
]);

export const BETS_HEADERS = Object.freeze([
  "bet_id",
  "date",
  "tournament",
  "surface",
  "tour",
  "match",
  "player",
  "side",
  "price",
  "contracts",
  "stake",
  "fee",
  "model_prob",
  "edge",
  "status",
  "payout",
  "pnl",
  "roi_pct",
  "notes",
]);

const CLAY_HINTS =
  /roland garros|french open|rome|roma|internazionali|madrid|monte[\s-]*carlo|barcelona|buenos aires|rio|santiago|cordoba|marrakech|estoril|bucharest|munich|munchen|geneva|lyon|hamburg|bastad|gstaad|kitzbuhel|umag|prague|rabat|strasbourg|palermo|lausanne|iasi|parma|bogota|houston|charleston|blumenau|oeiras|split|tunis|aix[\s-]*en[\s-]*provence|bordeaux|turin|torino|heilbronn|prostejov|perugia|sassuolo|salzburg|braunschweig|trier|verona|banja luka|szczecin|genoa|tulln|seville|lisbon|braga|valencia|antofagasta|lima|guayaquil|montevideo|campinas|curitiba|florianopolis/i;

const GRASS_HINTS =
  /wimbledon|halle|queen'?s|stuttgart|s-?hertogenbosch|rosmalen|eastbourne|mallorca|bad homburg|nottingham|birmingham|berlin|newport|surbiton|ilkley|gaiba/i;

export function inferSurface(explicitSurface, tournamentOrTitle = "") {
  const s = String(explicitSurface || "").trim();
  if (/^clay$/i.test(s)) return "Clay";
  if (/^grass$/i.test(s)) return "Grass";
  if (/^carpet$/i.test(s)) return "Carpet";
  if (/^hard$/i.test(s) && !tournamentOrTitle) return "Hard";
  const text = String(tournamentOrTitle || "");
  if (CLAY_HINTS.test(text)) return "Clay";
  if (GRASS_HINTS.test(text)) return "Grass";
  if (/^hard$/i.test(s)) return "Hard";
  return s || "Hard";
}

export function inferTournament(explicitTournament, eventTitle = "", eventTicker = "") {
  const clean = String(explicitTournament || "").trim();
  if (clean) return clean;
  const title = String(eventTitle || "").trim();
  if (title) {
    const colonIdx = title.indexOf(":");
    if (colonIdx > 2 && colonIdx < 60) {
      return title.slice(0, colonIdx).trim();
    }
    const dashParts = title.split(/\s+[—–-]\s+/);
    if (dashParts.length > 1 && dashParts[0].length > 2) {
      return dashParts[0].trim();
    }
  }
  const ticker = String(eventTicker || "").toUpperCase();
  if (ticker.startsWith("KXATPCHALLENGER")) return "ATP Challenger";
  if (ticker.startsWith("KXWTACHALLENGER")) return "WTA Challenger";
  if (ticker.startsWith("KXITF")) return "ITF Tour";
  if (ticker.startsWith("KXATPMATCH")) return "ATP Tour";
  if (ticker.startsWith("KXWTAMATCH")) return "WTA Tour";
  return title || "Kalshi Tennis";
}

export function parseSpreadsheetId(input) {
  const text = String(input || "").trim();
  if (!text) return "";
  const urlMatch = text.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{10,})/);
  if (urlMatch) return urlMatch[1];
  if (/^[a-zA-Z0-9_-]{10,}$/.test(text)) return text;
  return "";
}

export function estimateFeeDollars(priceCents, contracts) {
  const p = Number(priceCents) / 100;
  const c = Number(contracts);
  if (!(p > 0 && p < 1 && c > 0)) return 0;
  return Math.round(Math.ceil(0.07 * c * p * (1 - p) * 100)) / 100;
}

export function parseNum(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  let text = String(val).trim();
  if (!text || text === "—" || text === "-") return null;
  let neg = false;
  if (text.startsWith("(") && text.endsWith(")")) {
    neg = true;
    text = text.slice(1, -1);
  }
  const isCents = /¢$/.test(text);
  const isPct = /%$/.test(text);
  text = text.replace(/[$,¢%\s,]/g, "");
  const n = Number(text);
  if (!Number.isFinite(n)) return null;
  let out = neg ? -Math.abs(n) : n;
  if (isCents) out = out / 100;
  if (isPct) out = out / 100;
  return out;
}

function normHeader(h) {
  return String(h || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function mapHeaders(headerRow, aliasGroups) {
  const normalized = (headerRow || []).map(normHeader);
  const idxMap = {};
  for (const [canonical, aliases] of Object.entries(aliasGroups)) {
    const idx = normalized.findIndex((h) => aliases.includes(h));
    if (idx !== -1) idxMap[canonical] = idx;
  }
  return idxMap;
}

const MATCH_ALIASES = {
  match_id: ["match_id", "id", "event_ticker", "ticker"],
  date: ["date", "match_date", "created_at", "time"],
  tournament: ["tournament", "event", "series", "league"],
  surface: ["surface", "court"],
  tour: ["tour", "circuit"],
  player_a: ["player_a", "player_1", "player", "home"],
  player_b: ["player_b", "player_2", "opponent", "away"],
  winner: ["winner", "result"],
  score: ["score", "live_score", "final_score"],
  model_prob_a: ["model_prob_a", "model_prob", "model"],
  market_price_a: ["market_price_a", "market_price", "price", "mid"],
  status: ["status", "state"],
  notes: ["notes", "note", "signals"],
};

const BET_ALIASES = {
  bet_id: ["bet_id", "id", "ticker"],
  date: ["date", "created_at", "placed_at", "settled_at"],
  tournament: ["tournament", "event", "series"],
  surface: ["surface", "court"],
  tour: ["tour", "circuit"],
  match: ["match", "event_title", "matchup"],
  player: ["player", "selection", "pick"],
  side: ["side", "direction"],
  price: ["price", "entry_price", "odds"],
  contracts: ["contracts", "qty", "shares", "size"],
  stake: ["stake", "cost", "risk", "wager", "amount"],
  fee: ["fee", "fees"],
  model_prob: ["model_prob", "model"],
  edge: ["edge"],
  status: ["status", "result"],
  payout: ["payout", "return"],
  pnl: ["pnl", "p_l", "profit_loss", "profit"],
  roi_pct: ["roi_pct", "roi"],
  notes: ["notes", "note", "strategy"],
};

export function parseMatchesRows(values) {
  if (!Array.isArray(values) || values.length < 2) return [];
  const idx = mapHeaders(values[0], MATCH_ALIASES);
  const rows = [];
  for (let i = 1; i < values.length; i += 1) {
    const r = values[i] || [];
    if (!r.some((c) => String(c ?? "").trim() !== "")) continue;
    const cell = (k, fallbackPos) => {
      const pos = idx[k] !== undefined ? idx[k] : fallbackPos;
      return pos !== undefined && pos < r.length ? String(r[pos] ?? "").trim() : "";
    };
    const tournament = inferTournament(cell("tournament", 2), cell("notes", 12));
    const surface = inferSurface(cell("surface", 3), tournament);
    rows.push({
      _rowNumber: i + 1,
      match_id: cell("match_id", 0) || `M-ROW-${i + 1}`,
      date: cell("date", 1),
      tournament,
      surface,
      tour: cell("tour", 4) || "ATP",
      player_a: cell("player_a", 5),
      player_b: cell("player_b", 6),
      winner: cell("winner", 7),
      score: cell("score", 8),
      model_prob_a: parseNum(cell("model_prob_a", 9)),
      market_price_a: parseNum(cell("market_price_a", 10)),
      status: (cell("status", 11) || "scheduled").toLowerCase(),
      notes: cell("notes", 12),
    });
  }
  return rows;
}

export function parseBetsRows(values) {
  if (!Array.isArray(values) || values.length < 2) return [];
  const idx = mapHeaders(values[0], BET_ALIASES);
  const rows = [];
  for (let i = 1; i < values.length; i += 1) {
    const r = values[i] || [];
    if (!r.some((c) => String(c ?? "").trim() !== "")) continue;
    const cell = (k, fallbackPos) => {
      const pos = idx[k] !== undefined ? idx[k] : fallbackPos;
      return pos !== undefined && pos < r.length ? String(r[pos] ?? "").trim() : "";
    };
    const match = cell("match", 5);
    const tournament = inferTournament(cell("tournament", 2), match);
    const surface = inferSurface(cell("surface", 3), `${tournament} ${match}`);
    let price = parseNum(cell("price", 8));
    if (price !== null && price > 1 && price <= 100) price = price / 100;
    const contracts = parseNum(cell("contracts", 9));
    const fee = parseNum(cell("fee", 11)) ?? 0;
    let stake = parseNum(cell("stake", 10));
    if (stake === null && price !== null && contracts !== null) {
      stake = Math.round((price * contracts + fee) * 10000) / 10000;
    }
    stake = stake ?? 0;

    const rawStatus = (cell("status", 14) || "open").toLowerCase();
    let payout = parseNum(cell("payout", 15));
    let pnl = parseNum(cell("pnl", 16));
    const isClosed = rawStatus !== "open" && rawStatus !== "pending";

    if (isClosed) {
      if (payout === null) {
        if (rawStatus === "won" || rawStatus === "win") {
          payout = contracts !== null ? contracts : stake * 2;
        } else if (rawStatus === "lost" || rawStatus === "loss") {
          payout = 0;
        } else if (pnl !== null) {
          payout = Math.round((stake + pnl) * 10000) / 10000;
        } else {
          payout = 0;
        }
      }
      if (pnl === null) {
        pnl = Math.round((payout - stake) * 10000) / 10000;
      }
    }

    let roiPct = parseNum(cell("roi_pct", 17));
    if (roiPct === null && isClosed && stake > 0 && pnl !== null) {
      roiPct = pnl / stake;
    }

    rows.push({
      _rowNumber: i + 1,
      bet_id: cell("bet_id", 0) || `B-ROW-${i + 1}`,
      date: cell("date", 1),
      tournament,
      surface,
      tour: cell("tour", 4) || "ATP",
      match,
      player: cell("player", 6),
      side: cell("side", 7).toLowerCase() === "no" ? "no" : "yes",
      price: price ?? 0,
      contracts: contracts ?? 0,
      stake,
      fee,
      model_prob: parseNum(cell("model_prob", 12)),
      edge: parseNum(cell("edge", 13)),
      status: rawStatus,
      isClosed,
      payout,
      pnl,
      roi_pct: roiPct,
      notes: cell("notes", 18),
    });
  }
  return rows;
}

export function collectFilterOptions(bets, matches) {
  const surfaceSet = new Set();
  const tournamentSet = new Set();
  for (const row of [...(bets || []), ...(matches || [])]) {
    if (row.surface) surfaceSet.add(row.surface);
    if (row.tournament) tournamentSet.add(row.tournament);
  }
  const surfaces = ["Hard", "Clay", "Grass", "Carpet"].filter((s) => surfaceSet.has(s));
  for (const s of [...surfaceSet].sort()) {
    if (!surfaces.includes(s)) surfaces.push(s);
  }
  const tournaments = [...tournamentSet].sort((a, b) => a.localeCompare(b));
  return { surfaces, tournaments };
}

export function filterSheetRows(rows, { surface = "All", tournament = "All", query = "" } = {}) {
  const sNorm = String(surface || "All").trim().toLowerCase();
  const tNorm = String(tournament || "All").trim().toLowerCase();
  const qNorm = String(query || "").trim().toLowerCase();
  return (rows || []).filter((row) => {
    if (sNorm && sNorm !== "all" && String(row.surface || "").toLowerCase() !== sNorm) return false;
    if (tNorm && tNorm !== "all" && String(row.tournament || "").toLowerCase() !== tNorm) return false;
    if (qNorm) {
      const hay = `${row.tournament || ""} ${row.surface || ""} ${row.match || ""} ${row.player || ""} ${row.player_a || ""} ${row.player_b || ""} ${row.notes || ""}`.toLowerCase();
      if (!hay.includes(qNorm)) return false;
    }
    return true;
  });
}

export function computeSheetAnalytics(filteredBets, filteredMatches, { startingBankroll = 20, isFiltered = false } = {}) {
  const bets = filteredBets || [];
  const matches = filteredMatches || [];
  let realizedPnl = 0;
  let closedStaked = 0;
  let totalStaked = 0;
  let openStake = 0;
  let openBets = 0;
  let settledBets = 0;
  let wins = 0;
  let losses = 0;
  let totalFees = 0;
  const bySurface = new Map();

  for (const b of bets) {
    const stake = Number(b.stake) || 0;
    const fee = Number(b.fee) || 0;
    totalStaked += stake;
    totalFees += fee;
    const surf = b.surface || "Hard";
    if (!bySurface.has(surf)) {
      bySurface.set(surf, { surface: surf, bets: 0, settled: 0, wins: 0, staked: 0, pnl: 0, matches: 0 });
    }
    const sb = bySurface.get(surf);
    sb.bets += 1;

    if (!b.isClosed) {
      openBets += 1;
      openStake += stake;
      continue;
    }

    const pnl = Number(b.pnl) || 0;
    settledBets += 1;
    closedStaked += stake;
    realizedPnl += pnl;
    const isWin = b.status === "won" || b.status === "win" || pnl > 0;
    if (isWin) wins += 1;
    else losses += 1;

    sb.settled += 1;
    sb.staked += stake;
    sb.pnl += pnl;
    if (isWin) sb.wins += 1;
  }

  for (const m of matches) {
    const surf = m.surface || "Hard";
    if (!bySurface.has(surf)) {
      bySurface.set(surf, { surface: surf, bets: 0, settled: 0, wins: 0, staked: 0, pnl: 0, matches: 0 });
    }
    bySurface.get(surf).matches += 1;
  }

  const r = (v, d = 4) => Math.round(v * 10 ** d) / 10 ** d;
  const yieldRate = closedStaked > 0 ? realizedPnl / closedStaked : null;
  const maxBetStake = bets.reduce((m, b) => Math.max(m, Number(b.stake) || 0), 0);
  const bankrollBase = Math.max(startingBankroll > 0 ? startingBankroll : 20, openStake, maxBetStake);
  const overallRoi = settledBets > 0 && bankrollBase > 0 ? realizedPnl / bankrollBase : null;
  const winRate = settledBets > 0 ? wins / settledBets : null;

  const surfaceBreakdown = [...bySurface.values()]
    .map((entry) => ({
      ...entry,
      staked: r(entry.staked, 2),
      pnl: r(entry.pnl, 2),
      yieldRate: entry.staked > 0 ? entry.pnl / entry.staked : null,
      winRate: entry.settled > 0 ? entry.wins / entry.settled : null,
    }))
    .sort((a, b) => b.bets + b.matches - (a.bets + a.matches));

  return {
    totalBets: bets.length,
    totalMatches: matches.length,
    openBets,
    settledBets,
    wins,
    losses,
    winRate,
    openStake: r(openStake, 2),
    closedStaked: r(closedStaked, 2),
    totalStaked: r(totalStaked, 2),
    totalFees: r(totalFees, 2),
    realizedPnl: r(realizedPnl, 2),
    yieldRate,
    overallRoi,
    bankrollBase: r(bankrollBase, 2),
    surfaceBreakdown,
  };
}

export function formatBetRowForSheet(bet) {
  const stake = Math.round((Number(bet.stake) || 0) * 100) / 100;
  const pnl = bet.pnl === null || bet.pnl === undefined ? "" : Math.round(Number(bet.pnl) * 100) / 100;
  const roi =
    bet.pnl !== null && bet.pnl !== undefined && stake > 0
      ? `${((Number(bet.pnl) / stake) * 100).toFixed(1)}%`
      : "";
  return [
    bet.bet_id || "",
    bet.date || "",
    bet.tournament || "",
    bet.surface || "Hard",
    bet.tour || "ATP",
    bet.match || "",
    bet.player || "",
    String(bet.side || "yes").toUpperCase(),
    Number(bet.price || 0).toFixed(2),
    Number(bet.contracts || 0),
    stake.toFixed(2),
    Number(bet.fee || 0).toFixed(2),
    bet.model_prob === null || bet.model_prob === undefined ? "" : Number(bet.model_prob).toFixed(4),
    bet.edge === null || bet.edge === undefined ? "" : Number(bet.edge).toFixed(4),
    bet.status || "open",
    bet.payout === null || bet.payout === undefined ? "" : Number(bet.payout).toFixed(2),
    pnl === "" ? "" : pnl.toFixed(2),
    roi,
    bet.notes || "",
  ];
}

export function formatMatchRowForSheet(match) {
  return [
    match.match_id || "",
    match.date || "",
    match.tournament || "",
    match.surface || "Hard",
    match.tour || "ATP",
    match.player_a || "",
    match.player_b || "",
    match.winner || "",
    match.score || "",
    match.model_prob_a === null || match.model_prob_a === undefined ? "" : Number(match.model_prob_a).toFixed(4),
    match.market_price_a === null || match.market_price_a === undefined ? "" : Number(match.market_price_a),
    match.status || "scheduled",
    match.notes || "",
  ];
}

// Compute incremental appends and status updates needed to archive bot bets & matches
// into the connected Google Sheet without duplicating rows.
export function planBotArchiveSync(archivePayload, liveMatches, existingBets, existingMatches) {
  const existingBetById = new Map((existingBets || []).map((b) => [String(b.bet_id), b]));
  const existingMatchById = new Map((existingMatches || []).map((m) => [String(m.match_id), m]));

  const liveByEvent = new Map();
  for (const m of liveMatches || []) {
    if (!m.event_ticker) continue;
    if (!liveByEvent.has(m.event_ticker)) liveByEvent.set(m.event_ticker, []);
    liveByEvent.get(m.event_ticker).push(m);
  }

  const betsToAppend = [];
  const betUpdates = [];
  for (const b of archivePayload?.bets || []) {
    const betId = b.bet_id || `${b.market_ticker}__${b.side}`;
    const liveRows = liveByEvent.get(b.event_ticker) || [];
    const liveMatch = liveRows[0] || null;
    const tournament = inferTournament(liveMatch?.tournament, b.event_title, b.event_ticker);
    const surface = inferSurface(b.surface || liveMatch?.surface, `${tournament} ${b.event_title || ""}`);
    const stake = Math.round((Number(b.cost || 0) + Number(b.fee || 0)) * 10000) / 10000;
    const rowObj = {
      bet_id: betId,
      date: String(b.created_at || "").slice(0, 10) || new Date().toISOString().slice(0, 10),
      tournament,
      surface,
      tour: b.tour || "ATP",
      match: b.event_title || b.event_ticker,
      player: b.player || "",
      side: b.side || "yes",
      price: Number(b.price || 0),
      contracts: Number(b.contracts || 0),
      stake,
      fee: Number(b.fee || 0),
      model_prob: b.model_prob,
      edge: b.edge,
      status: b.status || "open",
      payout: b.payout,
      pnl: b.pnl,
      notes: b.strategy || "model",
    };

    const existing = existingBetById.get(String(betId));
    if (!existing) {
      betsToAppend.push(formatBetRowForSheet(rowObj));
    } else if (existing.status === "open" && (rowObj.status === "settled" || rowObj.status === "sold")) {
      betUpdates.push({
        rowNumber: existing._rowNumber,
        values: formatBetRowForSheet(rowObj),
      });
    }
  }

  // Group predictions + live feed matches by event_ticker (1 row per tennis match).
  const candidateMatches = new Map();
  for (const p of archivePayload?.predictions || []) {
    if (!p.event_ticker || !p.player || !p.opponent) continue;
    if (candidateMatches.has(p.event_ticker)) continue;
    const winner = p.outcome === 1 ? p.player : p.outcome === 0 ? p.opponent : "";
    const tournament = inferTournament("", p.event_title, p.event_ticker);
    const surface = inferSurface("", `${tournament} ${p.event_title || ""}`);
    candidateMatches.set(p.event_ticker, {
      match_id: p.event_ticker,
      date: String(p.resolved_at || p.match_time || p.updated_at || "").slice(0, 10) || new Date().toISOString().slice(0, 10),
      tournament,
      surface,
      tour: p.tour || "ATP",
      player_a: p.player,
      player_b: p.opponent,
      winner,
      score: "",
      model_prob_a: p.model_prob,
      market_price_a: p.market_price,
      status: p.outcome === 0 || p.outcome === 1 ? "settled" : "scheduled",
      notes: p.event_title || "",
    });
  }

  for (const [eventTicker, rows] of liveByEvent) {
    if (!rows.length) continue;
    const r0 = rows[0];
    if (!r0.player || !r0.opponent) continue;
    if (candidateMatches.has(eventTicker)) continue;
    const tournament = inferTournament(r0.tournament, r0.event_title, eventTicker);
    const surface = inferSurface(r0.surface, `${tournament} ${r0.event_title || ""}`);
    const status = r0.match_state === "in" ? "live" : r0.match_state === "post" ? "settled" : "scheduled";
    candidateMatches.set(eventTicker, {
      match_id: eventTicker,
      date: String(r0.match_time || r0.close_time || "").slice(0, 10) || new Date().toISOString().slice(0, 10),
      tournament,
      surface,
      tour: r0.tour || "ATP",
      player_a: r0.player,
      player_b: r0.opponent,
      winner: "",
      score: r0.live_score || "",
      model_prob_a: r0.model_prob,
      market_price_a: r0.mid,
      status,
      notes: r0.signals || r0.event_title || "",
    });
  }

  const matchesToAppend = [];
  const matchUpdates = [];
  for (const [matchId, mObj] of candidateMatches) {
    const existing = existingMatchById.get(String(matchId));
    if (!existing) {
      matchesToAppend.push(formatMatchRowForSheet(mObj));
    } else if (existing.status !== "settled" && (mObj.status === "settled" || (mObj.winner && !existing.winner))) {
      matchUpdates.push({
        rowNumber: existing._rowNumber,
        values: formatMatchRowForSheet(mObj),
      });
    }
  }

  return {
    betsToAppend,
    betUpdates,
    matchesToAppend,
    matchUpdates,
  };
}
