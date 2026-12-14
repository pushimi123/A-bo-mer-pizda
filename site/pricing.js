// Prices, player strength and bet selection. This is the port of
// app/pricing.py, app/ratings.py and app/strategy.py.
//
// quote() and attachModel() are the only price path: the live board reads the
// same rows the engine trades on.
import {
  BETA_DEFAULT,
  ELO_BLEND,
  ELO_K,
  ELO_K_CHALLENGER,
  ELO_K_ITF,
  ELO_MIN_MATCHES,
  ELO_START,
  KELLY_FRACTION,
  MAX_PRICE,
  MAX_STAKE_FRACTION,
  MIN_EDGE,
  MIN_MINUTES_TO_CLOSE,
  MIN_PRICE,
  MIN_STAKE,
  MIN_VOLUME_CONTRACTS,
} from "./config.js";
import { tournamentFromRules } from "./context.js";
import { all, getSetting, round } from "./db.js";

export function dollars(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function centsOf(market, field) {
  const value = dollars(market[`${field}_dollars`]);
  return value === null ? null : Math.round(value * 10000) / 100;
}

export function volumeOf(market) {
  for (const field of ["volume_fp", "volume_24h_fp", "open_interest_fp"]) {
    const value = Number(market[field]);
    if (Number.isFinite(value)) return value;
  }
  return 0;
}

export function playerName(market) {
  for (const field of ["yes_sub_title", "no_sub_title", "title"]) {
    let value = (market[field] || "").trim();
    if (!value) continue;
    for (const suffix of [" wins", " win"]) {
      if (value.toLowerCase().endsWith(suffix)) value = value.slice(0, -suffix.length).trim();
    }
    if (["yes", "no", ""].includes(value.toLowerCase())) continue;
    return value;
  }
  return null;
}

// The one price reader. The board and the engine both use this.
export function quote(market) {
  const bid = centsOf(market, "yes_bid");
  const ask = centsOf(market, "yes_ask");
  const noAsk = centsOf(market, "no_ask");
  const last = centsOf(market, "last_price");
  let mid = null;
  if (bid !== null && ask !== null && ask > 0) mid = Math.round(((bid + ask) / 2) * 100) / 100;
  else if (last !== null && last > 0) mid = last;
  else if (ask !== null) mid = ask;
  else mid = bid;
  return {
    ticker: market.ticker,
    event_ticker: market.event_ticker || null,
    player: playerName(market),
    status: market.status,
    bid,
    ask,
    no_ask: noAsk,
    last,
    mid,
    prev_price: centsOf(market, "previous_price"),
    bid_size: Math.round(Number(market.yes_bid_size_fp) || 0),
    ask_size: Math.round(Number(market.yes_ask_size_fp) || 0),
    volume: Math.round(volumeOf(market)),
    open_interest: Math.round(Number(market.open_interest_fp) || 0),
    close_time: market.close_time || null,
    match_time: market.expected_expiration_time || market.occurrence_datetime || market.close_time || null,
    // The tournament name sits in the rules text: it gives the court surface.
    tournament: tournamentFromRules(market.rules_primary || market.rules || ""),
  };
}

export function playerKey(name) {
  return (name || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’.\-]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ");
}

export function sigmoid(x) {
  if (x >= 0) return 1 / (1 + Math.exp(-x));
  const e = Math.exp(x);
  return e / (1 + e);
}

export function predict(skillA, skillB, beta) {
  return sigmoid(beta * (skillA - skillB));
}

export function feeCents(price, contracts) {
  const p = price / 100;
  const fee = 0.07 * p * (1 - p) * contracts * 100;
  return Math.ceil(Math.round(fee * 1e6) / 1e6);
}

export function tierK(ticker) {
  const text = String(ticker || "").toUpperCase();
  if (text.includes("ITF")) return ELO_K_ITF;
  if (text.includes("CHALLENGER")) return ELO_K_CHALLENGER;
  return ELO_K;
}

// Futures rows -> one strength number per player, in logit units.
export function skillFromFutures(rows) {
  const events = new Map();
  for (const row of rows || []) {
    if (!row.player || row.mid === null || row.mid === undefined) continue;
    const price = row.mid / 100;
    if (!(price > 0 && price < 1)) continue;
    const eventKey = `${row.tour}|${row.event_title}`;
    if (!events.has(eventKey)) events.set(eventKey, new Map());
    const prices = events.get(eventKey);
    const pk = playerKey(row.player);
    if (!prices.has(pk)) prices.set(pk, { name: row.player, tour: row.tour, price });
  }
  const totals = new Map();
  let tournaments = 0;
  for (const [, prices] of events) {
    if (prices.size < 3) continue;
    let total = 0;
    for (const entry of prices.values()) total += entry.price;
    if (total <= 0) continue;
    const logits = [];
    for (const [pk, entry] of prices) {
      const q = Math.min(Math.max(entry.price / total, 0.002), 0.995);
      logits.push([pk, entry.tour, Math.log(q / (1 - q))]);
    }
    const mean = logits.reduce((sum, item) => sum + item[2], 0) / logits.length;
    for (const [pk, tour, value] of logits) {
      const key = `${pk}|${tour}`;
      if (!totals.has(key)) totals.set(key, []);
      totals.get(key).push(value - mean);
    }
    tournaments += 1;
  }
  const skills = new Map();
  for (const [key, values] of totals) skills.set(key, values.reduce((s, v) => s + v, 0) / values.length);
  return { skills, tournaments, players: skills.size };
}
