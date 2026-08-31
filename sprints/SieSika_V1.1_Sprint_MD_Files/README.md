# SieSika by ArakNet Core — V1.1 Sprint Documentation

This folder contains the implementation sprint specifications derived from the SieSika V1.1 PRD.

## Sprint Order

1. `SPRINT_01_FOUNDATION_AUTH.md`
2. `SPRINT_02_PERSONAL_SUSU_PAYMENTS.md`
3. `SPRINT_03_SYNDICATES_GROUPS.md`
4. `SPRINT_04_INTERNAL_TRANSFERS_CRONS.md`
5. `SPRINT_05_ADMIN_OPERATIONS.md`

## Shared Product Context

**Project:** SieSika by ArakNet Core

**Core objective:** Secure MoMo-integrated micro-savings platform that digitizes traditional Susu collection and goal-based syndicates using a double-entry ledger.

**Frontend:** React.js SPA + Tailwind CSS on Vercel.

**Backend:** Node.js / Express as Vercel Serverless Functions under `/api/v1/*`.

**Database:** Neon Serverless PostgreSQL with `@neondatabase/serverless`.

**Payment rails:** Paystack / Hubtel Mobile Money API.

**SMS:** Arkesel v2 API for 6-character alphanumeric OTP.

## Brand Tokens

| Role | Concept | Hex | Tailwind |
|---|---|---|---|
| Primary | Deep Trust Navy | `#0F172A` | `bg-slate-900` |
| Secondary | Growth Green | `#10B981` | `bg-emerald-500` |
| Accent | Fintech Gold | `#F59E0B` | `text-amber-500` |
| Background | Off-White Slate | `#F8FAFC` | `bg-slate-50` |

## Financial Rules

- MoMo deposit gateway fee: **1.95%**, dynamically added to checkout.
- MoMo withdrawal/payout gateway fee: **GH₵1.00**, deducted from beneficiary payout.
- Personal → Group internal transfer: **0% gateway fee**, because it is an atomic PostgreSQL ledger transaction.

## V1.1 Scope

### In Scope
- Push-based MoMo deposits
- Personal Susu vaults
- Goal-based syndicates
- Admin-gated group membership
- Individual dynamic targets
- Zero-fee internal Personal → Group transfers
- Vercel Cron maturity payouts
- Password recovery
- Arkesel OTP
- Super Admin oversight and reconciliation

### Out of Scope
- Rotational week-by-week Susu payouts
- Automated recurring daily MoMo pull debits
- Micro-lending
- Automated credit scoring algorithms

## Implementation Principle

Treat the PRD as the source of truth. Do not add financial features, payment behavior, or business rules that are not specified without updating the PRD first.
