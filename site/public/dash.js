// Dashboard entry: read /api/state, paint every card, keep it fresh.
import { $, fmtEdge, fmtMoney, fmtPct, fmtSigned, trendClass } from "./dash-format.js";
import { renderCalibration, renderChart } from "./dash-charts.js";
import { renderContext, renderHistory, renderLog, renderOpenBets, renderWatchlist } from "./dash-tables.js";
import { refreshLive, renderStatus } from "./dash-live.js";
import {
  forceSyncNow,
  initFirebaseSync,
  isCloudSignedIn,
  notifyStateRendered,
  signInCloud,
  signOutCloud,
} from "./firebase-sync.js";
import { initSheetsWorkspace, notifyBotStateForSheets } from "./sheets-sync.js";

let cloudSyncState = { signedIn: false, workspaceConnected: false, hasFirestore: false, syncing: false, synced: false, error: null };
let lastBackupSig = "";

function render(state) {
  const bank = state.bankroll;
  $("kpiEquity").textContent = fmtMoney(bank.equity);
  $("kpiEquity").className = trendClass(bank.equity - bank.starting);
  $("kpiRoi").textContent = `${fmtEdge(bank.roi)} vs $${bank.starting.toFixed(0)} start`;
  $("kpiRoi").className = `hint ${trendClass(bank.equity - bank.starting)}`;
  $("kpiCash").textContent = fmtMoney(bank.cash);
  $("kpiRealized").textContent = fmtSigned(bank.realized);
  $("kpiRealized").className = trendClass(bank.realized);
  $("kpiWins").textContent = bank.settled_bets
    ? `${bank.wins} won of ${bank.settled_bets} · win rate ${fmtPct(bank.win_rate)}`
    : "no closed bets yet";
  $("kpiExposure").textContent = fmtMoney(bank.exposure);
  $("kpiOpen").textContent = bank.open_bets
    ? `${bank.open_bets} open bet${bank.open_bets > 1 ? "s" : ""}`
    : "no open bets";
  $("kpiUnrealized").textContent = fmtSigned(bank.unrealized);
  $("kpiUnrealized").className = trendClass(bank.unrealized);
  $("kpiTracked").textContent = state.learning.tracked_markets;
  const bot = state.bot;
  const singles = bot.priced_markets + bot.unrated_markets;
  $("kpiRated").textContent = singles
    ? `${bot.priced_markets} of ${singles} singles markets priced`
    : `${state.learning.rated_players} players rated`;
  $("coverageLine").textContent = singles
    ? `Rating coverage: ${bot.priced_markets} of ${singles} live singles match markets priced (${fmtPct(
        bot.coverage,
        0
      )}), so ${bot.unrated_markets} still wait for a rating. Elo history: ${bot.seed_done} of ${
        bot.seed_total
      } tennis series seeded. The bot prices a match only when both players have one.${
        bot.doubles_markets ? ` ${bot.doubles_markets} doubles markets are not priced.` : ""
      }`
    : `Elo history: ${bot.seed_done} of ${bot.seed_total} tennis series seeded.`;

  renderStatus(state);
  renderChart(state.equity_curve, bank.starting);
  renderCalibration(state.calibration);
  const brier = state.learning.brier;
  $("brierText").textContent =
    brier === null ? "no results yet" : `Brier ${brier.toFixed(3)} · ${state.learning.samples} calls`;
  $("learningFoot").textContent =
    `Model scale β ${state.learning.beta.toFixed(2)} · ${state.learning.samples} resolved predictions · ` +
    `${state.learning.rated_players} rated players. White line = observed win rate, bar = predicted.`;

  renderOpenBets(state.open_bets);
  renderWatchlist(state.watchlist, state.bot);
  renderContext(state.context_markets || [], state.enrich, state.bot);
  renderHistory(state.history);
  renderLog(state.log);

  const p = state.params;
  $("paramsLine").textContent =
    `Rules: pre-match net edge ≥ ${fmtPct(p.min_edge, 1)} with Elo confirm ≥ +${fmtPct(
      p.min_elo_edge_confirm ?? 0.01,
      1
    )} (lock ≥ ${fmtPct(p.min_lock_edge ?? 0.03, 1)} · live ≥ ${fmtPct(
      p.min_live_edge ?? 0.025,
      1
    )} · arb ≥ ${fmtPct(p.min_arb_edge ?? 0.02, 1)}) · pre-match ${fmtPct(p.min_prematch_price ?? p.min_price)}–${fmtPct(
      p.max_price
    )} (max ${p.max_prematch_bets ?? 6}, vol ≥ ${p.min_prematch_volume ?? 25}) · ` +
    `live/arb ${fmtPct(p.min_price)}–97% · ${fmtPct(p.live_cash_reserve ?? 0.45)} cash reserve for live/arb · ` +
    `max spread ${p.max_prematch_spread_cents ?? 6}¢ pre / ${p.max_spread_cents ?? 12}¢ live · ${Math.round(
      (p.kelly_fraction ?? 0.35) * 100
    )}% Kelly capped at ${fmtPct(p.max_stake_fraction, 1)} of equity · max ${p.max_open_bets} open bets · ` +
    `pre-match ≥ ${p.min_minutes_to_close >= 60 ? `${Math.round(p.min_minutes_to_close / 60)}h` : `${p.min_minutes_to_close}m`} before close · ` +
    `sell at +${fmtPct(p.take_profit_return, 0)} when edge is gone · stop multi-contract in-play bets at −${fmtPct(
      p.stop_loss_return,
      0
    )} if edge breaks · Kalshi fees included (7% × p × (1-p)).`;

  const notice = $("notice");
  if (state.account && state.account.error) {
    notice.textContent = `Kalshi account: ${state.account.error} — paper trading continues.`;
  } else if (cloudSyncState.error) {
    notice.textContent = `Simulated ${fmtMoney(bank.starting)} bankroll · Sync paused (${cloudSyncState.error}) — click "Sync retry".`;
  } else if (cloudSyncState.signedIn && cloudSyncState.workspaceConnected) {
    notice.textContent = `Simulated ${fmtMoney(bank.starting)} bankroll · Google account connected — Google Sheets archiving & Drive access active.`;
  } else if (cloudSyncState.signedIn && cloudSyncState.synced) {
    notice.textContent = `Simulated ${fmtMoney(bank.starting)} bankroll · Cloud sync active.`;
  } else {
    notice.textContent = `Simulated ${fmtMoney(bank.starting)} bankroll · Local archive active. Sign in with Google to connect Google Sheets & Drive.`;
  }
  notifyBotStateForSheets(state);
  notifyStateRendered(state);
  if (state.bankroll && state.bankroll.total_bets > 0) {
    const sig = `${bank.total_bets}|${bank.settled_bets}|${bank.cash}|${state.paused}|${state.equity_curve?.length || 0}|${state.learning?.samples || 0}`;
    if (sig !== lastBackupSig) {
      lastBackupSig = sig;
      backupToLocalStorage();
    }
  }
}

async function backupToLocalStorage() {
  try {
    const res = await fetch("/api/sync/export", { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    const nextBets = data?.summary?.bet_count || 0;
    const nextSettled = data?.summary?.settled_count || 0;
    const rawPrev = localStorage.getItem("kalshi_tennis_portfolio_backup");
    if (rawPrev) {
      try {
        const prev = JSON.parse(rawPrev);
        const prevBets = prev?.summary?.bet_count || 0;
        const prevSettled = prev?.summary?.settled_count || 0;
        if (nextBets < prevBets || (nextBets === prevBets && nextSettled < prevSettled)) {
          return;
        }
      } catch {}
    }
    localStorage.setItem("kalshi_tennis_portfolio_backup", JSON.stringify(data));
  } catch (e) {}
}

async function checkAndRestoreLocalBackup() {
  try {
    const raw = localStorage.getItem("kalshi_tennis_portfolio_backup");
    if (!raw) return;
    const backup = JSON.parse(raw);
    if (!backup || !backup.summary || backup.summary.bet_count === 0) return;

    const res = await fetch("/api/state", { cache: "no-store" });
    if (!res.ok) return;
    const state = await res.json();
    const serverBetCount = state.bankroll?.total_bets || 0;
    const serverSettledCount = state.bankroll?.settled_bets || 0;
    const serverSnapCount = state.equity_curve?.length || 0;

    if (
      serverBetCount < (backup.summary.bet_count || 0) ||
      serverSettledCount < (backup.summary.settled_count || 0) ||
      serverSnapCount < (backup.summary.snapshot_count || 0)
    ) {
      const restoreRes = await fetch("/api/sync/restore", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(backup),
      });
      if (restoreRes.ok) {
        console.log("Restored history from browser backup.");
      }
    }
  } catch (e) {
    console.warn("Restore backup error:", e);
  }
}

let refreshTimer = null;

async function refresh() {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  try {
    const res = await fetch("/api/state", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    render(await res.json());
  } catch (err) {
    $("liveText").textContent = "cannot reach bot";
    $("liveState").querySelector(".dot").className = "dot bad";
  } finally {
    refreshTimer = setTimeout(refresh, document.hidden ? 60000 : 15000);
  }
}

$("pauseBtn").addEventListener("click", async () => {
  const paused = $("pauseBtn").textContent === "Pause";
  await fetch(`/api/pause?paused=${paused ? 1 : 0}`, { method: "POST" });
  refresh();
});

const authBtn = $("authBtn");
if (authBtn) {
  authBtn.addEventListener("click", async () => {
    try {
      if (cloudSyncState.error && isCloudSignedIn()) {
        await forceSyncNow();
      } else if (isCloudSignedIn() && cloudSyncState.workspaceConnected) {
        await signOutCloud();
      } else {
        await signInCloud();
      }
    } catch (err) {
      cloudSyncState = { ...cloudSyncState, error: err.message || "Sign-in failed" };
      authBtn.title = err.message || "Sign-in failed";
      refresh();
    }
  });
}

initSheetsWorkspace();

initFirebaseSync({
  onRemoteUpdate: () => refresh(),
  onAuthStatus: ({ signedIn, workspaceConnected, hasFirestore, syncing, synced, error, user }) => {
    cloudSyncState = {
      signedIn: Boolean(signedIn),
      workspaceConnected: Boolean(workspaceConnected),
      hasFirestore: Boolean(hasFirestore),
      syncing: Boolean(syncing),
      synced: Boolean(synced),
      error: error || null,
    };
    if (!authBtn) return;
    if (!signedIn) {
      authBtn.textContent = "Sign in with Google";
      authBtn.title = "Sign in with Google to connect Google Sheets & Drive";
      return;
    }
    const label = (user?.displayName || user?.email || "Google").split(" ")[0];
    if (syncing) authBtn.textContent = "Syncing…";
    else if (error) authBtn.textContent = "Sync retry";
    else if (!workspaceConnected) authBtn.textContent = `Connect Sheets · ${label}`;
    else authBtn.textContent = `Google · ${label}`;
    authBtn.title = error ? `Sync error: ${error}` : `Signed in as ${user?.email || "Google user"}`;
  },
}).catch((err) => console.warn("Cloud sync init failed:", err.message));

checkAndRestoreLocalBackup().then(() => {
  refresh();
  refreshLive();
});

