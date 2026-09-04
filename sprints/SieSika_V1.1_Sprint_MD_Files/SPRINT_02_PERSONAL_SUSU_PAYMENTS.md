# SieSika V1.1 — Sprint 02
## Personal Susu, Payments & Double-Entry Ledger

### Objective
Implement the Personal Susu vault, MoMo deposits through Paystack/Hubtel, cryptographically verified webhooks, ledger settlement, withdrawals, and transaction history.

### Core Financial Rules
#### MoMo Deposit
- User absorbs the gateway fee.
- Calculate the 1.95% MoMo gateway fee dynamically.
- Add the fee to the checkout amount.
- The net requested savings amount is credited to the vault after successful settlement.

#### MoMo Withdrawal / Payout
- Deduct a flat GH₵1.00 gateway transfer fee from the beneficiary balance before initiating the transfer.

#### Ledger
- Financial state changes must be represented through database transactions.
- Webhook settlement must credit the vault atomically.
- Maintain transaction history for deposits, payouts, and internal transfers.

### API
| Method | Endpoint | Purpose | Auth |
|---|---|---|---|
| POST | `/api/v1/vaults/personal` | Create Personal Susu vault with optional target and maturity date | Authenticated |
| GET | `/api/v1/vaults/personal` | Fetch active personal vault balance and running totals | Authenticated |
| POST | `/api/v1/payments/deposit/initialize` | Generate MoMo pay-in prompt with 1.95% processing fee | Authenticated |
| POST | `/api/v1/webhooks/paystack` | Verify gateway signature and settle ledger | Gateway Signature |
| POST | `/api/v1/vaults/personal/withdraw` | Validate balance/threshold, deduct GH₵1 and trigger Transfer API | Authenticated |
| GET | `/api/v1/transactions` | Retrieve deposits, payouts and internal transfers | Authenticated |

> **Later addition:** `POST /vaults/personal/withdraw` was split into a two-step OTP-confirmed flow — see "Withdrawal OTP confirmation" in Implementation Notes below. `POST /vaults/personal/withdraw/confirm` was added; the original endpoint's role changed from executing the withdrawal to only requesting it.

### Payment Flow
1. User selects deposit amount.
2. Server calculates the 1.95% gateway fee.
3. Paystack/Hubtel payment is initialized.
4. Gateway processes the MoMo payment.
5. Gateway webhook reaches the API.
6. Signature is verified.
7. Ledger transaction is committed atomically.
8. Personal vault balance is updated.
9. Transaction is recorded.

### Withdrawal Flow
1. User requests withdrawal.
2. Verify authentication and account status.
3. Validate available balance and minimum threshold.
4. Deduct GH₵1.00 transfer fee.
5. Record pending payout.
6. Trigger gateway transfer.
7. Reconcile success/failure through the transaction state.

### Acceptance Criteria
- Personal vault can be created.
- Deposits include the configured gateway fee.
- Invalid webhook signatures are rejected.
- Valid webhook settlement updates the ledger exactly once.
- Withdrawal cannot exceed available balance.
- GH₵1.00 fee is deducted before transfer.
- User can view transaction history.

### Out of Scope
Group syndicates, internal personal-to-group transfers, scheduled maturity payouts, admin controls, and credit scoring.

### Implementation Notes
- **Schema:** no new tables — `vaults`, `vault_members`, `transactions` already existed from Sprint 01's foundational migration. Added one safeguard: a partial unique index `idx_one_personal_vault_per_user ON vaults(created_by) WHERE v_type = 'personal'` so a race between duplicate create-vault requests can't produce two personal vaults for one user. A personal vault's balance is `vault_members.contributed_amount` on its single `owner` row.
- **Approval gating:** `POST /vaults/personal` and `GET /vaults/personal` only require login (`verifyToken`) — vault setup isn't money movement, so an unapproved user can prepare their vault while waiting on a Super Admin. `POST /vaults/personal/withdraw` and `POST /payments/deposit/initialize` require `requireApproved` (Sprint 01's gate) since those move real money. `POST /webhooks/paystack` has no user auth at all — see below.
- **Paystack email:** the API requires an email on every charge/recipient call, but registration only collects a phone number. A placeholder `<phone_number>@siesika.app` is synthesized in `paymentController.initializeDeposit` — users never see or provide a real email.
- **Live Paystack test calls, not mocked:** `PAYSTACK_SECRET_KEY`/`PAYSTACK_PUBLIC_KEY` test keys were already configured, so `utils/paystack.js` calls Paystack's real test-mode API directly (no sandbox flag, unlike `SMS_SANDBOX_MODE`). Verified live: charge requests reach Paystack correctly (declined only for lacking a real Ghana test MoMo number — not a code issue); a full withdrawal was pushed further and failed only on "insufficient Paystack test balance" (expected, uncredentialed test account).
- **A single withdrawal, not just cron bulk payouts, can get stuck at Paystack's `status: "otp"`.** Confirmed live 2026-09-01: `GET /transfer/verify/:reference` for a real test withdrawal returned `status: "otp"` — Paystack is holding the transfer pending finalization via `POST /transfer/finalize_transfer` with an OTP sent to the *merchant's own* registered contact, not the customer. This codebase never implements that finalize step (impractical for an unattended backend integration), so an affected transfer just sits `pending` in our DB forever regardless of the webhook being correctly configured. Same constraint already known for cron bulk payouts (`SPRINT_04_INTERNAL_TRANSFERS_CRONS.md`) — fix is the same: Paystack Dashboard → Settings → Preferences → Transfers → disable "Enable OTP for transfers." A transfer already stuck in `otp` status when the setting is disabled still needs manual finalization/cancellation in the Paystack dashboard; it does not auto-resolve retroactively.
- **Confirmed Paystack Ghana test MoMo number:** `0551234987` (MTN) charges successfully in test mode and settles — confirmed live via `GET /transaction/verify/:reference` on 2026-09-01. A real phone number is always declined with "Please use the test mobile money number since you are doing a test transaction," regardless of network/amount — not a code issue, expected test-mode behavior.
- **Webhook URL must be configured in the Paystack dashboard for deposits to ever leave `pending`.** `initializeDeposit` only *starts* the charge; `settleDeposit` (which flips `transactions.status` to `success`/`failed` **and** credits `vault_members.contributed_amount` atomically) only ever runs from the `POST /webhooks/paystack` handler, triggered by Paystack's `charge.success`/`charge.failed` webhook event. If the webhook URL isn't set (Settings → API Keys & Webhooks → Webhook URL → `https://<deployment>/api/v1/webhooks/paystack`), Paystack has nowhere to deliver the event and the transaction sits `pending` forever even though the charge succeeded on Paystack's side — confirmed live: a deposit Paystack itself reported as `status: "success"` never settled in our DB because the event was never delivered. **Manually editing `transactions.status` to bypass this is unsafe** — it skips the `vault_members.contributed_amount` credit entirely, silently under-crediting the vault while the transaction row looks settled; found and fixed once live via a direct DB correction, not a code change.
- **MoMo provider codes — two different formats, both live-verified 2026-09-01:**
  - `POST /charge`'s `mobile_money.provider` wants lowercase slugs: `mtn` / `vod` / `atl`.
  - `POST /transferrecipient`'s `bank_code` wants uppercase codes from `GET /bank?currency=GHS&type=mobile_money`: `MTN` / `VOD` / `ATL`.
  - Using the charge-style lowercase code for `bank_code` fails with `invalid_bank_code` — caught live during testing and fixed in `utils/paystack.js` (`toProviderCode` vs `toBankCode`). Re-verify against that endpoint if Paystack reports `invalid_bank_code` again.
- **Webhook signature verification:** `api/index.js` now installs `express.json({ verify: ... })` to capture the raw request bytes onto `req.rawBody`, because the parsed-then-re-serialized `req.body` is not guaranteed to byte-match what Paystack signed. `paystackWebhook` computes an HMAC-SHA512 over `req.rawBody` using `PAYSTACK_SECRET_KEY` and compares it to the `x-paystack-signature` header; a mismatch returns 401. Live-tested: a tampered signature is rejected, a correctly-signed `charge.success` event settles the ledger, and a replayed copy of the same event is a verified no-op (the settle functions check `status = 'pending'` under `FOR UPDATE` before crediting, so retried webhook deliveries can't double-credit).
- **Withdrawal balance handling — reserve-then-refund:** the requested amount is deducted from `vault_members.contributed_amount` and the transaction row inserted as `pending` inside one DB transaction at request time (so a concurrent withdrawal can't over-draw the same balance). The Paystack recipient-creation and transfer-initiation calls happen after that DB transaction commits (network calls should never hold a DB transaction open). If either gateway call fails, `refundFailedWithdrawal` puts the amount back and marks the transaction `failed` — live-tested against two different real Paystack failure modes (`invalid_bank_code`, `insufficient_balance`) and confirmed the balance was restored exactly, not left short, in both cases. On success, final settlement (or failure via `transfer.reversed`) is reconciled by the same webhook that handles deposits.
- **API reference page:** Sprint 02 endpoints were added to `api/index.js`'s `sections` array (Personal Vault, Payments, Transactions) following the Sprint 01 pattern. The webhook endpoint uses a new `Gateway Signature` auth style — the sandbox's "Try it" tab deliberately does not attempt to fake Paystack's HMAC signature (that would require exposing `PAYSTACK_SECRET_KEY` to client-side JS), so trying it from the browser correctly returns 401 with an explanatory note.
- **Webhook signature comparison hardened further:** the `hash === signatureHeader` check above was later upgraded to `crypto.timingSafeEqual` — a plain string comparison leaks how many leading bytes matched via response timing. Amount inputs (`deposit`, `withdraw`, vault `target_amount`) also gained `Number.isFinite`-based bounds checking (rejecting `Infinity`/`NaN`/negative/over-cap values, not just `isNaN`) via `utils/validators.js`. Full rationale in the root `README.md`'s **Security Controls** section, which covers this alongside the Sprint 01 auth hardening.
- **Bug fix — personal vault `title` could be empty:** found during a post-Sprint-05 gap review. `createPersonalVault`'s own inline check only enforced a max length, not non-empty — `title: "   "` passed validation and was stored as `""`. Sprint 03's group creation already used a proper shared `isValidTitle` validator (rejects whitespace-only) that personal-vault creation never adopted. Fixed by switching `createPersonalVault` to use the same `isValidTitle`. Live-tested: whitespace-only title now returns 400; omitting `title` still correctly defaults to `"My Susu Vault"`.
- **Idempotency keys added to `deposit/initialize` and `withdraw`:** found during the same gap review — every call generated a fresh `gateway_reference` and reserved/moved money unconditionally, so a client retry after a timeout (a normal, expected failure mode over MoMo networks) would double-charge or double-withdraw. Both endpoints now accept an optional `Idempotency-Key` header (`utils/idempotency.js`); a request carrying a key that's already backed a transaction for that user returns the original recorded result instead of re-executing. Guaranteed at the DB level, not just app logic: `transactions.idempotency_key` plus a partial unique index (`idx_transactions_idempotency` on `(user_id, idempotency_key) WHERE idempotency_key IS NOT NULL`) means even a genuine race between two near-simultaneous identical-key requests is caught — the loser's DB work (balance reservation included) is rolled back and it returns the winner's result instead of erroring. Fully backward compatible: omitting the header behaves exactly as before. Live-tested end-to-end: same-key retry after a real Paystack failure replayed the cached failure without re-deducting the balance; a different key (or no key) for the same operation proceeded as a genuinely new transaction. Full design notes in `SPRINT_04_INTERNAL_TRANSFERS_CRONS.md`, which shares the same mechanism for `/transfers/internal`.
- **`GET /transactions` gained pagination:** found in the same gap review — unlike Sprint 05's admin listings, this endpoint returned every transaction unbounded, which degrades for a long-lived heavy user. Now takes `limit` (max 100, default 50) and `offset`, both clamped rather than rejected if out of range, returning the same `pagination: { total, limit, offset }` shape the admin listings already use. The clamping helper (`clampInt`) was factored out of `adminController.js` into `utils/validators.js` so both share one implementation instead of two copies. 4 new integration tests, including that an out-of-range `limit` is clamped, not rejected.
- **Bug fix — a gateway rejection was invisible in server logs.** Found investigating a real production report: `POST /payments/deposit/initialize` returned "Failed to initialize MoMo deposit with the payment gateway." and the client-visible response body already carried Paystack's actual error in a `gateway` field — but nothing about *why* was ever logged server-side, so the Vercel logs for that request showed nothing but a generic `res 502`, making it undiagnosable from logs alone without the client's own response body. Every Paystack `!response.ok` branch in `paymentController.js` (deposit charge, transfer-recipient creation, transfer initiation) and `cronController.js` (per-beneficiary recipient creation, bulk transfer) now calls `req.log.error({ gatewayStatus, gateway }, ...)` immediately before responding, so the real Paystack rejection reason shows up directly in server logs going forward.
- **Withdrawal OTP confirmation:** requested explicitly as a security control — a withdrawal now requires confirming a one-time code before any money moves, the same defense-in-depth already used for registration/password-reset (protects against a stolen/leaked bearer token being enough on its own to drain a vault).
  - **Schema:** `users` gained `withdrawal_otp VARCHAR(6)`, `withdrawal_otp_expires TIMESTAMP WITH TIME ZONE`, `withdrawal_pending_amount NUMERIC(12, 2)` — same single-slot-per-user pattern as `reset_otp`/`registration_otp`, not a separate table, consistent with the existing OTP columns.
  - **`generateOtp`/`OTP_VALIDITY_MS` factored out of `authController.js` into a new shared `utils/otp.js`** so `paymentController.js` doesn't duplicate them — behavior is unchanged (still a 6-character hex code, still a 15-minute window), this was a pure relocation.
  - **`POST /vaults/personal/withdraw` (step 1, "request"):** validates the amount and does a read-only balance check (no lock, no reservation — the balance is re-validated for real inside step 2's DB transaction, since it can change, or the OTP might never be confirmed, in between), generates an OTP, stores it plus the requested amount on the user's row, sends it via `sendSms` (same `SMS_SANDBOX_MODE` convention — returns `data.sandbox_otp` when sandboxed), and returns without moving any money or writing a transaction row.
  - **`POST /vaults/personal/withdraw/confirm` (step 2, "confirm", new endpoint):** takes only `{ otp }` — the amount is read back from `withdrawal_pending_amount` server-side, never trusted from the client, so a tampered or stale amount can't be substituted at confirm time. Validates the OTP and expiry, then immediately clears all three OTP columns (single-use, before doing anything else) so a replayed/reused code cleanly 400s instead of double-withdrawing. From there it runs exactly the same reserve-then-refund-on-failure logic the old single-step `withdraw` used (vault lock, balance re-check, `Idempotency-Key` handling, Paystack recipient + transfer calls, `refundFailedDebit` on any gateway failure) — this logic itself did not change, only what triggers it.
  - **Live-tested end-to-end** against a local Postgres test user (fake phone number, so the actual Paystack transfer legitimately succeeded — transfers don't require Paystack's specific test MoMo number the way charges do): wrong OTP correctly rejected with the balance untouched; correct OTP executes the withdrawal exactly once with the right balance delta; replaying the same (now-cleared) OTP a second time is rejected, not a double-withdrawal; requesting more than the available balance is still rejected at step 1.
  - Documentation-page and README updates cover the new endpoint; existing tests didn't cover the old single-step withdraw either (Paystack-calling paths remain manually verified, see the open gap in `README.md`), so nothing needed updating there.

### Deposit stuck at Paystack's `send_otp` status (2026-09-03)
Found live: a real deposit attempt returned `gateway_status: "send_otp"` from `initializeDeposit` — Paystack Ghana's MoMo charge flow can require an OTP that **Paystack itself** sends and validates (a separate step from the customer's own MoMo network PIN prompt behind `pay_offline`) — and this codebase had no way to submit it back, so the deposit stayed stuck with no way to complete it.

- **`utils/paystack.js` gained `submitChargeOtp({ otp, reference })`** — `POST /charge/submit_otp`, same `paystackRequest` wrapper every other Paystack call uses.
- **`POST /api/v1/payments/deposit/submit-otp` (new)** — `{ reference, otp }`. Looks up the transaction by `gateway_reference` and 404s unless it belongs to the caller and is a `momo_deposit`; 400s if it's no longer `pending` (already settled, or never needed an OTP in the first place). Forwards the OTP to Paystack and returns its `gateway_status`/`display_text`, mirroring `initializeDeposit`'s response shape.
- **Settlement is unchanged** — still only ever happens via the `charge.success`/`charge.failed` webhook (`settleDeposit`). This endpoint doesn't flip the transaction's status itself; it only unblocks the gateway side so Paystack can proceed to actually process the charge and eventually fire that webhook.
- **Live-tested against the real Paystack test API**, guard clauses via a directly-inserted fake `pending` transaction row: missing `reference`/`otp` → 400; unknown reference → 404; a reference belonging to another user or a non-deposit transaction → 404; a `pending` deposit whose OTP was submitted → the request correctly reached Paystack's real `/charge/submit_otp` endpoint and got back Paystack's own `transaction_not_found` rejection for the fake reference (proving the request shape, auth header, and body are all correct); marking the same row `success` first and retrying → 400 ("no longer awaiting an OTP"). A genuine end-to-end `send_otp` → settled flow still needs a real in-flight deposit from an actual MoMo phone to fully observe, which this environment has no way to trigger on its own.

### Vault editing (2026-09-02)
Requested explicitly: allow a vault's details to be edited after creation, not just at creation. This covers the personal vault; the group-vault equivalent is documented in `SPRINT_03_SYNDICATES_GROUPS.md` since it's gated by that sprint's group-admin middleware.

- **`PATCH /api/v1/vaults/personal` (new, in `vaultController.js` alongside `createPersonalVault`/`getPersonalVault`)** — any subset of `title`, `target_amount`, `maturity_date`; at least one required (400 otherwise). Same validation as `createPersonalVault`: `isValidTitle`, the identical inline `Number.isFinite`-based `target_amount` bounds check, `isFutureDate` for `maturity_date`. `title`/`maturity_date` live on the `vaults` row, `target_amount` lives on the caller's own `vault_members` row — both updated inside one DB transaction (`BEGIN`/`COMMIT`/`ROLLBACK`) so a failure partway through never leaves them inconsistent.
- **`contributed_amount` (the actual balance) is deliberately not accepted here, or anywhere near this endpoint.** It only ever changes through a deposit, withdrawal, or internal transfer — never a direct client-supplied value — exactly the same principle already documented above for the withdrawal reserve-then-refund flow. Allowing a "balance" field on a PATCH would undo every one of those guarantees.
- **Live-tested** against Neon `siesika-staging`: created a personal vault, `PATCH`'d `title` + `target_amount` together in one call, confirmed both changed on a follow-up `GET /vaults/personal` and `balance` stayed untouched; a request with no fields at all correctly 400'd.
