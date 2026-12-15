// Google Drive & Google Sheets API integration for archiving tennis matches
// ('Matches' tab) and bets ('Bets' tab), adding new entries, filtering by
// surface/tournament, and auto-calculating ROI, yield, and P&L.
import { $, escapeHtml, fmtEdge, fmtMoney, fmtPct, fmtSigned, trendClass } from "./dash-format.js";
import {
  clearAccessToken,
  getAccessToken,
  getCurrentUser,
  onAuthStatusChange,
  signInCloud,
} from "./firebase-sync.js";
import {
  BETS_HEADERS,
  BETS_TAB,
  MATCHES_HEADERS,
  MATCHES_TAB,
  collectFilterOptions,
  computeSheetAnalytics,
  estimateFeeDollars,
  filterSheetRows,
  formatBetRowForSheet,
  formatMatchRowForSheet,
  inferSurface,
  inferTournament,
  parseBetsRows,
  parseMatchesRows,
  parseSpreadsheetId,
  planBotArchiveSync,
} from "./sheets-analytics.js";

class AuthExpiredError extends Error {
  constructor(message = "Google session expired. Please sign in with Google again.") {
    super(message);
    this.name = "AuthExpiredError";
  }
}

let currentAuthState = { signedIn: false, workspaceConnected: false, user: null };
let latestBotState = null;
let driveFiles = [];
let connectedMeta = null; // { spreadsheetId, title, url, sheets: [{ sheetId, title }] }
let sheetBets = [];
let sheetMatches = [];
let activeViewTab = "bets";
let activeFilters = { surface: "All", tournament: "All", query: "" };
let isLoadingSheet = false;
let initializedUi = false;

const sheetPrefKey = (uid) => `kalshi_tennis_connected_sheet_${uid || "default"}`;

function loadSavedSheetPref(uid) {
  try {
    const raw = localStorage.getItem(sheetPrefKey(uid));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveSheetPref(uid, info) {
  try {
    if (!info || !info.spreadsheetId) {
      localStorage.removeItem(sheetPrefKey(uid));
    } else {
      localStorage.setItem(
        sheetPrefKey(uid),
        JSON.stringify({ spreadsheetId: info.spreadsheetId, title: info.title || "", url: info.url || "" })
      );
    }
  } catch {}
}

function setSheetNotice(message = "", kind = "info") {
  const el = $("sheetsNotice");
  if (!el) return;
  if (!message) {
    el.hidden = true;
    el.textContent = "";
    el.className = "sheets-notice";
    return;
  }
  el.hidden = false;
  el.textContent = message;
  el.className = `sheets-notice ${kind}`;
}

function confirmSheetMutation({ title, description, details = [], confirmLabel = "Confirm" }) {
  const modal = $("confirmModal");
  if (!modal) return Promise.resolve(false);
  $("confirmTitle").textContent = title || "Confirm Google Sheets update";
  $("confirmDesc").textContent = description || "";
  const list = $("confirmDetails");
  if (details.length) {
    list.hidden = false;
    list.innerHTML = details.map((d) => `<li>${escapeHtml(d)}</li>`).join("");
  } else {
    list.hidden = true;
    list.innerHTML = "";
  }
  const okBtn = $("confirmOk");
  const cancelBtn = $("confirmCancel");
  okBtn.textContent = confirmLabel;
  modal.hidden = false;

  return new Promise((resolve) => {
    const cleanup = (answer) => {
      modal.hidden = true;
      okBtn.removeEventListener("click", onOk);
      cancelBtn.removeEventListener("click", onCancel);
      modal.removeEventListener("click", onBackdrop);
      document.removeEventListener("keydown", onKey);
      resolve(answer);
    };
    const onOk = () => cleanup(true);
    const onCancel = () => cleanup(false);
    const onBackdrop = (e) => {
      if (e.target === modal) cleanup(false);
    };
    const onKey = (e) => {
      if (e.key === "Escape") cleanup(false);
    };
    okBtn.addEventListener("click", onOk);
    cancelBtn.addEventListener("click", onCancel);
    modal.addEventListener("click", onBackdrop);
    document.addEventListener("keydown", onKey);
  });
}

async function workspaceFetch(url, options = {}) {
  const token = getAccessToken();
  if (!token) throw new AuthExpiredError("Sign in with Google to access Google Drive and Google Sheets.");
  const headers = new Headers(options.headers || {});
  headers.set("Authorization", `Bearer ${token}`);
  if (options.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401) {
    clearAccessToken();
    throw new AuthExpiredError("Google Sheets session expired. Click Sign in with Google to reconnect.");
  }
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text };
  }
  if (!res.ok) {
    const msg = body?.error?.message || body?.error || `Google API HTTP ${res.status}`;
    throw new Error(msg);
  }
  return body;
}

async function listDriveSpreadsheets(search = "") {
  const parts = ["mimeType='application/vnd.google-apps.spreadsheet'", "trashed=false"];
  const cleaned = String(search || "").trim().replace(/['\\]/g, "");
  if (cleaned) {
    parts.push(`name contains '${cleaned}'`);
  }
  const q = encodeURIComponent(parts.join(" and "));
  const fields = encodeURIComponent("files(id,name,modifiedTime,webViewLink)");
  const data = await workspaceFetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=${fields}&orderBy=modifiedTime desc&pageSize=30`
  );
  return data.files || [];
}

async function fetchSpreadsheetMeta(spreadsheetId) {
  const fields = encodeURIComponent("spreadsheetId,spreadsheetUrl,properties.title,sheets(properties(sheetId,title,index))");
  const data = await workspaceFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=${fields}`
  );
  return {
    spreadsheetId: data.spreadsheetId,
    title: data.properties?.title || "Google Sheet",
    url: data.spreadsheetUrl || `https://docs.google.com/spreadsheets/d/${data.spreadsheetId}/edit`,
    sheets: (data.sheets || []).map((s) => ({
      sheetId: s.properties?.sheetId,
      title: s.properties?.title || "",
    })),
  };
}

async function readTabValues(spreadsheetId, tabTitle) {
  const range = encodeURIComponent(`'${tabTitle}'!A1:Z5000`);
  const data = await workspaceFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${range}`
  );
  return data.values || [];
}

async function createSpreadsheetWithTabs(title) {
  const body = {
    properties: { title: title || "Tennis Paper Bot Archive" },
    sheets: [
      { properties: { title: MATCHES_TAB, gridProperties: { frozenRowCount: 1 } } },
      { properties: { title: BETS_TAB, gridProperties: { frozenRowCount: 1 } } },
    ],
  };
  const created = await workspaceFetch("https://sheets.googleapis.com/v4/spreadsheets", {
    method: "POST",
    body: JSON.stringify(body),
  });
  const spreadsheetId = created.spreadsheetId;
  await workspaceFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values:batchUpdate`,
    {
      method: "POST",
      body: JSON.stringify({
        valueInputOption: "USER_ENTERED",
        data: [
          { range: `'${MATCHES_TAB}'!A1:M1`, values: [MATCHES_HEADERS] },
          { range: `'${BETS_TAB}'!A1:S1`, values: [BETS_HEADERS] },
        ],
      }),
    }
  );
  return fetchSpreadsheetMeta(spreadsheetId);
}

async function ensureTabsAndHeaders(meta) {
  const existingTitles = new Set((meta.sheets || []).map((s) => s.title));
  const requests = [];
  if (!existingTitles.has(MATCHES_TAB)) {
    requests.push({ addSheet: { properties: { title: MATCHES_TAB, gridProperties: { frozenRowCount: 1 } } } });
  }
  if (!existingTitles.has(BETS_TAB)) {
    requests.push({ addSheet: { properties: { title: BETS_TAB, gridProperties: { frozenRowCount: 1 } } } });
  }
  if (requests.length) {
    await workspaceFetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(meta.spreadsheetId)}:batchUpdate`,
      {
        method: "POST",
        body: JSON.stringify({ requests }),
      }
    );
  }
  const [matchesRaw, betsRaw] = await Promise.all([
    readTabValues(meta.spreadsheetId, MATCHES_TAB).catch(() => []),
    readTabValues(meta.spreadsheetId, BETS_TAB).catch(() => []),
  ]);
  const headerWrites = [];
  if (!matchesRaw.length) {
    headerWrites.push({ range: `'${MATCHES_TAB}'!A1:M1`, values: [MATCHES_HEADERS] });
  }
  if (!betsRaw.length) {
    headerWrites.push({ range: `'${BETS_TAB}'!A1:S1`, values: [BETS_HEADERS] });
  }
  if (headerWrites.length) {
    await workspaceFetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(meta.spreadsheetId)}/values:batchUpdate`,
      {
        method: "POST",
        body: JSON.stringify({ valueInputOption: "USER_ENTERED", data: headerWrites }),
      }
    );
  }
  return fetchSpreadsheetMeta(meta.spreadsheetId);
}

async function appendRowsToTab(spreadsheetId, tabTitle, rows) {
  if (!rows.length) return;
  const range = encodeURIComponent(`'${tabTitle}'!A1`);
  await workspaceFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${range}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
    {
      method: "POST",
      body: JSON.stringify({ values: rows }),
    }
  );
}

async function batchUpdateTabRows(spreadsheetId, dataRanges) {
  if (!dataRanges.length) return;
  await workspaceFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values:batchUpdate`,
    {
      method: "POST",
      body: JSON.stringify({
        valueInputOption: "USER_ENTERED",
        data: dataRanges,
      }),
    }
  );
}

async function loadDriveList(search = "") {
  const select = $("driveSheetSelect");
  if (!select) return;
  try {
    driveFiles = await listDriveSpreadsheets(search);
    renderDriveOptions();
  } catch (err) {
    if (err instanceof AuthExpiredError) {
      setSheetNotice(err.message, "warn");
    } else {
      setSheetNotice(`Could not list Drive sheets: ${err.message}`, "error");
    }
  }
}

function renderDriveOptions() {
  const select = $("driveSheetSelect");
  if (!select) return;
  const selectedId = connectedMeta?.spreadsheetId || "";
  if (!driveFiles.length) {
    select.innerHTML = `<option value="">No spreadsheets found in Drive — create one or paste an ID</option>`;
    return;
  }
  const opts = [`<option value="">Choose a Google Sheet from Drive…</option>`];
  for (const f of driveFiles) {
    const sel = f.id === selectedId ? " selected" : "";
    const datePart = f.modifiedTime ? ` (${new Date(f.modifiedTime).toLocaleDateString()})` : "";
    opts.push(`<option value="${escapeHtml(f.id)}"${sel}>${escapeHtml(f.name)}${escapeHtml(datePart)}</option>`);
  }
  if (selectedId && !driveFiles.some((f) => f.id === selectedId)) {
    opts.push(`<option value="${escapeHtml(selectedId)}" selected>${escapeHtml(connectedMeta?.title || selectedId)}</option>`);
  }
  select.innerHTML = opts.join("");
}

async function connectAndLoadSpreadsheet(spreadsheetId) {
  if (!spreadsheetId) return;
  isLoadingSheet = true;
  renderSheetsPanel();
  try {
    const meta = await fetchSpreadsheetMeta(spreadsheetId);
    connectedMeta = meta;
    saveSheetPref(currentAuthState.user?.uid, meta);

    const sheetNames = new Set(meta.sheets.map((s) => s.title));
    const hasMatches = sheetNames.has(MATCHES_TAB);
    const hasBets = sheetNames.has(BETS_TAB);

    const [matchesRaw, betsRaw] = await Promise.all([
      hasMatches ? readTabValues(spreadsheetId, MATCHES_TAB) : Promise.resolve([]),
      hasBets ? readTabValues(spreadsheetId, BETS_TAB) : Promise.resolve([]),
    ]);

    sheetMatches = parseMatchesRows(matchesRaw);
    sheetBets = parseBetsRows(betsRaw);

    const needsTabs = !hasMatches || !hasBets || !matchesRaw.length || !betsRaw.length;
    const banner = $("initTabsBanner");
    if (banner) {
      banner.hidden = !needsTabs;
      const missing = [];
      if (!hasMatches || !matchesRaw.length) missing.push(`'${MATCHES_TAB}'`);
      if (!hasBets || !betsRaw.length) missing.push(`'${BETS_TAB}'`);
      $("initTabsText").textContent = `This spreadsheet is missing headers/tabs for ${missing.join(" and ")}. Initialize them without touching existing tabs?`;
    }

    setSheetNotice("");
    renderDriveOptions();
  } catch (err) {
    if (err instanceof AuthExpiredError) {
      setSheetNotice(err.message, "warn");
    } else {
      setSheetNotice(`Could not load spreadsheet: ${err.message}`, "error");
    }
  } finally {
    isLoadingSheet = false;
    renderSheetsPanel();
  }
}

function renderFilterDropdowns() {
  const { surfaces, tournaments } = collectFilterOptions(sheetBets, sheetMatches);
  const surfSel = $("sheetFilterSurface");
  const tourSel = $("sheetFilterTournament");
  if (surfSel) {
    if (activeFilters.surface !== "All" && !surfaces.includes(activeFilters.surface)) {
      activeFilters.surface = "All";
    }
    surfSel.innerHTML = [
      `<option value="All">All surfaces</option>`,
      ...surfaces.map(
        (s) => `<option value="${escapeHtml(s)}"${activeFilters.surface === s ? " selected" : ""}>${escapeHtml(s)}</option>`
      ),
    ].join("");
  }
  if (tourSel) {
    if (activeFilters.tournament !== "All" && !tournaments.includes(activeFilters.tournament)) {
      activeFilters.tournament = "All";
    }
    tourSel.innerHTML = [
      `<option value="All">All tournaments (${tournaments.length})</option>`,
      ...tournaments.map(
        (t) => `<option value="${escapeHtml(t)}"${activeFilters.tournament === t ? " selected" : ""}>${escapeHtml(t)}</option>`
      ),
    ].join("");
  }
  const datalist = $("sheetTournamentSuggestions");
  if (datalist) {
    datalist.innerHTML = tournaments.map((t) => `<option value="${escapeHtml(t)}"></option>`).join("");
  }
}

function renderSheetAnalyticsAndTables() {
  if (!connectedMeta) return;
  renderFilterDropdowns();

  const filteredBets = filterSheetRows(sheetBets, activeFilters);
  const filteredMatches = filterSheetRows(sheetMatches, activeFilters);
  const isFiltered = activeFilters.surface !== "All" || activeFilters.tournament !== "All" || Boolean(activeFilters.query);
  const startingBankroll = latestBotState?.bankroll?.starting || 20;
  const stats = computeSheetAnalytics(filteredBets, filteredMatches, { startingBankroll, isFiltered });

  const pnlEl = $("sheetKpiPnl");
  pnlEl.textContent = stats.settledBets ? fmtSigned(stats.realizedPnl) : "—";
  pnlEl.className = trendClass(stats.realizedPnl);
  $("sheetKpiPnlHint").textContent = stats.settledBets
    ? `${stats.wins} won / ${stats.settledBets} settled`
    : `${stats.openBets} open bet(s)`;

  const yieldEl = $("sheetKpiYield");
  yieldEl.textContent = stats.yieldRate === null ? "—" : fmtEdge(stats.yieldRate);
  yieldEl.className = stats.yieldRate === null ? "" : trendClass(stats.yieldRate);
  $("sheetKpiYieldHint").textContent = stats.closedStaked > 0 ? `on ${fmtMoney(stats.closedStaked)} staked` : "needs settled bets";

  const roiEl = $("sheetKpiRoi");
  roiEl.textContent = stats.overallRoi === null ? "—" : fmtEdge(stats.overallRoi);
  roiEl.className = stats.overallRoi === null ? "" : trendClass(stats.overallRoi);
  $("sheetKpiRoiHint").textContent = `vs ${fmtMoney(stats.bankrollBase)} capital`;

  $("sheetKpiWinRate").textContent = stats.winRate === null ? "—" : fmtPct(stats.winRate, 1);
  $("sheetKpiWinHint").textContent = stats.settledBets
    ? `${stats.wins}W-${stats.losses}L · fees ${fmtMoney(stats.totalFees)}`
    : "no closed bets";

  $("sheetKpiCounts").textContent = `${stats.totalMatches}M · ${stats.totalBets}B`;
  $("sheetKpiOpenHint").textContent = stats.openBets
    ? `${stats.openBets} open (${fmtMoney(stats.openStake)})`
    : "all settled";

  // Surface strip
  const strip = $("sheetSurfaceStrip");
  if (strip) {
    if (!stats.surfaceBreakdown.length && !sheetBets.length && !sheetMatches.length) {
      strip.hidden = true;
      strip.innerHTML = "";
    } else {
      strip.hidden = false;
      const allChip = `<button type="button" class="surface-chip${activeFilters.surface === "All" ? " active" : ""}" data-surf="All">All surfaces</button>`;
      const chips = stats.surfaceBreakdown.map((s) => {
        const active = activeFilters.surface === s.surface ? " active" : "";
        const yText = s.yieldRate === null ? "" : ` · ${fmtEdge(s.yieldRate)}`;
        const pText = s.settled > 0 ? ` · ${fmtSigned(s.pnl)}` : "";
        return `<button type="button" class="surface-chip${active}" data-surf="${escapeHtml(s.surface)}">${escapeHtml(
          s.surface
        )} <span class="muted">${s.matches}M/${s.bets}B${escapeHtml(pText)}${escapeHtml(yText)}</span></button>`;
      });
      strip.innerHTML = allChip + chips.join("");
    }
  }

  // Tab buttons
  $("tabBetsBtn").textContent = `Bets tab (${filteredBets.length})`;
  $("tabMatchesBtn").textContent = `Matches tab (${filteredMatches.length})`;
  $("tabBetsBtn").classList.toggle("active", activeViewTab === "bets");
  $("tabMatchesBtn").classList.toggle("active", activeViewTab === "matches");
  $("sheetBetsWrap").hidden = activeViewTab !== "bets";
  $("sheetMatchesWrap").hidden = activeViewTab !== "matches";

  // Render Bets table
  const betsTable = $("sheetBetsTable");
  const betsEmpty = $("sheetBetsEmpty");
  if (!filteredBets.length) {
    betsTable.innerHTML = "";
    betsEmpty.hidden = false;
    betsEmpty.textContent = sheetBets.length
      ? "No bets match the selected surface or tournament filter."
      : "No bets in the 'Bets' tab yet. Archive bot data or add a new bet above.";
  } else {
    betsEmpty.hidden = true;
    const sorted = [...filteredBets].reverse();
    betsTable.innerHTML = `
      <thead><tr>
        <th>Date</th><th>Tournament</th><th>Surface</th><th>Match</th><th>Pick</th>
        <th class="right">Price</th><th class="right">Contracts</th><th class="right">Stake</th>
        <th>Status</th><th class="right">Payout</th><th class="right">P&amp;L</th><th class="right">ROI</th><th>Action</th>
      </tr></thead>
      <tbody>${sorted
        .map((b) => {
          const settleButtons = !b.isClosed
            ? `<button type="button" class="mini-btn good" data-settle-row="${b._rowNumber}" data-settle-outcome="won">Won</button>
               <button type="button" class="mini-btn bad" data-settle-row="${b._rowNumber}" data-settle-outcome="lost">Lost</button>`
            : `<span class="muted">—</span>`;
          return `<tr>
            <td class="muted num">${escapeHtml(b.date || "—")}</td>
            <td>${escapeHtml(b.tournament)} <span class="pill tour">${escapeHtml(b.tour)}</span></td>
            <td>${escapeHtml(b.surface)}</td>
            <td class="title-cell">${escapeHtml(b.match || b.bet_id)}</td>
            <td><span class="pill ${b.side}">${b.side.toUpperCase()}</span> ${escapeHtml(b.player)}</td>
            <td class="right num">${(b.price * 100).toFixed(0)}¢</td>
            <td class="right num">${b.contracts}</td>
            <td class="right num">${fmtMoney(b.stake)}</td>
            <td><span class="pill ${b.isClosed ? (b.pnl >= 0 ? "yes" : "no") : "tour"}">${escapeHtml(b.status)}</span></td>
            <td class="right num">${b.payout === null || b.payout === undefined ? "—" : fmtMoney(b.payout)}</td>
            <td class="right num ${b.pnl === null || b.pnl === undefined ? "" : trendClass(b.pnl)}">${
              b.pnl === null || b.pnl === undefined ? "—" : fmtSigned(b.pnl)
            }</td>
            <td class="right num ${b.roi_pct === null || b.roi_pct === undefined ? "" : trendClass(b.roi_pct)}">${
              b.roi_pct === null || b.roi_pct === undefined ? "—" : fmtEdge(b.roi_pct)
            }</td>
            <td class="num">${settleButtons}</td>
          </tr>`;
        })
        .join("")}</tbody>`;
  }

  // Render Matches table
  const matchesTable = $("sheetMatchesTable");
  const matchesEmpty = $("sheetMatchesEmpty");
  if (!filteredMatches.length) {
    matchesTable.innerHTML = "";
    matchesEmpty.hidden = false;
    matchesEmpty.textContent = sheetMatches.length
      ? "No matches match the selected surface or tournament filter."
      : "No matches in the 'Matches' tab yet. Archive bot data or add a new match above.";
  } else {
    matchesEmpty.hidden = true;
    const sorted = [...filteredMatches].reverse();
    matchesTable.innerHTML = `
      <thead><tr>
        <th>Date</th><th>Tournament</th><th>Surface</th><th>Tour</th><th>Player A</th><th>Player B</th>
        <th>Winner</th><th>Score</th><th class="right">Model A</th><th class="right">Price A</th><th>Status</th>
      </tr></thead>
      <tbody>${sorted
        .map(
          (m) => `<tr>
          <td class="muted num">${escapeHtml(m.date || "—")}</td>
          <td>${escapeHtml(m.tournament)}</td>
          <td>${escapeHtml(m.surface)}</td>
          <td><span class="pill tour">${escapeHtml(m.tour)}</span></td>
          <td class="title-cell">${escapeHtml(m.player_a)}</td>
          <td>${escapeHtml(m.player_b)}</td>
          <td class="${m.winner ? "up" : "muted"}">${escapeHtml(m.winner || "—")}</td>
          <td class="muted">${escapeHtml(m.score || "—")}</td>
          <td class="right num">${m.model_prob_a === null ? "—" : fmtPct(m.model_prob_a <= 1 ? m.model_prob_a : m.model_prob_a / 100, 1)}</td>
          <td class="right num">${m.market_price_a === null ? "—" : `${Math.round(m.market_price_a <= 1 ? m.market_price_a * 100 : m.market_price_a)}¢`}</td>
          <td><span class="pill tour">${escapeHtml(m.status)}</span></td>
        </tr>`
        )
        .join("")}</tbody>`;
  }
}

function renderSheetsPanel() {
  const gate = $("sheetsAuthGate");
  const workspace = $("sheetsWorkspace");
  const connectedBar = $("sheetsConnectedBar");
  const contentArea = $("sheetsContentArea");
  const openLink = $("sheetsOpenLink");
  const metaLabel = $("sheetsMeta");
  const authMsg = $("sheetsAuthMsg");
  if (!gate || !workspace) return;

  const hasToken = Boolean(getAccessToken());
  if (!hasToken) {
    gate.hidden = false;
    workspace.hidden = true;
    if (openLink) openLink.hidden = true;
    if (currentAuthState.signedIn && currentAuthState.user?.email) {
      metaLabel.textContent = "reconnect Google Sheets";
      authMsg.textContent = `Signed in as ${currentAuthState.user.email} — click Sign in with Google to activate Google Sheets & Drive for this session.`;
    } else {
      metaLabel.textContent = "sign in required";
      authMsg.textContent =
        "Connect Google Drive & Google Sheets to archive matches in the 'Matches' tab and bets in the 'Bets' tab, add entries, filter by surface or tournament, and calculate ROI, yield, and P&L.";
    }
    return;
  }

  gate.hidden = true;
  workspace.hidden = false;

  if (isLoadingSheet) {
    metaLabel.textContent = "loading sheet…";
  } else if (connectedMeta) {
    metaLabel.textContent = `${connectedMeta.title} · ${sheetMatches.length} matches, ${sheetBets.length} bets`;
  } else {
    metaLabel.textContent = `${driveFiles.length} sheet(s) in Drive`;
  }

  if (openLink) {
    if (connectedMeta?.url) {
      openLink.href = connectedMeta.url;
      openLink.hidden = false;
    } else {
      openLink.hidden = true;
    }
  }

  if (connectedBar) connectedBar.hidden = !connectedMeta;
  if (contentArea) contentArea.hidden = !connectedMeta;
  if (connectedMeta) {
    $("connectedSheetTitle").textContent = connectedMeta.title;
    renderSheetAnalyticsAndTables();
  }
}

function updateAddBetPreview() {
  const preview = $("addBetPreview");
  if (!preview) return;
  const cents = Number($("betFormPrice")?.value || 0);
  const contracts = Number($("betFormContracts")?.value || 0);
  const feeInput = $("betFormFee")?.value;
  const status = $("betFormStatus")?.value || "open";
  const payoutInput = $("betFormPayout")?.value;
  if (!(cents > 0 && cents < 100 && contracts > 0)) {
    preview.textContent = "Enter price (1–99¢) and contracts to preview stake, fee, and P&L.";
    return;
  }
  const price = cents / 100;
  const fee = feeInput !== "" && feeInput !== undefined ? Number(feeInput) : estimateFeeDollars(cents, contracts);
  const stake = Math.round((price * contracts + fee) * 100) / 100;
  if (status === "open") {
    preview.textContent = `Preview: Stake ${fmtMoney(stake)} (fee ${fmtMoney(fee)}) · Status: open`;
    return;
  }
  const payout =
    payoutInput !== "" && payoutInput !== undefined
      ? Number(payoutInput)
      : status === "won"
        ? contracts
        : 0;
  const pnl = Math.round((payout - stake) * 100) / 100;
  const roi = stake > 0 ? pnl / stake : 0;
  preview.textContent = `Preview: Stake ${fmtMoney(stake)} (fee ${fmtMoney(fee)}) · Payout ${fmtMoney(payout)} · P&L ${fmtSigned(pnl)} (${fmtEdge(roi)})`;
}

async function handleCreateNewSheet() {
  const titleInput = $("newSheetTitleInput");
  const title = (titleInput?.value || "").trim() || "Tennis Paper Bot Archive";
  const ok = await confirmSheetMutation({
    title: "Create new Google Sheet?",
    description: `This will create a new Google Sheet named "${title}" in your Google Drive with 'Matches' and 'Bets' tabs.`,
    details: [`Spreadsheet title: ${title}`, `Tabs created: '${MATCHES_TAB}' and '${BETS_TAB}'`],
    confirmLabel: "Create Sheet",
  });
  if (!ok) return;
  try {
    setSheetNotice("Creating Google Sheet…", "info");
    const meta = await createSpreadsheetWithTabs(title);
    driveFiles = [
      { id: meta.spreadsheetId, name: meta.title, modifiedTime: new Date().toISOString(), webViewLink: meta.url },
      ...driveFiles.filter((f) => f.id !== meta.spreadsheetId),
    ];
    if (titleInput) titleInput.value = "";
    await connectAndLoadSpreadsheet(meta.spreadsheetId);
    setSheetNotice(`Created and connected "${meta.title}" with '${MATCHES_TAB}' and '${BETS_TAB}' tabs.`, "ok");
  } catch (err) {
    if (err instanceof AuthExpiredError) renderSheetsPanel();
    setSheetNotice(err.message, "error");
  }
}

async function handleInitTabs() {
  if (!connectedMeta) return;
  const ok = await confirmSheetMutation({
    title: "Initialize 'Matches' and 'Bets' tabs?",
    description: `Update "${connectedMeta.title}" to add any missing '${MATCHES_TAB}' or '${BETS_TAB}' tab and column headers.`,
    details: [
      `Target sheet: ${connectedMeta.title}`,
      `Tabs ensured: '${MATCHES_TAB}' (${MATCHES_HEADERS.length} columns) and '${BETS_TAB}' (${BETS_HEADERS.length} columns)`,
      "Existing tabs and populated rows will not be overwritten.",
    ],
    confirmLabel: "Initialize Tabs",
  });
  if (!ok) return;
  try {
    connectedMeta = await ensureTabsAndHeaders(connectedMeta);
    await connectAndLoadSpreadsheet(connectedMeta.spreadsheetId);
    setSheetNotice(`Initialized '${MATCHES_TAB}' and '${BETS_TAB}' tabs on "${connectedMeta.title}".`, "ok");
  } catch (err) {
    if (err instanceof AuthExpiredError) renderSheetsPanel();
    setSheetNotice(err.message, "error");
  }
}

async function handleArchiveBotData() {
  if (!connectedMeta) return;
  try {
    setSheetNotice("Checking bot bets & matches against connected Google Sheet…", "info");
    const [archRes, liveRes] = await Promise.all([
      fetch("/api/export/archive.json", { cache: "no-store" }),
      fetch("/api/live", { cache: "no-store" }),
    ]);
    if (!archRes.ok) throw new Error(`Archive fetch HTTP ${archRes.status}`);
    const archivePayload = await archRes.json();
    const livePayload = liveRes.ok ? await liveRes.json() : { matches: [] };

    const diff = planBotArchiveSync(archivePayload, livePayload.matches || [], sheetBets, sheetMatches);
    const totalChanges =
      diff.betsToAppend.length + diff.betUpdates.length + diff.matchesToAppend.length + diff.matchUpdates.length;

    if (!totalChanges) {
      setSheetNotice(`"${connectedMeta.title}" is already up to date with all bot matches and bets.`, "ok");
      return;
    }

    const ok = await confirmSheetMutation({
      title: `Archive bot data to "${connectedMeta.title}"?`,
      description: "Review the updates below before writing to your Google Sheet:",
      details: [
        `Append ${diff.matchesToAppend.length} new match(es) to '${MATCHES_TAB}'`,
        `Update ${diff.matchUpdates.length} resolved match(es) in '${MATCHES_TAB}'`,
        `Append ${diff.betsToAppend.length} new bet(s) to '${BETS_TAB}'`,
        `Update ${diff.betUpdates.length} settled/sold bet(s) in '${BETS_TAB}'`,
      ],
      confirmLabel: "Write to Google Sheet",
    });
    if (!ok) {
      setSheetNotice("");
      return;
    }

    connectedMeta = await ensureTabsAndHeaders(connectedMeta);
    await appendRowsToTab(connectedMeta.spreadsheetId, MATCHES_TAB, diff.matchesToAppend);
    await appendRowsToTab(connectedMeta.spreadsheetId, BETS_TAB, diff.betsToAppend);

    const updates = [
      ...diff.matchUpdates.map((u) => ({
        range: `'${MATCHES_TAB}'!A${u.rowNumber}:M${u.rowNumber}`,
        values: [u.values],
      })),
      ...diff.betUpdates.map((u) => ({
        range: `'${BETS_TAB}'!A${u.rowNumber}:S${u.rowNumber}`,
        values: [u.values],
      })),
    ];
    await batchUpdateTabRows(connectedMeta.spreadsheetId, updates);
    await connectAndLoadSpreadsheet(connectedMeta.spreadsheetId);
    setSheetNotice(
      `Archived +${diff.matchesToAppend.length} matches (${diff.matchUpdates.length} updated) and +${diff.betsToAppend.length} bets (${diff.betUpdates.length} updated).`,
      "ok"
    );
  } catch (err) {
    if (err instanceof AuthExpiredError) renderSheetsPanel();
    setSheetNotice(err.message, "error");
  }
}

async function handleAddMatchSubmit(e) {
  e.preventDefault();
  if (!connectedMeta) return;
  const date = $("matchFormDate").value || new Date().toISOString().slice(0, 10);
  const tournament = inferTournament($("matchFormTournament").value.trim(), "", "");
  const surface = inferSurface($("matchFormSurface").value, tournament);
  const tour = $("matchFormTour").value || "ATP";
  const playerA = $("matchFormPlayerA").value.trim();
  const playerB = $("matchFormPlayerB").value.trim();
  const winner = $("matchFormWinner").value.trim();
  const score = $("matchFormScore").value.trim();
  const status = $("matchFormStatus").value || (winner ? "settled" : "scheduled");
  const notes = $("matchFormNotes").value.trim();

  if (!playerA || !playerB) {
    setSheetNotice("Please enter both Player A and Player B.", "warn");
    return;
  }

  const rowObj = {
    match_id: `MANUAL_${Date.now().toString(36).toUpperCase()}`,
    date,
    tournament,
    surface,
    tour,
    player_a: playerA,
    player_b: playerB,
    winner,
    score,
    model_prob_a: null,
    market_price_a: null,
    status,
    notes,
  };

  const ok = await confirmSheetMutation({
    title: `Add match to '${MATCHES_TAB}' tab?`,
    description: `Append a new tennis match row to "${connectedMeta.title}".`,
    details: [
      `Match: ${playerA} vs ${playerB}`,
      `Tournament & Surface: ${tournament} (${surface} · ${tour})`,
      `Status: ${status}${winner ? ` · Winner: ${winner}` : ""}`,
    ],
    confirmLabel: "Add Match",
  });
  if (!ok) return;

  try {
    connectedMeta = await ensureTabsAndHeaders(connectedMeta);
    await appendRowsToTab(connectedMeta.spreadsheetId, MATCHES_TAB, [formatMatchRowForSheet(rowObj)]);
    e.target.reset();
    $("matchFormDate").value = new Date().toISOString().slice(0, 10);
    $("addMatchPanel").hidden = true;
    await connectAndLoadSpreadsheet(connectedMeta.spreadsheetId);
    activeViewTab = "matches";
    renderSheetAnalyticsAndTables();
    setSheetNotice(`Added match "${playerA} vs ${playerB}" to '${MATCHES_TAB}'.`, "ok");
  } catch (err) {
    if (err instanceof AuthExpiredError) renderSheetsPanel();
    setSheetNotice(err.message, "error");
  }
}

async function handleAddBetSubmit(e) {
  e.preventDefault();
  if (!connectedMeta) return;
  const date = $("betFormDate").value || new Date().toISOString().slice(0, 10);
  const tournament = inferTournament($("betFormTournament").value.trim(), "", "");
  const surface = inferSurface($("betFormSurface").value, tournament);
  const tour = $("betFormTour").value || "ATP";
  const match = $("betFormMatch").value.trim() || tournament;
  const player = $("betFormPlayer").value.trim();
  const side = $("betFormSide").value === "no" ? "no" : "yes";
  const cents = Number($("betFormPrice").value);
  const contracts = Number($("betFormContracts").value);
  const feeRaw = $("betFormFee").value;
  const status = $("betFormStatus").value || "open";
  const payoutRaw = $("betFormPayout").value;
  const notes = $("betFormNotes").value.trim() || "manual";

  if (!player || !(cents > 0 && cents < 100) || !(contracts > 0)) {
    setSheetNotice("Enter a player, valid price (1–99¢), and contracts (> 0).", "warn");
    return;
  }

  const price = cents / 100;
  const fee = feeRaw !== "" ? Math.max(0, Number(feeRaw) || 0) : estimateFeeDollars(cents, contracts);
  const stake = Math.round((price * contracts + fee) * 100) / 100;
  let payout = null;
  let pnl = null;
  if (status !== "open") {
    payout = payoutRaw !== "" ? Math.max(0, Number(payoutRaw) || 0) : status === "won" ? contracts : 0;
    pnl = Math.round((payout - stake) * 100) / 100;
  }

  const rowObj = {
    bet_id: `MANUAL_${Date.now().toString(36).toUpperCase()}`,
    date,
    tournament,
    surface,
    tour,
    match,
    player,
    side,
    price,
    contracts,
    stake,
    fee,
    model_prob: null,
    edge: null,
    status,
    payout,
    pnl,
    notes,
  };

  const ok = await confirmSheetMutation({
    title: `Add bet to '${BETS_TAB}' tab?`,
    description: `Append a new bet entry to "${connectedMeta.title}".`,
    details: [
      `Pick: ${side.toUpperCase()} ${contracts}x ${player} @ ${cents}¢`,
      `Tournament & Surface: ${tournament} (${surface} · ${tour})`,
      `Stake: ${fmtMoney(stake)} · Status: ${status}${pnl !== null ? ` · P&L: ${fmtSigned(pnl)}` : ""}`,
    ],
    confirmLabel: "Add Bet",
  });
  if (!ok) return;

  try {
    connectedMeta = await ensureTabsAndHeaders(connectedMeta);
    await appendRowsToTab(connectedMeta.spreadsheetId, BETS_TAB, [formatBetRowForSheet(rowObj)]);
    e.target.reset();
    $("betFormDate").value = new Date().toISOString().slice(0, 10);
    $("addBetPanel").hidden = true;
    updateAddBetPreview();
    await connectAndLoadSpreadsheet(connectedMeta.spreadsheetId);
    activeViewTab = "bets";
    renderSheetAnalyticsAndTables();
    setSheetNotice(`Added bet on ${player} to '${BETS_TAB}'.`, "ok");
  } catch (err) {
    if (err instanceof AuthExpiredError) renderSheetsPanel();
    setSheetNotice(err.message, "error");
  }
}

async function handleSettleSheetBet(rowNumber, outcome) {
  if (!connectedMeta) return;
  const bet = sheetBets.find((b) => b._rowNumber === rowNumber);
  if (!bet) return;
  const payout = outcome === "won" ? Number(bet.contracts || 0) : 0;
  const pnl = Math.round((payout - Number(bet.stake || 0)) * 100) / 100;
  const updated = {
    ...bet,
    status: outcome,
    payout,
    pnl,
  };
  const ok = await confirmSheetMutation({
    title: `Mark bet as ${outcome.toUpperCase()} in Google Sheet?`,
    description: `Update row ${rowNumber} in the '${BETS_TAB}' tab of "${connectedMeta.title}".`,
    details: [
      `Pick: ${bet.side.toUpperCase()} ${bet.contracts}x ${bet.player} (${bet.tournament})`,
      `Stake: ${fmtMoney(bet.stake)} → Payout: ${fmtMoney(payout)}`,
      `Calculated P&L: ${fmtSigned(pnl)}`,
    ],
    confirmLabel: `Save as ${outcome.toUpperCase()}`,
  });
  if (!ok) return;
  try {
    await batchUpdateTabRows(connectedMeta.spreadsheetId, [
      {
        range: `'${BETS_TAB}'!A${rowNumber}:S${rowNumber}`,
        values: [formatBetRowForSheet(updated)],
      },
    ]);
    await connectAndLoadSpreadsheet(connectedMeta.spreadsheetId);
    setSheetNotice(`Updated ${bet.player} bet to ${outcome.toUpperCase()} (${fmtSigned(pnl)}).`, "ok");
  } catch (err) {
    if (err instanceof AuthExpiredError) renderSheetsPanel();
    setSheetNotice(err.message, "error");
  }
}

export function notifyBotStateForSheets(state) {
  latestBotState = state || null;
  if (connectedMeta && getAccessToken()) {
    renderSheetAnalyticsAndTables();
  }
}

export function initSheetsWorkspace() {
  if (initializedUi) return;
  initializedUi = true;

  const today = new Date().toISOString().slice(0, 10);
  if ($("matchFormDate")) $("matchFormDate").value = today;
  if ($("betFormDate")) $("betFormDate").value = today;

  $("googleWorkspaceSignInBtn")?.addEventListener("click", async () => {
    try {
      setSheetNotice("");
      await signInCloud();
    } catch (err) {
      setSheetNotice(err?.message || "Google sign-in was cancelled or blocked. Allow pop-ups and try again.", "error");
    }
  });

  $("refreshDriveBtn")?.addEventListener("click", () => loadDriveList($("driveSearchInput")?.value || ""));
  $("driveSearchInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      loadDriveList(e.target.value);
    }
  });

  $("driveSheetSelect")?.addEventListener("change", (e) => {
    const id = e.target.value;
    if (id) connectAndLoadSpreadsheet(id);
  });

  $("connectSheetIdBtn")?.addEventListener("click", () => {
    const raw = $("sheetIdInput")?.value || "";
    const parsed = parseSpreadsheetId(raw);
    if (!parsed) {
      setSheetNotice("Paste a valid Google Sheets URL or Spreadsheet ID.", "warn");
      return;
    }
    connectAndLoadSpreadsheet(parsed);
  });

  $("createSheetBtn")?.addEventListener("click", handleCreateNewSheet);
  $("initTabsBtn")?.addEventListener("click", handleInitTabs);
  $("archiveBotBtn")?.addEventListener("click", handleArchiveBotData);
  $("reloadSheetBtn")?.addEventListener("click", () => {
    if (connectedMeta?.spreadsheetId) connectAndLoadSpreadsheet(connectedMeta.spreadsheetId);
  });

  $("sheetFilterSurface")?.addEventListener("change", (e) => {
    activeFilters.surface = e.target.value || "All";
    renderSheetAnalyticsAndTables();
  });
  $("sheetFilterTournament")?.addEventListener("change", (e) => {
    activeFilters.tournament = e.target.value || "All";
    renderSheetAnalyticsAndTables();
  });
  $("sheetFilterSearch")?.addEventListener("input", (e) => {
    activeFilters.query = e.target.value || "";
    renderSheetAnalyticsAndTables();
  });
  $("sheetFilterReset")?.addEventListener("click", () => {
    activeFilters = { surface: "All", tournament: "All", query: "" };
    if ($("sheetFilterSearch")) $("sheetFilterSearch").value = "";
    renderSheetAnalyticsAndTables();
  });

  $("sheetSurfaceStrip")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-surf]");
    if (!btn) return;
    activeFilters.surface = btn.dataset.surf || "All";
    renderSheetAnalyticsAndTables();
  });

  $("toggleAddMatchBtn")?.addEventListener("click", () => {
    const panel = $("addMatchPanel");
    if (!panel) return;
    panel.hidden = !panel.hidden;
    if (!panel.hidden && $("addBetPanel")) $("addBetPanel").hidden = true;
  });
  $("toggleAddBetBtn")?.addEventListener("click", () => {
    const panel = $("addBetPanel");
    if (!panel) return;
    panel.hidden = !panel.hidden;
    if (!panel.hidden && $("addMatchPanel")) $("addMatchPanel").hidden = true;
    updateAddBetPreview();
  });

  for (const id of ["betFormPrice", "betFormContracts", "betFormFee", "betFormStatus", "betFormPayout"]) {
    $(id)?.addEventListener("input", updateAddBetPreview);
    $(id)?.addEventListener("change", updateAddBetPreview);
  }
  $("addMatchForm")?.addEventListener("submit", handleAddMatchSubmit);
  $("addBetForm")?.addEventListener("submit", handleAddBetSubmit);

  $("tabBetsBtn")?.addEventListener("click", () => {
    activeViewTab = "bets";
    renderSheetAnalyticsAndTables();
  });
  $("tabMatchesBtn")?.addEventListener("click", () => {
    activeViewTab = "matches";
    renderSheetAnalyticsAndTables();
  });

  $("sheetBetsTable")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-settle-row]");
    if (!btn) return;
    const rowNumber = Number(btn.dataset.settleRow);
    const outcome = btn.dataset.settleOutcome;
    if (rowNumber && (outcome === "won" || outcome === "lost")) {
      handleSettleSheetBet(rowNumber, outcome);
    }
  });

  onAuthStatusChange(async (status) => {
    currentAuthState = status;
    if (!getAccessToken()) {
      driveFiles = [];
      connectedMeta = null;
      sheetBets = [];
      sheetMatches = [];
      renderSheetsPanel();
      return;
    }
    renderSheetsPanel();
    await loadDriveList();
    const uid = getCurrentUser()?.uid || status.user?.uid;
    const saved = loadSavedSheetPref(uid);
    if (saved?.spreadsheetId && connectedMeta?.spreadsheetId !== saved.spreadsheetId) {
      await connectAndLoadSpreadsheet(saved.spreadsheetId);
    }
  });

  renderSheetsPanel();
}
