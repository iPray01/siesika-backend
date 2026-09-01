# Tests

Run with `npm test` (or `npm run test:coverage` for a coverage report).

## Strategy

`tests/unit/` — pure functions only (`utils/validators.js`, `utils/paystack.js`'s signature
verification and provider-code mapping). No DB, no network, fast and hermetic.

`tests/integration/` — real HTTP requests (via `supertest`) against the actual Express
`app` exported by `api/index.js`, hitting the **real local Postgres database** configured
in `.env`. Paystack itself is never called — the endpoints under test either don't touch
it at all (`internalTransfer` is pure Postgres) or the tests seed state directly via SQL
instead of driving a real charge/transfer through Paystack's test API.

This project's real risk lives almost entirely in SQL and multi-statement DB transactions
(row locking, atomic reserve-then-refund, idempotency races) — every actual bug found
during development this way (the `bank_code` casing mismatch, the personal-vault empty
title, the missing `toBankCode` export) was caught by exercising the real database, not by
mocking it out. Mocking `pg` would test very little of what actually matters here.

## Test data isolation

Every test-created user's phone number starts with `0499` (see `tests/helpers/testUtils.js`)
— a range that will never collide with a real user, since `isValidPhoneNumber` requires an
exact 10-digit format and this prefix is reserved by convention in this repo only. Each
integration file cleans up its own users in `afterAll`. Never point `DATABASE_URL` at a
database you're not comfortable running `DELETE FROM users WHERE phone_number LIKE '0499%'`
against.

## Rate limiting

Auth endpoints share a Postgres-backed rate limit (`middleware/pgRateLimitStore.js`). Each
integration file that hits `/auth/*` clears `rate_limit_windows` for the `auth:` prefix in
its own `beforeAll` — otherwise accumulated hits from a previous run (or another file in
the same suite) could trip a 429 unrelated to the thing actually being tested.

## What's not covered

Paystack-calling code paths (deposit charge, withdrawal transfer, cron bulk payout) are
exercised manually against Paystack's real test API rather than automated — see the
"Implementation Notes" in `SPRINT_02_PERSONAL_SUSU_PAYMENTS.md` and
`SPRINT_04_INTERNAL_TRANSFERS_CRONS.md` for what was verified and how. Automating those
would need either a Paystack sandbox mock or VCR-style recorded fixtures — worth adding
later, not attempted here.
