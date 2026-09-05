-- Extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- Custom Types
CREATE TYPE platform_role AS ENUM ('user', 'super_admin', 'support_staff');
CREATE TYPE vault_type AS ENUM ('personal', 'group');
CREATE TYPE member_role AS ENUM ('owner', 'admin', 'member');
CREATE TYPE member_status AS ENUM ('pending', 'active', 'rejected', 'locked');
CREATE TYPE tx_type AS ENUM ('momo_deposit', 'momo_withdrawal', 'internal_transfer', 'final_payout');
CREATE TYPE tx_status AS ENUM ('pending', 'success', 'failed', 'awaiting_admin_approval');

-- 1. Users Table (Updated with OTP columns)
CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    full_name VARCHAR(100) NOT NULL,
    username VARCHAR(30) UNIQUE,
    email VARCHAR(255) UNIQUE,
    phone_number VARCHAR(15) UNIQUE NOT NULL,
    momo_network VARCHAR(20) NOT NULL, -- MTN, TELECEL, AIRTELTIGO (VODAFONE accepted as a legacy alias for TELECEL — see utils/validators.js)
    password_hash VARCHAR(255) NOT NULL,
    sys_role platform_role NOT NULL DEFAULT 'user',
    is_suspended BOOLEAN NOT NULL DEFAULT FALSE,
    is_approved BOOLEAN NOT NULL DEFAULT FALSE,
    is_rejected BOOLEAN NOT NULL DEFAULT FALSE,
    phone_verified BOOLEAN NOT NULL DEFAULT FALSE,
    email_verified BOOLEAN NOT NULL DEFAULT FALSE,
    token_version INTEGER NOT NULL DEFAULT 1,
    reset_otp VARCHAR(6),
    reset_otp_expires TIMESTAMP WITH TIME ZONE,
    registration_otp VARCHAR(6),
    registration_otp_expires TIMESTAMP WITH TIME ZONE,
    email_otp VARCHAR(6),
    email_otp_expires TIMESTAMP WITH TIME ZONE,
    withdrawal_otp VARCHAR(6),
    withdrawal_otp_expires TIMESTAMP WITH TIME ZONE,
    withdrawal_pending_amount NUMERIC(12, 2),
    pending_phone_number VARCHAR(15),
    phone_update_otp VARCHAR(6),
    phone_update_otp_expires TIMESTAMP WITH TIME ZONE,
    pending_email VARCHAR(255),
    email_update_otp VARCHAR(6),
    email_update_otp_expires TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- 2. Vaults Table (Personal & Group)
CREATE TABLE vaults (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    title VARCHAR(120) NOT NULL,
    v_type vault_type NOT NULL,
    maturity_date DATE,
    created_by UUID REFERENCES users(id) ON DELETE RESTRICT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- 3. Vault Members Table
CREATE TABLE vault_members (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    vault_id UUID REFERENCES vaults(id) ON DELETE CASCADE,
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    target_amount NUMERIC(12, 2) DEFAULT 0.00,
    contributed_amount NUMERIC(12, 2) DEFAULT 0.00,
    member_role member_role NOT NULL DEFAULT 'member',
    status member_status NOT NULL DEFAULT 'pending',
    joined_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(vault_id, user_id)
);

-- 4. Double-Entry Transactions Table
CREATE TABLE transactions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID REFERENCES users(id) ON DELETE RESTRICT,
    source_vault_id UUID REFERENCES vaults(id) ON DELETE SET NULL,
    destination_vault_id UUID REFERENCES vaults(id) ON DELETE SET NULL,
    amount NUMERIC(12, 2) NOT NULL,
    gateway_fee NUMERIC(12, 2) DEFAULT 0.00,
    tx_type tx_type NOT NULL,
    status tx_status NOT NULL DEFAULT 'pending',
    gateway_reference VARCHAR(100) UNIQUE,
    failure_reason TEXT,
    idempotency_key VARCHAR(100),
    -- Set only once Paystack actually accepts a transfer (returns a transfer_code) for a
    -- momo_withdrawal/final_payout. NULL + status='pending' means Paystack rejected the
    -- transfer outright (e.g. insufficient_balance) and nothing is in flight on their side —
    -- exactly the set the payout-retry cron targets. See controllers/cronController.js.
    gateway_transfer_code VARCHAR(100),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- Indexes for Fast Ledger Lookups
CREATE INDEX idx_vault_members_user ON vault_members(user_id);
CREATE INDEX idx_vault_members_vault ON vault_members(vault_id);
CREATE INDEX idx_transactions_user ON transactions(user_id);
CREATE INDEX idx_transactions_ref ON transactions(gateway_reference);

-- One personal vault per user (Sprint 02) — DB-level guard against a race
-- creating two personal vaults from concurrent duplicate requests.
CREATE UNIQUE INDEX idx_one_personal_vault_per_user ON vaults(created_by) WHERE v_type = 'personal';

-- Idempotency guard: a client-supplied Idempotency-Key header can only ever back one
-- transaction per user. NULL keys never collide with each other (partial index), so this
-- has no effect on requests that don't supply one.
CREATE UNIQUE INDEX idx_transactions_idempotency ON transactions(user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- One final_payout transaction per vault, ever — matches the intended design (a failed
-- maturity payout goes to manual reconciliation, never an automatic re-queue). DB-level guard
-- against two overlapping cron runs both queueing (and both debiting) the same vault's payout
-- before either commits — see cronController.reservePayout.
CREATE UNIQUE INDEX idx_one_final_payout_per_vault ON transactions(source_vault_id) WHERE tx_type = 'final_payout';

-- 5. Rate Limit Windows Table
-- Shared, DB-backed store for express-rate-limit — Vercel's serverless functions don't
-- share the default in-memory store across instances, so counters would reset per cold
-- start and the limit wouldn't actually be enforced platform-wide in production.
CREATE TABLE rate_limit_windows (
    rl_key VARCHAR(255) NOT NULL,
    window_start TIMESTAMP WITH TIME ZONE NOT NULL,
    hits INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (rl_key, window_start)
);
CREATE INDEX idx_rate_limit_windows_start ON rate_limit_windows(window_start);