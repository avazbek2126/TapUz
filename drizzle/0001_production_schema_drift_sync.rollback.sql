-- ============================================================================
-- TAPCOIN Production Schema Drift Sync — Rollback Script (Idempotent)
-- Target schema: public (Cloud SQL PostgreSQL 18)
--
-- WARNING / PRE-ROLLBACK REQUIREMENTS:
--   1. Only run this rollback AFTER stopping or rolling back application revisions
--      that query coin_transactions, fraud_events, tap_rate_windows, or users
--      anti-fraud columns; otherwise app queries will fail with relation/column errors.
--   2. Take an on-demand Cloud SQL backup BEFORE running rollback if any rows were
--      written to coin_transactions, fraud_events, or tap_rate_windows post-migration.
--   3. Existing users, referrals, reward_claims, sponsor_channels, tasks, and
--      admin_audit_logs rows are NEVER deleted by this rollback.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ----------------------------------------------------------------------------
-- 1. Drop tap_rate_windows
-- ----------------------------------------------------------------------------
DROP INDEX IF EXISTS public.idx_tap_rate_windows_expires;
DROP TABLE IF EXISTS public.tap_rate_windows;

-- ----------------------------------------------------------------------------
-- 2. Drop fraud_events
-- ----------------------------------------------------------------------------
DROP INDEX IF EXISTS public.idx_fraud_events_status_sev;
DROP INDEX IF EXISTS public.idx_fraud_events_user_last;
DROP INDEX IF EXISTS public.uq_fraud_events_user_dedupe;
DROP TABLE IF EXISTS public.fraud_events;

-- ----------------------------------------------------------------------------
-- 3. Drop coin_transactions
-- ----------------------------------------------------------------------------
DROP INDEX IF EXISTS public.idx_coin_transactions_user_type_cat;
DROP INDEX IF EXISTS public.idx_coin_transactions_user_created;
DROP INDEX IF EXISTS public.uq_coin_transactions_user_idem;
DROP TABLE IF EXISTS public.coin_transactions;

-- ----------------------------------------------------------------------------
-- 4. Drop users anti-fraud index & 6 columns
-- ----------------------------------------------------------------------------
DROP INDEX IF EXISTS public.idx_users_fraud_review_status;

ALTER TABLE public.users
  DROP COLUMN IF EXISTS fraud_detected_at,
  DROP COLUMN IF EXISTS fraud_reviewed_by,
  DROP COLUMN IF EXISTS fraud_reviewed_at,
  DROP COLUMN IF EXISTS fraud_review_status,
  DROP COLUMN IF EXISTS reward_restriction_reason,
  DROP COLUMN IF EXISTS reward_restricted_until;

COMMIT;
