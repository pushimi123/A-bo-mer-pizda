// Read-only Kalshi Trade API client with a hard call budget.
// One Worker invocation may make about 20 outbound requests, so every caller
// checks budgetLeft() before it spends another one.
import { KALSHI_ENV } from "./config.js";

export const BASE =
  KALSHI_ENV === "demo"
    ? "https://external-api.demo.kalshi.co/trade-api/v2"
    : "https://external-api.kalshi.com/trade-api/v2";
export const MAX_CALLS = 35;
const PACE_MS = 120;

let callsMade = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function resetCalls() {
  callsMade = 0;
}

export function budgetLeft() {
  return MAX_CALLS - callsMade;
}

export async function getJson(path, params) {
  if (callsMade >= MAX_CALLS) throw new Error(`Too many subrequests: ${path} skipped`);
  const url = new URL(BASE + path);
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (callsMade >= MAX_CALLS) throw new Error(`Too many subrequests: ${path} skipped`);
    if (callsMade > 0) await sleep(PACE_MS);
    callsMade += 1;
    let res;
    try {
      res = await fetch(url.toString(), {
        headers: { Accept: "application/json", "User-Agent": "kalshi-tennis-board/1.2" },
        signal: AbortSignal.timeout(10000),
      });
    } catch (err) {
      if (attempt < 2 && callsMade < MAX_CALLS) {
        await sleep(500 * (attempt + 1));
        continue;
      }
      throw new Error(`${path} -> ${err.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 2 && callsMade < MAX_CALLS) {
      await res.body?.cancel();
      await sleep(res.status === 429 ? 900 : 500 * (attempt + 1));
      continue;
    }
    if (!res.ok) {
      const body = (await res.text()).slice(0, 200);
      throw new Error(`${path} -> HTTP ${res.status}: ${body}`);
    }
    return res.json();
  }
  throw new Error(`${path} -> HTTP retry limit reached`);
}
