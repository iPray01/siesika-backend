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
- `SMS_SANDBOX_MODE` — defaults to `true`. While true, forgot-password OTPs are logged to the console instead of sent via Arkesel, so no SMS credits are burned in development. Set to `false` (and provide a real `ARKESEL_API_KEY`) to send live SMS.
- `PAYSTACK_SECRET_KEY`, `PAYSTACK_PUBLIC_KEY` — deposit/withdrawal calls hit Paystack's real API directly (test-mode keys hit their test environment). There is no sandbox toggle for payments the way there is for SMS.
- `CORS_ALLOWED_ORIGINS` — comma-separated frontend origins. Unset in dev (permissive); set explicitly before deploying to production.

## Security Controls

Cuts across sprints, so it's documented once here rather than duplicated per sprint file. Everything below was added and live-tested against the real local Postgres + Paystack test API, not just reasoned about.

| Control | Where | What it defends against |
|---|---|---|
| `helmet()` (CSP off, everything else on) | `api/index.js` | Clickjacking, MIME-sniffing, and other header-level attacks. CSP is off only because the `/api/v1` reference page loads the Tailwind CDN script + Google Fonts. |
| `trust proxy` set | `api/index.js` | Without it, behind Vercel's proxy `req.ip`/`req.protocol` reflect the proxy, not the client — breaking rate limiting and the reference page's cURL host. |
| CORS allowlist via `CORS_ALLOWED_ORIGINS` | `api/index.js` | Restricts cross-origin requests to known frontends in production; permissive by default in dev. |
| `express.json({ limit: '20kb' })` | `api/index.js` | Oversized-payload DoS. |
| Rate limiting — 10/15min on auth endpoints, 300/15min general | `middleware/rateLimiters.js`, `routes/authRoutes.js` | Brute-force login, credential stuffing, and reset-OTP guessing (the OTP itself has ~16.7M combinations but is only safe if guessing is throttled). Live-tested: 8th rapid login attempt in a window returns 429. |
| Global JSON error handler + JSON 404 | `api/index.js` | Malformed request bodies and unmatched routes previously fell through to Express's default HTML error page, which can include a stack trace in non-production. Now always clean JSON, no stack traces. |
| JWT algorithm pinned (`algorithms: ['HS256']` on verify, `algorithm: 'HS256'` on sign) | `middleware/auth.js`, `controllers/authController.js` | Algorithm-confusion attacks, where a forged token claims a different algorithm than the server expects. |
| Login timing equalized (dummy `bcrypt.compare` for nonexistent accounts) | `controllers/authController.js` | Without this, "no such account" returned instantly while "wrong password" took ~70ms of real bcrypt work — the gap lets an attacker enumerate registered phone numbers purely from response time. Live-measured: both cases now land in the same ~70–95ms band. |
| Suspended-account check moved after password verification | `controllers/authController.js` | Previously an attacker who merely *guessed* a valid phone number learned the account was suspended without proving they knew the password. |
| Constant-time webhook signature comparison (`crypto.timingSafeEqual`) | `utils/paystack.js` | A plain `===` string comparison leaks how many leading bytes matched via response timing, letting an attacker recover a valid Paystack signature byte-by-byte. |
| Input validation: phone format, MoMo network allowlist, password ≥ 8 chars, amount bounds | `utils/validators.js`, used in `authController`, `vaultController`, `paymentController` | Malformed/malicious input reaching the DB or Paystack. Amount validation specifically uses `Number.isFinite`, not `isNaN` — `isNaN(Infinity)` is `false`, so the old check let `"Infinity"` through as a valid amount. |
| Reused (constant) DB-level user role/status lookup on every request, not the JWT's stale claims | `middleware/auth.js` (pre-existing, Sprint 01) | A demoted/suspended user's still-valid-looking JWT can't retain old privileges — every request re-checks `sys_role`/`is_suspended`/`is_approved` from the database. |

**Known accepted risk, not fixed:** registration and login both reveal whether a phone number is already registered (409 on register, and account-suspended detail post-password-check on login) — standard UX tradeoff for most consumer apps, not hardened further here.

## Implemented so far — Sprint 01 (Foundation, Auth & Password Recovery)

Full spec: `sprints/SieSika_V1.1_Sprint_MD_Files/SPRINT_01_FOUNDATION_AUTH.md`

### Endpoints

| Method | Endpoint | Auth | Purpose |
|---|---|---|---|
| POST | `/api/v1/auth/register` | Public | Register a new user (starts `is_approved = false`) |
| POST | `/api/v1/auth/login` | Public | Validate credentials, return JWT |
| POST | `/api/v1/auth/forgot-password` | Public | Generate OTP, send via Arkesel (or sandbox log) |
| POST | `/api/v1/auth/reset-password` | Public | Validate OTP, set new password |
| POST | `/api/v1/auth/logout` | Bearer token | Stateless logout acknowledgement |
| GET | `/api/v1/users/me` | Bearer token | Fetch own profile |
| PUT | `/api/v1/users/me` | Bearer token | Update own profile |
| GET | `/api/v1/admin/users/pending` | Super Admin | List users awaiting approval |
| PATCH | `/api/v1/admin/users/:id/approve` | Super Admin | Approve a user to unlock transacting |

The last two admin endpoints are a deliberate, minimal exception pulled forward from Sprint 05 — see the note in `SPRINT_01_FOUNDATION_AUTH.md`.

### API reference page & sandbox
`GET /api/v1` renders a live reference page — the only source of endpoint docs; it is regenerated from a `sections` array in `api/index.js`, not hand-written markup. Each endpoint has three tabs:
- **cURL** — a copyable command using the real request host.
- **Try it** — an editable request (body/path) with a Send button that calls the real API on this server.
- **Response** — the actual HTTP status and JSON body from the last send.

A shared **Sandbox Bearer Token** field at the top of the page (persisted in the browser's `localStorage`) auto-fills from a successful `/auth/login` or `/auth/register` response, so Bearer/Super-Admin endpoints can be tried without manual copy-paste. Requests made from the sandbox are real, not mocked.

**Caveat when editing that inline script:** it is embedded inside a Node.js template literal in `api/index.js`. A literal `\n` (or a stray backtick / `${`) typed directly in the client-side script source gets consumed by Node's own template-literal parsing at render time instead of reaching the browser — this previously caused a silent `SyntaxError` that made every tab on the page inert. Write `\\n` in the source when the client script needs a literal newline escape.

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
config/db.js              Postgres pool
config/fees.js            Deposit/withdrawal fee constants
db/init.sql               Schema
controllers/               Route handlers (auth, admin, vault, payment, group, transfer, cron)
routes/                    Route definitions (auth, users, admin, vaults, groups, payments, webhooks, transactions, transfers, cron)
middleware/auth.js         verifyToken, requireSuperAdmin, requireAdminStaff, requireApproved
middleware/group.js        loadGroupVault, requireGroupMember, requireGroupAdmin
middleware/cron.js         requireCronSecret
middleware/rateLimiters.js authLimiter, apiLimiter
utils/paystack.js          Paystack charge/transfer/webhook-signature helpers
utils/validators.js        Shared input validation (phone, MoMo network, password, amount)
sprints/                    Sprint specs — source of truth for scope
```

## Keeping this README current

Update this file whenever a sprint's endpoints, gates, or environment variables change — it should always reflect what's actually implemented, not the full roadmap (that lives in `sprints/`).
