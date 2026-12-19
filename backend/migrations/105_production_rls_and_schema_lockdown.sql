-- ============================================================================
-- Migration 105: Production Readiness RLS Lockdown & Missing Table Reconciliation
-- Idempotent migration generated from full codebase production audit.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- PART 1: Create operational tables referenced by production backend services
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.workspace_settings (
    workspace_id uuid PRIMARY KEY REFERENCES public.workspaces(id) ON DELETE CASCADE,
    booking_webhook_secret text,
    hubspot_webhook_secret text,
    smartlead_webhook_secret text,
    instantly_webhook_secret text,
    webhook_signing_secret text,
    slack_webhook_url text,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now()
);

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
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_emails_workspace_id ON public.emails(workspace_id);
CREATE INDEX IF NOT EXISTS idx_emails_match_id ON public.emails(match_id);
CREATE INDEX IF NOT EXISTS idx_emails_outbox_event_id ON public.emails(outbox_event_id);

CREATE TABLE IF NOT EXISTS public.outbox_messages (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid REFERENCES public.workspaces(id) ON DELETE CASCADE,
    campaign_id uuid,
    lead_id uuid,
    account_id uuid,
    payload jsonb DEFAULT '{}'::jsonb,
    status text DEFAULT 'pending',
    attempts integer DEFAULT 0,
    last_error text,
    scheduled_at timestamptz DEFAULT now(),
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_outbox_messages_status_sched ON public.outbox_messages(status, scheduled_at);

CREATE TABLE IF NOT EXISTS public.workspace_domain_suppressions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    domain text NOT NULL,
    reason text,
    created_at timestamptz DEFAULT now(),
    UNIQUE(workspace_id, domain)
);
CREATE INDEX IF NOT EXISTS idx_ws_domain_suppressions_ws ON public.workspace_domain_suppressions(workspace_id);

CREATE TABLE IF NOT EXISTS public.credit_ledger_audit (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    delta integer NOT NULL,
    balance_after integer,
    action_type text,
    reference_id text,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_credit_ledger_audit_ws ON public.credit_ledger_audit(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.agency_whitelabel (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    agency_id uuid NOT NULL REFERENCES public.agencies(id) ON DELETE CASCADE,
    custom_domain text,
    brand_name text,
    logo_url text,
    primary_color text,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now(),
    UNIQUE(agency_id)
);

CREATE TABLE IF NOT EXISTS public.displacement_runs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    lead_id uuid,
    competitor_name text,
    status text DEFAULT 'pending',
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_displacement_runs_ws ON public.displacement_runs(workspace_id);

CREATE TABLE IF NOT EXISTS public.crm_deals (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    external_deal_id text,
    provider text DEFAULT 'hubspot',
    deal_name text,
    stage text,
    amount numeric DEFAULT 0,
    currency text DEFAULT 'USD',
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now(),
    UNIQUE(workspace_id, provider, external_deal_id)
);
CREATE INDEX IF NOT EXISTS idx_crm_deals_ws ON public.crm_deals(workspace_id);

CREATE TABLE IF NOT EXISTS public.copies (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid REFERENCES public.workspaces(id) ON DELETE CASCADE,
    lead_id uuid,
    subject text,
    body text,
    status text DEFAULT 'draft',
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_copies_ws ON public.copies(workspace_id);

-- ----------------------------------------------------------------------------
-- PART 2: Enable Row Level Security (RLS) on ALL unprotected public tables
-- ----------------------------------------------------------------------------

DO $$
DECLARE
    tbl text;
    target_tables text[] := ARRAY[
        'account_daily_action_counts', 'account_limit_overrides', 'action_type_limits',
        'admin_grants', 'agencies', 'agency_client_access', 'agency_members',
        'agency_whitelabel', 'api_keys', 'audit_log', 'bandit_experiments',
        'copy_variants', 'credit_ledger_audit', 'daily_campaign_stats', 'emails',
        'event_attendees', 'harvested_events', 'knowledge_assets', 'knowledge_synthesis',
        'lead_objections', 'lead_prewarm_events', 'lead_states', 'list_members',
        'messages', 'multimodal_assets', 'notification_preferences', 'objections',
        'omnichannel_cascade_logs', 'omnichannel_fallback_configs', 'outbox_messages',
        'personas', 'processing_jobs', 'subscriptions', 'templates',
        'thought_leadership_posts', 'trigger_events', 'user_profiles',
        'workspace_domain_suppressions', 'workspace_invites', 'workspace_members',
        'workspace_sending_defaults', 'workspace_settings', 'workspace_usage', 'workspaces'
    ];
BEGIN
    FOREACH tbl IN ARRAY target_tables LOOP
        IF EXISTS (
            SELECT 1 FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = tbl
        ) THEN
            EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
        END IF;
    END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- PART 3: Replace overly permissive USING (true) policies with tenant isolation
-- ----------------------------------------------------------------------------

DO $$
DECLARE
    rec record;
    has_ws_col boolean;
BEGIN
    FOR rec IN
        SELECT * FROM (VALUES
            ('workspace_auto_recharge_settings', 'workspace_auto_recharge_settings_isolation'),
            ('agency_credit_allocations', 'agency_credit_allocations_isolation'),
            ('sender_pod_audit_logs', 'sender_pod_audit_isolation'),
            ('agency_billing_statements', 'agency_billing_statements_isolation'),
            ('lead_social_posts', 'lead_social_posts_isolation'),
            ('lead_social_signals', 'lead_social_signals_isolation'),
            ('icp_feedback_events', 'icp_feedback_events_isolation'),
            ('lead_objections', 'lead_objections_isolation'),
            ('lead_prewarm_events', 'lead_prewarm_events_isolation'),
            ('omnichannel_fallback_configs', 'omnichannel_fallback_configs_isolation'),
            ('omnichannel_cascade_logs', 'omnichannel_cascade_logs_isolation'),
            ('thought_leadership_posts', 'thought_leadership_posts_isolation'),
            ('bandit_experiments', 'bandit_experiments_ws_policy'),
            ('copy_variants', 'copy_variants_ws_policy'),
            ('trigger_events', 'trigger_events_ws_policy'),
            ('harvested_events', 'harvested_events_ws_policy'),
            ('event_attendees', 'event_attendees_ws_policy'),
            ('multimodal_assets', 'multimodal_assets_ws_policy')
        ) AS t(tbl_name, pol_name)
    LOOP
        IF EXISTS (
            SELECT 1 FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = rec.tbl_name
        ) THEN
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', rec.pol_name, rec.tbl_name);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', rec.tbl_name || '_service_role', rec.tbl_name);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', rec.tbl_name || '_tenant_member', rec.tbl_name);

            -- Service role full access
            EXECUTE format(
                'CREATE POLICY %I ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true);',
                rec.tbl_name || '_service_role', rec.tbl_name
            );

            -- Authenticated tenant isolation if table has workspace_id column
            SELECT EXISTS (
                SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = rec.tbl_name AND column_name = 'workspace_id'
            ) INTO has_ws_col;

            IF has_ws_col THEN
                EXECUTE format(
                    'CREATE POLICY %I ON public.%I FOR ALL TO authenticated USING (workspace_id IN (SELECT workspace_id FROM public.workspace_members WHERE user_id = auth.uid())) WITH CHECK (workspace_id IN (SELECT workspace_id FROM public.workspace_members WHERE user_id = auth.uid()));',
                    rec.tbl_name || '_tenant_member', rec.tbl_name
                );
            END IF;
        END IF;
    END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- PART 4: Add strict tenant policies for newly created & core sensitive tables
-- ----------------------------------------------------------------------------

DO $$
DECLARE
    tbl text;
    ws_tables text[] := ARRAY[
        'workspace_settings', 'emails', 'outbox_messages',
        'workspace_domain_suppressions', 'credit_ledger_audit',
        'api_keys', 'audit_log', 'messages', 'knowledge_assets',
        'knowledge_synthesis', 'personas', 'subscriptions', 'templates',
        'processing_jobs', 'workspace_invites', 'workspace_sending_defaults'
    ];
BEGIN
    FOREACH tbl IN ARRAY ws_tables LOOP
        IF EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = tbl AND column_name = 'workspace_id'
        ) THEN
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', tbl || '_service_role_all', tbl);
            EXECUTE format(
                'CREATE POLICY %I ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true);',
                tbl || '_service_role_all', tbl
            );
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', tbl || '_member_access', tbl);
            EXECUTE format(
                'CREATE POLICY %I ON public.%I FOR ALL TO authenticated USING (workspace_id IN (SELECT workspace_id FROM public.workspace_members WHERE user_id = auth.uid())) WITH CHECK (workspace_id IN (SELECT workspace_id FROM public.workspace_members WHERE user_id = auth.uid()));',
                tbl || '_member_access', tbl
            );
        END IF;
    END LOOP;
END $$;
