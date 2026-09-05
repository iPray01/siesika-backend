const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const path = require('path');
require('dotenv').config();

const authRoutes = require('../routes/authRoutes');
const userRoutes = require('../routes/userRoutes');
const adminRoutes = require('../routes/adminRoutes');
const vaultRoutes = require('../routes/vaultRoutes');
const groupRoutes = require('../routes/groupRoutes');
const paymentRoutes = require('../routes/paymentRoutes');
const webhookRoutes = require('../routes/webhookRoutes');
const transactionRoutes = require('../routes/transactionRoutes');
const transferRoutes = require('../routes/transferRoutes');
const cronRoutes = require('../routes/cronRoutes');
const { apiLimiter } = require('../middleware/rateLimiters');
const requestLogger = require('../middleware/requestLogger');
const logger = require('../utils/logger');

// Production-safety check, run once per cold start. Lives here (not server.js) because
// Vercel invokes this module directly as the serverless handler — server.js is only used
// for local `npm run dev`/`npm start` and never runs in the actual deployment, so a check
// placed there would never fire in production.
if (process.env.NODE_ENV === 'production' && process.env.SMS_SANDBOX_MODE !== 'false') {
  logger.warn(
    'PRODUCTION SAFETY WARNING: NODE_ENV=production but SMS_SANDBOX_MODE is not "false". ' +
    'Password-reset OTPs will be logged instead of sent via Arkesel — real users will not ' +
    'receive them. Set SMS_SANDBOX_MODE=false (with a valid ARKESEL_API_KEY) to send real SMS.'
  );
}

const app = express();

// Required behind Vercel's proxy (and any reverse proxy) so req.ip / req.protocol
// reflect the real client, not the proxy hop — used by rate limiting and by the
// API reference page's cURL examples.
app.set('trust proxy', 1);

// First middleware, so every request gets a correlation id and is logged regardless of
// what happens downstream (including requests helmet/CORS/the rate limiter reject).
app.use(requestLogger);

// contentSecurityPolicy is off because the /api/v1 reference page loads the Tailwind
// CDN script and Google Fonts; every other helmet protection (X-Content-Type-Options,
// X-Frame-Options, HSTS, etc.) still applies.
app.use(helmet({ contentSecurityPolicy: false }));

const allowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

// A local frontend dev server's port isn't stable — Vite (and most dev servers) silently
// picks the next free port when the default is busy, which kept breaking CORS in
// production every time it shifted (CORS_ALLOWED_ORIGINS listing one specific port,
// then needing a manual update + redeploy whenever the actual port changed). Any
// http://localhost:<port> or http://127.0.0.1:<port> origin is now always allowed,
// regardless of port — CORS_ALLOWED_ORIGINS is still what restricts real deployed
// origins (e.g. https://siesika-admin.vercel.app) in production.
const LOCALHOST_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1):\d+$/;

const corsOriginCheck = (origin, callback) => {
  // No Origin header at all (curl, server-to-server calls, same-origin requests) isn't a
  // CORS request in the first place — nothing to check.
  if (!origin) return callback(null, true);
  if (LOCALHOST_ORIGIN_RE.test(origin)) return callback(null, true);
  // No CORS_ALLOWED_ORIGINS set: reflect the request origin (permissive, fine for local
  // dev). Set it in production to restrict cross-origin requests to your actual frontend(s).
  if (allowedOrigins.length === 0) return callback(null, true);
  return callback(null, allowedOrigins.includes(origin));
};

app.use(cors({ origin: corsOriginCheck }));

// Brand assets (favicon, header logo) for the /api/v1 reference page. Vercel also serves
// `public/` automatically as static files outside the serverless function, but that never
// applies to local `npm run dev`/`npm start` (server.js just calls app.listen on this same
// app) — so this middleware is what actually makes the images load locally, and is a
// harmless no-op duplicate of Vercel's own handling in production.
app.use(express.static(path.join(__dirname, '../public')));

app.use(express.json({
  limit: '20kb',
  // `verify` captures the exact raw bytes onto req.rawBody, needed to check the
  // Paystack webhook's HMAC signature — express.json()'s parsed req.body is not
  // guaranteed to re-serialize to the identical byte sequence Paystack signed.
  verify: (req, res, buf) => {
    req.rawBody = buf;
  },
}));

// General abuse/DoS backstop across the whole API — auth-specific endpoints layer a
// stricter limiter on top (see routes/authRoutes.js).
app.use('/api/v1', apiLimiter);

// Professional HTML Interface for the API Root
app.get('/api/v1', (req, res) => {
  if (req.headers.accept && !req.headers.accept.includes('text/html')) {
    return res.status(200).json({
      status: 'operational',
      service: 'SieSika Core Engine',
      version: '1.0.0',
      timestamp: new Date().toISOString(),
      environment: process.env.NODE_ENV || 'development'
    });
  }

  const origin = `${req.protocol}://${req.get('host')}`;

  const methodBadge = {
    GET: 'bg-brand-primary text-white',
    POST: 'bg-brand-success text-white',
    PUT: 'bg-brand-accent text-brand-primary',
    PATCH: 'bg-brand-accent text-brand-primary',
  };

  const methodAccent = {
    GET: 'border-brand-primary',
    POST: 'border-brand-success',
    PUT: 'border-brand-accent',
    PATCH: 'border-brand-accent',
  };

  const authStyle = {
    Public: 'text-slate-500',
    'Bearer Token': 'text-brand-primary',
    'Super Admin': 'text-brand-accent',
    'Gateway Signature': 'text-brand-accent',
    'Group Member': 'text-brand-primary',
    'Group Admin': 'text-brand-accent',
    'Group Owner': 'text-brand-accent',
    'Vercel Cron Secret': 'text-brand-accent',
    'Admin Staff': 'text-brand-accent',
  };

  const tokenAuthLevels = ['Bearer Token', 'Super Admin', 'Group Member', 'Group Admin', 'Group Owner', 'Admin Staff'];

  const buildCurl = (ep) => {
    const lines = [`curl -X ${ep.method} '${origin}/api/v1${ep.path}'`];
    if (tokenAuthLevels.includes(ep.auth)) {
      lines.push(`  -H 'Authorization: Bearer <token>'`);
    } else if (ep.auth === 'Gateway Signature') {
      lines.push(`  -H 'x-paystack-signature: <computed by Paystack>'`);
    } else if (ep.auth === 'Vercel Cron Secret') {
      lines.push(`  -H 'Authorization: Bearer <CRON_SECRET>'`);
    }
    if (ep.body) {
      lines.push(`  -H 'Content-Type: application/json'`);
      lines.push(`  -d '${JSON.stringify(ep.body)}'`);
    }
    return lines.join(' \\\n');
  };

  const sections = [
    {
      title: 'Authentication',
      note: 'Public endpoints for account creation, session issuance, and password recovery.',
      endpoints: [
        {
          method: 'POST',
          path: '/auth/register',
          auth: 'Public',
          description: 'Register a new user. Account is created with is_approved = false, phone_verified = false, and email_verified = false. A phone OTP is sent by SMS (data.sandbox_otp in SMS_SANDBOX_MODE) and must be confirmed before login works; an email OTP is also sent (data.sandbox_email_otp in EMAIL_SANDBOX_MODE) but is optional — it never blocks login.',
          body: { full_name: 'Ama Owusu', username: 'ama_owusu', email: 'ama@example.com', phone_number: '0551234567', momo_network: 'MTN', password: 'SecurePass123' },
        },
        {
          method: 'POST',
          path: '/auth/verify-registration-otp',
          auth: 'Public',
          description: 'Confirm the OTP sent at registration, setting phone_verified = true. Required before login succeeds.',
          body: { phone_number: '0551234567', otp: '7F3D9A' },
        },
        {
          method: 'POST',
          path: '/auth/register/resend-otp',
          auth: 'Public',
          description: 'Issue a fresh registration OTP for an account that has not yet verified its phone. Returned as data.sandbox_otp in SMS_SANDBOX_MODE.',
          body: { phone_number: '0551234567' },
        },
        {
          method: 'POST',
          path: '/auth/verify-email',
          auth: 'Bearer Token',
          description: 'Confirm the OTP sent to the caller’s own email, setting email_verified = true. Optional — never blocks login, unlike phone verification.',
          body: { otp: '7F3D9A' },
        },
        {
          method: 'POST',
          path: '/auth/verify-email/resend',
          auth: 'Bearer Token',
          description: 'Issue a fresh email verification OTP for the caller’s own account. Returned as data.sandbox_email_otp in EMAIL_SANDBOX_MODE.',
          body: null,
        },
        {
          method: 'GET',
          path: '/auth/verify-email/link',
          auth: 'Public',
          description: 'One-click verification via the "Verify my email" button included in the verification email itself (sent at login and by the resend endpoint above). Verifies the given email+otp, then redirects to FRONTEND_URL/profile (or shows a plain success/failure page if FRONTEND_URL is unset).',
          body: null,
          note: 'Query params: email, otp. Opened directly from an email client, so unlike verify-email above it is public, not Bearer-protected.',
        },
        {
          method: 'POST',
          path: '/auth/login',
          auth: 'Public',
          description: 'Validate credentials and return a JWT bearer token. Returns 403 if the account has not completed phone verification. Single active session — invalidates any token from a previous login, on this or any other device.',
          body: { phone_number: '0551234567', password: 'SecurePass123' },
        },
        {
          method: 'POST',
          path: '/auth/forgot-password',
          auth: 'Public',
          description: 'Generate a 6-character OTP and deliver it by SMS (or log it, and return it as data.sandbox_otp, in SMS_SANDBOX_MODE).',
          body: { phone_number: '0551234567' },
        },
        {
          method: 'POST',
          path: '/auth/reset-password',
          auth: 'Public',
          description: 'Validate the OTP and set a new password.',
          body: { phone_number: '0551234567', otp: '7F3D9A', new_password: 'NewSecurePass456' },
        },
        {
          method: 'POST',
          path: '/auth/logout',
          auth: 'Bearer Token',
          description: 'Stateless logout acknowledgement. The client is responsible for discarding the token.',
          body: null,
        },
      ],
    },
    {
      title: 'User Profile',
      note: 'Authenticated access to the caller’s own account.',
      endpoints: [
        {
          method: 'GET',
          path: '/users/me',
          auth: 'Bearer Token',
          description: 'Fetch the authenticated user’s profile.',
          body: null,
          note: 'data.is_approved is the "Verified" badge source of truth — show it as a badge next to the user’s name on the profile page and anywhere else their name appears (e.g. group member lists, which now also return is_approved per member).',
        },
        {
          method: 'PUT',
          path: '/users/me',
          auth: 'Bearer Token',
          description: 'Update the authenticated user’s profile. All fields optional — provide at least one. full_name/username/momo_network apply immediately. A phone_number or email change is NOT applied immediately — it is held pending and an OTP is sent to the new number/address; confirm with the endpoints below to actually complete the change.',
          body: { full_name: 'Ama Owusu', username: 'ama_owusu', email: 'ama@example.com', momo_network: 'TELECEL', phone_number: '0551234567' },
          note: 'Returns data.pending_phone_number / data.pending_email (and sandbox_phone_update_otp / sandbox_email_update_otp when sandboxed) if a change was submitted. Calling this again with the same new value resends the OTP.',
        },
        {
          method: 'POST',
          path: '/users/me/confirm-phone-update',
          auth: 'Bearer Token',
          description: 'Confirm a pending phone number change requested via PUT /users/me, using the OTP sent to the NEW number. On success, phone_number is updated and phone_verified is set to true.',
          body: { otp: '7F3D9A' },
        },
        {
          method: 'POST',
          path: '/users/me/confirm-email-update',
          auth: 'Bearer Token',
          description: 'Confirm a pending email change requested via PUT /users/me, using the OTP sent to the NEW address. On success, email is updated and email_verified is set to true.',
          body: { otp: '7F3D9A' },
        },
      ],
    },
    {
      title: 'Admin',
      note: 'Sprint 01 minimal approval gate plus Sprint 05 platform operations. Most endpoints are Super Admin only; user search also allows Support Staff.',
      endpoints: [
        {
          method: 'GET',
          path: '/admin/users/pending',
          auth: 'Super Admin',
          description: 'List users awaiting a decision — excludes anyone already approved or rejected.',
          body: null,
        },
        {
          method: 'PATCH',
          path: '/admin/users/:id/approve',
          auth: 'Super Admin',
          description: 'Approve a registered user, setting is_approved = true and clearing is_rejected. Reversible — approving a previously rejected account un-rejects it.',
          body: null,
          note: 'No request body — the user id is passed as a path parameter.',
        },
        {
          method: 'PATCH',
          path: '/admin/users/:id/reject',
          auth: 'Super Admin',
          description: 'Reject a registered user, setting is_rejected = true and clearing is_approved. Does not block login (login was never gated by is_approved) — the user can still see their status. Reversible via approve.',
          body: null,
          note: 'No request body — the user id is passed as a path parameter.',
        },
        {
          method: 'GET',
          path: '/admin/platform-metrics',
          auth: 'Super Admin',
          description: 'Global stats: vault counts by type, total system liquidity, user counts, processed transaction volume, and fees collected. Volume/fees are cumulative all-time totals split by transaction type — not a balance, and not directly comparable to total_system_liquidity (a point-in-time snapshot).',
          body: null,
        },
        {
          method: 'GET',
          path: '/admin/users',
          auth: 'Admin Staff',
          description: 'Search/list users. Optional query params: q (name/phone), is_suspended, is_approved, is_rejected, sys_role, limit, offset.',
          body: null,
          note: 'Super Admin or Support Staff. Example: /admin/users?q=Ama&is_approved=false',
        },
        {
          method: 'PATCH',
          path: '/admin/users/:id/suspend',
          auth: 'Super Admin',
          description: 'Freeze or unfreeze an account. A suspended user is blocked from every authenticated route by verifyToken — including all deposits, withdrawals, and transfers.',
          body: { is_suspended: true },
          note: 'Replace :id with a real user id. You cannot suspend your own account.',
        },
        {
          method: 'GET',
          path: '/admin/withdrawals/pending',
          auth: 'Super Admin',
          description: 'List personal vault withdrawals awaiting approval — every OTP-confirmed withdrawal lands here first; nothing reaches Paystack until approved or rejected.',
          body: null,
          note: 'Optional query params: limit (max 100), offset.',
        },
        {
          method: 'PATCH',
          path: '/admin/withdrawals/:id/approve',
          auth: 'Super Admin',
          description: 'Approve a pending withdrawal. Checks the live Paystack floating balance FIRST — if it can\'t cover the payout, nothing is touched (approve again once topped up) and every super_admin is alerted by SMS/email to top up. If it can, the payout fires immediately via Paystack — no further delay.',
          body: null,
          note: 'No request body — the transaction id is a path parameter. Response includes approved: true/false — false means the balance check failed, not that the call errored (still HTTP 200).',
        },
        {
          method: 'PATCH',
          path: '/admin/withdrawals/:id/reject',
          auth: 'Super Admin',
          description: 'Reject a pending withdrawal. Refunds the reserved amount back to the member’s vault and marks the transaction failed.',
          body: { reason: 'Suspicious activity' },
          note: 'reason is optional, stored as the transaction’s failure_reason. Replace :id with a real transaction id.',
        },
        {
          method: 'GET',
          path: '/admin/transactions',
          auth: 'Super Admin',
          description: 'Full transaction history across every user — all statuses, no live gateway lookup (see /admin/transactions/failed for that).',
          body: null,
          note: 'Optional query params: q (name/phone), status (pending/success/failed), tx_type (momo_deposit/momo_withdrawal/internal_transfer/final_payout), limit (max 100), offset.',
        },
        {
          method: 'GET',
          path: '/admin/transactions/failed',
          auth: 'Super Admin',
          description: 'Failed or still-pending transactions for reconciliation. Each row is enriched with a live Paystack gateway lookup, independent of whether our own webhook ever arrived.',
          body: null,
          note: 'Optional query params: limit (max 50), offset.',
        },
      ],
    },
    {
      title: 'Personal Vault',
      note: 'S 02 — Personal Susu vault. Creating and viewing the vault only requires login. Every withdrawal is now reviewed by an admin (see Admin → /admin/withdrawals/*) before any money moves — the OTP confirm step files the request instead of paying out directly.',
      endpoints: [
        {
          method: 'POST',
          path: '/vaults/personal',
          auth: 'Bearer Token',
          description: 'Create the caller’s Personal Susu vault. One per user — a second attempt returns 409.',
          body: { title: 'My Susu Vault', target_amount: 500, maturity_date: '2026-12-31' },
          note: 'All fields optional.',
        },
        {
          method: 'GET',
          path: '/vaults/personal',
          auth: 'Bearer Token',
          description: 'Fetch the caller’s Personal Susu vault, including its current balance.',
          body: null,
        },
        {
          method: 'PATCH',
          path: '/vaults/personal',
          auth: 'Bearer Token',
          description: 'Edit the caller’s Personal Susu vault. Any subset of title/target_amount/maturity_date — at least one required. Never accepts a balance field; contributed_amount only ever changes through deposits/withdrawals/transfers.',
          body: { title: 'My Susu Vault', target_amount: 750, maturity_date: '2027-06-30' },
        },
        {
          method: 'POST',
          path: '/vaults/personal/withdraw',
          auth: 'Bearer Token',
          description: 'Step 1 of 2: request a withdrawal. Validates the amount against the current balance and sends an OTP — no money moves yet. Confirm with /vaults/personal/withdraw/confirm.',
          body: { amount: 100 },
          note: 'Requires admin approval (is_approved = true). Returns data.sandbox_otp in SMS_SANDBOX_MODE.',
        },
        {
          method: 'POST',
          path: '/vaults/personal/withdraw/confirm',
          auth: 'Bearer Token',
          description: 'Step 2 of 2: confirm the OTP, using the amount from the matching request (not a client-supplied one). A flat GH₵1.00 gateway fee is deducted from the eventual payout; the amount is reserved from the vault balance immediately. This does NOT pay out — it files the withdrawal (status "awaiting_admin_approval") for an admin to approve at PATCH /admin/withdrawals/:id/approve, which is where the actual Paystack transfer now happens. The OTP is single-use.',
          body: { otp: '7F3D9A' },
          note: 'Requires admin approval on the ACCOUNT (is_approved = true) to even request a withdrawal — separate from the per-withdrawal admin review this step now files. Optional Idempotency-Key header — a retried request with the same key returns the original result instead of filing twice. Response data.status is "awaiting_admin_approval"; poll GET /transactions to see when it settles.',
        },
      ],
    },
    {
      title: 'Payments',
      note: 'Sprint 02 — MoMo deposits via Paystack and the gateway webhook that settles them.',
      endpoints: [
        {
          method: 'POST',
          path: '/payments/deposit/initialize',
          auth: 'Bearer Token',
          description: 'Initialize a MoMo deposit push prompt for the requested amount. A 1.95% gateway fee is added on top and charged to the caller; only the requested amount is credited to the vault once Paystack confirms the charge.',
          body: { amount: 100 },
          note: 'Requires admin approval (is_approved = true) and an existing personal vault. Optional Idempotency-Key header — a retried request with the same key returns the original result instead of charging twice. If the response’s data.gateway_status is "send_otp", complete the deposit with the endpoint below instead of waiting on the push prompt.',
        },
        {
          method: 'POST',
          path: '/payments/deposit/submit-otp',
          auth: 'Bearer Token',
          description: 'Step 2 for a deposit that came back from initialize with gateway_status "send_otp" — some Ghana MoMo charges require an OTP Paystack itself sends be submitted before the charge proceeds. Settlement still only happens via the webhook; this just unblocks it at the gateway.',
          body: { reference: 'DEP-...', otp: '123456' },
          note: 'Requires admin approval (is_approved = true). reference must belong to a still-pending deposit owned by the caller.',
        },
        {
          method: 'POST',
          path: '/webhooks/paystack',
          auth: 'Gateway Signature',
          description: 'Settles deposits and withdrawals from Paystack charge.success / charge.failed / transfer.success / transfer.failed events. Verified via the x-paystack-signature header (HMAC-SHA512), not a bearer token. Idempotent — retried deliveries for an already-settled transaction are no-ops.',
          body: { event: 'charge.success', data: { reference: 'DEP-...' } },
        },
      ],
    },
    {
      title: 'Transactions',
      note: 'Sprint 02 — ledger history for the caller.',
      endpoints: [
        {
          method: 'GET',
          path: '/transactions',
          auth: 'Bearer Token',
          description: 'List the caller’s deposits, withdrawals, and transfers, most recent first.',
          body: null,
          note: 'Optional query params: limit (max 100, default 50), offset.',
        },
      ],
    },
    {
      title: 'Syndicate Groups',
      note: 'Sprint 03 — goal-based groups with admin-gated membership. Group name and maturity date are required; totals are calculated dynamically from active members, never stored.',
      endpoints: [
        {
          method: 'POST',
          path: '/vaults/group',
          auth: 'Bearer Token',
          description: 'Create a syndicate group. The caller becomes its owner, active immediately.',
          body: { title: 'Rent Susu 2027', maturity_date: '2027-06-30', target_amount: 1000 },
          note: 'target_amount is the owner’s own individual target, optional (defaults to 0).',
        },
        {
          method: 'GET',
          path: '/vaults/group',
          auth: 'Bearer Token',
          description: 'List every group the caller belongs to, including pending/rejected memberships.',
          body: null,
        },
        {
          method: 'GET',
          path: '/vaults/group/discover',
          auth: 'Bearer Token',
          description: 'Find joinable groups by a case-insensitive, partial title match — the only way to learn a group’s id without being told it directly. Excludes groups the caller already has any membership row in.',
          body: null,
          note: 'Query param search is required. Returns up to 20 results: id, title, maturity_date, active_member_count.',
        },
        {
          method: 'GET',
          path: '/vaults/group/:id',
          auth: 'Group Member',
          description: 'Group dashboard: dynamic total target, dynamic pool balance, active member count, and each active member’s individual target/progress.',
          body: null,
          note: 'Any pending or active member can view. Replace :id with a real group id. Each entry in active_members now also includes is_approved (the "Verified" badge — see /users/me) alongside full_name, so member lists can show it next to the name.',
        },
        {
          method: 'PATCH',
          path: '/vaults/group/:id',
          auth: 'Group Owner',
          description: 'Edit the group’s title and/or maturity_date. Owner only — stricter than Group Admin, so an admin member can still approve/reject joins but cannot rename or reschedule the group.',
          body: { title: 'Rent Susu 2027 (renamed)', maturity_date: '2027-12-31' },
          note: 'Replace :id with a real group id. Individual members’ own target_amount is untouched.',
        },
        {
          method: 'PATCH',
          path: '/vaults/group/:id/target',
          auth: 'Group Member',
          description: 'Edit the caller’s own individual target_amount within the group — the same self-service editing personal vaults already had (PATCH /vaults/personal), now available for group membership too. Never accepts a balance field.',
          body: { target_amount: 300 },
          note: 'Only an active member can edit their own target. Replace :id with a real group id — the caller’s own membership is always the one updated, never another member’s.',
        },
        {
          method: 'POST',
          path: '/vaults/group/:id/join',
          auth: 'Bearer Token',
          description: 'Request membership in a group with an individual target. Starts pending — cannot deposit until a group admin approves.',
          body: { target_amount: 200 },
          note: 'Replace :id with a real group id. One request per user per group. Use GET /vaults/group/discover first to find a group’s id — this is the "Discover" / "request to join" flow.',
        },
        {
          method: 'GET',
          path: '/vaults/group/:id/members/pending',
          auth: 'Group Admin',
          description: 'List membership requests awaiting approval for this group.',
          body: null,
          note: 'Replace :id with a real group id. Each entry now also includes is_approved (the "Verified" badge).',
        },
        {
          method: 'PATCH',
          path: '/vaults/group/:id/members/:userId/status',
          auth: 'Group Admin',
          description: 'Approve or reject a pending membership request.',
          body: { status: 'active' },
          note: 'status must be "active" or "rejected". Replace :id and :userId with real ids.',
        },
      ],
    },
    {
      title: 'Internal Transfers & Maturity Payouts',
      note: 'Sprint 04 — zero-fee Personal → Group transfers (pure Postgres, no MoMo call) and the daily Vercel Cron that pays out matured vaults.',
      endpoints: [
        {
          method: 'POST',
          path: '/transfers/internal',
          auth: 'Bearer Token',
          description: 'Move balance from the caller’s Personal Susu vault into a Group Syndicate they actively belong to. Atomic, zero gateway fee, settles instantly — no external MoMo call is ever made.',
          body: { group_vault_id: '00000000-0000-0000-0000-000000000000', amount: 50 },
          note: 'Requires admin approval (is_approved = true). Replace group_vault_id with a real group id you actively belong to. Optional Idempotency-Key header — a retried request with the same key returns the original result instead of transferring twice.',
        },
        {
          method: 'GET',
          path: '/cron/vault-payouts',
          auth: 'Vercel Cron Secret',
          description: 'Finds vaults (personal and group) past their maturity date with no payout processed yet, reserves each eligible active member’s balance (minus the GH₵1.00 fee), checks the live Paystack balance can cover the whole batch, then triggers one Paystack bulk transfer. Idempotent per vault — a vault with any existing final_payout transaction is skipped on future runs. Final success/failure is reconciled later via the Paystack webhook, never marked complete just because the cron ran. Payouts stay fully automatic — no admin approval, unlike personal vault withdrawals.',
          body: null,
          note: 'If the live balance can’t cover the batch, the bulk transfer is never attempted — every reservation stays queued (retried by /cron/retry-payouts) and every super_admin gets an SMS/email naming the exact shortfall.',
        },
        {
          method: 'GET',
          path: '/cron/retry-payouts',
          auth: 'Vercel Cron Secret',
          description: 'Retries any withdrawal or maturity payout Paystack rejected with insufficient_balance (a temporary Paystack Balance shortfall, not a permanent failure) — reusing the original reference, since nothing was ever accepted at Paystack the first time. Succeeds → recorded and settles via the usual webhook. Still short on balance → left for the next run, and every super_admin gets one alert per run summarizing everything still stuck (not one per transaction). Any other failure this time → refunded, same as a first-attempt permanent failure.',
          body: null,
        },
      ],
    },
  ];

  const renderEndpoint = (ep) => {
    const hasBody = !!ep.body;
    const hasPathParam = ep.path.includes(':');

    return `
        <article class="mt-5 bg-white border border-slate-200 border-l-4 ${methodAccent[ep.method]} rounded-sm overflow-hidden">
          <div class="p-5">
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span class="inline-block text-[11px] font-bold uppercase tracking-wider rounded-sm px-2.5 py-1 ${methodBadge[ep.method]}">${ep.method}</span>
              <span class="font-mono text-sm font-semibold text-brand-primary">${ep.path}</span>
              <span class="ml-auto text-[11px] font-semibold uppercase tracking-wider ${authStyle[ep.auth]}">${ep.auth}</span>
            </div>
            <p class="mt-2 text-sm text-slate-600 max-w-3xl">${ep.description}</p>
            ${ep.note ? `<p class="mt-1 text-xs text-slate-400 font-mono">${ep.note}</p>` : ''}
          </div>

          <div class="border-t border-slate-200 bg-slate-50" data-endpoint data-method="${ep.method}" data-auth="${ep.auth}" data-path="${ep.path}">
            <div class="flex text-[11px] font-bold uppercase tracking-wider border-b border-slate-200">
              <button type="button" data-tab="curl" class="px-4 py-2 text-brand-primary border-b-2 border-brand-primary -mb-px">cURL</button>
              <button type="button" data-tab="try" class="px-4 py-2 text-slate-400 border-b-2 border-transparent -mb-px">Try it</button>
              <button type="button" data-tab="response" class="px-4 py-2 text-slate-400 border-b-2 border-transparent -mb-px">Response</button>
            </div>

            <div data-panel="curl" class="p-4">
              <pre class="bg-brand-primary text-slate-100 rounded-sm p-4 text-xs leading-relaxed overflow-x-auto"><code>${buildCurl(ep)}</code></pre>
            </div>

            <div data-panel="try" class="p-4 hidden space-y-3">
              ${hasPathParam ? `
              <div>
                <label class="block text-[10px] uppercase tracking-wider text-slate-400 mb-1">Path</label>
                <input type="text" data-role="path" value="${ep.path}" class="w-full bg-white border border-slate-300 rounded-sm px-2 py-1.5 text-xs font-mono text-brand-primary" />
                <p class="mt-1 text-[10px] text-slate-400">Replace the :id segment with a real user id.</p>
              </div>` : ''}
              ${hasBody ? `
              <div>
                <label class="block text-[10px] uppercase tracking-wider text-slate-400 mb-1">Request Body</label>
                <textarea data-role="body" rows="6" class="w-full bg-white border border-slate-300 rounded-sm px-2 py-1.5 text-xs font-mono text-brand-primary">${JSON.stringify(ep.body, null, 2)}</textarea>
              </div>` : ''}
              ${tokenAuthLevels.includes(ep.auth) ? `<p class="text-[11px] text-slate-400">Uses the Sandbox Bearer Token set above.</p>` : ''}
              ${ep.auth === 'Gateway Signature' ? `<p class="text-[11px] text-slate-400">No signature is sent from here — expect a 401. This endpoint is only callable by Paystack.</p>` : ''}
              ${ep.auth === 'Vercel Cron Secret' ? `<p class="text-[11px] text-slate-400">No CRON_SECRET is sent from here — expect a 401. This endpoint is only meant to be called by Vercel Cron.</p>` : ''}
              <button type="button" data-role="send" class="text-[11px] font-bold uppercase tracking-wider bg-brand-primary text-white px-4 py-2 rounded-sm hover:bg-brand-primary/90 transition-colors">Send Request</button>
            </div>

            <div data-panel="response" class="p-4 hidden">
              <pre data-role="response-output" class="bg-brand-primary text-slate-400 rounded-sm p-4 text-xs leading-relaxed overflow-x-auto" style="min-height:4rem;">Run a request from the Try it tab to see the response here.</pre>
            </div>
          </div>
        </article>`;
  };

  const renderSection = (section) => `
      <section class="mb-14">
        <div class="mb-4 pb-3 border-b-2 border-brand-primary">
          <h2 class="text-lg font-bold text-brand-primary tracking-tight">${section.title}</h2>
          <p class="text-sm text-slate-500 mt-1">${section.note}</p>
        </div>
        ${section.endpoints.map(renderEndpoint).join('')}
      </section>`;

  const htmlResponse = `
  <!DOCTYPE html>
  <html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>SieSika API Reference</title>
    <meta name="description" content="Live API reference and request sandbox for the SieSika MoMo micro-savings platform.">
    <link rel="icon" type="image/jpeg" href="${origin}/branding/app-icon.jpeg">
    <link rel="apple-touch-icon" href="${origin}/branding/app-icon.jpeg">
    <meta property="og:title" content="SieSika API Reference">
    <meta property="og:description" content="Live API reference and request sandbox for the SieSika MoMo micro-savings platform.">
    <meta property="og:image" content="${origin}/branding/logo.jpeg">
    <meta property="og:type" content="website">
    <meta name="twitter:card" content="summary_large_image">
    <script src="https://cdn.tailwindcss.com"></script>
    <script>
      tailwind.config = {
        theme: {
          extend: {
            colors: {
              brand: {
                primary: '#0F172A',
                accent: '#F59E0B',
                success: '#10B981',
                surface: '#F8FAFC'
              }
            }
          }
        }
      }
    </script>
    <style>
      @import url('https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500;600&display=swap');
      body { font-family: 'IBM Plex Sans', sans-serif; }
      code, pre { font-family: 'IBM Plex Mono', monospace; }
    </style>
  </head>
  <body class="bg-brand-surface text-brand-primary antialiased min-h-screen flex flex-col">
    <!-- Header -->
    <header class="bg-brand-primary text-white border-b-2 border-brand-accent">
      <div class="max-w-5xl mx-auto px-6 py-4 flex justify-between items-center">
        <div class="flex items-center gap-3">
          <img src="/branding/app-icon.jpeg" alt="SieSika" class="w-8 h-8 rounded-md">
          <span class="text-base font-semibold tracking-tight">SieSika</span>
          <span class="text-xs text-white/50 font-mono">by ArakNet Core</span>
        </div>
        <div class="flex items-baseline gap-4 text-xs font-mono text-white/60">
          <span class="capitalize">${process.env.NODE_ENV || 'development'}</span>
          <span>v1.0.0</span>
        </div>
      </div>
    </header>

    <!-- Title Block -->
    <div class="border-b border-slate-200 bg-white">
      <div class="max-w-5xl mx-auto px-6 py-10">
        <h1 class="text-3xl font-bold tracking-tight text-brand-primary">API Reference</h1>
        <p class="mt-2 text-sm text-slate-500 max-w-2xl">Sprints 01–05 — Foundation/Auth, Personal Susu/Payments, Syndicate Groups, Internal Transfers/Cron Payouts, and Platform Operations. All Sprint 01–05 endpoints are implemented; see <code class="text-xs bg-slate-100 px-1.5 py-0.5 rounded-sm">sprints/</code> for the full V1.1 roadmap.</p>
        <div class="mt-5 flex flex-wrap gap-x-8 gap-y-2 text-xs font-mono text-slate-500 border-t border-slate-100 pt-4">
          <span><span class="text-slate-400">Base URL</span> &nbsp; /api/v1</span>
          <span><span class="text-slate-400">Database</span> &nbsp; Neon PostgreSQL</span>
          <span><span class="text-slate-400">Auth</span> &nbsp; JWT Bearer + bcrypt</span>
          <span><span class="text-slate-400">SMS Gateway</span> &nbsp; Arkesel v2 (sandbox by default)</span>
        </div>

        <div class="mt-6 border border-slate-200 rounded-sm bg-slate-50 p-4 flex flex-wrap items-end gap-3">
          <div class="flex-1 min-w-[240px]">
            <label for="sandbox-token" class="block text-[10px] uppercase tracking-wider text-slate-400 mb-1">Sandbox Bearer Token</label>
            <input id="sandbox-token" type="text" placeholder="Paste a token, or run /auth/login below to capture one automatically" class="w-full bg-white border border-slate-300 rounded-sm px-3 py-2 text-xs font-mono text-brand-primary" />
          </div>
          <button id="sandbox-clear-token" type="button" class="text-[11px] font-bold uppercase tracking-wider text-slate-500 border border-slate-300 px-4 py-2 rounded-sm hover:bg-slate-100 transition-colors">Clear</button>
        </div>
        <p class="mt-2 text-[11px] text-slate-400">Requests sent from the Try it tabs below hit this server for real — registrations and approvals are not simulated.</p>
      </div>
    </div>

    <!-- Endpoint Reference -->
    <main class="max-w-5xl mx-auto px-6 py-10 flex-1 w-full">
      ${sections.map(renderSection).join('')}
    </main>

    <!-- Footer -->
    <footer class="border-t border-slate-200 bg-white">
      <div class="max-w-5xl mx-auto px-6 py-5 text-xs text-slate-400">
        SieSika by ArakNet Core &copy; ${new Date().getFullYear()}
      </div>
    </footer>

    <script>
      (function () {
        var TOKEN_KEY = 'siesika_sandbox_token';
        var tokenInput = document.getElementById('sandbox-token');
        var clearBtn = document.getElementById('sandbox-clear-token');

        function saveToken(value) {
          try { localStorage.setItem(TOKEN_KEY, value || ''); } catch (e) {}
        }

        if (tokenInput) {
          try {
            var saved = localStorage.getItem(TOKEN_KEY);
            if (saved) tokenInput.value = saved;
          } catch (e) {}

          tokenInput.addEventListener('input', function () {
            saveToken(tokenInput.value.trim());
          });
        }

        if (clearBtn && tokenInput) {
          clearBtn.addEventListener('click', function () {
            tokenInput.value = '';
            saveToken('');
          });
        }

        var activeTabClasses = ['text-brand-primary', 'border-brand-primary'];
        var inactiveTabClasses = ['text-slate-400', 'border-transparent'];

        document.querySelectorAll('[data-endpoint]').forEach(function (panel) {
          var tabs = panel.querySelectorAll('[data-tab]');
          var views = panel.querySelectorAll('[data-panel]');

          function activateTab(name) {
            tabs.forEach(function (t) {
              var isMatch = t.getAttribute('data-tab') === name;
              t.classList.remove.apply(t.classList, isMatch ? inactiveTabClasses : activeTabClasses);
              t.classList.add.apply(t.classList, isMatch ? activeTabClasses : inactiveTabClasses);
            });
            views.forEach(function (v) {
              v.classList.toggle('hidden', v.getAttribute('data-panel') !== name);
            });
          }

          tabs.forEach(function (tab) {
            tab.addEventListener('click', function () {
              activateTab(tab.getAttribute('data-tab'));
            });
          });

          var sendBtn = panel.querySelector('[data-role="send"]');
          if (!sendBtn) return;

          sendBtn.addEventListener('click', function () {
            var method = panel.getAttribute('data-method');
            var authLevel = panel.getAttribute('data-auth');
            var pathInput = panel.querySelector('[data-role="path"]');
            var bodyInput = panel.querySelector('[data-role="body"]');
            var responseOutput = panel.querySelector('[data-role="response-output"]');
            var path = pathInput ? pathInput.value.trim() : panel.getAttribute('data-path');

            var options = { method: method, headers: {} };

            if (bodyInput) {
              var raw = bodyInput.value.trim();
              if (raw) {
                try {
                  JSON.parse(raw);
                } catch (parseError) {
                  responseOutput.textContent = 'Invalid JSON in request body: ' + parseError.message;
                  responseOutput.classList.remove('text-slate-400', 'text-emerald-300');
                  responseOutput.classList.add('text-red-300');
                  activateTab('response');
                  return;
                }
                options.body = raw;
                options.headers['Content-Type'] = 'application/json';
              }
            }

            if ((authLevel === 'Bearer Token' || authLevel === 'Super Admin') && tokenInput && tokenInput.value.trim()) {
              options.headers['Authorization'] = 'Bearer ' + tokenInput.value.trim();
            }

            sendBtn.disabled = true;
            var originalLabel = sendBtn.textContent;
            sendBtn.textContent = 'Sending...';

            fetch('/api/v1' + path, options)
              .then(function (res) {
                return res.json().catch(function () { return {}; }).then(function (json) {
                  return { status: res.status, ok: res.ok, json: json };
                });
              })
              .then(function (result) {
                responseOutput.textContent = 'HTTP ' + result.status + '\\n\\n' + JSON.stringify(result.json, null, 2);
                responseOutput.classList.remove('text-slate-400', 'text-red-300', 'text-emerald-300');
                responseOutput.classList.add(result.ok ? 'text-emerald-300' : 'text-red-300');

                if (result.json && result.json.data && result.json.data.token && tokenInput) {
                  tokenInput.value = result.json.data.token;
                  saveToken(result.json.data.token);
                }
              })
              .catch(function (err) {
                responseOutput.textContent = 'Request failed: ' + err.message;
                responseOutput.classList.remove('text-slate-400', 'text-emerald-300');
                responseOutput.classList.add('text-red-300');
              })
              .finally(function () {
                sendBtn.disabled = false;
                sendBtn.textContent = originalLabel;
                activateTab('response');
              });
          });
        });
      })();
    </script>
  </body>
  </html>
  `;

  res.setHeader('Content-Type', 'text/html');
  res.status(200).send(htmlResponse);
});

// Mount Routes
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/users', userRoutes);
app.use('/api/v1/admin', adminRoutes);
app.use('/api/v1/vaults', vaultRoutes);
app.use('/api/v1/vaults/group', groupRoutes);
app.use('/api/v1/payments', paymentRoutes);
app.use('/api/v1/webhooks', webhookRoutes);
app.use('/api/v1/transactions', transactionRoutes);
app.use('/api/v1/transfers', transferRoutes);
app.use('/api/v1/cron', cronRoutes);

// Consistent JSON 404 for unmatched /api/v1/* paths, instead of Express's default HTML page.
app.use('/api/v1', (req, res) => {
  res.status(404).json({ success: false, message: 'Not found.' });
});

// Global error handler — last middleware, catches anything a route didn't handle itself
// (most notably express.json() rejecting malformed request bodies) and always responds
// with clean JSON instead of Express's default HTML error page, which in non-production
// includes a full stack trace.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, message: 'Malformed JSON in request body.' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, message: 'Request body too large.' });
  }
  req.log.error({ err }, 'Unhandled error');
  // request_id lets a user/support report "500, request_id: xyz" and it's directly
  // greppable in the structured logs — see middleware/requestLogger.js.
  return res.status(500).json({ success: false, message: 'Internal server error.', request_id: req.id });
});

module.exports = app;