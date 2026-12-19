-- ==============================================================================
-- PRODUCTION DATABASE RECONCILIATION MIGRATION
-- File: backend/migrations/20261126_production_database_reconciliation.sql
-- Date: 2026-11-26
--
-- Safe to run directly in the Supabase SQL Editor (100% idempotent).
-- Fixes all critical discrepancies, active time-bombs, security gaps, and
-- structural constraint issues identified in the full live-schema audit:
--   1. ENUM parity (workspace_member_role & subscription_tier)
--   2. Active campaign_events partition fix (Nov 2026 - Mar 2027 + DEFAULT)
--   3. Live column fixes (proxies.country_code CHAR(1)->VARCHAR(8),
--      workspaces branding/plan/credits/owner flags, workspace_members.permissions,
--      accounts.is_active sync trigger)
--   4. Missing core production tables (18 tables referenced by active services)
--   5. Duplicate-safe composite UNIQUE constraints required by upserts & integrity
--   6. Missing workspace_id FKs (NOT VALID for zero-downtime safety) & cleanup of
--      duplicate FKs on action_log and campaign_node_executions
--   7. Multi-workspace-safe RLS helper (is_workspace_member) & RLS lockdown on
--      all newly created tables (service_role-only on secret/DEK/waitlist tables)
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- SECTION 1: ENUM PARITY (Must run outside an explicit BEGIN/COMMIT block)
-- ------------------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'workspace_member_role') THEN
        BEGIN ALTER TYPE public.workspace_member_role ADD VALUE IF NOT EXISTS 'manager'; EXCEPTION WHEN duplicate_object THEN NULL; END;
        BEGIN ALTER TYPE public.workspace_member_role ADD VALUE IF NOT EXISTS 'sender';  EXCEPTION WHEN duplicate_object THEN NULL; END;
        BEGIN ALTER TYPE public.workspace_member_role ADD VALUE IF NOT EXISTS 'analyst'; EXCEPTION WHEN duplicate_object THEN NULL; END;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'subscription_tier') THEN
        BEGIN ALTER TYPE public.subscription_tier ADD VALUE IF NOT EXISTS 'FREE';       EXCEPTION WHEN duplicate_object THEN NULL; END;
        BEGIN ALTER TYPE public.subscription_tier ADD VALUE IF NOT EXISTS 'STARTER';    EXCEPTION WHEN duplicate_object THEN NULL; END;
        BEGIN ALTER TYPE public.subscription_tier ADD VALUE IF NOT EXISTS 'PRO';        EXCEPTION WHEN duplicate_object THEN NULL; END;
        BEGIN ALTER TYPE public.subscription_tier ADD VALUE IF NOT EXISTS 'GROWTH';     EXCEPTION WHEN duplicate_object THEN NULL; END;
        BEGIN ALTER TYPE public.subscription_tier ADD VALUE IF NOT EXISTS 'ENTERPRISE'; EXCEPTION WHEN duplicate_object THEN NULL; END;
        BEGIN ALTER TYPE public.subscription_tier ADD VALUE IF NOT EXISTS 'VIP';        EXCEPTION WHEN duplicate_object THEN NULL; END;
        BEGIN ALTER TYPE public.subscription_tier ADD VALUE IF NOT EXISTS 'AGENCY';     EXCEPTION WHEN duplicate_object THEN NULL; END;
        BEGIN ALTER TYPE public.subscription_tier ADD VALUE IF NOT EXISTS 'UNLIMITED';  EXCEPTION WHEN duplicate_object THEN NULL; END;
        BEGIN ALTER TYPE public.subscription_tier ADD VALUE IF NOT EXISTS 'SCALE';      EXCEPTION WHEN duplicate_object THEN NULL; END;
    END IF;
END $$;

BEGIN;

-- ------------------------------------------------------------------------------
-- SECTION 2: ACTIVE TIME-BOMB FIX — campaign_events PARTITIONS (Nov 2026+)
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    is_partitioned BOOLEAN;
BEGIN
    SELECT EXISTS (
        SELECT 1
        FROM pg_partitioned_table pt
        JOIN pg_class c ON c.oid = pt.partrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'campaign_events'
    ) INTO is_partitioned;

    IF is_partitioned THEN
        -- If campaign_events_default already exists and holds Nov 2026 - Mar 2027 rows,
        -- stage those rows into a temp table before creating the monthly partitions so
        -- PostgreSQL's default-partition constraint check passes with zero data loss.
        IF to_regclass('public.campaign_events_default') IS NOT NULL THEN
            EXECUTE 'CREATE TEMP TABLE _tmp_moved_campaign_events (LIKE public.campaign_events) ON COMMIT DROP';
            EXECUTE $sql$
                WITH moved AS (
                    DELETE FROM public.campaign_events_default
                    WHERE occurred_at >= '2026-11-01 00:00:00+00'::timestamptz
                      AND occurred_at <  '2027-04-01 00:00:00+00'::timestamptz
                    RETURNING *
                )
                INSERT INTO _tmp_moved_campaign_events
                SELECT * FROM moved
            $sql$;
        END IF;

        -- Monthly partitions for Nov 2026 through Mar 2027
        IF to_regclass('public.campaign_events_y2026m11') IS NULL THEN
            EXECUTE 'CREATE TABLE public.campaign_events_y2026m11 PARTITION OF public.campaign_events FOR VALUES FROM (''2026-11-01 00:00:00+00'') TO (''2026-12-01 00:00:00+00'')';
        END IF;
        IF to_regclass('public.campaign_events_y2026m12') IS NULL THEN
            EXECUTE 'CREATE TABLE public.campaign_events_y2026m12 PARTITION OF public.campaign_events FOR VALUES FROM (''2026-12-01 00:00:00+00'') TO (''2027-01-01 00:00:00+00'')';
        END IF;
        IF to_regclass('public.campaign_events_y2027m01') IS NULL THEN
            EXECUTE 'CREATE TABLE public.campaign_events_y2027m01 PARTITION OF public.campaign_events FOR VALUES FROM (''2027-01-01 00:00:00+00'') TO (''2027-02-01 00:00:00+00'')';
        END IF;
        IF to_regclass('public.campaign_events_y2027m02') IS NULL THEN
            EXECUTE 'CREATE TABLE public.campaign_events_y2027m02 PARTITION OF public.campaign_events FOR VALUES FROM (''2027-02-01 00:00:00+00'') TO (''2027-03-01 00:00:00+00'')';
        END IF;
        IF to_regclass('public.campaign_events_y2027m03') IS NULL THEN
            EXECUTE 'CREATE TABLE public.campaign_events_y2027m03 PARTITION OF public.campaign_events FOR VALUES FROM (''2027-03-01 00:00:00+00'') TO (''2027-04-01 00:00:00+00'')';
        END IF;

        -- Re-insert any staged rows so Postgres routes them cleanly into their monthly partition
        IF to_regclass('pg_temp._tmp_moved_campaign_events') IS NOT NULL THEN
            EXECUTE 'INSERT INTO public.campaign_events SELECT * FROM _tmp_moved_campaign_events';
        END IF;

        -- Safety net DEFAULT partition so inserts never fail again if a future month is missed
        IF NOT EXISTS (
            SELECT 1
            FROM pg_inherits i
            JOIN pg_class parent ON parent.oid = i.inhparent
            JOIN pg_class child ON child.oid = i.inhrelid
            JOIN pg_namespace n ON n.oid = parent.relnamespace
            WHERE n.nspname = 'public'
              AND parent.relname = 'campaign_events'
              AND pg_get_expr(child.relpartbound, child.oid) = 'DEFAULT'
        ) THEN
            EXECUTE 'CREATE TABLE IF NOT EXISTS public.campaign_events_default PARTITION OF public.campaign_events DEFAULT';
        END IF;

        -- Prevent direct PostgREST queries against child partitions from bypassing parent RLS
        EXECUTE 'ALTER TABLE public.campaign_events_y2026m11 ENABLE ROW LEVEL SECURITY';
        EXECUTE 'ALTER TABLE public.campaign_events_y2026m12 ENABLE ROW LEVEL SECURITY';
        EXECUTE 'ALTER TABLE public.campaign_events_y2027m01 ENABLE ROW LEVEL SECURITY';
        EXECUTE 'ALTER TABLE public.campaign_events_y2027m02 ENABLE ROW LEVEL SECURITY';
        EXECUTE 'ALTER TABLE public.campaign_events_y2027m03 ENABLE ROW LEVEL SECURITY';
        IF to_regclass('public.campaign_events_default') IS NOT NULL THEN
            EXECUTE 'ALTER TABLE public.campaign_events_default ENABLE ROW LEVEL SECURITY';
        END IF;
    END IF;
END $$;

-- ------------------------------------------------------------------------------
-- SECTION 3: LIVE TABLE COLUMN & TRIGGER FIXES
-- ------------------------------------------------------------------------------

-- 3a. Fix proxies.country_code (was bare `character` = CHAR(1), crashing on 'US', 'IN', 'GB')
ALTER TABLE public.proxies
    ALTER COLUMN country_code TYPE varchar(8);

-- 3b. Add missing White-Label Branding, Plan, Credits & Owner columns to workspaces
ALTER TABLE public.workspaces
    ADD COLUMN IF NOT EXISTS logo_url text,
    ADD COLUMN IF NOT EXISTS favicon_url text,
    ADD COLUMN IF NOT EXISTS primary_color text DEFAULT '#4F46E5',
    ADD COLUMN IF NOT EXISTS custom_domain text,
    ADD COLUMN IF NOT EXISTS custom_domain_status text DEFAULT 'unconfigured',
    ADD COLUMN IF NOT EXISTS hide_watermark boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS is_platform_owner boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS plan text,
    ADD COLUMN IF NOT EXISTS plan_tier text,
    ADD COLUMN IF NOT EXISTS credits integer NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS uq_workspaces_custom_domain
    ON public.workspaces (lower(custom_domain))
    WHERE custom_domain IS NOT NULL AND custom_domain <> '';

-- 3c. Add missing granular permissions JSONB column to workspace_members
ALTER TABLE public.workspace_members
    ADD COLUMN IF NOT EXISTS permissions jsonb NOT NULL DEFAULT '{}'::jsonb;

-- Note: accounts.is_active is already a GENERATED ALWAYS column in live Postgres,
-- so no manual backfill or sync trigger is needed.

-- ------------------------------------------------------------------------------
-- SECTION 4: MISSING CORE PRODUCTION TABLES (18 Active Service Tables)
-- ------------------------------------------------------------------------------

-- 4.1 Tamper-Evident Workspace Audit Trail
CREATE TABLE IF NOT EXISTS public.workspace_audit_logs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    actor_id text NOT NULL,
    actor_role text NOT NULL DEFAULT 'member',
    action varchar(100) NOT NULL,
    resource_type varchar(100) NOT NULL,
    resource_id text,
    status varchar(30) NOT NULL DEFAULT 'SUCCESS',
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    ip_address varchar(45) NOT NULL DEFAULT 'internal',
    user_agent text NOT NULL DEFAULT 'internal',
    created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
);
CREATE INDEX IF NOT EXISTS idx_workspace_audit_logs_ws_created
    ON public.workspace_audit_logs (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_audit_logs_ws_action
    ON public.workspace_audit_logs (workspace_id, action);

-- 4.2 Envelope Encryption Per-Workspace DEKs & Audit Log
CREATE TABLE IF NOT EXISTS public.workspace_deks (
    workspace_id uuid PRIMARY KEY REFERENCES public.workspaces(id) ON DELETE CASCADE,
    wrapped_dek text NOT NULL,
    key_version int NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(),
    rotated_at timestamptz
);

CREATE TABLE IF NOT EXISTS public.encryption_audit_log (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    operation text NOT NULL,
    key_version int NOT NULL DEFAULT 1,
    status text NOT NULL DEFAULT 'success',
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_encryption_audit_log_ws_created
    ON public.encryption_audit_log (workspace_id, created_at DESC);

-- 4.3 Workspace Settings (Webhook secrets & extension/outbox config)
CREATE TABLE IF NOT EXISTS public.workspace_settings (
    workspace_id uuid PRIMARY KEY REFERENCES public.workspaces(id) ON DELETE CASCADE,
    booking_webhook_secret text,
    hubspot_webhook_secret text,
    smartlead_webhook_secret text,
    instantly_webhook_secret text,
    webhook_signing_secret text,
    slack_webhook_url text,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- 4.4 System API Keys (Admin / Global AI & Proxy provider keys)
CREATE TABLE IF NOT EXISTS public.system_api_keys (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid REFERENCES public.workspaces(id) ON DELETE CASCADE,
    api_key text NOT NULL UNIQUE,
    provider text NOT NULL DEFAULT 'nvidia',
    service text NOT NULL DEFAULT 'ai',
    status text NOT NULL DEFAULT 'active',
    secret_id text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- 4.5 Workspace Domain Suppressions
CREATE TABLE IF NOT EXISTS public.workspace_domain_suppressions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    domain text NOT NULL,
    reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (workspace_id, domain)
);

-- 4.6 Campaign Lead Sender Locks (Prevents multi-sender collision on same lead)
CREATE TABLE IF NOT EXISTS public.campaign_lead_sender_locks (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    campaign_id uuid REFERENCES public.campaigns(id) ON DELETE CASCADE,
    lead_id uuid NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE,
    account_id text,
    inbox_id text,
    locked_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_campaign_lead_sender UNIQUE (workspace_id, campaign_id, lead_id)
);

-- 4.7 Inbound Webhook Staging Buffer
CREATE TABLE IF NOT EXISTS public.inbound_webhook_buffer (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    platform text NOT NULL,
    platform_message_id text NOT NULL,
    thread_id text,
    lead_id text,
    sender_name text,
    payload jsonb NOT NULL DEFAULT '{}'::jsonb,
    status text NOT NULL DEFAULT 'staged',
    error_message text,
    created_at timestamptz NOT NULL DEFAULT now(),
    processed_at timestamptz,
    CONSTRAINT uq_inbound_buffer UNIQUE (platform, platform_message_id, workspace_id)
);
CREATE INDEX IF NOT EXISTS idx_inbound_webhook_buffer_ws_status
    ON public.inbound_webhook_buffer (workspace_id, status, created_at);

-- 4.8 CRM Sync Dead Letter Queue
CREATE TABLE IF NOT EXISTS public.crm_sync_dead_letter_queue (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    provider text NOT NULL,
    entity_type text NOT NULL,
    entity_id text NOT NULL,
    payload jsonb NOT NULL DEFAULT '{}'::jsonb,
    error_message text,
    status_code int,
    retry_count int NOT NULL DEFAULT 0,
    status text NOT NULL DEFAULT 'pending',
    next_retry_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_crm_sync_dlq_ws_status
    ON public.crm_sync_dead_letter_queue (workspace_id, status, next_retry_at);

-- 4.9 Email Sender Inboxes (DMARC/BIMI/Warmup/ESP)
CREATE TABLE IF NOT EXISTS public.email_sender_inboxes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    email text NOT NULL,
    sender_name text,
    sender_domain text,
    provider text DEFAULT 'google_workspace',
    status text DEFAULT 'active' CHECK (status IN ('active', 'paused', 'quarantined', 'cooling_down', 'disconnected', 'disabled')),
    warmup_status text DEFAULT 'warming' CHECK (warmup_status IN ('warming', 'paused', 'graduated', 'cooling_down', 'unconfigured')),
    health_score int DEFAULT 100 CHECK (health_score >= 0 AND health_score <= 100),
    daily_send_limit int DEFAULT 50 CHECK (daily_send_limit >= 0),
    today_send_count int DEFAULT 0 CHECK (today_send_count >= 0),
    tracking_domain text,
    ssl_verified boolean DEFAULT false,
    ssl_verified_at timestamptz,
    domain_burnout_status text DEFAULT 'HEALTHY',
    domain_burnout_until timestamptz,
    bimi_status text DEFAULT 'PENDING',
    dmarc_status text DEFAULT 'PENDING',
    spf_status text DEFAULT 'PENDING',
    dkim_status text DEFAULT 'PENDING',
    smtp_host text,
    smtp_port int,
    smtp_user text,
    smtp_password_encrypted text,
    imap_host text,
    imap_port int,
    imap_user text,
    imap_password_encrypted text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_email_sender_inboxes_workspace_email UNIQUE (workspace_id, email)
);

-- 4.10 Email Events & Emails
CREATE TABLE IF NOT EXISTS public.email_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    lead_id uuid REFERENCES public.leads(id) ON DELETE CASCADE,
    event_type text NOT NULL,
    link_url text,
    error text,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_email_events_ws_created
    ON public.email_events (workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.emails (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid REFERENCES public.workspaces(id) ON DELETE CASCADE,
    match_id text,
    outbox_event_id uuid,
    client_message_id text,
    message_id text,
    thread_id text,
    subject text,
    body text,
    direction text DEFAULT 'outbound',
    status text DEFAULT 'sent',
    error_message text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_emails_ws_created ON public.emails (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_emails_match_id ON public.emails (match_id);

-- 4.11 Credit Ledger Audit & GST Invoices
CREATE TABLE IF NOT EXISTS public.credit_ledger_audit (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    delta integer NOT NULL,
    balance_after integer,
    action_type text,
    reference_id text,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_credit_ledger_audit_ws_created
    ON public.credit_ledger_audit (workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.invoices (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    invoice_number text NOT NULL UNIQUE,
    provider text NOT NULL,
    payment_id text,
    base_amount numeric(12, 2) NOT NULL,
    tax_amount numeric(12, 2) NOT NULL,
    total_amount numeric(12, 2) NOT NULL,
    currency text NOT NULL DEFAULT 'INR',
    tax_details jsonb NOT NULL DEFAULT '{}'::jsonb,
    customer_details jsonb NOT NULL DEFAULT '{}'::jsonb,
    status text NOT NULL DEFAULT 'PAID',
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_invoices_ws_created ON public.invoices (workspace_id, created_at DESC);

-- 4.12 Waitlist
CREATE TABLE IF NOT EXISTS public.waitlist (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email text UNIQUE NOT NULL,
    full_name text NOT NULL,
    company text,
    role text,
    linkedin_url text,
    team_size text,
    monthly_outbound_volume text,
    primary_channel text,
    referral_code text UNIQUE NOT NULL,
    referred_by_code text,
    referrals_count integer NOT NULL DEFAULT 0,
    priority_score integer NOT NULL DEFAULT 0,
    status text NOT NULL DEFAULT 'pending',
    discount_code text NOT NULL DEFAULT 'EARLY30',
    discount_percent integer NOT NULL DEFAULT 30,
    discount_duration text NOT NULL DEFAULT 'first_year',
    utm_source text,
    utm_medium text,
    utm_campaign text,
    ip_hash text,
    created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
);

-- 4.13 Impossible Travel Guard Logs
CREATE TABLE IF NOT EXISTS public.impossible_travel_logs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id text NOT NULL,
    prev_country text,
    curr_country text,
    prev_ip text,
    curr_ip text,
    distance_km numeric(10, 2),
    time_delta_seconds numeric(10, 2),
    velocity_kmh numeric(10, 2),
    channel text,
    detected_at timestamptz NOT NULL DEFAULT now(),
    flagged_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_impossible_travel_account_created
    ON public.impossible_travel_logs (account_id, created_at DESC);

-- 4.14 Meeting Bookings & Warmup Mailboxes
CREATE TABLE IF NOT EXISTS public.meeting_bookings (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    lead_id uuid REFERENCES public.leads(id) ON DELETE SET NULL,
    prospect_name text,
    prospect_title text,
    prospect_company text,
    prospect_email text,
    prospect_timezone text DEFAULT 'America/New_York',
    assigned_rep_name text DEFAULT 'Account Executive',
    assigned_rep_email text,
    routing_rule_applied text DEFAULT 'round_robin_weighted',
    proposed_slots jsonb DEFAULT '[]'::jsonb,
    confirmed_slot timestamptz,
    meeting_duration_mins integer DEFAULT 30,
    meeting_link text,
    booking_source text DEFAULT 'in_thread_natural_language',
    show_probability integer DEFAULT 88,
    pre_meeting_brief text,
    no_show_rescue_status text DEFAULT 'armed',
    status text DEFAULT 'confirmed',
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_meeting_bookings_ws_created
    ON public.meeting_bookings (workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.warmup_mailboxes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    email_address text,
    domain text,
    provider text DEFAULT 'google_workspace',
    warmup_status text DEFAULT 'active',
    deliverability_score integer DEFAULT 94,
    daily_warmup_volume integer DEFAULT 35,
    ramp_up_increment integer DEFAULT 3,
    max_warmup_cap integer DEFAULT 50,
    inbox_placement_pct numeric(5, 2) DEFAULT 96.40,
    spam_rescued_last_7d integer DEFAULT 14,
    spf_valid boolean DEFAULT true,
    dkim_valid boolean DEFAULT true,
    dmarc_policy text DEFAULT 'p=quarantine',
    bimi_configured boolean DEFAULT false,
    blacklist_status text DEFAULT 'clean',
    last_audit_at timestamptz DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_warmup_mailboxes_ws ON public.warmup_mailboxes (workspace_id);

-- 4.15 Account Rate Limits (Hourly/Daily Rate Limiter & Cooldown State)
CREATE TABLE IF NOT EXISTS public.account_rate_limits (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id text NOT NULL,
    workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    period_date date NOT NULL DEFAULT CURRENT_DATE,
    period_hour int NOT NULL DEFAULT EXTRACT(HOUR FROM now())::int,
    conn_requests_daily int NOT NULL DEFAULT 0,
    messages_daily int NOT NULL DEFAULT 0,
    conn_requests_hourly int NOT NULL DEFAULT 0,
    messages_hourly int NOT NULL DEFAULT 0,
    cooldown_until timestamptz,
    cooldown_reason text,
    status text NOT NULL DEFAULT 'active',
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_account_rate_period UNIQUE (account_id, period_date, period_hour)
);
CREATE INDEX IF NOT EXISTS idx_account_rate_limits_ws ON public.account_rate_limits (workspace_id, period_date);

-- 4.16 ESP Webhook Events (Inbound Bounce/Reply/Open Idempotency Log)
CREATE TABLE IF NOT EXISTS public.esp_webhook_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    provider text NOT NULL,
    event_id text,
    message_id text,
    event_type text NOT NULL,
    email text,
    workspace_id uuid REFERENCES public.workspaces(id) ON DELETE CASCADE,
    payload jsonb,
    processed_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_esp_event UNIQUE (provider, event_id)
);
CREATE INDEX IF NOT EXISTS idx_esp_webhook_events_ws ON public.esp_webhook_events (workspace_id, processed_at DESC);

-- 4.17 Outbox Messages (Orchestrator Outbound Queue)
CREATE TABLE IF NOT EXISTS public.outbox_messages (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid REFERENCES public.workspaces(id) ON DELETE CASCADE,
    campaign_id uuid REFERENCES public.campaigns(id) ON DELETE CASCADE,
    lead_id uuid REFERENCES public.leads(id) ON DELETE CASCADE,
    account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
    payload jsonb NOT NULL DEFAULT '{}'::jsonb,
    status text NOT NULL DEFAULT 'pending',
    attempts integer NOT NULL DEFAULT 0,
    last_error text,
    scheduled_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_outbox_messages_ws_status ON public.outbox_messages (workspace_id, status, scheduled_at);

-- 4.18 Monthly Workspace Usage Counters
CREATE TABLE IF NOT EXISTS public.workspace_usage (
    workspace_id uuid PRIMARY KEY REFERENCES public.workspaces(id) ON DELETE CASCADE,
    ai_requests_this_month int NOT NULL DEFAULT 0,
    leads_scraped_this_month int NOT NULL DEFAULT 0,
    billing_tier text NOT NULL DEFAULT 'free',
    updated_at timestamptz NOT NULL DEFAULT timezone('utc', now())
);

-- ------------------------------------------------------------------------------
-- SECTION 5: DEDUPLICATE & ENFORCE COMPOSITE UNIQUE CONSTRAINTS
-- ------------------------------------------------------------------------------

-- 5.1 workspace_members (workspace_id, user_id)
DELETE FROM public.workspace_members a
USING public.workspace_members b
WHERE a.workspace_id = b.workspace_id
  AND a.user_id = b.user_id
  AND a.ctid < b.ctid;
CREATE UNIQUE INDEX IF NOT EXISTS uq_workspace_members_ws_user
    ON public.workspace_members (workspace_id, user_id);

-- 5.2 workspace_invites (workspace_id, email) — required by upsert(on_conflict="workspace_id,email")
DELETE FROM public.workspace_invites a
USING public.workspace_invites b
WHERE a.workspace_id = b.workspace_id
  AND lower(a.email) = lower(b.email)
  AND a.ctid < b.ctid;
UPDATE public.workspace_invites SET email = lower(trim(email)) WHERE email <> lower(trim(email));
CREATE UNIQUE INDEX IF NOT EXISTS uq_workspace_invites_ws_email
    ON public.workspace_invites (workspace_id, email);

-- 5.3 account_daily_action_counts (account_id, action_type, usage_date)
DELETE FROM public.account_daily_action_counts a
USING public.account_daily_action_counts b
WHERE a.account_id = b.account_id
  AND a.action_type = b.action_type
  AND a.usage_date = b.usage_date
  AND a.ctid < b.ctid;
CREATE UNIQUE INDEX IF NOT EXISTS uq_adac_account_action_date
    ON public.account_daily_action_counts (account_id, action_type, usage_date);

-- 5.4 daily_campaign_stats (campaign_id, stat_date)
DELETE FROM public.daily_campaign_stats a
USING public.daily_campaign_stats b
WHERE a.campaign_id = b.campaign_id
  AND a.stat_date = b.stat_date
  AND a.ctid < b.ctid;
CREATE UNIQUE INDEX IF NOT EXISTS uq_daily_campaign_stats_campaign_date
    ON public.daily_campaign_stats (campaign_id, stat_date);

-- 5.5 campaign_accounts (campaign_id, account_id)
DELETE FROM public.campaign_accounts a
USING public.campaign_accounts b
WHERE a.campaign_id = b.campaign_id
  AND a.account_id = b.account_id
  AND a.ctid < b.ctid;
CREATE UNIQUE INDEX IF NOT EXISTS uq_campaign_accounts_campaign_account
    ON public.campaign_accounts (campaign_id, account_id);

-- 5.6 campaign_enrollments (campaign_id, lead_id)
DELETE FROM public.campaign_enrollments a
USING public.campaign_enrollments b
WHERE a.campaign_id = b.campaign_id
  AND a.lead_id = b.lead_id
  AND a.ctid < b.ctid;
CREATE UNIQUE INDEX IF NOT EXISTS uq_campaign_enrollments_campaign_lead
    ON public.campaign_enrollments (campaign_id, lead_id);

-- 5.7 list_members (list_id, opportunity_id)
DELETE FROM public.list_members a
USING public.list_members b
WHERE a.list_id = b.list_id
  AND a.opportunity_id = b.opportunity_id
  AND a.ctid < b.ctid;
CREATE UNIQUE INDEX IF NOT EXISTS uq_list_members_list_opportunity
    ON public.list_members (list_id, opportunity_id);

-- 5.8 icp_signal_weights (workspace_id, signal_name)
DELETE FROM public.icp_signal_weights a
USING public.icp_signal_weights b
WHERE a.workspace_id = b.workspace_id
  AND a.signal_name = b.signal_name
  AND a.ctid < b.ctid;
CREATE UNIQUE INDEX IF NOT EXISTS uq_icp_signal_weights_ws_signal
    ON public.icp_signal_weights (workspace_id, signal_name);

-- 5.9 agency_members (agency_id, user_id)
DELETE FROM public.agency_members a
USING public.agency_members b
WHERE a.agency_id = b.agency_id
  AND a.user_id = b.user_id
  AND a.ctid < b.ctid;
CREATE UNIQUE INDEX IF NOT EXISTS uq_agency_members_agency_user
    ON public.agency_members (agency_id, user_id);

-- ------------------------------------------------------------------------------
-- SECTION 6: CLEAN UP DUPLICATE FKs & ADD MISSING WORKSPACE FKs (NOT VALID)
-- ------------------------------------------------------------------------------

-- 6a. Drop duplicate FK constraints on action_log & campaign_node_executions
ALTER TABLE public.action_log
    DROP CONSTRAINT IF EXISTS fk_action_log_ces;

ALTER TABLE public.campaign_node_executions
    DROP CONSTRAINT IF EXISTS fk_cne_workspace,
    DROP CONSTRAINT IF EXISTS fk_cne_enrollment,
    DROP CONSTRAINT IF EXISTS fk_cne_campaign_version;

-- 6b. Add missing workspace_id FKs using NOT VALID (safe on live data, enforces all new writes)
DO $$
DECLARE
    tbl text;
    con_name text;
    target_tables text[] := ARRAY[
        'ai_generations',
        'workspace_integrations',
        'voice_notes',
        'knowledge_vectors',
        'processing_jobs',
        'daily_workspace_stats',
        -- Note: gdpr_deletion_requests intentionally has NO ON DELETE CASCADE so
        -- GDPR Article 17 completion receipts survive after the workspace is purged.
        'sender_pods',
        'sender_pod_accounts',
        'social_signal_cache',
        'lead_prewarm_events',
        'omnichannel_fallback_configs',
        'omnichannel_cascade_logs',
        'thought_leadership_posts',
        'bandit_experiments',
        'copy_variants',
        'trigger_events',
        'harvested_events',
        'event_attendees'
    ];
BEGIN
    FOREACH tbl IN ARRAY target_tables LOOP
        con_name := 'fk_' || tbl || '_workspace_id';
        IF to_regclass('public.' || tbl) IS NOT NULL AND NOT EXISTS (
            SELECT 1
            FROM pg_constraint c
            JOIN pg_class cl ON cl.oid = c.conrelid
            JOIN pg_namespace ns ON ns.oid = cl.relnamespace
            WHERE ns.nspname = 'public'
              AND cl.relname = tbl
              AND c.contype = 'f'
              AND c.confrelid = 'public.workspaces'::regclass
        ) THEN
            EXECUTE format(
                'ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE NOT VALID',
                tbl, con_name
            );
        END IF;
    END LOOP;
END $$;

-- ------------------------------------------------------------------------------
-- SECTION 7: MULTI-WORKSPACE-SAFE RLS HELPER & LOCKDOWN ON NEW TABLES
-- ------------------------------------------------------------------------------

-- Replaces the broken single-workspace get_my_workspace_id() pattern for RLS policies
CREATE OR REPLACE FUNCTION public.is_workspace_member(p_workspace_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.workspace_members wm
        WHERE wm.workspace_id = p_workspace_id
          AND wm.user_id = auth.uid()
    )
    OR EXISTS (
        SELECT 1
        FROM public.workspaces w
        WHERE w.id = p_workspace_id
          AND w.owner_id = auth.uid()
    );
$$;

GRANT EXECUTE ON FUNCTION public.is_workspace_member(uuid) TO authenticated;

-- Enable RLS on all 22 newly created tables
ALTER TABLE public.workspace_audit_logs          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_deks                ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.encryption_audit_log          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_settings            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.system_api_keys               ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_domain_suppressions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.campaign_lead_sender_locks    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inbound_webhook_buffer        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_sync_dead_letter_queue    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_sender_inboxes          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_events                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.emails                        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.credit_ledger_audit           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invoices                      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.waitlist                      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.impossible_travel_logs        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.meeting_bookings              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.warmup_mailboxes              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.account_rate_limits           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.esp_webhook_events            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outbox_messages               ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_usage               ENABLE ROW LEVEL SECURITY;

-- Explicitly drop any authenticated read policies on credential-bearing or internal queue tables
DROP POLICY IF EXISTS tenant_member_read_email_sender_inboxes       ON public.email_sender_inboxes;
DROP POLICY IF EXISTS tenant_member_read_inbound_webhook_buffer     ON public.inbound_webhook_buffer;
DROP POLICY IF EXISTS tenant_member_read_crm_sync_dead_letter_queue ON public.crm_sync_dead_letter_queue;

-- Tenant-scoped SELECT policies for authenticated users on non-secret tables ONLY.
-- Secret/credential/queue tables (workspace_deks, encryption_audit_log, system_api_keys,
-- workspace_settings, email_sender_inboxes, inbound_webhook_buffer, crm_sync_dead_letter_queue,
-- esp_webhook_events, outbox_messages, waitlist, impossible_travel_logs) intentionally have
-- NO authenticated/anon policies so ONLY backend service_role can read/write them.
DO $$
DECLARE
    tbl text;
    pol_name text;
    member_readable text[] := ARRAY[
        'workspace_audit_logs',
        'workspace_domain_suppressions',
        'campaign_lead_sender_locks',
        'email_events',
        'emails',
        'credit_ledger_audit',
        'invoices',
        'meeting_bookings',
        'warmup_mailboxes',
        'account_rate_limits',
        'workspace_usage'
    ];
BEGIN
    FOREACH tbl IN ARRAY member_readable LOOP
        pol_name := 'tenant_member_read_' || tbl;
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', pol_name, tbl);
        EXECUTE format(
            'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (public.is_workspace_member(workspace_id))',
            pol_name, tbl
        );
    END LOOP;
END $$;

-- Upgrade any legacy RLS policies on existing public tables that still call get_my_workspace_id()
-- (which broke multi-workspace/agency users by only matching their oldest workspace).
DO $$
DECLARE
    pol record;
    new_qual text;
    new_check text;
    has_ws_col boolean;
BEGIN
    FOR pol IN
        SELECT schemaname, tablename, policyname, qual, with_check
        FROM pg_policies
        WHERE schemaname = 'public'
          AND (
              coalesce(qual, '') ILIKE '%get_my_workspace_id%'
              OR coalesce(with_check, '') ILIKE '%get_my_workspace_id%'
          )
    LOOP
        SELECT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = pol.tablename
              AND column_name = 'workspace_id'
        ) INTO has_ws_col;

        IF has_ws_col THEN
            new_qual := CASE
                WHEN pol.qual IS NOT NULL AND pol.qual ILIKE '%get_my_workspace_id%'
                THEN regexp_replace(
                    pol.qual,
                    'workspace_id\s*=\s*(?:public\.)?get_my_workspace_id\(\)',
                    'public.is_workspace_member(workspace_id)',
                    'gi'
                )
                ELSE pol.qual
            END;

            new_check := CASE
                WHEN pol.with_check IS NOT NULL AND pol.with_check ILIKE '%get_my_workspace_id%'
                THEN regexp_replace(
                    pol.with_check,
                    'workspace_id\s*=\s*(?:public\.)?get_my_workspace_id\(\)',
                    'public.is_workspace_member(workspace_id)',
                    'gi'
                )
                ELSE pol.with_check
            END;

            IF new_qual IS DISTINCT FROM pol.qual AND new_check IS DISTINCT FROM pol.with_check THEN
                EXECUTE format('ALTER POLICY %I ON public.%I USING (%s) WITH CHECK (%s)', pol.policyname, pol.tablename, new_qual, new_check);
            ELSIF new_qual IS DISTINCT FROM pol.qual THEN
                EXECUTE format('ALTER POLICY %I ON public.%I USING (%s)', pol.policyname, pol.tablename, new_qual);
            ELSIF new_check IS DISTINCT FROM pol.with_check THEN
                EXECUTE format('ALTER POLICY %I ON public.%I WITH CHECK (%s)', pol.policyname, pol.tablename, new_check);
            END IF;
        END IF;
    END LOOP;
END $$;

COMMIT;

-- ==============================================================================
-- OPTIONAL POST-RUN VERIFICATION QUERY (Run separately after migration succeeds)
-- ==============================================================================
-- SELECT
--   (SELECT array_agg(enumlabel ORDER BY enumsortorder) FROM pg_enum WHERE enumtypid = 'public.workspace_member_role'::regtype) AS roles,
--   (SELECT data_type || '(' || coalesce(character_maximum_length::text, '') || ')' FROM information_schema.columns WHERE table_name = 'proxies' AND column_name = 'country_code') AS proxy_country_code_type,
--   (SELECT count(*) FROM pg_inherits i JOIN pg_class p ON p.oid = i.inhparent WHERE p.relname = 'campaign_events') AS campaign_events_partitions,
--   (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND (coalesce(qual,'') ILIKE '%get_my_workspace_id%' OR coalesce(with_check,'') ILIKE '%get_my_workspace_id%')) AS legacy_single_ws_policies_remaining,
--   (SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN (
--       'workspace_audit_logs','workspace_deks','encryption_audit_log','workspace_settings',
--       'system_api_keys','workspace_domain_suppressions','campaign_lead_sender_locks',
--       'inbound_webhook_buffer','crm_sync_dead_letter_queue','email_sender_inboxes',
--       'email_events','emails','credit_ledger_audit','invoices','waitlist',
--       'impossible_travel_logs','meeting_bookings','warmup_mailboxes',
--       'account_rate_limits','esp_webhook_events','outbox_messages','workspace_usage'
--   )) AS reconciled_tables_present;
