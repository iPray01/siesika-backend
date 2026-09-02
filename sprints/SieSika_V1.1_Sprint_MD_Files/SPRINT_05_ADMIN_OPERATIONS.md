# SieSika V1.1 — Sprint 05
## Platform Operations & Super Admin Controls

### Objective
Provide ArakNet Core staff with platform-level visibility, account controls, fraud/risk controls, escrow reconciliation support, and transaction diagnostics.

> **Note:** `GET /api/v1/admin/users/pending`, `PATCH /api/v1/admin/users/:id/approve`, and `PATCH /api/v1/admin/users/:id/reject` already shipped in Sprint 01 as a minimal scope exception (the `is_approved` gate needed an admin action to lift it; reject was added later, alongside approve — see `SPRINT_01_FOUNDATION_AUTH.md`). Do not re-implement them here — this sprint covers the remaining admin surface only.

### Admin Deliverables
- Global platform metrics.
- Total platform liquidity.
- Aggregate user counts.
- Fee tracking.
- Account suspension/freezing.
- Failed transaction reconciliation.
- Webhook/gateway timeout diagnostics.

### API
| Method | Endpoint | Purpose | Auth |
|---|---|---|---|
| GET | `/api/v1/admin/platform-metrics` | Global stats: active vaults, liquidity, processed volume | Super Admin |
| GET | `/api/v1/admin/users` | Search/list users with status filters | Super Admin / Support |
| PATCH | `/api/v1/admin/users/:id/suspend` | Freeze/unfreeze account and halt transactions | Super Admin |
| GET | `/api/v1/admin/transactions/failed` | Failed/unconfirmed transactions for audit/reconciliation | Super Admin |

> **Later addition:** `GET /api/v1/admin/transactions` — full history, every status. See "Full transaction history & split volume metrics" in Implementation Notes below.

### Platform Metrics
Track:
- Active vaults
- Total system liquidity
- Processed transaction volume
- Aggregate users
- Fees collected/tracked

### Account Suspension
When `is_suspended = true`:
- Block deposits.
- Block withdrawals.
- Block other financial actions.
- Preserve historical ledger data.
- Allow authorized administrators to review the account.

### Failed Transaction Reconciliation
The admin interface should expose:
- Transaction identifier
- User/vault
- Amount
- Transaction type
- Gateway status
- Internal ledger status
- Failure/unconfirmed reason where available
- Timestamp
- Reconciliation action/state

### Acceptance Criteria
- Super Admin can view platform metrics.
- Authorized support/admin users can search users.
- Super Admin can suspend and unsuspend accounts.
- Suspended users cannot perform blocked financial actions.
- Failed/unconfirmed transactions are visible for manual audit.
- Ledger history remains immutable through normal admin controls.

### Compliance & Risk Boundary
This sprint provides operational controls described by the V1.1 PRD. It does not introduce automated credit scoring, lending, or new compliance rules not specified in the PRD.

### Implementation Notes
- **Account suspension enforcement needed no new gating code.** `middleware/auth.js`'s `verifyToken` has blocked suspended users from every authenticated route since Sprint 01 — including deposits, withdrawals, and transfers, since those all sit behind `verifyToken`. This sprint only adds the missing piece: `PATCH /admin/users/:id/suspend` to actually flip `is_suspended`. Live-tested: a suspended user is rejected at `/auth/login` itself, before even reaching a protected route.
- **"Super Admin / Support"** is a new `requireAdminStaff` middleware (`sys_role IN ('super_admin', 'support_staff')`), distinct from the existing `requireSuperAdmin`. Only `GET /admin/users` uses it — the other three endpoints stay Super-Admin-only per the spec's Auth column. Live-tested: support staff can search users; a regular user gets 403 from both gates.
- **Self-suspend guard:** `suspendUser` rejects `id === req.user.id` — a Super Admin can't accidentally lock themselves out via their own endpoint. Not in the original spec, added as an obvious safety rail while implementing.
- **Schema addition, required by this sprint's own spec:** `transactions.failure_reason TEXT`. The spec explicitly lists "Failure/unconfirmed reason where available" as a required reconciliation field, but nothing before this sprint ever persisted *why* a transaction failed — the webhook only ever flipped `status` between `pending`/`success`/`failed`. Every settlement path (`settleDeposit`, `settleDebit`, `refundFailedDebit`, and all their callers in `paymentController.js`/`cronController.js`) now threads a reason string through from Paystack's response (`gateway_response`/`message` field) into this column.
- **"Gateway status" is a live Paystack lookup, not a stored column.** The spec lists "Gateway status" as *separate* from "Internal ledger status" — the value of that distinction is precisely when they might diverge, i.e. a `pending` transaction where we don't actually know what Paystack did (this is the sprint's "Webhook/gateway timeout diagnostics" deliverable). `utils/paystack.js` gained `verifyChargeStatus`/`verifyTransferStatus` (`GET /transaction/verify/:reference`, `GET /transfer/verify/:reference`); `listFailedTransactions` calls the appropriate one per row (capped to the current page, `tx_type`-routed, `internal_transfer` rows skip the gateway entirely since they never touch it). A failed/unresolvable lookup degrades to `gateway_status: null` rather than breaking the listing — live-tested with a deliberately unrecognized reference.
- **Platform metrics:** "active vaults" is a count by `v_type`; "total system liquidity" is `SUM(contributed_amount) WHERE status = 'active'` across `vault_members`; "processed transaction volume" and "fees collected" both filter `transactions` to `status = 'success'` only — a `pending`/`failed` transaction was never actually processed, so it doesn't count toward either.
- **User search/list and failed-transactions both paginate** (`limit`/`offset`, clamped server-side — 200 max for user search, 50 max for failed transactions, since each row there costs a live gateway call). Neither existed as a public listing before this sprint at platform scale; the earlier Sprint 01 `admin/users/pending` list stays unpaginated since it's inherently small (only ever unapproved accounts).

### Full transaction history & split volume metrics
Raised explicitly after a real "why does processed volume exceed system liquidity" question while reading the dashboard.

- **They're not the same kind of number.** `total_system_liquidity` is a point-in-time snapshot (`SUM(vault_members.contributed_amount)` right now); `processed_transaction_volume`/`fees_collected` are cumulative all-time totals (`SUM(...) WHERE status = 'success'`) that only ever grow — a withdrawal *decreases* liquidity but still *adds* its amount to volume (it was still a successful transaction), and an internal transfer is net-zero to liquidity but still counts as volume moved. Confirmed live against real data on 2026-09-02: `501.00` volume vs. `300.00` liquidity, with `internal_transfer` alone contributing `201.00` — users repeatedly moving the *same* money between their personal vault and groups, each move counted again as "volume."
- **Fix:** `getPlatformMetrics` now groups by `tx_type` and returns `processed_transaction_volume`/`fees_collected` as `{ total, by_type: { momo_deposit, momo_withdrawal, internal_transfer, final_payout } }` instead of one opaque number each — the breakdown is answerable from the API response itself, not just by querying the DB directly.
- **`GET /api/v1/admin/transactions` (new):** full transaction history across every user, every status (`pending`/`success`/`failed`) — `listFailedTransactions` deliberately only ever showed `pending`/`failed` rows, with no way to see the platform's actual transaction history for audit purposes. Same filter/pagination shape as `/admin/users` (`q` on name/phone, `status`, `tx_type`, `limit` max 100, `offset`). Does **not** do the live Paystack lookup `listFailedTransactions` does — that's specifically a reconciliation aid for unresolved rows; doing it across a long, mostly-`success` history would mean an unbounded number of gateway calls per page for no diagnostic benefit. Live-tested: unfiltered listing, `status=success`, `tx_type=internal_transfer`, and `q=<name>` filters all return correct, independently-verified counts against the same live data used to diagnose the volume/liquidity question above.
