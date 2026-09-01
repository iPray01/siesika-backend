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

### Bug Fix: password reset didn't invalidate existing tokens
Found during a post-Sprint-05 gap review. `verifyToken` already re-checks `is_suspended`/`is_approved`/`sys_role` from the DB on every request, so those take effect immediately — but nothing tied a JWT's validity to the password that was current when it was issued. A stolen token survived a password reset until its natural 7-day expiry, meaning resetting a compromised password didn't actually revoke a session an attacker already held.

Fixed with token versioning: `users.token_version INTEGER NOT NULL DEFAULT 1`. `signToken` embeds it as `tokenVersion` in the JWT payload; `verifyToken` rejects a token whose `tokenVersion` claim doesn't match the user's current `token_version` (401 "Session invalidated. Please log in again."); `resetPassword` increments `token_version` in the same `UPDATE` that changes `password_hash`, atomically invalidating every previously issued token. Live-tested: a token that worked before a reset is rejected immediately after, and a fresh login post-reset works normally.

Deploy note: this instantly signs out anyone holding a token issued before this change deploys (old tokens carry no `tokenVersion` claim, which never matches the DB's default of `1`). Expected one-time effect, not a bug.

### Admin Approval Gate
- Registration always creates the account with `is_approved = FALSE`.
- Login and profile routes (`/auth/login`, `/users/me`) remain available to unapproved users so they can see their pending status.
- A `requireApproved` middleware (`middleware/auth.js`) is available for any route that performs a financial/transacting action — Sprint 02+ endpoints must apply it.
- A Super Admin lifts the gate via `PATCH /api/v1/admin/users/:id/approve`.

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

### Bug Fix: `full_name` validation gap
Found during a post-Sprint-05 system-wide gap review: `register` and `updateMe` only checked `full_name` for truthiness, never for length or whitespace-only content. `full_name: "   "` (truthy, whitespace) passed validation and was stored as `""` after `.trim()`; an over-100-character name hit the DB's `VARCHAR(100)` constraint directly, surfacing as a raw 500 instead of a clean 400. Fixed with a new `isValidFullName` validator (`utils/validators.js` — non-empty after trim, ≤100 chars) applied to both endpoints. Live-tested: whitespace-only and 150-char names now both return a clean 400.
