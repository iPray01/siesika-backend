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
| GET | `/api/v1/cron/retry-payouts` | Retry withdrawals/payouts Paystack rejected for insufficient balance | Vercel Cron Secret |

> **Later addition:** `retry-payouts` — see "Payout retry queue (insufficient Paystack Balance)" in Implementation Notes below.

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
- **Live Paystack finding, not a code bug:** a real bulk-transfer attempt failed with `bulk_transfer_otp` — "You need to disable the OTP requirement to use this feature" (Settings → Preferences → Transfer Confirmation, in the Paystack dashboard). This is a merchant-account setting, not something the API can control. Confirmed the refund path handled it correctly: the reserved balance was restored exactly, the transaction recorded as `failed`, and the vault correctly excluded from the next cron run per the idempotency rule above.
  - **Correction (2026-09-01):** this was originally believed to be specific to `/transfer/bulk`, but a later live test showed a single (non-bulk) Sprint 02 withdrawal also gets stuck — Paystack held it at `GET /transfer/verify/:reference` → `status: "otp"` rather than rejecting it outright, so it just sits `pending` in our DB indefinitely instead of failing cleanly through the refund path above. The OTP setting applies to **both** `/transfer` and `/transfer/bulk`; disabling it in the dashboard is required for either to complete unattended. See `SPRINT_02_PERSONAL_SUSU_PAYMENTS.md` for the single-withdrawal case.
- **Cron auth:** `middleware/cron.js` compares `Authorization: Bearer <token>` against `CRON_SECRET` using `crypto.timingSafeEqual`, the same constant-time pattern used for the Paystack webhook signature — a plain `===` would leak a timing oracle for guessing the secret. Live-tested: wrong secret and missing header both 401.
- **`POST /transfers/internal` gained an idempotency key** (same mechanism as Sprint 02's deposit/withdraw — see that sprint's notes and `utils/idempotency.js`), found in the same post-Sprint-05 gap review: a client retry would otherwise re-run the atomic Postgres move a second time. Since this endpoint never touches a gateway (the whole operation is one DB transaction), the idempotency-conflict path is the simplest of the three: on a losing race, roll back both `vault_members` updates and return the winning attempt's result. Live-tested: same key → single transfer regardless of retries; different key (or no key) for the identical `{group_vault_id, amount}` → treated as a genuinely new transfer, as intended.

### Payout retry queue (insufficient Paystack Balance)
Discussed explicitly: instant withdrawals need the platform to hold a Paystack Balance float (not wait for T+1 merchant settlement), but a float can legitimately run dry between top-ups. Previously, *any* Paystack transfer rejection — a genuinely invalid recipient or a merely-temporary low balance — was treated identically: refund immediately, mark `failed`. That's wrong for the low-balance case: it silently reverses a withdrawal the platform still owes the user instead of just waiting for the float to be topped up.

- **Distinguishing the failure:** Paystack returns a stable `code: "insufficient_balance"` on both `POST /transfer` and `POST /transfer/bulk` for this specific case (confirmed live 2026-09-02, HTTP 400, identical shape either way) — reliably different from other rejections (e.g. `unprocessed_transaction` for a bad recipient). `utils/paystack.js` exports `isInsufficientBalance(gatewayResponseData)` for this check, used by both `confirmWithdrawal` and the cron bulk-payout path.
- **On insufficient_balance:** the transaction is left exactly as it already was — `status = 'pending'`, balance still reserved — instead of calling `refundFailedDebit`. The client-facing response for `confirmWithdrawal` is still a 200 (`data.queued: true`) since, from the customer's perspective, the withdrawal was legitimately accepted, just not immediately payable.
- **The retry signal — `transactions.gateway_transfer_code` (new column, nullable):** set only once Paystack actually *accepts* a transfer (i.e. returns a `transfer_code`) — for both the single-transfer and bulk paths. `status = 'pending' AND gateway_transfer_code IS NULL` unambiguously means "reserved, but Paystack never created a live transfer for it" — safe to retry with the *same* `gateway_reference`, since nothing is in flight at Paystack to duplicate.
- **`GET /api/v1/cron/retry-payouts` (new):** queries exactly that set, and for each row: creates a fresh transfer recipient (cheap, no money moves, same pattern already used elsewhere) and retries `initiateTransfer` with the original reference. Three outcomes per row: still `insufficient_balance` → left untouched for the next run; succeeds → `gateway_transfer_code` recorded, same as a first-attempt success (the real webhook settles it from there); anything else → treated as now genuinely permanent and refunded via the existing `refundFailedDebit`. Scheduled daily (`0 6 * * *` in `vercel.json`) — Vercel Hobby only allows daily cron, so tighter recovery (e.g. every 30 minutes) requires a Pro plan, or the endpoint can be triggered manually (`Authorization: Bearer <CRON_SECRET>`) right after topping up the Paystack Balance.
- **Bug fixed in passing:** the existing `processVaultPayouts` success response read `bulkResponse.data.data.status`, but `/transfer/bulk`'s `data` is an *array* (one entry per transfer, each with its own `status`), not an object — `gateway_status` in that response had always silently been `undefined`. Replaced with `gateway_statuses`, an array of `{ reference, status }`. Found while adding the `gateway_transfer_code` bookkeeping to the same success branch.
- **Live-tested end-to-end** against the real Paystack test API and Neon staging DB: confirmed the exact `insufficient_balance` response shape for both single and bulk transfers; manually seeded a `pending`/no-transfer-code withdrawal and ran `retryPendingPayouts` directly — it retried successfully, recorded `gateway_transfer_code`, and (since the webhook URL is correctly configured) the real Paystack `transfer.success` webhook settled it to `status = 'success'` moments later, exercising the entire chain from stuck payout to final settlement. A second retry pass correctly found nothing left to retry.
- **`utils/otp.js`** (factored out of `authController.js` for the withdrawal-OTP feature — see `SPRINT_02_PERSONAL_SUSU_PAYMENTS.md`) is unrelated to this feature but landed in the same pass; noted here only to avoid a dangling reference if this file is read standalone.
