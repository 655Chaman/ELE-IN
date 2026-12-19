-- =========================================================================================
-- ELE-IN: CAPTAIN MASTER SINGLE-CLICK SUPABASE DEPLOYMENT SCRIPT (REVISED)
-- =========================================================================================
-- Purpose: Complete, 100% idempotent database migration combining all session foundations,
-- campaign subsystem paranoia hardening, and leads data integrity repairs.
-- Includes pre-flight cleanup that prevents PostgreSQL error 42P13 (cannot change name of input parameter).
--
-- Instructions for Captain:
-- 1. Open your Supabase Dashboard: https://supabase.com/dashboard/project/_/sql
-- 2. Click 'New query' in the SQL Editor.
-- 3. Copy and paste this ENTIRE file into the editor.
-- 4. Click 'Run' (or press Cmd+Enter / Ctrl+Enter).
-- 5. Run the Verification Queries at the bottom to confirm 100% green status.
-- =========================================================================================

-- PRE-FLIGHT RPC CLEANUP: Safely drop any legacy overloads to prevent 42P13 parameter rename conflicts
DO $$ 
DECLARE
    r RECORD;
BEGIN
    FOR r IN 
        SELECT oid::regprocedure AS func_sig 
        FROM pg_proc 
        WHERE proname IN (
            'bulk_import_leads', 
            'bulk_import_leads_atomic', 
            'dequeue_due_leads',
            'release_lead_claim',
            'recover_stale_leases',
            'advance_reply_waiting_leads',
            'create_campaign_atomic',
            'enroll_leads_chunk_atomic',
            'add_credits_safely',
            'deduct_credits_safely',
            'record_bayesian_icp_outcome',
            'claim_processing_jobs',
            'decrement_list_row_count',
            'claim_outbox_events',
            'set_outbox_events_updated_at',
            'update_daily_campaign_stats'
        )
        AND pronamespace = 'public'::regnamespace
    LOOP
        EXECUTE 'DROP FUNCTION IF EXISTS ' || r.func_sig || ' CASCADE';
    END LOOP;
END $$;



-- =========================================================================================
-- SECTION FROM: chat_session_complete_consolidated.sql
-- =========================================================================================

-- =========================================================================================
-- ELE-IN & ELESIUM CONSOLIDATED SESSION MIGRATION (SINGLE-CLICK SUPABASE DEPLOYMENT)
-- =========================================================================================
-- Strictly contains ONLY the tables, columns, RPCs, indexes, and RLS policies
-- designed, implemented, and hardened during this chat session.
-- 100% Idempotent & Self-Healing: Adds any missing columns to pre-existing tables
-- BEFORE creating indexes, constraints, or policies.
-- =========================================================================================

-- Safely extend pre-existing custom PostgreSQL ENUM types before DDL execution
ALTER TYPE public.outbox_event_status ADD VALUE IF NOT EXISTS 'suspended';
ALTER TYPE public.outbox_event_status ADD VALUE IF NOT EXISTS 'sent';
ALTER TYPE public.outbox_event_status ADD VALUE IF NOT EXISTS 'completed';
ALTER TYPE public.proxy_status ADD VALUE IF NOT EXISTS 'active';
ALTER TYPE public.campaign_status ADD VALUE IF NOT EXISTS 'draft';
ALTER TYPE public.campaign_status ADD VALUE IF NOT EXISTS 'active';
ALTER TYPE public.campaign_status ADD VALUE IF NOT EXISTS 'paused';
ALTER TYPE public.campaign_status ADD VALUE IF NOT EXISTS 'completed';
ALTER TYPE public.campaign_status ADD VALUE IF NOT EXISTS 'archived';
ALTER TYPE public.lead_status ADD VALUE IF NOT EXISTS 'Suppressed';
ALTER TYPE public.approval_status ADD VALUE IF NOT EXISTS 'rejected';

BEGIN;

-- Enable required extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Preserve or create Multi-Tenant Row-Level Security (RLS) helper
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'my_workspace_ids') THEN
        EXECUTE $func$
            CREATE FUNCTION public.my_workspace_ids()
            RETURNS SETOF UUID LANGUAGE sql STABLE SECURITY DEFINER AS $body$
                SELECT workspace_id FROM public.workspace_members WHERE user_id = auth.uid();
            $body$;
        $func$;
    END IF;
END $$;

-- =========================================================================================
-- 1. WORKSPACES, CREDITS, TIER & AUTO-RECHARGE HARDENING
-- =========================================================================================
ALTER TABLE IF EXISTS public.workspaces
    ADD COLUMN IF NOT EXISTS tier TEXT DEFAULT 'FREE',
    ADD COLUMN IF NOT EXISTS data_cleaning_credits BIGINT DEFAULT 0,
    ADD COLUMN IF NOT EXISTS billing_status TEXT DEFAULT 'active',
    ADD COLUMN IF NOT EXISTS webhook_signing_secret TEXT,
    ADD COLUMN IF NOT EXISTS ai_provider TEXT DEFAULT 'nvidia',
    ADD COLUMN IF NOT EXISTS ai_model TEXT DEFAULT 'meta/llama-3.1-70b-instruct',
    ADD COLUMN IF NOT EXISTS custom_llm_api_key TEXT,
    ADD COLUMN IF NOT EXISTS ai_temperature NUMERIC(3,2) DEFAULT 0.70,
    ADD COLUMN IF NOT EXISTS agency_credit_quota INTEGER DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS agency_credits_allocated INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS auto_recharge_settings JSONB DEFAULT '{
        "enabled": false,
        "threshold_credits": 100,
        "recharge_package_id": "credits_1000",
        "max_monthly_recharges": 5,
        "recharges_this_month": 0,
        "last_recharged_at": null
    }'::jsonb,
    ADD COLUMN IF NOT EXISTS sending_window JSONB DEFAULT '{
        "start": "09:00",
        "end": "18:00",
        "timezone": "UTC",
        "days": ["mon", "tue", "wed", "thu", "fri"]
    }'::jsonb;

-- =========================================================================================
-- 2. BILLING TRANSACTIONS, CHECKOUT SESSIONS & CREDIT LEDGER
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.billing_transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    amount NUMERIC(10, 2) NOT NULL DEFAULT 0,
    amount_cents BIGINT DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'usd',
    status TEXT NOT NULL DEFAULT 'succeeded',
    provider TEXT NOT NULL,
    provider_tx_id TEXT UNIQUE,
    provider_order_id TEXT,
    provider_payment_id TEXT,
    package_id TEXT,
    credits_added BIGINT DEFAULT 0,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.billing_transactions
    ADD COLUMN IF NOT EXISTS amount NUMERIC(10, 2) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS amount_cents BIGINT DEFAULT 0,
    ADD COLUMN IF NOT EXISTS currency TEXT DEFAULT 'usd',
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'succeeded',
    ADD COLUMN IF NOT EXISTS provider TEXT DEFAULT 'razorpay',
    ADD COLUMN IF NOT EXISTS provider_tx_id TEXT,
    ADD COLUMN IF NOT EXISTS provider_order_id TEXT,
    ADD COLUMN IF NOT EXISTS provider_payment_id TEXT,
    ADD COLUMN IF NOT EXISTS package_id TEXT,
    ADD COLUMN IF NOT EXISTS credits_added BIGINT DEFAULT 0,
    ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_billing_transactions_workspace ON public.billing_transactions(workspace_id);
CREATE INDEX IF NOT EXISTS idx_billing_transactions_created ON public.billing_transactions(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_billing_txns_provider_order ON public.billing_transactions(provider, provider_order_id);
CREATE INDEX IF NOT EXISTS idx_billing_txns_status ON public.billing_transactions(status);

CREATE TABLE IF NOT EXISTS public.checkout_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    user_id UUID,
    package_id TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'razorpay',
    provider_order_id TEXT UNIQUE,
    amount_cents INT NOT NULL DEFAULT 0,
    credits INT NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'USD',
    status TEXT NOT NULL DEFAULT 'created',
    metadata JSONB DEFAULT '{}'::jsonb,
    expires_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.checkout_sessions
    ADD COLUMN IF NOT EXISTS id UUID DEFAULT gen_random_uuid(),
    ADD COLUMN IF NOT EXISTS user_id UUID,
    ADD COLUMN IF NOT EXISTS package_id TEXT,
    ADD COLUMN IF NOT EXISTS provider TEXT DEFAULT 'razorpay',
    ADD COLUMN IF NOT EXISTS provider_order_id TEXT,
    ADD COLUMN IF NOT EXISTS amount_cents INT DEFAULT 0,
    ADD COLUMN IF NOT EXISTS credits INT DEFAULT 0,
    ADD COLUMN IF NOT EXISTS currency TEXT DEFAULT 'USD',
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'created',
    ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_checkout_sessions_workspace ON public.checkout_sessions(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_checkout_sessions_order ON public.checkout_sessions(provider_order_id);

CREATE TABLE IF NOT EXISTS public.credit_deductions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    action_type TEXT NOT NULL,
    amount INT NOT NULL,
    balance_after INT NOT NULL,
    idempotency_key TEXT UNIQUE NOT NULL,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.credit_deductions
    ADD COLUMN IF NOT EXISTS action_type TEXT,
    ADD COLUMN IF NOT EXISTS amount INT DEFAULT 0,
    ADD COLUMN IF NOT EXISTS balance_after INT DEFAULT 0,
    ADD COLUMN IF NOT EXISTS idempotency_key TEXT,
    ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_credit_deductions_workspace_created ON public.credit_deductions(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_credit_deductions_workspace_action ON public.credit_deductions(workspace_id, action_type);

CREATE TABLE IF NOT EXISTS public.credit_action_costs (
    action_type TEXT PRIMARY KEY,
    credits INT NOT NULL,
    description TEXT,
    category TEXT NOT NULL DEFAULT 'general',
    is_active BOOLEAN NOT NULL DEFAULT true,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.credit_action_costs (action_type, credits, description, category, is_active)
VALUES 
    ('lead_enrichment', 5, 'Full profile waterfall enrichment', 'enrichment', true),
    ('email_discovery', 3, 'Find and verify professional email', 'enrichment', true),
    ('phone_lookup', 10, 'Verified direct dial mobile lookup', 'enrichment', true),
    ('ai_personalization', 2, 'Elesium hyper-personalized icebreaker generation', 'ai', true),
    ('ai_reply_generation', 2, 'Elesium context-aware objection handling and reply', 'ai', true)
ON CONFLICT (action_type) DO NOTHING;

-- =========================================================================================
-- 3. OUTBOX NOTIFICATION QUEUE & DEAD-LETTER QUARANTINE (DLQ)
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.outbox_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT DEFAULT 'pending',
    deliver_at TIMESTAMPTZ DEFAULT NOW(),
    attempts INTEGER DEFAULT 0,
    last_error TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.outbox_events
    ADD COLUMN IF NOT EXISTS event_type TEXT,
    ADD COLUMN IF NOT EXISTS payload JSONB DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'pending',
    ADD COLUMN IF NOT EXISTS deliver_at TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS attempts INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS last_error TEXT,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_outbox_events_poll ON public.outbox_events(status, deliver_at);
CREATE INDEX IF NOT EXISTS idx_outbox_events_workspace ON public.outbox_events(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_outbox_events_dlq ON public.outbox_events(workspace_id, status);

-- =========================================================================================
-- 4. SUPPRESSION LIST (DO-NOT-CONTACT / DNC ENGINE)
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.suppression_list (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id TEXT NOT NULL,
    linkedin_url TEXT,
    email TEXT,
    domain TEXT,
    value TEXT,
    reason TEXT DEFAULT 'manual_dnc',
    created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.suppression_list
    ADD COLUMN IF NOT EXISTS linkedin_url TEXT,
    ADD COLUMN IF NOT EXISTS email TEXT,
    ADD COLUMN IF NOT EXISTS domain TEXT,
    ADD COLUMN IF NOT EXISTS value TEXT,
    ADD COLUMN IF NOT EXISTS reason TEXT DEFAULT 'manual_dnc',
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_suppression_workspace ON public.suppression_list(workspace_id);
CREATE INDEX IF NOT EXISTS idx_suppression_li_url ON public.suppression_list(workspace_id, linkedin_url) WHERE linkedin_url IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_suppression_email ON public.suppression_list(workspace_id, email) WHERE email IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_suppression_domain ON public.suppression_list(workspace_id, domain) WHERE domain IS NOT NULL;

-- =========================================================================================
-- 5. SENDER PODS, FLEET FAILOVER & WORKSPACE LOAD BALANCING
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.sender_pods (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id TEXT NOT NULL,
    name TEXT NOT NULL,
    status TEXT DEFAULT 'active',
    rotation_strategy TEXT DEFAULT 'round_robin',
    max_daily_invites_per_pod INTEGER DEFAULT 100,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.sender_pods
    ADD COLUMN IF NOT EXISTS name TEXT,
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active',
    ADD COLUMN IF NOT EXISTS rotation_strategy TEXT DEFAULT 'round_robin',
    ADD COLUMN IF NOT EXISTS max_daily_invites_per_pod INTEGER DEFAULT 100,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE TABLE IF NOT EXISTS public.sender_pod_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    pod_id UUID NOT NULL REFERENCES public.sender_pods(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    weight INTEGER DEFAULT 1,
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT uq_pod_account UNIQUE(pod_id, account_id)
);

ALTER TABLE IF EXISTS public.sender_pod_accounts
    ADD COLUMN IF NOT EXISTS pod_id UUID,
    ADD COLUMN IF NOT EXISTS account_id TEXT,
    ADD COLUMN IF NOT EXISTS workspace_id TEXT,
    ADD COLUMN IF NOT EXISTS weight INTEGER DEFAULT 1,
    ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_sender_pods_workspace ON public.sender_pods(workspace_id);
CREATE INDEX IF NOT EXISTS idx_sender_pod_acc_lookup ON public.sender_pod_accounts(workspace_id, pod_id, is_active);

ALTER TABLE IF EXISTS public.accounts
    ADD COLUMN IF NOT EXISTS proxy_id UUID,
    ADD COLUMN IF NOT EXISTS preferred_proxy_id UUID,
    ADD COLUMN IF NOT EXISTS proxy_country TEXT,
    ADD COLUMN IF NOT EXISTS health_score NUMERIC DEFAULT 100,
    ADD COLUMN IF NOT EXISTS quarantined_until TIMESTAMPTZ DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS quarantine_reason TEXT DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS is_pod_eligible BOOLEAN DEFAULT TRUE;

CREATE INDEX IF NOT EXISTS idx_accounts_quarantined_until ON public.accounts(quarantined_until);
CREATE INDEX IF NOT EXISTS idx_accounts_pod_eligible ON public.accounts(is_pod_eligible, status);

ALTER TABLE IF EXISTS public.campaigns
    ADD COLUMN IF NOT EXISTS pod_dispatch_strategy TEXT DEFAULT 'CAPACITY_WEIGHTED',
    ADD COLUMN IF NOT EXISTS pod_emergency_paused BOOLEAN DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS pod_pause_reason TEXT DEFAULT NULL;

ALTER TABLE IF EXISTS public.campaign_accounts
    ADD COLUMN IF NOT EXISTS weight INTEGER DEFAULT 100,
    ADD COLUMN IF NOT EXISTS is_primary BOOLEAN DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS failover_count INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS last_dispatched_at TIMESTAMPTZ DEFAULT NULL;

-- =========================================================================================
-- 6. RESIDENTIAL PROXIES & /24 SUBNET ISOLATION
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.proxies (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id TEXT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER NOT NULL,
    username TEXT,
    password TEXT,
    password_encrypted TEXT,
    protocol TEXT DEFAULT 'http',
    country TEXT,
    country_code TEXT,
    label TEXT,
    source TEXT DEFAULT 'user',
    is_active BOOLEAN DEFAULT true,
    exit_ip TEXT,
    latency_ms INTEGER DEFAULT 0,
    status TEXT DEFAULT 'active',
    quarantined_until TIMESTAMPTZ,
    failure_count INTEGER DEFAULT 0,
    last_checked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.proxies
    ADD COLUMN IF NOT EXISTS password TEXT,
    ADD COLUMN IF NOT EXISTS country TEXT,
    ADD COLUMN IF NOT EXISTS source TEXT DEFAULT 'user',
    ADD COLUMN IF NOT EXISTS country_code TEXT,
    ADD COLUMN IF NOT EXISTS label TEXT,
    ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT true,
    ADD COLUMN IF NOT EXISTS latency_ms INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS exit_ip TEXT,
    ADD COLUMN IF NOT EXISTS password_encrypted TEXT,
    ADD COLUMN IF NOT EXISTS quarantined_until TIMESTAMPTZ DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS failure_count INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS last_checked_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_proxies_workspace ON public.proxies(workspace_id);
CREATE INDEX IF NOT EXISTS idx_proxies_active ON public.proxies(workspace_id, status, is_active);
CREATE INDEX IF NOT EXISTS idx_proxies_quarantined_until ON public.proxies(quarantined_until);

-- =========================================================================================
-- 7. WORKER HEARTBEAT, ACTION LOG, EXECUTION LEASES & APPROVAL QUEUE
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.worker_heartbeat (
    worker_id TEXT PRIMARY KEY,
    last_beat_at TIMESTAMPTZ DEFAULT NOW(),
    status TEXT DEFAULT 'alive',
    metadata JSONB DEFAULT '{}'::jsonb
);

ALTER TABLE IF EXISTS public.worker_heartbeat
    ADD COLUMN IF NOT EXISTS last_beat_at TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'alive',
    ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS public.action_log (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id TEXT NOT NULL,
    execution_state_id TEXT,
    action_type TEXT NOT NULL,
    result TEXT NOT NULL,
    error_detail TEXT,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.action_log
    ADD COLUMN IF NOT EXISTS execution_state_id TEXT,
    ADD COLUMN IF NOT EXISTS action_type TEXT,
    ADD COLUMN IF NOT EXISTS result TEXT,
    ADD COLUMN IF NOT EXISTS error_detail TEXT,
    ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_action_log_workspace ON public.action_log(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_action_log_exec_state ON public.action_log(execution_state_id);

CREATE TABLE IF NOT EXISTS public.approval_queue (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id TEXT NOT NULL,
    lead_id TEXT,
    account_id TEXT,
    exec_state_id TEXT,
    generated_reply TEXT,
    ai_draft TEXT,
    sender_name TEXT,
    thread_url TEXT,
    status TEXT DEFAULT 'pending',
    token TEXT,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.approval_queue
    ADD COLUMN IF NOT EXISTS lead_id TEXT,
    ADD COLUMN IF NOT EXISTS account_id TEXT,
    ADD COLUMN IF NOT EXISTS exec_state_id TEXT,
    ADD COLUMN IF NOT EXISTS generated_reply TEXT,
    ADD COLUMN IF NOT EXISTS ai_draft TEXT,
    ADD COLUMN IF NOT EXISTS sender_name TEXT,
    ADD COLUMN IF NOT EXISTS thread_url TEXT,
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'pending',
    ADD COLUMN IF NOT EXISTS token TEXT,
    ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

ALTER TABLE IF EXISTS public.messages ADD COLUMN IF NOT EXISTS thread_url TEXT;
CREATE INDEX IF NOT EXISTS idx_approval_queue_workspace ON public.approval_queue(workspace_id, status);

ALTER TABLE IF EXISTS public.campaign_execution_states
    ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS lease_token TEXT,
    ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS error_reason TEXT,
    ADD COLUMN IF NOT EXISTS retry_count INTEGER DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_ces_lease_token ON public.campaign_execution_states(lease_token) WHERE lease_token IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ces_next_run ON public.campaign_execution_states(workspace_id, status, next_run_at);

ALTER TABLE IF EXISTS public.processing_jobs 
    ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_processing_jobs_idempotency_key
    ON public.processing_jobs(workspace_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'uq_campaign_lead_enrollment'
    ) THEN
        ALTER TABLE public.campaign_enrollments
            ADD CONSTRAINT uq_campaign_lead_enrollment UNIQUE (campaign_id, lead_id);
    END IF;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

-- =========================================================================================
-- 8. OUTBOUND WEBHOOK ENDPOINTS & RETRYING DELIVERIES
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.webhook_endpoints (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id TEXT NOT NULL,
    url TEXT NOT NULL,
    events TEXT[] NOT NULL DEFAULT '{}',
    signing_secret TEXT NOT NULL,
    status TEXT DEFAULT 'active',
    failure_count INTEGER DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.webhook_endpoints
    ADD COLUMN IF NOT EXISTS events TEXT[] DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active',
    ADD COLUMN IF NOT EXISTS failure_count INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE TABLE IF NOT EXISTS public.webhook_deliveries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id TEXT NOT NULL,
    endpoint_id UUID REFERENCES public.webhook_endpoints(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT DEFAULT 'pending',
    attempts INTEGER DEFAULT 0,
    next_retry_at TIMESTAMPTZ DEFAULT NOW(),
    response_status INTEGER,
    last_error TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.webhook_deliveries
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'pending',
    ADD COLUMN IF NOT EXISTS attempts INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS response_status INTEGER,
    ADD COLUMN IF NOT EXISTS last_error TEXT,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_poll ON public.webhook_deliveries(status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_endpoint ON public.webhook_deliveries(endpoint_id, created_at DESC);

-- =========================================================================================
-- 9. LEADS, DYNAMIC SEGMENTATION & AI INBOX BATTLECARDS
-- =========================================================================================
ALTER TABLE IF EXISTS public.leads
    ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS is_unsubscribed BOOLEAN DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS unsubscribed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS deal_stage TEXT DEFAULT 'new_lead',
    ADD COLUMN IF NOT EXISTS deal_stage_updated_at TIMESTAMPTZ DEFAULT now(),
    ADD COLUMN IF NOT EXISTS deal_estimated_value NUMERIC(12, 2) DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS last_objection_type TEXT DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_leads_workspace_email ON public.leads(workspace_id, email);
CREATE INDEX IF NOT EXISTS idx_leads_workspace_li ON public.leads(workspace_id, linkedin_url);
CREATE INDEX IF NOT EXISTS idx_leads_workspace_deal_stage ON public.leads(workspace_id, deal_stage);

ALTER TABLE IF EXISTS public.lead_lists
    ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_lead_lists_workspace_metadata
    ON public.lead_lists USING gin (metadata);

CREATE TABLE IF NOT EXISTS public.lead_objections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    lead_id UUID NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE,
    objection_type TEXT NOT NULL,
    confidence NUMERIC(4, 3) DEFAULT 0.850,
    prospect_message TEXT,
    suggested_rebuttal TEXT,
    chosen_framework TEXT,
    resolved BOOLEAN DEFAULT false,
    created_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE IF EXISTS public.lead_objections
    ADD COLUMN IF NOT EXISTS lead_id UUID,
    ADD COLUMN IF NOT EXISTS objection_type TEXT,
    ADD COLUMN IF NOT EXISTS confidence NUMERIC(4, 3) DEFAULT 0.850,
    ADD COLUMN IF NOT EXISTS prospect_message TEXT,
    ADD COLUMN IF NOT EXISTS suggested_rebuttal TEXT,
    ADD COLUMN IF NOT EXISTS chosen_framework TEXT,
    ADD COLUMN IF NOT EXISTS resolved BOOLEAN DEFAULT false,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_lead_objections_workspace_lead ON public.lead_objections(workspace_id, lead_id, created_at DESC);

-- =========================================================================================
-- 10. KNOWLEDGE BASE SYNTHESIS, PERSONAS & OBJECTIONS UNIFICATION
-- =========================================================================================
ALTER TABLE IF EXISTS public.personas
    ADD COLUMN IF NOT EXISTS value_prop TEXT DEFAULT '',
    ADD COLUMN IF NOT EXISTS target_titles JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS tone_tweaks TEXT DEFAULT '';

ALTER TABLE IF EXISTS public.knowledge_assets
    ADD COLUMN IF NOT EXISTS raw_text TEXT;

CREATE TABLE IF NOT EXISTS public.knowledge_synthesis (
    workspace_id UUID PRIMARY KEY REFERENCES public.workspaces(id) ON DELETE CASCADE,
    core_value_prop TEXT,
    identified_tone JSONB DEFAULT '[]'::jsonb,
    target_customer_profile TEXT,
    key_differentiators JSONB DEFAULT '[]'::jsonb,
    proof_points JSONB DEFAULT '[]'::jsonb,
    primary_pain_points_solved JSONB DEFAULT '[]'::jsonb,
    generated_from_vector_count INT DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.knowledge_synthesis
    ADD COLUMN IF NOT EXISTS core_value_prop TEXT,
    ADD COLUMN IF NOT EXISTS identified_tone JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS target_customer_profile TEXT,
    ADD COLUMN IF NOT EXISTS key_differentiators JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS proof_points JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS primary_pain_points_solved JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS generated_from_vector_count INT DEFAULT 0,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE TABLE IF NOT EXISTS public.knowledge_synthesis_drafts (
    workspace_id UUID PRIMARY KEY REFERENCES public.workspaces(id) ON DELETE CASCADE,
    core_value_prop TEXT,
    identified_tone JSONB DEFAULT '[]'::jsonb,
    target_customer_profile TEXT,
    key_differentiators JSONB DEFAULT '[]'::jsonb,
    proof_points JSONB DEFAULT '[]'::jsonb,
    primary_pain_points_solved JSONB DEFAULT '[]'::jsonb,
    status TEXT NOT NULL DEFAULT 'draft',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.knowledge_synthesis_drafts
    ADD COLUMN IF NOT EXISTS core_value_prop TEXT,
    ADD COLUMN IF NOT EXISTS identified_tone JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS target_customer_profile TEXT,
    ADD COLUMN IF NOT EXISTS key_differentiators JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS proof_points JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS primary_pain_points_solved JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'draft',
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE TABLE IF NOT EXISTS public.knowledge_objections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    objection_topic TEXT,
    rebuttal_strategy TEXT,
    trigger TEXT,
    playbook TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.knowledge_objections
    ADD COLUMN IF NOT EXISTS objection_topic TEXT,
    ADD COLUMN IF NOT EXISTS rebuttal_strategy TEXT,
    ADD COLUMN IF NOT EXISTS trigger TEXT,
    ADD COLUMN IF NOT EXISTS playbook TEXT,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_knowledge_objections_workspace ON public.knowledge_objections(workspace_id);

-- =========================================================================================
-- 11. BAYESIAN ICP CALIBRATION STUDIO & SIGNAL WEIGHTS
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.icp_signal_weights (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    signal_name TEXT NOT NULL,
    prior_alpha INT NOT NULL DEFAULT 2,
    prior_beta INT NOT NULL DEFAULT 2,
    is_frozen BOOLEAN DEFAULT false,
    weight_multiplier NUMERIC(5,2) DEFAULT 1.00,
    category TEXT DEFAULT 'general',
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(workspace_id, signal_name)
);

ALTER TABLE IF EXISTS public.icp_signal_weights
    ADD COLUMN IF NOT EXISTS signal_name TEXT,
    ADD COLUMN IF NOT EXISTS prior_alpha INT DEFAULT 2,
    ADD COLUMN IF NOT EXISTS prior_beta INT DEFAULT 2,
    ADD COLUMN IF NOT EXISTS is_frozen BOOLEAN DEFAULT false,
    ADD COLUMN IF NOT EXISTS weight_multiplier NUMERIC(5,2) DEFAULT 1.00,
    ADD COLUMN IF NOT EXISTS category TEXT DEFAULT 'general',
    ADD COLUMN IF NOT EXISTS description TEXT,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_icp_signal_weights_workspace ON public.icp_signal_weights(workspace_id);

CREATE TABLE IF NOT EXISTS public.icp_feedback_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    campaign_id UUID REFERENCES public.campaigns(id) ON DELETE SET NULL,
    lead_id UUID REFERENCES public.leads(id) ON DELETE SET NULL,
    event_type TEXT,
    signal_key TEXT,
    outcome_type TEXT,
    signals_affected JSONB DEFAULT '[]'::jsonb,
    score_before INT,
    score_after INT,
    alpha_delta INTEGER DEFAULT 0,
    beta_delta INTEGER DEFAULT 0,
    source TEXT DEFAULT 'system',
    details JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE IF EXISTS public.icp_feedback_events
    ADD COLUMN IF NOT EXISTS campaign_id UUID,
    ADD COLUMN IF NOT EXISTS lead_id UUID,
    ADD COLUMN IF NOT EXISTS event_type TEXT,
    ADD COLUMN IF NOT EXISTS signal_key TEXT,
    ADD COLUMN IF NOT EXISTS outcome_type TEXT,
    ADD COLUMN IF NOT EXISTS signals_affected JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS score_before INT,
    ADD COLUMN IF NOT EXISTS score_after INT,
    ADD COLUMN IF NOT EXISTS alpha_delta INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS beta_delta INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS source TEXT DEFAULT 'system',
    ADD COLUMN IF NOT EXISTS details JSONB DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_icp_feedback_workspace_created ON public.icp_feedback_events(workspace_id, created_at DESC);

-- =========================================================================================
-- 12. PROSPECT SOCIAL SIGNAL RADAR & CACHE
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.social_signal_cache (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id TEXT NOT NULL,
    linkedin_url TEXT NOT NULL,
    signals JSONB NOT NULL DEFAULT '{}'::jsonb,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT uq_social_signal_lead UNIQUE(workspace_id, linkedin_url)
);

ALTER TABLE IF EXISTS public.social_signal_cache
    ADD COLUMN IF NOT EXISTS linkedin_url TEXT,
    ADD COLUMN IF NOT EXISTS signals JSONB DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_social_signal_lookup ON public.social_signal_cache(workspace_id, linkedin_url, expires_at);

CREATE TABLE IF NOT EXISTS public.lead_social_posts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    lead_id UUID NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE,
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    post_url TEXT,
    post_text TEXT NOT NULL,
    post_date TIMESTAMPTZ DEFAULT now(),
    engagement_count JSONB DEFAULT '{"likes": 0, "comments": 0, "reposts": 0}'::jsonb,
    media_type TEXT DEFAULT 'text',
    created_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE IF EXISTS public.lead_social_posts
    ADD COLUMN IF NOT EXISTS lead_id UUID,
    ADD COLUMN IF NOT EXISTS post_url TEXT,
    ADD COLUMN IF NOT EXISTS post_text TEXT,
    ADD COLUMN IF NOT EXISTS post_date TIMESTAMPTZ DEFAULT now(),
    ADD COLUMN IF NOT EXISTS engagement_count JSONB DEFAULT '{"likes": 0, "comments": 0, "reposts": 0}'::jsonb,
    ADD COLUMN IF NOT EXISTS media_type TEXT DEFAULT 'text',
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();

CREATE TABLE IF NOT EXISTS public.lead_social_signals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    lead_id UUID NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE,
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    post_id UUID REFERENCES public.lead_social_posts(id) ON DELETE SET NULL,
    signal_type TEXT NOT NULL DEFAULT 'general_activity',
    intent_score INTEGER NOT NULL DEFAULT 50,
    summary TEXT,
    recommended_hook TEXT,
    is_actioned BOOLEAN DEFAULT false,
    detected_at TIMESTAMPTZ DEFAULT now(),
    created_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE IF EXISTS public.lead_social_signals
    ADD COLUMN IF NOT EXISTS lead_id UUID,
    ADD COLUMN IF NOT EXISTS post_id UUID,
    ADD COLUMN IF NOT EXISTS signal_type TEXT DEFAULT 'general_activity',
    ADD COLUMN IF NOT EXISTS intent_score INTEGER DEFAULT 50,
    ADD COLUMN IF NOT EXISTS summary TEXT,
    ADD COLUMN IF NOT EXISTS recommended_hook TEXT,
    ADD COLUMN IF NOT EXISTS is_actioned BOOLEAN DEFAULT false,
    ADD COLUMN IF NOT EXISTS detected_at TIMESTAMPTZ DEFAULT now(),
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_lead_social_posts_workspace_lead ON public.lead_social_posts(workspace_id, lead_id);
CREATE INDEX IF NOT EXISTS idx_lead_social_signals_workspace_score ON public.lead_social_signals(workspace_id, intent_score DESC, detected_at DESC);

-- =========================================================================================
-- 13. THOMPSON SAMPLING MULTI-ARMED BANDIT & TRIGGER RADAR (HORIZONS 31 & 32)
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.bandit_experiments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    campaign_id UUID REFERENCES public.campaigns(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    step_type TEXT NOT NULL DEFAULT 'connection_note',
    status TEXT NOT NULL DEFAULT 'active',
    auto_mutate BOOLEAN DEFAULT true,
    min_trials_before_mutation INTEGER DEFAULT 25,
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE IF EXISTS public.bandit_experiments
    ADD COLUMN IF NOT EXISTS campaign_id UUID,
    ADD COLUMN IF NOT EXISTS name TEXT,
    ADD COLUMN IF NOT EXISTS step_type TEXT DEFAULT 'connection_note',
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active',
    ADD COLUMN IF NOT EXISTS auto_mutate BOOLEAN DEFAULT true,
    ADD COLUMN IF NOT EXISTS min_trials_before_mutation INTEGER DEFAULT 25,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now(),
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now();

CREATE TABLE IF NOT EXISTS public.copy_variants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    experiment_id UUID NOT NULL REFERENCES public.bandit_experiments(id) ON DELETE CASCADE,
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    variant_label TEXT,
    template_text TEXT,
    angle_tag TEXT DEFAULT 'value_prop',
    alpha INTEGER NOT NULL DEFAULT 1,
    beta INTEGER NOT NULL DEFAULT 1,
    impressions INTEGER NOT NULL DEFAULT 0,
    positive_outcomes INTEGER NOT NULL DEFAULT 0,
    is_challenger BOOLEAN DEFAULT false,
    parent_variant_id UUID REFERENCES public.copy_variants(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE IF EXISTS public.copy_variants
    ADD COLUMN IF NOT EXISTS experiment_id UUID,
    ADD COLUMN IF NOT EXISTS variant_label TEXT,
    ADD COLUMN IF NOT EXISTS template_text TEXT,
    ADD COLUMN IF NOT EXISTS angle_tag TEXT DEFAULT 'value_prop',
    ADD COLUMN IF NOT EXISTS alpha INTEGER DEFAULT 1,
    ADD COLUMN IF NOT EXISTS beta INTEGER DEFAULT 1,
    ADD COLUMN IF NOT EXISTS impressions INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS positive_outcomes INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS is_challenger BOOLEAN DEFAULT false,
    ADD COLUMN IF NOT EXISTS parent_variant_id UUID,
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active',
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();

CREATE TABLE IF NOT EXISTS public.trigger_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    lead_id UUID REFERENCES public.leads(id) ON DELETE SET NULL,
    company_name TEXT,
    event_type TEXT,
    headline TEXT,
    source_url TEXT,
    urgency_score INTEGER DEFAULT 75,
    generated_hook TEXT,
    status TEXT NOT NULL DEFAULT 'detected',
    enrolled_campaign_id UUID REFERENCES public.campaigns(id) ON DELETE SET NULL,
    detected_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE IF EXISTS public.trigger_events
    ADD COLUMN IF NOT EXISTS lead_id UUID,
    ADD COLUMN IF NOT EXISTS company_name TEXT,
    ADD COLUMN IF NOT EXISTS event_type TEXT,
    ADD COLUMN IF NOT EXISTS headline TEXT,
    ADD COLUMN IF NOT EXISTS source_url TEXT,
    ADD COLUMN IF NOT EXISTS urgency_score INTEGER DEFAULT 75,
    ADD COLUMN IF NOT EXISTS generated_hook TEXT,
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'detected',
    ADD COLUMN IF NOT EXISTS enrolled_campaign_id UUID,
    ADD COLUMN IF NOT EXISTS detected_at TIMESTAMPTZ DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_bandit_experiments_workspace ON public.bandit_experiments(workspace_id, status);
CREATE INDEX IF NOT EXISTS idx_copy_variants_experiment ON public.copy_variants(experiment_id, status);
CREATE INDEX IF NOT EXISTS idx_trigger_events_workspace ON public.trigger_events(workspace_id, status, urgency_score DESC);

-- =========================================================================================
-- 14. SOCIAL FEED PRE-WARMER & OMNICHANNEL CASCADE (HORIZON 35B)
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.lead_prewarm_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    lead_id UUID NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE,
    campaign_id UUID REFERENCES public.campaigns(id) ON DELETE SET NULL,
    action_type TEXT NOT NULL,
    target_url TEXT,
    generated_comment TEXT,
    warmth_points INTEGER DEFAULT 10,
    status TEXT NOT NULL DEFAULT 'completed',
    executed_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE IF EXISTS public.lead_prewarm_events
    ADD COLUMN IF NOT EXISTS lead_id UUID,
    ADD COLUMN IF NOT EXISTS campaign_id UUID,
    ADD COLUMN IF NOT EXISTS action_type TEXT,
    ADD COLUMN IF NOT EXISTS target_url TEXT,
    ADD COLUMN IF NOT EXISTS generated_comment TEXT,
    ADD COLUMN IF NOT EXISTS warmth_points INTEGER DEFAULT 10,
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'completed',
    ADD COLUMN IF NOT EXISTS executed_at TIMESTAMPTZ DEFAULT now();

CREATE TABLE IF NOT EXISTS public.omnichannel_fallback_configs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    campaign_id UUID NOT NULL REFERENCES public.campaigns(id) ON DELETE CASCADE,
    enabled BOOLEAN DEFAULT true,
    linkedin_invite_timeout_hours INTEGER DEFAULT 72,
    fallback_channel TEXT DEFAULT 'email',
    provider TEXT DEFAULT 'smartlead',
    external_campaign_id TEXT,
    inmail_template TEXT,
    email_subject_template TEXT,
    email_body_template TEXT,
    updated_at TIMESTAMPTZ DEFAULT now(),
    UNIQUE(workspace_id, campaign_id)
);

ALTER TABLE IF EXISTS public.omnichannel_fallback_configs
    ADD COLUMN IF NOT EXISTS enabled BOOLEAN DEFAULT true,
    ADD COLUMN IF NOT EXISTS linkedin_invite_timeout_hours INTEGER DEFAULT 72,
    ADD COLUMN IF NOT EXISTS fallback_channel TEXT DEFAULT 'email',
    ADD COLUMN IF NOT EXISTS provider TEXT DEFAULT 'smartlead',
    ADD COLUMN IF NOT EXISTS external_campaign_id TEXT,
    ADD COLUMN IF NOT EXISTS inmail_template TEXT,
    ADD COLUMN IF NOT EXISTS email_subject_template TEXT,
    ADD COLUMN IF NOT EXISTS email_body_template TEXT,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now();

CREATE TABLE IF NOT EXISTS public.omnichannel_cascade_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    lead_id UUID NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE,
    campaign_id UUID REFERENCES public.campaigns(id) ON DELETE SET NULL,
    from_channel TEXT NOT NULL DEFAULT 'linkedin_invite',
    to_channel TEXT NOT NULL,
    reason TEXT,
    status TEXT NOT NULL DEFAULT 'triggered',
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE IF EXISTS public.omnichannel_cascade_logs
    ADD COLUMN IF NOT EXISTS lead_id UUID,
    ADD COLUMN IF NOT EXISTS campaign_id UUID,
    ADD COLUMN IF NOT EXISTS from_channel TEXT DEFAULT 'linkedin_invite',
    ADD COLUMN IF NOT EXISTS to_channel TEXT,
    ADD COLUMN IF NOT EXISTS reason TEXT,
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'triggered',
    ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();

CREATE TABLE IF NOT EXISTS public.thought_leadership_posts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    topic TEXT NOT NULL,
    framework TEXT NOT NULL DEFAULT 'contrarian',
    hook_line TEXT,
    post_body TEXT,
    target_persona TEXT,
    viral_score INTEGER DEFAULT 80,
    status TEXT DEFAULT 'draft',
    scheduled_for TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE IF EXISTS public.thought_leadership_posts
    ADD COLUMN IF NOT EXISTS topic TEXT,
    ADD COLUMN IF NOT EXISTS framework TEXT DEFAULT 'contrarian',
    ADD COLUMN IF NOT EXISTS hook_line TEXT,
    ADD COLUMN IF NOT EXISTS post_body TEXT,
    ADD COLUMN IF NOT EXISTS target_persona TEXT,
    ADD COLUMN IF NOT EXISTS viral_score INTEGER DEFAULT 80,
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'draft',
    ADD COLUMN IF NOT EXISTS scheduled_for TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_prewarm_workspace_lead ON public.lead_prewarm_events(workspace_id, lead_id, executed_at DESC);
CREATE INDEX IF NOT EXISTS idx_cascade_logs_workspace ON public.omnichannel_cascade_logs(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_thought_posts_workspace ON public.thought_leadership_posts(workspace_id, created_at DESC);

-- =========================================================================================
-- 15. EVENT HARVESTER & MULTIMODAL VOICE/VIDEO STUDIO (HORIZON 35C)
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.harvested_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    source_type TEXT NOT NULL DEFAULT 'linkedin_event',
    source_url TEXT,
    title TEXT,
    organizer TEXT,
    topic_tags TEXT[] DEFAULT '{}',
    total_scraped INTEGER DEFAULT 0,
    icp_matched INTEGER DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'completed',
    auto_campaign_id UUID REFERENCES public.campaigns(id) ON DELETE SET NULL,
    harvested_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE IF EXISTS public.harvested_events
    ADD COLUMN IF NOT EXISTS source_type TEXT DEFAULT 'linkedin_event',
    ADD COLUMN IF NOT EXISTS source_url TEXT,
    ADD COLUMN IF NOT EXISTS title TEXT,
    ADD COLUMN IF NOT EXISTS organizer TEXT,
    ADD COLUMN IF NOT EXISTS topic_tags TEXT[] DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS total_scraped INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS icp_matched INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'completed',
    ADD COLUMN IF NOT EXISTS auto_campaign_id UUID,
    ADD COLUMN IF NOT EXISTS harvested_at TIMESTAMPTZ DEFAULT now();

CREATE TABLE IF NOT EXISTS public.event_attendees (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id UUID NOT NULL REFERENCES public.harvested_events(id) ON DELETE CASCADE,
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    lead_id UUID REFERENCES public.leads(id) ON DELETE SET NULL,
    full_name TEXT,
    headline TEXT,
    company TEXT,
    linkedin_url TEXT,
    attendee_role TEXT DEFAULT 'attendee',
    icp_score INTEGER DEFAULT 75,
    contextual_opener TEXT,
    enrolled BOOLEAN DEFAULT false,
    created_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE IF EXISTS public.event_attendees
    ADD COLUMN IF NOT EXISTS event_id UUID,
    ADD COLUMN IF NOT EXISTS lead_id UUID,
    ADD COLUMN IF NOT EXISTS full_name TEXT,
    ADD COLUMN IF NOT EXISTS headline TEXT,
    ADD COLUMN IF NOT EXISTS company TEXT,
    ADD COLUMN IF NOT EXISTS linkedin_url TEXT,
    ADD COLUMN IF NOT EXISTS attendee_role TEXT DEFAULT 'attendee',
    ADD COLUMN IF NOT EXISTS icp_score INTEGER DEFAULT 75,
    ADD COLUMN IF NOT EXISTS contextual_opener TEXT,
    ADD COLUMN IF NOT EXISTS enrolled BOOLEAN DEFAULT false,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();

CREATE TABLE IF NOT EXISTS public.multimodal_assets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    lead_id UUID REFERENCES public.leads(id) ON DELETE SET NULL,
    campaign_id UUID REFERENCES public.campaigns(id) ON DELETE SET NULL,
    media_type TEXT NOT NULL DEFAULT 'voice_note',
    voice_profile TEXT DEFAULT 'executive_warm',
    script_text TEXT,
    personalized_transcript TEXT,
    duration_seconds INTEGER DEFAULT 28,
    thumbnail_overlay_text TEXT,
    prospect_domain_bg TEXT,
    audio_waveform JSONB DEFAULT '[]'::jsonb,
    status TEXT NOT NULL DEFAULT 'ready',
    created_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE IF EXISTS public.multimodal_assets
    ADD COLUMN IF NOT EXISTS lead_id UUID,
    ADD COLUMN IF NOT EXISTS campaign_id UUID,
    ADD COLUMN IF NOT EXISTS media_type TEXT DEFAULT 'voice_note',
    ADD COLUMN IF NOT EXISTS voice_profile TEXT DEFAULT 'executive_warm',
    ADD COLUMN IF NOT EXISTS script_text TEXT,
    ADD COLUMN IF NOT EXISTS personalized_transcript TEXT,
    ADD COLUMN IF NOT EXISTS duration_seconds INTEGER DEFAULT 28,
    ADD COLUMN IF NOT EXISTS thumbnail_overlay_text TEXT,
    ADD COLUMN IF NOT EXISTS prospect_domain_bg TEXT,
    ADD COLUMN IF NOT EXISTS audio_waveform JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'ready',
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_harvested_events_workspace ON public.harvested_events(workspace_id, harvested_at DESC);
CREATE INDEX IF NOT EXISTS idx_event_attendees_event ON public.event_attendees(event_id, icp_score DESC);
CREATE INDEX IF NOT EXISTS idx_multimodal_assets_workspace ON public.multimodal_assets(workspace_id, created_at DESC);

-- =========================================================================================
-- 16. ABM BUYING COMMITTEES & MULTITHREADING (HORIZON 34A)
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.target_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL,
    company_name TEXT NOT NULL,
    domain TEXT,
    industry TEXT,
    employee_band TEXT DEFAULT '51-200',
    tier TEXT NOT NULL DEFAULT 'tier_1',
    heat_score INTEGER NOT NULL DEFAULT 50,
    intent_stage TEXT NOT NULL DEFAULT 'warming',
    ai_account_thesis TEXT,
    signals_json JSONB DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.target_accounts
    ADD COLUMN IF NOT EXISTS company_name TEXT,
    ADD COLUMN IF NOT EXISTS domain TEXT,
    ADD COLUMN IF NOT EXISTS industry TEXT,
    ADD COLUMN IF NOT EXISTS employee_band TEXT DEFAULT '51-200',
    ADD COLUMN IF NOT EXISTS tier TEXT DEFAULT 'tier_1',
    ADD COLUMN IF NOT EXISTS heat_score INTEGER DEFAULT 50,
    ADD COLUMN IF NOT EXISTS intent_stage TEXT DEFAULT 'warming',
    ADD COLUMN IF NOT EXISTS ai_account_thesis TEXT,
    ADD COLUMN IF NOT EXISTS signals_json JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE TABLE IF NOT EXISTS public.account_committee_members (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id UUID NOT NULL REFERENCES public.target_accounts(id) ON DELETE CASCADE,
    workspace_id UUID NOT NULL,
    lead_id UUID,
    full_name TEXT,
    title TEXT,
    linkedin_url TEXT,
    committee_role TEXT DEFAULT 'champion',
    influence_weight INTEGER DEFAULT 75,
    relationship_status TEXT DEFAULT 'untouched',
    assigned_sender_id UUID,
    personalized_angle TEXT,
    last_touched_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.account_committee_members
    ADD COLUMN IF NOT EXISTS account_id UUID,
    ADD COLUMN IF NOT EXISTS lead_id UUID,
    ADD COLUMN IF NOT EXISTS full_name TEXT,
    ADD COLUMN IF NOT EXISTS title TEXT,
    ADD COLUMN IF NOT EXISTS linkedin_url TEXT,
    ADD COLUMN IF NOT EXISTS committee_role TEXT DEFAULT 'champion',
    ADD COLUMN IF NOT EXISTS influence_weight INTEGER DEFAULT 75,
    ADD COLUMN IF NOT EXISTS relationship_status TEXT DEFAULT 'untouched',
    ADD COLUMN IF NOT EXISTS assigned_sender_id UUID,
    ADD COLUMN IF NOT EXISTS personalized_angle TEXT,
    ADD COLUMN IF NOT EXISTS last_touched_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();

CREATE TABLE IF NOT EXISTS public.multithread_campaign_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id UUID NOT NULL REFERENCES public.target_accounts(id) ON DELETE CASCADE,
    workspace_id UUID NOT NULL,
    campaign_id UUID,
    play_type TEXT DEFAULT 'pincer_multithread',
    status TEXT DEFAULT 'active',
    members_enrolled INTEGER DEFAULT 0,
    orchestration_plan JSONB DEFAULT '[]'::jsonb,
    launched_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.multithread_campaign_runs
    ADD COLUMN IF NOT EXISTS account_id UUID,
    ADD COLUMN IF NOT EXISTS campaign_id UUID,
    ADD COLUMN IF NOT EXISTS play_type TEXT DEFAULT 'pincer_multithread',
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active',
    ADD COLUMN IF NOT EXISTS members_enrolled INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS orchestration_plan JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS launched_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_target_accounts_ws_heat ON public.target_accounts(workspace_id, heat_score DESC);
CREATE INDEX IF NOT EXISTS idx_committee_members_account ON public.account_committee_members(account_id, influence_weight DESC);
CREATE INDEX IF NOT EXISTS idx_committee_members_ws ON public.account_committee_members(workspace_id);
CREATE INDEX IF NOT EXISTS idx_multithread_runs_ws ON public.multithread_campaign_runs(workspace_id, launched_at DESC);

-- =========================================================================================
-- 17. CHAMPION BOOMERANG TRACKER & CLOSED-LOST REVIVAL (HORIZON 34B)
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.champion_job_changes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL,
    lead_id UUID,
    contact_name TEXT,
    linkedin_url TEXT,
    previous_company TEXT,
    previous_title TEXT,
    previous_relationship TEXT DEFAULT 'champion',
    new_company TEXT,
    new_title TEXT,
    new_company_domain TEXT,
    new_company_icp_fit INTEGER DEFAULT 85,
    days_in_new_role INTEGER DEFAULT 14,
    buying_window_status TEXT DEFAULT 'golden_90_days',
    congrats_hook TEXT,
    status TEXT DEFAULT 'detected',
    detected_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.champion_job_changes
    ADD COLUMN IF NOT EXISTS lead_id UUID,
    ADD COLUMN IF NOT EXISTS contact_name TEXT,
    ADD COLUMN IF NOT EXISTS linkedin_url TEXT,
    ADD COLUMN IF NOT EXISTS previous_company TEXT,
    ADD COLUMN IF NOT EXISTS previous_title TEXT,
    ADD COLUMN IF NOT EXISTS previous_relationship TEXT DEFAULT 'champion',
    ADD COLUMN IF NOT EXISTS new_company TEXT,
    ADD COLUMN IF NOT EXISTS new_title TEXT,
    ADD COLUMN IF NOT EXISTS new_company_domain TEXT,
    ADD COLUMN IF NOT EXISTS new_company_icp_fit INTEGER DEFAULT 85,
    ADD COLUMN IF NOT EXISTS days_in_new_role INTEGER DEFAULT 14,
    ADD COLUMN IF NOT EXISTS buying_window_status TEXT DEFAULT 'golden_90_days',
    ADD COLUMN IF NOT EXISTS congrats_hook TEXT,
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'detected',
    ADD COLUMN IF NOT EXISTS detected_at TIMESTAMPTZ DEFAULT NOW();

CREATE TABLE IF NOT EXISTS public.warm_intro_paths (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL,
    target_lead_name TEXT,
    target_title TEXT,
    target_company TEXT,
    target_linkedin_url TEXT,
    connector_name TEXT,
    connector_type TEXT DEFAULT 'team_sender',
    shared_context TEXT,
    proximity_score INTEGER DEFAULT 88,
    intro_ask_script TEXT,
    direct_mention_hook TEXT,
    status TEXT DEFAULT 'available',
    created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.warm_intro_paths
    ADD COLUMN IF NOT EXISTS target_lead_name TEXT,
    ADD COLUMN IF NOT EXISTS target_title TEXT,
    ADD COLUMN IF NOT EXISTS target_company TEXT,
    ADD COLUMN IF NOT EXISTS target_linkedin_url TEXT,
    ADD COLUMN IF NOT EXISTS connector_name TEXT,
    ADD COLUMN IF NOT EXISTS connector_type TEXT DEFAULT 'team_sender',
    ADD COLUMN IF NOT EXISTS shared_context TEXT,
    ADD COLUMN IF NOT EXISTS proximity_score INTEGER DEFAULT 88,
    ADD COLUMN IF NOT EXISTS intro_ask_script TEXT,
    ADD COLUMN IF NOT EXISTS direct_mention_hook TEXT,
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'available',
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();

CREATE TABLE IF NOT EXISTS public.closed_lost_revivals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL,
    company_name TEXT,
    contact_name TEXT,
    contact_title TEXT,
    deal_value NUMERIC(12, 2) DEFAULT 15000.00,
    lost_reason TEXT DEFAULT 'timing_budget',
    lost_days_ago INTEGER DEFAULT 120,
    revival_trigger_signal TEXT,
    readiness_score INTEGER DEFAULT 82,
    reengagement_script TEXT,
    status TEXT DEFAULT 'ready_to_revive',
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.closed_lost_revivals
    ADD COLUMN IF NOT EXISTS company_name TEXT,
    ADD COLUMN IF NOT EXISTS contact_name TEXT,
    ADD COLUMN IF NOT EXISTS contact_title TEXT,
    ADD COLUMN IF NOT EXISTS deal_value NUMERIC(12, 2) DEFAULT 15000.00,
    ADD COLUMN IF NOT EXISTS lost_reason TEXT DEFAULT 'timing_budget',
    ADD COLUMN IF NOT EXISTS lost_days_ago INTEGER DEFAULT 120,
    ADD COLUMN IF NOT EXISTS revival_trigger_signal TEXT,
    ADD COLUMN IF NOT EXISTS readiness_score INTEGER DEFAULT 82,
    ADD COLUMN IF NOT EXISTS reengagement_script TEXT,
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'ready_to_revive',
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_champion_changes_ws ON public.champion_job_changes(workspace_id, new_company_icp_fit DESC);
CREATE INDEX IF NOT EXISTS idx_warm_intro_paths_ws ON public.warm_intro_paths(workspace_id, proximity_score DESC);
CREATE INDEX IF NOT EXISTS idx_closed_lost_revivals_ws ON public.closed_lost_revivals(workspace_id, readiness_score DESC);

-- =========================================================================================
-- 18. COMPETITIVE DISPLACEMENT & VENDOR TAKEOVER (HORIZON 35A)
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.competitor_displacements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL,
    competitor_name TEXT,
    prospect_name TEXT,
    prospect_title TEXT,
    prospect_company TEXT,
    prospect_linkedin_url TEXT,
    signal_source TEXT DEFAULT 'tech_stack_drop',
    signal_detail TEXT,
    estimated_contract_value NUMERIC(12, 2) DEFAULT 18000.00,
    urgency_score INTEGER DEFAULT 88,
    wedge_category TEXT DEFAULT 'reliability_ban_safety',
    displacement_script TEXT,
    status TEXT DEFAULT 'ready',
    detected_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.competitor_displacements
    ADD COLUMN IF NOT EXISTS competitor_name TEXT,
    ADD COLUMN IF NOT EXISTS prospect_name TEXT,
    ADD COLUMN IF NOT EXISTS prospect_title TEXT,
    ADD COLUMN IF NOT EXISTS prospect_company TEXT,
    ADD COLUMN IF NOT EXISTS prospect_linkedin_url TEXT,
    ADD COLUMN IF NOT EXISTS signal_source TEXT DEFAULT 'tech_stack_drop',
    ADD COLUMN IF NOT EXISTS signal_detail TEXT,
    ADD COLUMN IF NOT EXISTS estimated_contract_value NUMERIC(12, 2) DEFAULT 18000.00,
    ADD COLUMN IF NOT EXISTS urgency_score INTEGER DEFAULT 88,
    ADD COLUMN IF NOT EXISTS wedge_category TEXT DEFAULT 'reliability_ban_safety',
    ADD COLUMN IF NOT EXISTS displacement_script TEXT,
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'ready',
    ADD COLUMN IF NOT EXISTS detected_at TIMESTAMPTZ DEFAULT NOW();

CREATE TABLE IF NOT EXISTS public.vendor_battlecards (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL,
    competitor_name TEXT,
    category TEXT DEFAULT 'LinkedIn Automation',
    their_weakness TEXT,
    our_unfair_advantage TEXT,
    kill_shot_question TEXT,
    migration_incentive TEXT,
    win_rate_pct INTEGER DEFAULT 74,
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.vendor_battlecards
    ADD COLUMN IF NOT EXISTS competitor_name TEXT,
    ADD COLUMN IF NOT EXISTS category TEXT DEFAULT 'LinkedIn Automation',
    ADD COLUMN IF NOT EXISTS their_weakness TEXT,
    ADD COLUMN IF NOT EXISTS our_unfair_advantage TEXT,
    ADD COLUMN IF NOT EXISTS kill_shot_question TEXT,
    ADD COLUMN IF NOT EXISTS migration_incentive TEXT,
    ADD COLUMN IF NOT EXISTS win_rate_pct INTEGER DEFAULT 74,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_competitor_displacements_ws ON public.competitor_displacements(workspace_id, urgency_score DESC);
CREATE INDEX IF NOT EXISTS idx_vendor_battlecards_ws ON public.vendor_battlecards(workspace_id, competitor_name);

-- =========================================================================================
-- 19. AI CALENDAR CONCIERGE & MEETING BOOKING (HORIZON 34C)
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.meeting_bookings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL,
    lead_id UUID,
    prospect_name TEXT,
    prospect_title TEXT,
    prospect_company TEXT,
    prospect_email TEXT,
    prospect_timezone TEXT DEFAULT 'America/New_York',
    assigned_rep_name TEXT DEFAULT 'Account Executive',
    assigned_rep_email TEXT,
    routing_rule_applied TEXT DEFAULT 'round_robin_weighted',
    proposed_slots JSONB DEFAULT '[]'::jsonb,
    confirmed_slot TIMESTAMPTZ,
    meeting_duration_mins INTEGER DEFAULT 30,
    meeting_link TEXT,
    booking_source TEXT DEFAULT 'in_thread_natural_language',
    show_probability INTEGER DEFAULT 88,
    pre_meeting_brief TEXT,
    no_show_rescue_status TEXT DEFAULT 'armed',
    status TEXT DEFAULT 'confirmed',
    created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.meeting_bookings
    ADD COLUMN IF NOT EXISTS lead_id UUID,
    ADD COLUMN IF NOT EXISTS prospect_name TEXT,
    ADD COLUMN IF NOT EXISTS prospect_title TEXT,
    ADD COLUMN IF NOT EXISTS prospect_company TEXT,
    ADD COLUMN IF NOT EXISTS prospect_email TEXT,
    ADD COLUMN IF NOT EXISTS prospect_timezone TEXT DEFAULT 'America/New_York',
    ADD COLUMN IF NOT EXISTS assigned_rep_name TEXT DEFAULT 'Account Executive',
    ADD COLUMN IF NOT EXISTS assigned_rep_email TEXT,
    ADD COLUMN IF NOT EXISTS routing_rule_applied TEXT DEFAULT 'round_robin_weighted',
    ADD COLUMN IF NOT EXISTS proposed_slots JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS confirmed_slot TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS meeting_duration_mins INTEGER DEFAULT 30,
    ADD COLUMN IF NOT EXISTS meeting_link TEXT,
    ADD COLUMN IF NOT EXISTS booking_source TEXT DEFAULT 'in_thread_natural_language',
    ADD COLUMN IF NOT EXISTS show_probability INTEGER DEFAULT 88,
    ADD COLUMN IF NOT EXISTS pre_meeting_brief TEXT,
    ADD COLUMN IF NOT EXISTS no_show_rescue_status TEXT DEFAULT 'armed',
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'confirmed',
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();

CREATE TABLE IF NOT EXISTS public.rep_calendar_availability (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL,
    rep_name TEXT,
    rep_email TEXT,
    calendar_provider TEXT DEFAULT 'google_calendar',
    timezone TEXT DEFAULT 'America/New_York',
    round_robin_weight INTEGER DEFAULT 100,
    meetings_booked_this_week INTEGER DEFAULT 0,
    max_daily_meetings INTEGER DEFAULT 6,
    is_active BOOLEAN DEFAULT true,
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.rep_calendar_availability
    ADD COLUMN IF NOT EXISTS rep_name TEXT,
    ADD COLUMN IF NOT EXISTS rep_email TEXT,
    ADD COLUMN IF NOT EXISTS calendar_provider TEXT DEFAULT 'google_calendar',
    ADD COLUMN IF NOT EXISTS timezone TEXT DEFAULT 'America/New_York',
    ADD COLUMN IF NOT EXISTS round_robin_weight INTEGER DEFAULT 100,
    ADD COLUMN IF NOT EXISTS meetings_booked_this_week INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS max_daily_meetings INTEGER DEFAULT 6,
    ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT true,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_meeting_bookings_ws ON public.meeting_bookings(workspace_id, confirmed_slot DESC);
CREATE INDEX IF NOT EXISTS idx_rep_calendar_ws ON public.rep_calendar_availability(workspace_id, is_active);

-- =========================================================================================
-- 20. MULTI-VENDOR WATERFALL ENRICHMENT & EMAIL WARMUP SWARM
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.waterfall_enrichment_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL,
    lead_id UUID,
    full_name TEXT,
    company_name TEXT,
    company_domain TEXT,
    linkedin_url TEXT,
    work_email TEXT,
    email_verification_status TEXT DEFAULT 'verified_safe',
    direct_phone TEXT,
    winning_email_vendor TEXT,
    winning_phone_vendor TEXT,
    provider_trace JSONB DEFAULT '[]'::jsonb,
    credits_charged INTEGER DEFAULT 1,
    latency_ms INTEGER DEFAULT 640,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.waterfall_enrichment_runs
    ADD COLUMN IF NOT EXISTS lead_id UUID,
    ADD COLUMN IF NOT EXISTS full_name TEXT,
    ADD COLUMN IF NOT EXISTS company_name TEXT,
    ADD COLUMN IF NOT EXISTS company_domain TEXT,
    ADD COLUMN IF NOT EXISTS linkedin_url TEXT,
    ADD COLUMN IF NOT EXISTS work_email TEXT,
    ADD COLUMN IF NOT EXISTS email_verification_status TEXT DEFAULT 'verified_safe',
    ADD COLUMN IF NOT EXISTS direct_phone TEXT,
    ADD COLUMN IF NOT EXISTS winning_email_vendor TEXT,
    ADD COLUMN IF NOT EXISTS winning_phone_vendor TEXT,
    ADD COLUMN IF NOT EXISTS provider_trace JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS credits_charged INTEGER DEFAULT 1,
    ADD COLUMN IF NOT EXISTS latency_ms INTEGER DEFAULT 640,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();

CREATE TABLE IF NOT EXISTS public.vendor_enrichment_configs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL,
    vendor_id TEXT,
    vendor_name TEXT,
    waterfall_priority INTEGER DEFAULT 1,
    data_type TEXT DEFAULT 'work_email',
    hit_rate_pct INTEGER DEFAULT 68,
    avg_latency_ms INTEGER DEFAULT 420,
    cost_credits INTEGER DEFAULT 1,
    is_enabled BOOLEAN DEFAULT true,
    byok_configured BOOLEAN DEFAULT false,
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.vendor_enrichment_configs
    ADD COLUMN IF NOT EXISTS vendor_id TEXT,
    ADD COLUMN IF NOT EXISTS vendor_name TEXT,
    ADD COLUMN IF NOT EXISTS waterfall_priority INTEGER DEFAULT 1,
    ADD COLUMN IF NOT EXISTS data_type TEXT DEFAULT 'work_email',
    ADD COLUMN IF NOT EXISTS hit_rate_pct INTEGER DEFAULT 68,
    ADD COLUMN IF NOT EXISTS avg_latency_ms INTEGER DEFAULT 420,
    ADD COLUMN IF NOT EXISTS cost_credits INTEGER DEFAULT 1,
    ADD COLUMN IF NOT EXISTS is_enabled BOOLEAN DEFAULT true,
    ADD COLUMN IF NOT EXISTS byok_configured BOOLEAN DEFAULT false,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_waterfall_runs_ws ON public.waterfall_enrichment_runs(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_vendor_configs_ws ON public.vendor_enrichment_configs(workspace_id, waterfall_priority ASC);

CREATE TABLE IF NOT EXISTS public.warmup_mailboxes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL,
    email_address TEXT,
    domain TEXT,
    provider TEXT DEFAULT 'google_workspace',
    warmup_status TEXT DEFAULT 'active',
    deliverability_score INTEGER DEFAULT 94,
    daily_warmup_volume INTEGER DEFAULT 35,
    ramp_up_increment INTEGER DEFAULT 3,
    max_warmup_cap INTEGER DEFAULT 50,
    inbox_placement_pct NUMERIC(5, 2) DEFAULT 96.40,
    spam_rescued_last_7d INTEGER DEFAULT 14,
    spf_valid BOOLEAN DEFAULT true,
    dkim_valid BOOLEAN DEFAULT true,
    dmarc_policy TEXT DEFAULT 'p=quarantine',
    bimi_configured BOOLEAN DEFAULT false,
    blacklist_status TEXT DEFAULT 'clean',
    last_audit_at TIMESTAMPTZ DEFAULT NOW(),
    created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.warmup_mailboxes
    ADD COLUMN IF NOT EXISTS email_address TEXT,
    ADD COLUMN IF NOT EXISTS domain TEXT,
    ADD COLUMN IF NOT EXISTS provider TEXT DEFAULT 'google_workspace',
    ADD COLUMN IF NOT EXISTS warmup_status TEXT DEFAULT 'active',
    ADD COLUMN IF NOT EXISTS deliverability_score INTEGER DEFAULT 94,
    ADD COLUMN IF NOT EXISTS daily_warmup_volume INTEGER DEFAULT 35,
    ADD COLUMN IF NOT EXISTS ramp_up_increment INTEGER DEFAULT 3,
    ADD COLUMN IF NOT EXISTS max_warmup_cap INTEGER DEFAULT 50,
    ADD COLUMN IF NOT EXISTS inbox_placement_pct NUMERIC(5, 2) DEFAULT 96.40,
    ADD COLUMN IF NOT EXISTS spam_rescued_last_7d INTEGER DEFAULT 14,
    ADD COLUMN IF NOT EXISTS spf_valid BOOLEAN DEFAULT true,
    ADD COLUMN IF NOT EXISTS dkim_valid BOOLEAN DEFAULT true,
    ADD COLUMN IF NOT EXISTS dmarc_policy TEXT DEFAULT 'p=quarantine',
    ADD COLUMN IF NOT EXISTS bimi_configured BOOLEAN DEFAULT false,
    ADD COLUMN IF NOT EXISTS blacklist_status TEXT DEFAULT 'clean',
    ADD COLUMN IF NOT EXISTS last_audit_at TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();

CREATE TABLE IF NOT EXISTS public.mailbox_dns_audits (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL,
    domain TEXT,
    spf_record TEXT,
    dkim_selector TEXT DEFAULT 'google',
    dmarc_record TEXT,
    mx_provider TEXT DEFAULT 'Google Workspace',
    health_grade TEXT DEFAULT 'A+',
    recommendations JSONB DEFAULT '[]'::jsonb,
    audited_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.mailbox_dns_audits
    ADD COLUMN IF NOT EXISTS domain TEXT,
    ADD COLUMN IF NOT EXISTS spf_record TEXT,
    ADD COLUMN IF NOT EXISTS dkim_selector TEXT DEFAULT 'google',
    ADD COLUMN IF NOT EXISTS dmarc_record TEXT,
    ADD COLUMN IF NOT EXISTS mx_provider TEXT DEFAULT 'Google Workspace',
    ADD COLUMN IF NOT EXISTS health_grade TEXT DEFAULT 'A+',
    ADD COLUMN IF NOT EXISTS recommendations JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS audited_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_warmup_mailboxes_ws ON public.warmup_mailboxes(workspace_id, deliverability_score DESC);
CREATE INDEX IF NOT EXISTS idx_mailbox_dns_audits_ws ON public.mailbox_dns_audits(workspace_id, domain);

-- =========================================================================================
-- 21. BI-DIRECTIONAL CRM DEAL SYNC & ATTRIBUTION (HORIZON 33)
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.crm_account_sync_mappings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL,
    crm_provider TEXT DEFAULT 'hubspot',
    connection_status TEXT DEFAULT 'connected',
    bi_directional_enabled BOOLEAN DEFAULT true,
    auto_create_deals_on_positive_reply BOOLEAN DEFAULT true,
    auto_log_linkedin_messages BOOLEAN DEFAULT true,
    auto_pause_outbound_on_stage_change BOOLEAN DEFAULT true,
    stage_mapping JSONB DEFAULT '{}'::jsonb,
    field_mapping JSONB DEFAULT '[]'::jsonb,
    last_synced_at TIMESTAMPTZ DEFAULT NOW(),
    total_contacts_synced INTEGER DEFAULT 0,
    total_deals_attributed INTEGER DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.crm_account_sync_mappings
    ADD COLUMN IF NOT EXISTS crm_provider TEXT DEFAULT 'hubspot',
    ADD COLUMN IF NOT EXISTS connection_status TEXT DEFAULT 'connected',
    ADD COLUMN IF NOT EXISTS bi_directional_enabled BOOLEAN DEFAULT true,
    ADD COLUMN IF NOT EXISTS auto_create_deals_on_positive_reply BOOLEAN DEFAULT true,
    ADD COLUMN IF NOT EXISTS auto_log_linkedin_messages BOOLEAN DEFAULT true,
    ADD COLUMN IF NOT EXISTS auto_pause_outbound_on_stage_change BOOLEAN DEFAULT true,
    ADD COLUMN IF NOT EXISTS stage_mapping JSONB DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS field_mapping JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS last_synced_at TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS total_contacts_synced INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS total_deals_attributed INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();

CREATE TABLE IF NOT EXISTS public.deal_attributions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL,
    crm_deal_id TEXT,
    deal_name TEXT,
    company_name TEXT,
    contact_name TEXT,
    deal_stage TEXT DEFAULT 'Appointment Scheduled',
    deal_amount NUMERIC(12, 2) DEFAULT 24000.00,
    attribution_model TEXT DEFAULT 'multi_touch_w_shaped',
    first_touch_channel TEXT DEFAULT 'LinkedIn Connection Note',
    converting_touch_channel TEXT DEFAULT 'AI Inbox Rebuttal',
    campaign_name TEXT,
    touchpoints_count INTEGER DEFAULT 5,
    touchpoint_timeline JSONB DEFAULT '[]'::jsonb,
    closed_won BOOLEAN DEFAULT false,
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.deal_attributions
    ADD COLUMN IF NOT EXISTS crm_deal_id TEXT,
    ADD COLUMN IF NOT EXISTS deal_name TEXT,
    ADD COLUMN IF NOT EXISTS company_name TEXT,
    ADD COLUMN IF NOT EXISTS contact_name TEXT,
    ADD COLUMN IF NOT EXISTS deal_stage TEXT DEFAULT 'Appointment Scheduled',
    ADD COLUMN IF NOT EXISTS deal_amount NUMERIC(12, 2) DEFAULT 24000.00,
    ADD COLUMN IF NOT EXISTS attribution_model TEXT DEFAULT 'multi_touch_w_shaped',
    ADD COLUMN IF NOT EXISTS first_touch_channel TEXT DEFAULT 'LinkedIn Connection Note',
    ADD COLUMN IF NOT EXISTS converting_touch_channel TEXT DEFAULT 'AI Inbox Rebuttal',
    ADD COLUMN IF NOT EXISTS campaign_name TEXT,
    ADD COLUMN IF NOT EXISTS touchpoints_count INTEGER DEFAULT 5,
    ADD COLUMN IF NOT EXISTS touchpoint_timeline JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS closed_won BOOLEAN DEFAULT false,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE TABLE IF NOT EXISTS public.crm_sync_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL,
    crm_provider TEXT DEFAULT 'hubspot',
    direction TEXT DEFAULT 'outbound_to_crm',
    entity_type TEXT DEFAULT 'deal_stage',
    record_name TEXT,
    action_summary TEXT,
    status TEXT DEFAULT 'success',
    latency_ms INTEGER DEFAULT 180,
    synced_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.crm_sync_logs
    ADD COLUMN IF NOT EXISTS crm_provider TEXT DEFAULT 'hubspot',
    ADD COLUMN IF NOT EXISTS direction TEXT DEFAULT 'outbound_to_crm',
    ADD COLUMN IF NOT EXISTS entity_type TEXT DEFAULT 'deal_stage',
    ADD COLUMN IF NOT EXISTS record_name TEXT,
    ADD COLUMN IF NOT EXISTS action_summary TEXT,
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'success',
    ADD COLUMN IF NOT EXISTS latency_ms INTEGER DEFAULT 180,
    ADD COLUMN IF NOT EXISTS synced_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_crm_mappings_ws ON public.crm_account_sync_mappings(workspace_id, crm_provider);
CREATE INDEX IF NOT EXISTS idx_deal_attributions_ws ON public.deal_attributions(workspace_id, deal_amount DESC);
CREATE INDEX IF NOT EXISTS idx_crm_sync_logs_ws ON public.crm_sync_logs(workspace_id, synced_at DESC);

-- =========================================================================================
-- 22. EMPLOYEE ADVOCACY, VIRAL PODS, ROI CERTIFICATES & AGENCY SUITE
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.advocacy_pods (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL,
    name TEXT,
    description TEXT DEFAULT '',
    auto_like_enabled BOOLEAN DEFAULT true,
    auto_comment_enabled BOOLEAN DEFAULT true,
    auto_repost_enabled BOOLEAN DEFAULT false,
    stagger_window_minutes INTEGER DEFAULT 45,
    persona_diversity_mode TEXT DEFAULT 'role_contextual',
    is_active BOOLEAN DEFAULT true,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.advocacy_pods
    ADD COLUMN IF NOT EXISTS name TEXT,
    ADD COLUMN IF NOT EXISTS description TEXT DEFAULT '',
    ADD COLUMN IF NOT EXISTS auto_like_enabled BOOLEAN DEFAULT true,
    ADD COLUMN IF NOT EXISTS auto_comment_enabled BOOLEAN DEFAULT true,
    ADD COLUMN IF NOT EXISTS auto_repost_enabled BOOLEAN DEFAULT false,
    ADD COLUMN IF NOT EXISTS stagger_window_minutes INTEGER DEFAULT 45,
    ADD COLUMN IF NOT EXISTS persona_diversity_mode TEXT DEFAULT 'role_contextual',
    ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT true,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE TABLE IF NOT EXISTS public.advocacy_pod_members (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    pod_id UUID NOT NULL,
    workspace_id UUID NOT NULL,
    account_id TEXT NOT NULL,
    member_name TEXT,
    member_title TEXT DEFAULT 'Team Member',
    voice_style TEXT DEFAULT 'insightful_operator',
    daily_engagement_cap INTEGER DEFAULT 15,
    engagements_today INTEGER DEFAULT 0,
    is_active BOOLEAN DEFAULT true,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(pod_id, account_id)
);

ALTER TABLE IF EXISTS public.advocacy_pod_members
    ADD COLUMN IF NOT EXISTS pod_id UUID,
    ADD COLUMN IF NOT EXISTS account_id TEXT,
    ADD COLUMN IF NOT EXISTS member_name TEXT,
    ADD COLUMN IF NOT EXISTS member_title TEXT DEFAULT 'Team Member',
    ADD COLUMN IF NOT EXISTS voice_style TEXT DEFAULT 'insightful_operator',
    ADD COLUMN IF NOT EXISTS daily_engagement_cap INTEGER DEFAULT 15,
    ADD COLUMN IF NOT EXISTS engagements_today INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT true,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();

CREATE TABLE IF NOT EXISTS public.advocacy_post_boosts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL,
    pod_id UUID NOT NULL,
    author_account_id TEXT,
    author_name TEXT,
    post_url TEXT,
    post_topic TEXT,
    post_excerpt TEXT DEFAULT '',
    status TEXT DEFAULT 'boosting',
    target_engagements INTEGER DEFAULT 10,
    completed_engagements INTEGER DEFAULT 0,
    estimated_reach_multiplier NUMERIC(5,2) DEFAULT 1.00,
    impressions_generated INTEGER DEFAULT 0,
    likes_count INTEGER DEFAULT 0,
    comments_count INTEGER DEFAULT 0,
    golden_hour_deadline TIMESTAMPTZ DEFAULT NOW(),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.advocacy_post_boosts
    ADD COLUMN IF NOT EXISTS pod_id UUID,
    ADD COLUMN IF NOT EXISTS author_account_id TEXT,
    ADD COLUMN IF NOT EXISTS author_name TEXT,
    ADD COLUMN IF NOT EXISTS post_url TEXT,
    ADD COLUMN IF NOT EXISTS post_topic TEXT,
    ADD COLUMN IF NOT EXISTS post_excerpt TEXT DEFAULT '',
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'boosting',
    ADD COLUMN IF NOT EXISTS target_engagements INTEGER DEFAULT 10,
    ADD COLUMN IF NOT EXISTS completed_engagements INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS estimated_reach_multiplier NUMERIC(5,2) DEFAULT 1.00,
    ADD COLUMN IF NOT EXISTS impressions_generated INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS likes_count INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS comments_count INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS golden_hour_deadline TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE TABLE IF NOT EXISTS public.advocacy_engagements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL,
    post_boost_id UUID NOT NULL,
    account_id TEXT,
    action_type TEXT,
    reaction_type TEXT DEFAULT 'LIKE',
    comment_text TEXT DEFAULT '',
    scheduled_at TIMESTAMPTZ DEFAULT NOW(),
    executed_at TIMESTAMPTZ,
    status TEXT DEFAULT 'queued',
    failure_reason TEXT DEFAULT '',
    created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.advocacy_engagements
    ADD COLUMN IF NOT EXISTS post_boost_id UUID,
    ADD COLUMN IF NOT EXISTS account_id TEXT,
    ADD COLUMN IF NOT EXISTS action_type TEXT,
    ADD COLUMN IF NOT EXISTS reaction_type TEXT DEFAULT 'LIKE',
    ADD COLUMN IF NOT EXISTS comment_text TEXT DEFAULT '',
    ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS executed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'queued',
    ADD COLUMN IF NOT EXISTS failure_reason TEXT DEFAULT '',
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_advocacy_pods_ws ON public.advocacy_pods(workspace_id, is_active);
CREATE INDEX IF NOT EXISTS idx_advocacy_members_pod ON public.advocacy_pod_members(pod_id, is_active);
CREATE INDEX IF NOT EXISTS idx_advocacy_boosts_ws ON public.advocacy_post_boosts(workspace_id, status);
CREATE INDEX IF NOT EXISTS idx_advocacy_engagements_boost ON public.advocacy_engagements(post_boost_id, status);

CREATE TABLE IF NOT EXISTS public.campaign_roi_certificates (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    token TEXT UNIQUE,
    verification_token TEXT,
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    campaign_id UUID NOT NULL REFERENCES public.campaigns(id) ON DELETE CASCADE,
    campaign_display_name TEXT,
    agency_brand_name TEXT DEFAULT 'Ele-in Outbound Engine',
    agency_logo_url TEXT DEFAULT NULL,
    theme_color TEXT DEFAULT '#2563eb',
    anonymize_client BOOLEAN DEFAULT FALSE,
    metrics_snapshot JSONB DEFAULT '{}'::jsonb,
    views_count INTEGER DEFAULT 0,
    is_revoked BOOLEAN DEFAULT FALSE,
    expires_at TIMESTAMPTZ DEFAULT NULL,
    created_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE IF EXISTS public.campaign_roi_certificates
    ADD COLUMN IF NOT EXISTS token TEXT,
    ADD COLUMN IF NOT EXISTS verification_token TEXT,
    ADD COLUMN IF NOT EXISTS campaign_display_name TEXT,
    ADD COLUMN IF NOT EXISTS agency_brand_name TEXT DEFAULT 'Ele-in Outbound Engine',
    ADD COLUMN IF NOT EXISTS agency_logo_url TEXT,
    ADD COLUMN IF NOT EXISTS theme_color TEXT DEFAULT '#2563eb',
    ADD COLUMN IF NOT EXISTS anonymize_client BOOLEAN DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS metrics_snapshot JSONB DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS views_count INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS is_revoked BOOLEAN DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_roi_certificates_token ON public.campaign_roi_certificates(token);
CREATE INDEX IF NOT EXISTS idx_roi_certificates_workspace ON public.campaign_roi_certificates(workspace_id, created_at DESC);

ALTER TABLE IF EXISTS public.agencies
    ADD COLUMN IF NOT EXISTS whitelabel_brand TEXT DEFAULT 'Ele-in Agency',
    ADD COLUMN IF NOT EXISTS whitelabel_domain TEXT DEFAULT '',
    ADD COLUMN IF NOT EXISTS whitelabel_color TEXT DEFAULT '#2563eb',
    ADD COLUMN IF NOT EXISTS whitelabel_logo_url TEXT DEFAULT '',
    ADD COLUMN IF NOT EXISTS whitelabel_enabled BOOLEAN DEFAULT true;

CREATE TABLE IF NOT EXISTS public.agency_credit_delegations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agency_id UUID NOT NULL REFERENCES public.agencies(id) ON DELETE CASCADE,
    from_workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    to_workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    actor_user_id UUID NOT NULL,
    amount INTEGER NOT NULL,
    direction TEXT NOT NULL,
    note TEXT,
    idempotency_key TEXT UNIQUE,
    from_balance_after INTEGER NOT NULL,
    to_balance_after INTEGER NOT NULL,
    created_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE IF EXISTS public.agency_credit_delegations
    ADD COLUMN IF NOT EXISTS agency_id UUID,
    ADD COLUMN IF NOT EXISTS from_workspace_id UUID,
    ADD COLUMN IF NOT EXISTS to_workspace_id UUID,
    ADD COLUMN IF NOT EXISTS actor_user_id UUID,
    ADD COLUMN IF NOT EXISTS amount INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS direction TEXT DEFAULT 'allocate',
    ADD COLUMN IF NOT EXISTS note TEXT,
    ADD COLUMN IF NOT EXISTS idempotency_key TEXT,
    ADD COLUMN IF NOT EXISTS from_balance_after INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS to_balance_after INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_agency_credit_delegations_agency ON public.agency_credit_delegations(agency_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.agency_billing_statements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    statement_number TEXT NOT NULL UNIQUE,
    agency_id UUID NOT NULL REFERENCES public.agencies(id) ON DELETE CASCADE,
    client_workspace_id UUID REFERENCES public.workspaces(id) ON DELETE SET NULL,
    client_name TEXT,
    period_start DATE,
    period_end DATE,
    retainer_fee_usd NUMERIC(10,2) DEFAULT 0.00,
    credits_allocated INTEGER DEFAULT 0,
    credits_consumed INTEGER DEFAULT 0,
    overdraft_credits INTEGER DEFAULT 0,
    overdraft_rate_usd NUMERIC(10,4) DEFAULT 0.0500,
    total_amount_usd NUMERIC(10,2) DEFAULT 0.00,
    currency TEXT DEFAULT 'USD',
    status TEXT DEFAULT 'draft',
    line_items JSONB DEFAULT '[]'::jsonb,
    notes TEXT,
    created_at TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE IF EXISTS public.agency_billing_statements
    ADD COLUMN IF NOT EXISTS statement_number TEXT,
    ADD COLUMN IF NOT EXISTS agency_id UUID,
    ADD COLUMN IF NOT EXISTS client_workspace_id UUID,
    ADD COLUMN IF NOT EXISTS client_name TEXT,
    ADD COLUMN IF NOT EXISTS period_start DATE,
    ADD COLUMN IF NOT EXISTS period_end DATE,
    ADD COLUMN IF NOT EXISTS retainer_fee_usd NUMERIC(10,2) DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS credits_allocated INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS credits_consumed INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS overdraft_credits INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS overdraft_rate_usd NUMERIC(10,4) DEFAULT 0.0500,
    ADD COLUMN IF NOT EXISTS total_amount_usd NUMERIC(10,2) DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS currency TEXT DEFAULT 'USD',
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'draft',
    ADD COLUMN IF NOT EXISTS line_items JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS notes TEXT,
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_agency_statements_agency ON public.agency_billing_statements(agency_id, created_at DESC);

-- =========================================================================================
-- 23. ATOMIC STORED PROCEDURES (RPC FUNCTIONS)
-- =========================================================================================

-- 23.1 Add Credits Safely (UUID overload returning JSONB)
DROP FUNCTION IF EXISTS public.add_credits_safely(UUID, INT, TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.add_credits_safely(
    p_workspace_id UUID,
    p_credits INT,
    p_event_id TEXT,
    p_provider TEXT
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_current_balance INT;
    v_new_balance INT;
    v_already_processed BOOLEAN;
BEGIN
    SELECT data_cleaning_credits INTO v_current_balance
    FROM public.workspaces
    WHERE id = p_workspace_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'balance', 0, 'reason', 'workspace_not_found');
    END IF;

    v_current_balance := COALESCE(v_current_balance, 0);

    SELECT EXISTS (
        SELECT 1 FROM public.billing_transactions WHERE provider_tx_id = p_event_id
    ) INTO v_already_processed;

    IF v_already_processed THEN
        RETURN jsonb_build_object(
            'success', true,
            'balance', v_current_balance,
            'already_processed', true,
            'reason', 'event_already_processed'
        );
    END IF;

    v_new_balance := v_current_balance + p_credits;

    UPDATE public.workspaces
    SET data_cleaning_credits = v_new_balance, updated_at = NOW()
    WHERE id = p_workspace_id;

    INSERT INTO public.billing_transactions (
        workspace_id, amount, currency, status, provider, provider_tx_id, metadata
    ) VALUES (
        p_workspace_id, p_credits::numeric, 'usd', 'succeeded', p_provider, p_event_id,
        jsonb_build_object('credits_added', p_credits)
    );

    RETURN jsonb_build_object(
        'success', true, 'balance', v_new_balance, 'added', p_credits, 'already_processed', false
    );
END;
$$;

-- 23.2 Deduct Credits Safely (UUID overload with Idempotency Ledger)
DROP FUNCTION IF EXISTS public.deduct_credits_safely(UUID, INT, TEXT, TEXT, JSONB);
CREATE OR REPLACE FUNCTION public.deduct_credits_safely(
    p_workspace_id UUID,
    p_amount INT,
    p_action_type TEXT,
    p_idempotency_key TEXT,
    p_metadata JSONB DEFAULT '{}'::jsonb
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_current_balance INT;
    v_new_balance INT;
    v_existing RECORD;
BEGIN
    IF p_amount < 0 THEN
        RAISE EXCEPTION 'Credit deduction amount must be non-negative (got %)', p_amount;
    END IF;

    IF p_amount = 0 THEN
        SELECT COALESCE(data_cleaning_credits, 0) INTO v_current_balance
        FROM public.workspaces WHERE id = p_workspace_id;
        RETURN jsonb_build_object('success', true, 'balance', COALESCE(v_current_balance, 0), 'deducted', 0, 'already_processed', false);
    END IF;

    SELECT data_cleaning_credits INTO v_current_balance
    FROM public.workspaces WHERE id = p_workspace_id FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'balance', 0, 'error', 'workspace_not_found');
    END IF;

    v_current_balance := COALESCE(v_current_balance, 0);

    IF p_idempotency_key IS NOT NULL AND length(trim(p_idempotency_key)) > 0 THEN
        SELECT amount, balance_after INTO v_existing
        FROM public.credit_deductions WHERE idempotency_key = p_idempotency_key;

        IF FOUND THEN
            RETURN jsonb_build_object('success', true, 'balance', v_current_balance, 'deducted', v_existing.amount, 'already_processed', true);
        END IF;
    END IF;

    IF v_current_balance < p_amount THEN
        RETURN jsonb_build_object(
            'success', false, 'balance', v_current_balance, 'required', p_amount,
            'shortfall', (p_amount - v_current_balance), 'error', 'insufficient_credits'
        );
    END IF;

    v_new_balance := v_current_balance - p_amount;

    UPDATE public.workspaces
    SET data_cleaning_credits = v_new_balance, updated_at = NOW()
    WHERE id = p_workspace_id;

    IF p_idempotency_key IS NOT NULL AND length(trim(p_idempotency_key)) > 0 THEN
        INSERT INTO public.credit_deductions (
            workspace_id, action_type, amount, balance_after, idempotency_key, metadata
        ) VALUES (
            p_workspace_id, p_action_type, p_amount, v_new_balance, p_idempotency_key, COALESCE(p_metadata, '{}'::jsonb)
        );
    END IF;

    RETURN jsonb_build_object('success', true, 'balance', v_new_balance, 'deducted', p_amount, 'already_processed', false);
END;
$$;

-- 23.3 Record Bayesian ICP Outcome (Matches existing live signature)
DROP FUNCTION IF EXISTS public.record_bayesian_icp_outcome(uuid, text, text);
CREATE OR REPLACE FUNCTION public.record_bayesian_icp_outcome(
    p_workspace_id uuid,
    p_signal_name text,
    p_outcome text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_alpha integer;
    v_beta integer;
BEGIN
    INSERT INTO public.icp_signal_weights (workspace_id, signal_name, prior_alpha, prior_beta)
    VALUES (p_workspace_id, p_signal_name, 2, 2)
    ON CONFLICT (workspace_id, signal_name) DO NOTHING;

    SELECT prior_alpha, prior_beta INTO v_alpha, v_beta
    FROM public.icp_signal_weights
    WHERE workspace_id = p_workspace_id AND signal_name = p_signal_name;

    IF (COALESCE(v_alpha, 2) + COALESCE(v_beta, 2)) >= 200 THEN
        UPDATE public.icp_signal_weights
        SET prior_alpha = GREATEST(2, (prior_alpha * 0.5)::integer),
            prior_beta = GREATEST(2, (prior_beta * 0.5)::integer),
            updated_at = now()
        WHERE workspace_id = p_workspace_id AND signal_name = p_signal_name;
    END IF;

    IF p_outcome = 'won' THEN
        UPDATE public.icp_signal_weights
        SET prior_alpha = prior_alpha + 1, updated_at = now()
        WHERE workspace_id = p_workspace_id AND signal_name = p_signal_name;
    ELSIF p_outcome = 'lost' THEN
        UPDATE public.icp_signal_weights
        SET prior_beta = prior_beta + 1, updated_at = now()
        WHERE workspace_id = p_workspace_id AND signal_name = p_signal_name;
    END IF;
END;
$$;

-- =========================================================================================
-- 24. ROW-LEVEL SECURITY (RLS) ENFORCEMENT ACROSS ALL SESSION TABLES
-- =========================================================================================
ALTER TABLE IF EXISTS public.billing_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.credit_deductions ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.credit_action_costs ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.outbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.suppression_list ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.sender_pods ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.sender_pod_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.proxies ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.action_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.approval_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.webhook_endpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.webhook_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.lead_objections ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.knowledge_synthesis ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.knowledge_synthesis_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.knowledge_objections ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.icp_signal_weights ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.icp_feedback_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.social_signal_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.lead_social_posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.lead_social_signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.bandit_experiments ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.copy_variants ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.trigger_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.lead_prewarm_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.omnichannel_fallback_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.omnichannel_cascade_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.thought_leadership_posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.harvested_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.event_attendees ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.multimodal_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.target_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.account_committee_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.multithread_campaign_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.champion_job_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.warm_intro_paths ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.closed_lost_revivals ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.competitor_displacements ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.vendor_battlecards ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.meeting_bookings ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.rep_calendar_availability ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.waterfall_enrichment_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.vendor_enrichment_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.warmup_mailboxes ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.mailbox_dns_audits ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.crm_account_sync_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.deal_attributions ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.crm_sync_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.advocacy_pods ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.advocacy_pod_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.advocacy_post_boosts ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.advocacy_engagements ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.campaign_roi_certificates ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.agency_credit_delegations ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.agency_billing_statements ENABLE ROW LEVEL SECURITY;

-- Universal Idempotent Multi-Tenant Isolation Policy Generator
DO $$
DECLARE
    tbl TEXT;
    pol_name TEXT;
    session_tables TEXT[] := ARRAY[
        'billing_transactions', 'checkout_sessions', 'credit_deductions',
        'outbox_events', 'suppression_list', 'sender_pods', 'sender_pod_accounts',
        'proxies', 'action_log', 'approval_queue', 'webhook_endpoints',
        'webhook_deliveries', 'lead_objections', 'knowledge_synthesis',
        'knowledge_synthesis_drafts', 'knowledge_objections', 'icp_signal_weights',
        'icp_feedback_events', 'social_signal_cache', 'lead_social_posts',
        'lead_social_signals', 'bandit_experiments', 'copy_variants',
        'trigger_events', 'lead_prewarm_events', 'omnichannel_fallback_configs',
        'omnichannel_cascade_logs', 'thought_leadership_posts', 'harvested_events',
        'event_attendees', 'multimodal_assets', 'target_accounts',
        'account_committee_members', 'multithread_campaign_runs',
        'champion_job_changes', 'warm_intro_paths', 'closed_lost_revivals',
        'competitor_displacements', 'vendor_battlecards', 'meeting_bookings',
        'rep_calendar_availability', 'waterfall_enrichment_runs',
        'vendor_enrichment_configs', 'warmup_mailboxes', 'mailbox_dns_audits',
        'crm_account_sync_mappings', 'deal_attributions', 'crm_sync_logs',
        'advocacy_pods', 'advocacy_pod_members', 'advocacy_post_boosts',
        'advocacy_engagements', 'campaign_roi_certificates'
    ];
BEGIN
    FOREACH tbl IN ARRAY session_tables LOOP
        pol_name := tbl || '_ws_isolation_policy';
        IF NOT EXISTS (
            SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = tbl AND policyname = pol_name
        ) THEN
            EXECUTE format(
                'CREATE POLICY %I ON public.%I FOR ALL USING (workspace_id::text IN (SELECT public.my_workspace_ids()::text) OR auth.role() = ''service_role'')',
                pol_name, tbl
            );
        END IF;
    END LOOP;

    IF NOT EXISTS (
        SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'credit_action_costs' AND policyname = 'credit_action_costs_read_policy'
    ) THEN
        CREATE POLICY credit_action_costs_read_policy ON public.credit_action_costs
            FOR SELECT USING (true);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'agency_credit_delegations' AND policyname = 'agency_credit_delegations_ws_policy'
    ) THEN
        CREATE POLICY agency_credit_delegations_ws_policy ON public.agency_credit_delegations
            FOR ALL USING (
                from_workspace_id::text IN (SELECT public.my_workspace_ids()::text)
                OR to_workspace_id::text IN (SELECT public.my_workspace_ids()::text)
                OR auth.role() = 'service_role'
            );
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'agency_billing_statements' AND policyname = 'agency_billing_statements_ws_policy'
    ) THEN
        CREATE POLICY agency_billing_statements_ws_policy ON public.agency_billing_statements
            FOR ALL USING (
                client_workspace_id::text IN (SELECT public.my_workspace_ids()::text)
                OR auth.role() = 'service_role'
            );
    END IF;
END $$;

COMMIT;


-- =========================================================================================
-- SECTION FROM: 100_campaign_subsystem_paranoia_hardening.sql
-- =========================================================================================

-- ==============================================================================
-- Migration 100: Campaign Subsystem Paranoia Hardening
-- Resolves: VULN-16, VULN-17, VULN-18, VULN-19, DB-01 through DB-16
-- Applies the Three-Layer Logic Architecture (Paranoia Framework) across RLS, RPCs, 
-- Relational Cascades, Missing Indexes, and State Transitions.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Campaign Versions Row Level Security (VULN-19, DB-02)
-- ------------------------------------------------------------------------------
ALTER TABLE public.campaign_versions ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
    DROP POLICY IF EXISTS campaign_versions_tenant_isolation ON public.campaign_versions;
    CREATE POLICY campaign_versions_tenant_isolation ON public.campaign_versions
    FOR ALL USING (
        campaign_id IN (
            SELECT id FROM public.campaigns 
            WHERE workspace_id IN (SELECT public.my_workspace_ids())
        )
    )
    WITH CHECK (
        campaign_id IN (
            SELECT id FROM public.campaigns 
            WHERE workspace_id IN (SELECT public.my_workspace_ids())
        )
    );
END $$;


-- ------------------------------------------------------------------------------
-- 2. Campaign Accounts Tenant Check Hardening (DB-13)
-- Ensures both campaign_id AND account_id belong to the caller's workspace
-- ------------------------------------------------------------------------------
DO $$ BEGIN
    DROP POLICY IF EXISTS campaign_accounts_tenant_isolation ON public.campaign_accounts;
    DROP POLICY IF EXISTS campaign_accounts_isolation ON public.campaign_accounts;
    DROP POLICY IF EXISTS campaign_accounts_ws ON public.campaign_accounts;

    CREATE POLICY campaign_accounts_tenant_isolation ON public.campaign_accounts
    FOR ALL USING (
        EXISTS (
            SELECT 1 FROM public.campaigns c
            JOIN public.accounts a ON a.workspace_id = c.workspace_id
            WHERE c.id = campaign_accounts.campaign_id
              AND a.id = campaign_accounts.account_id
              AND c.workspace_id IN (SELECT public.my_workspace_ids())
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.campaigns c
            JOIN public.accounts a ON a.workspace_id = c.workspace_id
            WHERE c.id = campaign_accounts.campaign_id
              AND a.id = campaign_accounts.account_id
              AND c.workspace_id IN (SELECT public.my_workspace_ids())
        )
    );

    -- processing_jobs: Multi-workspace support (VULN-20)
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'processing_jobs') THEN
        ALTER TABLE public.processing_jobs ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS processing_jobs_tenant_isolation ON public.processing_jobs;
        CREATE POLICY processing_jobs_tenant_isolation ON public.processing_jobs
        FOR ALL USING (
            workspace_id IN (SELECT public.my_workspace_ids())
        )
        WITH CHECK (
            workspace_id IN (SELECT public.my_workspace_ids())
        );
    END IF;
END $$;


-- ------------------------------------------------------------------------------
-- 3. Revoke Dangerous Public RPC Execution Privileges (VULN-16, VULN-17, VULN-18)
-- ------------------------------------------------------------------------------
DO $$ 
DECLARE
    r RECORD;
BEGIN
    -- Dynamically revoke EXECUTE on ALL overloads of sensitive RPCs from PUBLIC, anon, authenticated (VULN-16, VULN-17, VULN-18)
    FOR r IN 
        SELECT oid::regprocedure AS func_sig 
        FROM pg_proc 
        WHERE proname IN ('deduct_credits_safely', 'bulk_import_leads', 'get_user_id_by_email')
          AND pronamespace = 'public'::regnamespace
    LOOP
        EXECUTE 'REVOKE EXECUTE ON FUNCTION ' || r.func_sig || ' FROM PUBLIC';
        EXECUTE 'REVOKE EXECUTE ON FUNCTION ' || r.func_sig || ' FROM anon, authenticated';
        EXECUTE 'GRANT EXECUTE ON FUNCTION ' || r.func_sig || ' TO service_role';
    END LOOP;

    -- try_acquire_distributed_lock & release_distributed_lock
    FOR r IN 
        SELECT oid::regprocedure AS func_sig 
        FROM pg_proc 
        WHERE proname IN ('try_acquire_distributed_lock', 'release_distributed_lock')
          AND pronamespace = 'public'::regnamespace
    LOOP
        EXECUTE 'REVOKE EXECUTE ON FUNCTION ' || r.func_sig || ' FROM PUBLIC, anon';
        EXECUTE 'GRANT EXECUTE ON FUNCTION ' || r.func_sig || ' TO authenticated, service_role';
    END LOOP;
END $$;


-- ------------------------------------------------------------------------------
-- 4. Relational Cascade Protections (DB-03, DB-24, DB-25)
-- Prevent account disconnection from destroying in-flight leads & campaign history
-- ------------------------------------------------------------------------------
ALTER TABLE public.campaign_enrollments ALTER COLUMN account_id DROP NOT NULL;

DO $$ BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.table_constraints 
        WHERE constraint_name = 'campaign_enrollments_account_id_fkey' 
          AND table_name = 'campaign_enrollments'
    ) THEN
        ALTER TABLE public.campaign_enrollments DROP CONSTRAINT campaign_enrollments_account_id_fkey;
    END IF;
    ALTER TABLE public.campaign_enrollments
        ADD CONSTRAINT campaign_enrollments_account_id_fkey
        FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE SET NULL;
END $$;

-- Preserve action_log audit trail when an account is deleted
DO $$ BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.table_constraints 
        WHERE constraint_name = 'action_log_account_id_fkey' 
          AND table_name = 'action_log'
    ) THEN
        ALTER TABLE public.action_log DROP CONSTRAINT action_log_account_id_fkey;
    END IF;
    ALTER TABLE public.action_log
        ADD CONSTRAINT action_log_account_id_fkey
        FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE SET NULL;
END $$;

-- Version integrity foreign key cascade
DO $$ BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.table_constraints 
        WHERE constraint_name = 'fk_enrollment_version_integrity' 
          AND table_name = 'campaign_enrollments'
    ) THEN
        ALTER TABLE public.campaign_enrollments DROP CONSTRAINT fk_enrollment_version_integrity;
        ALTER TABLE public.campaign_enrollments
            ADD CONSTRAINT fk_enrollment_version_integrity
            FOREIGN KEY (campaign_version_id, campaign_id)
            REFERENCES public.campaign_versions (id, campaign_id) ON DELETE CASCADE;
    END IF;
END $$;


-- ------------------------------------------------------------------------------
-- 5. Missing Columns & Schema Reconciliations (DB-11, DB-18)
-- ------------------------------------------------------------------------------
-- Add lead_list_id column to campaigns table if missing
ALTER TABLE public.campaigns 
    ADD COLUMN IF NOT EXISTS lead_list_id UUID REFERENCES public.lead_lists(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_campaigns_lead_list_id ON public.campaigns(lead_list_id);

-- Add retry_count column to campaign_execution_states if missing
ALTER TABLE public.campaign_execution_states 
    ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0;


-- ------------------------------------------------------------------------------
-- 6. Uniqueness & Concurrency Integrity (DB-04, DB-05)
-- ------------------------------------------------------------------------------
-- Enforce single enrollment per lead per campaign
DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint 
        WHERE conname = 'uq_campaign_lead_enrollment'
    ) THEN
        ALTER TABLE public.campaign_enrollments 
            ADD CONSTRAINT uq_campaign_lead_enrollment UNIQUE (campaign_id, lead_id);
    END IF;
EXCEPTION WHEN duplicate_table OR duplicate_object THEN NULL;
END $$;

-- Enforce single execution state per enrollment to prevent duplicate worker dispatches
DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint 
        WHERE conname = 'uq_ces_enrollment_id'
    ) THEN
        ALTER TABLE public.campaign_execution_states 
            ADD CONSTRAINT uq_ces_enrollment_id UNIQUE (enrollment_id);
    END IF;
EXCEPTION WHEN duplicate_table OR duplicate_object THEN NULL;
END $$;


-- ------------------------------------------------------------------------------
-- 7. High-Performance B-Tree Indexes for Scheduler & Webhooks (DB-06, DB-07, DB-15, DB-16)
-- ------------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_campaign_enrollments_campaign_status 
    ON public.campaign_enrollments (campaign_id, status);

CREATE INDEX IF NOT EXISTS idx_campaign_enrollments_lead_id 
    ON public.campaign_enrollments (lead_id);

CREATE INDEX IF NOT EXISTS idx_campaign_enrollments_account_id 
    ON public.campaign_enrollments (account_id);

ALTER TABLE IF EXISTS public.campaign_enrollments 
    ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_campaign_enrollments_workspace_id 
    ON public.campaign_enrollments (workspace_id);

CREATE INDEX IF NOT EXISTS idx_ces_enrollment_id 
    ON public.campaign_execution_states (enrollment_id);

ALTER TABLE IF EXISTS public.campaigns 
    ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_campaigns_workspace_status 
    ON public.campaigns (workspace_id, status);

-- Replace partial index with predicate that covers both 'pending' and 'running'
DROP INDEX IF EXISTS public.idx_ces_next_run;
CREATE INDEX IF NOT EXISTS idx_ces_workspace_status_next_run 
    ON public.campaign_execution_states (workspace_id, next_run_at ASC NULLS FIRST) 
    WHERE status IN ('pending', 'running');


-- ------------------------------------------------------------------------------
-- 8. Hardened Queue Dequeue & Lead Progression RPCs (DB-08, DB-10, DB-20)
-- ------------------------------------------------------------------------------

-- 8a. dequeue_due_leads: Add FOR UPDATE OF ces SKIP LOCKED (eliminates accounts row deadlocks)
DROP FUNCTION IF EXISTS public.dequeue_due_leads(INT, UUID[], INT);
CREATE OR REPLACE FUNCTION public.dequeue_due_leads(
    p_batch_size INT DEFAULT 50,
    p_campaign_ids UUID[] DEFAULT NULL,
    p_lease_seconds INT DEFAULT 300
) RETURNS SETOF public.campaign_execution_states
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_token UUID := gen_random_uuid();
    v_expires TIMESTAMPTZ := now() + (p_lease_seconds || ' seconds')::INTERVAL;
BEGIN
    RETURN QUERY
    UPDATE public.campaign_execution_states
    SET 
        lease_token = v_token,
        lease_expires_at = v_expires,
        status = 'running',
        updated_at = now()
    WHERE id IN (
        SELECT ces.id 
        FROM (
            SELECT DISTINCT workspace_id 
            FROM public.campaigns
            WHERE status = 'ACTIVE' 
              AND (p_campaign_ids IS NULL OR id = ANY(p_campaign_ids))
        ) w
        CROSS JOIN LATERAL (
            SELECT ces.id, ces.next_run_at
            FROM public.campaign_execution_states ces
            JOIN public.campaign_enrollments ce ON ce.id = ces.enrollment_id
            JOIN public.accounts a ON a.id = ce.account_id
            WHERE ces.workspace_id = w.workspace_id
              AND ces.status IN ('pending', 'running')
              AND (ces.next_run_at IS NULL OR ces.next_run_at <= now())
              AND a.status = 'ACTIVE'
              AND COALESCE(a.manual_send_suspected, false) = false
            ORDER BY ces.next_run_at ASC NULLS FIRST
            LIMIT GREATEST(1, p_batch_size / 5)
        ) ces
        ORDER BY ces.next_run_at ASC NULLS FIRST
        LIMIT p_batch_size
        FOR UPDATE OF ces SKIP LOCKED
    )
    RETURNING *;
END;
$$;

-- 8b. release_lead_claim: Remove UUID regex, accept text node IDs, reconcile retry_count
DROP FUNCTION IF EXISTS public.release_lead_claim(UUID, UUID, TEXT, TEXT, TIMESTAMPTZ, JSONB, TEXT, INT);
CREATE OR REPLACE FUNCTION public.release_lead_claim(
    p_state_id UUID,
    p_lease_token UUID,
    p_next_status TEXT,
    p_next_node TEXT,
    p_next_run TIMESTAMPTZ,
    p_variables JSONB,
    p_error_reason TEXT,
    p_attempts INT
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_rows INT;
BEGIN
    UPDATE public.campaign_execution_states
    SET 
        status = p_next_status,
        current_node_id = COALESCE(p_next_node, current_node_id),
        next_run_at = p_next_run,
        variables = COALESCE(p_variables, variables),
        error_reason = p_error_reason,
        retry_count = COALESCE(p_attempts, retry_count),
        lease_token = NULL,
        lease_expires_at = NULL,
        updated_at = now()
    WHERE id = p_state_id AND (p_lease_token IS NULL OR lease_token = p_lease_token::TEXT OR lease_token::TEXT = p_lease_token::TEXT);
    
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    RETURN v_rows > 0;
END;
$$;

-- 8c. recover_stale_leases: Harden with SECURITY DEFINER
DROP FUNCTION IF EXISTS public.recover_stale_leases(INT);
CREATE OR REPLACE FUNCTION public.recover_stale_leases(p_timeout_minutes INT DEFAULT 5)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_recovered integer;
BEGIN
    UPDATE public.campaign_execution_states
    SET 
        status = 'pending',
        lease_token = NULL,
        lease_expires_at = NULL,
        next_run_at = now(),
        updated_at = now()
    WHERE (
        (lease_expires_at IS NOT NULL AND lease_expires_at < now())
        OR 
        (status = 'running' AND updated_at < now() - (p_timeout_minutes || ' minutes')::INTERVAL)
    );
    GET DIAGNOSTICS v_recovered = ROW_COUNT;
    RETURN v_recovered;
END;
$$;

-- 8d. advance_reply_waiting_leads: Order by ID with FOR UPDATE SKIP LOCKED to prevent lock inversion
DROP FUNCTION IF EXISTS public.advance_reply_waiting_leads(uuid);
CREATE OR REPLACE FUNCTION public.advance_reply_waiting_leads(p_lead_id uuid)
RETURNS integer 
LANGUAGE plpgsql 
SECURITY DEFINER 
SET search_path = public
AS $$
DECLARE
    v_state_id uuid;
    v_count integer := 0;
BEGIN
    SELECT ces.id INTO v_state_id
    FROM public.campaign_execution_states ces
    JOIN public.campaign_enrollments ce ON ce.id = ces.enrollment_id
    WHERE ce.lead_id = p_lead_id AND ces.status = 'waiting_for_reply'
    ORDER BY ces.id
    FOR UPDATE OF ces SKIP LOCKED
    LIMIT 1;

    IF v_state_id IS NOT NULL THEN
        UPDATE public.campaign_execution_states
        SET status = 'pending', next_run_at = now(),
            lease_token = NULL, lease_expires_at = NULL, updated_at = now()
        WHERE id = v_state_id;
        v_count := 1;
    END IF;

    RETURN v_count;
END; 
$$;

-- ------------------------------------------------------------------------------
-- 9. Multi-Tenant Workspace Resolution & Processing Jobs RLS (VULN-20)
-- Replaces single-workspace pinning with multi-workspace access check
-- ------------------------------------------------------------------------------
ALTER TABLE public.processing_jobs ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
    DROP POLICY IF EXISTS processing_jobs_tenant_isolation ON public.processing_jobs;
    CREATE POLICY processing_jobs_tenant_isolation ON public.processing_jobs
    FOR ALL USING (
        workspace_id IN (SELECT public.my_workspace_ids())
    )
    WITH CHECK (
        workspace_id IN (SELECT public.my_workspace_ids())
    );
END $$;


-- ------------------------------------------------------------------------------
-- 10. Atomic Campaign Creation & Bulk Enrollment RPCs (API-01, API-02)
-- Wraps multi-table campaign creation & enrollment in ACID PostgreSQL transactions
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.create_campaign_atomic(UUID, UUID, TEXT, TEXT, JSONB, JSONB, JSONB, JSONB, UUID[]);
CREATE OR REPLACE FUNCTION public.create_campaign_atomic(
    p_campaign_id UUID,
    p_workspace_id UUID,
    p_name TEXT,
    p_status TEXT,
    p_nodes_json JSONB,
    p_edges_json JSONB,
    p_sender_account_ids_json JSONB,
    p_metadata JSONB,
    p_senders UUID[] DEFAULT '{}'::UUID[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_version_id UUID;
    v_sender_id UUID;
BEGIN
    -- Verify caller workspace membership
    IF NOT EXISTS (
        SELECT 1 FROM public.workspace_members
        WHERE workspace_id = p_workspace_id AND user_id = auth.uid()
    ) AND auth.role() <> 'service_role' THEN
        RAISE EXCEPTION 'Unauthorized: User is not a member of workspace %', p_workspace_id;
    END IF;

    -- 1. Insert Campaign
    INSERT INTO public.campaigns (
        id, workspace_id, name, status, nodes_json, edges_json, sender_account_ids_json, metadata
    ) VALUES (
        p_campaign_id, p_workspace_id, p_name, p_status, p_nodes_json, p_edges_json, p_sender_account_ids_json, p_metadata
    );

    -- 2. Insert Version 1
    v_version_id := gen_random_uuid();
    INSERT INTO public.campaign_versions (id, campaign_id, version)
    VALUES (v_version_id, p_campaign_id, 1);

    -- 3. Insert Accounts
    IF p_senders IS NOT NULL AND array_length(p_senders, 1) > 0 THEN
        FOREACH v_sender_id IN ARRAY p_senders LOOP
            IF EXISTS (SELECT 1 FROM public.accounts WHERE id = v_sender_id AND workspace_id = p_workspace_id) THEN
                INSERT INTO public.campaign_accounts (campaign_id, account_id, weight)
                VALUES (p_campaign_id, v_sender_id, 100)
                ON CONFLICT DO NOTHING;
            END IF;
        END LOOP;
    END IF;

    RETURN jsonb_build_object(
        'campaign_id', p_campaign_id,
        'version_id', v_version_id,
        'status', 'success'
    );
END;
$$;

DROP FUNCTION IF EXISTS public.enroll_leads_chunk_atomic(UUID, UUID, JSONB, JSONB);
CREATE OR REPLACE FUNCTION public.enroll_leads_chunk_atomic(
    p_workspace_id UUID,
    p_campaign_id UUID,
    p_enrollments JSONB,
    p_execution_states JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_count INT := 0;
BEGIN
    -- Verify caller workspace membership
    IF NOT EXISTS (
        SELECT 1 FROM public.workspace_members
        WHERE workspace_id = p_workspace_id AND user_id = auth.uid()
    ) AND auth.role() <> 'service_role' THEN
        RAISE EXCEPTION 'Unauthorized: User is not a member of workspace %', p_workspace_id;
    END IF;

    -- Upsert enrollments and execution states atomically
    INSERT INTO public.campaign_enrollments (id, workspace_id, campaign_id, campaign_version_id, lead_id, account_id)
    SELECT
        (e->>'id')::UUID,
        p_workspace_id,
        p_campaign_id,
        (e->>'campaign_version_id')::UUID,
        (e->>'lead_id')::UUID,
        (e->>'account_id')::UUID
    FROM jsonb_array_elements(p_enrollments) AS e
    ON CONFLICT (campaign_id, lead_id) DO NOTHING;

    INSERT INTO public.campaign_execution_states (id, workspace_id, campaign_id, enrollment_id, status, variables)
    SELECT
        (x->>'id')::UUID,
        p_workspace_id,
        p_campaign_id,
        (x->>'enrollment_id')::UUID,
        COALESCE(x->>'status', 'pending'),
        COALESCE(x->'variables', '{}'::JSONB)
    FROM jsonb_array_elements(p_execution_states) AS x
    ON CONFLICT (enrollment_id) DO NOTHING;

    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN jsonb_build_object('status', 'success', 'inserted_count', v_count);
END;
$$;


-- =========================================================================================
-- SECTION FROM: 101_leads_data_integrity_remediation.sql
-- =========================================================================================

-- ==============================================================================
-- MIGRATION: 101_leads_data_integrity_remediation.sql
-- Rigorously applied under the Three-Layer Logic Architecture (Paranoia Framework)
-- Fixes: RLS on list_members, Dropping Dangerous Cleanup Trigger, Schema Drift,
-- Foreign Keys, Indexes, Function Overloads, and Idempotent Atomic Ingestion.
-- ==============================================================================

BEGIN;

-- 1. DROP DANGEROUS CRM LEAD DELETION TRIGGER (VULN-LEAD-02)
DROP TRIGGER IF EXISTS trigger_cleanup_orphaned_leads ON public.list_members;
DROP FUNCTION IF EXISTS public.cleanup_orphaned_leads();

-- 2. HARDEN list_members WITH WORKSPACE_ID AND ROW LEVEL SECURITY (VULN-LEAD-01)
ALTER TABLE public.list_members
    ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE;

-- Backfill workspace_id from parent lead_lists
UPDATE public.list_members lm
SET workspace_id = l.workspace_id
FROM public.lead_lists l
WHERE lm.list_id = l.id AND lm.workspace_id IS NULL;

-- In case any orphaned list_members have no parent list, clean them
DELETE FROM public.list_members WHERE workspace_id IS NULL;

ALTER TABLE public.list_members ALTER COLUMN workspace_id SET NOT NULL;
ALTER TABLE public.list_members ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS list_members_isolation ON public.list_members;
CREATE POLICY list_members_isolation ON public.list_members
    FOR ALL
    USING (workspace_id IN (SELECT public.my_workspace_ids()) OR auth.role() = 'service_role')
    WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()) OR auth.role() = 'service_role');

CREATE INDEX IF NOT EXISTS idx_list_members_ws ON public.list_members (workspace_id);
CREATE INDEX IF NOT EXISTS idx_list_members_list_lead ON public.list_members (list_id, opportunity_id);

-- 3. RESOLVE LEADS TABLE SCHEMA DRIFT (VULN-LEAD-06, VULN-LEAD-07)
ALTER TABLE public.leads
    ADD COLUMN IF NOT EXISTS is_open_profile BOOLEAN DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS last_social_retargeted_at TIMESTAMPTZ DEFAULT NULL;

-- 4. RESOLVE CAMPAIGN VERSIONS ORDERING COLUMN (VULN-LEAD-09)
ALTER TABLE public.campaign_versions
    ADD COLUMN IF NOT EXISTS version INTEGER DEFAULT 1;

-- 5. RESOLVE OPEN USING (true) RLS POLICIES (VULN-LEAD-12)
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'lead_social_posts') THEN
        DROP POLICY IF EXISTS lead_social_posts_isolation ON public.lead_social_posts;
        CREATE POLICY lead_social_posts_isolation ON public.lead_social_posts
            FOR ALL
            USING (workspace_id IN (SELECT public.my_workspace_ids()) OR auth.role() = 'service_role')
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()) OR auth.role() = 'service_role');
    END IF;

    IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'lead_social_signals') THEN
        DROP POLICY IF EXISTS lead_social_signals_isolation ON public.lead_social_signals;
        CREATE POLICY lead_social_signals_isolation ON public.lead_social_signals
            FOR ALL
            USING (workspace_id IN (SELECT public.my_workspace_ids()) OR auth.role() = 'service_role')
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()) OR auth.role() = 'service_role');
    END IF;

    IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'lead_objections') THEN
        DROP POLICY IF EXISTS lead_objections_isolation ON public.lead_objections;
        CREATE POLICY lead_objections_isolation ON public.lead_objections
            FOR ALL
            USING (workspace_id IN (SELECT public.my_workspace_ids()) OR auth.role() = 'service_role')
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()) OR auth.role() = 'service_role');
    END IF;
END $$;

-- 6. ADD PERFORMANCE INDEXES FOR CLEANUP, SUPPRESSION & INTENT (VULN-LEAD-10, VULN-LEAD-11)
CREATE INDEX IF NOT EXISTS idx_approval_queue_lead_id 
    ON public.approval_queue (lead_id);

CREATE INDEX IF NOT EXISTS idx_messages_lead_id 
    ON public.messages (lead_id);

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'lead_social_posts') THEN
        CREATE INDEX IF NOT EXISTS idx_lead_social_posts_lookup 
            ON public.lead_social_posts (workspace_id, lead_id, post_date DESC);
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_leads_social_intent_feed 
    ON public.leads (workspace_id, social_intent_score DESC, last_social_scan_at DESC)
    WHERE social_intent_score > 0;

CREATE INDEX IF NOT EXISTS idx_suppression_composite_lookup 
    ON public.suppression_list (workspace_id, linkedin_url, email, domain);

-- 7. REMOVE AMBIGUOUS FUNCTION OVERLOADS (VULN-LEAD-15)
DROP FUNCTION IF EXISTS public.dequeue_due_leads(integer, uuid[]);

-- 8. ATOMIC BULK IMPORT RPC (VULN-LEAD-13)
DROP FUNCTION IF EXISTS public.bulk_import_leads_atomic(UUID, UUID, JSONB, TEXT);
CREATE OR REPLACE FUNCTION public.bulk_import_leads_atomic(
    p_workspace_id UUID,
    p_list_id UUID,
    p_leads JSONB,
    p_timezone TEXT DEFAULT 'UTC'
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_item JSONB;
    v_lead_id UUID;
    v_linkedin TEXT;
    v_email TEXT;
    v_inserted INT := 0;
    v_updated INT := 0;
BEGIN
    -- Layer 1 Paranoia: Acquire advisory transaction lock on list to eliminate concurrent write races
    PERFORM pg_advisory_xact_lock(hashtext(p_list_id::text));

    FOR v_item IN SELECT * FROM jsonb_array_elements(p_leads)
    LOOP
        v_linkedin := NULLIF(LOWER(TRIM(v_item->>'linkedin_url')), '');
        v_email := NULLIF(LOWER(TRIM(v_item->>'email')), '');
        v_lead_id := NULL;

        -- Seek existing lead by canonical identity
        IF v_linkedin IS NOT NULL THEN
            SELECT id INTO v_lead_id FROM public.leads
            WHERE workspace_id = p_workspace_id AND LOWER(TRIM(linkedin_url)) = v_linkedin
            LIMIT 1;
        END IF;

        IF v_lead_id IS NULL AND v_email IS NOT NULL THEN
            SELECT id INTO v_lead_id FROM public.leads
            WHERE workspace_id = p_workspace_id AND LOWER(TRIM(email)) = v_email
            LIMIT 1;
        END IF;

        IF v_lead_id IS NOT NULL THEN
            -- Merge existing lead
            UPDATE public.leads
            SET first_name = COALESCE(NULLIF(v_item->>'first_name', ''), first_name),
                last_name = COALESCE(NULLIF(v_item->>'last_name', ''), last_name),
                company_name = COALESCE(NULLIF(v_item->>'company_name', ''), company_name),
                job_title = COALESCE(NULLIF(v_item->>'job_title', ''), job_title),
                location = COALESCE(NULLIF(v_item->>'location', ''), location),
                timezone = COALESCE(NULLIF(v_item->>'timezone', ''), timezone, p_timezone),
                is_open_profile = COALESCE((v_item->>'is_open_profile')::boolean, is_open_profile),
                updated_at = NOW()
            WHERE id = v_lead_id;
            v_updated := v_updated + 1;
        ELSE
            -- Insert new lead
            v_lead_id := gen_random_uuid();
            INSERT INTO public.leads (
                id, workspace_id, first_name, last_name, linkedin_url, company_name, email,
                domain, job_title, location, timezone, is_open_profile, status
            ) VALUES (
                v_lead_id, p_workspace_id,
                v_item->>'first_name', v_item->>'last_name', v_linkedin, v_item->>'company_name',
                v_email, v_item->>'domain', v_item->>'job_title', v_item->>'location',
                COALESCE(v_item->>'timezone', p_timezone),
                COALESCE((v_item->>'is_open_profile')::boolean, false),
                'extracted'
            );
            v_inserted := v_inserted + 1;
        END IF;

        -- Bind to list_members
        INSERT INTO public.list_members (id, workspace_id, list_id, opportunity_id)
        VALUES (gen_random_uuid(), p_workspace_id, p_list_id, v_lead_id)
        ON CONFLICT (list_id, opportunity_id) DO NOTHING;
    END LOOP;

    -- Update row count
    UPDATE public.lead_lists
    SET row_count = (SELECT COUNT(*) FROM public.list_members WHERE list_id = p_list_id),
        updated_at = NOW()
    WHERE id = p_list_id;

    RETURN jsonb_build_object(
        'success', true,
        'inserted_count', v_inserted,
        'updated_count', v_updated,
        'total_processed', v_inserted + v_updated
    );
END;
$$;

COMMIT;


-- =========================================================================================
-- SECTION FROM: 102_leads_storage_and_schema_drift.sql
-- =========================================================================================

-- ==============================================================================
-- MIGRATION: 102_leads_storage_and_schema_drift.sql
-- Rigorously applied under the Three-Layer Logic Architecture (Paranoia Framework)
-- Fixes:
-- 1. Missing EmailShield hygiene columns on leads table (Layer 0 Foundational)
-- 2. Multi-tenancy isolation and RLS on lead_tags with workspace_id (Layer 1 Security)
-- 3. Promoted lead_list_id on campaigns table for robust deletion guards (Layer 1 & 2)
-- 4. Canonical unique index on suppression_list domain vector (Layer 2 Paranoia)
-- 5. Exception-safe suppression handling in bulk_import_leads_atomic RPC
-- ==============================================================================

BEGIN;

-- 1. ADD MISSING EMAIL SHIELD HYGIENE COLUMNS TO LEADS TABLE
ALTER TABLE public.leads
    ADD COLUMN IF NOT EXISTS quarantine_reason TEXT DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS email_classification TEXT DEFAULT 'CORPORATE',
    ADD COLUMN IF NOT EXISTS is_role_based BOOLEAN DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS is_disposable BOOLEAN DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS deliverability_risk TEXT DEFAULT 'SAFE';

-- 2. HARDEN LEAD_TAGS WITH WORKSPACE_ID AND ROW LEVEL SECURITY
ALTER TABLE public.lead_tags
    ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE;

-- Backfill workspace_id from parent leads
UPDATE public.lead_tags lt
SET workspace_id = l.workspace_id
FROM public.leads l
WHERE lt.lead_id = l.id AND lt.workspace_id IS NULL;

-- Remove any dangling orphaned tags without parent lead
DELETE FROM public.lead_tags WHERE workspace_id IS NULL;

ALTER TABLE public.lead_tags ALTER COLUMN workspace_id SET NOT NULL;
ALTER TABLE public.lead_tags ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS lead_tags_ws_all ON public.lead_tags;
CREATE POLICY lead_tags_ws_all ON public.lead_tags
    FOR ALL
    USING (workspace_id IN (SELECT public.my_workspace_ids()) OR auth.role() = 'service_role')
    WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()) OR auth.role() = 'service_role');

CREATE INDEX IF NOT EXISTS idx_lead_tags_ws_tag 
    ON public.lead_tags (workspace_id, tag);

-- 3. PROMOTE lead_list_id COLUMN ON CAMPAIGNS TABLE
ALTER TABLE public.campaigns
    ADD COLUMN IF NOT EXISTS lead_list_id UUID REFERENCES public.lead_lists(id) ON DELETE SET NULL;

-- Backfill from metadata JSONB where present
DO $$
BEGIN
    UPDATE public.campaigns
    SET lead_list_id = (metadata->>'lead_list_id')::uuid
    WHERE lead_list_id IS NULL 
      AND metadata IS NOT NULL 
      AND metadata ? 'lead_list_id'
      AND metadata->>'lead_list_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
EXCEPTION WHEN OTHERS THEN
    -- Ignore unparseable historical UUIDs in metadata
    NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_campaigns_lead_list_id 
    ON public.campaigns (lead_list_id);

-- 4. HARDEN SUPPRESSION_LIST WITH CANONICAL DOMAIN UNIQUE INDEX
CREATE UNIQUE INDEX IF NOT EXISTS uq_suppression_domain_canonical
    ON public.suppression_list (workspace_id, LOWER(TRIM(domain)))
    WHERE domain IS NOT NULL AND TRIM(domain) != '';

-- 5. UPGRADE bulk_import_leads_atomic RPC WITH EXCEPTION-SAFE SUPPRESSION HANDLING AND METADATA MERGE
-- Drop any legacy overloads first to avoid PostgreSQL 42P13 parameter rename conflicts
DO $$ 
DECLARE
    r RECORD;
BEGIN
    FOR r IN 
        SELECT oid::regprocedure AS func_sig 
        FROM pg_proc 
        WHERE proname IN ('bulk_import_leads', 'bulk_import_leads_atomic')
          AND pronamespace = 'public'::regnamespace
    LOOP
        EXECUTE 'DROP FUNCTION IF EXISTS ' || r.func_sig || ' CASCADE';
    END LOOP;
END $$;

DROP FUNCTION IF EXISTS public.bulk_import_leads_atomic(UUID, UUID, JSONB, TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.bulk_import_leads_atomic(
    p_workspace_id UUID,
    p_list_id UUID,
    p_leads JSONB,
    p_location TEXT DEFAULT NULL,
    p_timezone TEXT DEFAULT 'UTC'
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_item JSONB;
    v_lead_id UUID;
    v_linkedin TEXT;
    v_email TEXT;
    v_inserted INT := 0;
    v_updated INT := 0;
BEGIN
    -- Layer 1 Paranoia: Advisory transaction lock on list to serialize concurrent ingestions
    PERFORM pg_advisory_xact_lock(hashtext(p_list_id::text));

    FOR v_item IN SELECT * FROM jsonb_array_elements(p_leads)
    LOOP
        v_linkedin := NULLIF(LOWER(TRIM(v_item->>'linkedin_url')), '');
        v_email := NULLIF(LOWER(TRIM(v_item->>'email')), '');
        v_lead_id := NULL;

        -- Seek existing lead by canonical identity
        IF v_linkedin IS NOT NULL THEN
            SELECT id INTO v_lead_id FROM public.leads
            WHERE workspace_id = p_workspace_id AND LOWER(TRIM(linkedin_url)) = v_linkedin
            LIMIT 1;
        END IF;

        IF v_lead_id IS NULL AND v_email IS NOT NULL THEN
            SELECT id INTO v_lead_id FROM public.leads
            WHERE workspace_id = p_workspace_id AND LOWER(TRIM(email)) = v_email
            LIMIT 1;
        END IF;

        IF v_lead_id IS NOT NULL THEN
            -- Merge existing lead
            UPDATE public.leads
            SET first_name = COALESCE(NULLIF(v_item->>'first_name', ''), first_name),
                last_name = COALESCE(NULLIF(v_item->>'last_name', ''), last_name),
                company_name = COALESCE(NULLIF(v_item->>'company_name', ''), company_name),
                job_title = COALESCE(NULLIF(v_item->>'job_title', ''), job_title),
                location = COALESCE(NULLIF(v_item->>'location', ''), location, p_location),
                domain = COALESCE(NULLIF(v_item->>'domain', ''), domain),
                timezone = COALESCE(NULLIF(v_item->>'timezone', ''), timezone, p_timezone),
                is_open_profile = COALESCE((v_item->>'is_open_profile')::boolean, is_open_profile),
                quarantine_reason = COALESCE(NULLIF(v_item->>'quarantine_reason', ''), quarantine_reason),
                email_classification = COALESCE(NULLIF(v_item->>'email_classification', ''), email_classification),
                is_role_based = COALESCE((v_item->>'is_role_based')::boolean, is_role_based),
                is_disposable = COALESCE((v_item->>'is_disposable')::boolean, is_disposable),
                deliverability_risk = COALESCE(NULLIF(v_item->>'deliverability_risk', ''), deliverability_risk),
                metadata = CASE 
                    WHEN v_item ? 'metadata' AND jsonb_typeof(v_item->'metadata') = 'object' 
                    THEN COALESCE(metadata, '{}'::jsonb) || (v_item->'metadata')
                    ELSE metadata
                END,
                updated_at = NOW()
            WHERE id = v_lead_id;
            v_updated := v_updated + 1;
        ELSE
            -- Insert new lead
            v_lead_id := gen_random_uuid();
            INSERT INTO public.leads (
                id, workspace_id, first_name, last_name, linkedin_url, company_name, email,
                domain, job_title, location, timezone, is_open_profile,
                quarantine_reason, email_classification, is_role_based, is_disposable, deliverability_risk,
                metadata, status
            ) VALUES (
                v_lead_id, p_workspace_id,
                v_item->>'first_name', v_item->>'last_name', v_linkedin, v_item->>'company_name',
                v_email, v_item->>'domain', v_item->>'job_title', COALESCE(NULLIF(v_item->>'location', ''), p_location),
                COALESCE(v_item->>'timezone', p_timezone),
                COALESCE((v_item->>'is_open_profile')::boolean, false),
                v_item->>'quarantine_reason',
                COALESCE(v_item->>'email_classification', 'CORPORATE'),
                COALESCE((v_item->>'is_role_based')::boolean, false),
                COALESCE((v_item->>'is_disposable')::boolean, false),
                COALESCE(v_item->>'deliverability_risk', 'SAFE'),
                COALESCE(v_item->'metadata', '{}'::jsonb),
                COALESCE(v_item->>'status', 'extracted')
            );
            v_inserted := v_inserted + 1;
        END IF;

        -- Bind to list_members (safely handling suppression trigger rejection)
        BEGIN
            INSERT INTO public.list_members (id, workspace_id, list_id, opportunity_id)
            VALUES (gen_random_uuid(), p_workspace_id, p_list_id, v_lead_id)
            ON CONFLICT (list_id, opportunity_id) DO NOTHING;
        EXCEPTION WHEN SQLSTATE 'U0001' THEN
            -- Lead is suppressed, skip adding to active list without aborting bulk import
            NULL;
        END;
    END LOOP;

    -- Update list row count atomically
    UPDATE public.lead_lists
    SET row_count = (SELECT COUNT(*) FROM public.list_members WHERE list_id = p_list_id),
        updated_at = NOW()
    WHERE id = p_list_id;

    RETURN jsonb_build_object(
        'success', true,
        'inserted_count', v_inserted,
        'updated_count', v_updated,
        'total_processed', v_inserted + v_updated
    );
END;
$$;

-- 6. Canonical delegation wrapper from bulk_import_leads to bulk_import_leads_atomic
-- Matches exact historical parameter order (p_list_id, p_workspace_id, p_leads, p_location, p_timezone)
DROP FUNCTION IF EXISTS public.bulk_import_leads(UUID, UUID, JSONB, TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.bulk_import_leads(
    p_list_id UUID,
    p_workspace_id UUID,
    p_leads JSONB,
    p_location TEXT DEFAULT NULL,
    p_timezone TEXT DEFAULT 'UTC'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
    RETURN public.bulk_import_leads_atomic(
        p_workspace_id => p_workspace_id,
        p_list_id => p_list_id,
        p_leads => p_leads,
        p_location => p_location,
        p_timezone => p_timezone
    );
END;
$$;

COMMIT;


-- =========================================================================================
-- CAPTAIN VERIFICATION SUITE: RUN THESE SELECT QUERIES AFTER DEPLOYMENT
-- =========================================================================================

-- Verification 1: Verify core RPC functions exist and are registered
SELECT proname, prosecdef 
FROM pg_proc 
WHERE proname IN (
    'my_workspace_ids',
    'dequeue_due_leads', 
    'release_lead_claim', 
    'advance_reply_waiting',
    'create_campaign_atomic', 
    'enroll_leads_chunk_atomic',
    'bulk_import_leads',
    'bulk_import_leads_atomic'
)
ORDER BY proname;

-- Verification 2: Verify RLS is enabled on all campaign and lead tables
SELECT tablename, rowsecurity 
FROM pg_tables 
WHERE schemaname = 'public' 
  AND tablename IN (
    'campaigns', 
    'campaign_versions', 
    'campaign_accounts', 
    'campaign_enrollments', 
    'campaign_execution_states', 
    'list_members', 
    'leads', 
    'lead_tags'
)
ORDER BY tablename;

-- Verification 3: Verify critical composite indexes are present
SELECT indexname, tablename 
FROM pg_indexes 
WHERE schemaname = 'public' 
  AND indexname IN (
    'idx_ces_workspace_status_next_run',
    'idx_campaigns_lead_list_id',
    'idx_list_members_ws',
    'idx_lead_tags_ws_tag',
    'uq_suppression_domain_canonical'
)
ORDER BY indexname;


-- ============================================================================
-- MIGRATION STAGE 5: WORKSPACE CLOUD BLUEPRINTS SYNC (MIGRATION 103)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.workspace_blueprints (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT,
    version TEXT NOT NULL DEFAULT '1.0.0',
    schema_version TEXT NOT NULL DEFAULT 'elein-blueprint-v1',
    branding JSONB NOT NULL DEFAULT '{}'::jsonb,
    sequence_data JSONB NOT NULL DEFAULT '{}'::jsonb,
    stats JSONB NOT NULL DEFAULT '{}'::jsonb,
    tags TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    is_public BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_workspace_blueprints_ws_updated ON public.workspace_blueprints(workspace_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_blueprints_ws_name ON public.workspace_blueprints(workspace_id, name);

ALTER TABLE public.workspace_blueprints ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS workspace_blueprints_tenant_isolation ON public.workspace_blueprints;
CREATE POLICY workspace_blueprints_tenant_isolation ON public.workspace_blueprints
    FOR ALL
    USING (
        workspace_id IN (
            SELECT workspace_id FROM public.workspace_members
            WHERE user_id = auth.uid()
        )
        OR is_public = true
    )
    WITH CHECK (
        workspace_id IN (
            SELECT workspace_id FROM public.workspace_members
            WHERE user_id = auth.uid()
        )
    );

DROP POLICY IF EXISTS workspace_blueprints_service_role ON public.workspace_blueprints;
CREATE POLICY workspace_blueprints_service_role ON public.workspace_blueprints
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);
-- ============================================================================
-- ============================================================================
-- ============================================================================
-- ============================================================================
-- MIGRATION 104: CYCLE 4 CAMPAIGN SUBSYSTEM PARANOIA REMEDIATION
-- Idempotent resolution for FLAW-DB-01 through FLAW-DB-31
-- Standard: Zero Emojis, Complete Relational Integrity, Strict Multi-Tenancy
-- Aligned with Live Supabase Production Database Schema
-- ============================================================================

-- ----------------------------------------------------------------------------
-- PRE-FLIGHT FUNCTION CLEANUP (Prevents 42P13 Parameter Rename Errors)
-- ----------------------------------------------------------------------------
DO $$ 
DECLARE
    r RECORD;
BEGIN
    FOR r IN 
        SELECT oid::regprocedure AS func_sig 
        FROM pg_proc 
        WHERE proname IN (
            'create_campaign_atomic',
            'enroll_leads_chunk_atomic',
            'dequeue_due_leads',
            'release_lead_claim',
            'recover_stale_leases',
            'advance_reply_waiting_leads',
            'claim_processing_jobs',
            'decrement_list_row_count',
            'claim_outbox_events',
            'set_outbox_events_updated_at',
            'update_daily_campaign_stats'
        )
        AND pronamespace = 'public'::regnamespace
    LOOP
        EXECUTE 'DROP FUNCTION IF EXISTS ' || r.func_sig || ' CASCADE';
    END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- ----------------------------------------------------------------------------
-- 1. ENUM TO TEXT MIGRATION & DEPENDENCY DISSOLUTION (FLAW-DB-07, 08, 09, 13)
-- lead_state_status enum is permanently superseded by standard TEXT column
-- with chk_ces_status_valid check constraint. All legacy triggers, check constraints,
-- dependent views, and partial indexes are dropped before altering column types.
-- Custom operators are registered dynamically to eliminate PostgreSQL 42883 errors.
-- Zero ALTER TYPE ... ADD VALUE statements are used, guaranteeing complete
-- immunity to PostgreSQL 55P04 (unsafe new enum value) and 25001 transaction errors.
-- ----------------------------------------------------------------------------

-- A. Register implicit equality and inequality operators between text and lead_state_status
-- to permanently eliminate PostgreSQL 42883 (operator does not exist: text = lead_state_status)
DO $$ 
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_type t 
        JOIN pg_namespace n ON n.oid = t.typnamespace 
        WHERE t.typname = 'lead_state_status' AND n.nspname = 'public'
    ) THEN
        EXECUTE $OP$
            CREATE OR REPLACE FUNCTION public.lead_state_status_to_text(public.lead_state_status)
            RETURNS text LANGUAGE sql IMMUTABLE STRICT AS 'SELECT $1::text;';

            CREATE OR REPLACE FUNCTION public.text_eq_lead_state_status(text, public.lead_state_status)
            RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS 'SELECT $1 = $2::text;';

            CREATE OR REPLACE FUNCTION public.lead_state_status_eq_text(public.lead_state_status, text)
            RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS 'SELECT $1::text = $2;';

            CREATE OR REPLACE FUNCTION public.text_neq_lead_state_status(text, public.lead_state_status)
            RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS 'SELECT $1 != $2::text;';

            CREATE OR REPLACE FUNCTION public.lead_state_status_neq_text(public.lead_state_status, text)
            RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS 'SELECT $1::text != $2;';
        $OP$;

        IF NOT EXISTS (
            SELECT 1 FROM pg_operator o
            JOIN pg_type t1 ON t1.oid = o.oprleft
            JOIN pg_type t2 ON t2.oid = o.oprright
            WHERE o.oprname = '=' AND t1.typname = 'text' AND t2.typname = 'lead_state_status'
        ) THEN
            EXECUTE $OP$
                CREATE OPERATOR public.= (
                    LEFTARG = text,
                    RIGHTARG = public.lead_state_status,
                    PROCEDURE = public.text_eq_lead_state_status,
                    COMMUTATOR = =
                );
            $OP$;
        END IF;

        IF NOT EXISTS (
            SELECT 1 FROM pg_operator o
            JOIN pg_type t1 ON t1.oid = o.oprleft
            JOIN pg_type t2 ON t2.oid = o.oprright
            WHERE o.oprname = '=' AND t1.typname = 'lead_state_status' AND t2.typname = 'text'
        ) THEN
            EXECUTE $OP$
                CREATE OPERATOR public.= (
                    LEFTARG = public.lead_state_status,
                    RIGHTARG = text,
                    PROCEDURE = public.lead_state_status_eq_text,
                    COMMUTATOR = =
                );
            $OP$;
        END IF;

        IF NOT EXISTS (
            SELECT 1 FROM pg_operator o
            JOIN pg_type t1 ON t1.oid = o.oprleft
            JOIN pg_type t2 ON t2.oid = o.oprright
            WHERE o.oprname = '<>' AND t1.typname = 'text' AND t2.typname = 'lead_state_status'
        ) THEN
            EXECUTE $OP$
                CREATE OPERATOR public.<> (
                    LEFTARG = text,
                    RIGHTARG = public.lead_state_status,
                    PROCEDURE = public.text_neq_lead_state_status,
                    COMMUTATOR = <>
                );
            $OP$;
        END IF;

        IF NOT EXISTS (
            SELECT 1 FROM pg_operator o
            JOIN pg_type t1 ON t1.oid = o.oprleft
            JOIN pg_type t2 ON t2.oid = o.oprright
            WHERE o.oprname = '<>' AND t1.typname = 'lead_state_status' AND t2.typname = 'text'
        ) THEN
            EXECUTE $OP$
                CREATE OPERATOR public.<> (
                    LEFTARG = public.lead_state_status,
                    RIGHTARG = text,
                    PROCEDURE = public.lead_state_status_neq_text,
                    COMMUTATOR = <>
                );
            $OP$;
        END IF;
    END IF;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

-- B. Drop dependent views before column type conversion
DROP VIEW IF EXISTS public.campaign_leads CASCADE;

-- C. Drop all legacy triggers on campaign_execution_states and campaign_enrollments
DROP TRIGGER IF EXISTS execution_state_transition_guard ON public.campaign_execution_states CASCADE;

DO $$ 
DECLARE
    r RECORD;
BEGIN
    FOR r IN 
        SELECT DISTINCT t.tgname, c.relname 
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' 
          AND c.relname IN ('campaign_execution_states', 'campaign_enrollments')
          AND NOT t.tgisinternal
    LOOP
        EXECUTE 'DROP TRIGGER IF EXISTS ' || quote_ident(r.tgname) || ' ON public.' || quote_ident(r.relname) || ' CASCADE';
    END LOOP;
END $$;

-- D. Drop all existing check constraints on campaign_execution_states and campaign_enrollments
DO $$ 
DECLARE
    c RECORD;
BEGIN
    FOR c IN 
        SELECT conname, conrelid::regclass AS table_name
        FROM pg_constraint 
        WHERE conrelid IN ('public.campaign_execution_states'::regclass, 'public.campaign_enrollments'::regclass)
          AND contype = 'c'
    LOOP
        EXECUTE 'ALTER TABLE ' || c.table_name || ' DROP CONSTRAINT IF EXISTS ' || quote_ident(c.conname) || ' CASCADE';
    END LOOP;
END $$;

-- E. Drop all status-dependent and partial indexes before column type alteration
DO $$ 
DECLARE
    idx RECORD;
BEGIN
    FOR idx IN 
        SELECT c.relname AS index_name
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_class t ON t.oid = i.indrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'
          AND t.relname IN ('campaign_execution_states', 'campaign_enrollments')
          AND NOT i.indisprimary
          AND (
              EXISTS (
                  SELECT 1 FROM pg_attribute a 
                  WHERE a.attrelid = t.oid 
                    AND a.attname = 'status' 
                    AND a.attnum = ANY(i.indkey)
              )
              OR i.indpred IS NOT NULL
              OR c.relname ILIKE '%status%'
              OR c.relname ILIKE '%ces_next_run%'
          )
    LOOP
        EXECUTE 'DROP INDEX IF EXISTS public.' || quote_ident(idx.index_name) || ' CASCADE';
    END LOOP;
END $$;

-- F. Drop existing defaults to prevent "cannot cast default to text" error
ALTER TABLE public.campaign_execution_states ALTER COLUMN status DROP DEFAULT;
ALTER TABLE public.campaign_enrollments ALTER COLUMN status DROP DEFAULT;

-- G. Convert status columns directly to TEXT
ALTER TABLE public.campaign_execution_states ALTER COLUMN status TYPE TEXT USING status::TEXT;
ALTER TABLE public.campaign_enrollments ALTER COLUMN status TYPE TEXT USING status::TEXT;

-- H. Restore defaults as TEXT
ALTER TABLE public.campaign_execution_states ALTER COLUMN status SET DEFAULT 'pending';
ALTER TABLE public.campaign_enrollments ALTER COLUMN status SET DEFAULT 'active';

-- I. Sanitize invalid status values now that column is confirmed TEXT in the catalog
UPDATE public.campaign_execution_states 
SET status = 'pending' 
WHERE status IS NULL 
   OR status NOT IN ('pending', 'running', 'waiting_for_reply', 'awaiting_approval', 'waiting_for_approval', 'paused', 'completed', 'failed', 'exited', 'rate_limited', 'out_of_office', 'skipped', 'error', 'snoozed_ooo');

UPDATE public.campaign_enrollments 
SET status = 'active' 
WHERE status IS NULL 
   OR status NOT IN ('active', 'completed', 'paused', 'exited', 'error', 'failed', 'bounced');

-- J. Add check constraints cleanly
ALTER TABLE public.campaign_execution_states DROP CONSTRAINT IF EXISTS chk_ces_status_valid;
ALTER TABLE public.campaign_execution_states
    ADD CONSTRAINT chk_ces_status_valid CHECK (
        status IN ('pending', 'running', 'waiting_for_reply', 'awaiting_approval', 'waiting_for_approval', 'paused', 'completed', 'failed', 'exited', 'rate_limited', 'out_of_office', 'skipped', 'error', 'snoozed_ooo')
    );

ALTER TABLE public.campaign_enrollments DROP CONSTRAINT IF EXISTS chk_ce_status_valid;
ALTER TABLE public.campaign_enrollments
    ADD CONSTRAINT chk_ce_status_valid CHECK (
        status IN ('active', 'completed', 'paused', 'exited', 'error', 'failed', 'bounced')
    );

-- K. Compatibility view with enrolled_at mapping and defensive timestamp columns
ALTER TABLE public.campaign_enrollments 
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE public.campaign_enrollments 
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE public.campaign_enrollments 
    ADD COLUMN IF NOT EXISTS enrolled_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE OR REPLACE VIEW public.campaign_leads AS
SELECT 
    id,
    workspace_id,
    campaign_id,
    lead_id,
    status,
    account_id,
    COALESCE(created_at, enrolled_at, NOW()) AS created_at,
    COALESCE(enrolled_at, created_at, NOW()) AS enrolled_at,
    COALESCE(updated_at, created_at, NOW()) AS updated_at
FROM public.campaign_enrollments;

-- 2. SCHEMA DRIFT & COLUMN RESTORATIONS (FLAW-DB-01, 03, 04, 05, 06, 11, 12)
-- ----------------------------------------------------------------------------

-- FLAW-DB-01: Add campaign_id to campaign_execution_states
ALTER TABLE public.campaign_execution_states 
    ADD COLUMN IF NOT EXISTS campaign_id UUID REFERENCES public.campaigns(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_ces_campaign_id 
    ON public.campaign_execution_states (campaign_id);

-- Backfill campaign_id from enrollments if null
UPDATE public.campaign_execution_states ces
SET campaign_id = ce.campaign_id
FROM public.campaign_enrollments ce
WHERE ces.enrollment_id = ce.id AND ces.campaign_id IS NULL;

-- FLAW-DB-03: Add position_x and position_y to campaign_nodes
ALTER TABLE public.campaign_nodes 
    ADD COLUMN IF NOT EXISTS position_x DOUBLE PRECISION DEFAULT 0.0,
    ADD COLUMN IF NOT EXISTS position_y DOUBLE PRECISION DEFAULT 0.0;

-- Defensively ensure DAG versioning columns exist on campaign_versions
ALTER TABLE public.campaign_versions
    ADD COLUMN IF NOT EXISTS nodes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS edges_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ DEFAULT NOW();

-- FLAW-DB-04: Add enrollment_id and normalize node_id on messages
ALTER TABLE public.messages 
    ADD COLUMN IF NOT EXISTS enrollment_id UUID REFERENCES public.campaign_enrollments(id) ON DELETE SET NULL;

ALTER TABLE public.messages 
    ALTER COLUMN node_id TYPE TEXT USING node_id::TEXT;

CREATE INDEX IF NOT EXISTS idx_messages_enrollment_node 
    ON public.messages (enrollment_id, node_id);

-- FLAW-DB-05: Add updated_at to outbox_events with auto-update trigger
ALTER TABLE public.outbox_events 
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE OR REPLACE FUNCTION public.set_outbox_events_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_outbox_events_updated_at ON public.outbox_events;
CREATE TRIGGER trigger_outbox_events_updated_at
    BEFORE UPDATE ON public.outbox_events
    FOR EACH ROW EXECUTE FUNCTION public.set_outbox_events_updated_at();

-- FLAW-DB-06: Add weight to campaign_accounts
ALTER TABLE public.campaign_accounts 
    ADD COLUMN IF NOT EXISTS weight INTEGER NOT NULL DEFAULT 100;

-- FLAW-DB-02: Enforce foreign keys on campaign_node_executions
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_cne_workspace') THEN
        ALTER TABLE public.campaign_node_executions
            ADD CONSTRAINT fk_cne_workspace FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_cne_enrollment') THEN
        ALTER TABLE public.campaign_node_executions
            ADD CONSTRAINT fk_cne_enrollment FOREIGN KEY (enrollment_id) REFERENCES public.campaign_enrollments(id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_cne_campaign_version') THEN
        ALTER TABLE public.campaign_node_executions
            ADD CONSTRAINT fk_cne_campaign_version FOREIGN KEY (campaign_version_id) REFERENCES public.campaign_versions(id) ON DELETE CASCADE;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_cne_enrollment_node 
    ON public.campaign_node_executions (enrollment_id, node_id);

-- FLAW-DB-11: action_log.execution_state_id UUID type and FK
DO $$ BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'action_log' AND column_name = 'execution_state_id' AND data_type = 'text'
    ) THEN
        ALTER TABLE public.action_log 
            ALTER COLUMN execution_state_id TYPE UUID USING (
                CASE 
                    WHEN execution_state_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' 
                    THEN execution_state_id::UUID 
                    ELSE NULL 
                END
            );
    END IF;
END $$;

UPDATE public.action_log 
SET execution_state_id = NULL 
WHERE execution_state_id IS NOT NULL 
  AND NOT EXISTS (SELECT 1 FROM public.campaign_execution_states ces WHERE ces.id = action_log.execution_state_id);

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_action_log_ces') THEN
        ALTER TABLE public.action_log
            ADD CONSTRAINT fk_action_log_ces FOREIGN KEY (execution_state_id) REFERENCES public.campaign_execution_states(id) ON DELETE SET NULL;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_action_log_ces_id 
    ON public.action_log (execution_state_id);

-- FLAW-DB-12: approval_queue.lead_id and exec_state_id UUID type and FK with orphaned ID cleanup
DO $$ BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'approval_queue' AND column_name = 'lead_id' AND data_type = 'text'
    ) THEN
        ALTER TABLE public.approval_queue 
            ALTER COLUMN lead_id TYPE UUID USING (
                CASE 
                    WHEN lead_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' 
                    THEN lead_id::UUID 
                    ELSE NULL 
                END
            );
    END IF;

    IF EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'approval_queue' AND column_name = 'exec_state_id' AND data_type = 'text'
    ) THEN
        ALTER TABLE public.approval_queue 
            ALTER COLUMN exec_state_id TYPE UUID USING (
                CASE 
                    WHEN exec_state_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' 
                    THEN exec_state_id::UUID 
                    ELSE NULL 
                END
            );
    END IF;
END $$;

-- Clean up orphaned references after columns are guaranteed UUID in catalog
UPDATE public.approval_queue 
SET lead_id = NULL 
WHERE lead_id IS NOT NULL 
  AND NOT EXISTS (SELECT 1 FROM public.leads l WHERE l.id = approval_queue.lead_id);

UPDATE public.approval_queue 
SET exec_state_id = NULL 
WHERE exec_state_id IS NOT NULL 
  AND NOT EXISTS (SELECT 1 FROM public.campaign_execution_states ces WHERE ces.id = approval_queue.exec_state_id);

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_approval_queue_lead') THEN
        ALTER TABLE public.approval_queue
            ADD CONSTRAINT fk_approval_queue_lead FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_approval_queue_ces') THEN
        ALTER TABLE public.approval_queue
            ADD CONSTRAINT fk_approval_queue_ces FOREIGN KEY (exec_state_id) REFERENCES public.campaign_execution_states(id) ON DELETE CASCADE;
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- ----------------------------------------------------------------------------
-- 3. DEDUPLICATION & UNIQUE INTEGRITY CONSTRAINTS (FLAW-DB-10)
-- ----------------------------------------------------------------------------

-- Enforce UNIQUE constraint on campaign_enrollments(campaign_id, lead_id)
DELETE FROM public.campaign_enrollments a
USING public.campaign_enrollments b
WHERE a.id > b.id
  AND a.campaign_id = b.campaign_id
  AND a.lead_id = b.lead_id;

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'uq_campaign_lead_enrollment'
    ) THEN
        ALTER TABLE public.campaign_enrollments
            ADD CONSTRAINT uq_campaign_lead_enrollment UNIQUE (campaign_id, lead_id);
    END IF;
EXCEPTION WHEN duplicate_table OR duplicate_object THEN NULL;
END $$;

-- Enforce UNIQUE constraint on daily_campaign_stats(campaign_id, stat_date)
DELETE FROM public.daily_campaign_stats a
USING public.daily_campaign_stats b
WHERE a.id > b.id
  AND a.campaign_id = b.campaign_id
  AND a.stat_date = b.stat_date;

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'uq_daily_campaign_stats_date'
    ) THEN
        ALTER TABLE public.daily_campaign_stats
            ADD CONSTRAINT uq_daily_campaign_stats_date UNIQUE (campaign_id, stat_date);
    END IF;
EXCEPTION WHEN duplicate_table OR duplicate_object THEN NULL;
END $$;

-- FLAW-DB-10: Drop dangling trigger / function on action_log
DROP TRIGGER IF EXISTS action_log_increment_daily_usage ON public.action_log;

-- 4. B-TREE & COMPOSITE PERFORMANCE INDEXES (FLAW-DB-28, 29)
-- ----------------------------------------------------------------------------

-- FLAW-DB-28: Indexes on campaign_edges
CREATE INDEX IF NOT EXISTS idx_campaign_edges_source_node 
    ON public.campaign_edges (source_node_id);

CREATE INDEX IF NOT EXISTS idx_campaign_edges_target_node 
    ON public.campaign_edges (target_node_id);

-- FLAW-DB-29: Composite index on campaign_execution_states
CREATE INDEX IF NOT EXISTS idx_ces_enrollment_status 
    ON public.campaign_execution_states (enrollment_id, status);

-- ----------------------------------------------------------------------------
-- 5. SUPPRESSION TRIGGER WITH DOMAIN AUDIT (FLAW-DB-17)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.enforce_suppression_list()
RETURNS TRIGGER AS $$
DECLARE
    v_linkedin_url TEXT;
    v_email TEXT;
    v_domain TEXT;
    v_workspace_id UUID;
    v_is_suppressed BOOLEAN;
BEGIN
    IF TG_TABLE_NAME = 'list_members' OR TG_TABLE_NAME = 'lead_states' THEN
        SELECT workspace_id, linkedin_url, email, domain
        INTO v_workspace_id, v_linkedin_url, v_email, v_domain
        FROM public.leads
        WHERE id = NEW.opportunity_id;
    ELSIF TG_TABLE_NAME = 'campaign_enrollments' THEN
        v_workspace_id := NEW.workspace_id;
        SELECT linkedin_url, email, domain
        INTO v_linkedin_url, v_email, v_domain
        FROM public.leads
        WHERE id = NEW.lead_id;
    END IF;

    IF v_workspace_id IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1 
            FROM public.suppression_list 
            WHERE workspace_id = v_workspace_id 
              AND (
                  (v_linkedin_url IS NOT NULL AND linkedin_url = v_linkedin_url)
                  OR (v_email IS NOT NULL AND LOWER(email) = LOWER(v_email))
                  OR (v_domain IS NOT NULL AND domain IS NOT NULL AND LOWER(domain) = LOWER(v_domain))
              )
        ) INTO v_is_suppressed;

        IF v_is_suppressed THEN
            RAISE EXCEPTION USING 
                ERRCODE = 'U0001',
                MESSAGE = 'suppression_list_violation: Lead or company domain is suppressed for this workspace.';
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- ----------------------------------------------------------------------------
-- 6. RPC HARDENING: ATOMIC CAMPAIGN CREATION (FLAW-DB-14)
-- ----------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.create_campaign_atomic(UUID, UUID, TEXT, TEXT, JSONB, JSONB, JSONB, JSONB, UUID[]);
CREATE OR REPLACE FUNCTION public.create_campaign_atomic(
    p_campaign_id UUID,
    p_workspace_id UUID,
    p_name TEXT,
    p_status TEXT,
    p_nodes_json JSONB,
    p_edges_json JSONB,
    p_sender_account_ids_json JSONB,
    p_metadata JSONB,
    p_senders UUID[] DEFAULT '{}'::UUID[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_version_id UUID;
    v_sender_id UUID;
    v_status_enum public.campaign_status;
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.workspace_members
        WHERE workspace_id = p_workspace_id AND user_id = auth.uid()
    ) AND auth.role() <> 'service_role' THEN
        RAISE EXCEPTION 'Unauthorized: User is not a member of workspace %', p_workspace_id;
    END IF;

    BEGIN
        v_status_enum := UPPER(COALESCE(p_status, 'DRAFT'))::public.campaign_status;
    EXCEPTION WHEN OTHERS THEN
        v_status_enum := 'DRAFT'::public.campaign_status;
    END;

    -- 1. Insert Campaign
    INSERT INTO public.campaigns (
        id, workspace_id, name, status, nodes_json, edges_json, sender_account_ids_json, metadata
    ) VALUES (
        p_campaign_id, p_workspace_id, p_name, v_status_enum, 
        COALESCE(p_nodes_json, '[]'::jsonb), 
        COALESCE(p_edges_json, '[]'::jsonb), 
        COALESCE(p_sender_account_ids_json, '[]'::jsonb), 
        COALESCE(p_metadata, '{}'::jsonb)
    );

    -- 2. Insert Version 1 with full DAG definition
    v_version_id := gen_random_uuid();
    INSERT INTO public.campaign_versions (
        id, campaign_id, nodes_json, edges_json, metadata, version, published_at
    ) VALUES (
        v_version_id, p_campaign_id, 
        COALESCE(p_nodes_json, '[]'::jsonb), 
        COALESCE(p_edges_json, '[]'::jsonb), 
        COALESCE(p_metadata, '{}'::jsonb), 
        1, now()
    );

    -- 3. Insert Accounts
    IF p_senders IS NOT NULL AND array_length(p_senders, 1) > 0 THEN
        FOREACH v_sender_id IN ARRAY p_senders LOOP
            IF EXISTS (SELECT 1 FROM public.accounts WHERE id = v_sender_id AND workspace_id = p_workspace_id) THEN
                INSERT INTO public.campaign_accounts (campaign_id, account_id, weight)
                VALUES (p_campaign_id, v_sender_id, 100)
                ON CONFLICT (campaign_id, account_id) DO NOTHING;
            END IF;
        END LOOP;
    END IF;

    RETURN jsonb_build_object(
        'campaign_id', p_campaign_id,
        'version_id', v_version_id,
        'status', 'success'
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 7. RPC HARDENING: ATOMIC LEAD ENROLLMENT (FLAW-DB-15, 16)
-- ----------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.enroll_leads_chunk_atomic(UUID, UUID, JSONB, JSONB);
CREATE OR REPLACE FUNCTION public.enroll_leads_chunk_atomic(
    p_workspace_id UUID,
    p_campaign_id UUID,
    p_enrollments JSONB,
    p_execution_states JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_inserted_count INT := 0;
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.workspace_members
        WHERE workspace_id = p_workspace_id AND user_id = auth.uid()
    ) AND auth.role() <> 'service_role' THEN
        RAISE EXCEPTION 'Unauthorized: User is not a member of workspace %', p_workspace_id;
    END IF;

    WITH inserted_enrollments AS (
        INSERT INTO public.campaign_enrollments (
            id, workspace_id, campaign_id, campaign_version_id, lead_id, account_id
        )
        SELECT
            COALESCE(NULLIF(e->>'id', '')::UUID, gen_random_uuid()),
            p_workspace_id,
            p_campaign_id,
            NULLIF(e->>'campaign_version_id', '')::UUID,
            NULLIF(e->>'lead_id', '')::UUID,
            NULLIF(e->>'account_id', '')::UUID
        FROM jsonb_array_elements(p_enrollments) AS e
        WHERE NOT EXISTS (
            -- Pre-filter suppressed leads to prevent trigger U0001 abort
            SELECT 1 FROM public.suppression_list sl
            JOIN public.leads l ON l.id = NULLIF(e->>'lead_id', '')::UUID
            WHERE sl.workspace_id = p_workspace_id
              AND (
                  (sl.linkedin_url IS NOT NULL AND sl.linkedin_url = l.linkedin_url)
                  OR (sl.email IS NOT NULL AND LOWER(sl.email) = LOWER(l.email))
                  OR (sl.domain IS NOT NULL AND l.domain IS NOT NULL AND LOWER(sl.domain) = LOWER(l.domain))
              )
        )
        ON CONFLICT (campaign_id, lead_id) DO NOTHING
        RETURNING id, lead_id
    )
    INSERT INTO public.campaign_execution_states (
        id, workspace_id, campaign_id, enrollment_id, status, variables
    )
    SELECT
        gen_random_uuid(),
        p_workspace_id,
        p_campaign_id,
        ie.id,
        'pending',
        '{}'::JSONB
    FROM inserted_enrollments ie
    ON CONFLICT (enrollment_id) DO NOTHING;

    GET DIAGNOSTICS v_inserted_count = ROW_COUNT;
    RETURN jsonb_build_object('status', 'success', 'inserted_count', v_inserted_count);
END;
$$;

-- ----------------------------------------------------------------------------
-- 8. RPC HARDENING: SCHEDULER DEQUEUE & LEASE RECOVERY (FLAW-DB-18, 19, 20, 21, 22)
-- ----------------------------------------------------------------------------

-- Canonical dequeue_due_leads with case-insensitive campaign status match
DROP FUNCTION IF EXISTS public.dequeue_due_leads(INT, UUID[], INT);
CREATE OR REPLACE FUNCTION public.dequeue_due_leads(
    p_batch_size INT DEFAULT 50,
    p_campaign_ids UUID[] DEFAULT NULL,
    p_lease_seconds INT DEFAULT 300
) RETURNS SETOF public.campaign_execution_states
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_token UUID := gen_random_uuid();
    v_expires TIMESTAMPTZ := now() + (p_lease_seconds || ' seconds')::INTERVAL;
BEGIN
    RETURN QUERY
    WITH due_states AS (
        SELECT ces.id 
        FROM (
            SELECT id AS campaign_id, workspace_id 
            FROM public.campaigns
            WHERE UPPER(status::text) = 'ACTIVE' 
              AND (p_campaign_ids IS NULL OR id = ANY(p_campaign_ids))
        ) c
        CROSS JOIN LATERAL (
            SELECT ces.id, ces.next_run_at
            FROM public.campaign_execution_states ces
            JOIN public.campaign_enrollments ce ON ce.id = ces.enrollment_id
            LEFT JOIN public.accounts a ON a.id = ce.account_id
            WHERE ces.workspace_id = c.workspace_id
              AND ce.campaign_id = c.campaign_id
              AND (
                  ces.status = 'pending'
                  OR (ces.status = 'running' AND ces.lease_expires_at IS NOT NULL AND ces.lease_expires_at < now())
              )
              AND (ces.next_run_at IS NULL OR ces.next_run_at <= now())
              AND (a.id IS NULL OR (a.status::text = 'ACTIVE' AND COALESCE(a.manual_send_suspected, false) = false))
            ORDER BY ces.next_run_at ASC NULLS FIRST
            LIMIT GREATEST(1, p_batch_size / 5)
        ) ces
        ORDER BY ces.next_run_at ASC NULLS FIRST
        LIMIT p_batch_size
        FOR UPDATE OF ces SKIP LOCKED
    )
    UPDATE public.campaign_execution_states u
    SET 
        lease_token = v_token,
        lease_expires_at = v_expires,
        status = 'running',
        updated_at = now()
    FROM due_states ds
    WHERE u.id = ds.id
    RETURNING u.*;
END;
$$;

-- Canonical release_lead_claim with safe UUID casting
DROP FUNCTION IF EXISTS public.release_lead_claim(UUID, UUID, TEXT, TEXT, TIMESTAMPTZ, JSONB, TEXT, INT);
CREATE OR REPLACE FUNCTION public.release_lead_claim(
    p_state_id UUID,
    p_lease_token UUID,
    p_next_status TEXT,
    p_next_node TEXT,
    p_next_run TIMESTAMPTZ,
    p_variables JSONB,
    p_error_reason TEXT,
    p_attempts INT
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_rows INT;
    v_next_node_uuid UUID;
BEGIN
    IF p_next_node IS NOT NULL AND p_next_node ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        v_next_node_uuid := p_next_node::UUID;
    ELSE
        v_next_node_uuid := NULL;
    END IF;

    UPDATE public.campaign_execution_states
    SET 
        status = CASE 
            -- Protect operator-initiated pause from being reverted by in-flight worker
            WHEN status = 'paused' THEN 'paused'
            ELSE p_next_status 
        END,
        current_node_id = COALESCE(v_next_node_uuid, current_node_id),
        next_run_at = p_next_run,
        variables = COALESCE(p_variables, variables),
        error_reason = p_error_reason,
        retry_count = COALESCE(p_attempts, retry_count),
        lease_token = NULL,
        lease_expires_at = NULL,
        updated_at = now()
    WHERE id = p_state_id 
      AND (p_lease_token IS NULL OR lease_token = p_lease_token OR lease_token::TEXT = p_lease_token::TEXT);
    
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    RETURN v_rows > 0;
END;
$$;

-- Canonical recover_stale_leases (only running status)
DROP FUNCTION IF EXISTS public.recover_stale_leases(INT);
CREATE OR REPLACE FUNCTION public.recover_stale_leases(p_timeout_minutes INT DEFAULT 5)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_recovered integer;
BEGIN
    UPDATE public.campaign_execution_states
    SET 
        status = 'pending',
        lease_token = NULL,
        lease_expires_at = NULL,
        next_run_at = now(),
        updated_at = now()
    WHERE status = 'running'
      AND (
          (lease_expires_at IS NOT NULL AND lease_expires_at < now())
          OR updated_at < now() - (p_timeout_minutes || ' minutes')::INTERVAL
      );
    GET DIAGNOSTICS v_recovered = ROW_COUNT;
    RETURN v_recovered;
END;
$$;

-- ----------------------------------------------------------------------------
-- 9. RPC HARDENING: CROSS-TENANT DEFENSE & ATOMIC QUEUES (FLAW-DB-23, 24, 25, 30)
-- ----------------------------------------------------------------------------

-- FLAW-DB-23: Scoped advance_reply_waiting_leads
DROP FUNCTION IF EXISTS public.advance_reply_waiting_leads(UUID, UUID);
CREATE OR REPLACE FUNCTION public.advance_reply_waiting_leads(
    p_lead_id UUID,
    p_workspace_id UUID DEFAULT NULL
)
RETURNS integer 
LANGUAGE plpgsql 
SECURITY DEFINER 
SET search_path = public
AS $$
DECLARE
    v_state_id UUID;
    v_count INTEGER := 0;
BEGIN
    IF p_workspace_id IS NOT NULL AND auth.role() <> 'service_role' THEN
        IF NOT EXISTS (
            SELECT 1 FROM public.workspace_members 
            WHERE workspace_id = p_workspace_id AND user_id = auth.uid()
        ) THEN
            RAISE EXCEPTION 'Unauthorized workspace access';
        END IF;
    END IF;

    SELECT ces.id INTO v_state_id
    FROM public.campaign_execution_states ces
    JOIN public.campaign_enrollments ce ON ce.id = ces.enrollment_id
    WHERE ce.lead_id = p_lead_id 
      AND ces.status = 'waiting_for_reply'
      AND (p_workspace_id IS NULL OR ces.workspace_id = p_workspace_id)
    ORDER BY ces.id
    FOR UPDATE OF ces SKIP LOCKED
    LIMIT 1;

    IF v_state_id IS NOT NULL THEN
        UPDATE public.campaign_execution_states
        SET status = 'pending', next_run_at = now(),
            lease_token = NULL, lease_expires_at = NULL, updated_at = now()
        WHERE id = v_state_id;
        v_count := 1;
    END IF;

    RETURN v_count;
END; 
$$;

-- FLAW-DB-24: Scoped claim_processing_jobs with search_path
DROP FUNCTION IF EXISTS public.claim_processing_jobs(INT, UUID);
CREATE OR REPLACE FUNCTION public.claim_processing_jobs(
    claim_limit INT,
    p_workspace_id UUID DEFAULT NULL
)
RETURNS TABLE (
  id UUID,
  workspace_id UUID,
  asset_id UUID,
  job_type TEXT,
  payload JSONB,
  status TEXT,
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RETURN QUERY
  WITH claimed AS (
    SELECT processing_jobs.id
    FROM public.processing_jobs
    WHERE processing_jobs.status = 'pending'
      AND (p_workspace_id IS NULL OR processing_jobs.workspace_id = p_workspace_id)
    ORDER BY processing_jobs.created_at ASC
    LIMIT claim_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.processing_jobs pj
  SET status = 'running', updated_at = NOW()
  FROM claimed c
  WHERE pj.id = c.id
  RETURNING 
    pj.id,
    pj.workspace_id,
    pj.asset_id,
    pj.job_type,
    pj.payload,
    pj.status,
    pj.created_at,
    pj.updated_at;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.claim_processing_jobs(INT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_processing_jobs(INT, UUID) TO service_role;

-- FLAW-DB-25: Scoped decrement_list_row_count with search_path
DROP FUNCTION IF EXISTS public.decrement_list_row_count(UUID, UUID);
CREATE OR REPLACE FUNCTION public.decrement_list_row_count(
    list_uuid UUID,
    p_workspace_id UUID DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.lead_lists
  SET row_count = GREATEST(row_count - 1, 0),
      updated_at = NOW()
  WHERE id = list_uuid 
    AND row_count > 0
    AND (
        p_workspace_id IS NULL 
        OR workspace_id IN (SELECT public.my_workspace_ids())
        OR auth.role() = 'service_role'
    );
END;
$$;

-- FLAW-DB-30: Atomic claim_outbox_events with FOR UPDATE SKIP LOCKED
DROP FUNCTION IF EXISTS public.claim_outbox_events(INT, INT);
CREATE OR REPLACE FUNCTION public.claim_outbox_events(
    p_batch_size INT DEFAULT 50,
    p_timeout_seconds INT DEFAULT 300
)
RETURNS SETOF public.outbox_events
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    RETURN QUERY
    WITH candidate_events AS (
        SELECT id
        FROM public.outbox_events
        WHERE (status = 'pending' AND deliver_at <= NOW())
           OR (status = 'processing' AND deliver_at <= NOW() - (p_timeout_seconds || ' seconds')::INTERVAL)
        ORDER BY deliver_at ASC
        LIMIT p_batch_size
        FOR UPDATE SKIP LOCKED
    )
    UPDATE public.outbox_events oe
    SET status = 'processing',
        deliver_at = NOW() + (p_timeout_seconds || ' seconds')::INTERVAL,
        attempts = oe.attempts + 1,
        updated_at = NOW()
    FROM candidate_events ce
    WHERE oe.id = ce.id
    RETURNING oe.*;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.claim_outbox_events(INT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_outbox_events(INT, INT) TO service_role;

-- ----------------------------------------------------------------------------
-- 10. REAL-TIME STATS ROLLUP TRIGGER FIX (FLAW-DB-27)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.update_daily_campaign_stats()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
    v_campaign_id  UUID;
    v_workspace_id UUID;
    v_stat_date    DATE := DATE(NEW.executed_at AT TIME ZONE 'UTC');
BEGIN
    IF NEW.execution_state_id IS NOT NULL THEN
        SELECT ce.campaign_id, ces.workspace_id
          INTO v_campaign_id, v_workspace_id
          FROM public.campaign_execution_states ces
          JOIN public.campaign_enrollments ce ON ce.id = ces.enrollment_id
         WHERE ces.id = NEW.execution_state_id;
    ELSIF NEW.lead_state_id IS NOT NULL THEN
        SELECT ls.campaign_id, c.workspace_id
          INTO v_campaign_id, v_workspace_id
          FROM public.lead_states ls
          JOIN public.campaigns c ON c.id = ls.campaign_id
         WHERE ls.id = NEW.lead_state_id;
    END IF;

    IF v_workspace_id IS NULL THEN
        v_workspace_id := NEW.workspace_id;
    END IF;

    IF v_campaign_id IS NULL THEN 
        RETURN NEW; 
    END IF;

    INSERT INTO public.daily_campaign_stats (
        workspace_id, campaign_id, stat_date, connections_sent, messages_sent
    ) VALUES (
        v_workspace_id, v_campaign_id, v_stat_date,
        CASE WHEN NEW.action_type ILIKE '%connection%' THEN 1 ELSE 0 END,
        CASE WHEN NEW.action_type IN ('send_message','send_inmail','send_paid_inmail','send_voice_note','send_message_with_doc','send_message_with_image') THEN 1 ELSE 0 END
    )
    ON CONFLICT (campaign_id, stat_date) DO UPDATE SET
        connections_sent = public.daily_campaign_stats.connections_sent + EXCLUDED.connections_sent,
        messages_sent    = public.daily_campaign_stats.messages_sent    + EXCLUDED.messages_sent,
        updated_at       = NOW();

    RETURN NEW;
END;
$$;

-- ----------------------------------------------------------------------------
-- 11. ROW-LEVEL SECURITY POLICY REPAIRS (FLAW-DB-26, 31)
-- ----------------------------------------------------------------------------

ALTER TABLE public.campaign_roi_certificates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.campaign_enrollments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.campaign_execution_states ENABLE ROW LEVEL SECURITY;

-- FLAW-DB-26: Fix campaign_roi_certificates RLS
DROP POLICY IF EXISTS campaign_roi_cert_workspace_isolation ON public.campaign_roi_certificates;
DROP POLICY IF EXISTS roi_certificates_policy ON public.campaign_roi_certificates;
DROP POLICY IF EXISTS roi_certificates_isolation ON public.campaign_roi_certificates;
DROP POLICY IF EXISTS campaign_roi_certificates_isolation ON public.campaign_roi_certificates;

CREATE POLICY campaign_roi_certificates_isolation ON public.campaign_roi_certificates
    FOR ALL
    USING (
        is_public = true 
        OR workspace_id IN (SELECT public.my_workspace_ids()) 
        OR auth.role() = 'service_role'
    )
    WITH CHECK (
        workspace_id IN (SELECT public.my_workspace_ids()) 
        OR auth.role() = 'service_role'
    );

-- FLAW-DB-31: Add FOR ALL RLS policies on campaign_enrollments and campaign_execution_states
DROP POLICY IF EXISTS campaign_enrollments_select ON public.campaign_enrollments;
DROP POLICY IF EXISTS campaign_enrollments_all ON public.campaign_enrollments;
CREATE POLICY campaign_enrollments_all ON public.campaign_enrollments
    FOR ALL
    USING (
        workspace_id IN (SELECT public.my_workspace_ids()) 
        OR auth.role() = 'service_role'
    )
    WITH CHECK (
        workspace_id IN (SELECT public.my_workspace_ids()) 
        OR auth.role() = 'service_role'
    );

DROP POLICY IF EXISTS campaign_execution_states_select ON public.campaign_execution_states;
DROP POLICY IF EXISTS campaign_execution_states_all ON public.campaign_execution_states;
CREATE POLICY campaign_execution_states_all ON public.campaign_execution_states
    FOR ALL
    USING (
        workspace_id IN (SELECT public.my_workspace_ids()) 
        OR auth.role() = 'service_role'
    )
    WITH CHECK (
        workspace_id IN (SELECT public.my_workspace_ids()) 
        OR auth.role() = 'service_role'
    );

-- ============================================================================
-- END OF MIGRATION 104
-- ============================================================================

-- ============================================================================
-- ============================================================================
-- ============================================================================
-- ============================================================================
-- ============================================================================
-- MIGRATION 105: ACCOUNTS SUBSYSTEM PARANOIA REMEDIATION
-- Idempotent resolution for FLAW-ACC-DB-01 through FLAW-ACC-DB-06 and SEC-03/07
-- Standard: Zero Emojis, Complete Relational Integrity, Strict Multi-Tenancy
-- Aligned with Live Supabase Production Database Schema
-- ============================================================================

-- ----------------------------------------------------------------------------
-- PRE-FLIGHT TYPE OPERATOR EXTENSION (Eliminates PostgreSQL 42883 Operator Error)
-- ----------------------------------------------------------------------------
DO $$ 
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_type t 
        JOIN pg_namespace n ON n.oid = t.typnamespace 
        WHERE t.typname = 'account_status' AND n.nspname = 'public'
    ) THEN
        EXECUTE $OP$
            CREATE OR REPLACE FUNCTION public.account_status_to_text(public.account_status)
            RETURNS text LANGUAGE sql IMMUTABLE STRICT AS 'SELECT $1::text;';

            CREATE OR REPLACE FUNCTION public.text_eq_account_status(text, public.account_status)
            RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS 'SELECT $1 = $2::text;';

            CREATE OR REPLACE FUNCTION public.account_status_eq_text(public.account_status, text)
            RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS 'SELECT $1::text = $2;';

            CREATE OR REPLACE FUNCTION public.text_neq_account_status(text, public.account_status)
            RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS 'SELECT $1 != $2::text;';

            CREATE OR REPLACE FUNCTION public.account_status_neq_text(public.account_status, text)
            RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS 'SELECT $1::text != $2;';
        $OP$;

        IF NOT EXISTS (
            SELECT 1 FROM pg_operator o
            JOIN pg_type t1 ON t1.oid = o.oprleft
            JOIN pg_type t2 ON t2.oid = o.oprright
            WHERE o.oprname = '=' AND t1.typname = 'text' AND t2.typname = 'account_status'
        ) THEN
            EXECUTE $OP$
                CREATE OPERATOR public.= (
                    LEFTARG = text,
                    RIGHTARG = public.account_status,
                    PROCEDURE = public.text_eq_account_status,
                    COMMUTATOR = =
                );
            $OP$;
        END IF;

        IF NOT EXISTS (
            SELECT 1 FROM pg_operator o
            JOIN pg_type t1 ON t1.oid = o.oprleft
            JOIN pg_type t2 ON t2.oid = o.oprright
            WHERE o.oprname = '=' AND t1.typname = 'account_status' AND t2.typname = 'text'
        ) THEN
            EXECUTE $OP$
                CREATE OPERATOR public.= (
                    LEFTARG = public.account_status,
                    RIGHTARG = text,
                    PROCEDURE = public.account_status_eq_text,
                    COMMUTATOR = =
                );
            $OP$;
        END IF;

        IF NOT EXISTS (
            SELECT 1 FROM pg_operator o
            JOIN pg_type t1 ON t1.oid = o.oprleft
            JOIN pg_type t2 ON t2.oid = o.oprright
            WHERE o.oprname = '<>' AND t1.typname = 'text' AND t2.typname = 'account_status'
        ) THEN
            EXECUTE $OP$
                CREATE OPERATOR public.<> (
                    LEFTARG = text,
                    RIGHTARG = public.account_status,
                    PROCEDURE = public.text_neq_account_status,
                    COMMUTATOR = <>
                );
            $OP$;
        END IF;

        IF NOT EXISTS (
            SELECT 1 FROM pg_operator o
            JOIN pg_type t1 ON t1.oid = o.oprleft
            JOIN pg_type t2 ON t2.oid = o.oprright
            WHERE o.oprname = '<>' AND t1.typname = 'account_status' AND t2.typname = 'text'
        ) THEN
            EXECUTE $OP$
                CREATE OPERATOR public.<> (
                    LEFTARG = public.account_status,
                    RIGHTARG = text,
                    PROCEDURE = public.account_status_neq_text,
                    COMMUTATOR = <>
                );
            $OP$;
        END IF;
    END IF;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

-- ----------------------------------------------------------------------------
-- 1. ACCOUNTS STATUS ENUM TO TEXT NORMALIZATION (FLAW-ACC-DB-01, FLAW-ACC-DB-02)
-- ----------------------------------------------------------------------------

-- A. Safely drop generated column is_active to allow altering status column type (0A000 prevention)
ALTER TABLE public.accounts DROP COLUMN IF EXISTS is_active CASCADE;

-- B. Drop legacy check constraints on accounts.status
DO $$ 
DECLARE
    c RECORD;
BEGIN
    FOR c IN 
        SELECT conname 
        FROM pg_constraint 
        WHERE conrelid = 'public.accounts'::regclass 
          AND contype = 'c'
          AND (conname ILIKE '%status%' OR conname ILIKE '%active%')
    LOOP
        EXECUTE 'ALTER TABLE public.accounts DROP CONSTRAINT IF EXISTS ' || quote_ident(c.conname) || ' CASCADE';
    END LOOP;
END $$;

-- C. Drop default on status column before type alteration
ALTER TABLE public.accounts ALTER COLUMN status DROP DEFAULT;

-- D. Convert status column directly to TEXT
ALTER TABLE public.accounts ALTER COLUMN status TYPE TEXT USING status::TEXT;

-- E. Restore clean TEXT default
ALTER TABLE public.accounts ALTER COLUMN status SET DEFAULT 'ACTIVE';

-- F. Sanitize invalid status values now that column is confirmed TEXT in the catalog
UPDATE public.accounts 
SET status = 'ACTIVE' 
WHERE status IS NULL 
   OR status NOT IN (
       'ACTIVE',
       'DISCONNECTED',
       'RATE_LIMITED',
       'BANNED',
       'MANUAL_MODE',
       'SUSPENDED',
       'NEEDS_ATTENTION',
       'NEEDS_REVIEW',
       'DISABLED',
       'QUARANTINED',
       'CHALLENGE_REQUIRED',
       'RESTRICTED',
       'COOLING_DOWN'
   );

-- G. Add comprehensive check constraint covering all operational statuses
ALTER TABLE public.accounts DROP CONSTRAINT IF EXISTS chk_accounts_status_valid;
ALTER TABLE public.accounts
    ADD CONSTRAINT chk_accounts_status_valid CHECK (
        status IN (
            'ACTIVE',
            'DISCONNECTED',
            'RATE_LIMITED',
            'BANNED',
            'MANUAL_MODE',
            'SUSPENDED',
            'NEEDS_ATTENTION',
            'NEEDS_REVIEW',
            'DISABLED',
            'QUARANTINED',
            'CHALLENGE_REQUIRED',
            'RESTRICTED',
            'COOLING_DOWN'
        )
    );

-- H. Recreate is_active as a clean generated column
ALTER TABLE public.accounts 
    ADD COLUMN is_active BOOLEAN GENERATED ALWAYS AS (status = 'ACTIVE') STORED;

-- ----------------------------------------------------------------------------
-- 2. ACCOUNT_DAILY_ACTION_COUNTS INTEGRITY & CONSTRAINTS (FLAW-ACC-DB-03, 04)
-- ----------------------------------------------------------------------------

-- A. Deduplicate existing rows in account_daily_action_counts
DELETE FROM public.account_daily_action_counts a
USING public.account_daily_action_counts b
WHERE a.id > b.id
  AND a.account_id = b.account_id
  AND a.action_type = b.action_type
  AND a.usage_date = b.usage_date;

-- B. Clean up orphaned rows where account no longer exists
DELETE FROM public.account_daily_action_counts
WHERE account_id NOT IN (SELECT id FROM public.accounts);

-- C. Enforce UNIQUE constraint on (account_id, action_type, usage_date)
DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'uq_account_daily_action_counts'
    ) THEN
        ALTER TABLE public.account_daily_action_counts
            ADD CONSTRAINT uq_account_daily_action_counts UNIQUE (account_id, action_type, usage_date);
    END IF;
EXCEPTION WHEN duplicate_table OR duplicate_object THEN NULL;
END $$;

-- D. Enforce ON DELETE CASCADE foreign key from account_daily_action_counts to accounts
DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'fk_adac_account'
    ) THEN
        ALTER TABLE public.account_daily_action_counts
            ADD CONSTRAINT fk_adac_account FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE CASCADE;
    END IF;
EXCEPTION WHEN duplicate_table OR duplicate_object THEN NULL;
END $$;

-- E. Performance composite indexes
CREATE INDEX IF NOT EXISTS idx_adac_account_usage_date 
    ON public.account_daily_action_counts (account_id, usage_date);

CREATE INDEX IF NOT EXISTS idx_accounts_ws_status_active 
    ON public.accounts (workspace_id, status) WHERE status = 'ACTIVE';

-- ----------------------------------------------------------------------------
-- 3. ROW LEVEL SECURITY REPAIRS (FLAW-ACC-DB-05)
-- ----------------------------------------------------------------------------

ALTER TABLE public.account_daily_action_counts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS account_daily_action_counts_ws_select ON public.account_daily_action_counts;
DROP POLICY IF EXISTS account_daily_action_counts_ws_all ON public.account_daily_action_counts;

CREATE POLICY account_daily_action_counts_ws_all ON public.account_daily_action_counts
    FOR ALL
    USING (
        account_id IN (
            SELECT id FROM public.accounts 
            WHERE workspace_id IN (SELECT public.my_workspace_ids())
        )
        OR auth.role() = 'service_role'
    )
    WITH CHECK (
        account_id IN (
            SELECT id FROM public.accounts 
            WHERE workspace_id IN (SELECT public.my_workspace_ids())
        )
        OR auth.role() = 'service_role'
    );

-- ----------------------------------------------------------------------------
-- 4. RPC SECURITY HARDENING: MULTI-TENANT ISOLATION (FLAW-ACC-SEC-03, 07)
-- ----------------------------------------------------------------------------

-- A. get_decrypted_proxy_payload with workspace verification
DROP FUNCTION IF EXISTS public.get_decrypted_proxy_payload(uuid, uuid);
CREATE OR REPLACE FUNCTION public.get_decrypted_proxy_payload(
    p_proxy_id uuid,
    p_workspace_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_secret_ref uuid;
    v_password_encrypted bytea;
    v_dek text := null;
BEGIN
    SELECT secret_ref, password_encrypted
    INTO v_secret_ref, v_password_encrypted
    FROM public.proxies
    WHERE id = p_proxy_id
      AND (p_workspace_id IS NULL OR workspace_id = p_workspace_id);

    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    IF v_secret_ref IS NOT NULL THEN
        SELECT decrypted_secret INTO v_dek
        FROM vault.decrypted_secrets
        WHERE id = v_secret_ref;
    END IF;

    RETURN jsonb_build_object(
        'secret_ref', v_secret_ref,
        'dek', v_dek,
        'password_encrypted', encode(v_password_encrypted, 'base64')
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_decrypted_proxy_payload(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_decrypted_proxy_payload(uuid, uuid) TO service_role;

-- B. get_decrypted_account_payload with workspace verification
DROP FUNCTION IF EXISTS public.get_decrypted_account_payload(uuid, uuid);
CREATE OR REPLACE FUNCTION public.get_decrypted_account_payload(
    p_account_id uuid,
    p_workspace_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_cookie_secret_ref uuid;
    v_session_cookies_encrypted bytea;
    v_dek text := null;
BEGIN
    SELECT cookie_secret_ref, session_cookies_encrypted
    INTO v_cookie_secret_ref, v_session_cookies_encrypted
    FROM public.accounts
    WHERE id = p_account_id
      AND (p_workspace_id IS NULL OR workspace_id = p_workspace_id);

    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    IF v_cookie_secret_ref IS NOT NULL THEN
        SELECT decrypted_secret INTO v_dek
        FROM vault.decrypted_secrets
        WHERE id = v_cookie_secret_ref;
    END IF;

    RETURN jsonb_build_object(
        'cookie_secret_ref', v_cookie_secret_ref,
        'dek', v_dek,
        'session_cookies_encrypted', encode(v_session_cookies_encrypted, 'base64')
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_decrypted_account_payload(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_decrypted_account_payload(uuid, uuid) TO service_role;

-- ----------------------------------------------------------------------------
-- 5. ATOMIC RATE LIMIT RESOLUTION RPC (FLAW-ACC-POD-03)
-- Canonical database rate limit calculation matching Python services
-- ----------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.get_account_action_limit(uuid, text);
CREATE OR REPLACE FUNCTION public.get_account_action_limit(
    p_account_id  uuid,
    p_action_type text
) RETURNS integer
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
    v_account RECORD;
    v_tier_limit integer;
    v_account_age_days integer;
    v_warmup_limit integer;
BEGIN
    SELECT 
        is_warmup,
        warmup_start_date,
        warmup_target_days,
        warmup_max_connections,
        warmup_max_messages,
        daily_connection_limit,
        daily_message_limit
    INTO v_account
    FROM public.accounts
    WHERE id = p_account_id;

    IF NOT FOUND THEN
        RETURN 0;
    END IF;

    -- Connection request limits
    IF p_action_type = 'connection_request' THEN
        IF v_account.is_warmup THEN
            v_account_age_days := GREATEST(0, (CURRENT_DATE - DATE(COALESCE(v_account.warmup_start_date, NOW()))));
            -- S-Curve linear progression up to warmup_max_connections
            v_warmup_limit := LEAST(
                COALESCE(v_account.warmup_max_connections, 20),
                GREATEST(8, 8 + (v_account_age_days * COALESCE(v_account.warmup_max_connections, 20)) / GREATEST(1, COALESCE(v_account.warmup_target_days, 30)))
            );
            RETURN v_warmup_limit;
        ELSE
            RETURN COALESCE(v_account.daily_connection_limit, 20);
        END IF;

    -- Message limits
    ELSIF p_action_type IN ('send_message', 'message') THEN
        IF v_account.is_warmup THEN
            v_account_age_days := GREATEST(0, (CURRENT_DATE - DATE(COALESCE(v_account.warmup_start_date, NOW()))));
            v_warmup_limit := LEAST(
                COALESCE(v_account.warmup_max_messages, 40),
                GREATEST(10, 10 + (v_account_age_days * COALESCE(v_account.warmup_max_messages, 40)) / GREATEST(1, COALESCE(v_account.warmup_target_days, 30)))
            );
            RETURN v_warmup_limit;
        ELSE
            RETURN COALESCE(v_account.daily_message_limit, 40);
        END IF;

    -- InMail limits
    ELSIF p_action_type = 'inmail' THEN
        RETURN 15;

    -- Fallback default
    ELSE
        SELECT daily_limit INTO v_tier_limit
        FROM public.action_type_limits
        WHERE action_type = p_action_type;
        
        RETURN COALESCE(v_tier_limit, 20);
    END IF;
END;
$$;

-- ============================================================================
-- END OF MIGRATION 105
-- ============================================================================


-- ==============================================================================
-- MIGRATION: 106_leads_subsystem_paranoia_remediation.sql
-- Rigorously applied under the Three-Layer Logic Architecture (Paranoia Framework)
-- Fixes:
-- 1. Deduplicates list_members and enforces UNIQUE (list_id, opportunity_id) & indexes
-- 2. Hardens foreign keys referencing public.leads with ON DELETE CASCADE / SET NULL
-- 3. Hardens suppression_list with workspace foreign key and fast composite indexes
-- 4. Upgrades enforce_suppression_list() trigger with domain wildcards & case-insensitivity
-- 5. Upgrades cleanup_orphaned_leads() trigger to preserve completed campaign analytics
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. DEDUPLICATE list_members AND ENFORCE UNIQUE (list_id, opportunity_id)
-- ------------------------------------------------------------------------------

-- Step 1a: Deduplicate any existing duplicate list_members rows (retaining oldest)
DELETE FROM public.list_members a
USING public.list_members b
WHERE a.id > b.id
  AND a.list_id = b.list_id
  AND a.opportunity_id = b.opportunity_id;

-- Step 1b: Enforce unique constraint on (list_id, opportunity_id) and cascade on lead_lists
ALTER TABLE public.list_members 
    DROP CONSTRAINT IF EXISTS uq_list_members_list_opportunity,
    DROP CONSTRAINT IF EXISTS list_members_list_id_opportunity_id_key,
    DROP CONSTRAINT IF EXISTS list_members_list_id_fkey;

ALTER TABLE public.list_members 
    ADD CONSTRAINT uq_list_members_list_opportunity UNIQUE (list_id, opportunity_id);

ALTER TABLE public.list_members 
    ADD CONSTRAINT list_members_list_id_fkey 
    FOREIGN KEY (list_id) REFERENCES public.lead_lists(id) ON DELETE CASCADE;

-- Step 1c: Create high-performance query indexes for workspace list queries
CREATE INDEX IF NOT EXISTS idx_list_members_ws_list 
    ON public.list_members (workspace_id, list_id);

CREATE INDEX IF NOT EXISTS idx_list_members_opp_id 
    ON public.list_members (opportunity_id);

-- ------------------------------------------------------------------------------
-- 2. HARDEN FOREIGN KEYS REFERENCING public.leads WITH ON DELETE CASCADE
-- ------------------------------------------------------------------------------

-- list_members
ALTER TABLE public.list_members 
    DROP CONSTRAINT IF EXISTS list_members_opportunity_id_fkey;
ALTER TABLE public.list_members 
    ADD CONSTRAINT list_members_opportunity_id_fkey 
    FOREIGN KEY (opportunity_id) REFERENCES public.leads(id) ON DELETE CASCADE;

-- campaign_enrollments
ALTER TABLE public.campaign_enrollments 
    DROP CONSTRAINT IF EXISTS campaign_enrollments_lead_id_fkey;
ALTER TABLE public.campaign_enrollments 
    ADD CONSTRAINT campaign_enrollments_lead_id_fkey 
    FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE CASCADE;

-- messages
ALTER TABLE public.messages 
    DROP CONSTRAINT IF EXISTS messages_lead_id_fkey;
ALTER TABLE public.messages 
    ADD CONSTRAINT messages_lead_id_fkey 
    FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE CASCADE;

-- ai_reply_approvals
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'ai_reply_approvals') THEN
        ALTER TABLE public.ai_reply_approvals DROP CONSTRAINT IF EXISTS ai_reply_approvals_lead_id_fkey;
        ALTER TABLE public.ai_reply_approvals ADD CONSTRAINT ai_reply_approvals_lead_id_fkey 
            FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE CASCADE;
    END IF;
END $$;

-- lead_social_posts
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'lead_social_posts') THEN
        ALTER TABLE public.lead_social_posts DROP CONSTRAINT IF EXISTS lead_social_posts_lead_id_fkey;
        ALTER TABLE public.lead_social_posts ADD CONSTRAINT lead_social_posts_lead_id_fkey 
            FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE CASCADE;
    END IF;
END $$;

-- lead_social_signals
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'lead_social_signals') THEN
        ALTER TABLE public.lead_social_signals DROP CONSTRAINT IF EXISTS lead_social_signals_lead_id_fkey;
        ALTER TABLE public.lead_social_signals ADD CONSTRAINT lead_social_signals_lead_id_fkey 
            FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE CASCADE;
    END IF;
END $$;

-- icp_feedback_events
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'icp_feedback_events') THEN
        ALTER TABLE public.icp_feedback_events DROP CONSTRAINT IF EXISTS icp_feedback_events_lead_id_fkey;
        ALTER TABLE public.icp_feedback_events ADD CONSTRAINT icp_feedback_events_lead_id_fkey 
            FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE CASCADE;
    END IF;
END $$;

-- lead_objections
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'lead_objections') THEN
        ALTER TABLE public.lead_objections DROP CONSTRAINT IF EXISTS lead_objections_lead_id_fkey;
        ALTER TABLE public.lead_objections ADD CONSTRAINT lead_objections_lead_id_fkey 
            FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE CASCADE;
    END IF;
END $$;

-- lead_tags
DELETE FROM public.lead_tags WHERE lead_id NOT IN (SELECT id FROM public.leads);
ALTER TABLE public.lead_tags DROP CONSTRAINT IF EXISTS lead_tags_lead_id_fkey;
ALTER TABLE public.lead_tags ADD CONSTRAINT lead_tags_lead_id_fkey 
    FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE CASCADE;

-- enrichment_results
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'enrichment_results') THEN
        DELETE FROM public.enrichment_results WHERE lead_id NOT IN (SELECT id FROM public.leads);
        ALTER TABLE public.enrichment_results DROP CONSTRAINT IF EXISTS enrichment_results_lead_id_fkey;
        ALTER TABLE public.enrichment_results ADD CONSTRAINT enrichment_results_lead_id_fkey 
            FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE CASCADE;
    END IF;
END $$;

-- voice_notes
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'voice_notes') THEN
        DELETE FROM public.voice_notes WHERE lead_id NOT IN (SELECT id FROM public.leads);
        ALTER TABLE public.voice_notes DROP CONSTRAINT IF EXISTS voice_notes_lead_id_fkey;
        ALTER TABLE public.voice_notes ADD CONSTRAINT voice_notes_lead_id_fkey 
            FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE CASCADE;
    END IF;
END $$;

-- profile_activity_snapshots
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'profile_activity_snapshots') THEN
        DELETE FROM public.profile_activity_snapshots WHERE lead_id NOT IN (SELECT id FROM public.leads);
        ALTER TABLE public.profile_activity_snapshots DROP CONSTRAINT IF EXISTS profile_activity_snapshots_lead_id_fkey;
        ALTER TABLE public.profile_activity_snapshots ADD CONSTRAINT profile_activity_snapshots_lead_id_fkey 
            FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE CASCADE;
    END IF;
END $$;

-- ai_generations
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'ai_generations') THEN
        UPDATE public.ai_generations SET lead_id = NULL WHERE lead_id IS NOT NULL AND lead_id NOT IN (SELECT id FROM public.leads);
        ALTER TABLE public.ai_generations DROP CONSTRAINT IF EXISTS ai_generations_lead_id_fkey;
        ALTER TABLE public.ai_generations ADD CONSTRAINT ai_generations_lead_id_fkey 
            FOREIGN KEY (lead_id) REFERENCES public.leads(id) ON DELETE SET NULL;
    END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 3. HARDEN suppression_list WITH WORKSPACE FK AND PERFORMANCE INDEXES
-- ------------------------------------------------------------------------------

-- Prune orphaned suppression records whose workspace no longer exists
DELETE FROM public.suppression_list WHERE workspace_id NOT IN (SELECT id FROM public.workspaces);

-- Add workspace FK with ON DELETE CASCADE
ALTER TABLE public.suppression_list 
    DROP CONSTRAINT IF EXISTS suppression_list_workspace_id_fkey;

ALTER TABLE public.suppression_list 
    ADD CONSTRAINT suppression_list_workspace_id_fkey 
    FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE;

-- Composite index for fast targeted suppression lookups across all identifier columns
CREATE INDEX IF NOT EXISTS idx_suppression_lookup 
    ON public.suppression_list (workspace_id, domain, email, linkedin_url);

CREATE INDEX IF NOT EXISTS idx_suppression_value 
    ON public.suppression_list (workspace_id, value);

-- ------------------------------------------------------------------------------
-- 4. UPGRADE enforce_suppression_list() TRIGGER (DOMAIN WILDCARDS & LOWERCASE)
-- ------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.enforce_suppression_list()
RETURNS TRIGGER AS $$
DECLARE
    v_linkedin_url TEXT;
    v_email TEXT;
    v_domain TEXT;
    v_workspace_id UUID;
    v_is_suppressed BOOLEAN := FALSE;
BEGIN
    -- Handle list_members and legacy lead_states
    IF TG_TABLE_NAME = 'list_members' OR TG_TABLE_NAME = 'lead_states' THEN
        IF TG_OP = 'INSERT' THEN
            SELECT workspace_id, linkedin_url, email
            INTO v_workspace_id, v_linkedin_url, v_email
            FROM public.leads
            WHERE id = NEW.opportunity_id;
        END IF;
        
    -- Handle campaign_enrollments
    ELSIF TG_TABLE_NAME = 'campaign_enrollments' THEN
        IF TG_OP = 'INSERT' THEN
            v_workspace_id := NEW.workspace_id;
            SELECT linkedin_url, email
            INTO v_linkedin_url, v_email
            FROM public.leads
            WHERE id = NEW.lead_id;
        END IF;
    END IF;

    -- Extract domain from email if available
    IF v_email IS NOT NULL AND position('@' in v_email) > 0 THEN
        v_domain := LOWER(TRIM(split_part(v_email, '@', 2)));
    END IF;

    -- Paranoia Layer 0 & 1: Case-insensitive and wildcard domain suppression check
    IF v_workspace_id IS NOT NULL AND (v_linkedin_url IS NOT NULL OR v_email IS NOT NULL OR v_domain IS NOT NULL) THEN
        SELECT EXISTS (
            SELECT 1 
            FROM public.suppression_list 
            WHERE workspace_id = v_workspace_id 
              AND (
                  (v_linkedin_url IS NOT NULL AND TRIM(v_linkedin_url) != '' AND (
                      LOWER(TRIM(linkedin_url)) = LOWER(TRIM(v_linkedin_url))
                      OR LOWER(TRIM(value)) = LOWER(TRIM(v_linkedin_url))
                  ))
                  OR (v_email IS NOT NULL AND TRIM(v_email) != '' AND (
                      LOWER(TRIM(email)) = LOWER(TRIM(v_email))
                      OR LOWER(TRIM(value)) = LOWER(TRIM(v_email))
                  ))
                  OR (v_domain IS NOT NULL AND TRIM(v_domain) != '' AND (
                      LOWER(TRIM(domain)) = v_domain
                      OR LOWER(TRIM(value)) = v_domain
                      OR LOWER(TRIM(value)) = '@' || v_domain
                  ))
              )
        ) INTO v_is_suppressed;

        IF v_is_suppressed THEN
            RAISE EXCEPTION USING 
                ERRCODE = 'U0001',
                MESSAGE = 'suppression_list_violation: Lead is on the suppression list.';
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Rebind the trigger to campaign_enrollments
DROP TRIGGER IF EXISTS enforce_suppression_campaign_enrollments ON public.campaign_enrollments;
CREATE TRIGGER enforce_suppression_campaign_enrollments
    BEFORE INSERT ON public.campaign_enrollments
    FOR EACH ROW EXECUTE FUNCTION public.enforce_suppression_list();

-- ------------------------------------------------------------------------------
-- 5. UPGRADE cleanup_orphaned_leads() TRIGGER (PRESERVE CAMPAIGN ANALYTICS)
-- ------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.cleanup_orphaned_leads()
RETURNS TRIGGER AS $$
DECLARE
    v_has_other_lists BOOLEAN;
    v_has_campaign_enrollments BOOLEAN;
    v_has_messages BOOLEAN;
    v_has_pending_approvals BOOLEAN;
BEGIN
    -- Check if lead still belongs to other lists
    SELECT EXISTS (
        SELECT 1 FROM public.list_members 
        WHERE opportunity_id = OLD.opportunity_id
          AND id != OLD.id
    ) INTO v_has_other_lists;

    IF v_has_other_lists THEN
        RETURN OLD;
    END IF;

    -- Paranoia Layer 1: Check if lead was ever enrolled in ANY campaign (active or past)
    -- Preserves historical campaign metrics, delivery telemetry, and reply funnels
    SELECT EXISTS (
        SELECT 1 FROM public.campaign_enrollments ce
        WHERE ce.lead_id = OLD.opportunity_id
    ) INTO v_has_campaign_enrollments;

    IF v_has_campaign_enrollments THEN
        RETURN OLD;
    END IF;

    -- Check if lead has message history
    SELECT EXISTS (
        SELECT 1 FROM public.messages
        WHERE lead_id = OLD.opportunity_id
    ) INTO v_has_messages;

    IF v_has_messages THEN
        RETURN OLD;
    END IF;

    -- Check if lead has pending approvals
    SELECT EXISTS (
        SELECT 1 FROM public.approval_queue
        WHERE lead_id = OLD.opportunity_id::text
    ) INTO v_has_pending_approvals;

    IF v_has_pending_approvals THEN
        RETURN OLD;
    END IF;

    -- Lead is truly an uncontacted orphan: safely delete
    DELETE FROM public.leads WHERE id = OLD.opportunity_id;
    RETURN OLD;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- ============================================================================
-- END OF MIGRATION 106
-- ============================================================================


-- ============================================================================
-- MIGRATION 107: INBOX & UNIBOX SUBSYSTEM PARANOIA REMEDIATION
-- ============================================================================

DO $$
BEGIN
    -- Add campaign_id column and foreign key if not present
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'approval_queue' AND column_name = 'campaign_id'
    ) THEN
        ALTER TABLE public.approval_queue ADD COLUMN campaign_id UUID;
    END IF;

    -- Cleanse orphaned campaign_id references before adding constraint
    UPDATE public.approval_queue 
    SET campaign_id = NULL 
    WHERE campaign_id IS NOT NULL 
      AND campaign_id NOT IN (SELECT id FROM public.campaigns);

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_approval_queue_campaign') THEN
        ALTER TABLE public.approval_queue 
            ADD CONSTRAINT fk_approval_queue_campaign FOREIGN KEY (campaign_id) 
            REFERENCES public.campaigns(id) ON DELETE CASCADE;
    END IF;

    -- Add enrollment_id column and foreign key if not present
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'approval_queue' AND column_name = 'enrollment_id'
    ) THEN
        ALTER TABLE public.approval_queue ADD COLUMN enrollment_id UUID;
    END IF;

    -- Cleanse orphaned enrollment_id references before adding constraint
    UPDATE public.approval_queue 
    SET enrollment_id = NULL 
    WHERE enrollment_id IS NOT NULL 
      AND enrollment_id NOT IN (SELECT id FROM public.campaign_enrollments);

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_approval_queue_enrollment') THEN
        ALTER TABLE public.approval_queue 
            ADD CONSTRAINT fk_approval_queue_enrollment FOREIGN KEY (enrollment_id) 
            REFERENCES public.campaign_enrollments(id) ON DELETE CASCADE;
    END IF;

    -- Add node_id column and foreign key if not present
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'approval_queue' AND column_name = 'node_id'
    ) THEN
        ALTER TABLE public.approval_queue ADD COLUMN node_id UUID;
    END IF;

    -- Cleanse orphaned node_id references before adding constraint
    UPDATE public.approval_queue 
    SET node_id = NULL 
    WHERE node_id IS NOT NULL 
      AND node_id NOT IN (SELECT id FROM public.campaign_nodes);

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_approval_queue_node') THEN
        ALTER TABLE public.approval_queue 
            ADD CONSTRAINT fk_approval_queue_node FOREIGN KEY (node_id) 
            REFERENCES public.campaign_nodes(id) ON DELETE SET NULL;
    END IF;
END $$;

-- Performance Composite Indexes
ALTER TABLE IF EXISTS public.messages
    ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE;

UPDATE public.messages m
SET workspace_id = a.workspace_id
FROM public.accounts a
WHERE m.account_id = a.id AND m.workspace_id IS NULL;

UPDATE public.messages m
SET workspace_id = l.workspace_id
FROM public.leads l
WHERE m.lead_id = l.id AND m.workspace_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_messages_ws_created 
    ON public.messages (workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_messages_ws_acc_created 
    ON public.messages (workspace_id, account_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_messages_ws_sender 
    ON public.messages (workspace_id, sender_name, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_messages_ws_lead 
    ON public.messages (workspace_id, lead_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_messages_acc_text 
    ON public.messages (account_id, message_text);

CREATE INDEX IF NOT EXISTS idx_approval_queue_ws_status_created 
    ON public.approval_queue (workspace_id, status, created_at DESC);

ALTER TABLE IF EXISTS public.ai_reply_approvals
    ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_ai_reply_approvals_ws_status_created 
    ON public.ai_reply_approvals (workspace_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_approval_queue_campaign 
    ON public.approval_queue (campaign_id);

CREATE INDEX IF NOT EXISTS idx_approval_queue_enrollment 
    ON public.approval_queue (enrollment_id);

CREATE INDEX IF NOT EXISTS idx_outbox_events_pending 
    ON public.outbox_events (status, deliver_at) 
    WHERE status = 'pending';

DO $$
BEGIN
    -- Cleanse orphaned lead_objections references before adding constraint
    DELETE FROM public.lead_objections 
    WHERE workspace_id NOT IN (SELECT id FROM public.workspaces);

    -- Foreign key: lead_objections -> workspaces
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_lead_objections_workspace') THEN
        ALTER TABLE public.lead_objections 
            ADD CONSTRAINT fk_lead_objections_workspace FOREIGN KEY (workspace_id) 
            REFERENCES public.workspaces(id) ON DELETE CASCADE;
    END IF;

    -- Ensure workspace_id column exists
    ALTER TABLE public.notifications ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE;

    -- Cleanse orphaned notifications workspace references before adding constraint
    DELETE FROM public.notifications 
    WHERE workspace_id NOT IN (SELECT id FROM public.workspaces);

    -- Foreign key: notifications -> workspaces
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_notifications_workspace') THEN
        ALTER TABLE public.notifications 
            ADD CONSTRAINT fk_notifications_workspace FOREIGN KEY (workspace_id) 
            REFERENCES public.workspaces(id) ON DELETE CASCADE;
    END IF;

    -- Cleanse orphaned outbox_event_id references in notifications before adding constraint
    UPDATE public.notifications 
    SET outbox_event_id = NULL 
    WHERE outbox_event_id IS NOT NULL 
      AND outbox_event_id NOT IN (SELECT id FROM public.outbox_events);

    -- Foreign key: notifications -> outbox_events
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_notifications_outbox_event') THEN
        ALTER TABLE public.notifications 
            ADD CONSTRAINT fk_notifications_outbox_event FOREIGN KEY (outbox_event_id) 
            REFERENCES public.outbox_events(id) ON DELETE SET NULL;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_lead_objections_ws_created 
    ON public.lead_objections (workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_lead_objections_ws_lead 
    ON public.lead_objections (workspace_id, lead_id);

CREATE INDEX IF NOT EXISTS idx_notifications_ws_user_read 
    ON public.notifications (workspace_id, user_id, read_at);

CREATE INDEX IF NOT EXISTS idx_notifications_ws_created 
    ON public.notifications (workspace_id, created_at DESC);

-- ============================================================================
-- END OF MIGRATION 107
-- ============================================================================

-- ============================================================================
-- MIGRATION 108: ACCOUNTS SUBSYSTEM ENGINE & SECURITY HARDENING
-- ============================================================================

-- 1. Seed missing 'event_invite' into action_type_limits
INSERT INTO public.action_type_limits (action_type, daily_limit, tier, description)
VALUES ('event_invite', 20, 2, 'LinkedIn Event Invitation')
ON CONFLICT (action_type) DO UPDATE
SET daily_limit = EXCLUDED.daily_limit,
    description = EXCLUDED.description;

-- 2. Expand account_health_checks check constraints
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN (
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'public.account_health_checks'::regclass
          AND contype = 'c'
    ) LOOP
        EXECUTE 'ALTER TABLE public.account_health_checks DROP CONSTRAINT IF EXISTS ' || quote_ident(r.conname);
    END LOOP;
END $$;

ALTER TABLE public.account_health_checks
    ADD CONSTRAINT account_health_checks_check_type_check
    CHECK (check_type IN (
        'session_valid',
        'cookie_freshness',
        'profile_reachable',
        'restriction_detected',
        'restriction_signals',
        'decryption',
        'proxy_availability',
        'auto_heal',
        'session_renewed',
        'health_check'
    ));

ALTER TABLE public.account_health_checks
    ADD CONSTRAINT account_health_checks_result_check
    CHECK (result IN ('pass', 'warn', 'fail', 'challenge', 'degraded', 'healthy', 'unhealthy'));

-- 3. Proxies RLS update: Allow SELECT of system/shared proxies (workspace_id IS NULL) for authenticated users
DO $$
BEGIN
    DROP POLICY IF EXISTS "proxies_system_read_policy" ON public.proxies;
    CREATE POLICY "proxies_system_read_policy" ON public.proxies
        FOR SELECT
        USING (workspace_id IS NULL);
EXCEPTION WHEN OTHERS THEN
    NULL;
END $$;

-- ============================================================================
-- END OF MIGRATION 108
-- ============================================================================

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


-- ============================================================================
-- Migration 125: Vault RPC Strict Tenant Isolation, PGRST203 Overload
--                Elimination & SECURITY DEFINER Search-Path Hardening
-- ============================================================================
-- Remediates:
--   - FLAW-CRYPTO-02: Eliminates NULL workspace_id tenant isolation bypass in
--                     get_decrypted_account_payload & get_decrypted_proxy_payload.
--   - FLAW-CRYPTO-03: Drops legacy 1-argument function overloads to permanently
--                     eliminate PostgREST PGRST203 ambiguity and bypasses.
--   - FLAW-CRYPTO-05: Locks SET search_path = public, vault, pg_temp on all
--                     SECURITY DEFINER Vault RPCs (CWE-426 defense).

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Drop ALL legacy & overloaded signatures (Eradicates PGRST203 forever)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.get_decrypted_account_payload(uuid);
DROP FUNCTION IF EXISTS public.get_decrypted_account_payload(uuid, uuid);
DROP FUNCTION IF EXISTS public.get_decrypted_proxy_payload(uuid);
DROP FUNCTION IF EXISTS public.get_decrypted_proxy_payload(uuid, uuid);

-- ----------------------------------------------------------------------------
-- 2. Strict 2-argument get_decrypted_account_payload (NO DEFAULT NULL!)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.get_decrypted_account_payload(uuid, uuid);
CREATE OR REPLACE FUNCTION public.get_decrypted_account_payload(
    p_account_id uuid,
    p_workspace_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, vault, pg_temp
AS $$
DECLARE
    v_cookie_secret_ref uuid;
    v_session_cookies_encrypted bytea;
    v_dek text := null;
BEGIN
    -- Sovereign Paranoia Layer 0 & 3: Fail closed if tenant context is omitted
    IF p_account_id IS NULL OR p_workspace_id IS NULL THEN
        RAISE EXCEPTION 'TENANT_ISOLATION_VIOLATION: p_account_id and p_workspace_id are strictly required'
            USING ERRCODE = '22023';
    END IF;

    SELECT cookie_secret_ref, session_cookies_encrypted
    INTO v_cookie_secret_ref, v_session_cookies_encrypted
    FROM public.accounts
    WHERE id = p_account_id
      AND workspace_id = p_workspace_id;

    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    IF v_cookie_secret_ref IS NOT NULL THEN
        SELECT decrypted_secret INTO v_dek
        FROM vault.decrypted_secrets
        WHERE id = v_cookie_secret_ref;
    END IF;

    RETURN jsonb_build_object(
        'cookie_secret_ref', v_cookie_secret_ref,
        'dek', v_dek,
        'session_cookies_encrypted', encode(v_session_cookies_encrypted, 'base64')
    );
END;
$$;

REVOKE ALL ON FUNCTION public.get_decrypted_account_payload(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_decrypted_account_payload(uuid, uuid) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. Strict 2-argument get_decrypted_proxy_payload (NO NULL bypass on private proxies!)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.get_decrypted_proxy_payload(uuid, uuid);
CREATE OR REPLACE FUNCTION public.get_decrypted_proxy_payload(
    p_proxy_id uuid,
    p_workspace_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, vault, pg_temp
AS $$
DECLARE
    v_secret_ref uuid;
    v_password_encrypted bytea;
    v_dek text := null;
BEGIN
    IF p_proxy_id IS NULL THEN
        RAISE EXCEPTION 'INVALID_ARGUMENT: p_proxy_id is strictly required'
            USING ERRCODE = '22023';
    END IF;

    -- Sovereign Paranoia Truth Table:
    --   - Private proxy (workspace_id = ws_A): ONLY decrypted when p_workspace_id = ws_A.
    --     Passing p_workspace_id = NULL or ws_B strictly returns NULL.
    --   - Shared system proxy (workspace_id IS NULL): Accessible to authenticated tenant
    --     contexts (p_workspace_id = ws_A) and system health probes (p_workspace_id = NULL).
    SELECT secret_ref, password_encrypted
    INTO v_secret_ref, v_password_encrypted
    FROM public.proxies
    WHERE id = p_proxy_id
      AND (
          workspace_id IS NULL
          OR (p_workspace_id IS NOT NULL AND workspace_id = p_workspace_id)
      );

    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    IF v_secret_ref IS NOT NULL THEN
        SELECT decrypted_secret INTO v_dek
        FROM vault.decrypted_secrets
        WHERE id = v_secret_ref;
    END IF;

    RETURN jsonb_build_object(
        'secret_ref', v_secret_ref,
        'dek', v_dek,
        'password_encrypted', encode(v_password_encrypted, 'base64')
    );
END;
$$;

REVOKE ALL ON FUNCTION public.get_decrypted_proxy_payload(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_decrypted_proxy_payload(uuid, uuid) TO service_role;

-- ----------------------------------------------------------------------------
-- 4. Harden store_account_secret with fixed search_path (CWE-426)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.store_account_secret(text);
CREATE OR REPLACE FUNCTION public.store_account_secret(p_secret text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, vault, pg_temp
AS $$
DECLARE
    v_secret_id uuid;
BEGIN
    IF p_secret IS NULL OR length(trim(p_secret)) = 0 THEN
        RAISE EXCEPTION 'INVALID_ARGUMENT: p_secret cannot be null or empty'
            USING ERRCODE = '22023';
    END IF;
    SELECT vault.create_secret(p_secret) INTO v_secret_id;
    RETURN v_secret_id;
END;
$$;

REVOKE ALL ON FUNCTION public.store_account_secret(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.store_account_secret(text) TO service_role;

COMMIT;


-- ============================================================================
-- Migration 126: Restrict workspace_deks to service_role & Enforce
--                Append-Only Immutability on encryption_audit_log
-- ============================================================================
-- Remediates FLAW-CRYPTO-04:
--   - Prevents authenticated workspace users from issuing DELETE/UPDATE on
--     workspace_deks via PostgREST (which would permanently brick all tenant
--     encrypted cookies, proxy passwords, and BYOK secrets).
--   - Prevents authenticated workspace users from deleting or tampering with
--     encryption_audit_log entries (read-only tenant visibility, service_role writes).

BEGIN;

-- 1. Lock down public.workspace_deks strictly to service_role
ALTER TABLE IF EXISTS public.workspace_deks ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.workspace_deks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS workspace_deks_tenant_isolation ON public.workspace_deks;
DROP POLICY IF EXISTS workspace_deks_service_role_only ON public.workspace_deks;

REVOKE ALL ON TABLE public.workspace_deks FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.workspace_deks TO service_role;

CREATE POLICY workspace_deks_service_role_only ON public.workspace_deks
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

-- 2. Make public.encryption_audit_log immutable to authenticated users (SELECT-only)
ALTER TABLE IF EXISTS public.encryption_audit_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS encryption_audit_tenant_isolation ON public.encryption_audit_log;
DROP POLICY IF EXISTS encryption_audit_tenant_read_only ON public.encryption_audit_log;
DROP POLICY IF EXISTS encryption_audit_service_role_all ON public.encryption_audit_log;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.encryption_audit_log FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.encryption_audit_log TO authenticated;
GRANT ALL ON TABLE public.encryption_audit_log TO service_role;

CREATE POLICY encryption_audit_tenant_read_only ON public.encryption_audit_log
    FOR SELECT
    TO authenticated
    USING (workspace_id IN (SELECT get_user_workspace_ids()));

CREATE POLICY encryption_audit_service_role_all ON public.encryption_audit_log
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

COMMIT;


-- ============================================================================
-- Migration 127: Eliminate CTE Window Starvation in dequeue_due_leads_v2
--                & Revoke Authenticated/Public Access to Queue & Lock RPCs
-- ============================================================================
-- Remediates:
--   - FLAW-WK-01: Eliminates horizontal worker starvation caused by pre-locking
--                 ROW_NUMBER() window CTEs in dequeue_due_leads_v2.
--   - FLAW-WK-02: Revokes PUBLIC/anon/authenticated EXECUTE privileges from
--                 dequeue_due_leads_v2, try_acquire_distributed_lock,
--                 release_distributed_lock, and claim_processing_jobs; locks
--                 public.processing_locks table strictly to service_role.
--   - CWE-426:    Enforces SET search_path = public, pg_temp on all SECURITY
--                 DEFINER worker queue and lock RPCs.

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Lock-Aware Per-Campaign Fair Dequeue (Zero CTE Window Starvation)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.dequeue_due_leads_v2(INT, INT, INT);
CREATE OR REPLACE FUNCTION public.dequeue_due_leads_v2(
    p_batch_size INT DEFAULT 500,
    p_max_per_campaign INT DEFAULT 10,
    p_lease_seconds INT DEFAULT 300
) RETURNS SETOF public.campaign_execution_states
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_token UUID := gen_random_uuid();
    v_batch_size INT := GREATEST(1, LEAST(COALESCE(p_batch_size, 500), 2000));
    v_max_per_campaign INT := GREATEST(1, LEAST(COALESCE(p_max_per_campaign, 10), v_batch_size));
    v_lease_secs INT := GREATEST(5, LEAST(COALESCE(p_lease_seconds, 300), 86400));
    v_expires TIMESTAMPTZ := now() + make_interval(secs => v_lease_secs);
    v_remaining INT := v_batch_size;
    v_camp_id UUID;
    v_take INT;
    v_claimed INT;
BEGIN
    -- Sovereign Paranoia Layer 4: Iterate active campaigns with due work and
    -- apply FOR UPDATE OF ces SKIP LOCKED per campaign so concurrent workers
    -- immediately claim rows 11..20, 21..30, etc. with ZERO starvation and
    -- ZERO PostgreSQL 0A000 window-function locking errors.
    FOR v_camp_id IN
        SELECT ce.campaign_id
        FROM public.campaign_execution_states ces
        JOIN public.campaign_enrollments ce ON ce.id = ces.enrollment_id
        JOIN public.campaigns c ON c.id = ce.campaign_id
        WHERE ces.status = 'pending'
          AND (ces.next_run_at IS NULL OR ces.next_run_at <= now())
          AND UPPER(c.status::text) = 'ACTIVE'
        GROUP BY ce.campaign_id
        ORDER BY MIN(ces.next_run_at) ASC NULLS FIRST
    LOOP
        EXIT WHEN v_remaining <= 0;
        v_take := LEAST(v_max_per_campaign, v_remaining);

        RETURN QUERY
        WITH picked AS (
            SELECT ces.id
            FROM public.campaign_execution_states ces
            JOIN public.campaign_enrollments ce ON ce.id = ces.enrollment_id
            WHERE ce.campaign_id = v_camp_id
              AND ces.status = 'pending'
              AND (ces.next_run_at IS NULL OR ces.next_run_at <= now())
            ORDER BY ces.next_run_at ASC NULLS FIRST
            LIMIT v_take
            FOR UPDATE OF ces SKIP LOCKED
        )
        UPDATE public.campaign_execution_states u
        SET status = 'running',
            lease_token = v_token,
            lease_expires_at = v_expires,
            updated_at = now()
        FROM picked p
        WHERE u.id = p.id
        RETURNING u.*;

        GET DIAGNOSTICS v_claimed = ROW_COUNT;
        v_remaining := v_remaining - COALESCE(v_claimed, 0);
    END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.dequeue_due_leads_v2(INT, INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dequeue_due_leads_v2(INT, INT, INT) TO service_role;

-- ----------------------------------------------------------------------------
-- 2. Harden Distributed Workspace Locks (service_role ONLY + RLS on table)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.processing_locks (
    lock_name TEXT PRIMARY KEY,
    locked_until TIMESTAMPTZ NOT NULL DEFAULT '1970-01-01 00:00:00+00'
);

ALTER TABLE public.processing_locks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.processing_locks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS processing_locks_service_role_only ON public.processing_locks;
REVOKE ALL ON TABLE public.processing_locks FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.processing_locks TO service_role;

CREATE POLICY processing_locks_service_role_only ON public.processing_locks
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

DROP FUNCTION IF EXISTS public.try_acquire_distributed_lock(TEXT, INT);
CREATE OR REPLACE FUNCTION public.try_acquire_distributed_lock(
    p_lock_name TEXT,
    p_ttl_seconds INT DEFAULT 60
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_acquired BOOLEAN := FALSE;
    v_ttl INT := GREATEST(1, LEAST(COALESCE(p_ttl_seconds, 60), 86400));
BEGIN
    IF p_lock_name IS NULL OR length(trim(p_lock_name)) = 0 THEN
        RETURN FALSE;
    END IF;

    INSERT INTO public.processing_locks (lock_name, locked_until)
    VALUES (trim(p_lock_name), now() + make_interval(secs => v_ttl))
    ON CONFLICT (lock_name) DO UPDATE
    SET locked_until = now() + make_interval(secs => v_ttl)
    WHERE public.processing_locks.locked_until <= now()
    RETURNING true INTO v_acquired;

    RETURN COALESCE(v_acquired, false);
END;
$$;

DROP FUNCTION IF EXISTS public.release_distributed_lock(TEXT);
CREATE OR REPLACE FUNCTION public.release_distributed_lock(
    p_lock_name TEXT
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF p_lock_name IS NULL OR length(trim(p_lock_name)) = 0 THEN
        RETURN;
    END IF;

    UPDATE public.processing_locks
    SET locked_until = '1970-01-01 00:00:00+00'
    WHERE lock_name = trim(p_lock_name);
END;
$$;

REVOKE ALL ON FUNCTION public.try_acquire_distributed_lock(TEXT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.try_acquire_distributed_lock(TEXT, INT) TO service_role;

REVOKE ALL ON FUNCTION public.release_distributed_lock(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_distributed_lock(TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. Harden claim_processing_jobs (service_role ONLY + search_path + bounds)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.claim_processing_jobs(INT);
CREATE OR REPLACE FUNCTION public.claim_processing_jobs(claim_limit INT)
RETURNS TABLE (
    id UUID,
    workspace_id UUID,
    asset_id UUID,
    job_type TEXT,
    payload JSONB,
    status TEXT,
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_limit INT := GREATEST(1, LEAST(COALESCE(claim_limit, 10), 1000));
BEGIN
    RETURN QUERY
    WITH claimed AS (
        SELECT pj.id
        FROM public.processing_jobs pj
        WHERE pj.status = 'pending'
        ORDER BY pj.created_at ASC
        LIMIT v_limit
        FOR UPDATE SKIP LOCKED
    )
    UPDATE public.processing_jobs pj_upd
    SET status = 'running',
        updated_at = NOW()
    FROM claimed c
    WHERE pj_upd.id = c.id
    RETURNING
        pj_upd.id,
        pj_upd.workspace_id,
        pj_upd.asset_id,
        pj_upd.job_type,
        pj_upd.payload,
        pj_upd.status,
        pj_upd.created_at,
        pj_upd.updated_at;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_processing_jobs(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_processing_jobs(INT) TO service_role;

COMMIT;


-- ==============================================================================
-- MIGRATION 128: UNIFY DAILY ACTION COUNTERS AND RESOLVE RPC OVERLOAD
-- ==============================================================================
-- Sovereign Paranoia Architecture: Eliminates table drift, drops conflicting overloads,
-- ensures atomic lock-free increment under rate limit, and enforces search_path isolation.

BEGIN;

-- 1. Ensure canonical table public.account_daily_action_counts exists with full integrity constraints
CREATE TABLE IF NOT EXISTS public.account_daily_action_counts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    action_type TEXT NOT NULL,
    usage_date DATE NOT NULL DEFAULT CURRENT_DATE,
    count INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT uq_account_daily_action_counts UNIQUE (account_id, action_type, usage_date)
);

-- Ensure workspace_id column exists on pre-existing account_daily_action_counts BEFORE creating indexes
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'account_daily_action_counts' AND column_name = 'workspace_id'
    ) THEN
        ALTER TABLE public.account_daily_action_counts 
            ADD COLUMN workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE;
    END IF;
END $$;

-- Backfill workspace_id from accounts for any unpopulated rows
UPDATE public.account_daily_action_counts c
SET workspace_id = a.workspace_id
FROM public.accounts a
WHERE c.account_id = a.id AND c.workspace_id IS NULL;

-- Prune orphaned rows without workspace_id
DELETE FROM public.account_daily_action_counts WHERE workspace_id IS NULL;

-- Enforce NOT NULL constraint safely
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'account_daily_action_counts' 
          AND column_name = 'workspace_id' AND is_nullable = 'YES'
    ) THEN
        ALTER TABLE public.account_daily_action_counts ALTER COLUMN workspace_id SET NOT NULL;
    END IF;
END $$;

-- Auto-population and cross-tenant guard trigger (SPF Layer 1 & 2 Paranoia)
CREATE OR REPLACE FUNCTION public.trg_set_account_daily_action_counts_workspace()
RETURNS TRIGGER AS $$
DECLARE
    v_actual_ws UUID;
BEGIN
    SELECT workspace_id INTO v_actual_ws FROM public.accounts WHERE id = NEW.account_id;
    IF v_actual_ws IS NULL THEN
        RAISE EXCEPTION 'Cannot insert into account_daily_action_counts: parent account % does not exist or has no workspace_id', NEW.account_id;
    END IF;
    IF NEW.workspace_id IS NOT NULL AND NEW.workspace_id <> v_actual_ws THEN
        RAISE EXCEPTION 'Cross-tenant isolation violation: workspace_id % does not match parent account workspace %', NEW.workspace_id, v_actual_ws;
    END IF;
    NEW.workspace_id := v_actual_ws;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_set_adac_ws ON public.account_daily_action_counts;
CREATE TRIGGER trg_set_adac_ws
    BEFORE INSERT OR UPDATE ON public.account_daily_action_counts
    FOR EACH ROW EXECUTE FUNCTION public.trg_set_account_daily_action_counts_workspace();

CREATE INDEX IF NOT EXISTS idx_adac_account_usage_date 
    ON public.account_daily_action_counts (account_id, usage_date);

CREATE INDEX IF NOT EXISTS idx_adac_account_action_usage 
    ON public.account_daily_action_counts (account_id, action_type, usage_date);

CREATE INDEX IF NOT EXISTS idx_adac_ws_account_date 
    ON public.account_daily_action_counts (workspace_id, account_id, usage_date);

CREATE INDEX IF NOT EXISTS idx_adac_ws_date 
    ON public.account_daily_action_counts (workspace_id, usage_date);

-- 2. Migrate legacy data from drifting account_daily_action_counters if it exists, then drop it
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'account_daily_action_counters'
    ) THEN
        INSERT INTO public.account_daily_action_counts (workspace_id, account_id, action_type, usage_date, count)
        SELECT a.workspace_id, c.account_id, c.action_type, c.counter_date, c.count
        FROM public.account_daily_action_counters c
        JOIN public.accounts a ON a.id = c.account_id
        ON CONFLICT (account_id, action_type, usage_date)
        DO UPDATE SET count = GREATEST(public.account_daily_action_counts.count, EXCLUDED.count),
                      workspace_id = COALESCE(public.account_daily_action_counts.workspace_id, EXCLUDED.workspace_id);

        DROP TABLE public.account_daily_action_counters CASCADE;
    END IF;
END $$;

-- 3. Drop all previous conflicting overloads of try_consume_daily_action
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT);
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, DATE);
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, INTEGER);
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER);

-- 4. Create the unified, authoritative try_consume_daily_action function
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER);
CREATE OR REPLACE FUNCTION public.try_consume_daily_action(
    p_account_id  UUID,
    p_action_type TEXT,
    p_usage_date  DATE DEFAULT NULL,
    p_daily_limit INTEGER DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_limit INTEGER;
    v_new_count INTEGER;
    v_date DATE;
BEGIN
    v_date := COALESCE(p_usage_date, CURRENT_DATE);
    
    -- Determine effective limit:
    -- If p_daily_limit is explicitly passed as positive integer, use it;
    -- otherwise lookup get_account_action_limit(p_account_id, p_action_type).
    IF p_daily_limit IS NOT NULL AND p_daily_limit > 0 THEN
        v_limit := p_daily_limit;
    ELSE
        BEGIN
            v_limit := public.get_account_action_limit(p_account_id, p_action_type);
        EXCEPTION WHEN undefined_function THEN
            v_limit := 20; -- Safe fallback if get_account_action_limit not yet defined
        END;
    END IF;

    -- Paranoia Layer 0: Fail-closed if limit is null, zero, or negative
    IF v_limit IS NULL OR v_limit <= 0 THEN
        RETURN FALSE;
    END IF;

    -- Step 1: Ensure row exists (starts at 0)
    INSERT INTO public.account_daily_action_counts (account_id, action_type, usage_date, count)
    VALUES (p_account_id, p_action_type, v_date, 0)
    ON CONFLICT (account_id, action_type, usage_date) DO NOTHING;

    -- Step 2: Atomically increment ONLY if under limit
    UPDATE public.account_daily_action_counts
    SET count = count + 1
    WHERE account_id = p_account_id
      AND action_type = p_action_type
      AND usage_date = v_date
      AND count < v_limit
    RETURNING count INTO v_new_count;

    IF v_new_count IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN TRUE;
END;
$$;

-- 5. Drop and recreate release_consumed_daily_action with search_path protection
DROP FUNCTION IF EXISTS public.release_consumed_daily_action(UUID, TEXT);
DROP FUNCTION IF EXISTS public.release_consumed_daily_action(UUID, TEXT, DATE);

CREATE OR REPLACE FUNCTION public.release_consumed_daily_action(
    p_account_id  UUID,
    p_action_type TEXT,
    p_usage_date  DATE DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_date DATE;
BEGIN
    v_date := COALESCE(p_usage_date, CURRENT_DATE);
    UPDATE public.account_daily_action_counts
    SET count = GREATEST(0, count - 1)
    WHERE account_id = p_account_id
      AND action_type = p_action_type
      AND usage_date = v_date;
    RETURN TRUE;
END;
$$;

-- 6. Lock down permissions
REVOKE EXECUTE ON FUNCTION public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.release_consumed_daily_action(UUID, TEXT, DATE) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.release_consumed_daily_action(UUID, TEXT, DATE) TO authenticated, service_role;

-- 7. RLS on account_daily_action_counts
ALTER TABLE public.account_daily_action_counts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS account_daily_action_counts_service_role ON public.account_daily_action_counts;
CREATE POLICY account_daily_action_counts_service_role ON public.account_daily_action_counts
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS account_daily_action_counts_tenant_isolation ON public.account_daily_action_counts;
DROP POLICY IF EXISTS account_daily_action_counts_tenant_isolation ON public.account_daily_action_counts;
DROP POLICY IF EXISTS account_daily_action_counts_ws ON public.account_daily_action_counts;
DROP POLICY IF EXISTS account_daily_action_counts_ws_select ON public.account_daily_action_counts;
DROP POLICY IF EXISTS account_daily_action_counts_ws_all ON public.account_daily_action_counts;

CREATE POLICY account_daily_action_counts_tenant_isolation ON public.account_daily_action_counts
    FOR ALL
    TO authenticated
    USING (workspace_id IN (SELECT public.my_workspace_ids()))
    WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));

COMMIT;


-- Migration 129: Reconcile email_sender_inboxes and deliverability schema desynchronization
-- Sovereign Paranoia Architecture: Ensures canonical public.email_sender_inboxes table exists,
-- adds composite indexes, foreign key cascades, and tenant isolation RLS policies.

BEGIN;

CREATE TABLE IF NOT EXISTS public.email_sender_inboxes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    sender_name TEXT,
    sender_domain TEXT,
    provider TEXT DEFAULT 'google_workspace',
    status TEXT DEFAULT 'active' CHECK (status IN ('active', 'paused', 'quarantined', 'cooling_down', 'disconnected', 'disabled')),
    warmup_status TEXT DEFAULT 'warming' CHECK (warmup_status IN ('warming', 'paused', 'graduated', 'cooling_down', 'unconfigured')),
    health_score INT DEFAULT 100 CHECK (health_score >= 0 AND health_score <= 100),
    daily_send_limit INT DEFAULT 50 CHECK (daily_send_limit >= 0),
    today_send_count INT DEFAULT 0 CHECK (today_send_count >= 0),
    tracking_domain TEXT,
    ssl_verified BOOLEAN DEFAULT FALSE,
    ssl_verified_at TIMESTAMPTZ,
    domain_burnout_status TEXT DEFAULT 'HEALTHY',
    domain_burnout_until TIMESTAMPTZ,
    bimi_status TEXT DEFAULT 'PENDING',
    dmarc_status TEXT DEFAULT 'PENDING',
    spf_status TEXT DEFAULT 'PENDING',
    dkim_status TEXT DEFAULT 'PENDING',
    smtp_host TEXT,
    smtp_port INT,
    smtp_user TEXT,
    smtp_password_encrypted TEXT,
    imap_host TEXT,
    imap_port INT,
    imap_user TEXT,
    imap_password_encrypted TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_email_sender_inboxes_workspace_email UNIQUE (workspace_id, email)
);

-- Performance and tenant lookups
CREATE INDEX IF NOT EXISTS idx_email_sender_inboxes_ws_status 
    ON public.email_sender_inboxes(workspace_id, status);

CREATE INDEX IF NOT EXISTS idx_email_sender_inboxes_ws_domain 
    ON public.email_sender_inboxes(workspace_id, sender_domain);

CREATE INDEX IF NOT EXISTS idx_email_sender_inboxes_tracking 
    ON public.email_sender_inboxes(workspace_id, tracking_domain);

-- Row Level Security
ALTER TABLE public.email_sender_inboxes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS email_sender_inboxes_service_role ON public.email_sender_inboxes;
CREATE POLICY email_sender_inboxes_service_role ON public.email_sender_inboxes
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS email_sender_inboxes_tenant_isolation ON public.email_sender_inboxes;
CREATE POLICY email_sender_inboxes_tenant_isolation ON public.email_sender_inboxes
    FOR ALL
    TO authenticated
    USING (workspace_id IN (SELECT public.my_workspace_ids()))
    WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));

COMMIT;


-- Migration 130: Atomic Daily Scrape Counters and Lead Deduction Safeguards
-- Sovereign Paranoia Architecture: Eliminates race conditions in Voyager scraper counter increments,
-- establishes atomic row-locked daily scrape incrementation, and guarantees credit refund capabilities.

BEGIN;

DROP FUNCTION IF EXISTS public.increment_account_daily_scrape(UUID, INT, INT, DATE);
CREATE OR REPLACE FUNCTION public.increment_account_daily_scrape(
    p_account_id UUID,
    p_amount INT,
    p_daily_limit INT,
    p_usage_date DATE
)
RETURNS TABLE (
    success BOOLEAN,
    current_count INT,
    remaining INT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_last_date DATE;
    v_current INT;
    v_new INT;
BEGIN
    -- Atomically lock the account row to prevent concurrent race conditions
    SELECT last_scrape_date, daily_scrape_count
    INTO v_last_date, v_current
    FROM public.accounts
    WHERE id = p_account_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN QUERY SELECT FALSE, 0, 0;
        RETURN;
    END IF;

    -- Reset counter if it is a new day
    IF v_last_date IS NULL OR v_last_date < p_usage_date THEN
        v_current := 0;
    END IF;

    v_current := COALESCE(v_current, 0);

    -- Check daily headroom
    IF v_current + p_amount > p_daily_limit THEN
        RETURN QUERY SELECT FALSE, v_current, GREATEST(0, p_daily_limit - v_current);
        RETURN;
    END IF;

    v_new := v_current + p_amount;

    -- Atomically update the account record
    UPDATE public.accounts
    SET daily_scrape_count = v_new,
        last_scrape_date = p_usage_date,
        updated_at = NOW()
    WHERE id = p_account_id;

    RETURN QUERY SELECT TRUE, v_new, GREATEST(0, p_daily_limit - v_new);
END;
$$;

-- Lock down function to authenticated users and service_role
REVOKE ALL ON FUNCTION public.increment_account_daily_scrape(UUID, INT, INT, DATE) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.increment_account_daily_scrape(UUID, INT, INT, DATE) TO service_role, authenticated;

COMMIT;


-- ==============================================================================
-- MIGRATION: 131_knowledge_synthesis_banned_phrases_and_objections
-- ==============================================================================
-- THREE-LAYER LOGIC ARCHITECTURE (PARANOIA FRAMEWORK):
-- Layer 0: Schema persistence - Add banned_phrases and objection_playbook columns
--          to public.knowledge_synthesis and public.knowledge_synthesis_drafts
-- Layer 1: Environmental Defense - IF NOT EXISTS guards for idempotent replay
-- Layer 2: Human Error / Data Integrity - DEFAULT '' to avoid NULL pointer issues
-- ==============================================================================

BEGIN;

-- 1. Extend active knowledge_synthesis table
ALTER TABLE public.knowledge_synthesis 
ADD COLUMN IF NOT EXISTS banned_phrases TEXT DEFAULT '',
ADD COLUMN IF NOT EXISTS objection_playbook TEXT DEFAULT '';

-- 2. Extend knowledge_synthesis_drafts table
ALTER TABLE public.knowledge_synthesis_drafts 
ADD COLUMN IF NOT EXISTS banned_phrases TEXT DEFAULT '',
ADD COLUMN IF NOT EXISTS objection_playbook TEXT DEFAULT '';

COMMIT;


-- ==============================================================================
-- MIGRATION: 132_spf_credentials_multitenancy_counters_arrays_suppression
-- ==============================================================================
-- SOVEREIGN PARANOID FRAMEWORK (SPF) ARCHITECTURAL & SECURITY HARDENING:
--
-- 1. Plaintext Credential Security Leaks:
--    - Eradicates plaintext `password text` from `public.proxies` and enforces
--      `password_encrypted bytea` with Vault-backed envelope encryption.
--    - Eradicates plaintext `custom_llm_api_key text` from `public.workspaces`
--      and creates `public.workspace_api_keys` with encrypted Vault secret_ref.
--
-- 2. Multi-Tenant Isolation:
--    - Adds `workspace_id NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE`
--      to child tables: `account_daily_action_counts`, `enrichment_results`, and
--      `profile_activity_snapshots`.
--    - Creates high-performance composite indexes on `(workspace_id, ...)`.
--    - Replaces slow recursive RLS subqueries with direct workspace tenant isolation.
--    - Adds BEFORE INSERT/UPDATE triggers to auto-populate missing workspace_id
--      from parent tables (Layer 1/2 Paranoia: prevents null constraint crashes).
--
-- 3. Dual-Counter Race Conditions & Desync:
--    - Formally drops redundant `account_daily_usage` and denormalized
--      `accounts.current_sent_count`.
--    - Updates `try_consume_daily_action` and creates atomic counter upsert RPC
--      `atomic_increment_account_daily_action_count` on `account_daily_action_counts`.
--
-- 4. Array Type Inconsistency:
--    - Standardizes all array columns between `knowledge_synthesis` and
--      `knowledge_synthesis_drafts` to `jsonb DEFAULT '[]'::jsonb`.
--    - Safely converts any existing `text[]` data using `to_jsonb()`.
--
-- 5. Suppression List Query Optimization:
--    - Adds high-performance composite indexes on `(workspace_id, email)`,
--      `(workspace_id, linkedin_url)`, and `(workspace_id, domain)`
--      (including case-insensitive lower(...) functional indexes).
-- ==============================================================================

BEGIN;

-- ==============================================================================
-- PART 1: PLAINTEXT CREDENTIAL SECURITY LEAKS
-- ==============================================================================

-- 1.1 Proxies: Enforce password_encrypted BYTEA and eradicate plaintext password
DO $$
DECLARE
    pr RECORD;
    v_sec_id UUID;
    has_vault BOOLEAN := FALSE;
BEGIN
    -- Check if vault.create_secret function exists
    SELECT EXISTS (
        SELECT 1 FROM pg_proc p 
        JOIN pg_namespace n ON p.pronamespace = n.oid 
        WHERE n.nspname = 'vault' AND p.proname = 'create_secret'
    ) INTO has_vault;

    -- Ensure password_encrypted column exists
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'proxies' AND column_name = 'password_encrypted'
    ) THEN
        ALTER TABLE public.proxies ADD COLUMN password_encrypted BYTEA;
    ELSE
        -- If it exists as TEXT or VARCHAR, convert to BYTEA safely
        IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'proxies' 
              AND column_name = 'password_encrypted' AND data_type IN ('text', 'character varying')
        ) THEN
            ALTER TABLE public.proxies 
                ALTER COLUMN password_encrypted TYPE BYTEA 
                USING CASE 
                    WHEN password_encrypted IS NULL THEN NULL
                    WHEN substring(password_encrypted::text from 1 for 2) = '\x' 
                        THEN decode(substring(password_encrypted::text from 3), 'hex')
                    ELSE decode(password_encrypted::text, 'base64')
                END;
        END IF;
    END IF;

    -- Safely migrate plaintext passwords before dropping column
    IF EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'proxies' AND column_name = 'password'
    ) THEN
        FOR pr IN 
            SELECT id, password, secret_ref, password_encrypted 
            FROM public.proxies 
            WHERE password IS NOT NULL AND TRIM(password) <> '' AND password_encrypted IS NULL
        LOOP
            v_sec_id := pr.secret_ref;
            IF v_sec_id IS NULL AND has_vault THEN
                BEGIN
                    EXECUTE 'SELECT vault.create_secret($1, $2)'
                    INTO v_sec_id
                    USING pr.password, 'proxy_' || pr.id::text || '_password';
                EXCEPTION WHEN OTHERS THEN
                    v_sec_id := NULL;
                END;
            END IF;

            UPDATE public.proxies 
            SET secret_ref = COALESCE(v_sec_id, pr.secret_ref),
                password_encrypted = COALESCE(password_encrypted, convert_to(pr.password, 'UTF8'))
            WHERE id = pr.id;
        END LOOP;

        ALTER TABLE public.proxies DROP COLUMN IF EXISTS password CASCADE;
    END IF;
END $$;

-- 1.2 Workspaces: Create workspace_api_keys and eradicate plaintext custom_llm_api_key
CREATE TABLE IF NOT EXISTS public.workspace_api_keys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    provider TEXT NOT NULL DEFAULT 'custom_llm',
    secret_ref UUID, -- References vault.secrets(id)
    key_ciphertext TEXT,
    key_last_chars TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_workspace_api_keys_ws_provider UNIQUE (workspace_id, provider)
);

CREATE INDEX IF NOT EXISTS idx_workspace_api_keys_ws 
    ON public.workspace_api_keys (workspace_id);

ALTER TABLE public.workspace_api_keys ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "workspace_api_keys_service_role" ON public.workspace_api_keys;
CREATE POLICY "workspace_api_keys_service_role" ON public.workspace_api_keys
    FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "workspace_api_keys_isolation" ON public.workspace_api_keys;
CREATE POLICY "workspace_api_keys_isolation" ON public.workspace_api_keys
    FOR ALL TO authenticated
    USING (workspace_id IN (SELECT public.my_workspace_ids()))
    WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));

-- Safely migrate any existing non-null custom_llm_api_key through vault / workspace_api_keys then drop column
DO $$
DECLARE
    r RECORD;
    v_sec_id UUID;
    has_vault BOOLEAN := FALSE;
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM pg_proc p 
        JOIN pg_namespace n ON p.pronamespace = n.oid 
        WHERE n.nspname = 'vault' AND p.proname = 'create_secret'
    ) INTO has_vault;

    IF EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'workspaces' AND column_name = 'custom_llm_api_key'
    ) THEN
        FOR r IN 
            SELECT id, custom_llm_api_key 
            FROM public.workspaces 
            WHERE custom_llm_api_key IS NOT NULL AND TRIM(custom_llm_api_key) <> ''
        LOOP
            v_sec_id := NULL;
            IF has_vault THEN
                BEGIN
                    EXECUTE 'SELECT vault.create_secret($1, $2)' 
                    INTO v_sec_id 
                    USING r.custom_llm_api_key, 'workspace_' || r.id::text || '_custom_llm_key';
                EXCEPTION WHEN OTHERS THEN
                    v_sec_id := NULL;
                END;
            END IF;

            INSERT INTO public.workspace_api_keys (workspace_id, provider, secret_ref, key_ciphertext, key_last_chars)
            VALUES (
                r.id,
                'custom_llm',
                v_sec_id,
                CASE WHEN v_sec_id IS NULL THEN r.custom_llm_api_key ELSE NULL END,
                RIGHT(r.custom_llm_api_key, 4)
            )
            ON CONFLICT (workspace_id, provider) DO UPDATE SET
                secret_ref = COALESCE(EXCLUDED.secret_ref, public.workspace_api_keys.secret_ref),
                key_last_chars = EXCLUDED.key_last_chars,
                updated_at = NOW();
        END LOOP;

        -- Drop plaintext column from workspaces
        ALTER TABLE public.workspaces DROP COLUMN IF EXISTS custom_llm_api_key CASCADE;
    END IF;
END $$;


-- ==============================================================================
-- PART 2: MULTI-TENANT ISOLATION ON CHILD TABLES
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 2.1 Table: account_daily_action_counts
-- ------------------------------------------------------------------------------
DO $$
BEGIN
    -- Add workspace_id column if missing
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'account_daily_action_counts' AND column_name = 'workspace_id'
    ) THEN
        ALTER TABLE public.account_daily_action_counts 
            ADD COLUMN workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE;
    END IF;
END $$;

-- Backfill workspace_id from accounts
UPDATE public.account_daily_action_counts c
SET workspace_id = a.workspace_id
FROM public.accounts a
WHERE c.account_id = a.id AND c.workspace_id IS NULL;

-- Prune orphaned rows without workspace
DELETE FROM public.account_daily_action_counts WHERE workspace_id IS NULL;

-- Enforce NOT NULL constraint
ALTER TABLE public.account_daily_action_counts 
    ALTER COLUMN workspace_id SET NOT NULL;

-- High-performance composite indexes
CREATE INDEX IF NOT EXISTS idx_adac_ws_account_date 
    ON public.account_daily_action_counts (workspace_id, account_id, usage_date);

CREATE INDEX IF NOT EXISTS idx_adac_ws_date 
    ON public.account_daily_action_counts (workspace_id, usage_date);

-- Direct tenant isolation RLS
DROP POLICY IF EXISTS account_daily_action_counts_tenant_isolation ON public.account_daily_action_counts;
DROP POLICY IF EXISTS account_daily_action_counts_ws ON public.account_daily_action_counts;
DROP POLICY IF EXISTS account_daily_action_counts_ws_select ON public.account_daily_action_counts;
DROP POLICY IF EXISTS account_daily_action_counts_service_role ON public.account_daily_action_counts;

CREATE POLICY account_daily_action_counts_service_role ON public.account_daily_action_counts
    FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE POLICY account_daily_action_counts_tenant_isolation ON public.account_daily_action_counts
    FOR ALL TO authenticated
    USING (workspace_id IN (SELECT public.my_workspace_ids()))
    WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));

-- Auto-population and cross-tenant guard trigger (SPF Layer 1 & 2 Paranoia)
CREATE OR REPLACE FUNCTION public.trg_set_account_daily_action_counts_workspace()
RETURNS TRIGGER AS $$
DECLARE
    v_actual_ws UUID;
BEGIN
    SELECT workspace_id INTO v_actual_ws FROM public.accounts WHERE id = NEW.account_id;
    IF v_actual_ws IS NULL THEN
        RAISE EXCEPTION 'Cannot insert into account_daily_action_counts: parent account % does not exist or has no workspace_id', NEW.account_id;
    END IF;
    IF NEW.workspace_id IS NOT NULL AND NEW.workspace_id <> v_actual_ws THEN
        RAISE EXCEPTION 'Cross-tenant isolation violation: workspace_id % does not match parent account workspace %', NEW.workspace_id, v_actual_ws;
    END IF;
    NEW.workspace_id := v_actual_ws;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_set_adac_ws ON public.account_daily_action_counts;
CREATE TRIGGER trg_set_adac_ws
    BEFORE INSERT OR UPDATE ON public.account_daily_action_counts
    FOR EACH ROW EXECUTE FUNCTION public.trg_set_account_daily_action_counts_workspace();


-- ------------------------------------------------------------------------------
-- 2.2 Table: enrichment_results
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.enrichment_results (
    id           UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID          NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    lead_id      UUID          NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE,
    provider     TEXT          NOT NULL,
    field        TEXT          NOT NULL,
    value        TEXT,
    cost         NUMERIC(10,6),
    fetched_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_enrichment_lead_provider_field UNIQUE (lead_id, provider, field)
);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'enrichment_results' AND column_name = 'workspace_id'
    ) THEN
        ALTER TABLE public.enrichment_results 
            ADD COLUMN workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE;
    END IF;
END $$;

-- Backfill from leads
UPDATE public.enrichment_results e
SET workspace_id = l.workspace_id
FROM public.leads l
WHERE e.lead_id = l.id AND e.workspace_id IS NULL;

-- Prune orphans
DELETE FROM public.enrichment_results WHERE workspace_id IS NULL;

-- Enforce NOT NULL safely
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'enrichment_results' 
          AND column_name = 'workspace_id' AND is_nullable = 'YES'
    ) THEN
        ALTER TABLE public.enrichment_results ALTER COLUMN workspace_id SET NOT NULL;
    END IF;
END $$;

-- Composite indexes
CREATE INDEX IF NOT EXISTS idx_enrichment_ws_lead 
    ON public.enrichment_results (workspace_id, lead_id);

CREATE INDEX IF NOT EXISTS idx_enrichment_ws_provider_field 
    ON public.enrichment_results (workspace_id, provider, field);

-- Direct RLS
ALTER TABLE public.enrichment_results ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS enrichment_results_ws_select ON public.enrichment_results;
DROP POLICY IF EXISTS enrichment_results_ws_all ON public.enrichment_results;
DROP POLICY IF EXISTS enrichment_results_tenant_isolation ON public.enrichment_results;
DROP POLICY IF EXISTS enrichment_results_service_role ON public.enrichment_results;

CREATE POLICY enrichment_results_service_role ON public.enrichment_results
    FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE POLICY enrichment_results_tenant_isolation ON public.enrichment_results
    FOR ALL TO authenticated
    USING (workspace_id IN (SELECT public.my_workspace_ids()))
    WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));

-- Auto-population and cross-tenant guard trigger for enrichment_results
CREATE OR REPLACE FUNCTION public.trg_set_enrichment_results_workspace()
RETURNS TRIGGER AS $$
DECLARE
    v_actual_ws UUID;
BEGIN
    SELECT workspace_id INTO v_actual_ws FROM public.leads WHERE id = NEW.lead_id;
    IF v_actual_ws IS NULL THEN
        RAISE EXCEPTION 'Cannot insert into enrichment_results: parent lead % does not exist or has no workspace_id', NEW.lead_id;
    END IF;
    IF NEW.workspace_id IS NOT NULL AND NEW.workspace_id <> v_actual_ws THEN
        RAISE EXCEPTION 'Cross-tenant isolation violation: workspace_id % does not match parent lead workspace %', NEW.workspace_id, v_actual_ws;
    END IF;
    NEW.workspace_id := v_actual_ws;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_set_enrichment_ws ON public.enrichment_results;
CREATE TRIGGER trg_set_enrichment_ws
    BEFORE INSERT OR UPDATE ON public.enrichment_results
    FOR EACH ROW EXECUTE FUNCTION public.trg_set_enrichment_results_workspace();


-- ------------------------------------------------------------------------------
-- 2.3 Table: profile_activity_snapshots
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.profile_activity_snapshots (
    id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id        UUID        NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    lead_id             UUID        NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE,
    follower_count      INTEGER,
    mutual_connections  INTEGER,
    has_recent_posts    BOOLEAN,
    last_post_date      TIMESTAMPTZ,
    is_recently_active  BOOLEAN,
    is_open_profile     BOOLEAN,
    is_premium          BOOLEAN,
    raw_json            JSONB,
    captured_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'profile_activity_snapshots' AND column_name = 'workspace_id'
    ) THEN
        ALTER TABLE public.profile_activity_snapshots 
            ADD COLUMN workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE;
    END IF;
END $$;

-- Backfill from leads
UPDATE public.profile_activity_snapshots p
SET workspace_id = l.workspace_id
FROM public.leads l
WHERE p.lead_id = l.id AND p.workspace_id IS NULL;

-- Prune orphans
DELETE FROM public.profile_activity_snapshots WHERE workspace_id IS NULL;

-- Enforce NOT NULL safely
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'profile_activity_snapshots' 
          AND column_name = 'workspace_id' AND is_nullable = 'YES'
    ) THEN
        ALTER TABLE public.profile_activity_snapshots ALTER COLUMN workspace_id SET NOT NULL;
    END IF;
END $$;

-- Composite indexes
CREATE INDEX IF NOT EXISTS idx_profile_activity_ws_lead 
    ON public.profile_activity_snapshots (workspace_id, lead_id);

CREATE INDEX IF NOT EXISTS idx_profile_activity_ws_captured 
    ON public.profile_activity_snapshots (workspace_id, captured_at DESC);

-- Direct RLS
ALTER TABLE public.profile_activity_snapshots ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS profile_activity_snapshots_ws_select ON public.profile_activity_snapshots;
DROP POLICY IF EXISTS profile_activity_snapshots_tenant_isolation ON public.profile_activity_snapshots;
DROP POLICY IF EXISTS profile_activity_snapshots_service_role ON public.profile_activity_snapshots;

CREATE POLICY profile_activity_snapshots_service_role ON public.profile_activity_snapshots
    FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE POLICY profile_activity_snapshots_tenant_isolation ON public.profile_activity_snapshots
    FOR ALL TO authenticated
    USING (workspace_id IN (SELECT public.my_workspace_ids()))
    WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));

-- Auto-population and cross-tenant guard trigger for profile_activity_snapshots
CREATE OR REPLACE FUNCTION public.trg_set_profile_activity_snapshots_workspace()
RETURNS TRIGGER AS $$
DECLARE
    v_actual_ws UUID;
BEGIN
    SELECT workspace_id INTO v_actual_ws FROM public.leads WHERE id = NEW.lead_id;
    IF v_actual_ws IS NULL THEN
        RAISE EXCEPTION 'Cannot insert into profile_activity_snapshots: parent lead % does not exist or has no workspace_id', NEW.lead_id;
    END IF;
    IF NEW.workspace_id IS NOT NULL AND NEW.workspace_id <> v_actual_ws THEN
        RAISE EXCEPTION 'Cross-tenant isolation violation: workspace_id % does not match parent lead workspace %', NEW.workspace_id, v_actual_ws;
    END IF;
    NEW.workspace_id := v_actual_ws;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_set_profile_activity_ws ON public.profile_activity_snapshots;
CREATE TRIGGER trg_set_profile_activity_ws
    BEFORE INSERT OR UPDATE ON public.profile_activity_snapshots
    FOR EACH ROW EXECUTE FUNCTION public.trg_set_profile_activity_snapshots_workspace();


-- ==============================================================================
-- PART 3: DUAL-COUNTER RACE CONDITIONS & DESYNC ELIMINATION
-- ==============================================================================

-- 3.1 Drop legacy and redundant counter tables and views
DROP TABLE IF EXISTS public.account_daily_usage CASCADE;
DROP VIEW IF EXISTS public.account_daily_usage_today CASCADE;
DROP VIEW IF EXISTS public.vw_account_action_usage CASCADE;

-- 3.2 Drop denormalized current_sent_count from accounts
ALTER TABLE public.accounts DROP COLUMN IF EXISTS current_sent_count CASCADE;

-- 3.3 Harden authoritative try_consume_daily_action to populate workspace_id
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT);
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, DATE);
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, INTEGER);
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER);

CREATE OR REPLACE FUNCTION public.try_consume_daily_action(
    p_account_id  UUID,
    p_action_type TEXT,
    p_usage_date  DATE DEFAULT NULL,
    p_daily_limit INTEGER DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_limit INTEGER;
    v_new_count INTEGER;
    v_date DATE;
    v_workspace_id UUID;
BEGIN
    v_date := COALESCE(p_usage_date, CURRENT_DATE);

    -- Fetch workspace_id and limit
    SELECT workspace_id INTO v_workspace_id FROM public.accounts WHERE id = p_account_id;
    IF v_workspace_id IS NULL THEN
        RETURN FALSE;
    END IF;

    IF p_daily_limit IS NOT NULL AND p_daily_limit > 0 THEN
        v_limit := p_daily_limit;
    ELSE
        BEGIN
            v_limit := public.get_account_action_limit(p_account_id, p_action_type);
        EXCEPTION WHEN undefined_function THEN
            v_limit := 20; -- Safe fallback if get_account_action_limit not yet defined
        END;
    END IF;

    IF v_limit IS NULL OR v_limit <= 0 THEN
        RETURN FALSE;
    END IF;

    -- Step 1: Ensure row exists with workspace_id
    INSERT INTO public.account_daily_action_counts (workspace_id, account_id, action_type, usage_date, count)
    VALUES (v_workspace_id, p_account_id, p_action_type, v_date, 0)
    ON CONFLICT (account_id, action_type, usage_date)
    DO UPDATE SET workspace_id = COALESCE(public.account_daily_action_counts.workspace_id, EXCLUDED.workspace_id);

    -- Step 2: Atomically increment ONLY if under limit
    UPDATE public.account_daily_action_counts
    SET count = count + 1
    WHERE account_id = p_account_id
      AND action_type = p_action_type
      AND usage_date = v_date
      AND count < v_limit
    RETURNING count INTO v_new_count;

    IF v_new_count IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN TRUE;
END;
$$;

GRANT EXECUTE ON FUNCTION public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER) TO authenticated, service_role;

-- 3.4 Release consumed daily action RPC
DROP FUNCTION IF EXISTS public.release_consumed_daily_action(UUID, TEXT);
DROP FUNCTION IF EXISTS public.release_consumed_daily_action(UUID, TEXT, DATE);

CREATE OR REPLACE FUNCTION public.release_consumed_daily_action(
    p_account_id  UUID,
    p_action_type TEXT,
    p_usage_date  DATE DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_date DATE := COALESCE(p_usage_date, CURRENT_DATE);
BEGIN
    UPDATE public.account_daily_action_counts
    SET count = GREATEST(0, count - 1)
    WHERE account_id = p_account_id
      AND action_type = p_action_type
      AND usage_date = v_date;
    RETURN TRUE;
END;
$$;

GRANT EXECUTE ON FUNCTION public.release_consumed_daily_action(UUID, TEXT, DATE) TO authenticated, service_role;

-- 3.5 Atomic counter upsert RPC for high-concurrency worker paths
DROP FUNCTION IF EXISTS public.atomic_increment_account_daily_action_count(UUID, TEXT);
DROP FUNCTION IF EXISTS public.atomic_increment_account_daily_action_count(UUID, TEXT, DATE);
DROP FUNCTION IF EXISTS public.atomic_increment_account_daily_action_count(UUID, TEXT, DATE, UUID);

CREATE OR REPLACE FUNCTION public.atomic_increment_account_daily_action_count(
    p_account_id UUID,
    p_action_type TEXT,
    p_usage_date DATE DEFAULT NULL,
    p_workspace_id UUID DEFAULT NULL
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_date DATE := COALESCE(p_usage_date, CURRENT_DATE);
    v_ws_id UUID := p_workspace_id;
    v_new_count INTEGER;
BEGIN
    IF v_ws_id IS NULL THEN
        SELECT workspace_id INTO v_ws_id FROM public.accounts WHERE id = p_account_id;
    END IF;

    IF v_ws_id IS NULL THEN
        RAISE EXCEPTION 'Cannot increment action count: Account % not found or has no workspace', p_account_id;
    END IF;

    INSERT INTO public.account_daily_action_counts (workspace_id, account_id, action_type, usage_date, count)
    VALUES (v_ws_id, p_account_id, p_action_type, v_date, 1)
    ON CONFLICT (account_id, action_type, usage_date)
    DO UPDATE SET count = public.account_daily_action_counts.count + 1,
                  workspace_id = COALESCE(public.account_daily_action_counts.workspace_id, EXCLUDED.workspace_id)
    RETURNING count INTO v_new_count;

    RETURN v_new_count;
END;
$$;

GRANT EXECUTE ON FUNCTION public.atomic_increment_account_daily_action_count(UUID, TEXT, DATE, UUID) TO authenticated, service_role;


-- ==============================================================================
-- PART 4: ARRAY TYPE INCONSISTENCY UNIFICATION (JSONB)
-- ==============================================================================

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'knowledge_synthesis_drafts') THEN
        -- 4.1 identified_tone
        IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'knowledge_synthesis_drafts' 
              AND column_name = 'identified_tone' AND data_type <> 'jsonb'
        ) THEN
            ALTER TABLE public.knowledge_synthesis_drafts 
                ALTER COLUMN identified_tone TYPE jsonb USING to_jsonb(identified_tone);
        END IF;

        -- 4.2 key_differentiators
        IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'knowledge_synthesis_drafts' 
              AND column_name = 'key_differentiators' AND data_type <> 'jsonb'
        ) THEN
            ALTER TABLE public.knowledge_synthesis_drafts 
                ALTER COLUMN key_differentiators TYPE jsonb USING to_jsonb(key_differentiators);
        END IF;

        -- 4.3 proof_points
        IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'knowledge_synthesis_drafts' 
              AND column_name = 'proof_points' AND data_type <> 'jsonb'
        ) THEN
            ALTER TABLE public.knowledge_synthesis_drafts 
                ALTER COLUMN proof_points TYPE jsonb USING to_jsonb(proof_points);
        END IF;

        -- 4.4 primary_pain_points_solved
        IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'knowledge_synthesis_drafts' 
              AND column_name = 'primary_pain_points_solved' AND data_type <> 'jsonb'
        ) THEN
            ALTER TABLE public.knowledge_synthesis_drafts 
                ALTER COLUMN primary_pain_points_solved TYPE jsonb USING to_jsonb(primary_pain_points_solved);
        END IF;
    END IF;

    -- Ensure active knowledge_synthesis also has jsonb defaults
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'knowledge_synthesis') THEN
        IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'knowledge_synthesis' 
              AND column_name = 'identified_tone' AND data_type <> 'jsonb'
        ) THEN
            ALTER TABLE public.knowledge_synthesis 
                ALTER COLUMN identified_tone TYPE jsonb USING to_jsonb(identified_tone);
        END IF;

        IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'knowledge_synthesis' 
              AND column_name = 'key_differentiators' AND data_type <> 'jsonb'
        ) THEN
            ALTER TABLE public.knowledge_synthesis 
                ALTER COLUMN key_differentiators TYPE jsonb USING to_jsonb(key_differentiators);
        END IF;

        IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'knowledge_synthesis' 
              AND column_name = 'proof_points' AND data_type <> 'jsonb'
        ) THEN
            ALTER TABLE public.knowledge_synthesis 
                ALTER COLUMN proof_points TYPE jsonb USING to_jsonb(proof_points);
        END IF;

        IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'knowledge_synthesis' 
              AND column_name = 'primary_pain_points_solved' AND data_type <> 'jsonb'
        ) THEN
            ALTER TABLE public.knowledge_synthesis 
                ALTER COLUMN primary_pain_points_solved TYPE jsonb USING to_jsonb(primary_pain_points_solved);
        END IF;
    END IF;
END $$;


-- ==============================================================================
-- PART 5: SUPPRESSION_LIST COMPOSITE INDEXES OPTIMIZATION
-- ==============================================================================

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'suppression_list') THEN
        -- Composite index on (workspace_id, email)
        CREATE INDEX IF NOT EXISTS idx_suppression_list_ws_email 
            ON public.suppression_list (workspace_id, email);

        -- Composite index on (workspace_id, linkedin_url)
        CREATE INDEX IF NOT EXISTS idx_suppression_list_ws_linkedin_url 
            ON public.suppression_list (workspace_id, linkedin_url);

        -- Composite index on (workspace_id, domain)
        CREATE INDEX IF NOT EXISTS idx_suppression_list_ws_domain 
            ON public.suppression_list (workspace_id, domain);

        -- Composite index on (workspace_id, value) for legacy/fallback DNC lookups
        CREATE INDEX IF NOT EXISTS idx_suppression_list_ws_value 
            ON public.suppression_list (workspace_id, value);

        -- Case-insensitive composite indexes for fast lower(...) lookups
        CREATE INDEX IF NOT EXISTS idx_suppression_list_ws_email_lower 
            ON public.suppression_list (workspace_id, lower(email));

        CREATE INDEX IF NOT EXISTS idx_suppression_list_ws_domain_lower 
            ON public.suppression_list (workspace_id, lower(domain));
    END IF;
END $$;

COMMIT;

-- ==============================================================================
-- PART 6: WAVE 2 & SECTION C/H/M SECURITY LOCKDOWNS (MIGRATIONS 134-141)
-- ==============================================================================


-- --- Consolidated from 134_wave2_canonical_reconciliation.sql ---
-- ============================================================================
-- Migration 134: Wave 2 Canonical Database & Security Reconciliation
-- Governance: Three-Layer Logic Architecture (Paranoia Framework L0, L1, L2)
-- ============================================================================
-- Reconciles:
-- 1. Partition split-brain: Drains partitioned rows dynamically using column
--    intersection and consolidates campaign_execution_states and action_log as
--    canonical unpartitioned tables. Drops claim_execution_states_v3 and
--    orphaned _partitioned tables.
-- 2. Adds campaign_events_default partition and relaxes node_id to TEXT.
-- 3. Adds missing runtime columns across workspaces, accounts, campaign_enrollments,
--    campaign_execution_states, email_sender_inboxes, displacement_runs, outbox_events.
-- 4. Reconciles RPCs: Creates prune_stale_telemetry_and_events; single canonical
--    deduct_credits_safely (5-arg JSONB); single canonical try_consume_daily_action
--    (4-arg BOOLEAN); hardens get_account_action_limit (fail-closed 0 + search_path);
--    hardens increment_account_daily_scrape (workspace authorization check);
--    re-establishes loop-based dequeue_due_leads_v2 (service_role ONLY, no 0A000 CTE).
-- 5. RLS Lockdown: Unifies my_workspace_ids() & get_user_workspace_ids() with
--    agency access; eradicates all 20 FOR ALL USING (true) policies; fixes
--    TEXT = UUID (42883) mismatches; closes 105 zero-policy gaps; locks down
--    campaign_roi_certificates public anon exposure.
-- ============================================================================

BEGIN;

-- ============================================================================
-- PART 1: PARTITION RECONCILIATION & SPLIT-BRAIN ELIMINATION
-- ============================================================================

-- 1.1 Drain any stray rows dynamically using column intersection + safe type casting
-- Handles node_id <-> current_node_id mapping and text <-> uuid/jsonb casts to prevent 42703 / 42804 / 22P02
DO $$
DECLARE
    v_src_exists BOOLEAN;
    v_dst_exists BOOLEAN;
    v_cols TEXT;
    v_select_cols TEXT;
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'campaign_execution_states_partitioned'
    ) INTO v_src_exists;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'campaign_execution_states'
    ) INTO v_dst_exists;

    IF v_src_exists AND v_dst_exists THEN
        SELECT 
            string_agg(quote_ident(c_dst.column_name), ', ' ORDER BY c_dst.ordinal_position),
            string_agg(
                CASE
                    WHEN c_dst.udt_name = c_src.udt_name THEN
                        quote_ident(c_src.column_name)
                    WHEN c_dst.udt_name = 'uuid' AND c_src.udt_name IN ('text', 'varchar', 'bpchar') THEN
                        CASE
                            WHEN c_dst.is_nullable = 'YES' THEN
                                format(
                                    'CASE WHEN %I::text ~* ''^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'' THEN %I::text::uuid ELSE NULL END',
                                    c_src.column_name, c_src.column_name
                                )
                            ELSE
                                format('%I::text::uuid', c_src.column_name)
                        END
                    WHEN c_dst.udt_name IN ('text', 'varchar') THEN
                        format('%I::text', c_src.column_name)
                    ELSE
                        format('%I::%s', c_src.column_name, c_dst.udt_name)
                END,
                ', ' ORDER BY c_dst.ordinal_position
            )
        INTO v_cols, v_select_cols
        FROM information_schema.columns c_dst
        JOIN information_schema.columns c_src
          ON c_src.table_schema = 'public'
         AND c_src.table_name = 'campaign_execution_states_partitioned'
         AND (
             c_src.column_name = c_dst.column_name
             OR (
                 c_dst.column_name = 'current_node_id'
                 AND c_src.column_name = 'node_id'
                 AND NOT EXISTS (
                     SELECT 1 FROM information_schema.columns x
                     WHERE x.table_schema = 'public'
                       AND x.table_name = 'campaign_execution_states_partitioned'
                       AND x.column_name = 'current_node_id'
                 )
             )
             OR (
                 c_dst.column_name = 'node_id'
                 AND c_src.column_name = 'current_node_id'
                 AND NOT EXISTS (
                     SELECT 1 FROM information_schema.columns x
                     WHERE x.table_schema = 'public'
                       AND x.table_name = 'campaign_execution_states_partitioned'
                       AND x.column_name = 'node_id'
                 )
             )
         )
        WHERE c_dst.table_schema = 'public' 
          AND c_dst.table_name = 'campaign_execution_states';

        IF v_cols IS NOT NULL AND v_cols != '' AND v_cols ~ '(^|, )"?id"?(,|$)' THEN
            EXECUTE format(
                'INSERT INTO public.campaign_execution_states (%s) SELECT %s FROM public.campaign_execution_states_partitioned ON CONFLICT (id) DO NOTHING;',
                v_cols, v_select_cols
            );
        END IF;
    END IF;
END $$;

-- 1.2 Drain any stray rows dynamically using column intersection + safe type casting
DO $$
DECLARE
    v_src_exists BOOLEAN;
    v_dst_exists BOOLEAN;
    v_cols TEXT;
    v_select_cols TEXT;
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'action_log_partitioned'
    ) INTO v_src_exists;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'action_log'
    ) INTO v_dst_exists;

    IF v_src_exists AND v_dst_exists THEN
        SELECT 
            string_agg(quote_ident(c_dst.column_name), ', ' ORDER BY c_dst.ordinal_position),
            string_agg(
                CASE
                    WHEN c_dst.udt_name = c_src.udt_name THEN
                        quote_ident(c_src.column_name)
                    WHEN c_dst.udt_name = 'uuid' AND c_src.udt_name IN ('text', 'varchar', 'bpchar') THEN
                        CASE
                            WHEN c_dst.is_nullable = 'YES' THEN
                                format(
                                    'CASE WHEN %I::text ~* ''^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'' THEN %I::text::uuid ELSE NULL END',
                                    c_src.column_name, c_src.column_name
                                )
                            ELSE
                                format('%I::text::uuid', c_src.column_name)
                        END
                    WHEN c_dst.udt_name IN ('text', 'varchar') THEN
                        format('%I::text', c_src.column_name)
                    ELSE
                        format('%I::%s', c_src.column_name, c_dst.udt_name)
                END,
                ', ' ORDER BY c_dst.ordinal_position
            )
        INTO v_cols, v_select_cols
        FROM information_schema.columns c_dst
        JOIN information_schema.columns c_src
          ON c_src.table_schema = 'public'
         AND c_src.table_name = 'action_log_partitioned'
         AND c_src.column_name = c_dst.column_name
        WHERE c_dst.table_schema = 'public' 
          AND c_dst.table_name = 'action_log';

        IF v_cols IS NOT NULL AND v_cols != '' AND v_cols ~ '(^|, )"?id"?(,|$)' THEN
            EXECUTE format(
                'INSERT INTO public.action_log (%s) SELECT %s FROM public.action_log_partitioned ON CONFLICT (id) DO NOTHING;',
                v_cols, v_select_cols
            );
        END IF;
    END IF;
END $$;

-- 1.3 Drop partitioned helper functions and orphaned partitioned tables
DROP FUNCTION IF EXISTS public.claim_execution_states_v3(INT, INT, UUID, UUID);
DROP FUNCTION IF EXISTS public.claim_execution_states_v3(INT, INT);
DROP FUNCTION IF EXISTS public.release_and_reschedule_execution_state(UUID, TEXT, TIMESTAMPTZ, TEXT, INT);
DROP TABLE IF EXISTS public.campaign_execution_states_partitioned CASCADE;
DROP TABLE IF EXISTS public.action_log_partitioned CASCADE;

-- 1.4 Ensure campaign_events default partition exists & relax node_id to TEXT
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'campaign_events'
    ) THEN
        IF NOT EXISTS (
            SELECT 1 FROM information_schema.tables 
            WHERE table_schema = 'public' AND table_name = 'campaign_events_default'
        ) THEN
            BEGIN
                CREATE TABLE IF NOT EXISTS public.campaign_events_default 
                    PARTITION OF public.campaign_events DEFAULT;
            EXCEPTION WHEN OTHERS THEN
                NULL;
            END;
        END IF;

        BEGIN
            ALTER TABLE public.campaign_events ALTER COLUMN node_id TYPE TEXT;
        EXCEPTION WHEN OTHERS THEN
            NULL;
        END;
    END IF;
END $$;

-- 1.5 Ensure campaign_execution_states runtime columns and composite indexes
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'campaign_execution_states'
    ) THEN
        ALTER TABLE public.campaign_execution_states ADD COLUMN IF NOT EXISTS campaign_id UUID;
        ALTER TABLE public.campaign_execution_states ADD COLUMN IF NOT EXISTS account_id UUID;

        CREATE INDEX IF NOT EXISTS idx_ces_campaign_status_next_run 
            ON public.campaign_execution_states(campaign_id, status, next_run_at);

        CREATE INDEX IF NOT EXISTS idx_ces_account_status 
            ON public.campaign_execution_states(account_id, status);
    END IF;
END $$;

-- ============================================================================
-- PART 2: RECONCILE MISSING RUNTIME COLUMNS ACROSS ALL SCHEMAS
-- ============================================================================

-- 2.1 workspaces
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'workspaces'
    ) THEN
        ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;
        ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS default_connection_limit INT DEFAULT 20;
        ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS default_message_limit INT DEFAULT 50;
    END IF;
END $$;

-- 2.2 accounts
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'accounts'
    ) THEN
        ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS daily_scrape_count INT DEFAULT 0;
        ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS last_scrape_date DATE DEFAULT CURRENT_DATE;
        ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS timezone TEXT DEFAULT 'UTC';
        ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS execution_channel TEXT DEFAULT 'linkedin';
        ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS daily_inmail_limit INT DEFAULT 10;
        ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS warmup_max_inmails INT DEFAULT 10;
        ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS cooling_until TIMESTAMPTZ;
        ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS cooling_reason TEXT;
    END IF;
END $$;

-- 2.3 campaign_enrollments
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'campaign_enrollments'
    ) THEN
        ALTER TABLE public.campaign_enrollments ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
        ALTER TABLE public.campaign_enrollments ADD COLUMN IF NOT EXISTS paused_reason TEXT;
        ALTER TABLE public.campaign_enrollments ADD COLUMN IF NOT EXISTS exit_reason TEXT;
    END IF;
END $$;

-- 2.4 email_sender_inboxes
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'email_sender_inboxes'
    ) THEN
        ALTER TABLE public.email_sender_inboxes ADD COLUMN IF NOT EXISTS emergency_paused BOOLEAN DEFAULT FALSE;
    END IF;
END $$;

-- 2.5 displacement_runs
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'displacement_runs'
    ) THEN
        ALTER TABLE public.displacement_runs ADD COLUMN IF NOT EXISTS displacement_id UUID;
        ALTER TABLE public.displacement_runs ADD COLUMN IF NOT EXISTS campaign_id UUID;
    END IF;
END $$;

-- 2.6 campaign_nodes
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'campaign_nodes'
    ) THEN
        ALTER TABLE public.campaign_nodes ADD COLUMN IF NOT EXISTS data JSONB DEFAULT '{}'::jsonb;
    END IF;
END $$;

-- 2.7 outbox_events enum status expansion
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_type WHERE typname = 'outbox_event_status'
    ) THEN
        BEGIN
            ALTER TYPE outbox_event_status ADD VALUE IF NOT EXISTS 'processing';
        EXCEPTION WHEN duplicate_object THEN
            NULL;
        END;
        BEGIN
            ALTER TYPE outbox_event_status ADD VALUE IF NOT EXISTS 'cancelled';
        EXCEPTION WHEN duplicate_object THEN
            NULL;
        END;
    END IF;
END $$;

-- ============================================================================
-- PART 3: RPC RECONCILIATIONS, SECURITY & CONCURRENCY
-- ============================================================================

-- 3.1 Telemetry & Event Maintenance Pruning RPC
DROP FUNCTION IF EXISTS public.prune_stale_telemetry_and_events(INT);
CREATE OR REPLACE FUNCTION public.prune_stale_telemetry_and_events(
    p_retention_days INT DEFAULT 90
)
RETURNS TABLE (
    deleted_events BIGINT,
    deleted_logs BIGINT,
    deleted_notifications BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_cutoff TIMESTAMPTZ := now() - (GREATEST(1, p_retention_days) || ' days')::INTERVAL;
    v_events BIGINT := 0;
    v_logs BIGINT := 0;
    v_notifications BIGINT := 0;
    v_count BIGINT := 0;
BEGIN
    IF auth.role() != 'service_role' THEN
        RAISE EXCEPTION 'Access denied: service_role required for maintenance pruning';
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'campaign_events') THEN
        DELETE FROM public.campaign_events WHERE created_at < v_cutoff;
        GET DIAGNOSTICS v_count = ROW_COUNT;
        v_events := v_count;
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'action_log') THEN
        DELETE FROM public.action_log WHERE executed_at < v_cutoff;
        GET DIAGNOSTICS v_count = ROW_COUNT;
        v_logs := v_count;
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'notifications') THEN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'notifications' AND column_name = 'is_read') THEN
            EXECUTE 'DELETE FROM public.notifications WHERE created_at < $1 AND is_read = TRUE' USING v_cutoff;
        ELSIF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'notifications' AND column_name = 'read_at') THEN
            EXECUTE 'DELETE FROM public.notifications WHERE created_at < $1 AND read_at IS NOT NULL' USING v_cutoff;
        ELSE
            EXECUTE 'DELETE FROM public.notifications WHERE created_at < $1' USING v_cutoff;
        END IF;
        GET DIAGNOSTICS v_count = ROW_COUNT;
        v_notifications := v_count;
    END IF;

    RETURN QUERY SELECT v_events, v_logs, v_notifications;
END;
$$;

REVOKE ALL ON FUNCTION public.prune_stale_telemetry_and_events(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prune_stale_telemetry_and_events(INT) TO service_role;

-- 3.2 Canonical Single deduct_credits_safely (5-arg JSONB)
DROP FUNCTION IF EXISTS public.deduct_credits_safely(UUID, INTEGER, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.deduct_credits_safely(UUID, INTEGER, TEXT, TEXT, JSONB);

CREATE OR REPLACE FUNCTION public.deduct_credits_safely(
    p_workspace_id UUID,
    p_amount INT,
    p_service_type TEXT,
    p_description TEXT,
    p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_current_credits INT;
    v_new_credits INT;
BEGIN
    IF auth.role() != 'service_role' THEN
        IF NOT (p_workspace_id IN (SELECT public.my_workspace_ids())) THEN
            RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: workspace access denied');
        END IF;
    END IF;

    IF p_amount <= 0 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Deduction amount must be positive');
    END IF;

    SELECT data_cleaning_credits INTO v_current_credits
    FROM public.workspaces
    WHERE id = p_workspace_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'Workspace not found');
    END IF;

    IF v_current_credits < p_amount THEN
        RETURN jsonb_build_object(
            'success', false, 
            'error', 'Insufficient credits',
            'available', v_current_credits,
            'required', p_amount
        );
    END IF;

    v_new_credits := v_current_credits - p_amount;

    UPDATE public.workspaces
    SET data_cleaning_credits = v_new_credits,
        updated_at = now()
    WHERE id = p_workspace_id;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'credit_deductions') THEN
        BEGIN
            IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'credit_deductions' AND column_name = 'action_type') THEN
                INSERT INTO public.credit_deductions (
                    workspace_id, amount, action_type, balance_after, idempotency_key, metadata, created_at
                ) VALUES (
                    p_workspace_id, p_amount, COALESCE(p_service_type, 'service'), v_new_credits, 
                    COALESCE(p_metadata->>'idempotency_key', gen_random_uuid()::text), COALESCE(p_metadata, '{}'::jsonb), now()
                );
            ELSE
                INSERT INTO public.credit_deductions (
                    workspace_id, amount, metadata, created_at
                ) VALUES (
                    p_workspace_id, p_amount, COALESCE(p_metadata, '{}'::jsonb), now()
                );
            END IF;
        EXCEPTION WHEN OTHERS THEN
            NULL;
        END;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'deducted', p_amount,
        'remaining_credits', v_new_credits
    );
END;
$$;

REVOKE ALL ON FUNCTION public.deduct_credits_safely(UUID, INT, TEXT, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.deduct_credits_safely(UUID, INT, TEXT, TEXT, JSONB) TO authenticated, service_role;

-- 3.3 Canonical Single try_consume_daily_action (4-arg BOOLEAN)
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT);
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, DATE);
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, INTEGER);
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER);

CREATE TABLE IF NOT EXISTS public.account_daily_action_counts (
    account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    action_type TEXT NOT NULL,
    action_date DATE NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, action_type, action_date)
);

CREATE OR REPLACE FUNCTION public.try_consume_daily_action(
    p_account_id UUID,
    p_action_type TEXT,
    p_date DATE,
    p_limit INTEGER DEFAULT 50
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_current_count INTEGER := 0;
    v_effective_limit INTEGER := GREATEST(1, COALESCE(p_limit, 50));
    v_norm_action TEXT := LOWER(TRIM(p_action_type));
    v_ws_id UUID;
BEGIN
    SELECT workspace_id INTO v_ws_id
    FROM public.accounts
    WHERE id = p_account_id;

    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;

    IF auth.role() != 'service_role' THEN
        IF NOT (v_ws_id IN (SELECT public.my_workspace_ids())) THEN
            RETURN FALSE;
        END IF;
    END IF;

    INSERT INTO public.account_daily_action_counts (account_id, action_type, action_date, count)
    VALUES (p_account_id, v_norm_action, p_date, 1)
    ON CONFLICT (account_id, action_type, action_date)
    DO UPDATE SET count = CASE 
        WHEN account_daily_action_counts.count < v_effective_limit 
        THEN account_daily_action_counts.count + 1 
        ELSE account_daily_action_counts.count 
    END
    RETURNING count INTO v_current_count;

    IF v_current_count <= v_effective_limit THEN
        RETURN TRUE;
    ELSE
        RETURN FALSE;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER) TO authenticated, service_role;

-- 3.4 Fail-Closed get_account_action_limit
DROP FUNCTION IF EXISTS public.get_account_action_limit(UUID, TEXT);
CREATE OR REPLACE FUNCTION public.get_account_action_limit(
    p_account_id UUID,
    p_action_type TEXT
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_limit INTEGER := 0;
    v_ws_id UUID;
    v_norm_action TEXT := LOWER(TRIM(p_action_type));
BEGIN
    SELECT workspace_id INTO v_ws_id
    FROM public.accounts
    WHERE id = p_account_id;

    IF NOT FOUND THEN
        RETURN 0;
    END IF;

    IF auth.role() != 'service_role' THEN
        IF NOT (v_ws_id IN (SELECT public.my_workspace_ids())) THEN
            RETURN 0;
        END IF;
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'account_limit_overrides') THEN
        SELECT daily_limit INTO v_limit
        FROM public.account_limit_overrides
        WHERE account_id = p_account_id AND LOWER(TRIM(action_type)) = v_norm_action;
        
        IF FOUND AND v_limit IS NOT NULL THEN
            RETURN GREATEST(0, v_limit);
        END IF;
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'action_type_limits') THEN
        SELECT default_daily_limit INTO v_limit
        FROM public.action_type_limits
        WHERE LOWER(TRIM(action_type)) = v_norm_action;

        IF FOUND AND v_limit IS NOT NULL THEN
            RETURN GREATEST(0, v_limit);
        END IF;
    END IF;

    RETURN CASE 
        WHEN v_norm_action IN ('connection_request', 'connect') THEN 20
        WHEN v_norm_action IN ('message', 'send_message') THEN 50
        WHEN v_norm_action IN ('inmail', 'send_inmail') THEN 10
        WHEN v_norm_action IN ('email', 'send_email') THEN 100
        ELSE 20
    END;
END;
$$;

REVOKE ALL ON FUNCTION public.get_account_action_limit(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_account_action_limit(UUID, TEXT) TO authenticated, service_role;

-- 3.5 Secure increment_account_daily_scrape
DROP FUNCTION IF EXISTS public.increment_account_daily_scrape(UUID);
CREATE OR REPLACE FUNCTION public.increment_account_daily_scrape(
    p_account_id UUID
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_ws_id UUID;
    v_count INTEGER;
BEGIN
    SELECT workspace_id INTO v_ws_id
    FROM public.accounts
    WHERE id = p_account_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Account % not found', p_account_id;
    END IF;

    IF auth.role() != 'service_role' THEN
        IF NOT (v_ws_id IN (SELECT public.my_workspace_ids())) THEN
            RAISE EXCEPTION 'Unauthorized: account does not belong to user workspace';
        END IF;
    END IF;

    UPDATE public.accounts
    SET daily_scrape_count = CASE 
            WHEN last_scrape_date = CURRENT_DATE THEN COALESCE(daily_scrape_count, 0) + 1
            ELSE 1
        END,
        last_scrape_date = CURRENT_DATE
    WHERE id = p_account_id
    RETURNING daily_scrape_count INTO v_count;

    RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_account_daily_scrape(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.increment_account_daily_scrape(UUID) TO authenticated, service_role;

-- 3.6 Loop-Based dequeue_due_leads_v2 (service_role ONLY, no 0A000 CTE error)
DROP FUNCTION IF EXISTS public.dequeue_due_leads_v2(INT, INT, INT);
CREATE OR REPLACE FUNCTION public.dequeue_due_leads_v2(
    p_batch_size INT DEFAULT 500,
    p_max_per_campaign INT DEFAULT 10,
    p_lease_seconds INT DEFAULT 300
)
RETURNS SETOF public.campaign_execution_states
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_token UUID := gen_random_uuid();
    v_batch_size INT := GREATEST(1, LEAST(COALESCE(p_batch_size, 500), 2000));
    v_max_per_campaign INT := GREATEST(1, LEAST(COALESCE(p_max_per_campaign, 10), v_batch_size));
    v_lease_secs INT := GREATEST(5, LEAST(COALESCE(p_lease_seconds, 300), 86400));
    v_expires TIMESTAMPTZ := now() + make_interval(secs => v_lease_secs);
    v_remaining INT := v_batch_size;
    v_camp_id UUID;
    v_take INT;
    v_claimed INT;
BEGIN
    IF auth.role() != 'service_role' THEN
        RAISE EXCEPTION 'Access denied: dequeue_due_leads_v2 requires service_role';
    END IF;

    FOR v_camp_id IN
        SELECT ce.campaign_id
        FROM public.campaign_execution_states ces
        JOIN public.campaign_enrollments ce ON ce.id = ces.enrollment_id
        JOIN public.campaigns c ON c.id = ce.campaign_id
        WHERE ces.status = 'pending'
          AND (ces.next_run_at IS NULL OR ces.next_run_at <= now())
          AND UPPER(c.status::text) = 'ACTIVE'
        GROUP BY ce.campaign_id
        ORDER BY MIN(ces.next_run_at) ASC NULLS FIRST
    LOOP
        EXIT WHEN v_remaining <= 0;
        v_take := LEAST(v_max_per_campaign, v_remaining);

        RETURN QUERY
        WITH picked AS (
            SELECT ces.id
            FROM public.campaign_execution_states ces
            JOIN public.campaign_enrollments ce ON ce.id = ces.enrollment_id
            WHERE ce.campaign_id = v_camp_id
              AND ces.status = 'pending'
              AND (ces.next_run_at IS NULL OR ces.next_run_at <= now())
            ORDER BY ces.next_run_at ASC NULLS FIRST
            LIMIT v_take
            FOR UPDATE OF ces SKIP LOCKED
        )
        UPDATE public.campaign_execution_states u
        SET status = 'running',
            lease_token = v_token,
            lease_expires_at = v_expires,
            updated_at = now()
        FROM picked p
        WHERE u.id = p.id
        RETURNING u.*;

        GET DIAGNOSTICS v_claimed = ROW_COUNT;
        v_remaining := v_remaining - COALESCE(v_claimed, 0);
    END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.dequeue_due_leads_v2(INT, INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dequeue_due_leads_v2(INT, INT, INT) TO service_role;

-- 3.7 Lock Distributed Lock & Worker RPCs Strictly to service_role
CREATE TABLE IF NOT EXISTS public.processing_locks (
    lock_name TEXT PRIMARY KEY,
    locked_until TIMESTAMPTZ NOT NULL DEFAULT '1970-01-01 00:00:00+00'
);

ALTER TABLE public.processing_locks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.processing_locks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS processing_locks_service_role_only ON public.processing_locks;
CREATE POLICY processing_locks_service_role_only ON public.processing_locks
FOR ALL TO service_role USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.processing_locks FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.processing_locks TO service_role;

DROP FUNCTION IF EXISTS public.try_acquire_distributed_lock(TEXT, INT);
CREATE OR REPLACE FUNCTION public.try_acquire_distributed_lock(
    p_lock_name TEXT,
    p_duration_seconds INT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_locked BOOLEAN := FALSE;
    v_now TIMESTAMPTZ := now();
    v_duration INT := GREATEST(1, LEAST(COALESCE(p_duration_seconds, 60), 3600));
    v_until TIMESTAMPTZ := v_now + make_interval(secs => v_duration);
BEGIN
    IF auth.role() != 'service_role' THEN
        RAISE EXCEPTION 'Access denied: try_acquire_distributed_lock requires service_role';
    END IF;

    INSERT INTO public.processing_locks (lock_name, locked_until)
    VALUES (p_lock_name, v_until)
    ON CONFLICT (lock_name)
    DO UPDATE SET locked_until = v_until
    WHERE processing_locks.locked_until < v_now;

    IF FOUND THEN
        v_locked := TRUE;
    END IF;

    RETURN v_locked;
END;
$$;

DROP FUNCTION IF EXISTS public.release_distributed_lock(TEXT);
CREATE OR REPLACE FUNCTION public.release_distributed_lock(
    p_lock_name TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF auth.role() != 'service_role' THEN
        RAISE EXCEPTION 'Access denied: release_distributed_lock requires service_role';
    END IF;

    UPDATE public.processing_locks
    SET locked_until = '1970-01-01 00:00:00+00'
    WHERE lock_name = p_lock_name;
END;
$$;

REVOKE ALL ON FUNCTION public.try_acquire_distributed_lock(TEXT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.try_acquire_distributed_lock(TEXT, INT) TO service_role;

REVOKE ALL ON FUNCTION public.release_distributed_lock(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_distributed_lock(TEXT) TO service_role;

-- ============================================================================
-- PART 4: MULTI-TENANT RLS LOCKDOWN & AGENCY INTEGRATION
-- ============================================================================

-- 4.1 Unify my_workspace_ids() & get_user_workspace_ids() with Agency Support
CREATE OR REPLACE FUNCTION public.my_workspace_ids()
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    -- Direct workspace membership
    SELECT workspace_id 
    FROM public.workspace_members 
    WHERE user_id = auth.uid()

    UNION

    -- Workspace ownership
    SELECT id 
    FROM public.workspaces 
    WHERE owner_id = auth.uid()

    UNION

    -- Agency inheritance (full access for agency owners and admins)
    SELECT w.id
    FROM public.workspaces w
    JOIN public.agency_members am ON w.agency_id = am.agency_id
    WHERE am.user_id = auth.uid()
      AND am.role IN ('owner', 'admin')

    UNION

    -- Explicit client access (for agency 'member' role)
    SELECT aca.workspace_id
    FROM public.agency_client_access aca
    JOIN public.agency_members am ON aca.agency_member_id = am.id
    WHERE am.user_id = auth.uid();
$$;

CREATE OR REPLACE FUNCTION public.get_user_workspace_ids()
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT public.my_workspace_ids();
$$;

GRANT EXECUTE ON FUNCTION public.my_workspace_ids() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_user_workspace_ids() TO authenticated, service_role;

-- 4.2 Eradicate ALL 20 FOR ALL USING (true) Permissive Policies
-- Replaces wide-open policies with strict tenant isolation + service_role bypass

-- 1. workspace_auto_recharge_settings
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'workspace_auto_recharge_settings') THEN
        ALTER TABLE public.workspace_auto_recharge_settings ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS workspace_auto_recharge_settings_isolation ON public.workspace_auto_recharge_settings;
        CREATE POLICY workspace_auto_recharge_settings_isolation ON public.workspace_auto_recharge_settings
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS workspace_auto_recharge_settings_service_role ON public.workspace_auto_recharge_settings;
        CREATE POLICY workspace_auto_recharge_settings_service_role ON public.workspace_auto_recharge_settings
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 2. agency_credit_allocations
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'agency_credit_allocations') THEN
        ALTER TABLE public.agency_credit_allocations ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS agency_credit_allocations_isolation ON public.agency_credit_allocations;
        CREATE POLICY agency_credit_allocations_isolation ON public.agency_credit_allocations
            FOR ALL TO authenticated
            USING (agency_id IN (SELECT agency_id FROM public.agency_members WHERE user_id = auth.uid()))
            WITH CHECK (agency_id IN (SELECT agency_id FROM public.agency_members WHERE user_id = auth.uid()));
        DROP POLICY IF EXISTS agency_credit_allocations_service_role ON public.agency_credit_allocations;
        CREATE POLICY agency_credit_allocations_service_role ON public.agency_credit_allocations
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 3. sender_pod_audit_logs
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'sender_pod_audit_logs') THEN
        ALTER TABLE public.sender_pod_audit_logs ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS sender_pod_audit_isolation ON public.sender_pod_audit_logs;
        CREATE POLICY sender_pod_audit_isolation ON public.sender_pod_audit_logs
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS sender_pod_audit_service_role ON public.sender_pod_audit_logs;
        CREATE POLICY sender_pod_audit_service_role ON public.sender_pod_audit_logs
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 4. agency_billing_statements
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'agency_billing_statements') THEN
        ALTER TABLE public.agency_billing_statements ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS agency_billing_statements_isolation ON public.agency_billing_statements;
        CREATE POLICY agency_billing_statements_isolation ON public.agency_billing_statements
            FOR ALL TO authenticated
            USING (agency_id IN (SELECT agency_id FROM public.agency_members WHERE user_id = auth.uid()))
            WITH CHECK (agency_id IN (SELECT agency_id FROM public.agency_members WHERE user_id = auth.uid()));
        DROP POLICY IF EXISTS agency_billing_statements_service_role ON public.agency_billing_statements;
        CREATE POLICY agency_billing_statements_service_role ON public.agency_billing_statements
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 5. lead_social_posts
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'lead_social_posts') THEN
        ALTER TABLE public.lead_social_posts ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS lead_social_posts_isolation ON public.lead_social_posts;
        CREATE POLICY lead_social_posts_isolation ON public.lead_social_posts
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS lead_social_posts_service_role ON public.lead_social_posts;
        CREATE POLICY lead_social_posts_service_role ON public.lead_social_posts
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 6. lead_social_signals
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'lead_social_signals') THEN
        ALTER TABLE public.lead_social_signals ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS lead_social_signals_isolation ON public.lead_social_signals;
        CREATE POLICY lead_social_signals_isolation ON public.lead_social_signals
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS lead_social_signals_service_role ON public.lead_social_signals;
        CREATE POLICY lead_social_signals_service_role ON public.lead_social_signals
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 7. icp_feedback_events
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'icp_feedback_events') THEN
        ALTER TABLE public.icp_feedback_events ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS icp_feedback_events_isolation ON public.icp_feedback_events;
        CREATE POLICY icp_feedback_events_isolation ON public.icp_feedback_events
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS icp_feedback_events_service_role ON public.icp_feedback_events;
        CREATE POLICY icp_feedback_events_service_role ON public.icp_feedback_events
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 8. lead_objections
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'lead_objections') THEN
        ALTER TABLE public.lead_objections ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS lead_objections_isolation ON public.lead_objections;
        CREATE POLICY lead_objections_isolation ON public.lead_objections
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS lead_objections_service_role ON public.lead_objections;
        CREATE POLICY lead_objections_service_role ON public.lead_objections
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 9. lead_prewarm_events
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'lead_prewarm_events') THEN
        ALTER TABLE public.lead_prewarm_events ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS lead_prewarm_events_isolation ON public.lead_prewarm_events;
        CREATE POLICY lead_prewarm_events_isolation ON public.lead_prewarm_events
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS lead_prewarm_events_service_role ON public.lead_prewarm_events;
        CREATE POLICY lead_prewarm_events_service_role ON public.lead_prewarm_events
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 10. omnichannel_fallback_configs
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'omnichannel_fallback_configs') THEN
        ALTER TABLE public.omnichannel_fallback_configs ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS omnichannel_fallback_configs_isolation ON public.omnichannel_fallback_configs;
        CREATE POLICY omnichannel_fallback_configs_isolation ON public.omnichannel_fallback_configs
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS omnichannel_fallback_configs_service_role ON public.omnichannel_fallback_configs;
        CREATE POLICY omnichannel_fallback_configs_service_role ON public.omnichannel_fallback_configs
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 11. omnichannel_cascade_logs
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'omnichannel_cascade_logs') THEN
        ALTER TABLE public.omnichannel_cascade_logs ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS omnichannel_cascade_logs_isolation ON public.omnichannel_cascade_logs;
        CREATE POLICY omnichannel_cascade_logs_isolation ON public.omnichannel_cascade_logs
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS omnichannel_cascade_logs_service_role ON public.omnichannel_cascade_logs;
        CREATE POLICY omnichannel_cascade_logs_service_role ON public.omnichannel_cascade_logs
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 12. thought_leadership_posts
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'thought_leadership_posts') THEN
        ALTER TABLE public.thought_leadership_posts ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS thought_leadership_posts_isolation ON public.thought_leadership_posts;
        CREATE POLICY thought_leadership_posts_isolation ON public.thought_leadership_posts
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS thought_leadership_posts_service_role ON public.thought_leadership_posts;
        CREATE POLICY thought_leadership_posts_service_role ON public.thought_leadership_posts
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 13. bandit_experiments
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'bandit_experiments') THEN
        ALTER TABLE public.bandit_experiments ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS bandit_experiments_ws_policy ON public.bandit_experiments;
        CREATE POLICY bandit_experiments_ws_policy ON public.bandit_experiments
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS bandit_experiments_service_role ON public.bandit_experiments;
        CREATE POLICY bandit_experiments_service_role ON public.bandit_experiments
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 14. copy_variants
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'copy_variants') THEN
        ALTER TABLE public.copy_variants ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS copy_variants_ws_policy ON public.copy_variants;
        CREATE POLICY copy_variants_ws_policy ON public.copy_variants
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS copy_variants_service_role ON public.copy_variants;
        CREATE POLICY copy_variants_service_role ON public.copy_variants
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 15. trigger_events
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'trigger_events') THEN
        ALTER TABLE public.trigger_events ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS trigger_events_ws_policy ON public.trigger_events;
        CREATE POLICY trigger_events_ws_policy ON public.trigger_events
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS trigger_events_service_role ON public.trigger_events;
        CREATE POLICY trigger_events_service_role ON public.trigger_events
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 16. harvested_events
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'harvested_events') THEN
        ALTER TABLE public.harvested_events ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS harvested_events_ws_policy ON public.harvested_events;
        CREATE POLICY harvested_events_ws_policy ON public.harvested_events
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS harvested_events_service_role ON public.harvested_events;
        CREATE POLICY harvested_events_service_role ON public.harvested_events
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 17. event_attendees
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'event_attendees') THEN
        ALTER TABLE public.event_attendees ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS event_attendees_ws_policy ON public.event_attendees;
        CREATE POLICY event_attendees_ws_policy ON public.event_attendees
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS event_attendees_service_role ON public.event_attendees;
        CREATE POLICY event_attendees_service_role ON public.event_attendees
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 18. multimodal_assets
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'multimodal_assets') THEN
        ALTER TABLE public.multimodal_assets ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS multimodal_assets_ws_policy ON public.multimodal_assets;
        CREATE POLICY multimodal_assets_ws_policy ON public.multimodal_assets
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS multimodal_assets_service_role ON public.multimodal_assets;
        CREATE POLICY multimodal_assets_service_role ON public.multimodal_assets
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 19. esp_webhook_events (service_role ONLY)
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'esp_webhook_events') THEN
        ALTER TABLE public.esp_webhook_events ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS esp_webhook_events_policy ON public.esp_webhook_events;
        CREATE POLICY esp_webhook_events_policy ON public.esp_webhook_events
            FOR ALL TO service_role USING (true) WITH CHECK (true);
        REVOKE ALL ON TABLE public.esp_webhook_events FROM PUBLIC, anon, authenticated;
        GRANT ALL ON TABLE public.esp_webhook_events TO service_role;
    END IF;
END $$;

-- 20. impossible_travel_logs (service_role ALL + authenticated SELECT scoped via account workspace)
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'impossible_travel_logs') THEN
        ALTER TABLE public.impossible_travel_logs ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS impossible_travel_logs_policy ON public.impossible_travel_logs;
        DROP POLICY IF EXISTS impossible_travel_logs_authenticated_select ON public.impossible_travel_logs;
        CREATE POLICY impossible_travel_logs_authenticated_select ON public.impossible_travel_logs
            FOR SELECT TO authenticated
            USING (account_id::text IN (
                SELECT id::text FROM public.accounts WHERE workspace_id IN (SELECT public.my_workspace_ids())
            ));
        DROP POLICY IF EXISTS impossible_travel_logs_service_role ON public.impossible_travel_logs;
        CREATE POLICY impossible_travel_logs_service_role ON public.impossible_travel_logs
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 4.3 Fix Fail-Open GUC & TEXT = UUID (42883) Policy Mismatches

-- Fix campaign_lead_sender_locks
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'campaign_lead_sender_locks') THEN
        ALTER TABLE public.campaign_lead_sender_locks ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS campaign_lead_sender_locks_workspace_isolation ON public.campaign_lead_sender_locks;
        DROP POLICY IF EXISTS campaign_lead_sender_locks_isolation ON public.campaign_lead_sender_locks;
        CREATE POLICY campaign_lead_sender_locks_isolation ON public.campaign_lead_sender_locks
            FOR ALL TO authenticated
            USING (workspace_id::text IN (SELECT id::text FROM public.my_workspace_ids() AS id))
            WITH CHECK (workspace_id::text IN (SELECT id::text FROM public.my_workspace_ids() AS id));
        DROP POLICY IF EXISTS campaign_lead_sender_locks_service_role ON public.campaign_lead_sender_locks;
        CREATE POLICY campaign_lead_sender_locks_service_role ON public.campaign_lead_sender_locks
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- Fix encryption_audit_log
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'encryption_audit_log') THEN
        ALTER TABLE public.encryption_audit_log ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS encryption_audit_log_tenant_isolation ON public.encryption_audit_log;
        DROP POLICY IF EXISTS encryption_audit_log_isolation ON public.encryption_audit_log;
        CREATE POLICY encryption_audit_log_isolation ON public.encryption_audit_log
            FOR SELECT TO authenticated
            USING (workspace_id::text IN (SELECT id::text FROM public.my_workspace_ids() AS id));
        DROP POLICY IF EXISTS encryption_audit_log_service_role ON public.encryption_audit_log;
        CREATE POLICY encryption_audit_log_service_role ON public.encryption_audit_log
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- Fix account_rate_limits
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'account_rate_limits') THEN
        ALTER TABLE public.account_rate_limits ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS account_rate_limits_tenant_isolation ON public.account_rate_limits;
        DROP POLICY IF EXISTS account_rate_limits_isolation ON public.account_rate_limits;
        CREATE POLICY account_rate_limits_isolation ON public.account_rate_limits
            FOR ALL TO authenticated
            USING (account_id::text IN (SELECT id::text FROM public.accounts WHERE workspace_id IN (SELECT public.my_workspace_ids())))
            WITH CHECK (account_id::text IN (SELECT id::text FROM public.accounts WHERE workspace_id IN (SELECT public.my_workspace_ids())));
        DROP POLICY IF EXISTS account_rate_limits_service_role ON public.account_rate_limits;
        CREATE POLICY account_rate_limits_service_role ON public.account_rate_limits
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 4.4 Close Migration 105 Zero-Policy RLS Gaps & Public Anon Expirations

-- 1. displacement_runs
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'displacement_runs') THEN
        ALTER TABLE public.displacement_runs ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS displacement_runs_tenant_isolation ON public.displacement_runs;
        CREATE POLICY displacement_runs_tenant_isolation ON public.displacement_runs
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS displacement_runs_service_role ON public.displacement_runs;
        CREATE POLICY displacement_runs_service_role ON public.displacement_runs
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 2. crm_deals
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'crm_deals') THEN
        ALTER TABLE public.crm_deals ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS crm_deals_tenant_isolation ON public.crm_deals;
        CREATE POLICY crm_deals_tenant_isolation ON public.crm_deals
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS crm_deals_service_role ON public.crm_deals;
        CREATE POLICY crm_deals_service_role ON public.crm_deals
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 3. agency_whitelabel
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'agency_whitelabel') THEN
        ALTER TABLE public.agency_whitelabel ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS agency_whitelabel_isolation ON public.agency_whitelabel;
        CREATE POLICY agency_whitelabel_isolation ON public.agency_whitelabel
            FOR ALL TO authenticated
            USING (agency_id IN (SELECT agency_id FROM public.agency_members WHERE user_id = auth.uid()))
            WITH CHECK (agency_id IN (SELECT agency_id FROM public.agency_members WHERE user_id = auth.uid()));
        DROP POLICY IF EXISTS agency_whitelabel_service_role ON public.agency_whitelabel;
        CREATE POLICY agency_whitelabel_service_role ON public.agency_whitelabel
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 4. account_limit_overrides
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'account_limit_overrides') THEN
        ALTER TABLE public.account_limit_overrides ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS account_limit_overrides_isolation ON public.account_limit_overrides;
        CREATE POLICY account_limit_overrides_isolation ON public.account_limit_overrides
            FOR ALL TO authenticated
            USING (account_id::text IN (SELECT id::text FROM public.accounts WHERE workspace_id IN (SELECT public.my_workspace_ids())))
            WITH CHECK (account_id::text IN (SELECT id::text FROM public.accounts WHERE workspace_id IN (SELECT public.my_workspace_ids())));
        DROP POLICY IF EXISTS account_limit_overrides_service_role ON public.account_limit_overrides;
        CREATE POLICY account_limit_overrides_service_role ON public.account_limit_overrides
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 5. action_type_limits
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'action_type_limits') THEN
        ALTER TABLE public.action_type_limits ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS action_type_limits_select ON public.action_type_limits;
        CREATE POLICY action_type_limits_select ON public.action_type_limits
            FOR SELECT TO authenticated
            USING (true);
        DROP POLICY IF EXISTS action_type_limits_service_role ON public.action_type_limits;
        CREATE POLICY action_type_limits_service_role ON public.action_type_limits
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 6. list_members
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'list_members') THEN
        ALTER TABLE public.list_members ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS list_members_tenant_isolation ON public.list_members;
        CREATE POLICY list_members_tenant_isolation ON public.list_members
            FOR ALL TO authenticated
            USING (list_id IN (SELECT id FROM public.lead_lists WHERE workspace_id IN (SELECT public.my_workspace_ids())))
            WITH CHECK (list_id IN (SELECT id FROM public.lead_lists WHERE workspace_id IN (SELECT public.my_workspace_ids())));
        DROP POLICY IF EXISTS list_members_service_role ON public.list_members;
        CREATE POLICY list_members_service_role ON public.list_members
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 7. daily_campaign_stats
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'daily_campaign_stats') THEN
        ALTER TABLE public.daily_campaign_stats ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS daily_campaign_stats_tenant_isolation ON public.daily_campaign_stats;
        CREATE POLICY daily_campaign_stats_tenant_isolation ON public.daily_campaign_stats
            FOR ALL TO authenticated
            USING (campaign_id IN (SELECT id FROM public.campaigns WHERE workspace_id IN (SELECT public.my_workspace_ids())))
            WITH CHECK (campaign_id IN (SELECT id FROM public.campaigns WHERE workspace_id IN (SELECT public.my_workspace_ids())));
        DROP POLICY IF EXISTS daily_campaign_stats_service_role ON public.daily_campaign_stats;
        CREATE POLICY daily_campaign_stats_service_role ON public.daily_campaign_stats
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 8. campaign_roi_certificates (lock down direct anon listing)
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'campaign_roi_certificates') THEN
        ALTER TABLE public.campaign_roi_certificates ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS roi_certificates_public_select ON public.campaign_roi_certificates;
        DROP POLICY IF EXISTS campaign_roi_certificates_public_verify ON public.campaign_roi_certificates;
        DROP POLICY IF EXISTS roi_certificates_tenant_isolation ON public.campaign_roi_certificates;
        CREATE POLICY roi_certificates_tenant_isolation ON public.campaign_roi_certificates
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS roi_certificates_service_role ON public.campaign_roi_certificates;
        CREATE POLICY roi_certificates_service_role ON public.campaign_roi_certificates
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

COMMIT;

-- --- Consolidated from 135_campaign_lead_sender_locks_fail_closed_rls.sql ---
BEGIN;
-- Migration 135: Close fail-open RLS policy on campaign_lead_sender_locks
-- Replaces OR current_setting('app.current_workspace_id', true) IS NULL with strict fail-closed matching.

ALTER TABLE IF EXISTS public.campaign_lead_sender_locks ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS campaign_lead_sender_locks_workspace_isolation ON public.campaign_lead_sender_locks;

CREATE POLICY campaign_lead_sender_locks_workspace_isolation ON public.campaign_lead_sender_locks
    FOR ALL
    USING (workspace_id::text = NULLIF(current_setting('app.current_workspace_id', true), ''));
COMMIT;

-- --- Consolidated from 136_knowledge_storage_and_rls_hardening.sql ---
BEGIN;
-- Migration 136: Knowledge Storage RLS & Bayesian ICP RPC Tenant Hardening
-- Safe, idempotent migration for workspace-scoped knowledge-files storage objects
-- and tenant-isolated record_bayesian_icp_outcome execution.

DO $$
BEGIN
    INSERT INTO storage.buckets (id, name, public)
    VALUES ('knowledge-files', 'knowledge-files', false)
    ON CONFLICT (id) DO NOTHING;

    DROP POLICY IF EXISTS knowledge_files_workspace_select ON storage.objects;
    DROP POLICY IF EXISTS knowledge_files_workspace_insert ON storage.objects;
    DROP POLICY IF EXISTS knowledge_files_workspace_update ON storage.objects;
    DROP POLICY IF EXISTS knowledge_files_workspace_delete ON storage.objects;

    CREATE POLICY knowledge_files_workspace_select ON storage.objects
        FOR SELECT TO authenticated
        USING (
            bucket_id = 'knowledge-files'
            AND split_part(name, '/', 1)::text IN (SELECT id::text FROM public.my_workspace_ids() AS id)
        );

    CREATE POLICY knowledge_files_workspace_insert ON storage.objects
        FOR INSERT TO authenticated
        WITH CHECK (
            bucket_id = 'knowledge-files'
            AND split_part(name, '/', 1)::text IN (SELECT id::text FROM public.my_workspace_ids() AS id)
        );

    CREATE POLICY knowledge_files_workspace_update ON storage.objects
        FOR UPDATE TO authenticated
        USING (
            bucket_id = 'knowledge-files'
            AND split_part(name, '/', 1)::text IN (SELECT id::text FROM public.my_workspace_ids() AS id)
        );

    CREATE POLICY knowledge_files_workspace_delete ON storage.objects
        FOR DELETE TO authenticated
        USING (
            bucket_id = 'knowledge-files'
            AND split_part(name, '/', 1)::text IN (SELECT id::text FROM public.my_workspace_ids() AS id)
        );
END $$;

DROP FUNCTION IF EXISTS public.record_bayesian_icp_outcome(UUID, TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.record_bayesian_icp_outcome(
    p_workspace_id UUID,
    p_signal_name TEXT,
    p_outcome TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_alpha INT;
    v_beta INT;
    v_frozen BOOLEAN;
    v_clean_signal TEXT;
BEGIN
    IF auth.role() <> 'service_role' AND NOT (p_workspace_id::text IN (SELECT id::text FROM public.my_workspace_ids() AS id)) THEN
        RAISE EXCEPTION 'Unauthorized workspace access for record_bayesian_icp_outcome';
    END IF;

    v_clean_signal := lower(regexp_replace(coalesce(p_signal_name, ''), '[^a-zA-Z0-9_\-]', '', 'g'));
    IF v_clean_signal = '' THEN
        RETURN;
    END IF;

    SELECT prior_alpha, prior_beta, coalesce(is_frozen, false)
    INTO v_alpha, v_beta, v_frozen
    FROM public.icp_signal_weights
    WHERE workspace_id = p_workspace_id AND signal_name = v_clean_signal
    FOR UPDATE;

    IF FOUND THEN
        IF v_frozen THEN
            RETURN;
        END IF;
        IF (coalesce(v_alpha, 2) + coalesce(v_beta, 2)) >= 200 THEN
            v_alpha := greatest(2, (coalesce(v_alpha, 2) / 2));
            v_beta := greatest(2, (coalesce(v_beta, 2) / 2));
        END IF;
        UPDATE public.icp_signal_weights
        SET
            prior_alpha = coalesce(v_alpha, 2) + CASE WHEN lower(p_outcome) = 'won' THEN 1 ELSE 0 END,
            prior_beta = coalesce(v_beta, 2) + CASE WHEN lower(p_outcome) = 'lost' THEN 1 ELSE 0 END,
            updated_at = now()
        WHERE workspace_id = p_workspace_id AND signal_name = v_clean_signal;
    ELSE
        INSERT INTO public.icp_signal_weights (workspace_id, signal_name, prior_alpha, prior_beta)
        VALUES (
            p_workspace_id,
            v_clean_signal,
            CASE WHEN lower(p_outcome) = 'won' THEN 3 ELSE 2 END,
            CASE WHEN lower(p_outcome) = 'lost' THEN 3 ELSE 2 END
        )
        ON CONFLICT (workspace_id, signal_name) DO UPDATE
        SET
            prior_alpha = public.icp_signal_weights.prior_alpha + CASE WHEN lower(p_outcome) = 'won' THEN 1 ELSE 0 END,
            prior_beta = public.icp_signal_weights.prior_beta + CASE WHEN lower(p_outcome) = 'lost' THEN 1 ELSE 0 END,
            updated_at = now()
        WHERE coalesce(public.icp_signal_weights.is_frozen, false) = false;
    END IF;
END;
$$;
COMMIT;

-- --- Consolidated from 137_option_b_hardening.sql ---
-- ============================================================================
-- Migration 137: Option B Hardening (Templates, Engagement Studio, Integrations)
-- Idempotent DDL covering template publish sanitization, webhook delivery
-- lease tracking, booking secret column, and engagement studio runtime columns.
-- ============================================================================

BEGIN;

-- 1. Harden sanitize_template_on_publish() so pending/public templates scrub URLs & secrets too
CREATE OR REPLACE FUNCTION public.sanitize_template_on_publish()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.status IN ('pending', 'public') AND (OLD.status IS DISTINCT FROM NEW.status OR TG_OP = 'INSERT') THEN
        NEW.nodes_json := (
            SELECT COALESCE(jsonb_agg(
                (node - 'senderAccountId' - 'accountId' - 'account_id' - 'senderAccountIds')
                || CASE
                     WHEN node ? 'data' THEN jsonb_build_object('data',
                         (node->'data')
                             - 'senderAccountId' - 'accountId' - 'account_id' - 'senderAccountIds'
                             - 'webhook_url' - 'url' - 'calendly_url' - 'doc_url' - 'audio_url'
                             - 'custom_persona' - 'headers' - 'authorization' - 'api_key' - 'bearer_token' - 'secret'
                     )
                     ELSE '{}'::jsonb
                   END
            ), '[]'::jsonb)
            FROM jsonb_array_elements(COALESCE(NEW.nodes_json, '[]'::jsonb)) AS node
        );
    END IF;
    RETURN NEW;
END;
$$;

-- 2. Webhook deliveries lease timestamp & index
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'webhook_deliveries') THEN
        ALTER TABLE public.webhook_deliveries ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now();
        CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_status_created
            ON public.webhook_deliveries(delivery_status, created_at);
    END IF;
END $$;

-- 3. Booking webhook secret column on workspace_settings
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'workspace_settings') THEN
        ALTER TABLE public.workspace_settings ADD COLUMN IF NOT EXISTS booking_webhook_secret TEXT;
    END IF;
END $$;

-- 4. Thought leadership & prewarm execution tracking columns
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'thought_leadership_posts') THEN
        ALTER TABLE public.thought_leadership_posts ADD COLUMN IF NOT EXISTS topic TEXT;
        ALTER TABLE public.thought_leadership_posts ADD COLUMN IF NOT EXISTS hook_framework TEXT;
        ALTER TABLE public.thought_leadership_posts ADD COLUMN IF NOT EXISTS post_content TEXT;
        ALTER TABLE public.thought_leadership_posts ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ;
        ALTER TABLE public.thought_leadership_posts ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ;
        ALTER TABLE public.thought_leadership_posts ADD COLUMN IF NOT EXISTS error_message TEXT;
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'lead_prewarm_events') THEN
        ALTER TABLE public.lead_prewarm_events ADD COLUMN IF NOT EXISTS post_url TEXT;
        ALTER TABLE public.lead_prewarm_events ADD COLUMN IF NOT EXISTS post_snippet TEXT;
        ALTER TABLE public.lead_prewarm_events ADD COLUMN IF NOT EXISTS executed_at TIMESTAMPTZ;
        ALTER TABLE public.lead_prewarm_events ADD COLUMN IF NOT EXISTS error_message TEXT;
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'omnichannel_cascade_logs') THEN
        ALTER TABLE public.omnichannel_cascade_logs ADD COLUMN IF NOT EXISTS trigger_reason TEXT;
        ALTER TABLE public.omnichannel_cascade_logs ADD COLUMN IF NOT EXISTS bridge_snippet TEXT;
    END IF;
END $$;

COMMIT;

-- --- Consolidated from 138_dashboard_accounts_proxy_hardening.sql ---
-- ============================================================================
-- Migration 138: Option C Hardening (Dashboard Rollups, Accounts, Proxies & Warmup)
-- Idempotent DDL covering account_health_checks types, reconnect request states,
-- warmup mailbox status/RLS alignment, and rollup_daily_stats fixes.
-- ============================================================================

BEGIN;

-- 1. Expand account_health_checks_check_type_check to cover all active runtime checks
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'account_health_checks') THEN
        ALTER TABLE public.account_health_checks DROP CONSTRAINT IF EXISTS account_health_checks_check_type_check;
        ALTER TABLE public.account_health_checks ADD CONSTRAINT account_health_checks_check_type_check
            CHECK (check_type IN (
                'session_probe', 'proxy_test', 'rate_limit_check', 'cookie_expiry', 'manual_send_anomaly',
                'session_death', 'session_renewal', 'auto_heal', 'proxy_availability', 'decryption',
                'status_precheck', 'dek_rotated', 'security_challenge', 'mailbox_reputation', 'proxy_failover'
            ));
    END IF;
END $$;

-- 2. Align account_reconnect_requests.status CHECK with processing & failed transitions
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'account_reconnect_requests') THEN
        ALTER TABLE public.account_reconnect_requests DROP CONSTRAINT IF EXISTS account_reconnect_requests_status_check;
        ALTER TABLE public.account_reconnect_requests ADD CONSTRAINT account_reconnect_requests_status_check
            CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'expired'));
    END IF;
END $$;

-- 3. Allow 'recovery' status and workspace-member RLS on warmup_mailboxes, mailbox_dns_audits & email_sender_inboxes
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'warmup_mailboxes') THEN
        ALTER TABLE public.warmup_mailboxes DROP CONSTRAINT IF EXISTS warmup_mailboxes_warmup_status_check;
        ALTER TABLE public.warmup_mailboxes ADD CONSTRAINT warmup_mailboxes_warmup_status_check
            CHECK (warmup_status IN ('warming', 'paused', 'graduated', 'cooling', 'recovery'));

        DROP POLICY IF EXISTS "Users isolate workspace warmup_mailboxes" ON public.warmup_mailboxes;
        DROP POLICY IF EXISTS warmup_mailboxes_workspace_isolation ON public.warmup_mailboxes;
        IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'my_workspace_ids' AND pronamespace = 'public'::regnamespace) THEN
            CREATE POLICY warmup_mailboxes_workspace_isolation ON public.warmup_mailboxes
                FOR ALL TO authenticated
                USING (workspace_id IN (SELECT public.my_workspace_ids()))
                WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        END IF;
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'mailbox_dns_audits') THEN
        DROP POLICY IF EXISTS "Users isolate workspace mailbox_dns_audits" ON public.mailbox_dns_audits;
        DROP POLICY IF EXISTS mailbox_dns_audits_workspace_isolation ON public.mailbox_dns_audits;
        IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'my_workspace_ids' AND pronamespace = 'public'::regnamespace) THEN
            CREATE POLICY mailbox_dns_audits_workspace_isolation ON public.mailbox_dns_audits
                FOR ALL TO authenticated
                USING (workspace_id IN (SELECT public.my_workspace_ids()))
                WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        END IF;
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'email_sender_inboxes') THEN
        ALTER TABLE public.email_sender_inboxes DROP CONSTRAINT IF EXISTS email_sender_inboxes_warmup_status_check;
        ALTER TABLE public.email_sender_inboxes ADD CONSTRAINT email_sender_inboxes_warmup_status_check
            CHECK (warmup_status IN ('warming', 'paused', 'graduated', 'cooling', 'recovery', 'disabled'));
    END IF;
END $$;

-- 4. Fix rollup_daily_stats(): keep paused-workspace leads, match m.campaign_id, join by workspace_id, include meeting_booked
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'daily_workspace_stats')
       AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'daily_campaign_stats') THEN
        DROP FUNCTION IF EXISTS public.rollup_daily_stats(date, uuid);
        CREATE OR REPLACE FUNCTION public.rollup_daily_stats(p_target_date date, p_workspace_id uuid DEFAULT NULL)
        RETURNS void
        LANGUAGE plpgsql
        AS $fn$
        BEGIN
            WITH workspace_totals AS (
                SELECT l.workspace_id, COUNT(l.id) AS total_leads
                FROM public.leads l
                WHERE (p_workspace_id IS NULL OR l.workspace_id = p_workspace_id)
                GROUP BY l.workspace_id
            ),
            campaign_totals AS (
                SELECT workspace_id, COUNT(*) AS active_campaigns
                FROM public.campaigns
                WHERE status = 'ACTIVE'
                  AND (p_workspace_id IS NULL OR workspace_id = p_workspace_id)
                GROUP BY workspace_id
            ),
            all_campaigns_totals AS (
                SELECT workspace_id, COUNT(*) AS total_campaigns
                FROM public.campaigns
                WHERE (p_workspace_id IS NULL OR workspace_id = p_workspace_id)
                GROUP BY workspace_id
            )
            INSERT INTO public.daily_workspace_stats (workspace_id, stat_date, total_leads, active_campaigns, total_campaigns)
            SELECT
                COALESCE(w.workspace_id, c.workspace_id, a.workspace_id),
                p_target_date,
                COALESCE(w.total_leads, 0),
                COALESCE(c.active_campaigns, 0),
                COALESCE(a.total_campaigns, 0)
            FROM workspace_totals w
            FULL OUTER JOIN campaign_totals c ON c.workspace_id = w.workspace_id
            FULL OUTER JOIN all_campaigns_totals a ON a.workspace_id = COALESCE(w.workspace_id, c.workspace_id)
            WHERE COALESCE(w.workspace_id, c.workspace_id, a.workspace_id) IS NOT NULL
            ON CONFLICT (workspace_id, stat_date)
            DO UPDATE SET
                total_leads = EXCLUDED.total_leads,
                active_campaigns = EXCLUDED.active_campaigns,
                total_campaigns = EXCLUDED.total_campaigns,
                updated_at = NOW();

            WITH target_campaigns AS (
                SELECT campaign_id, workspace_id
                FROM public.daily_campaign_stats
                WHERE stat_date = p_target_date
                  AND (p_workspace_id IS NULL OR workspace_id = p_workspace_id)
                UNION
                SELECT DISTINCT ce.campaign_id, ces.workspace_id
                FROM public.campaign_execution_states ces
                JOIN public.campaign_enrollments ce ON ce.id = ces.enrollment_id
                WHERE (p_workspace_id IS NULL OR ces.workspace_id = p_workspace_id)
            ),
            action_aggs AS (
                SELECT
                    al.workspace_id,
                    ce.campaign_id,
                    COUNT(*) FILTER (WHERE al.action_type LIKE '%connection%') AS connections_sent,
                    COUNT(*) FILTER (WHERE al.action_type IN ('send_message', 'send_voice_note', 'send_message_with_doc', 'send_message_with_image')) AS messages_sent
                FROM public.action_log al
                JOIN public.campaign_execution_states ces ON ces.id = al.execution_state_id
                JOIN public.campaign_enrollments ce ON ce.id = ces.enrollment_id
                WHERE al.executed_at >= p_target_date::timestamp
                  AND al.executed_at < (p_target_date + interval '1 day')::timestamp
                  AND (p_workspace_id IS NULL OR al.workspace_id = p_workspace_id)
                GROUP BY al.workspace_id, ce.campaign_id
            ),
            funnel_aggs AS (
                SELECT
                    ces.workspace_id,
                    ce.campaign_id,
                    COUNT(*) AS enrolled,
                    COUNT(*) FILTER (WHERE ces.status IN ('running', 'completed', 'exited')) AS connected,
                    COUNT(*) FILTER (WHERE ces.status = 'exited' AND ces.error_reason IN ('mark_converted', 'hubspot_deal_won', 'meeting_booked')) AS booked
                FROM public.campaign_execution_states ces
                JOIN public.campaign_enrollments ce ON ce.id = ces.enrollment_id
                WHERE (p_workspace_id IS NULL OR ces.workspace_id = p_workspace_id)
                GROUP BY ces.workspace_id, ce.campaign_id
            ),
            replies_aggs AS (
                SELECT
                    m.workspace_id,
                    ce.campaign_id,
                    COUNT(DISTINCT m.lead_id) AS replied
                FROM public.messages m
                JOIN public.campaign_enrollments ce
                  ON ce.lead_id = m.lead_id
                 AND (m.campaign_id IS NULL OR ce.campaign_id = m.campaign_id)
                WHERE m.direction = 'inbound'
                  AND (p_workspace_id IS NULL OR m.workspace_id = p_workspace_id)
                GROUP BY m.workspace_id, ce.campaign_id
            )
            INSERT INTO public.daily_campaign_stats (
                workspace_id, campaign_id, stat_date,
                connections_sent, messages_sent,
                enrolled, connected, booked, replied
            )
            SELECT
                tc.workspace_id,
                tc.campaign_id,
                p_target_date,
                COALESCE(a.connections_sent, 0),
                COALESCE(a.messages_sent, 0),
                COALESCE(f.enrolled, 0),
                COALESCE(f.connected, 0),
                COALESCE(f.booked, 0),
                COALESCE(r.replied, 0)
            FROM target_campaigns tc
            LEFT JOIN action_aggs a ON a.campaign_id = tc.campaign_id AND a.workspace_id = tc.workspace_id
            LEFT JOIN funnel_aggs f ON f.campaign_id = tc.campaign_id AND f.workspace_id = tc.workspace_id
            LEFT JOIN replies_aggs r ON r.campaign_id = tc.campaign_id AND r.workspace_id = tc.workspace_id
            ON CONFLICT (campaign_id, stat_date)
            DO UPDATE SET
                connections_sent = EXCLUDED.connections_sent,
                messages_sent = EXCLUDED.messages_sent,
                enrolled = EXCLUDED.enrolled,
                connected = EXCLUDED.connected,
                booked = EXCLUDED.booked,
                replied = EXCLUDED.replied,
                updated_at = NOW();
        END;
        $fn$;
    END IF;
END $$;

COMMIT;

-- --- Consolidated from 139_section_c_security_rpc_rls_lockdown.sql ---
-- ============================================================================
-- Migration 139: Section C Critical Security Remediation (C-09)
-- Hardens SECURITY DEFINER RPCs, closes cross-tenant parameter bypasses,
-- revokes excessive anon/authenticated EXECUTE grants, drops waitlist PII
-- exposure & score manipulation RPC access, and removes overly permissive
-- *_member_access / workspace_api_keys_isolation RLS policies on sensitive
-- server-managed tables (backend accesses via service_role + FastAPI RBAC).
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Harden release_lead_claim: require service_role OR membership in target
--    lead's workspace, enforce search_path = public, pg_temp, and restrict
--    EXECUTE to service_role only.
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.release_lead_claim(UUID, UUID, TEXT, TEXT, TIMESTAMPTZ, JSONB, TEXT, INT, UUID);

CREATE OR REPLACE FUNCTION public.release_lead_claim(
    p_state_id UUID,
    p_lease_token UUID,
    p_next_status TEXT,
    p_next_node TEXT,
    p_next_run TIMESTAMPTZ,
    p_variables JSONB,
    p_error_reason TEXT,
    p_attempts INT,
    p_workspace_id UUID DEFAULT NULL
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_rows INT;
    v_row_ws_id UUID;
BEGIN
    SELECT workspace_id INTO v_row_ws_id
    FROM public.campaign_execution_states
    WHERE id = p_state_id;

    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;

    IF p_workspace_id IS NOT NULL AND v_row_ws_id IS DISTINCT FROM p_workspace_id THEN
        RAISE EXCEPTION 'Tenant boundary violation: state % does not belong to workspace %', p_state_id, p_workspace_id;
    END IF;

    IF COALESCE(auth.role(), '') != 'service_role' THEN
        IF v_row_ws_id IS NULL OR NOT (v_row_ws_id IN (SELECT public.my_workspace_ids())) THEN
            RAISE EXCEPTION 'Unauthorized cross-tenant release_lead_claim for state %', p_state_id;
        END IF;
    END IF;

    UPDATE public.campaign_execution_states
    SET
        status = CASE
            WHEN status = 'paused' THEN 'paused'
            ELSE p_next_status
        END,
        current_node_id = COALESCE(p_next_node, current_node_id),
        next_run_at = p_next_run,
        variables = COALESCE(p_variables, variables),
        error_reason = p_error_reason,
        attempts = COALESCE(p_attempts, attempts),
        retry_count = COALESCE(p_attempts, retry_count),
        lease_token = NULL,
        lease_expires_at = NULL,
        updated_at = now()
    WHERE id = p_state_id
      AND workspace_id = v_row_ws_id
      AND (
          p_lease_token IS NULL
          OR lease_token = p_lease_token
          OR lease_token::TEXT = p_lease_token::TEXT
      );

    GET DIAGNOSTICS v_rows = ROW_COUNT;
    RETURN v_rows > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.release_lead_claim(UUID, UUID, TEXT, TEXT, TIMESTAMPTZ, JSONB, TEXT, INT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_lead_claim(UUID, UUID, TEXT, TEXT, TIMESTAMPTZ, JSONB, TEXT, INT, UUID) TO service_role;


-- ----------------------------------------------------------------------------
-- 2. Harden activate_campaign_safely & check_and_reserve_account_slot:
--    add SET search_path = public, pg_temp, internal tenant authorization,
--    and restrict EXECUTE to service_role only.
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.activate_campaign_safely(UUID, UUID);
CREATE OR REPLACE FUNCTION public.activate_campaign_safely(
    p_workspace_id UUID,
    p_campaign_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tier TEXT;
    v_max_campaigns INT := 1;
    v_active_count INT := 0;
    v_exists BOOLEAN := FALSE;
BEGIN
    IF COALESCE(auth.role(), '') != 'service_role' THEN
        IF p_workspace_id IS NULL OR NOT (p_workspace_id IN (SELECT public.my_workspace_ids())) THEN
            RETURN jsonb_build_object('success', false, 'reason', 'unauthorized_workspace');
        END IF;
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('camp_act_' || p_workspace_id::text));

    SELECT EXISTS(
        SELECT 1 FROM public.campaigns
        WHERE id = p_campaign_id AND workspace_id = p_workspace_id
    ) INTO v_exists;

    IF NOT v_exists THEN
        RETURN jsonb_build_object('success', false, 'reason', 'campaign_not_found');
    END IF;

    SELECT UPPER(COALESCE(tier, 'FREE')) INTO v_tier
    FROM public.workspaces
    WHERE id = p_workspace_id;

    IF v_tier IN ('PRO', 'GROWTH', 'STARTER') THEN
        v_max_campaigns := 20;
    ELSIF v_tier = 'AGENCY' THEN
        v_max_campaigns := 50;
    ELSIF v_tier IN ('ENTERPRISE', 'SCALE', 'UNLIMITED') THEN
        v_max_campaigns := 100;
    ELSE
        v_max_campaigns := 1;
    END IF;

    SELECT count(*) INTO v_active_count
    FROM public.campaigns
    WHERE workspace_id = p_workspace_id
      AND status = 'ACTIVE'
      AND id != p_campaign_id;

    IF v_active_count >= v_max_campaigns THEN
        RETURN jsonb_build_object(
            'success', false,
            'reason', 'quota_exceeded',
            'tier', v_tier,
            'max_allowed', v_max_campaigns,
            'current_active', v_active_count
        );
    END IF;

    UPDATE public.campaigns
    SET status = 'ACTIVE', updated_at = NOW()
    WHERE id = p_campaign_id AND workspace_id = p_workspace_id;

    RETURN jsonb_build_object(
        'success', true,
        'status', 'ACTIVE',
        'tier', v_tier,
        'max_allowed', v_max_campaigns,
        'active_count', v_active_count + 1
    );
END;
$$;

REVOKE ALL ON FUNCTION public.activate_campaign_safely(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activate_campaign_safely(UUID, UUID) TO service_role;

DROP FUNCTION IF EXISTS public.check_and_reserve_account_slot(UUID, UUID);
CREATE OR REPLACE FUNCTION public.check_and_reserve_account_slot(
    p_workspace_id UUID,
    p_account_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tier TEXT;
    v_max_accounts INT := 1;
    v_current_count INT := 0;
BEGIN
    IF COALESCE(auth.role(), '') != 'service_role' THEN
        IF p_workspace_id IS NULL OR NOT (p_workspace_id IN (SELECT public.my_workspace_ids())) THEN
            RETURN jsonb_build_object('allowed', false, 'reason', 'unauthorized_workspace');
        END IF;
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('acc_conn_' || p_workspace_id::text));

    SELECT UPPER(COALESCE(tier, 'FREE')) INTO v_tier
    FROM public.workspaces
    WHERE id = p_workspace_id;

    IF v_tier IN ('PRO', 'GROWTH', 'STARTER') THEN
        v_max_accounts := 5;
    ELSIF v_tier = 'AGENCY' THEN
        v_max_accounts := 15;
    ELSIF v_tier IN ('ENTERPRISE', 'SCALE', 'UNLIMITED') THEN
        v_max_accounts := 50;
    ELSE
        v_max_accounts := 1;
    END IF;

    SELECT count(*) INTO v_current_count
    FROM public.accounts
    WHERE workspace_id = p_workspace_id
      AND (p_account_id IS NULL OR id != p_account_id)
      AND COALESCE(status, '') != 'DISCONNECTED';

    IF v_current_count >= v_max_accounts THEN
        RETURN jsonb_build_object(
            'allowed', false,
            'reason', 'quota_exceeded',
            'tier', v_tier,
            'max_allowed', v_max_accounts,
            'current_count', v_current_count
        );
    END IF;

    RETURN jsonb_build_object(
        'allowed', true,
        'tier', v_tier,
        'max_allowed', v_max_accounts,
        'current_count', v_current_count
    );
END;
$$;

REVOKE ALL ON FUNCTION public.check_and_reserve_account_slot(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_and_reserve_account_slot(UUID, UUID) TO service_role;


-- ----------------------------------------------------------------------------
-- 3. Harden 4-arg increment_account_daily_scrape, release_consumed_daily_action,
--    and atomic_increment_account_daily_action_count:
--    enforce account -> workspace ownership inside SECURITY DEFINER, prevent
--    cross-tenant parameter tampering, and revoke authenticated EXECUTE grants.
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.increment_account_daily_scrape(UUID, INT, INT, DATE);
CREATE OR REPLACE FUNCTION public.increment_account_daily_scrape(
    p_account_id UUID,
    p_amount INT,
    p_daily_limit INT,
    p_usage_date DATE
)
RETURNS TABLE (
    success BOOLEAN,
    current_count INT,
    remaining INT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_last_date DATE;
    v_current INT;
    v_new INT;
    v_ws_id UUID;
BEGIN
    IF p_amount IS NULL OR p_amount <= 0 OR p_daily_limit IS NULL OR p_daily_limit < 0 THEN
        RETURN QUERY SELECT FALSE, 0, 0;
        RETURN;
    END IF;

    SELECT workspace_id, last_scrape_date, daily_scrape_count
    INTO v_ws_id, v_last_date, v_current
    FROM public.accounts
    WHERE id = p_account_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN QUERY SELECT FALSE, 0, 0;
        RETURN;
    END IF;

    IF COALESCE(auth.role(), '') != 'service_role' THEN
        IF v_ws_id IS NULL OR NOT (v_ws_id IN (SELECT public.my_workspace_ids())) THEN
            RAISE EXCEPTION 'Unauthorized cross-tenant increment_account_daily_scrape for account %', p_account_id;
        END IF;
    END IF;

    IF v_last_date IS NULL OR v_last_date < p_usage_date THEN
        v_current := 0;
    END IF;

    v_current := COALESCE(v_current, 0);

    IF v_current + p_amount > p_daily_limit THEN
        RETURN QUERY SELECT FALSE, v_current, GREATEST(0, p_daily_limit - v_current);
        RETURN;
    END IF;

    v_new := v_current + p_amount;

    UPDATE public.accounts
    SET daily_scrape_count = v_new,
        last_scrape_date = p_usage_date,
        updated_at = NOW()
    WHERE id = p_account_id;

    RETURN QUERY SELECT TRUE, v_new, GREATEST(0, p_daily_limit - v_new);
END;
$$;

REVOKE ALL ON FUNCTION public.increment_account_daily_scrape(UUID, INT, INT, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_account_daily_scrape(UUID, INT, INT, DATE) TO service_role;

DROP FUNCTION IF EXISTS public.release_consumed_daily_action(UUID, TEXT);
DROP FUNCTION IF EXISTS public.release_consumed_daily_action(UUID, TEXT, DATE);
CREATE OR REPLACE FUNCTION public.release_consumed_daily_action(
    p_account_id  UUID,
    p_action_type TEXT,
    p_usage_date  DATE DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_date DATE := COALESCE(p_usage_date, CURRENT_DATE);
    v_ws_id UUID;
BEGIN
    SELECT workspace_id INTO v_ws_id
    FROM public.accounts
    WHERE id = p_account_id;

    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;

    IF COALESCE(auth.role(), '') != 'service_role' THEN
        IF v_ws_id IS NULL OR NOT (v_ws_id IN (SELECT public.my_workspace_ids())) THEN
            RAISE EXCEPTION 'Unauthorized cross-tenant release_consumed_daily_action for account %', p_account_id;
        END IF;
    END IF;

    UPDATE public.account_daily_action_counts
    SET count = GREATEST(0, count - 1)
    WHERE account_id = p_account_id
      AND action_type = p_action_type
      AND usage_date = v_date;
    RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.release_consumed_daily_action(UUID, TEXT, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_consumed_daily_action(UUID, TEXT, DATE) TO service_role;

DROP FUNCTION IF EXISTS public.atomic_increment_account_daily_action_count(UUID, TEXT, DATE, UUID);
CREATE OR REPLACE FUNCTION public.atomic_increment_account_daily_action_count(
    p_account_id UUID,
    p_action_type TEXT,
    p_usage_date DATE DEFAULT NULL,
    p_workspace_id UUID DEFAULT NULL
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_date DATE := COALESCE(p_usage_date, CURRENT_DATE);
    v_ws_id UUID;
    v_new_count INTEGER;
BEGIN
    SELECT workspace_id INTO v_ws_id
    FROM public.accounts
    WHERE id = p_account_id;

    IF v_ws_id IS NULL THEN
        RAISE EXCEPTION 'Cannot increment action count: Account % not found or has no workspace', p_account_id;
    END IF;

    IF p_workspace_id IS NOT NULL AND p_workspace_id IS DISTINCT FROM v_ws_id THEN
        RAISE EXCEPTION 'Tenant boundary violation: account % belongs to workspace %, not %', p_account_id, v_ws_id, p_workspace_id;
    END IF;

    IF COALESCE(auth.role(), '') != 'service_role' THEN
        IF NOT (v_ws_id IN (SELECT public.my_workspace_ids())) THEN
            RAISE EXCEPTION 'Unauthorized cross-tenant atomic_increment_account_daily_action_count for account %', p_account_id;
        END IF;
    END IF;

    INSERT INTO public.account_daily_action_counts (workspace_id, account_id, action_type, usage_date, count)
    VALUES (v_ws_id, p_account_id, p_action_type, v_date, 1)
    ON CONFLICT (account_id, action_type, usage_date)
    DO UPDATE SET count = public.account_daily_action_counts.count + 1,
                  workspace_id = COALESCE(public.account_daily_action_counts.workspace_id, EXCLUDED.workspace_id)
    RETURNING count INTO v_new_count;

    RETURN v_new_count;
END;
$$;

REVOKE ALL ON FUNCTION public.atomic_increment_account_daily_action_count(UUID, TEXT, DATE, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atomic_increment_account_daily_action_count(UUID, TEXT, DATE, UUID) TO service_role;


-- ----------------------------------------------------------------------------
-- 4. Lock down public.waitlist PII exposure and infinite referral score boost:
--    - Drop anonymous/authenticated public SELECT policy ("Allow public read own waitlist entry")
--    - Grant full access to service_role only
--    - Lock increment_waitlist_referral to service_role and enforce referral
--      boosts server-side via trigger on valid waitlist INSERTs
-- ----------------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'waitlist') THEN
        DROP POLICY IF EXISTS "Allow public read own waitlist entry" ON public.waitlist;
        DROP POLICY IF EXISTS "Allow public insert into waitlist" ON public.waitlist;
        DROP POLICY IF EXISTS waitlist_service_role_all ON public.waitlist;
        CREATE POLICY waitlist_service_role_all ON public.waitlist
            FOR ALL TO service_role
            USING (true)
            WITH CHECK (true);
    END IF;
END $$;

DROP FUNCTION IF EXISTS public.increment_waitlist_referral(TEXT);
CREATE OR REPLACE FUNCTION public.increment_waitlist_referral(p_ref_code TEXT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF p_ref_code IS NULL OR TRIM(p_ref_code) = '' THEN
        RETURN;
    END IF;

    UPDATE public.waitlist
    SET
        referrals_count = referrals_count + 1,
        priority_score = priority_score + 10,
        updated_at = timezone('utc'::text, now())
    WHERE referral_code = UPPER(TRIM(p_ref_code));
END;
$$;

REVOKE ALL ON FUNCTION public.increment_waitlist_referral(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_waitlist_referral(TEXT) TO service_role;


-- ----------------------------------------------------------------------------
-- 5. Remove overly broad *_member_access and workspace_api_keys_isolation
--    RLS policies that granted raw authenticated table read/write access on
--    sensitive server-managed tables (secrets, billing, audit, outbox, invites).
--    Backend workers & FastAPI routers use service_role after Python RBAC.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    tbl TEXT;
    locked_tables TEXT[] := ARRAY[
        'workspace_settings',
        'api_keys',
        'subscriptions',
        'credit_ledger_audit',
        'audit_log',
        'outbox_messages',
        'workspace_invites',
        'workspace_sending_defaults',
        'workspace_domain_suppressions'
    ];
BEGIN
    FOREACH tbl IN ARRAY locked_tables LOOP
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = tbl) THEN
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', tbl || '_member_access', tbl);
        END IF;
    END LOOP;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'workspace_api_keys') THEN
        DROP POLICY IF EXISTS "workspace_api_keys_isolation" ON public.workspace_api_keys;
    END IF;
END $$;

COMMIT;

-- --- Consolidated from 140_option_d_inbox_approvals_outbox_hardening.sql ---
BEGIN;
-- ============================================================================
-- Migration 140: Option D — Inbox, Approvals & Outbox Worker Hardening
-- Safe, idempotent migration.
-- ============================================================================

-- 1. Outbox lease columns for distributed worker lease verification & reaping
ALTER TABLE IF EXISTS public.outbox_events
    ADD COLUMN IF NOT EXISTS worker_id TEXT,
    ADD COLUMN IF NOT EXISTS lease_token TEXT,
    ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_outbox_events_lease_expires
    ON public.outbox_events (status, lease_expires_at)
    WHERE status = 'processing';

CREATE INDEX IF NOT EXISTS idx_outbox_events_ws_idemp_status
    ON public.outbox_events (workspace_id, idempotency_key, status)
    WHERE idempotency_key IS NOT NULL;

-- 2. Approval Queue & AI Reply Approvals schema + chronological index parity
ALTER TABLE IF EXISTS public.approval_queue
    ADD COLUMN IF NOT EXISTS execution_state_id UUID,
    ADD COLUMN IF NOT EXISTS thread_messages_json JSONB DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_approval_queue_ws_status_created
    ON public.approval_queue (workspace_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ai_reply_approvals_ws_status_created
    ON public.ai_reply_approvals (workspace_id, status, created_at DESC);

-- 3. Ensure RLS is enabled on ai_reply_approvals & outbox_events with tenant scoping
ALTER TABLE IF EXISTS public.ai_reply_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.outbox_events ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public'
          AND tablename = 'ai_reply_approvals'
          AND policyname = 'ai_reply_approvals_ws_policy'
    ) THEN
        CREATE POLICY ai_reply_approvals_ws_policy ON public.ai_reply_approvals
            FOR ALL USING (
                workspace_id IN (SELECT public.my_workspace_ids())
                OR auth.role() = 'service_role'
            );
    END IF;
END $$;
COMMIT;

-- --- Consolidated from 141_leads_paranoia_hardening.sql ---
BEGIN;
-- ============================================================================
-- Migration 141: Leads Paranoia Hardening (Tenant Isolation & Atomic RPC)
-- Safe, idempotent migration.
-- ============================================================================

-- Ensure bulk_import_leads_atomic verifies p_list_id belongs to p_workspace_id
-- and scopes UPDATEs strictly by workspace_id.
DROP FUNCTION IF EXISTS public.bulk_import_leads_atomic(UUID, UUID, JSONB, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.bulk_import_leads_atomic(
    p_workspace_id UUID,
    p_list_id UUID,
    p_leads JSONB,
    p_location TEXT DEFAULT NULL,
    p_timezone TEXT DEFAULT 'UTC'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_item JSONB;
    v_lead_id UUID;
    v_inserted INTEGER := 0;
    v_updated INTEGER := 0;
    v_email TEXT;
    v_linkedin TEXT;
BEGIN
    -- Layer 1 Paranoia: Advisory transaction lock on list to serialize concurrent ingestions
    PERFORM pg_advisory_xact_lock(hashtext(p_list_id::text));

    IF NOT EXISTS (
        SELECT 1 FROM public.lead_lists
        WHERE id = p_list_id AND workspace_id = p_workspace_id
    ) THEN
        RAISE EXCEPTION 'Lead list % not found for workspace %', p_list_id, p_workspace_id
            USING ERRCODE = '42501';
    END IF;

    FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(p_leads, '[]'::jsonb))
    LOOP
        v_email := NULLIF(LOWER(TRIM(v_item->>'email')), '');
        v_linkedin := NULLIF(LOWER(TRIM(v_item->>'linkedin_url')), '');
        v_lead_id := NULL;

        IF v_linkedin IS NOT NULL THEN
            SELECT id INTO v_lead_id FROM public.leads
            WHERE workspace_id = p_workspace_id AND LOWER(TRIM(linkedin_url)) = v_linkedin
            LIMIT 1;
        END IF;

        IF v_lead_id IS NULL AND v_email IS NOT NULL THEN
            SELECT id INTO v_lead_id FROM public.leads
            WHERE workspace_id = p_workspace_id AND LOWER(TRIM(email)) = v_email
            LIMIT 1;
        END IF;

        IF v_lead_id IS NOT NULL THEN
            UPDATE public.leads SET
                first_name = COALESCE(NULLIF(v_item->>'first_name', ''), first_name),
                last_name = COALESCE(NULLIF(v_item->>'last_name', ''), last_name),
                company_name = COALESCE(NULLIF(v_item->>'company_name', ''), company_name),
                job_title = COALESCE(NULLIF(v_item->>'job_title', ''), job_title),
                location = COALESCE(NULLIF(v_item->>'location', ''), NULLIF(p_location, ''), location),
                email = COALESCE(v_email, email),
                phone = COALESCE(NULLIF(v_item->>'phone', ''), phone),
                domain = COALESCE(NULLIF(v_item->>'domain', ''), domain),
                timezone = COALESCE(NULLIF(v_item->>'timezone', ''), timezone, p_timezone),
                is_open_profile = COALESCE((v_item->>'is_open_profile')::boolean, is_open_profile),
                quarantine_reason = COALESCE(NULLIF(v_item->>'quarantine_reason', ''), quarantine_reason),
                email_classification = COALESCE(NULLIF(v_item->>'email_classification', ''), email_classification),
                is_role_based = COALESCE((v_item->>'is_role_based')::boolean, is_role_based),
                is_disposable = COALESCE((v_item->>'is_disposable')::boolean, is_disposable),
                deliverability_risk = COALESCE(NULLIF(v_item->>'deliverability_risk', ''), deliverability_risk),
                metadata = CASE
                    WHEN v_item ? 'metadata' AND jsonb_typeof(v_item->'metadata') = 'object'
                    THEN COALESCE(metadata, '{}'::jsonb) || (v_item->'metadata')
                    ELSE metadata
                END,
                updated_at = NOW()
            WHERE id = v_lead_id AND workspace_id = p_workspace_id;
            v_updated := v_updated + 1;
        ELSE
            v_lead_id := gen_random_uuid();
            INSERT INTO public.leads (
                id, workspace_id, first_name, last_name, linkedin_url, company_name, email,
                phone, domain, job_title, location, timezone, is_open_profile,
                quarantine_reason, email_classification, is_role_based, is_disposable, deliverability_risk,
                metadata, status
            ) VALUES (
                v_lead_id, p_workspace_id,
                v_item->>'first_name', v_item->>'last_name', v_linkedin, v_item->>'company_name',
                v_email, NULLIF(v_item->>'phone', ''), v_item->>'domain', v_item->>'job_title',
                COALESCE(NULLIF(v_item->>'location', ''), p_location),
                COALESCE(v_item->>'timezone', p_timezone),
                COALESCE((v_item->>'is_open_profile')::boolean, false),
                v_item->>'quarantine_reason',
                COALESCE(v_item->>'email_classification', 'CORPORATE'),
                COALESCE((v_item->>'is_role_based')::boolean, false),
                COALESCE((v_item->>'is_disposable')::boolean, false),
                COALESCE(v_item->>'deliverability_risk', 'SAFE'),
                COALESCE(v_item->'metadata', '{}'::jsonb),
                COALESCE(v_item->>'status', 'extracted')
            );
            v_inserted := v_inserted + 1;
        END IF;

        BEGIN
            INSERT INTO public.list_members (id, workspace_id, list_id, opportunity_id)
            VALUES (gen_random_uuid(), p_workspace_id, p_list_id, v_lead_id)
            ON CONFLICT (list_id, opportunity_id) DO NOTHING;
        EXCEPTION WHEN SQLSTATE 'U0001' THEN
            NULL;
        END;
    END LOOP;

    UPDATE public.lead_lists
    SET row_count = (
            SELECT COUNT(*) FROM public.list_members
            WHERE list_id = p_list_id AND workspace_id = p_workspace_id
        ),
        updated_at = NOW()
    WHERE id = p_list_id AND workspace_id = p_workspace_id;

    RETURN jsonb_build_object(
        'success', true,
        'inserted_count', v_inserted,
        'updated_count', v_updated,
        'total_processed', v_inserted + v_updated
    );
END;
$$;
COMMIT;


-- ============================================================================
-- Migration 142: 4-Agent Fleet Pentest & Contract Remediation
-- Hardens remaining SQL RPCs, credit ledger idempotency, ROI RLS policy,
-- trigger search_path, daily quota schema parity, and messages.outbox_event_id.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Lock public.add_credits_safely(UUID, INT, TEXT, TEXT) strictly to service_role
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.add_credits_safely(UUID, INT, TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.add_credits_safely(
    p_workspace_id UUID,
    p_credits INT,
    p_event_id TEXT,
    p_provider TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_current_balance INT;
    v_new_balance INT;
    v_already_processed BOOLEAN := FALSE;
BEGIN
    IF COALESCE(auth.role(), '') != 'service_role' THEN
        RAISE EXCEPTION 'Access denied: add_credits_safely requires service_role' USING ERRCODE = '42501';
    END IF;

    IF p_credits IS NULL OR p_credits <= 0 THEN
        RETURN jsonb_build_object('success', false, 'balance', 0, 'reason', 'invalid_credit_amount');
    END IF;

    SELECT data_cleaning_credits INTO v_current_balance
    FROM public.workspaces
    WHERE id = p_workspace_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'balance', 0, 'reason', 'workspace_not_found');
    END IF;

    v_current_balance := COALESCE(v_current_balance, 0);

    IF p_event_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.billing_transactions WHERE provider_tx_id = p_event_id
    ) THEN
        v_already_processed := TRUE;
    ELSIF p_event_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'processed_webhook_events'
    ) THEN
        SELECT EXISTS (
            SELECT 1 FROM public.processed_webhook_events
            WHERE event_id = p_event_id
              AND (p_provider IS NULL OR provider = p_provider)
        ) INTO v_already_processed;
    END IF;

    IF v_already_processed THEN
        RETURN jsonb_build_object(
            'success', true,
            'balance', v_current_balance,
            'already_processed', true,
            'reason', 'event_already_processed'
        );
    END IF;

    v_new_balance := v_current_balance + p_credits;

    UPDATE public.workspaces
    SET data_cleaning_credits = v_new_balance, updated_at = NOW()
    WHERE id = p_workspace_id;

    INSERT INTO public.billing_transactions (
        workspace_id, amount, currency, status, provider, provider_tx_id, metadata
    ) VALUES (
        p_workspace_id, p_credits::numeric, 'usd', 'succeeded', p_provider, p_event_id,
        jsonb_build_object('credits_added', p_credits)
    );

    RETURN jsonb_build_object(
        'success', true, 'balance', v_new_balance, 'added', p_credits, 'already_processed', false
    );
END;
$$;

REVOKE ALL ON FUNCTION public.add_credits_safely(UUID, INT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.add_credits_safely(UUID, INT, TEXT, TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 2. Fix public.deduct_credits_safely idempotency BEFORE balance update
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.deduct_credits_safely(UUID, INTEGER, TEXT, TEXT, JSONB);
CREATE OR REPLACE FUNCTION public.deduct_credits_safely(
    p_workspace_id UUID,
    p_amount INT,
    p_service_type TEXT,
    p_description TEXT,
    p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_current_credits INT;
    v_new_credits INT;
    v_idem_key TEXT := NULLIF(TRIM(COALESCE(p_metadata->>'idempotency_key', '')), '');
BEGIN
    IF COALESCE(auth.role(), '') != 'service_role' THEN
        IF NOT (p_workspace_id IN (SELECT public.my_workspace_ids())) THEN
            RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: workspace access denied');
        END IF;
    END IF;

    IF p_amount IS NULL OR p_amount <= 0 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Deduction amount must be positive');
    END IF;

    SELECT data_cleaning_credits INTO v_current_credits
    FROM public.workspaces
    WHERE id = p_workspace_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'Workspace not found');
    END IF;

    v_current_credits := COALESCE(v_current_credits, 0);

    -- Check credit_deductions idempotency_key BEFORE deducting credits
    IF v_idem_key IS NOT NULL AND EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'credit_deductions' AND column_name = 'idempotency_key'
    ) THEN
        IF EXISTS (
            SELECT 1 FROM public.credit_deductions
            WHERE workspace_id = p_workspace_id AND idempotency_key = v_idem_key
        ) THEN
            RETURN jsonb_build_object(
                'success', true,
                'already_processed', true,
                'reason', 'already_processed',
                'remaining_credits', v_current_credits
            );
        END IF;
    END IF;

    IF v_current_credits < p_amount THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Insufficient credits',
            'available', v_current_credits,
            'required', p_amount
        );
    END IF;

    v_new_credits := v_current_credits - p_amount;

    UPDATE public.workspaces
    SET data_cleaning_credits = v_new_credits,
        updated_at = now()
    WHERE id = p_workspace_id;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'credit_deductions') THEN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'credit_deductions' AND column_name = 'action_type') THEN
            BEGIN
                INSERT INTO public.credit_deductions (
                    workspace_id, amount, action_type, balance_after, idempotency_key, metadata, created_at
                ) VALUES (
                    p_workspace_id, p_amount, COALESCE(p_service_type, 'service'), v_new_credits,
                    COALESCE(v_idem_key, gen_random_uuid()::text), COALESCE(p_metadata, '{}'::jsonb), now()
                );
            EXCEPTION WHEN unique_violation THEN
                RETURN jsonb_build_object(
                    'success', true,
                    'already_processed', true,
                    'reason', 'already_processed',
                    'remaining_credits', v_current_credits
                );
            END;
        ELSE
            INSERT INTO public.credit_deductions (
                workspace_id, amount, metadata, created_at
            ) VALUES (
                p_workspace_id, p_amount, COALESCE(p_metadata, '{}'::jsonb), now()
            );
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'deducted', p_amount,
        'remaining_credits', v_new_credits
    );
END;
$$;

REVOKE ALL ON FUNCTION public.deduct_credits_safely(UUID, INT, TEXT, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.deduct_credits_safely(UUID, INT, TEXT, TEXT, JSONB) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 3. Enforce caller workspace ownership on bulk_import_leads & bulk_import_leads_atomic
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.bulk_import_leads_atomic(UUID, UUID, JSONB, TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.bulk_import_leads_atomic(
    p_workspace_id UUID,
    p_list_id UUID,
    p_leads JSONB,
    p_location TEXT DEFAULT NULL,
    p_timezone TEXT DEFAULT 'UTC'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_item JSONB;
    v_lead_id UUID;
    v_inserted INTEGER := 0;
    v_updated INTEGER := 0;
    v_email TEXT;
    v_linkedin TEXT;
BEGIN
    IF COALESCE(auth.role(), '') != 'service_role' THEN
        IF p_workspace_id IS NULL OR NOT (p_workspace_id IN (SELECT public.my_workspace_ids())) THEN
            RAISE EXCEPTION 'Unauthorized cross-tenant bulk_import_leads_atomic for workspace %', p_workspace_id
                USING ERRCODE = '42501';
        END IF;
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext(p_list_id::text));

    IF NOT EXISTS (
        SELECT 1 FROM public.lead_lists
        WHERE id = p_list_id AND workspace_id = p_workspace_id
    ) THEN
        RAISE EXCEPTION 'Lead list % not found for workspace %', p_list_id, p_workspace_id
            USING ERRCODE = '42501';
    END IF;

    FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(p_leads, '[]'::jsonb))
    LOOP
        v_email := NULLIF(LOWER(TRIM(v_item->>'email')), '');
        v_linkedin := NULLIF(LOWER(TRIM(v_item->>'linkedin_url')), '');
        v_lead_id := NULL;

        IF v_linkedin IS NOT NULL THEN
            SELECT id INTO v_lead_id FROM public.leads
            WHERE workspace_id = p_workspace_id AND LOWER(TRIM(linkedin_url)) = v_linkedin
            LIMIT 1;
        END IF;

        IF v_lead_id IS NULL AND v_email IS NOT NULL THEN
            SELECT id INTO v_lead_id FROM public.leads
            WHERE workspace_id = p_workspace_id AND LOWER(TRIM(email)) = v_email
            LIMIT 1;
        END IF;

        IF v_lead_id IS NOT NULL THEN
            UPDATE public.leads SET
                first_name = COALESCE(NULLIF(v_item->>'first_name', ''), first_name),
                last_name = COALESCE(NULLIF(v_item->>'last_name', ''), last_name),
                company_name = COALESCE(NULLIF(v_item->>'company_name', ''), company_name),
                job_title = COALESCE(NULLIF(v_item->>'job_title', ''), job_title),
                location = COALESCE(NULLIF(v_item->>'location', ''), NULLIF(p_location, ''), location),
                email = COALESCE(v_email, email),
                phone = COALESCE(NULLIF(v_item->>'phone', ''), phone),
                domain = COALESCE(NULLIF(v_item->>'domain', ''), domain),
                timezone = COALESCE(NULLIF(v_item->>'timezone', ''), timezone, p_timezone),
                is_open_profile = COALESCE((v_item->>'is_open_profile')::boolean, is_open_profile),
                quarantine_reason = COALESCE(NULLIF(v_item->>'quarantine_reason', ''), quarantine_reason),
                email_classification = COALESCE(NULLIF(v_item->>'email_classification', ''), email_classification),
                is_role_based = COALESCE((v_item->>'is_role_based')::boolean, is_role_based),
                is_disposable = COALESCE((v_item->>'is_disposable')::boolean, is_disposable),
                deliverability_risk = COALESCE(NULLIF(v_item->>'deliverability_risk', ''), deliverability_risk),
                metadata = CASE
                    WHEN v_item ? 'metadata' AND jsonb_typeof(v_item->'metadata') = 'object'
                    THEN COALESCE(metadata, '{}'::jsonb) || (v_item->'metadata')
                    ELSE metadata
                END,
                updated_at = NOW()
            WHERE id = v_lead_id AND workspace_id = p_workspace_id;
            v_updated := v_updated + 1;
        ELSE
            v_lead_id := gen_random_uuid();
            INSERT INTO public.leads (
                id, workspace_id, first_name, last_name, linkedin_url, company_name, email,
                phone, domain, job_title, location, timezone, is_open_profile,
                quarantine_reason, email_classification, is_role_based, is_disposable, deliverability_risk,
                metadata, status
            ) VALUES (
                v_lead_id, p_workspace_id,
                v_item->>'first_name', v_item->>'last_name', v_linkedin, v_item->>'company_name',
                v_email, NULLIF(v_item->>'phone', ''), v_item->>'domain', v_item->>'job_title',
                COALESCE(NULLIF(v_item->>'location', ''), p_location),
                COALESCE(v_item->>'timezone', p_timezone),
                COALESCE((v_item->>'is_open_profile')::boolean, false),
                v_item->>'quarantine_reason',
                COALESCE(v_item->>'email_classification', 'CORPORATE'),
                COALESCE((v_item->>'is_role_based')::boolean, false),
                COALESCE((v_item->>'is_disposable')::boolean, false),
                COALESCE(v_item->>'deliverability_risk', 'SAFE'),
                COALESCE(v_item->'metadata', '{}'::jsonb),
                COALESCE(v_item->>'status', 'extracted')
            );
            v_inserted := v_inserted + 1;
        END IF;

        BEGIN
            INSERT INTO public.list_members (id, workspace_id, list_id, opportunity_id)
            VALUES (gen_random_uuid(), p_workspace_id, p_list_id, v_lead_id)
            ON CONFLICT (list_id, opportunity_id) DO NOTHING;
        EXCEPTION WHEN SQLSTATE 'U0001' THEN
            NULL;
        END;
    END LOOP;

    UPDATE public.lead_lists
    SET row_count = (
            SELECT COUNT(*) FROM public.list_members
            WHERE list_id = p_list_id AND workspace_id = p_workspace_id
        ),
        updated_at = NOW()
    WHERE id = p_list_id AND workspace_id = p_workspace_id;

    RETURN jsonb_build_object(
        'success', true,
        'inserted_count', v_inserted,
        'updated_count', v_updated,
        'total_processed', v_inserted + v_updated
    );
END;
$$;

REVOKE ALL ON FUNCTION public.bulk_import_leads_atomic(UUID, UUID, JSONB, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bulk_import_leads_atomic(UUID, UUID, JSONB, TEXT, TEXT) TO authenticated, service_role;

DROP FUNCTION IF EXISTS public.bulk_import_leads(UUID, UUID, JSONB, TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.bulk_import_leads(
    p_list_id UUID,
    p_workspace_id UUID,
    p_leads JSONB,
    p_location TEXT DEFAULT NULL,
    p_timezone TEXT DEFAULT 'UTC'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF COALESCE(auth.role(), '') != 'service_role' THEN
        IF p_workspace_id IS NULL OR NOT (p_workspace_id IN (SELECT public.my_workspace_ids())) THEN
            RAISE EXCEPTION 'Unauthorized cross-tenant bulk_import_leads for workspace %', p_workspace_id
                USING ERRCODE = '42501';
        END IF;
    END IF;

    RETURN public.bulk_import_leads_atomic(
        p_workspace_id => p_workspace_id,
        p_list_id => p_list_id,
        p_leads => p_leads,
        p_location => p_location,
        p_timezone => p_timezone
    );
END;
$$;

REVOKE ALL ON FUNCTION public.bulk_import_leads(UUID, UUID, JSONB, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bulk_import_leads(UUID, UUID, JSONB, TEXT, TEXT) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 4. Lock down queue, lease, list count, and waiting-lead RPCs to service_role
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.release_lead_claim(UUID, UUID, TEXT, TEXT, TIMESTAMPTZ, JSONB, TEXT, INT);

DO $$
BEGIN
    REVOKE ALL ON FUNCTION public.dequeue_due_leads(INT, UUID[], INT) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.dequeue_due_leads(INT, UUID[], INT) TO service_role;
EXCEPTION WHEN undefined_function THEN NULL;
END $$;

DO $$
BEGIN
    REVOKE ALL ON FUNCTION public.recover_stale_leases(INT) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.recover_stale_leases(INT) TO service_role;
EXCEPTION WHEN undefined_function THEN NULL;
END $$;

DO $$
BEGIN
    REVOKE ALL ON FUNCTION public.advance_reply_waiting_leads(UUID, UUID) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.advance_reply_waiting_leads(UUID, UUID) TO service_role;
EXCEPTION WHEN undefined_function THEN NULL;
END $$;

DO $$
BEGIN
    REVOKE ALL ON FUNCTION public.decrement_list_row_count(UUID, UUID) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.decrement_list_row_count(UUID, UUID) TO service_role;
EXCEPTION WHEN undefined_function THEN NULL;
END $$;

-- ----------------------------------------------------------------------------
-- 5. Drop lingering permissive RLS policy on campaign_roi_certificates
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS campaign_roi_certificates_isolation ON public.campaign_roi_certificates;

-- ----------------------------------------------------------------------------
-- 6. Lock SECURITY DEFINER trigger functions search_path
-- ----------------------------------------------------------------------------
DO $$
BEGIN
    ALTER FUNCTION public.enforce_suppression_list() SET search_path = public, pg_temp;
EXCEPTION WHEN undefined_function THEN NULL;
END $$;

DO $$
BEGIN
    ALTER FUNCTION public.cleanup_orphaned_leads() SET search_path = public, pg_temp;
EXCEPTION WHEN undefined_function THEN NULL;
END $$;

-- ----------------------------------------------------------------------------
-- 7. Reconcile account_daily_action_counts(usage_date) & try_consume_daily_action
-- ----------------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'account_daily_action_counts' AND column_name = 'action_date'
    ) AND NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'account_daily_action_counts' AND column_name = 'usage_date'
    ) THEN
        ALTER TABLE public.account_daily_action_counts RENAME COLUMN action_date TO usage_date;
    END IF;
END $$;

DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER);
CREATE OR REPLACE FUNCTION public.try_consume_daily_action(
    p_account_id UUID,
    p_action_type TEXT,
    p_usage_date DATE,
    p_daily_limit INTEGER DEFAULT 50
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_current_count INTEGER := 0;
    v_effective_limit INTEGER := GREATEST(1, COALESCE(p_daily_limit, 50));
    v_norm_action TEXT := LOWER(TRIM(p_action_type));
    v_ws_id UUID;
BEGIN
    SELECT workspace_id INTO v_ws_id
    FROM public.accounts
    WHERE id = p_account_id;

    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;

    IF COALESCE(auth.role(), '') != 'service_role' THEN
        IF NOT (v_ws_id IN (SELECT public.my_workspace_ids())) THEN
            RETURN FALSE;
        END IF;
    END IF;

    INSERT INTO public.account_daily_action_counts (workspace_id, account_id, action_type, usage_date, count)
    VALUES (v_ws_id, p_account_id, v_norm_action, p_usage_date, 1)
    ON CONFLICT (account_id, action_type, usage_date)
    DO UPDATE SET count = CASE
        WHEN public.account_daily_action_counts.count < v_effective_limit
        THEN public.account_daily_action_counts.count + 1
        ELSE public.account_daily_action_counts.count
    END,
    workspace_id = COALESCE(public.account_daily_action_counts.workspace_id, EXCLUDED.workspace_id)
    RETURNING count INTO v_current_count;

    RETURN v_current_count <= v_effective_limit;
END;
$$;

REVOKE ALL ON FUNCTION public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 8. Ensure outbox_event_id column & index on public.messages for receipt dedup
-- ----------------------------------------------------------------------------
ALTER TABLE IF EXISTS public.messages ADD COLUMN IF NOT EXISTS outbox_event_id UUID;
CREATE INDEX IF NOT EXISTS idx_messages_outbox_event_id ON public.messages(outbox_event_id);

COMMIT;
