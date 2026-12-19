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
