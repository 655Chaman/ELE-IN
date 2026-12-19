-- Migration 135: Close fail-open RLS policy on campaign_lead_sender_locks
-- Replaces OR current_setting('app.current_workspace_id', true) IS NULL with strict fail-closed matching.

ALTER TABLE IF EXISTS public.campaign_lead_sender_locks ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS campaign_lead_sender_locks_workspace_isolation ON public.campaign_lead_sender_locks;

CREATE POLICY campaign_lead_sender_locks_workspace_isolation ON public.campaign_lead_sender_locks
    FOR ALL
    USING (workspace_id::text = NULLIF(current_setting('app.current_workspace_id', true), ''));
