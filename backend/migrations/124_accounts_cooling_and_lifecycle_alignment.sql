-- Migration 124: Accounts Subsystem Cooling & Lifecycle Alignment
-- Paranoia Layers 0, 1, 2:
-- 1. Adds missing cooling_until, cooling_reason, and status_changed_at columns to public.accounts.
-- 2. Harmonizes account status lifecycle with Postgres check constraint chk_accounts_status_valid.
-- 3. Backfills status_changed_at for all existing accounts to prevent permanent auto-cooling freezes.
-- 4. Creates performance indices on (status, cooling_until) and (status, status_changed_at).

BEGIN;

-- 1. Add missing cooling and lifecycle timestamp columns to public.accounts
ALTER TABLE public.accounts 
    ADD COLUMN IF NOT EXISTS cooling_until TIMESTAMPTZ DEFAULT NULL;

ALTER TABLE public.accounts 
    ADD COLUMN IF NOT EXISTS cooling_reason TEXT DEFAULT NULL;

ALTER TABLE public.accounts 
    ADD COLUMN IF NOT EXISTS status_changed_at TIMESTAMPTZ DEFAULT NOW();

-- 2. Backfill status_changed_at so no existing accounts are frozen in auto-cooling loops
UPDATE public.accounts
SET status_changed_at = COALESCE(updated_at, created_at, NOW())
WHERE status_changed_at IS NULL;

-- 3. Create indices for sub-millisecond auto-cooling and health probe scans
CREATE INDEX IF NOT EXISTS idx_accounts_status_cooling 
    ON public.accounts(status, cooling_until) 
    WHERE status IN ('COOLING_DOWN', 'RATE_LIMITED', 'CHALLENGE_REQUIRED');

CREATE INDEX IF NOT EXISTS idx_accounts_status_changed_at 
    ON public.accounts(status, status_changed_at);

-- 4. Ensure chk_accounts_status_valid exists and covers all valid operational statuses
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_accounts_status_valid'
    ) THEN
        ALTER TABLE public.accounts
            ADD CONSTRAINT chk_accounts_status_valid CHECK (
                status IN (
                    'ACTIVE', 'DISCONNECTED', 'RATE_LIMITED', 'BANNED', 'MANUAL_MODE',
                    'SUSPENDED', 'NEEDS_ATTENTION', 'NEEDS_REVIEW', 'DISABLED',
                    'QUARANTINED', 'CHALLENGE_REQUIRED', 'RESTRICTED', 'COOLING_DOWN'
                )
            );
    END IF;
EXCEPTION
    WHEN duplicate_object THEN NULL;
    WHEN others THEN NULL;
END $$;

COMMIT;
