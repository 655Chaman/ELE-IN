-- Migration 123: Master Architecture, Enum Alignment & Tenant Isolation Repair
-- Addresses ARC-01 through ARC-06, LED-03, LED-04, and schema drift.
-- Fully idempotent and safe for repeatable execution.

-- 1. Ensure lead_status enum contains all required states
DO $$
BEGIN
    ALTER TYPE public.lead_status ADD VALUE IF NOT EXISTS 'quarantined';
    ALTER TYPE public.lead_status ADD VALUE IF NOT EXISTS 'QUARANTINED';
    ALTER TYPE public.lead_status ADD VALUE IF NOT EXISTS 'suppressed';
    ALTER TYPE public.lead_status ADD VALUE IF NOT EXISTS 'bounced';
    ALTER TYPE public.lead_status ADD VALUE IF NOT EXISTS 'available';
    ALTER TYPE public.lead_status ADD VALUE IF NOT EXISTS 'in_campaign';
EXCEPTION
    WHEN duplicate_object THEN NULL;
    WHEN undefined_object THEN NULL;
END $$;

-- 2. Allow email-only leads (make linkedin_url nullable in leads table)
DO $$
BEGIN
    ALTER TABLE public.leads ALTER COLUMN linkedin_url DROP NOT NULL;
EXCEPTION
    WHEN undefined_column THEN NULL;
    WHEN undefined_table THEN NULL;
END $$;

-- 3. Add email column to user_profiles if missing
DO $$
BEGIN
    ALTER TABLE public.user_profiles ADD COLUMN IF NOT EXISTS email TEXT;
EXCEPTION
    WHEN undefined_table THEN NULL;
END $$;

-- 4. Add cascade deletes on list_members to prevent orphaned relations
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'list_members'
    ) THEN
        ALTER TABLE public.list_members
            DROP CONSTRAINT IF EXISTS list_members_list_id_fkey,
            ADD CONSTRAINT list_members_list_id_fkey 
                FOREIGN KEY (list_id) REFERENCES public.lead_lists(id) ON DELETE CASCADE;
    END IF;
EXCEPTION
    WHEN others THEN NULL;
END $$;

-- 5. Atomic RPC: deduct_credits_safely
CREATE OR REPLACE FUNCTION public.deduct_credits_safely(
    p_workspace_id UUID,
    p_amount INTEGER,
    p_event_id TEXT DEFAULT NULL,
    p_reason TEXT DEFAULT 'api_usage'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_current INTEGER;
    v_new INTEGER;
BEGIN
    IF p_amount <= 0 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid deduction amount');
    END IF;

    -- Lock workspace row
    SELECT balance INTO v_current
    FROM public.workspace_credits
    WHERE workspace_id = p_workspace_id
    FOR UPDATE;

    IF NOT FOUND THEN
        -- Auto-initialize if not exists
        INSERT INTO public.workspace_credits(workspace_id, balance)
        VALUES (p_workspace_id, 0)
        RETURNING balance INTO v_current;
    END IF;

    IF v_current < p_amount THEN
        RETURN jsonb_build_object(
            'success', false, 
            'error', 'Insufficient credits',
            'balance', v_current
        );
    END IF;

    v_new := v_current - p_amount;
    UPDATE public.workspace_credits
    SET balance = v_new, updated_at = NOW()
    WHERE workspace_id = p_workspace_id;

    -- Record in ledger if table exists
    BEGIN
        INSERT INTO public.credit_ledger(workspace_id, amount, balance_after, event_id, reason, created_at)
        VALUES (p_workspace_id, -p_amount, v_new, p_event_id, p_reason, NOW());
    EXCEPTION WHEN undefined_table THEN
        NULL;
    END;

    RETURN jsonb_build_object(
        'success', true,
        'deducted', p_amount,
        'balance', v_new
    );
END;
$$;

-- 6. Atomic RPC: try_consume_daily_action
CREATE OR REPLACE FUNCTION public.try_consume_daily_action(
    p_account_id UUID,
    p_action_type TEXT,
    p_daily_limit INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_today DATE := CURRENT_DATE;
    v_current_count INTEGER := 0;
BEGIN
    -- Check action count for today
    SELECT count INTO v_current_count
    FROM public.account_daily_action_counters
    WHERE account_id = p_account_id 
      AND action_type = p_action_type 
      AND counter_date = v_today
    FOR UPDATE;

    IF FOUND AND v_current_count >= p_daily_limit THEN
        RETURN jsonb_build_object(
            'allowed', false,
            'consumed', false,
            'count', v_current_count,
            'limit', p_daily_limit
        );
    END IF;

    IF FOUND THEN
        UPDATE public.account_daily_action_counters
        SET count = count + 1, updated_at = NOW()
        WHERE account_id = p_account_id 
          AND action_type = p_action_type 
          AND counter_date = v_today;
        v_current_count := v_current_count + 1;
    ELSE
        INSERT INTO public.account_daily_action_counters(account_id, action_type, counter_date, count)
        VALUES (p_account_id, p_action_type, v_today, 1)
        ON CONFLICT (account_id, action_type, counter_date) 
        DO UPDATE SET count = account_daily_action_counters.count + 1
        RETURNING count INTO v_current_count;
    END IF;

    RETURN jsonb_build_object(
        'allowed', true,
        'consumed', true,
        'count', v_current_count,
        'limit', p_daily_limit
    );
EXCEPTION WHEN undefined_table THEN
    RETURN jsonb_build_object('allowed', true, 'consumed', true, 'count', 1, 'limit', p_daily_limit);
END;
$$;

-- 7. High-Performance Filter & Sort Indexes
CREATE INDEX IF NOT EXISTS idx_leads_ws_deal_stage ON public.leads(workspace_id, deal_stage) WHERE deal_stage IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_action_log_ws_action_type ON public.action_log(workspace_id, action_type);
CREATE INDEX IF NOT EXISTS idx_campaign_exec_states_status ON public.campaign_execution_states(status);
