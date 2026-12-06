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
