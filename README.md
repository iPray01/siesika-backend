# SieSika Backend

Node.js / Express API for SieSika by ArakNet Core — a MoMo-integrated micro-savings platform. Built as Vercel Serverless Functions on top of Neon PostgreSQL.

This project is built **sprint by sprint** against `sprints/SieSika_V1.1_Sprint_MD_Files/`. This README tracks what is actually implemented right now — check the sprint docs for the full planned scope.

## Stack
- Node.js / Express, deployed as Vercel Serverless Functions
- Neon Serverless PostgreSQL (`pg`)
- JWT authentication, bcrypt password hashing
- Arkesel v2 SMS API for OTP delivery
- Paystack API for MoMo deposits (charge) and withdrawals (transfer)
- API prefix: `/api/v1/*`

## Setup

```bash
npm install
cp .env.example .env   # fill in real values
node generate-secret.js  # generate JWT_SECRET / CRON_SECRET
```

Apply `db/init.sql` against your Neon database before starting the server.

```bash
npm run dev   # nodemon, local dev
npm start     # plain node
```

Server runs at `http://localhost:5000`, root docs page at `http://localhost:5000/api/v1`.

> **Schema note:** `db/init.sql` is the schema for a fresh database only — it is not a migration runner. If your database already existed before a column was added (e.g. `is_approved`), apply it manually:
> ```sql
> ALTER TABLE users ADD COLUMN IF NOT EXISTS is_approved BOOLEAN NOT NULL DEFAULT FALSE;
> ```
> Without it, register/login/admin-approve fail with `column "is_approved" does not exist`.
>
> Personal vault withdrawals now route through admin approval (see "Withdrawal Approval" below) — a new `tx_status` value backs that. On an existing database, apply it manually (must run as its own statement, outside any transaction that also uses the new value):
> ```sql
> ALTER TYPE tx_status ADD VALUE IF NOT EXISTS 'awaiting_admin_approval';
> ```
> Without it, confirming a personal vault withdrawal fails with `invalid input value for enum tx_status`.
>
> A new unique index closes a double-debit race in the maturity-payout cron (see "Money-movement transaction safety audit" below). On an existing database:
> ```sql
> CREATE UNIQUE INDEX IF NOT EXISTS idx_one_final_payout_per_vault ON transactions(source_vault_id) WHERE tx_type = 'final_payout';
> ```
> Safe to run even if a vault somehow already has more than one `final_payout` row — the index creation will fail loudly (not silently corrupt data) if so, which itself would mean that vault needs manual reconciliation regardless.

### Environment variables
See `.env.example` for the full list. Notable ones:
- `DATABASE_URL` — Neon Postgres connection string.
- `JWT_SECRET`, `JWT_EXPIRES_IN` — auth token signing.
- `ARKESEL_API_KEY`, `ARKESEL_SENDER_ID` — OTP SMS delivery.
- `SMS_SANDBOX_MODE` — defaults to `true`. While true, every OTP-issuing endpoint (`register`, `register/resend-otp`, `forgot-password`) logs the SMS instead of sending it via Arkesel, so no SMS credits are burned in development — and, since there's no real phone to receive it, the response body also includes `data.sandbox_otp` with the code so it can be tested directly (via curl, or the `/api/v1` sandbox page) without tailing server logs or querying the DB. `sandbox_otp` is never present once sandboxed mode is off. Set to `false` (and provide a real `ARKESEL_API_KEY`) to send live SMS. `api/index.js` logs a startup warning if `NODE_ENV=production` and this is still not `false`, so forgetting to flip it doesn't fail silently.
- `RESEND_API_KEY`, `RESEND_FROM_EMAIL` — email OTP delivery (registration, and re-verification after an email change). `EMAIL_SANDBOX_MODE` is the same convention as `SMS_SANDBOX_MODE` — defaults to `true`, logs instead of sending and returns `data.sandbox_email_otp`. Email verification (`email_verified`) is purely informational and never blocks login, unlike phone verification.
- `FRONTEND_URL` — where the "Verify my email" button in the verification email redirects to (`FRONTEND_URL/profile`) after a successful click. Optional — if unset, the link still works, it just shows a plain success/failure page instead of redirecting.
- `PAYSTACK_SECRET_KEY`, `PAYSTACK_PUBLIC_KEY` — deposit/withdrawal calls hit Paystack's real API directly (test-mode keys hit their test environment). There is no sandbox toggle for payments the way there is for SMS.
- `CORS_ALLOWED_ORIGINS` — comma-separated **real deployed frontend** origins (e.g. `https://siesika-admin.vercel.app`). Unset in dev (permissive); set explicitly before deploying to production. Do **not** list `http://localhost:<port>` entries here — every localhost/127.0.0.1 origin is always allowed regardless of port (see `api/index.js`), so a local frontend dev server works no matter which port it happens to be running on, in every environment including production.

## Testing

```bash
npm test              # runs the full suite once
npm run test:coverage # same, with a coverage report
```

Unit tests (`tests/unit/`) cover the pure validation and Paystack helper functions. Integration tests (`tests/integration/`) drive real HTTP requests against the actual Express app and hit the real local Postgres database configured in `.env` — this project's risk lives in SQL and multi-statement DB transactions, not pure functions, so that's where the tests are too. The Paystack-calling paths (deposit, withdrawal, cron payouts) are covered with only the network-calling functions in `utils/paystack.js` mocked — everything else, including webhook signature verification, runs for real. Full rationale, test-data isolation, and rate-limit handling in `tests/README.md`.

## Logging

Structured logging via [pino](https://getpino.io) — `utils/logger.js` (the shared logger instance) and `middleware/requestLogger.js` (per-request logging via `pino-http`, mounted first in `api/index.js` so every request is logged regardless of what happens downstream).

- Every request gets a correlation id (`req.id`), echoed back as the `X-Request-Id` response header on every response, success or error. A user reporting "I got an error" can hand you that header value, and it's directly greppable in the logs — it appears on every log line for that request, including the full error object and stack trace if one occurred.
- `pino-http`'s default request serializer logs every header, which would put the `Authorization` bearer token straight into the logs — `requestLogger.js` overrides it to log only `method`/`url`/`id`.
- `utils/logger.js` always emits plain JSON — structured JSON lines everywhere, no `transport` option. **Do not add one.** Pino's `transport` spawns a `worker_threads` Worker that dynamically resolves the target module (e.g. `pino-pretty`) from a real file path; this breaks under any bundler, including Vercel's (it bundles serverless functions with Rolldown). It doesn't fail loudly — it silently hands back a broken logger missing methods like `.child`, which crashed the entire API on every request in the first staging deploy (`TypeError: prevLogger.child is not a function`). Pretty local output is done by piping the process's own stdout through the `pino-pretty` CLI as a *separate OS process* instead — see the `"dev"` script in `package.json`. That's the only place `pino-pretty` may be invoked; it must never be `require()`'d or referenced by any file the server itself loads.
- Route handlers use `req.log.error({ err }, 'Some Error')` (a request-scoped child logger — automatically includes that request's id). Code with no request in scope (webhook settlement helpers, the rate-limit store, `cronController`'s per-beneficiary reservation) imports the shared `logger` from `utils/logger.js` directly instead.
- `LOG_LEVEL` env var controls verbosity (see `.env.example`). `npm test` forces `LOG_LEVEL=silent` so test output stays focused on Jest's own pass/fail reporting.
- **The rate limiter's DB store fails open, not closed.** `middleware/pgRateLimitStore.js` runs on every request via `apiLimiter` (global, before any route). Every method catches its own DB errors — `increment()` specifically returns `{ totalHits: 1, resetTime: undefined }` (allowing the request through) rather than letting a database hiccup propagate and 500 the entire API, including routes that touch no database at all. This was a real bug, not a defensive assumption — see the Sprint 01 "Critical Bug Fix" notes for how it was found.

## Security Controls

Cuts across sprints, so it's documented once here rather than duplicated per sprint file. Everything below was added and live-tested against the real local Postgres + Paystack test API, not just reasoned about.

| Control | Where | What it defends against |
|---|---|---|
| `helmet()` (CSP off, everything else on) | `api/index.js` | Clickjacking, MIME-sniffing, and other header-level attacks. CSP is off only because the `/api/v1` reference page loads the Tailwind CDN script + Google Fonts. |
| `trust proxy` set | `api/index.js` | Without it, behind Vercel's proxy `req.ip`/`req.protocol` reflect the proxy, not the client — breaking rate limiting and the reference page's cURL host. |
| CORS allowlist via `CORS_ALLOWED_ORIGINS` | `api/index.js` | Restricts cross-origin requests to known frontends in production; permissive by default in dev. Any `localhost`/`127.0.0.1` origin (any port) is always allowed regardless of environment, so a local frontend dev server never needs to be added to the list, and never breaks when its dev server picks a different port. |
| `express.json({ limit: '20kb' })` | `api/index.js` | Oversized-payload DoS. |
| Rate limiting — 10/15min on auth endpoints, 300/15min general, DB-backed store | `middleware/rateLimiters.js`, `middleware/pgRateLimitStore.js`, `routes/authRoutes.js` | Brute-force login, credential stuffing, and reset-OTP guessing. The counter store is Postgres-backed (`rate_limit_windows`), not in-memory — an in-memory store can't enforce a limit across Vercel's separate serverless function instances, which don't share memory. Live-tested: 11th rapid login attempt in a window returns 429, and — critically — a second, entirely separate Node process immediately sees the same exhausted limit instead of starting with its own fresh quota. |
| Global JSON error handler + JSON 404 | `api/index.js` | Malformed request bodies and unmatched routes previously fell through to Express's default HTML error page, which can include a stack trace in non-production. Now always clean JSON, no stack traces. |
| JWT algorithm pinned (`algorithms: ['HS256']` on verify, `algorithm: 'HS256'` on sign) | `middleware/auth.js`, `controllers/authController.js` | Algorithm-confusion attacks, where a forged token claims a different algorithm than the server expects. |
| Login timing equalized (dummy `bcrypt.compare` for nonexistent accounts) | `controllers/authController.js` | Without this, "no such account" returned instantly while "wrong password" took ~70ms of real bcrypt work — the gap lets an attacker enumerate registered phone numbers purely from response time. Live-measured: both cases now land in the same ~70–95ms band. |
| Suspended-account check moved after password verification | `controllers/authController.js` | Previously an attacker who merely *guessed* a valid phone number learned the account was suspended without proving they knew the password. |
| Constant-time webhook signature comparison (`crypto.timingSafeEqual`) | `utils/paystack.js` | A plain `===` string comparison leaks how many leading bytes matched via response timing, letting an attacker recover a valid Paystack signature byte-by-byte. |
| Input validation: phone format, MoMo network allowlist, password ≥ 8 chars, amount bounds | `utils/validators.js`, used in `authController`, `vaultController`, `paymentController` | Malformed/malicious input reaching the DB or Paystack. Amount validation specifically uses `Number.isFinite`, not `isNaN` — `isNaN(Infinity)` is `false`, so the old check let `"Infinity"` through as a valid amount. |
| Reused (constant) DB-level user role/status lookup on every request, not the JWT's stale claims | `middleware/auth.js` (pre-existing, Sprint 01) | A demoted/suspended user's still-valid-looking JWT can't retain old privileges — every request re-checks `sys_role`/`is_suspended`/`is_approved` from the database. |
| JWT `token_version` claim, bumped on password reset **and on every login** (single active session) | `users.token_version`, `authController.js`, `middleware/auth.js` | A token issued before a password reset (e.g. one an attacker obtained via a compromised password) staying valid for its full 7-day life even after the password changes — resetting a password now actually revokes every session that predates it. Bumping it on every login, not just reset, means logging in from a new device automatically invalidates every token from a previous one — a stolen/leftover token from one place stops working the moment the account is used from another. |
| Idempotency-Key support on money-moving endpoints | `utils/idempotency.js`, deposit/withdraw/internal-transfer controllers | Duplicate execution from a client retry after a network timeout (a normal MoMo/mobile-network failure mode) — without it, a retried request would double-charge, double-withdraw, or double-transfer. Enforced at the DB level via a partial unique index, not just app logic, so a genuine race between two identical-key requests can't both succeed. |

**Known accepted risk, not fixed:** registration and login both reveal whether a phone number is already registered (409 on register, and account-suspended detail post-password-check on login) — standard UX tradeoff for most consumer apps, not hardened further here.

## Database & Connection Pooling

`config/db.js` uses `pg`, not `@neondatabase/serverless` — a deliberate decision, not an oversight, despite the sprints README's "Shared Product Context" naming the latter.

**Why not switch drivers:** `@neondatabase/serverless`'s `Pool` only works against Neon's own WebSocket proxy infrastructure. Local development here connects to a plain `localhost` Postgres instance (no Neon proxy in front of it) — switching would have broken `npm run dev` entirely unless a local WebSocket proxy container were also introduced, which is new operational overhead nobody asked for. `@neondatabase/serverless` also offers a simpler HTTP `neon()` tagged-template function, but that supports only one-shot queries with no session/transaction state — incompatible with this codebase, which relies on `db.pool.connect()` → `BEGIN` → (locked reads, multiple writes) → `COMMIT` for every money-moving operation (deposits, withdrawals, transfers, group approvals, cron payouts).

**What actually fixes the named problem** ("cold starts can exhaust Neon's connection cap under load") without any of that risk:
- `config/db.js` now sets an explicit, small `max` pool size in production (`3`, vs. `pg`'s default of `10`) — each serverless function instance holds far fewer connections, so a burst of concurrent invocations doesn't multiply as fast.
- Production `DATABASE_URL` should use Neon's **pooled** connection string (the `-pooler` hostname — see `.env.example`), which multiplexes many client connections onto a small number of real Postgres backends via PgBouncer on Neon's own infrastructure. This is Neon's own documented recommendation for serverless deployments using a standard driver, not a workaround.
- Local dev is completely unaffected either way — plain Postgres, no pooler needed, `max: 10`.
- The ~15 lines of dead commented-out duplicate pool config were removed from the file.
- For any non-local `DATABASE_URL`, the pool sets `family: 4, autoSelectFamily: false`. Node's `autoSelectFamily` (Happy Eyeballs, default since Node 20) races a parallel IPv6 connection attempt alongside IPv4 when connecting by hostname; in a network where the IPv6 path is unreachable, that race is one source of `AggregateError` connection failures even though a plain IPv4-only connect succeeds. This removes that specific failure mode — it is not a claim that every possible connectivity issue between the `pg` driver and a remote host is solved by it.

If a genuine need for `@neondatabase/serverless` arises later (e.g. deploying to the Edge runtime, where raw TCP/WebSocket connections aren't available at all), it should come with an explicit local-dev story (a documented proxy setup), not a silent swap.

## Instant Withdrawal & Floating Balance

A Susu vault's value proposition depends on withdrawals feeling instant — but Paystack settles collected MoMo deposits into the merchant's account on a T+1 schedule, not immediately. Two things are deliberately *not* coupled to that settlement delay:

- **A deposit becomes withdrawable the moment Paystack confirms the *charge*** (`charge.success`, credited via `settleDeposit`) — not when Paystack later *settles* that charge into the merchant's own account. These are different Paystack events; gating withdrawal eligibility on the second one would mean money couldn't be withdrawn for a day or more after every deposit, which defeats the product.
- **Instant payouts are instead funded from a Paystack Balance float** — capital the business deliberately keeps sitting in Paystack (auto-sweep to the bank account disabled) specifically so `POST /transfer` has something to draw from without waiting on settlement. This is a treasury/capital decision made outside this codebase, not something the API can create on its own — sizing the float against expected withdrawal volume is a business call, and it carries real counterparty risk (the money is in Paystack's custody until paid out).

Because a float can legitimately run dry between top-ups, every payout path treats Paystack's `insufficient_balance` rejection as *temporary*, not *permanent* — see "Payout retry queue" in Sprint 04's implementation notes (`SPRINT_04_INTERNAL_TRANSFERS_CRONS.md`) for exactly how that's detected and retried without any duplicate-payout risk.

**2026-09-05: personal vault withdrawals now check the float proactively, before it ever reaches Paystack.** Rather than only reacting to `insufficient_balance` after a transfer attempt fails, `PATCH /admin/withdrawals/:id/approve` calls Paystack's `GET /balance` first — if the float can't cover the payout, the admin approving it is told immediately and every `super_admin` is alerted by SMS/email to top up, instead of the request silently sitting until a scheduled retry finds it. This doesn't replace the reactive retry-queue above (a race between the balance check and the transfer call still falls back to it), it just closes the gap where a *known-empty* float used to only surface after someone tried anyway. See "Every withdrawal now requires admin approval" under Sprint 02 below for the full withdrawal-approval design.

## Implemented so far — Sprint 01 (Foundation, Auth & Password Recovery)

Full spec: `sprints/SieSika_V1.1_Sprint_MD_Files/SPRINT_01_FOUNDATION_AUTH.md`

### Endpoints

| Method | Endpoint | Auth | Purpose |
|---|---|---|---|
| POST | `/api/v1/auth/register` | Public | Register a new user (starts `is_approved = false`, `phone_verified = false`); requires `username`/`email` alongside the existing fields. Returns **201** for a genuinely new account, or **200** if the phone number belongs to an existing but still-unverified account (resumed in place — see "Registration OTP, `username`, and `email`" in `SPRINT_01_FOUNDATION_AUTH.md`). Frontends must treat both as success, not just 201. |
| POST | `/api/v1/auth/verify-registration-otp` | Public | Confirm the OTP sent at registration, sets `phone_verified = true` |
| POST | `/api/v1/auth/register/resend-otp` | Public | Issue a fresh registration OTP for an unverified account |
| POST | `/api/v1/auth/verify-email` | Bearer token | Confirm the OTP sent to the caller's own email, sets `email_verified = true` — optional, never blocks login |
| POST | `/api/v1/auth/verify-email/resend` | Bearer token | Issue a fresh email verification OTP for the caller's own account |
| GET | `/api/v1/auth/verify-email/link?email=&otp=` | Public | One-click verification via the button in the email itself; redirects to `FRONTEND_URL/profile` (or a plain success/fail page if unset) |
| POST | `/api/v1/auth/login` | Public | Validate credentials, return JWT (403 if `phone_verified = false`). Single active session — invalidates any token from a previous login. If the account's email isn't verified yet and no still-valid email OTP is pending, sends a fresh one here (not at registration — see "Fixed" below). |
| POST | `/api/v1/auth/forgot-password` | Public | Generate OTP, send via Arkesel (or sandbox log) |
| POST | `/api/v1/auth/reset-password` | Public | Validate OTP, set new password |
| POST | `/api/v1/auth/logout` | Bearer token | Stateless logout acknowledgement |
| GET | `/api/v1/users/me` | Bearer token | Fetch own profile |
| PUT | `/api/v1/users/me` | Bearer token | Update own profile — `full_name`/`username`/`momo_network` apply immediately; a `phone_number`/`email` change is held pending and OTP'd to the new value first (see below) |
| POST | `/api/v1/users/me/confirm-phone-update` | Bearer token | Confirm a pending phone number change with the OTP sent to the new number |
| POST | `/api/v1/users/me/confirm-email-update` | Bearer token | Confirm a pending email change with the OTP sent to the new address |
| GET | `/api/v1/admin/users/pending` | Super Admin | List users awaiting a decision (excludes approved/rejected) |
| PATCH | `/api/v1/admin/users/:id/approve` | Super Admin | Approve a user to unlock transacting; clears any prior rejection |
| PATCH | `/api/v1/admin/users/:id/reject` | Super Admin | Reject a user; doesn't block login, reversible via approve |

The last two admin endpoints are a deliberate, minimal exception pulled forward from Sprint 05 — see the note in `SPRINT_01_FOUNDATION_AUTH.md`.

**Registration OTP / `username` / `email`:** full writeup, including the schema change and how it was verified in this environment, is in `SPRINT_01_FOUNDATION_AUTH.md`'s "Registration OTP, `username`, and `email`" section.

### API reference page & sandbox
`GET /api/v1` renders a live reference page — the only source of endpoint docs; it is regenerated from a `sections` array in `api/index.js`, not hand-written markup. Each endpoint has three tabs:
- **cURL** — a copyable command using the real request host.
- **Try it** — an editable request (body/path) with a Send button that calls the real API on this server.
- **Response** — the actual HTTP status and JSON body from the last send.

A shared **Sandbox Bearer Token** field at the top of the page (persisted in the browser's `localStorage`) auto-fills from a successful `/auth/login` or `/auth/register` response, so Bearer/Super-Admin endpoints can be tried without manual copy-paste. Requests made from the sandbox are real, not mocked.

**Caveat when editing that inline script:** it is embedded inside a Node.js template literal in `api/index.js`. A literal `\n` (or a stray backtick / `${`) typed directly in the client-side script source gets consumed by Node's own template-literal parsing at render time instead of reaching the browser — this previously caused a silent `SyntaxError` that made every tab on the page inert. Write `\\n` in the source when the client script needs a literal newline escape.

**Branding:** `public/branding/app-icon.jpeg` (square mark) is used as the favicon, `apple-touch-icon`, and the small header logo; `public/branding/logo.jpeg` (full lockup with wordmark) is used as the Open Graph / Twitter card preview image for link sharing. Served via `express.static` mounted on `app` in `api/index.js`, so it works identically locally (`npm run dev`) and on Vercel (which would otherwise serve `public/` automatically outside the serverless function, but never for local `node server.js`). Add new brand assets to `public/branding/` and reference them as `/branding/<file>`.

### Account gates
- `is_suspended` — blocks login entirely (checked in `middleware/auth.js` and `authController.login`).
- `is_approved` — defaults to `false` on registration; does **not** block login or profile access, but must gate any future financial/transacting route via the `requireApproved` middleware exported from `middleware/auth.js`. Lifted only by a Super Admin via the approve endpoint above.

## Implemented so far — Sprint 02 (Personal Susu, Payments & Ledger)

Full spec + implementation notes: `sprints/SieSika_V1.1_Sprint_MD_Files/SPRINT_02_PERSONAL_SUSU_PAYMENTS.md`

### Endpoints

| Method | Endpoint | Auth | Purpose |
|---|---|---|---|
| POST | `/api/v1/vaults/personal` | Bearer token | Create the caller's Personal Susu vault (one per user) |
| GET | `/api/v1/vaults/personal` | Bearer token | Fetch the caller's vault, including current balance |
| PATCH | `/api/v1/vaults/personal` | Bearer token | Edit `title`/`target_amount`/`maturity_date` — never `contributed_amount` (the real balance), which only ever moves through deposits/withdrawals/transfers |
| POST | `/api/v1/vaults/personal/withdraw` | Bearer token + approved | Step 1: request a withdrawal — validates amount/balance and sends an OTP; no money moves yet |
| POST | `/api/v1/vaults/personal/withdraw/confirm` | Bearer token + approved | Step 2: confirm the OTP, reserve the balance, and file the withdrawal for admin review (`status: awaiting_admin_approval`) — GH₵1.00 flat fee. No gateway call yet; see `/admin/withdrawals/*` below, which is where the Paystack transfer now actually happens |
| POST | `/api/v1/payments/deposit/initialize` | Bearer token + approved | Initialize a MoMo deposit push prompt, 1.95% fee added on top |
| POST | `/api/v1/payments/deposit/submit-otp` | Bearer token + approved | Step 2 for a deposit stuck at Paystack's `send_otp` status — submits the OTP Paystack itself sent, so the charge can proceed |
| POST | `/api/v1/webhooks/paystack` | Gateway signature | Settles deposits/withdrawals from Paystack charge/transfer events |
| GET | `/api/v1/transactions` | Bearer token | List the caller's transaction history |

### Key implementation details
- Vault creation/viewing only needs login; deposit and withdraw require `requireApproved` (Sprint 01's admin-approval gate) since those move real money.
- Deposits and withdrawals hit Paystack's real test API directly — verified live, including one real bug caught during testing: `POST /charge`'s MoMo provider code (`mtn`/`vod`/`atl`) and `POST /transferrecipient`'s `bank_code` (`MTN`/`VOD`/`ATL`) use different casing. See `utils/paystack.js`.
- The Paystack webhook is verified via HMAC-SHA512 over the raw request body (`x-paystack-signature` header), not a bearer token — `api/index.js` captures `req.rawBody` for this. Settlement is idempotent: a replayed webhook for an already-settled transaction is a verified no-op.
- Withdrawals reserve (deduct) the balance immediately in a DB transaction, then call Paystack; any gateway failure refunds the reservation automatically — live-tested against two different real Paystack failure responses.
- One personal vault per user is enforced at the DB level (`idx_one_personal_vault_per_user`), not just in application code.
- **Fix: a gateway-rejected charge/transfer was invisible in server logs.** Every Paystack `!response.ok` branch (deposit charge, transfer-recipient creation, transfer initiation — and the cron bulk-payout equivalents in Sprint 04) already returned Paystack's real error to the client in a `gateway` field, but never logged it server-side. Found while investigating a production "Failed to initialize MoMo deposit" report from Vercel logs that turned out to show nothing but a generic `res 502` — the actual Paystack rejection reason only ever existed in the client's own response body. Fixed — every one of those branches now calls `req.log.error({ gatewayStatus, gateway }, ...)` before responding, so the real reason shows up directly in Vercel logs (or local pino output) going forward, not just in the API response.
- **Withdrawal is now OTP-confirmed, two-step.** `POST /vaults/personal/withdraw` only validates and requests (sends an OTP, moves no money); `POST /vaults/personal/withdraw/confirm` takes `{ otp }` and executes the actual reserve-then-refund-on-failure flow, using the server-stored pending amount (never a client-supplied one). Defense-in-depth against a stolen/leaked bearer token being enough on its own to drain a vault — same OTP mechanism (`utils/otp.js`, factored out of `authController.js`) and `SMS_SANDBOX_MODE` convention (`data.sandbox_otp`) already used for registration/password-reset. Live-tested: wrong OTP rejected with balance untouched, correct OTP withdraws exactly once, a replayed OTP is rejected (not a double-withdrawal), over-balance requests still rejected at step 1. See `SPRINT_02_PERSONAL_SUSU_PAYMENTS.md`.
- **Every withdrawal now requires admin approval before Paystack ever sees it (2026-09-05).** `confirmWithdrawal` still reserves the balance immediately, but inserts the transaction as `awaiting_admin_approval` instead of calling Paystack directly. The actual transfer moves to `adminController.approveWithdrawal` (`PATCH /admin/withdrawals/:id/approve`), which checks the live Paystack floating balance (`paystack.getBalance`, new) FIRST — if it can't cover the payout, nothing is touched (the request stays retryable) and every `super_admin` gets an SMS + email alert (`utils/adminAlerts.js`, new) to top up. If it can, the transaction is atomically flipped `awaiting_admin_approval -> pending` (a second concurrent/duplicate approve finds 0 rows and 409s) and the exact same createTransferRecipient/initiateTransfer/refund-on-failure logic the old direct-withdrawal flow used runs immediately — so once funded, approval-to-payout is instant, with no cron/batch delay. `PATCH /admin/withdrawals/:id/reject` refunds the reservation via the existing `refundFailedDebit` helper (now also matches `awaiting_admin_approval`, not just `pending`). New `tx_status` value `awaiting_admin_approval` — see the schema note near the top of this file for the manual `ALTER TYPE` needed on an existing database. Live-tested: sufficient-balance approval pays out and updates `gateway_transfer_code`; insufficient-balance approval alerts admins and leaves the request untouched; reject refunds in full; double-approve/double-reject both 400 instead of double-handling funds.

## Implemented so far — Sprint 03 (Goal-Based Syndicates & Group Admin Gates)

Full spec + implementation notes: `sprints/SieSika_V1.1_Sprint_MD_Files/SPRINT_03_SYNDICATES_GROUPS.md`

### Endpoints

| Method | Endpoint | Auth | Purpose |
|---|---|---|---|
| POST | `/api/v1/vaults/group` | Bearer token | Create a syndicate group; caller becomes its active owner |
| GET | `/api/v1/vaults/group` | Bearer token | List every group the caller belongs to (any membership status) |
| GET | `/api/v1/vaults/group/discover?search=` | Bearer token | Find joinable groups by (partial, case-insensitive) title, to get an id to join with — excludes groups the caller already has any membership row in |
| GET | `/api/v1/vaults/group/:id` | Group member | Dashboard: dynamic total target, dynamic pool balance, active members |
| PATCH | `/api/v1/vaults/group/:id` | Group owner | Edit `title`/`maturity_date` — individual members' `target_amount` is untouched |
| PATCH | `/api/v1/vaults/group/:id/target` | Group member (active) | Edit the caller's own `target_amount` within the group (2026-09-05) — same self-service editing the personal vault already had |
| POST | `/api/v1/vaults/group/:id/join` | Bearer token | Request membership with an individual target — starts `pending` |
| GET | `/api/v1/vaults/group/:id/members/pending` | Group admin | List pending membership requests |
| PATCH | `/api/v1/vaults/group/:id/members/:userId/status` | Group admin | Approve (`active`) or reject a pending request |

### Key implementation details
- "Group Member"/"Group Admin" are **resource-scoped** checks (`middleware/group.js`), not the flat `sys_role` used elsewhere — an admin of one group has zero standing over any other group. Live-tested: cross-group admin action correctly 403s.
- Group creation requires both `title` and a `maturity_date` strictly in the future — stricter than the personal vault, matching the sprint's business rule. No one-group-per-user limit (unlike the personal vault).
- Total target and pool balance are **computed on every read** from `SUM(...) FILTER (WHERE status = 'active')` over `vault_members` — never stored, so a pending member's target is correctly excluded until approved. Live-verified totals updating the instant a join is approved.
- Pending members can view the group dashboard (only *deposits*, out of scope this sprint, are restricted to active members) — they see their own `your_membership.status` so the client can render an awaiting-approval state.
- Approve/reject only consumes a `pending` row (`UPDATE ... WHERE status = 'pending'`); re-approving an already-active member returns 404, not a silent success.
- **`GET /vaults/group/:id` and `GET /vaults/group/:id/members/pending` now also return `is_approved` per member (2026-09-05)** — the same "verified" flag `GET /users/me` exposes, joined onto every member row so a client can render a verified badge next to a member's name without a second lookup.

## Implemented so far — Sprint 04 (Zero-Fee Internal Transfers & Vercel Serverless Crons)

Full spec + implementation notes: `sprints/SieSika_V1.1_Sprint_MD_Files/SPRINT_04_INTERNAL_TRANSFERS_CRONS.md`

### Endpoints

| Method | Endpoint | Auth | Purpose |
|---|---|---|---|
| POST | `/api/v1/transfers/internal` | Bearer token + approved | Move Personal Susu balance into a Group the caller actively belongs to — zero fee, no MoMo call |
| GET | `/api/v1/cron/vault-payouts` | Vercel Cron Secret | Find matured vaults (personal and group), queue GH₵1.00-fee payouts per active member, check the live Paystack balance can cover the batch, then trigger a bulk transfer |
| GET | `/api/v1/cron/retry-payouts` | Vercel Cron Secret | Retry any withdrawal/payout Paystack rejected for insufficient balance, using the same reference; also reconciles stale pending deposits directly against Paystack (see "Known Gaps" below) |

### Key implementation details
- Internal transfer is entirely inside Postgres — both vault rows locked `FOR UPDATE` in one DB transaction, `gateway_fee = 0`, `status = 'success'` immediately, no `utils/paystack.js` call at all. Live-tested: atomic success, full rollback on insufficient balance, 403 for a group the caller isn't an active member of.
- Cron idempotency needs no new schema: a vault is skipped on future runs once *any* `final_payout` transaction exists for it — `pending`, `success`, or `failed`. A failed payout is left for reconciliation, never auto-retried. Live-verified across two consecutive cron runs. (This is vault-level dedup for queueing a *new* payout — separate from and compatible with the transaction-level payout-retry queue below, which resumes an already-queued payout that Paystack rejected for a temporary reason.)
- The withdrawal settlement logic from Sprint 02 was generalized (`settleWithdrawal` → `settleDebit`, `refundFailedWithdrawal` → `refundFailedDebit`, exported) rather than duplicated — Paystack's transfer webhooks look identical for a withdrawal and a maturity payout.
- Live Paystack testing surfaced a real merchant-account constraint (not a code issue): bulk transfers require disabling "Transfer Confirmation" OTP in the Paystack dashboard. The refund-on-failure path was confirmed correct against this real failure.
- Cron auth uses `crypto.timingSafeEqual` against `CRON_SECRET`, the same constant-time pattern as the Paystack webhook signature check.
- **Payout retry queue for insufficient Paystack Balance.** Instant withdrawals are funded from a Paystack Balance float (not T+1 merchant settlement — see "Instant Withdrawal & Floating Balance" above), which can run dry between top-ups. A transfer rejected with Paystack's `code: "insufficient_balance"` (`utils/paystack.js`'s `isInsufficientBalance`) is now left `pending` — reserved, not refunded — instead of being treated like any other (permanent) rejection. `transactions.gateway_transfer_code` (new column) is set only once Paystack actually accepts a transfer, so `status = 'pending' AND gateway_transfer_code IS NULL` unambiguously identifies "safe to retry with the same reference." `GET /cron/retry-payouts` retries exactly that set daily (`vercel.json`); other, genuinely permanent failures still refund via the existing `refundFailedDebit`. Live-tested end-to-end, including the real Paystack webhook settling a retried transfer. See `SPRINT_04_INTERNAL_TRANSFERS_CRONS.md`.
- **Maturity payouts (personal and group vaults) now check the float proactively too (2026-09-05), and stay fully automatic.** Unlike personal vault withdrawals (which now require admin approval — see Sprint 02/05 below), a matured vault's payout is never gated on a human — that's unchanged. What's new: right before `initiateBulkTransfer`, `processVaultPayouts` sums the batch's total payout and calls `paystack.getBalance()` — if the float can't cover it, the bulk call is skipped entirely (not even attempted) and every `super_admin` gets an SMS/email alert naming the exact shortfall, reusing the same `utils/adminAlerts.js` helper the withdrawal-approval flow uses. Everything stays reserved (`pending`, `gateway_transfer_code IS NULL`) exactly as the existing reactive `insufficient_balance` handling already left it, so `GET /cron/retry-payouts` still picks it up once funded — this only adds an earlier, alerted detection point, it doesn't change the retry mechanics. The reactive branch (a race: the pre-check passed but the balance ran out before the real transfer landed) and `retryPendingPayouts`'s own still-insufficient case now alert too — the retry cron sends one alert per run (not one per transaction) summing everything still stuck. Live-tested: a known-empty balance skips the bulk call and leaves reservations queued without ever hitting Paystack.

## Implemented so far — Sprint 05 (Platform Operations & Super Admin Controls)

Full spec + implementation notes: `sprints/SieSika_V1.1_Sprint_MD_Files/SPRINT_05_ADMIN_OPERATIONS.md`

### Endpoints

| Method | Endpoint | Auth | Purpose |
|---|---|---|---|
| GET | `/api/v1/admin/platform-metrics` | Super Admin | Vault counts by type, total system liquidity, user counts, processed volume/fees (cumulative, split by transaction type) |
| GET | `/api/v1/admin/users` | Super Admin or Support Staff | Search/list users — `q`, `is_suspended`, `is_approved`, `sys_role`, `limit`, `offset` |
| PATCH | `/api/v1/admin/users/:id/suspend` | Super Admin | Freeze/unfreeze an account |
| GET | `/api/v1/admin/transactions` | Super Admin | Full transaction history, every user/status — `q`, `status`, `tx_type`, `limit`, `offset` |
| GET | `/api/v1/admin/transactions/failed` | Super Admin | Failed/pending transactions, each enriched with a live Paystack gateway lookup |
| GET | `/api/v1/admin/withdrawals/pending` | Super Admin | List personal vault withdrawals awaiting approval (2026-09-05) — `limit`, `offset` |
| PATCH | `/api/v1/admin/withdrawals/:id/approve` | Super Admin | Approve — checks the live Paystack balance first; pays out instantly if funded, else alerts admins and leaves it retryable |
| PATCH | `/api/v1/admin/withdrawals/:id/reject` | Super Admin | Reject — refunds the reserved amount back to the member's vault; `{ reason? }` |

### Key implementation details
- Suspension enforcement needed no new code — `verifyToken` has blocked suspended users from every authenticated route since Sprint 01. This sprint just adds the endpoint to actually set the flag. Live-tested: a suspended user is rejected at login itself.
- `requireAdminStaff` (new) allows `super_admin` **or** `support_staff`, distinct from the existing `requireSuperAdmin` — only user search uses the looser gate.
- `transactions.failure_reason TEXT` (new column) is now populated by every settlement/refund path, threading Paystack's actual failure message through — previously that information was discarded once a transaction flipped to `failed`.
- "Gateway status" in the failed-transactions listing is a **live** Paystack lookup (`GET /transaction/verify/:reference` or `GET /transfer/verify/:reference`, capped to the current page), not a cached column — it's meant to answer "what does Paystack actually think happened" independent of whether our own webhook ever arrived. Degrades to `null` on an unresolvable reference rather than breaking the listing.
- A Super Admin can't suspend their own account (guard added while implementing, not in the original spec).
- **`processed_transaction_volume`/`fees_collected` split by `tx_type`.** Found while investigating a real "why does processed volume exceed system liquidity" question: they're not the same kind of number — liquidity is a point-in-time snapshot (`SUM(vault_members.contributed_amount)`), volume is a cumulative all-time total that only ever grows (every successful transaction adds its amount regardless of direction — a withdrawal *decreases* liquidity but still *adds* to volume; an internal transfer is net-zero to liquidity but still counts as volume moved). Confirmed live against real data: `501.00` volume vs. `300.00` liquidity, with `internal_transfer` alone contributing `201.00` from users moving the same money between vaults repeatedly. Both fields are now `{ total, by_type: { momo_deposit, momo_withdrawal, internal_transfer, final_payout } }` instead of a single opaque number, so the breakdown is answerable from the API response itself.
- **`GET /admin/transactions` (new):** full history across every user and status — unlike `/admin/transactions/failed`, includes `success` rows and never does a live Paystack lookup (unbounded gateway calls against a long, mostly-settled history has no diagnostic value; the live lookup stays specific to the failed/pending reconciliation view). Same filter/pagination pattern as `/admin/users`: `q` (name/phone), `status`, `tx_type`, `limit` (max 100), `offset`.

### All Sprint 01–05 endpoints are now implemented
The remaining items explicitly marked out-of-scope across the sprint specs are not built and should not be added without a new spec: rotational week-by-week Susu payouts, automated recurring MoMo pull debits, micro-lending, automated credit scoring, and any admin/compliance rule not named in a spec.

## Project structure

```
api/index.js              Express app, route mounting, security middleware, root docs page
server.js                 Local dev entrypoint (node/nodemon)
public/branding/           Favicon and header logo images for the /api/v1 reference page
config/db.js              Postgres pool
config/fees.js            Deposit/withdrawal fee constants
db/init.sql               Schema
controllers/               Route handlers (auth, admin, vault, payment, group, transfer, cron)
routes/                    Route definitions (auth, users, admin, vaults, groups, payments, webhooks, transactions, transfers, cron)
middleware/auth.js         verifyToken, requireSuperAdmin, requireAdminStaff, requireApproved
middleware/group.js        loadGroupVault, requireGroupMember, requireGroupAdmin
middleware/cron.js         requireCronSecret
middleware/rateLimiters.js authLimiter, apiLimiter
middleware/pgRateLimitStore.js Postgres-backed Store for express-rate-limit
middleware/requestLogger.js Per-request structured logging (pino-http)
utils/paystack.js          Paystack charge/transfer/webhook-signature helpers
utils/validators.js        Shared input validation (phone, MoMo network, password, amount, pagination, username, email, OTP)
utils/sms.js               Shared Arkesel SMS dispatch (sandbox-mode aware), used by password-reset, registration, and withdrawal OTP
utils/email.js             Shared Resend email dispatch (sandbox-mode aware), used by registration/profile email OTP
utils/otp.js               Shared generateOtp()/OTP_VALIDITY_MS, used by every OTP-gated flow
utils/logger.js            Shared pino logger instance
sprints/                    Sprint specs — source of truth for scope
tests/                      Jest + Supertest — see tests/README.md
jest.config.js              Jest configuration
```

## Known Gaps / Backlog

A system-wide review after Sprint 05 (all V1.1 sprints implemented) surfaced items worth tracking. None block the sprints as specified — these are hardening/production-readiness work, not missing features.

**Fixed:**
- ~~Personal vault `title` could be saved as an empty string (`"   "` passed validation).~~ Fixed — `createPersonalVault` now uses the shared `isValidTitle` validator. See `SPRINT_02_PERSONAL_SUSU_PAYMENTS.md`.
- ~~`full_name` at registration/profile-update was only checked for truthiness, not length or whitespace-only content~~ — an overlong name hit the DB's `VARCHAR(100)` as a raw 500 instead of a clean 400. Fixed — new `isValidFullName` validator. See `SPRINT_01_FOUNDATION_AUTH.md`.
- ~~No idempotency keys on deposit/withdraw/internal-transfer POSTs~~ — a client retry after a network timeout would double-submit. Fixed — optional `Idempotency-Key` header, DB-enforced via a partial unique index (`utils/idempotency.js`), fully backward compatible. Live-tested including the concurrent-race path. See `SPRINT_02_PERSONAL_SUSU_PAYMENTS.md` and `SPRINT_04_INTERNAL_TRANSFERS_CRONS.md`.
- ~~Password reset didn't invalidate existing JWTs~~ — a stolen token survived a password reset until its natural expiry. Fixed — `users.token_version`, embedded in every JWT and bumped on reset; `verifyToken` rejects a stale version. Live-tested. See `SPRINT_01_FOUNDATION_AUTH.md`.
- ~~Rate limiter used in-memory storage~~, which can't enforce a limit across Vercel's separate serverless function instances. Fixed — a custom Postgres-backed `Store` (`middleware/pgRateLimitStore.js`, table `rate_limit_windows`). Live-tested: a second, independent Node process immediately observes the same exhausted limit instead of getting its own fresh quota.
- ~~`config/db.js` used plain `pg` with no explicit pool sizing, plus ~15 lines of dead commented-out code.~~ **Not** fixed by switching to `@neondatabase/serverless` — see "Database & Connection Pooling" below for why that would have silently broken local development, and what was done instead.
- ~~`SMS_SANDBOX_MODE=true` by default, with no safeguard if forgotten before a production launch.~~ Fixed — `api/index.js` logs a loud startup warning when `NODE_ENV=production` and sandbox mode is still on. The default itself is unchanged (still safe by default); this only closes the "silently forgot to flip it" failure mode. Live-verified against all three cases (prod+sandbox-on warns, prod+sandbox-off silent, dev silent).
- ~~No automated test suite.~~ Fixed — Jest + Supertest, `npm test`. Unit tests for `utils/validators.js`/`utils/paystack.js` (69 assertions total across the suite); integration tests drive real HTTP requests against the real local Postgres DB (auth flow including the `token_version` invalidation regression, and `internalTransfer`'s idempotency behavior including a direct DB-level unique-constraint check). Full strategy and rationale in `tests/README.md`. Building this surfaced one more real gap: `utils/paystack.js`'s `toBankCode` was never exported — fixed alongside.
- ~~No structured logging or error tracking~~ — only `console.error` scattered through the code, no request logs, no correlation between a user's error report and what actually happened server-side. Fixed — pino-based structured logging with per-request correlation ids (`X-Request-Id` on every response), see **Logging** above. Every `console.error`/`console.log`/`console.warn` in application code was converted; building this caught two real bugs where the mechanical conversion would have thrown `ReferenceError: req is not defined` inside standalone helper functions (`paymentController.refundFailedDebit`, `cronController.reservePayout`, `adminController.fetchLiveGatewayStatus`) — fixed by using the shared `logger` directly in those, not `req.log`. Verified live: a genuine 500 (invalid UUID passed to a route) produced a structured log line with the real Postgres error, full stack trace, and a request id matching the response header exactly.
- ~~`GET /transactions` (a user's own history) had no pagination~~, unlike the admin listings added in Sprint 05. Fixed — same `limit`/`offset`/`clampInt` pattern (now factored into `utils/validators.js` so both share one implementation instead of two copies). 4 new tests, including that an out-of-range `limit` is clamped rather than rejected.
- ~~[Critical, found post-deploy] The first real Vercel deployment crashed on every request~~ (`TypeError: prevLogger.child is not a function`, process exit 1) — caused by pino's `transport` option, which doesn't survive being bundled (Vercel bundles with Rolldown). Fixed — logger always emits plain JSON, pretty-printing moved to an external `pino-pretty` CLI pipe used only in the local `dev` script, never `require()`'d by server code. Verified directly against the exact failure mode under both `NODE_ENV=production` and unset.
- ~~[Critical, found investigating the above] The Postgres-backed rate limiter had no fail-open behavior~~ — since it runs globally before every route, a DB hiccup there 500'd the *entire* API, including fully static routes that touch no database. Fixed — every `PgRateLimitStore` method catches its own errors; `increment()` fails open (allows the request, logs loudly) instead of failing closed. Verified live: a request that previously 500'd during a DB outage now returns 200. Full writeup of both of the above in `SPRINT_01_FOUNDATION_AUTH.md`'s "Critical Bug Fix" notes.
- ~~Accounts could be logged in from more than one place at once.~~ Fixed — `login` now bumps `users.token_version` on every successful login (not just password reset), and `verifyToken` already rejects any token whose version doesn't match — so a new login anywhere automatically invalidates every token issued by a previous one. Live-tested: login → token works → login again → the first token now returns 401 "Session invalidated," the second keeps working. See `SPRINT_01_FOUNDATION_AUTH.md`.
- ~~Local dev Postgres had drifted out of sync with `db/init.sql`~~ (missing `username`, `email`, `phone_verified`, `registration_otp*`, `idempotency_key`, `failure_reason`, `rate_limit_windows`) — a different database from the Neon `siesika-staging` instance migrated earlier, so it never received those columns, surfacing as a real `column "username" does not exist` 500 on register. Fixed — same additive migration applied to local. See `SPRINT_01_FOUNDATION_AUTH.md`.
- ~~A gateway-rejected Paystack charge/transfer was invisible in server logs~~ — every `!response.ok` branch (deposit charge, transfer-recipient creation, transfer initiation, cron bulk payout) returned Paystack's real error to the client in a `gateway` field, but never logged it server-side, so a real production "Failed to initialize MoMo deposit" report was undiagnosable from Vercel logs alone (they showed only a generic `res 502`). Fixed — every one of those branches now logs `{ gatewayStatus, gateway }` via `req.log.error` before responding. See `SPRINT_02_PERSONAL_SUSU_PAYMENTS.md`.
- ~~A single (non-bulk) withdrawal could also get stuck at Paystack's `status: "otp"`~~ — previously believed specific to `/transfer/bulk` (see the cron note below), but confirmed live 2026-09-01 that a regular Sprint 02 withdrawal hits the same merchant-account "Enable OTP for transfers" setting, sitting `pending` in our DB indefinitely (no code path refunds it — Paystack returns HTTP 200, not an error). Fixed the underlying constraint by disabling that Paystack dashboard setting; corrected the Sprint 04 note that had wrongly claimed single withdrawals were unaffected. See `SPRINT_02_PERSONAL_SUSU_PAYMENTS.md` and `SPRINT_04_INTERNAL_TRANSFERS_CRONS.md`.
- ~~Withdrawal was a single request with no confirmation step~~ — a leaked/stolen bearer token alone was enough to drain a vault. Added explicitly as a security control. Fixed — `POST /vaults/personal/withdraw` now only validates and sends an OTP; a new `POST /vaults/personal/withdraw/confirm` takes `{ otp }` and executes the actual withdrawal using the server-stored pending amount, never a client-supplied one. Same OTP mechanism/sandbox convention as registration and password-reset. Live-tested: wrong OTP rejected with balance untouched, correct OTP withdraws exactly once, replay rejected. See `SPRINT_02_PERSONAL_SUSU_PAYMENTS.md`.
- ~~A Paystack `insufficient_balance` rejection was treated the same as a permanent failure~~ — refunded and marked `failed` immediately, undoing a withdrawal the platform still owed the user just because the Paystack Balance float was temporarily low. Raised explicitly while discussing how instant withdrawals coexist with Paystack's T+1 settlement (see "Instant Withdrawal & Floating Balance" above). Fixed — `insufficient_balance` (a stable Paystack error code, confirmed identical for `/transfer` and `/transfer/bulk`) now leaves the transaction `pending` instead of refunding it; a new `GET /cron/retry-payouts` retries it later using the new `gateway_transfer_code` column to safely identify what's retryable without any duplicate-payout risk. Live-tested end-to-end including the real webhook settling a retried transfer. See `SPRINT_04_INTERNAL_TRANSFERS_CRONS.md`.
- ~~No email verification.~~ Added explicitly, alongside the existing phone OTP. Deliberately asymmetric: `email_verified` is purely informational and never gates login (unlike `phone_verified`), since email is easier to mistype/abandon than a phone number tied to the MoMo account itself. Fixed — `register` now also sends an email OTP (`utils/email.js`, via Resend, same `EMAIL_SANDBOX_MODE` dev-safety convention as SMS); new `POST /auth/verify-email` / `POST /auth/verify-email/resend` (Bearer-token protected, act on the caller's own account — no public lookup needed, unlike the phone pair). `updateMe` resets `email_verified` on an email change, mirroring the existing `phone_verified` reset. Live-tested end-to-end. See `SPRINT_01_FOUNDATION_AUTH.md`.
- ~~A real Resend API key was pasted into `.env.example`~~ — unlike `.env`, that file is tracked in git; the key was one `git add` away from being committed and exposed. Caught before it was ever committed (working-tree change only, so no rotation needed). Fixed — moved to `.env` (gitignored), restored the placeholder in `.env.example`.
- ~~`CORS_ALLOWED_ORIGINS` had to list one exact local dev port, breaking every time the frontend dev server picked a different one~~ (a real production incident: `Access-Control-Allow-Origin: http://localhost:5175` sent back while the actual origin was `http://localhost:5173`, after Vite auto-picked a different port). Fixed — `api/index.js`'s CORS origin check now always allows any `http://localhost:<port>`/`http://127.0.0.1:<port>` origin regardless of port, independent of `CORS_ALLOWED_ORIGINS`, which now only needs real deployed frontend origins. Live-verified: an arbitrary unlisted local port is allowed, the configured production origin still works, and a genuinely unrelated origin is still correctly rejected.
- ~~No way to reject a pending signup~~ — admin could only approve or leave it pending forever. Fixed — new `PATCH /admin/users/:id/reject`, a near-exact mirror of `approve` (`users.is_rejected` boolean, mutually exclusive and reversible with `is_approved`). Deliberately doesn't block login, matching how `is_approved` never did either — it's a signup-review decision, not an account freeze (`is_suspended` remains the right tool for that). `GET /admin/users/pending` now excludes rejected accounts; `GET /admin/users?is_rejected=true` finds them. Live-tested: reject removes a user from the pending list, approving a previously-rejected user correctly flips both flags back. See `SPRINT_01_FOUNDATION_AUTH.md`.
- ~~Test coverage was a foundation, not exhaustive~~ — Paystack-calling code paths (deposit charge, withdrawal transfer, cron bulk payout) were only verified manually against Paystack's real test API. Fixed — `tests/integration/deposit.test.js`, `withdrawal.test.js`, and `cronPayouts.test.js` (22 new tests) mock only the four network-calling functions in `utils/paystack.js` (`jest.mock` + `jest.requireActual`), keeping webhook signature verification and every DB-side effect real: gateway success/failure, `insufficient_balance` (left pending for the retry cron, not refunded), refund-on-failure, idempotent webhook settlement (including a real HMAC-SHA512-signed request), and the daily retry cron. Building this surfaced a real gap in the test setup itself: `.env` had `EMAIL_SANDBOX_MODE=false` with a live `RESEND_API_KEY`, so every test run that registers a user (nearly all of them) was sending a real email — fixed alongside via `.env.test` + `tests/jest.env.js`, which now pins `SMS_SANDBOX_MODE`/`EMAIL_SANDBOX_MODE` to `true` for every test run regardless of `.env`. See `tests/README.md`.
- ~~`momo_network: "TELECEL"` was rejected~~ — Vodafone Ghana rebranded to Telecel Ghana in 2023, but `ALLOWED_MOMO_NETWORKS` only ever had `VODAFONE`, so real client traffic sending the current name 400'd outright. Checked Paystack's own API before just renaming the constant — it still calls this network "Vodafone" (`code: VOD`, re-confirmed live 2026-09-02), so both names now map to the same unchanged wire codes. Fixed — `TELECEL` accepted as the current name, `VODAFONE` kept as a legacy alias (not removed). See `SPRINT_01_FOUNDATION_AUTH.md`.
- ~~A user whose original OTP never arrived (SMS silently sandboxed in prod) got permanently stuck~~ — re-registering with the same phone number flatly 409'd "already registered," with no way to retry or get a new code for an account that could never be verified. Fixed — `register` now resumes an existing, still-unverified account matching the phone number (updates it in place, issues a fresh OTP, returns 200) instead of blocking it; a *verified* phone number still correctly hard-409s, so a verified account can't be hijacked this way. Live-tested end-to-end including the post-verification 409 case. See `SPRINT_01_FOUNDATION_AUTH.md`.
- ~~Unverified accounts showed up in the admin approval queue~~ — reviewing a signup that hasn't even proven phone ownership yet is premature; login is blocked regardless of any approval decision until it's verified. Fixed — `GET /admin/users/pending` now also requires `phone_verified = true`. See `SPRINT_01_FOUNDATION_AUTH.md`.
- ~~Deposit settlement depended entirely on the Paystack dashboard's Webhook URL being correctly set~~ — `initializeDeposit` only starts the charge; nothing polled Paystack for the outcome, so a deposit that succeeded on Paystack's side stayed `pending` in our DB forever if that webhook was never delivered. Confirmed live 2026-09-01. Fixed — `GET /cron/retry-payouts` (already a daily cron) now also reconciles every `momo_deposit` still `pending` more than 10 minutes after creation by asking Paystack directly (`verifyChargeStatus`, the same live lookup admin's failed-transactions view already uses) and settling through the exact same idempotent `settleDeposit()` the webhook itself calls — so a webhook arriving late afterward is still a safe no-op. Folded into the existing cron rather than a new endpoint: Vercel's Hobby plan caps this project at 2 cron jobs and both are already spoken for (`vault-payouts`, this one). Live logic verified with 5 new tests (settled success, settled failed, still-pending-at-Paystack-too, a failed gateway lookup itself, and a fresh deposit correctly left alone by the 10-minute threshold) — see `tests/integration/cronPayouts.test.js`.

- ~~A malformed `:id`/`:userId` path param (e.g. a group name typed where an id was expected) 500'd instead of 404ing~~ — Postgres throws `invalid input syntax for type uuid` for any non-UUID value compared against a `uuid` column, and that error wasn't specifically handled anywhere, surfacing as a raw 500. Found live 2026-09-02: joining a group by name, not knowing its id, hit this exactly. Since `loadGroupVault` gates every `/vaults/group/:id*` route, this affected the group dashboard and pending-members listing too, not just join — plus the identical pattern in `adminController.js`'s `approveUser`/`rejectUser`/`suspendUser`. Fixed — new `isValidUuid` validator, applied everywhere a raw id path param reaches a query; treated as 404 ("not found"), not a separate 400, since there's no meaningful difference to the caller between a well-formed id that doesn't exist and one that was never valid. Live-tested against the exact reported case. See `SPRINT_03_SYNDICATES_GROUPS.md`.
- ~~There was no way to discover a group's id~~ except being told it directly — the underlying problem behind the 500 fixed above: even once that returned a clean 404, a user who only knew a group by name (not its id) still had no path to actually join it. Fixed — new `GET /vaults/group/discover?search=<title>`, a case-insensitive partial title search scoped to groups the caller isn't already a member of, capped at 20 results, returning enough (`id`, `title`, `maturity_date`, `active_member_count`) for a client to show a picker and then call the existing join endpoint with the real id. `search` is required (400 without it) rather than allowing a full directory dump. Live-tested end-to-end: searched by partial/lowercase title, got the real UUID, joined with it, confirmed the group drops out of a repeat search once already-pending. See `SPRINT_03_SYNDICATES_GROUPS.md`.
- ~~Email verification was sent at registration, before the user had ever signed in~~ — many users never open the "enter your email code" screen mid-signup, so the code went unused. Fixed — `register` no longer generates or sends an email OTP at all; `login` does instead, the first time an account with an unverified email logs in (and again on any later login, but only if the previous code has since expired — a still-active code isn't resent on every login to avoid spamming). Same non-blocking behavior as before: `email_verified` never gates login itself, only phone does. Live-tested: `register` response no longer includes `sandbox_email_otp`; the first `login` for an unverified account does; a second immediate `login` doesn't resend while the code is still valid; `POST /auth/verify-email` still completes verification with the code sent at login. See `SPRINT_01_FOUNDATION_AUTH.md`.
- ~~There was no way to edit a vault after creating it~~ — `title`/`target_amount`/`maturity_date` were all one-shot, set only at `POST /vaults/personal` or `POST /vaults/group`. Fixed — new `PATCH /vaults/personal` (owner, any subset of `title`/`target_amount`/`maturity_date`) and `PATCH /vaults/group/:id` (Group **Owner** only, `title`/`maturity_date` — deliberately stricter than the existing `requireGroupAdmin`, via a new `requireGroupOwner` middleware, so an `admin` member can still approve/reject joins but can't rename or reschedule the group itself). Neither ever touches `contributed_amount`/a member's live balance — that only ever moves through deposits/withdrawals/transfers, never a direct client-supplied value, same as everywhere else in this codebase. Live-tested: personal vault title/target_amount edited and persisted; group title/maturity_date edited by the owner; a member with `member_role = 'admin'` correctly 403'd ("Only the group owner can do this."); a malformed group id correctly 404'd (reuses the existing `isValidUuid` gate in `loadGroupVault`). See `SPRINT_02_PERSONAL_SUSU_PAYMENTS.md` (personal) and `SPRINT_03_SYNDICATES_GROUPS.md` (group).
- ~~A real MoMo deposit got stuck: Paystack sent the user an OTP to confirm the transaction, but this codebase had no way to submit it back~~ — some Ghana MoMo charges come back from `POST /charge` with `data.status: "send_otp"` instead of `pay_offline`/`success`, meaning Paystack itself (not the customer's own network PIN prompt) requires an OTP be submitted via `POST /charge/submit_otp` before the charge proceeds at all; nothing in this codebase ever called that endpoint. Found live 2026-09-03 via a real deposit attempt. Fixed — new `utils/paystack.js` helper `submitChargeOtp`, and a new `POST /payments/deposit/submit-otp` (`{reference, otp}`) that verifies the reference belongs to the caller and is still `pending` before forwarding the OTP to Paystack. Settlement itself is unchanged — still only ever happens via the `charge.success`/`charge.failed` webhook (`settleDeposit`); this endpoint just unblocks the gateway side of a charge that would otherwise sit stuck forever with no way to complete it. Live-tested against the real Paystack test API: missing params 400s, an unknown/foreign reference 404s, a reference whose transaction is no longer `pending` 400s, and a real (fake-reference) OTP submission correctly reaches Paystack and surfaces its actual rejection (`transaction_not_found`) rather than a generic error — confirming the request shape and auth are correct; a genuine end-to-end settlement still needs a real in-flight `send_otp` deposit to fully observe, which requires a live MoMo phone/PIN outside what this environment can trigger. See `SPRINT_02_PERSONAL_SUSU_PAYMENTS.md`.
- ~~The verification email had no clickable way to verify — only a 6-character code the user had to type back into the app~~. Fixed — the email now also includes a "Verify my email" button (Resend's `html` field, which `utils/email.js` now accepts alongside the existing plain-text `text` fallback), linking to a new public `GET /auth/verify-email/link?email=&otp=` endpoint. It verifies the same way `verify-email` does, then redirects a real browser to `FRONTEND_URL/profile` (or shows a plain success/failure page if `FRONTEND_URL` isn't set, so it still works without extra config). Public rather than Bearer-protected, unlike `verify-email` itself — the email might be opened on a different device than the one currently logged in, so it can't assume a session exists. Applied to both places an email OTP is sent (`login`'s first-unverified-login trigger and `verify-email/resend`). Live-tested: correct link verifies and 302s to `FRONTEND_URL/profile?email_verified=true`; wrong/expired/replayed codes all correctly fail without a `FRONTEND_URL` redirect loop. See `SPRINT_01_FOUNDATION_AUTH.md`.
- ~~`PUT /users/me` applied a phone_number/email change instantly, before ownership of the new value was ever proven~~ — a stolen bearer token alone was enough to silently redirect an account's login phone number or recovery email to one the attacker controls (the old behavior only reset `phone_verified`/`email_verified` to `false` after the fact, which doesn't undo the change or block it). Fixed — a `phone_number`/`email` change in `updateMe` is no longer applied directly: it's stored on new `pending_phone_number`/`pending_email` columns, an OTP is sent to the *new* number/address (not the old one), and the change only lands once `POST /users/me/confirm-phone-update` / `confirm-email-update` proves ownership of it (`phone_verified`/`email_verified` are set `true` at that point, not reset to `false` and left dangling). `full_name`/`username`/`momo_network` still apply immediately — they carry no ownership risk. Calling `PUT /users/me` again with the same pending value re-sends a fresh OTP (doubles as a resend, no separate endpoint needed). Live-tested end-to-end: changed phone+email together, confirmed each with its own OTP, wrong OTP rejected, replaying a spent OTP rejected, `GET /users/me` reflected the new verified values. See `SPRINT_01_FOUNDATION_AUTH.md`.

**Open:**
1. **The payout-retry cron (and now deposit reconciliation, folded into the same cron) only runs daily** (`0 6 * * *`) because Vercel's Hobby plan restricts cron jobs to once per day — a stuck payout, or a deposit whose webhook never arrived, can wait up to 24 hours for automatic recovery. A Pro plan (or manually hitting `GET /cron/retry-payouts` with the cron secret) closes that gap; not fixed here since it depends on which Vercel plan this deploys to.
2. **Registration OTP SMS depends on `SMS_SANDBOX_MODE=false` and a real `ARKESEL_API_KEY` being correctly set in Vercel's production environment specifically** (not `.env` — Vercel never reads that file). Found live 2026-09-02: production logs showed `"msg":"SMS sandbox: message not sent, logged instead"` on a real registration, meaning a real user's OTP silently never sent — this was the direct cause of the "stuck re-registration" bug fixed above (the code-side symptom is fixed; the underlying misconfiguration is a Vercel dashboard setting outside this repo). `api/index.js` already logs a `"PRODUCTION SAFETY WARNING"` on cold start when this is misconfigured — check Vercel's logs for that line to confirm before assuming it's fixed.

**Not gaps — deliberately out of scope per spec:** rotational week-by-week Susu payouts, automated recurring MoMo pull debits, micro-lending, automated credit scoring.

## Keeping this README current

Update this file whenever a sprint's endpoints, gates, or environment variables change — it should always reflect what's actually implemented, not the full roadmap (that lives in `sprints/`).
