# Tests

Run with `npm test` (or `npm run test:coverage` for a coverage report).

## Strategy

`tests/unit/` — pure functions only (`utils/validators.js`, `utils/paystack.js`'s signature
verification and provider-code mapping). No DB, no network, fast and hermetic.

`tests/integration/` — real HTTP requests (via `supertest`) against the actual Express
`app` exported by `api/index.js`, hitting the **real local Postgres database** configured
in `.env`. The real Paystack API itself is never called — `internalTransfer` doesn't touch
it at all (pure Postgres); the tests that do exercise a Paystack-calling path
(`deposit.test.js`, `withdrawal.test.js`, `cronPayouts.test.js`) mock only
`utils/paystack.js`'s network-calling functions (`chargeMomo`, `createTransferRecipient`,
`initiateTransfer`, `initiateBulkTransfer`) via `jest.mock` + `jest.requireActual`, keeping
everything else in that module (webhook signature verification, provider/bank-code mapping,
`isInsufficientBalance`) real. Everything downstream of the mocked call — the DB
transaction, balance reservation, refund-on-failure, idempotent webhook settlement — runs
for real against Postgres.

This project's real risk lives almost entirely in SQL and multi-statement DB transactions
(row locking, atomic reserve-then-refund, idempotency races) — every actual bug found
during development this way (the `bank_code` casing mismatch, the personal-vault empty
title, the missing `toBankCode` export) was caught by exercising the real database, not by
mocking it out. Mocking `pg` would test very little of what actually matters here — hence
mocking only the Paystack HTTP boundary and nothing else.

## Test data isolation

Every test-created user's phone number starts with `0499` (see `tests/helpers/testUtils.js`)
— a range that will never collide with a real user, since `isValidPhoneNumber` requires an
exact 10-digit format and this prefix is reserved by convention in this repo only. Each
integration file cleans up its own users in `afterAll`. Never point `DATABASE_URL` at a
database you're not comfortable running `DELETE FROM users WHERE phone_number LIKE '0499%'`
against.

## Test safety: sandbox mode is forced on

`tests/jest.env.js` (wired in via `jest.config.js`'s `setupFiles`) loads `.env.test`
before any application module gets a chance to call `dotenv.config()` on `.env` itself —
dotenv never overwrites a variable that's already set, so this pins `SMS_SANDBOX_MODE` and
`EMAIL_SANDBOX_MODE` to `true` for every test run regardless of what `.env` has them set
to. Found while adding the Paystack-path tests below: `.env` had `EMAIL_SANDBOX_MODE=false`
with a real `RESEND_API_KEY`, so every test run that registers a user (nearly all of them)
was sending a real email. `DATABASE_URL`, `PAYSTACK_*`, `JWT_SECRET`, etc. still come from
`.env` as before — only the two sandbox flags are pinned.

## Rate limiting

Auth endpoints share a Postgres-backed rate limit (`middleware/pgRateLimitStore.js`). Each
integration file that hits `/auth/*` clears `rate_limit_windows` for the `auth:` prefix
before its tests run — otherwise accumulated hits from a previous run (or another file in
the same suite) could trip a 429 unrelated to the thing actually being tested. Most files do
this once, in `beforeAll`; `auth.test.js` clears in `beforeEach` instead, since it alone
makes far more than the 10-request auth limit across its own tests — clearing before every
test, not just once, keeps each test's outcome independent of how many auth calls preceded
it within that file.

## Paystack-calling paths

`deposit.test.js`, `withdrawal.test.js`, and `cronPayouts.test.js` cover the code paths
that call Paystack (deposit charge, withdrawal transfer + OTP confirm, cron bulk payout,
the daily payout-retry cron, and that same cron's stale-deposit reconciliation pass),
including the money-safety branches: gateway rejection (refund), `insufficient_balance`
(leave pending for the retry cron, don't refund), and webhook settlement
(`charge.success`/`transfer.success`, with a real HMAC-SHA512 signature computed against
`PAYSTACK_SECRET_KEY` — signature verification itself is never mocked). `cronPayouts.test.js`
also mocks `verifyChargeStatus` to cover the webhook-delivery blind spot: a deposit stuck
`pending` past 10 minutes is asked about directly and settled through the same
`settleDeposit()` the webhook itself uses — success, failure, still-genuinely-pending, a
failed gateway lookup, and a fresh (not-yet-stale) deposit correctly left alone. Only the
network-calling functions in `utils/paystack.js` are mocked (`jest.mock` +
`jest.requireActual` for everything else); the DB side of every path (vault
locking, balance reservation, refund-on-failure, idempotent settlement) runs for real.

## What's not covered

The mocked-Paystack tests above verify this codebase's own handling of Paystack's
documented response shapes — they can't catch Paystack's real API drifting from what's
mocked (a changed field name, a new rejection code). See the "Implementation Notes" in
`SPRINT_02_PERSONAL_SUSU_PAYMENTS.md` and `SPRINT_04_INTERNAL_TRANSFERS_CRONS.md` for what
was separately verified live against Paystack's real test API.
