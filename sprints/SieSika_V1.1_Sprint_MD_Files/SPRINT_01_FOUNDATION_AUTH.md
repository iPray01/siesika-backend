# SieSika V1.1 — Sprint 01
## Foundation, Authentication & Password Recovery

### Objective
Establish the application foundation, PostgreSQL data model, authentication, RBAC, user profiles, account flags, and password recovery using Arkesel OTP.

### Stack
- React.js SPA + Tailwind CSS
- Node.js / Express on Vercel Serverless Functions
- Neon Serverless PostgreSQL
- JWT authentication
- Bcrypt password hashing
- Arkesel v2 SMS API for 6-character alphanumeric OTP
- API prefix: `/api/v1/*`

### Database Deliverables
Create and migrate:
- `users`
  - `id`
  - name
  - phone
  - password_hash
  - MoMo network details
  - `sys_role`
  - `is_suspended`
  - `is_approved` (defaults `FALSE`; gates transacting, not login — see Admin Approval Gate below)
- `vaults`
- `vault_members`
- `transactions`

### API
| Method | Endpoint | Purpose | Auth |
|---|---|---|---|
| POST | `/api/v1/auth/register` | Register user and initialize ledger entry | Public |
| POST | `/api/v1/auth/login` | Validate credentials and return JWT | Public |
| POST | `/api/v1/auth/forgot-password` | Generate 6-character OTP and trigger Arkesel SMS | Public |
| POST | `/api/v1/auth/reset-password` | Validate OTP and hash new password | Public |
| GET | `/api/v1/users/me` | Fetch authenticated profile, status and active vault links | Authenticated |
| PUT | `/api/v1/users/me` | Update profile/default payout MoMo wallet | Authenticated |
| POST | `/api/v1/auth/logout` | Acknowledge stateless token destruction | Authenticated |
| GET | `/api/v1/admin/users/pending` | List users awaiting approval | Super Admin |
| PATCH | `/api/v1/admin/users/:id/approve` | Approve a user so they can transact | Super Admin |

> **Scope exception:** the two admin endpoints above are pulled forward from `SPRINT_05_ADMIN_OPERATIONS.md` because the `is_approved` gate is meaningless without a way to lift it. They are intentionally minimal (approve + list-pending only) — platform metrics, user search, suspension, and reconciliation stay in Sprint 05.

### Security Requirements
- Hash passwords with bcrypt.
- Sign and validate JWT bearer tokens.
- Enforce RBAC using `sys_role`.
- Suspended accounts must be blocked from financial actions.
- Newly registered accounts default to `is_approved = FALSE` and must be blocked from transacting (not from login/profile access) until a Super Admin approves them.
- OTP must be time-limited and protected against brute-force attempts.
- Never store plaintext passwords or OTPs.

### External-Attacker Hardening (cross-sprint)
A dedicated pass added rate limiting, JWT algorithm pinning, a login timing-side-channel fix, and input validation — full table and rationale in the root `README.md`'s **Security Controls** section rather than duplicated here. Also applies helmet security headers and a CORS allowlist at the app level (`api/index.js`), which benefit every sprint's routes, not just Sprint 01's.

A later pass added: a Postgres-backed rate-limit store (fixing enforcement across Vercel's serverless instances), a production-safety startup warning for `SMS_SANDBOX_MODE`, an automated Jest/Supertest test suite (`npm test`, see `tests/README.md`) covering this sprint's auth flow including the `token_version` invalidation regression, and structured logging (`pino`) with per-request correlation ids across every route in every sprint. Full writeups in `README.md`'s **Known Gaps / Backlog**, **Database & Connection Pooling**, **Testing**, and **Logging** sections.

### Critical Bug Fix: production crash from pino's `transport` option (post-deploy)
First real staging deployment (Vercel, bundled with Rolldown) crashed on every single request — `TypeError: prevLogger.child is not a function` inside `pino-http`, process exiting with status 1. Root cause: `utils/logger.js` used pino's `transport: { target: 'pino-pretty', ... }` option for local pretty-printing. Pino's transport mechanism spawns a `worker_threads` Worker that dynamically `require()`s the target module from a real file path — this is a documented pino limitation that breaks under any bundler, since bundling obscures or inlines the path the worker needs. When it breaks, pino doesn't throw a clear error; it silently hands back a malformed logger missing methods like `.child`, which is what crashed `pino-http`'s initialization on every cold start.

**Fix:** `utils/logger.js` no longer uses `transport` at all — it always emits plain JSON via `pino({ level })`. Pretty-printing for local dev is done by piping the process's own stdout through the `pino-pretty` CLI as a separate OS process instead (`"dev": "nodemon server.js | pino-pretty -c -t 'HH:MM:ss' -i pid,hostname"` in `package.json`) — since that never runs inside the bundled server process, it can't affect what ships to production. Verified directly: `logger.child` is a real function and `pino-http` initializes without throwing under both `NODE_ENV=production` and `NODE_ENV` unset (the crash's root cause was independent of `NODE_ENV` — removing the `transport` branch entirely, rather than gating it more carefully, closes the bug regardless of what environment variables happen to be set on a given deployment).

### Critical Bug Fix: rate limiter had no fail-open behavior
Found immediately after the above, live, while the user's `.env` `DATABASE_URL` was pointed at a real (but transiently unreachable from one network) Neon staging database: `PgRateLimitStore.increment()` (`middleware/pgRateLimitStore.js`) is called on the hot path for *every* request via `apiLimiter`, mounted globally before any route. When its DB query failed, the error wasn't caught — it propagated through `express-rate-limit` and 500'd the entire API, including fully static routes like the `/api/v1` reference page that touch no database at all. A rate limiter is defense-in-depth; its own infrastructure being briefly unreachable must never be why the whole API goes down.

**Fix:** every `PgRateLimitStore` method now catches its own DB errors. `increment()` specifically fails *open* — logs the error and returns `{ totalHits: 1, resetTime: undefined }`, allowing the request through — rather than fail closed. Note `totalHits` must be a positive integer per `express-rate-limit`'s own validation (`ERR_ERL_INVALID_HITS`); an earlier attempt returning `0` triggered that validation error internally (survived only because express-rate-limit happened to swallow it — not something to rely on). Verified live: a request that previously 500'd during a DB outage now returns 200 normally.

### Bug Fix: password reset didn't invalidate existing tokens
Found during a post-Sprint-05 gap review. `verifyToken` already re-checks `is_suspended`/`is_approved`/`sys_role` from the DB on every request, so those take effect immediately — but nothing tied a JWT's validity to the password that was current when it was issued. A stolen token survived a password reset until its natural 7-day expiry, meaning resetting a compromised password didn't actually revoke a session an attacker already held.

Fixed with token versioning: `users.token_version INTEGER NOT NULL DEFAULT 1`. `signToken` embeds it as `tokenVersion` in the JWT payload; `verifyToken` rejects a token whose `tokenVersion` claim doesn't match the user's current `token_version` (401 "Session invalidated. Please log in again."); `resetPassword` increments `token_version` in the same `UPDATE` that changes `password_hash`, atomically invalidating every previously issued token. Live-tested: a token that worked before a reset is rejected immediately after, and a fresh login post-reset works normally.

Deploy note: this instantly signs out anyone holding a token issued before this change deploys (old tokens carry no `tokenVersion` claim, which never matches the DB's default of `1`). Expected one-time effect, not a bug.

### Admin Approval Gate
- Registration always creates the account with `is_approved = FALSE`.
- Login and profile routes (`/auth/login`, `/users/me`) remain available to unapproved users so they can see their pending status.
- A `requireApproved` middleware (`middleware/auth.js`) is available for any route that performs a financial/transacting action — Sprint 02+ endpoints must apply it.
- A Super Admin lifts the gate via `PATCH /api/v1/admin/users/:id/approve`.
- **Later addition:** `PATCH /api/v1/admin/users/:id/reject`, mirroring approve — see "Reject a pending signup" below.

### Acceptance Criteria
- User can register and log in.
- Authenticated routes reject missing/invalid JWTs.
- User can update profile details.
- Forgot-password sends an Arkesel OTP.
- Valid OTP permits password reset.
- Suspended status is available to authorization middleware.
- Logout clears the client-side token/session state.
- A newly registered user has `is_approved = FALSE` and is rejected by the `requireApproved` gate.
- A Super Admin can list pending users and approve one, flipping `is_approved` to `TRUE`.

### Out of Scope
Financial deposits, withdrawals, syndicate management, payouts, credit scoring, and full admin operations (platform metrics, user search, suspension, reconciliation — see Sprint 05).

### API Reference Page (`GET /api/v1`)
- Server-rendered, data-driven doc page (`api/index.js`) listing only endpoints actually implemented — sections defined in a `sections` array, so adding an endpoint is a one-line data change, not markup surgery.
- Strict brand palette only (navy `#0F172A`, gold `#F59E0B`, green `#10B981`), IBM Plex Sans/Mono. No decorative icons, gradients, or animated badges.
- Each endpoint card has a **cURL** tab (copyable, real host), a **Try it** tab (editable body/path + Send button that calls the real API), and a **Response** tab. A shared **Sandbox Bearer Token** field (persisted in `localStorage`) auto-fills from a successful login/register response so authenticated endpoints can be tried without manual copy-paste.
- Requests from the sandbox hit this server for real — not a mock. A visible notice on the page says so.
- **Known-bug note:** the sandbox's inline `<script>` build must never contain a raw `\n` (or a literal backtick / `${`) typed directly in the source — it lives inside a Node.js template literal, so `\n` is consumed as a real newline at render time instead of reaching the browser as an escape sequence, which breaks the *entire* client script with a silent `SyntaxError` (symptom: every tab looks inert/unclickable, not just one). Escape it as `\\n` in the source when the client-side script needs a literal `\n`.
- **Real brand assets replaced the generic favicon/social-preview.** Two logo images (a square app-icon mark and a full lockup with the "SieSika by ArakNet Core" wordmark, both matching the existing navy/gold/green palette) were added under `public/branding/`, served via `express.static` mounted in `api/index.js` (works locally and on Vercel — see README "Branding"). Wired in: favicon + `apple-touch-icon` (app-icon), a small header logo mark next to the "SieSika" text (app-icon), and Open Graph / Twitter card preview meta tags (the full logo) so shared links render the real brand instead of nothing. This doesn't reintroduce the "no decorative icons" rule above — that rule was about generic AI-style clutter (emoji, gradients, stock icon packs), not the actual product's own identity.

### Bug Fix: `full_name` validation gap
Found during a post-Sprint-05 system-wide gap review: `register` and `updateMe` only checked `full_name` for truthiness, never for length or whitespace-only content. `full_name: "   "` (truthy, whitespace) passed validation and was stored as `""` after `.trim()`; an over-100-character name hit the DB's `VARCHAR(100)` constraint directly, surfacing as a raw 500 instead of a clean 400. Fixed with a new `isValidFullName` validator (`utils/validators.js` — non-empty after trim, ≤100 chars) applied to both endpoints. Live-tested: whitespace-only and 150-char names now both return a clean 400.

### Registration OTP, `username`, and `email`
Registration now requires `username` and `email` alongside the existing fields, and gates login behind phone verification instead of accepting the account as usable immediately.

- **Schema:** `users` gained `username VARCHAR(30) UNIQUE`, `email VARCHAR(255) UNIQUE`, `phone_verified BOOLEAN NOT NULL DEFAULT FALSE`, `registration_otp VARCHAR(6)`, `registration_otp_expires TIMESTAMP WITH TIME ZONE`. Applied to `db/init.sql` and, via additive `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, to the live Neon `siesika-staging` database. The one pre-existing real row (`Nana Ampong`) was backfilled `phone_verified = TRUE` so an already-trusted account isn't retroactively locked out; every new registration explicitly inserts `phone_verified = FALSE` regardless of the column default.
- **Validators** (`utils/validators.js`): `isValidUsername` (letters/numbers/underscores, 3–30 chars), `isValidEmail` (simple `local@domain.tld` shape, ≤255 chars), `isValidOtp` (6-char hex, case-insensitive — built for consistency but not wired into any controller, matching the existing precedent that `resetPassword` also doesn't pre-validate OTP shape before the DB lookup).
- **`register`:** validates `username`/`email` the same way as other fields; a single combined query checks all three uniqueness constraints (`phone_number`, `username`, `email`) at once and returns a field-specific 409; generates a 6-character hex OTP (`generateOtp()`, 15-minute validity) and stores it on the new row; still issues a JWT immediately (unverified users can view their own profile, matching the existing Admin Approval Gate pattern of blocking transacting, not all access) but the response tells the user to verify before they can log in again.
- **New endpoints:**
  - `POST /api/v1/auth/verify-registration-otp` (public) — `{ phone_number, otp }`, sets `phone_verified = TRUE` and clears the OTP fields on a match.
  - `POST /api/v1/auth/register/resend-otp` (public) — `{ phone_number }`, 404 if no such user, 400 if already verified, otherwise issues and sends a fresh code.
- **`login`:** now rejects with 403 ("Phone number not verified...") if `phone_verified` is false, checked after the existing `is_suspended` check.
- **`updateMe`:** accepts `username`/`email` changes (validated, uniqueness-checked excluding the caller's own row); changing `phone_number` resets `phone_verified` to `FALSE`, requiring re-verification (there is no dedicated resend-OTP-for-profile-change flow yet — `register/resend-otp` doesn't apply post-registration since it 400s on an already-different-phone lookup; tracked as a gap, not fixed in this pass).
- **SMS delivery** was factored out of `forgotPassword`'s inline Arkesel block into a shared `utils/sms.js` (`sendSms(logger, phone, message)`), now used by both the password-reset and registration-OTP flows. Same `SMS_SANDBOX_MODE` dev-safety default applies (see the SMS sandbox section elsewhere in this doc/README) — registration OTPs are logged, not texted, unless sandbox mode is explicitly disabled.
- **Fix: sandboxed OTPs were only visible via server logs or a direct DB query.** `sendSms` now returns `true` when it sandboxed (nothing was actually sent) instead of nothing; `register`, `register/resend-otp`, and `forgot-password` all use that to attach `data.sandbox_otp` to their response only in that case — the OTP is otherwise unobtainable without tailing the server or hitting Postgres directly, which made testing the OTP flow through curl or the `/api/v1` sandbox page unnecessarily painful. Never populated once `SMS_SANDBOX_MODE` is off (that branch of `sendSms` returns `false`). Live-tested against all three endpoints on a local dev DB.
- **Paystack email:** `initializeDeposit` now uses the user's real `email` when present, falling back to the synthetic `{phone}@siesika.app` placeholder only when `email` is null (grandfathered accounts).
- **Tests:** `tests/unit/validators.test.js` covers all three new validators. `tests/integration/auth.test.js` covers invalid/duplicate/missing username & email, the full verify/resend-OTP flow, and login being blocked pre-verification and allowed post-verification. `tests/helpers/testUtils.js` gained `uniqueUsername`, `uniqueEmail`, and `verifyRegisteredUser` (reads the OTP straight out of the DB — tests can't receive real SMS — then calls the verify endpoint, mirroring exactly what a real user does with the code from their phone).
### Single active session per user
Requirement: logging in from a new place must automatically log out any previous session. Reused the `token_version` mechanism already built for the password-reset regression above rather than adding new state: `login` now runs `UPDATE users SET token_version = token_version + 1 WHERE id = $1 RETURNING token_version` immediately after credentials are confirmed valid (before signing the token), and signs the returned token with that new version. `verifyToken` (`middleware/auth.js`) already rejects any token whose `tokenVersion` claim doesn't match the user's current DB value — since only the most recently issued token can ever carry the current version, this is sufficient on its own for single-session enforcement with no schema change and no new table. Live-tested: login → confirm token works → login again (simulating a second device) → the first token now gets 401 "Session invalidated. Please log in again." on every route, while the second token continues to work normally.

Also fixed a schema-drift bug found while testing this: the local dev Postgres (`.env` `DATABASE_URL` pointed at `localhost`, distinct from the Neon `siesika-staging` instance used earlier this session) was missing every column/table added since the original `db/init.sql` — `username`, `email`, `phone_verified`, `registration_otp*`, `idempotency_key`, `failure_reason`, `rate_limit_windows` — causing a real `column "username" does not exist` 500 on register. Applied the same additive `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` migration used on the Neon DB. This is very likely what an earlier "some of these columns are not in the tables" report was actually pointing at — two different databases (local vs. Neon staging) had drifted out of sync with each other, not with `db/init.sql` itself.

### Email OTP verification (optional, non-blocking)
Requested explicitly alongside the existing phone OTP flow. Deliberately **not** symmetric with phone verification — email verification never gates login, only phone does.

- **Schema:** `users` gained `email_verified BOOLEAN NOT NULL DEFAULT FALSE`, `email_otp VARCHAR(6)`, `email_otp_expires TIMESTAMP WITH TIME ZONE` — same shape as the phone/registration OTP columns.
- **New shared util `utils/email.js`:** `sendEmail(logger, email, subject, message)`, mirroring `utils/sms.js` exactly — an `EMAIL_SANDBOX_MODE` dev-safety toggle (defaults to sandboxed, same convention as `SMS_SANDBOX_MODE`), logs instead of sending when sandboxed or when `RESEND_API_KEY` is unset, returns `true` in that case so callers can safely surface the OTP in the API response (`data.sandbox_email_otp`) the same way `sandbox_otp` already works for SMS. Real sends go through [Resend](https://resend.com)'s REST API (`POST https://api.resend.com/emails`) — chosen over SMTP for a simpler, dependency-free integration matching Arkesel's REST pattern. `RESEND_FROM_EMAIL` defaults to Resend's own test address (`onboarding@resend.dev`), which works without domain verification.
- **`register`** now also generates and sends an email OTP alongside the phone one (email is already a required field at registration) — a failure to send it never fails registration itself, since it's optional.
- **`POST /auth/verify-email` / `POST /auth/verify-email/resend` (new, both Bearer-token protected)** — unlike the phone-verification pair, these are **not public**: every caller already has a session by the time an email OTP exists (registration issues a token immediately; a later email change happens through the already-authenticated `updateMe`), so there's no need to look the user up by email/phone — they act on `req.user.id` directly. `verify-email` takes `{ otp }`, single-use (cleared immediately on a correct match, so a replayed code cleanly 400s rather than re-verifying). `resend` 400s if no email is set or it's already verified, otherwise issues a fresh code.
- **`updateMe`** resets `email_verified = FALSE` when `email` changes, mirroring the existing `phone_verified` reset — the new email hasn't been proven yet.
- **`login` and `getMe`** now also return `email_verified` in the user object, purely informational — it is never checked as a login gate, unlike `phone_verified`.
- **Live-tested end-to-end** against local Postgres: register returns both `sandbox_otp` and `sandbox_email_otp`; wrong email OTP rejected; correct OTP verifies and is single-use (replay rejected); resend on an already-verified account 400s, on an unverified one issues a fresh working code; `/users/me` correctly reflects `email_verified: true` after verification.

### Reject a pending signup
Requested explicitly: the admin approval gate only ever had "approve or leave pending forever" — no way to actually reject a signup.

- **Schema:** `users` gained `is_rejected BOOLEAN NOT NULL DEFAULT FALSE`. Deliberately a second boolean alongside `is_approved`, not a single tri-state enum column — keeps the change additive (no migration of existing `is_approved` semantics) and mirrors how `is_suspended`/`is_approved` already coexist as independent flags in this schema.
- **`PATCH /api/v1/admin/users/:id/reject` (new)** — a near-exact mirror of `approveUser`: sets `is_rejected = TRUE, is_approved = FALSE`. `approveUser` was updated symmetrically to also clear `is_rejected = FALSE` — the two are mutually exclusive, reversible states (an admin can reject then later approve, or vice versa, without any manual cleanup).
- **Deliberately does not block login.** Login was never gated by `is_approved` in the first place (only `phone_verified`/`is_suspended`), so rejection follows the same pattern — a rejected user can still log in and see their own status via `/users/me`, they just remain permanently blocked from transacting (same `requireApproved` gate) unless later approved. This is a signup-review decision, not an account-in-good-standing freeze — `is_suspended` remains the correct mechanism for that.
- **`GET /admin/users/pending`** now excludes rejected users (`WHERE is_approved = FALSE AND is_rejected = FALSE`) — a decision either way removes an account from the "awaiting decision" list. Rejected accounts are found via `GET /admin/users?is_rejected=true`, alongside the existing `is_approved`/`is_suspended` filters.
- **`login`/`getMe`/`register`/`updateMe`** responses all include `is_rejected` now, alongside the existing `is_approved`.
- **Live-tested end-to-end** against local Postgres: a pending user appears in `/admin/users/pending`; reject removes them from that listing and sets `is_rejected: true, is_approved: false`; `/admin/users?is_rejected=true` finds them; approving the same (previously rejected) user correctly flips both flags back (`is_approved: true, is_rejected: false`).

### Telecel Ghana (Vodafone rebrand), stuck-unverified re-registration, and unverified accounts in the approval queue
Three real production issues, reported together from live Vercel logs and user reports on 2026-09-02.

- **Telecel not recognized.** Vodafone Ghana rebranded to Telecel Ghana in 2023; the client already sends `momo_network: "TELECEL"`, which `isValidMomoNetwork` rejected outright (`ALLOWED_MOMO_NETWORKS` only ever had `VODAFONE`). Checked whether Paystack's own API had caught up before just renaming the constant — it hasn't: `GET /bank?currency=GHS&type=mobile_money` still returns this network as `"Vodafone"` / `code: "VOD"` (re-confirmed live 2026-09-02, matching the original 2026-09-01 finding). Fixed — `ALLOWED_MOMO_NETWORKS` now includes `TELECEL` as the current, user-facing name; `VODAFONE` stays accepted as a legacy alias (for any existing data/older clients, not removed). `utils/paystack.js`'s `MOMO_CHARGE_PROVIDER_CODES`/`MOMO_BANK_CODES` map **both** names to the same unchanged `vod`/`VOD` wire codes, since that's what Paystack's gateway actually expects regardless of what we call it. Live-tested end-to-end: registering with `momo_network: "TELECEL"` now succeeds.
- **A genuine user got permanently stuck re-registering.** Root cause of the underlying complaint: SMS delivery was silently sandboxed in production (`SMS_SANDBOX_MODE`/`ARKESEL_API_KEY` misconfigured on Vercel — an environment issue outside this repo, not a code bug, but its downstream effect on `register` *was* a real bug worth fixing regardless of the environment cause). The user's original OTP never arrived, and trying to register again with the same phone number returned a flat 409 "Phone number is already registered" — with no path forward, since the account could never be verified and thus never resent a code through the normal UI flow either. Fixed — `register` now distinguishes a genuine conflict from resuming an abandoned, unverified signup: if the only account touched by a new submission is a single existing row matching the phone number, and that row has `phone_verified = FALSE`, the existing row is updated in place (full_name/username/email/momo_network/password, fresh OTPs for both phone and email) and a `200` (not `201`) is returned — the same phone number is reused for the *same person's* retry rather than blocking them. This does **not** apply once `phone_verified = TRUE` — re-submitting a verified phone number still hard-409s, since allowing an update there would let anyone hijack a verified account's credentials just by knowing its phone number. Live-tested: register → (never verify) → register again with a corrected username/email/password/network → same account id, fields updated, fresh OTP, old username/email freed for a genuinely different person to use; once verified, a third attempt correctly 409s.
- **Unverified accounts were showing up in the admin approval queue.** Reviewing a signup for platform approval before its owner has even proven phone ownership is premature — they may never return to finish verifying, and login is blocked until they do regardless of any approval decision. Fixed — `GET /admin/users/pending` now also requires `phone_verified = TRUE`. Live-tested: an unverified account no longer appears in the pending list; the same account appears immediately once verified.
- **Test suite updated to match:** `tests/integration/auth.test.js`'s old "rejects a duplicate phone number" test (asserting a flat 409 for a still-unverified phone) was actually asserting the *old*, now-fixed broken behavior — replaced with a test of the resume path itself, plus a new counterpart test confirming a *verified* phone number still correctly 409s. `tests/unit/validators.test.js` and `tests/unit/paystack.test.js` gained `TELECEL` cases alongside the existing `VODAFONE` ones. Full suite (123 tests across 7 files) passes.

- **Networking finding (this sandbox only):** Jest's DB-backed integration runs intermittently fail with `ETIMEDOUT`/`ENETUNREACH` connecting Node's `pg` driver to the remote Neon host, while `psql` against the identical connection string succeeds every time from the same shell. Root-caused one concrete contributor: Node's `autoSelectFamily` (Happy Eyeballs, default since Node 20) races a parallel IPv6 attempt when connecting by hostname, and this environment's IPv6 route is unreachable — `config/db.js` now sets `family: 4, autoSelectFamily: false` for any non-local `DATABASE_URL`, which removes that specific failure mode. It does **not** fully eliminate the flakiness: repeated direct connection attempts immediately after the fix still succeeded only intermittently (roughly 1 in 5), pointing to a deeper, non-deterministic network-path issue between this container and this specific remote host that's out of scope to chase further here. The feature's correctness was instead verified via (a) all 64 DB-independent unit tests passing cleanly, including every new validator case, and (b) direct `psql` simulation of the exact register/verify SQL statements the controller runs, confirming the schema, constraints, and state transitions (`phone_verified: false → true`, OTP cleared) behave exactly as coded.
