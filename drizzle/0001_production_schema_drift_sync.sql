-- ============================================================================
-- TAPCOIN Production Schema Drift Sync Migration (Idempotent, Forward-Only)
-- Target schema: public (Cloud SQL PostgreSQL 18)
-- Matches: src/db/schema.ts & cloud_sql_development_database
--
-- Objects created / synchronized:
--   1. public.users (6 anti-fraud & reward-restriction columns + 1 index)
--   2. public.coin_transactions (table + PK + FK + 3 indexes)
--   3. public.fraud_events (table + PK + FK ON DELETE CASCADE + 3 indexes)
--   4. public.tap_rate_windows (table + PK + FK ON DELETE CASCADE + 1 index)
--
-- Safety notes:
--   - Does NOT backfill or modify existing balances, total_earned, or reward_claims.
--   - Safe to re-run multiple times (100% idempotent).
--   - Uses lock_timeout / statement_timeout to fail fast rather than blocking traffic.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ----------------------------------------------------------------------------
-- 1. public.users — 6 anti-fraud & reward-restriction columns + index
-- ----------------------------------------------------------------------------
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS reward_restricted_until timestamptz,
  ADD COLUMN IF NOT EXISTS reward_restriction_reason text,
  ADD COLUMN IF NOT EXISTS fraud_review_status text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS fraud_reviewed_at timestamptz,
  ADD COLUMN IF NOT EXISTS fraud_reviewed_by text,
  ADD COLUMN IF NOT EXISTS fraud_detected_at timestamptz;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'users'
      AND column_name = 'fraud_review_status'
      AND (is_nullable = 'YES' OR column_default IS NULL)
  ) THEN
    UPDATE public.users
    SET fraud_review_status = 'none'
    WHERE fraud_review_status IS NULL;

    ALTER TABLE public.users
      ALTER COLUMN fraud_review_status SET DEFAULT 'none',
      ALTER COLUMN fraud_review_status SET NOT NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_users_fraud_review_status
  ON public.users USING btree (fraud_review_status);

-- ----------------------------------------------------------------------------
-- 2. public.coin_transactions — authoritative coin ledger table
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.coin_transactions (
  id text NOT NULL,
  user_id text NOT NULL,
  tx_type text NOT NULL,
  category text NOT NULL,
  amount integer NOT NULL,
  balance_after integer NOT NULL,
  description text NOT NULL,
  reason text NOT NULL DEFAULT ''::text,
  source_table text,
  source_id text,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT coin_transactions_pkey PRIMARY KEY (id)
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE connamespace = 'public'::regnamespace
      AND conname = 'coin_transactions_user_id_users_id_fk'
  ) THEN
    ALTER TABLE public.coin_transactions
      ADD CONSTRAINT coin_transactions_user_id_users_id_fk
      FOREIGN KEY (user_id) REFERENCES public.users(id);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_coin_transactions_user_idem
  ON public.coin_transactions USING btree (user_id, idempotency_key);

CREATE INDEX IF NOT EXISTS idx_coin_transactions_user_created
  ON public.coin_transactions USING btree (user_id, created_at);

CREATE INDEX IF NOT EXISTS idx_coin_transactions_user_type_cat
  ON public.coin_transactions USING btree (user_id, tx_type, category);

-- ----------------------------------------------------------------------------
-- 3. public.fraud_events — explainable anti-fraud signal ledger
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.fraud_events (
  id text NOT NULL,
  user_id text NOT NULL,
  signal_code text NOT NULL,
  category text NOT NULL,
  severity text NOT NULL,
  points integer NOT NULL DEFAULT 0,
  description text NOT NULL,
  evidence_json text NOT NULL DEFAULT '{}'::text,
  dedupe_key text NOT NULL,
  occurrence_count integer NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'open'::text,
  first_detected_at timestamptz NOT NULL DEFAULT now(),
  last_detected_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fraud_events_pkey PRIMARY KEY (id)
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE connamespace = 'public'::regnamespace
      AND conname = 'fraud_events_user_id_users_id_fk'
  ) THEN
    ALTER TABLE public.fraud_events
      ADD CONSTRAINT fraud_events_user_id_users_id_fk
      FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_fraud_events_user_dedupe
  ON public.fraud_events USING btree (user_id, dedupe_key);

CREATE INDEX IF NOT EXISTS idx_fraud_events_user_last
  ON public.fraud_events USING btree (user_id, last_detected_at);

CREATE INDEX IF NOT EXISTS idx_fraud_events_status_sev
  ON public.fraud_events USING btree (status, severity);

-- ----------------------------------------------------------------------------
-- 4. public.tap_rate_windows — PostgreSQL-backed tap sliding-window rate limiter
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.tap_rate_windows (
  user_id text NOT NULL,
  req_ts bigint[] NOT NULL DEFAULT '{}'::bigint[],
  accepted_ts bigint[] NOT NULL DEFAULT '{}'::bigint[],
  accepted_counts integer[] NOT NULL DEFAULT '{}'::integer[],
  invalid_ts bigint[] NOT NULL DEFAULT '{}'::bigint[],
  expires_at timestamptz NOT NULL,
  CONSTRAINT tap_rate_windows_pkey PRIMARY KEY (user_id)
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE connamespace = 'public'::regnamespace
      AND conname = 'tap_rate_windows_user_id_users_id_fk'
  ) THEN
    ALTER TABLE public.tap_rate_windows
      ADD CONSTRAINT tap_rate_windows_user_id_users_id_fk
      FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_tap_rate_windows_expires
  ON public.tap_rate_windows USING btree (expires_at);

COMMIT;
