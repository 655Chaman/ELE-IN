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
