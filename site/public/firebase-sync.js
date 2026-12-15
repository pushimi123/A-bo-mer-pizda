// Client-side Firebase Auth (Google), in-memory Workspace OAuth token management,
// and optional Firestore cloud persistence & cross-instance sync.
import { initializeApp, getApps, getApp } from "https://www.gstatic.com/firebasejs/11.4.0/firebase-app.js";
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
} from "https://www.gstatic.com/firebasejs/11.4.0/firebase-auth.js";
import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  startAfter,
  updateDoc,
  where,
  writeBatch,
} from "https://www.gstatic.com/firebasejs/11.4.0/firebase-firestore.js";

export const WORKSPACE_SCOPES = Object.freeze([
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/drive.file",
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/spreadsheets",
  "https://www.googleapis.com/auth/spreadsheets.readonly",
]);

export const OperationType = Object.freeze({
  CREATE: "create",
  UPDATE: "update",
  DELETE: "delete",
  LIST: "list",
  GET: "get",
  WRITE: "write",
});

let app = null;
let auth = null;
let db = null;
let hasFirestore = false;
let googleProvider = null;
let currentUser = null;
let authReady = false;
let isSigningIn = false;
// Store the Google Workspace OAuth access token strictly in memory (never web storage).
let cachedAccessToken = null;
let initPromise = null;
let syncInFlight = false;
let pendingSync = false;
let pendingFromRemote = false;
let lastPushedSignature = "";
let lastKnownSyncSeq = 0;
let lastFullPullTs = 0;
let cachedUid = null;
let cachedCloud = null;
let unsubPortfolio = null;
let onRemoteChange = null;
const statusListeners = new Set();

const TAB_ID = Math.random().toString(36).slice(2, 8);
const SOURCE_ID = `${(typeof location !== "undefined" ? location.host : "browser").slice(0, 50) || "browser"}_${TAB_ID}`;
const FULL_PULL_TTL_MS = 5 * 60 * 1000;

function emitStatus(patch = {}) {
  const payload = {
    signedIn: Boolean(currentUser),
    workspaceConnected: Boolean(cachedAccessToken),
    hasFirestore,
    syncing: false,
    synced: false,
    error: null,
    user: currentUser,
    ...patch,
  };
  for (const listener of statusListeners) {
    try {
      listener(payload);
    } catch (err) {
      console.warn("Auth status listener error:", err);
    }
  }
}

export function onAuthStatusChange(listener) {
  if (typeof listener !== "function") return () => {};
  statusListeners.add(listener);
  if (authReady) {
    listener({
      signedIn: Boolean(currentUser),
      workspaceConnected: Boolean(cachedAccessToken),
      hasFirestore,
      syncing: syncInFlight,
      synced: hasFirestore && Boolean(currentUser && cachedUid === currentUser?.uid),
      error: null,
      user: currentUser,
    });
  }
  return () => statusListeners.delete(listener);
}

function handleFirestoreError(error, operationType, path) {
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth?.currentUser?.uid,
      email: auth?.currentUser?.email,
      emailVerified: auth?.currentUser?.emailVerified,
      isAnonymous: auth?.currentUser?.isAnonymous,
      tenantId: auth?.currentUser?.tenantId,
      providerInfo:
        auth?.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error("Firestore Error: ", JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  if (!db || !hasFirestore) return;
  try {
    await getDocFromServer(doc(db, "test", "connection"));
  } catch (error) {
    if (error instanceof Error && error.message.includes("the client is offline")) {
      console.error("Please check your Firebase configuration.");
    }
  }
}

const clamp = (val, min, max, fallback = min) => {
  const n = Number(val);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const str = (val, max) => String(val ?? "").slice(0, max);

function buildPortfolioPayload(uid, user, summary, syncSeq, includeCreatedAt = false) {
  const s = summary || {};
  const payload = {
    ownerId: uid,
    cash: clamp(s.cash ?? 0, 0, 1000000, 0),
    realized: clamp(s.realized ?? 0, -1000000, 1000000, 0),
    equity: clamp(s.equity ?? s.cash ?? 0, 0, 1000000, 0),
    startingBankroll: clamp(s.starting_bankroll ?? 20, 1, 1000000, 20),
    paused: Boolean(s.paused),
    beta: clamp(s.beta ?? 1, 0.05, 20, 1),
    syncSeq: Math.max(0, Math.floor(clamp(syncSeq, 0, 1000000000, 0))),
    lastSource: SOURCE_ID,
    updatedAt: serverTimestamp(),
  };
  if (user?.email) payload.email = str(user.email, 200);
  if (user?.displayName) payload.displayName = str(user.displayName, 128);
  if (includeCreatedAt) payload.createdAt = serverTimestamp();
  return payload;
}

function buildBetPayload(uid, b) {
  const eventTicker = str(b.event_ticker || "EVENT", 128) || "EVENT";
  const marketTicker = str(b.market_ticker || "MARKET", 128) || "MARKET";
  const payload = {
    ownerId: uid,
    betId: str(b.bet_id, 128) || "bet",
    createdAtStr: str(b.created_at || new Date().toISOString(), 40) || new Date().toISOString(),
    eventTicker,
    marketTicker,
    tour: str(b.tour || "ATP", 32) || "ATP",
    eventTitle: str(b.event_title || eventTicker, 200) || eventTicker,
    player: str(b.player || "", 120),
    side: b.side === "no" ? "no" : "yes",
    strategy: str(b.strategy || "model", 32) || "model",
    price: clamp(b.price ?? 0.5, 0.0001, 0.9999, 0.5),
    contracts: clamp(b.contracts ?? 1, 0.0001, 1000000, 1),
    cost: clamp(b.cost ?? 0, 0, 1000000, 0),
    fee: clamp(b.fee ?? 0, 0, 100000, 0),
    status: b.status === "settled" || b.status === "sold" ? b.status : "open",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (b.arb_group) payload.arbGroup = str(b.arb_group, 128);
  if (b.model_prob !== null && b.model_prob !== undefined && Number.isFinite(Number(b.model_prob))) {
    payload.modelProb = clamp(b.model_prob, 0, 1, 0.5);
  }
  if (b.edge !== null && b.edge !== undefined && Number.isFinite(Number(b.edge))) {
    payload.edge = clamp(b.edge, -1, 1, 0);
  }
  if (b.payout !== null && b.payout !== undefined && Number.isFinite(Number(b.payout))) {
    payload.payout = clamp(b.payout, 0, 1000000, 0);
  }
  if (b.pnl !== null && b.pnl !== undefined && Number.isFinite(Number(b.pnl))) {
    payload.pnl = clamp(b.pnl, -1000000, 1000000, 0);
  }
  if (b.settled_at) payload.settledAtStr = str(b.settled_at, 40);
  return payload;
}

function buildLedgerPayload(uid, entry) {
  const allowedKind = new Set(["deposit", "bet", "settle", "sell"]);
  return {
    ownerId: uid,
    entryId: str(entry.entry_id, 128) || "entry",
    tsStr: str(entry.ts || new Date().toISOString(), 40) || new Date().toISOString(),
    kind: allowedKind.has(entry.kind) ? entry.kind : "deposit",
    amount: clamp(entry.amount ?? 0, -1000000, 1000000, 0),
    balance: clamp(entry.balance ?? 0, -1000000, 1000000, 0),
    note: str(entry.note || "", 300),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

function buildSnapshotPayload(uid, snap) {
  return {
    ownerId: uid,
    snapId: str(snap.snap_id, 128) || "snap",
    tsStr: str(snap.ts || new Date().toISOString(), 40) || new Date().toISOString(),
    cash: clamp(snap.cash ?? 0, 0, 1000000, 0),
    equity: clamp(snap.equity ?? 0, 0, 1000000, 0),
    openExposure: clamp(snap.open_exposure ?? 0, 0, 1000000, 0),
    realized: clamp(snap.realized ?? 0, -1000000, 1000000, 0),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

function buildPredictionPayload(uid, pred) {
  const eventTicker = str(pred.event_ticker || "EVENT", 128) || "EVENT";
  const marketTicker = str(pred.market_ticker || "MARKET", 128) || "MARKET";
  const payload = {
    ownerId: uid,
    predId: str(pred.pred_id, 128) || "pred",
    marketTicker,
    eventTicker,
    tour: str(pred.tour || "ATP", 32) || "ATP",
    eventTitle: str(pred.event_title || eventTicker, 200) || eventTicker,
    player: str(pred.player || "", 120),
    opponent: str(pred.opponent || "", 120),
    sideSkillDiff: clamp(pred.side_skill_diff ?? 0, -5000, 5000, 0),
    modelProb: clamp(pred.model_prob ?? 0.5, 0, 1, 0.5),
    marketPrice: clamp(pred.market_price ?? 50, 0, 100, 50),
    outcome: pred.outcome ? 1 : 0,
    resolvedAtStr: str(pred.resolved_at || new Date().toISOString(), 40) || new Date().toISOString(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (pred.close_time) payload.closeTime = str(pred.close_time, 40);
  if (pred.match_time) payload.matchTime = str(pred.match_time, 40);
  if (pred.updated_at) payload.updatedAtStr = str(pred.updated_at, 40);
  return payload;
}

async function fetchCloudSubcollection(uid, subName) {
  const colPath = `users/${uid}/${subName}`;
  const out = new Map();
  let cursor = null;
  const pageSize = 500;
  try {
    for (let page = 0; page < 5; page += 1) {
      const q = cursor
        ? query(collection(db, "users", uid, subName), where("ownerId", "==", uid), startAfter(cursor), limit(pageSize))
        : query(collection(db, "users", uid, subName), where("ownerId", "==", uid), limit(pageSize));
      const snap = await getDocs(q);
      for (const d of snap.docs) {
        out.set(d.id, d.data());
      }
      if (snap.docs.length < pageSize) break;
      cursor = snap.docs[snap.docs.length - 1];
    }
    return out;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, colPath);
  }
}

async function commitBatches(ops) {
  for (let i = 0; i < ops.length; i += 350) {
    const chunk = ops.slice(i, i + 350);
    const batch = writeBatch(db);
    for (const op of chunk) {
      if (op.type === "set") batch.set(op.ref, op.data);
      else if (op.type === "update") batch.update(op.ref, op.data);
    }
    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, chunk[0]?.path || "users");
    }
  }
}

function stateSignature(localData) {
  const s = localData?.summary || {};
  const lastSnapTs = localData?.snapshots?.length ? localData.snapshots[localData.snapshots.length - 1].ts : "";
  return `${s.bet_count}|${s.settled_count}|${s.cash}|${s.paused}|${lastSnapTs}|${s.pred_count}`;
}

export async function syncWithCloud(options = {}) {
  if (!authReady || !currentUser || !db || !hasFirestore) return null;
  if (!currentUser.emailVerified) {
    emitStatus({
      signedIn: true,
      syncing: false,
      error: "Verified Google email required for cloud sync",
    });
    return null;
  }
  if (syncInFlight) {
    pendingSync = true;
    if (options.fromRemoteUpdate) pendingFromRemote = true;
    return null;
  }
  syncInFlight = true;
  const uid = currentUser.uid;
  try {
    emitStatus({ signedIn: true, syncing: true });
    const userRef = doc(db, "users", uid);
    let userSnap;
    try {
      userSnap = await getDoc(userRef);
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, `users/${uid}`);
    }

    let localRes = await fetch("/api/sync/export", { cache: "no-store" });
    if (!localRes.ok) throw new Error(`export HTTP ${localRes.status}`);
    let localData = await localRes.json();

    const profileExists = userSnap.exists();
    const profileData = profileExists ? userSnap.data() : null;
    const remoteSeq = profileData ? Number(profileData.syncSeq) || 0 : 0;
    const needFullPull =
      profileExists &&
      (cachedUid !== uid ||
        !cachedCloud ||
        Boolean(options.fromRemoteUpdate) ||
        Boolean(options.forcePull) ||
        remoteSeq > lastKnownSyncSeq ||
        Date.now() - lastFullPullTs > FULL_PULL_TTL_MS);
    if (remoteSeq > lastKnownSyncSeq) lastKnownSyncSeq = remoteSeq;

    let cloudBets = cachedCloud?.bets || new Map();
    let cloudLedger = cachedCloud?.ledger || new Map();
    let cloudSnaps = cachedCloud?.snapshots || new Map();
    let cloudPreds = cachedCloud?.predictions || new Map();

    if (profileExists && needFullPull) {
      [cloudBets, cloudLedger, cloudSnaps, cloudPreds] = await Promise.all([
        fetchCloudSubcollection(uid, "bets"),
        fetchCloudSubcollection(uid, "ledger"),
        fetchCloudSubcollection(uid, "snapshots"),
        fetchCloudSubcollection(uid, "predictions"),
      ]);
      cachedUid = uid;
      cachedCloud = {
        bets: cloudBets,
        ledger: cloudLedger,
        snapshots: cloudSnaps,
        predictions: cloudPreds,
      };
      lastFullPullTs = Date.now();

      const localBetMap = new Map((localData.bets || []).map((b) => [b.bet_id, b]));
      const localLedgerIds = new Set((localData.ledger || []).map((l) => l.entry_id));
      const localSnapIds = new Set((localData.snapshots || []).map((s) => s.snap_id));
      const localPredIds = new Set((localData.predictions || []).map((p) => p.pred_id));

      const missingBets = [];
      for (const [id, cb] of cloudBets) {
        const lb = localBetMap.get(id);
        if (!lb || (lb.status === "open" && (cb.status === "settled" || cb.status === "sold"))) {
          missingBets.push(cb);
        }
      }
      const missingLedger = [];
      for (const [id, cl] of cloudLedger) {
        if (!localLedgerIds.has(id)) missingLedger.push(cl);
      }
      const missingSnaps = [];
      for (const [id, cs] of cloudSnaps) {
        if (!localSnapIds.has(id)) missingSnaps.push(cs);
      }
      const missingPreds = [];
      for (const [id, cp] of cloudPreds) {
        if (!localPredIds.has(id)) missingPreds.push(cp);
      }

      if (missingBets.length || missingLedger.length || missingSnaps.length || missingPreds.length) {
        const restoreRes = await fetch("/api/sync/restore", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            bets: missingBets,
            ledger: missingLedger,
            snapshots: missingSnaps,
            predictions: missingPreds,
            profile: profileData,
            applyPaused: (localData.bets || []).length === 0 || Boolean(options.fromRemoteUpdate),
          }),
        });
        if (restoreRes.ok) {
          const restored = await restoreRes.json();
          if (
            restored.bets_added ||
            restored.bets_updated ||
            restored.ledger_added ||
            restored.snapshots_added ||
            restored.preds_added
          ) {
            onRemoteChange?.();
          }
          localRes = await fetch("/api/sync/export", { cache: "no-store" });
          if (localRes.ok) localData = await localRes.json();
        }
      }
    }

    const prevSeq = profileData ? Number(profileData.syncSeq) || 0 : 0;
    const ops = [];
    const cacheUpdates = [];

    for (const b of localData.bets || []) {
      const cb = cloudBets.get(b.bet_id);
      if (!cb) {
        const payload = buildBetPayload(uid, b);
        ops.push({
          type: "set",
          sub: "bets",
          id: b.bet_id,
          path: `users/${uid}/bets/${b.bet_id}`,
          ref: doc(db, "users", uid, "bets", b.bet_id),
          data: payload,
        });
        cacheUpdates.push(["bets", b.bet_id, payload]);
      } else if (cb.status === "open" && (b.status === "settled" || b.status === "sold")) {
        const patch = {
          status: b.status,
          payout: clamp(b.payout ?? 0, 0, 1000000, 0),
          pnl: clamp(b.pnl ?? 0, -1000000, 1000000, 0),
          settledAtStr: str(b.settled_at || new Date().toISOString(), 40),
          updatedAt: serverTimestamp(),
        };
        ops.push({
          type: "update",
          sub: "bets",
          id: b.bet_id,
          path: `users/${uid}/bets/${b.bet_id}`,
          ref: doc(db, "users", uid, "bets", b.bet_id),
          data: patch,
        });
        cacheUpdates.push(["bets", b.bet_id, { ...cb, ...patch }]);
      }
    }

    for (const entry of localData.ledger || []) {
      if (!cloudLedger.has(entry.entry_id)) {
        const payload = buildLedgerPayload(uid, entry);
        ops.push({
          type: "set",
          sub: "ledger",
          id: entry.entry_id,
          path: `users/${uid}/ledger/${entry.entry_id}`,
          ref: doc(db, "users", uid, "ledger", entry.entry_id),
          data: payload,
        });
        cacheUpdates.push(["ledger", entry.entry_id, payload]);
      }
    }

    for (const snap of localData.snapshots || []) {
      if (!cloudSnaps.has(snap.snap_id)) {
        const payload = buildSnapshotPayload(uid, snap);
        ops.push({
          type: "set",
          sub: "snapshots",
          id: snap.snap_id,
          path: `users/${uid}/snapshots/${snap.snap_id}`,
          ref: doc(db, "users", uid, "snapshots", snap.snap_id),
          data: payload,
        });
        cacheUpdates.push(["snapshots", snap.snap_id, payload]);
      }
    }

    for (const pred of localData.predictions || []) {
      if (pred.model_prob === null || pred.model_prob === undefined) continue;
      if (!cloudPreds.has(pred.pred_id)) {
        const payload = buildPredictionPayload(uid, pred);
        ops.push({
          type: "set",
          sub: "predictions",
          id: pred.pred_id,
          path: `users/${uid}/predictions/${pred.pred_id}`,
          ref: doc(db, "users", uid, "predictions", pred.pred_id),
          data: payload,
        });
        cacheUpdates.push(["predictions", pred.pred_id, payload]);
      }
    }

    const sig = stateSignature(localData);
    if (!profileExists) {
      const nextSeq = 1;
      try {
        await setDoc(userRef, buildPortfolioPayload(uid, currentUser, localData.summary, nextSeq, true));
        lastKnownSyncSeq = nextSeq;
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, `users/${uid}`);
      }
      cachedUid = uid;
      cachedCloud = {
        bets: cloudBets,
        ledger: cloudLedger,
        snapshots: cloudSnaps,
        predictions: cloudPreds,
      };
      lastFullPullTs = Date.now();
    }

    if (ops.length) {
      await commitBatches(ops);
      if (cachedCloud) {
        for (const [sub, id, docData] of cacheUpdates) {
          cachedCloud[sub]?.set(id, docData);
        }
      }
    }

    if (profileExists && (ops.length > 0 || sig !== lastPushedSignature)) {
      const nextSeq = Math.max(prevSeq, lastKnownSyncSeq) + 1;
      try {
        await updateDoc(userRef, buildPortfolioPayload(uid, currentUser, localData.summary, nextSeq, false));
        lastKnownSyncSeq = nextSeq;
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, `users/${uid}`);
      }
    } else if (profileExists) {
      lastKnownSyncSeq = Math.max(lastKnownSyncSeq, prevSeq);
    }

    lastPushedSignature = sig;
    emitStatus({ signedIn: true, syncing: false, synced: true });
    return localData;
  } finally {
    syncInFlight = false;
    if (pendingSync) {
      const fromRemote = pendingFromRemote;
      pendingSync = false;
      pendingFromRemote = false;
      setTimeout(() => {
        syncWithCloud({ fromRemoteUpdate: fromRemote }).catch((err) => console.warn("Queued sync failed:", err.message));
      }, 100);
    }
  }
}

function attachPortfolioListener(uid) {
  if (!db || !hasFirestore) return;
  if (unsubPortfolio) {
    unsubPortfolio();
    unsubPortfolio = null;
  }
  const path = `users/${uid}`;
  let initialDelivered = false;
  unsubPortfolio = onSnapshot(
    doc(db, "users", uid),
    (snap) => {
      if (!initialDelivered) {
        initialDelivered = true;
        return;
      }
      if (!snap.exists()) return;
      const data = snap.data();
      const seq = Number(data.syncSeq) || 0;
      if (seq > lastKnownSyncSeq && data.lastSource !== SOURCE_ID) {
        lastKnownSyncSeq = seq;
        syncWithCloud({ fromRemoteUpdate: true }).catch((err) => console.warn("Cloud pull failed:", err.message));
      }
    },
    (error) => {
      handleFirestoreError(error, OperationType.GET, path);
    }
  );
}

export async function initFirebaseSync({ onRemoteUpdate, onAuthStatus } = {}) {
  if (onRemoteUpdate) onRemoteChange = onRemoteUpdate;
  if (onAuthStatus) statusListeners.add(onAuthStatus);
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const res = await fetch("/firebase-applet-config.json", { cache: "no-store" });
    if (!res.ok) throw new Error(`Firebase config HTTP ${res.status}`);
    const firebaseConfig = await res.json();
    app = getApps().length ? getApp() : initializeApp(firebaseConfig);
    hasFirestore = Boolean(firebaseConfig.firestoreDatabaseId);
    db = hasFirestore ? getFirestore(app, firebaseConfig.firestoreDatabaseId) : null;
    auth = getAuth(app);

    googleProvider = new GoogleAuthProvider();
    for (const scope of WORKSPACE_SCOPES) {
      googleProvider.addScope(scope);
    }
    googleProvider.setCustomParameters({ include_granted_scopes: "true" });

    if (typeof window !== "undefined" && hasFirestore) {
      testConnection();
    }

    onAuthStateChanged(auth, (user) => {
      authReady = true;
      currentUser = user;
      if (unsubPortfolio) {
        unsubPortfolio();
        unsubPortfolio = null;
      }
      lastPushedSignature = "";
      lastKnownSyncSeq = 0;
      lastFullPullTs = 0;
      cachedUid = null;
      cachedCloud = null;
      if (user) {
        if (!isSigningIn && !cachedAccessToken) {
          cachedAccessToken = null;
        }
        if (hasFirestore) {
          attachPortfolioListener(user.uid);
          emitStatus({ signedIn: true, syncing: true });
          syncWithCloud({ forcePull: true }).catch((err) => {
            console.error(err);
            emitStatus({ signedIn: true, syncing: false, error: err.message });
          });
        } else {
          emitStatus({ signedIn: true, syncing: false, synced: Boolean(cachedAccessToken) });
        }
      } else {
        cachedAccessToken = null;
        emitStatus({ signedIn: false, syncing: false, synced: false });
      }
    });
  })();

  return initPromise;
}

export async function signInCloud() {
  if (!auth || !googleProvider) await initFirebaseSync();
  isSigningIn = true;
  try {
    const result = await signInWithPopup(auth, googleProvider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (credential?.accessToken) {
      cachedAccessToken = credential.accessToken;
    }
    currentUser = result.user;
    emitStatus({
      signedIn: true,
      workspaceConnected: Boolean(cachedAccessToken),
      syncing: hasFirestore,
      synced: !hasFirestore && Boolean(cachedAccessToken),
    });
    return { user: result.user, accessToken: cachedAccessToken };
  } finally {
    isSigningIn = false;
  }
}

export async function signOutCloud() {
  if (!auth) return;
  if (unsubPortfolio) {
    unsubPortfolio();
    unsubPortfolio = null;
  }
  cachedAccessToken = null;
  cachedUid = null;
  cachedCloud = null;
  return signOut(auth);
}

export function getAccessToken() {
  return cachedAccessToken;
}

export function clearAccessToken() {
  cachedAccessToken = null;
  emitStatus({ signedIn: Boolean(currentUser), workspaceConnected: false, synced: false });
}

export function getCurrentUser() {
  return currentUser;
}

export async function forceSyncNow() {
  if (!hasFirestore) return null;
  return syncWithCloud({ forcePull: true });
}

export function notifyStateRendered(state) {
  if (!hasFirestore || !authReady || !currentUser || syncInFlight) return;
  const b = state?.bankroll || {};
  const curve = state?.equity_curve || [];
  const lastSnapTs = curve.length ? curve[curve.length - 1].ts : "";
  const sig = `${b.total_bets}|${b.settled_bets}|${b.cash}|${state.paused}|${lastSnapTs}|${Math.min(
    1000,
    state?.learning?.samples || 0
  )}`;
  if (sig !== lastPushedSignature) {
    syncWithCloud().catch((err) => console.warn("Incremental cloud sync skipped:", err.message));
  }
}

export function isCloudSignedIn() {
  return Boolean(authReady && currentUser);
}
