# SieSika V1.1 — Sprint 04
## Zero-Fee Internal Transfers & Vercel Serverless Crons

### Objective
Implement atomic Personal Susu → Group Syndicate transfers and automated maturity payouts through Vercel Cron.

### Internal Transfer Rule
Transfers between a user's Personal Susu and Group Syndicate must:
- Execute entirely inside PostgreSQL.
- Be atomic.
- Bypass MoMo gateway fees.
- Create corresponding ledger transaction records.
- Never create an external MoMo payment for the internal movement.

### API
| Method | Endpoint | Purpose | Auth |
|---|---|---|---|
| POST | `/api/v1/transfers/internal` | Move Personal balance to Group Pool | Authenticated |
| GET | `/api/v1/cron/vault-payouts` | Find maturing vaults and initiate bulk payouts | Vercel Cron Secret |

### Maturity Payout
The cron process should:
1. Authenticate using `Authorization: Bearer ${CRON_SECRET}`.
2. Find maturing vaults.
3. Determine eligible balances.
4. Deduct GH₵1.00 per beneficiary payout.
5. Create payout/ledger records.
6. Trigger Paystack Bulk Transfer.
7. Reconcile transfer states.
8. Prevent duplicate payout processing.

### Vercel Configuration
```json
{
  "crons": [
    {
      "path": "/api/v1/cron/vault-payouts",
      "schedule": "0 0 * * *"
    }
  ]
}
```

### Acceptance Criteria
- Internal transfer is atomic.
- Failed internal transfer rolls back completely.
- No MoMo gateway call occurs for internal transfers.
- Cron rejects requests without the correct secret.
- Maturing vaults are detected.
- GH₵1.00 payout fee is applied per beneficiary.
- Bulk transfer is initiated only once per eligible payout.
- Transaction state can be reconciled after gateway response.

### Operational Safety
- Use idempotency controls for payout processing.
- Never mark a payout complete solely because the cron ran.
- Preserve failed/unconfirmed states for reconciliation.

### Out of Scope
Recurring daily pull debits and credit/lending functionality.

### Implementation Notes
- **`vercel.json` already matched this spec exactly** from Sprint 01 setup — no change needed.
- **Internal transfer scope:** always moves from the caller's own personal vault into a group they actively belong to (never an arbitrary vault-to-vault move) — matches the sprints README's Financial Rule "Personal → Group internal transfer: 0% gateway fee." Both the source (personal vault) and destination (an *active* — not pending — membership row) are locked with `FOR UPDATE` in one DB transaction; insufficient balance or non-membership rolls back completely before any row is touched. `tx_type = 'internal_transfer'`, `gateway_fee = 0`, `status = 'success'` immediately (no external confirmation needed, unlike deposits/withdrawals which start `pending`). Live-tested: atomic success, insufficient-balance rollback, and 403 for a group the caller isn't an active member of.
- **Maturity detection needs no new schema.** "Maturing" = `vaults.maturity_date <= CURRENT_DATE`. Idempotency ("prevent duplicate payout processing") is enforced by `NOT EXISTS (SELECT 1 FROM transactions WHERE source_vault_id = vaults.id AND tx_type = 'final_payout')` — once any payout transaction exists for a vault (`pending`, `success`, **or `failed`**), that vault is skipped on every future cron run. A failed payout is left for manual/admin reconciliation, not auto-retried — live-verified: a payout that failed at the bulk-transfer step left the vault correctly excluded from the very next run.
- **Personal vaults are eligible beneficiaries of their own maturity too** — the beneficiary query joins on any `status = 'active'` `vault_members` row regardless of `v_type`, so a personal vault (single owner) and a group vault (every active member) are found by the same query and processed identically.
- **Reserve-then-refund, same pattern as Sprint 02 withdrawals, extended not duplicated.** `paymentController.settleWithdrawal` was generalized to `settleDebit` (matches on `tx_type IN ('momo_withdrawal', 'final_payout')`) and `refundFailedWithdrawal` to `refundFailedDebit` (exported for reuse) — Paystack's `transfer.success`/`transfer.failed` webhook events look identical for a regular withdrawal and a maturity payout, so both are settled by the exact same webhook code path with no new event types to handle.
- **Two-phase payout processing, independent per beneficiary:** phase 1 reserves (zeroes) every eligible beneficiary's balance and records a `pending` transaction in its own small DB transaction — one beneficiary's DB failure doesn't block the others. Phase 2 creates a Paystack transfer recipient per beneficiary; a recipient-creation failure refunds just that one beneficiary and excludes them from the bulk call, without blocking the rest. The whole batch (all vaults, all beneficiaries, in one cron run) is submitted as a single `POST /transfer/bulk` call.
- **Live Paystack finding, not a code bug:** a real bulk-transfer attempt failed with `bulk_transfer_otp` — "You need to disable the OTP requirement to use this feature" (Settings → Preferences → Transfer Confirmation, in the Paystack dashboard). This is a merchant-account setting, not something the API can control. Confirmed the refund path handled it correctly: the reserved balance was restored exactly, the transaction recorded as `failed`, and the vault correctly excluded from the next cron run per the idempotency rule above. Note Sprint 02's single (non-bulk) `POST /transfer` for regular withdrawals did **not** hit this OTP requirement in testing — it appears specific to `/transfer/bulk`.
- **Cron auth:** `middleware/cron.js` compares `Authorization: Bearer <token>` against `CRON_SECRET` using `crypto.timingSafeEqual`, the same constant-time pattern used for the Paystack webhook signature — a plain `===` would leak a timing oracle for guessing the secret. Live-tested: wrong secret and missing header both 401.
- **`POST /transfers/internal` gained an idempotency key** (same mechanism as Sprint 02's deposit/withdraw — see that sprint's notes and `utils/idempotency.js`), found in the same post-Sprint-05 gap review: a client retry would otherwise re-run the atomic Postgres move a second time. Since this endpoint never touches a gateway (the whole operation is one DB transaction), the idempotency-conflict path is the simplest of the three: on a losing race, roll back both `vault_members` updates and return the winning attempt's result. Live-tested: same key → single transfer regardless of retries; different key (or no key) for the identical `{group_vault_id, amount}` → treated as a genuinely new transfer, as intended.
