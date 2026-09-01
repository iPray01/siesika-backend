# SieSika V1.1 — Sprint 05
## Platform Operations & Super Admin Controls

### Objective
Provide ArakNet Core staff with platform-level visibility, account controls, fraud/risk controls, escrow reconciliation support, and transaction diagnostics.

> **Note:** `GET /api/v1/admin/users/pending` and `PATCH /api/v1/admin/users/:id/approve` already shipped in Sprint 01 as a minimal scope exception (the `is_approved` gate needed an admin action to lift it). Do not re-implement them here — this sprint covers the remaining admin surface only.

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
