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
