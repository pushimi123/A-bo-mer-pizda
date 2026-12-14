# Firestore Security Specification

## 1. Data Invariants
1. Every document under `/users/{userId}` and its subcollections (`bets`, `ledger`, `snapshots`, `predictions`) is strictly owned by `request.auth.uid == userId` with `request.auth.token.email_verified == true`.
2. Subcollection writes require the parent `/users/{userId}` document to exist and have `ownerId == request.auth.uid`.
3. `ownerId`, `createdAt`, `betId`, `marketTicker`, `side`, `entryId`, `snapId`, and `predId` are immutable after creation.
4. `createdAt` on create and `updatedAt` on create/update must equal `request.time`.
5. Once a `PaperBet` transitions out of `'open'` (`'settled'` or `'sold'`), it reaches terminal state lock and cannot be mutated further.
6. `LedgerEntry`, `EquitySnapshot`, and `ResolvedPrediction` documents are append-only (`update` and `delete` denied).
7. All document IDs (`userId`, `betId`, `entryId`, `snapId`, `predId`) must satisfy `^[a-zA-Z0-9_\-]+$` with length `1..128`.
8. Every string has strict `.size()` limits, every number has explicit range checks, and every write strictly enforces `hasAll` + `hasOnly` (no ghost fields).

## 2. The "Dirty Dozen" Adversarial Payloads (All Must Return PERMISSION_DENIED)
1. **Unauthenticated read/write**: Reading or writing `/users/u1` with `auth == null`.
2. **Unverified email write**: Writing `/users/u1` with `auth.uid == 'u1'` and `email_verified == false`.
3. **Cross-user access / PII read**: User `u2` reading `/users/u1` (which may contain `email`) or listing `/users/u1/bets`.
4. **Identity spoofing**: User `u1` creating `/users/u1/bets/b1` with `ownerId: 'u2'`.
5. **Shadow / ghost field injection**: Creating `/users/u1` with valid required fields plus `isAdmin: true` or `role: 'superadmin'`.
6. **Document ID poisoning**: Writing `/users/u1/bets/bad$id/../../../x` or a 200-char `betId` failing `^[a-zA-Z0-9_\-]+$`.
7. **Orphaned subcollection write**: Writing `/users/u1/bets/b1` before `/users/u1` exists.
8. **Forged timestamp**: Creating `/users/u1` with `createdAt: Timestamp.fromMillis(0)` instead of `serverTimestamp()` (`request.time`).
9. **Terminal state unlock**: Updating `/users/u1/bets/b1` when `existing.status == 'settled'` back to `status: 'open'`.
10. **Immutable field mutation**: Updating `/users/u1/bets/b1` to alter `marketTicker` or `price` or `contracts` during settlement.
11. **Type/bounds poisoning**: Creating `/users/u1/bets/b1` with `price: 5` (outside `(0, 1)`) or `player` > 120 chars.
12. **Ledger tampering**: Updating or deleting an existing `/users/u1/ledger/l1` document.
