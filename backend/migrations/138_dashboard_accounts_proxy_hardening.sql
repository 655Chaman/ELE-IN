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
