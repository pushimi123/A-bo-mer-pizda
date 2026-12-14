// Export and idempotent cloud restore/merge helpers for SQLite <-> Firestore sync.
import { BETA_DEFAULT, STARTING_BANKROLL } from "./config.js";
import { all, cashBalance, ensureSchema, getSetting, log, nowIso, one, round, run, setSetting } from "./db.js";
import { openBetValue } from "./trading.js";

export function safeId(raw) {
  return (
    String(raw || "")
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 120) || "item"
  );
}

export async function exportSyncPayload(env, feedData = null) {
  await ensureSchema(env);
  const bets = await all(env, "SELECT * FROM bets ORDER BY id ASC");
  const ledgerRows = await all(env, "SELECT * FROM ledger ORDER BY ts ASC, id ASC");
  const snapshots = (await all(env, "SELECT * FROM snapshots ORDER BY ts DESC, id DESC LIMIT 1000")).reverse();
  const predictions = await all(
    env,
    "SELECT * FROM predictions WHERE outcome IS NOT NULL AND model_prob IS NOT NULL ORDER BY resolved_at DESC LIMIT 1000"
  );

  const cash = await cashBalance(env);
  const open = feedData ? await openBetValue(env, feedData) : { value: 0, exposure: 0 };
  const realizedRow = await one(env, "SELECT COALESCE(SUM(pnl), 0) AS s FROM bets WHERE status IN ('settled', 'sold')");
  const realized = realizedRow ? round(Number(realizedRow.s), 4) : 0;
  const equity = round(cash + (feedData ? open.value : 0), 4);
  const paused = (await getSetting(env, "paused", "0")) === "1";
  const beta = Number(await getSetting(env, "beta", String(BETA_DEFAULT))) || BETA_DEFAULT;

  const ledgerCounts = new Map();
  const ledger = ledgerRows.slice(-1000).map((row) => {
    const base = safeId(`${row.ts}_${row.kind}_${Math.round(Number(row.amount) * 10000)}_${Math.round(Number(row.balance) * 10000)}`);
    const seen = (ledgerCounts.get(base) || 0) + 1;
    ledgerCounts.set(base, seen);
    const entry_id = seen === 1 ? base : safeId(`${base}_${seen}`);
    return { ...row, entry_id };
  });

  const snapCounts = new Map();
  const mappedSnapshots = snapshots.map((row) => {
    const base = safeId(row.ts);
    const seen = (snapCounts.get(base) || 0) + 1;
    snapCounts.set(base, seen);
    const snap_id = seen === 1 ? base : safeId(`${base}_${seen}`);
    return { ...row, snap_id };
  });

  return {
    summary: {
      cash: round(cash, 4),
      realized,
      equity,
      starting_bankroll: STARTING_BANKROLL,
      paused,
      beta: round(beta, 5),
      bet_count: bets.length,
      settled_count: bets.filter((b) => b.status === "settled" || b.status === "sold").length,
      ledger_count: ledgerRows.length,
      snapshot_count: snapshots.length,
      pred_count: predictions.length,
    },
    bets: bets.map((b) => ({
      ...b,
      strategy: b.strategy || "model",
      bet_id: safeId(`${b.market_ticker}__${b.side}`),
    })),
    ledger,
    snapshots: mappedSnapshots,
    predictions: predictions.map((p) => ({
      ...p,
      pred_id: safeId(p.market_ticker),
    })),
  };
}

export async function restoreSyncPayload(env, payload = {}) {
  await ensureSchema(env);
  const incomingBets = Array.isArray(payload.bets) ? payload.bets : [];
  const incomingLedger = Array.isArray(payload.ledger) ? payload.ledger : [];
  const incomingSnapshots = Array.isArray(payload.snapshots) ? payload.snapshots : [];
  const incomingPreds = Array.isArray(payload.predictions) ? payload.predictions : [];
  const profile = payload.profile && typeof payload.profile === "object" ? payload.profile : null;

  let betsAdded = 0;
  let betsUpdated = 0;
  let ledgerAdded = 0;
  let snapshotsAdded = 0;
  let predsAdded = 0;

  const existingBets = await all(env, "SELECT * FROM bets");
  const betMap = new Map(existingBets.map((b) => [`${b.market_ticker}|${b.side}`, b]));

  for (const b of incomingBets) {
    const marketTicker = b?.market_ticker || b?.marketTicker;
    const eventTicker = b?.event_ticker || b?.eventTicker;
    const side = b?.side;
    if (!b || !marketTicker || !side || !eventTicker) continue;
    const key = `${marketTicker}|${side}`;
    const local = betMap.get(key);
    if (!local) {
      const res = await run(
        env,
        `INSERT OR IGNORE INTO bets(
          created_at, event_ticker, market_ticker, tour, event_title, player,
          side, price, contracts, cost, fee, model_prob, edge, status,
          payout, pnl, settled_at, strategy, arb_group, surface
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          b.created_at || b.createdAtStr || nowIso(),
          eventTicker,
          marketTicker,
          b.tour || "ATP",
          b.event_title || b.eventTitle || eventTicker,
          b.player || "",
          side,
          Number(b.price),
          Number(b.contracts),
          Number(b.cost),
          Number(b.fee || 0),
          b.model_prob ?? b.modelProb ?? null,
          b.edge ?? null,
          b.status || "open",
          b.payout ?? null,
          b.pnl ?? null,
          b.settled_at || b.settledAtStr || null,
          b.strategy || "model",
          b.arb_group ?? b.arbGroup ?? null,
          b.surface || "Hard",
        ]
      );
      if (res?.meta?.changes) {
        betsAdded += 1;
        betMap.set(key, {
          ...b,
          market_ticker: marketTicker,
          event_ticker: eventTicker,
          side,
        });
      }
    } else if (local.status === "open" && (b.status === "settled" || b.status === "sold")) {
      const res = await run(
        env,
        "UPDATE bets SET status = ?, payout = ?, pnl = ?, settled_at = ?, strategy = COALESCE(?, strategy), arb_group = COALESCE(?, arb_group) WHERE id = ? AND status = 'open'",
        [
          b.status,
          b.payout ?? 0,
          b.pnl ?? 0,
          b.settled_at || b.settledAtStr || nowIso(),
          b.strategy || null,
          b.arb_group ?? b.arbGroup ?? null,
          local.id,
        ]
      );
      if (res?.meta?.changes) betsUpdated += 1;
    }
  }

  // Reconcile ledger entries and enforce exact cash balance accounting identity.
  const localLedger = await all(env, "SELECT ts, kind, amount, balance, note FROM ledger");
  const seenLedger = new Set(
    localLedger.map((r) => `${r.ts}|${r.kind}|${round(Number(r.amount), 2)}|${String(r.note || "")}`)
  );
  const sortedLedger = [...incomingLedger].sort((a, b) =>
    String(a.ts || a.tsStr || "").localeCompare(String(b.ts || b.tsStr || ""))
  );
  for (const row of sortedLedger) {
    const ts = row.ts || row.tsStr;
    const kind = row.kind;
    const amount = Number(row.amount);
    const balance = Number(row.balance);
    const note = String(row.note || "");
    if (!ts || !kind || Number.isNaN(amount) || Number.isNaN(balance)) continue;
    const sig = `${ts}|${kind}|${round(amount, 2)}|${note}`;
    if (seenLedger.has(sig)) continue;
    await run(env, "INSERT INTO ledger(ts, kind, amount, balance, note) VALUES (?, ?, ?, ?, ?)", [
      ts,
      kind,
      amount,
      balance,
      note.slice(0, 300),
    ]);
    seenLedger.add(sig);
    ledgerAdded += 1;
  }

  if (betsAdded > 0 || betsUpdated > 0 || ledgerAdded > 0) {
    const allBets = await all(env, "SELECT status, cost, fee, payout FROM bets");
    const spent = allBets.reduce((s, b) => s + Number(b.cost || 0) + Number(b.fee || 0), 0);
    const paid = allBets.reduce(
      (s, b) => s + (b.status === "settled" || b.status === "sold" ? Number(b.payout || 0) : 0),
      0
    );
    const reconciledCash = round(Math.max(0, STARTING_BANKROLL - spent + paid), 4);
    const latestLedger = await one(env, "SELECT id, balance FROM ledger ORDER BY ts DESC, id DESC LIMIT 1");
    if (!latestLedger || Math.abs(Number(latestLedger.balance) - reconciledCash) > 0.005) {
      const stamp = nowIso();
      await run(env, "INSERT INTO ledger(ts, kind, amount, balance, note) VALUES (?, 'deposit', ?, ?, ?)", [
        stamp,
        0,
        reconciledCash,
        "Cloud portfolio sync reconciliation",
      ]);
    }
  }

  // Merge equity snapshots deduplicated by timestamp.
  const localSnaps = new Set((await all(env, "SELECT ts FROM snapshots")).map((s) => s.ts));
  const sortedSnaps = [...incomingSnapshots].sort((a, b) =>
    String(a.ts || a.tsStr || "").localeCompare(String(b.ts || b.tsStr || ""))
  );
  for (const s of sortedSnaps) {
    const ts = s.ts || s.tsStr;
    if (!ts || localSnaps.has(ts)) continue;
    await run(env, "INSERT INTO snapshots(ts, cash, equity, open_exposure, realized) VALUES (?, ?, ?, ?, ?)", [
      ts,
      Number(s.cash ?? STARTING_BANKROLL),
      Number(s.equity ?? STARTING_BANKROLL),
      Number(s.open_exposure ?? s.openExposure ?? 0),
      Number(s.realized ?? 0),
    ]);
    localSnaps.add(ts);
    snapshotsAdded += 1;
  }

  // Merge resolved predictions for Brier/calibration continuity.
  for (const p of incomingPreds) {
    const ticker = p.market_ticker || p.marketTicker;
    const eventTicker = p.event_ticker || p.eventTicker;
    if (!ticker || !eventTicker || (p.outcome !== 0 && p.outcome !== 1)) continue;
    const existing = await one(env, "SELECT outcome FROM predictions WHERE market_ticker = ?", [ticker]);
    if (existing && existing.outcome !== null && existing.outcome !== undefined) continue;
    await run(
      env,
      `INSERT INTO predictions(
        market_ticker, event_ticker, tour, event_title, player, opponent,
        side_skill_diff, model_prob, market_price, close_time, match_time,
        updated_at, outcome, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(market_ticker) DO UPDATE SET
        outcome = COALESCE(predictions.outcome, excluded.outcome),
        resolved_at = COALESCE(predictions.resolved_at, excluded.resolved_at)`,
      [
        ticker,
        eventTicker,
        p.tour || "ATP",
        p.event_title || p.eventTitle || eventTicker,
        p.player || "",
        p.opponent || null,
        Number(p.side_skill_diff ?? p.sideSkillDiff ?? 0),
        Number(p.model_prob ?? p.modelProb ?? 0.5),
        Number(p.market_price ?? p.marketPrice ?? 50),
        p.close_time || p.closeTime || null,
        p.match_time || p.matchTime || null,
        p.updated_at || p.updatedAtStr || nowIso(),
        Number(p.outcome),
        p.resolved_at || p.resolvedAtStr || nowIso(),
      ]
    );
    predsAdded += 1;
  }

  if (profile) {
    if (typeof profile.beta === "number" && profile.beta > 0.1 && profile.beta < 20) {
      const localBeta = Number(await getSetting(env, "beta", String(BETA_DEFAULT)));
      if (Math.abs(localBeta - BETA_DEFAULT) < 0.001 && Math.abs(profile.beta - BETA_DEFAULT) > 0.001) {
        await setSetting(env, "beta", String(profile.beta));
      }
    }
    if (payload.applyPaused === true && typeof profile.paused === "boolean") {
      await setSetting(env, "paused", profile.paused ? "1" : "0");
    }
  }

  if (betsAdded || betsUpdated || snapshotsAdded || predsAdded) {
    await log(
      env,
      "info",
      `Cloud sync merged ${betsAdded} bet(s), updated ${betsUpdated}, +${snapshotsAdded} snapshots, +${predsAdded} outcomes`,
      nowIso()
    );
  }

  return {
    ok: true,
    bets_added: betsAdded,
    bets_updated: betsUpdated,
    ledger_added: ledgerAdded,
    snapshots_added: snapshotsAdded,
    preds_added: predsAdded,
  };
}
