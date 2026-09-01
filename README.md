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

### Environment variables
See `.env.example` for the full list. Notable ones:
- `DATABASE_URL` — Neon Postgres connection string.
- `JWT_SECRET`, `JWT_EXPIRES_IN` — auth token signing.
- `ARKESEL_API_KEY`, `ARKESEL_SENDER_ID` — OTP SMS delivery.
- `SMS_SANDBOX_MODE` — defaults to `true`. While true, every OTP-issuing endpoint (`register`, `register/resend-otp`, `forgot-password`) logs the SMS instead of sending it via Arkesel, so no SMS credits are burned in development — and, since there's no real phone to receive it, the response body also includes `data.sandbox_otp` with the code so it can be tested directly (via curl, or the `/api/v1` sandbox page) without tailing server logs or querying the DB. `sandbox_otp` is never present once sandboxed mode is off. Set to `false` (and provide a real `ARKESEL_API_KEY`) to send live SMS. `api/index.js` logs a startup warning if `NODE_ENV=production` and this is still not `false`, so forgetting to flip it doesn't fail silently.
- `PAYSTACK_SECRET_KEY`, `PAYSTACK_PUBLIC_KEY` — deposit/withdrawal calls hit Paystack's real API directly (test-mode keys hit their test environment). There is no sandbox toggle for payments the way there is for SMS.
- `CORS_ALLOWED_ORIGINS` — comma-separated frontend origins. Unset in dev (permissive); set explicitly before deploying to production.

## Testing

```bash
npm test              # runs the full suite once
npm run test:coverage # same, with a coverage report
```

Unit tests (`tests/unit/`) cover the pure validation and Paystack helper functions. Integration tests (`tests/integration/`) drive real HTTP requests against the actual Express app and hit the real local Postgres database configured in `.env` — this project's risk lives in SQL and multi-statement DB transactions, not pure functions, so that's where the tests are too. Full rationale, test-data isolation, and rate-limit handling in `tests/README.md`.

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
| CORS allowlist via `CORS_ALLOWED_ORIGINS` | `api/index.js` | Restricts cross-origin requests to known frontends in production; permissive by default in dev. |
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

## Implemented so far — Sprint 01 (Foundation, Auth & Password Recovery)

Full spec: `sprints/SieSika_V1.1_Sprint_MD_Files/SPRINT_01_FOUNDATION_AUTH.md`

### Endpoints

| Method | Endpoint | Auth | Purpose |
|---|---|---|---|
| POST | `/api/v1/auth/register` | Public | Register a new user (starts `is_approved = false`, `phone_verified = false`); requires `username`/`email` alongside the existing fields |
| POST | `/api/v1/auth/verify-registration-otp` | Public | Confirm the OTP sent at registration, sets `phone_verified = true` |
| POST | `/api/v1/auth/register/resend-otp` | Public | Issue a fresh registration OTP for an unverified account |
| POST | `/api/v1/auth/login` | Public | Validate credentials, return JWT (403 if `phone_verified = false`). Single active session — invalidates any token from a previous login. |
| POST | `/api/v1/auth/forgot-password` | Public | Generate OTP, send via Arkesel (or sandbox log) |
| POST | `/api/v1/auth/reset-password` | Public | Validate OTP, set new password |
| POST | `/api/v1/auth/logout` | Bearer token | Stateless logout acknowledgement |
| GET | `/api/v1/users/me` | Bearer token | Fetch own profile |
| PUT | `/api/v1/users/me` | Bearer token | Update own profile (including `username`/`email`) |
| GET | `/api/v1/admin/users/pending` | Super Admin | List users awaiting approval |
| PATCH | `/api/v1/admin/users/:id/approve` | Super Admin | Approve a user to unlock transacting |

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
| POST | `/api/v1/vaults/personal/withdraw` | Bearer token + approved | Withdraw to the caller's MoMo wallet, GH₵1.00 flat fee |
| POST | `/api/v1/payments/deposit/initialize` | Bearer token + approved | Initialize a MoMo deposit push prompt, 1.95% fee added on top |
| POST | `/api/v1/webhooks/paystack` | Gateway signature | Settles deposits/withdrawals from Paystack charge/transfer events |
| GET | `/api/v1/transactions` | Bearer token | List the caller's transaction history |

### Key implementation details
- Vault creation/viewing only needs login; deposit and withdraw require `requireApproved` (Sprint 01's admin-approval gate) since those move real money.
- Deposits and withdrawals hit Paystack's real test API directly — verified live, including one real bug caught during testing: `POST /charge`'s MoMo provider code (`mtn`/`vod`/`atl`) and `POST /transferrecipient`'s `bank_code` (`MTN`/`VOD`/`ATL`) use different casing. See `utils/paystack.js`.
- The Paystack webhook is verified via HMAC-SHA512 over the raw request body (`x-paystack-signature` header), not a bearer token — `api/index.js` captures `req.rawBody` for this. Settlement is idempotent: a replayed webhook for an already-settled transaction is a verified no-op.
- Withdrawals reserve (deduct) the balance immediately in a DB transaction, then call Paystack; any gateway failure refunds the reservation automatically — live-tested against two different real Paystack failure responses.
- One personal vault per user is enforced at the DB level (`idx_one_personal_vault_per_user`), not just in application code.
- **Fix: a gateway-rejected charge/transfer was invisible in server logs.** Every Paystack `!response.ok` branch (deposit charge, transfer-recipient creation, transfer initiation — and the cron bulk-payout equivalents in Sprint 04) already returned Paystack's real error to the client in a `gateway` field, but never logged it server-side. Found while investigating a production "Failed to initialize MoMo deposit" report from Vercel logs that turned out to show nothing but a generic `res 502` — the actual Paystack rejection reason only ever existed in the client's own response body. Fixed — every one of those branches now calls `req.log.error({ gatewayStatus, gateway }, ...)` before responding, so the real reason shows up directly in Vercel logs (or local pino output) going forward, not just in the API response.

## Implemented so far — Sprint 03 (Goal-Based Syndicates & Group Admin Gates)

Full spec + implementation notes: `sprints/SieSika_V1.1_Sprint_MD_Files/SPRINT_03_SYNDICATES_GROUPS.md`

### Endpoints

| Method | Endpoint | Auth | Purpose |
|---|---|---|---|
| POST | `/api/v1/vaults/group` | Bearer token | Create a syndicate group; caller becomes its active owner |
| GET | `/api/v1/vaults/group` | Bearer token | List every group the caller belongs to (any membership status) |
| GET | `/api/v1/vaults/group/:id` | Group member | Dashboard: dynamic total target, dynamic pool balance, active members |
| POST | `/api/v1/vaults/group/:id/join` | Bearer token | Request membership with an individual target — starts `pending` |
| GET | `/api/v1/vaults/group/:id/members/pending` | Group admin | List pending membership requests |
| PATCH | `/api/v1/vaults/group/:id/members/:userId/status` | Group admin | Approve (`active`) or reject a pending request |

### Key implementation details
- "Group Member"/"Group Admin" are **resource-scoped** checks (`middleware/group.js`), not the flat `sys_role` used elsewhere — an admin of one group has zero standing over any other group. Live-tested: cross-group admin action correctly 403s.
- Group creation requires both `title` and a `maturity_date` strictly in the future — stricter than the personal vault, matching the sprint's business rule. No one-group-per-user limit (unlike the personal vault).
- Total target and pool balance are **computed on every read** from `SUM(...) FILTER (WHERE status = 'active')` over `vault_members` — never stored, so a pending member's target is correctly excluded until approved. Live-verified totals updating the instant a join is approved.
- Pending members can view the group dashboard (only *deposits*, out of scope this sprint, are restricted to active members) — they see their own `your_membership.status` so the client can render an awaiting-approval state.
- Approve/reject only consumes a `pending` row (`UPDATE ... WHERE status = 'pending'`); re-approving an already-active member returns 404, not a silent success.

## Implemented so far — Sprint 04 (Zero-Fee Internal Transfers & Vercel Serverless Crons)

Full spec + implementation notes: `sprints/SieSika_V1.1_Sprint_MD_Files/SPRINT_04_INTERNAL_TRANSFERS_CRONS.md`

### Endpoints

| Method | Endpoint | Auth | Purpose |
|---|---|---|---|
| POST | `/api/v1/transfers/internal` | Bearer token + approved | Move Personal Susu balance into a Group the caller actively belongs to — zero fee, no MoMo call |
| GET | `/api/v1/cron/vault-payouts` | Vercel Cron Secret | Find matured vaults, queue GH₵1.00-fee payouts per active member, trigger a Paystack bulk transfer |

### Key implementation details
- Internal transfer is entirely inside Postgres — both vault rows locked `FOR UPDATE` in one DB transaction, `gateway_fee = 0`, `status = 'success'` immediately, no `utils/paystack.js` call at all. Live-tested: atomic success, full rollback on insufficient balance, 403 for a group the caller isn't an active member of.
- Cron idempotency needs no new schema: a vault is skipped on future runs once *any* `final_payout` transaction exists for it — `pending`, `success`, or `failed`. A failed payout is left for reconciliation, never auto-retried. Live-verified across two consecutive cron runs.
- The withdrawal settlement logic from Sprint 02 was generalized (`settleWithdrawal` → `settleDebit`, `refundFailedWithdrawal` → `refundFailedDebit`, exported) rather than duplicated — Paystack's transfer webhooks look identical for a withdrawal and a maturity payout.
- Live Paystack testing surfaced a real merchant-account constraint (not a code issue): bulk transfers require disabling "Transfer Confirmation" OTP in the Paystack dashboard. The refund-on-failure path was confirmed correct against this real failure.
- Cron auth uses `crypto.timingSafeEqual` against `CRON_SECRET`, the same constant-time pattern as the Paystack webhook signature check.

## Implemented so far — Sprint 05 (Platform Operations & Super Admin Controls)

Full spec + implementation notes: `sprints/SieSika_V1.1_Sprint_MD_Files/SPRINT_05_ADMIN_OPERATIONS.md`

### Endpoints

| Method | Endpoint | Auth | Purpose |
|---|---|---|---|
| GET | `/api/v1/admin/platform-metrics` | Super Admin | Vault counts by type, total system liquidity, user counts, processed volume, fees collected |
| GET | `/api/v1/admin/users` | Super Admin or Support Staff | Search/list users — `q`, `is_suspended`, `is_approved`, `sys_role`, `limit`, `offset` |
| PATCH | `/api/v1/admin/users/:id/suspend` | Super Admin | Freeze/unfreeze an account |
| GET | `/api/v1/admin/transactions/failed` | Super Admin | Failed/pending transactions, each enriched with a live Paystack gateway lookup |

### Key implementation details
- Suspension enforcement needed no new code — `verifyToken` has blocked suspended users from every authenticated route since Sprint 01. This sprint just adds the endpoint to actually set the flag. Live-tested: a suspended user is rejected at login itself.
- `requireAdminStaff` (new) allows `super_admin` **or** `support_staff`, distinct from the existing `requireSuperAdmin` — only user search uses the looser gate.
- `transactions.failure_reason TEXT` (new column) is now populated by every settlement/refund path, threading Paystack's actual failure message through — previously that information was discarded once a transaction flipped to `failed`.
- "Gateway status" in the failed-transactions listing is a **live** Paystack lookup (`GET /transaction/verify/:reference` or `GET /transfer/verify/:reference`, capped to the current page), not a cached column — it's meant to answer "what does Paystack actually think happened" independent of whether our own webhook ever arrived. Degrades to `null` on an unresolvable reference rather than breaking the listing.
- A Super Admin can't suspend their own account (guard added while implementing, not in the original spec).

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
utils/sms.js               Shared Arkesel SMS dispatch (sandbox-mode aware), used by password-reset and registration OTP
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

**Open:**
1. **Test coverage is a foundation, not exhaustive** — Paystack-calling code paths (deposit charge, withdrawal transfer, cron bulk payout) are still only verified manually against Paystack's real test API, not automated. See `tests/README.md` "What's not covered."

**Not gaps — deliberately out of scope per spec:** rotational week-by-week Susu payouts, automated recurring MoMo pull debits, micro-lending, automated credit scoring.

## Keeping this README current

Update this file whenever a sprint's endpoints, gates, or environment variables change — it should always reflect what's actually implemented, not the full roadmap (that lives in `sprints/`).
