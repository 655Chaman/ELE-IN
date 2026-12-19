import asyncio
import logging
from typing import Optional

logger = logging.getLogger(__name__)

async def purge_workspace_data(workspace_id: str, supabase_client) -> bool:
    """
    Purges all PII data for a given workspace in the correct dependency order.
    Complies with GDPR Article 17.
    """
    # 1. Create a deletion request record
    res = supabase_client.table('gdpr_deletion_requests').insert({
        'workspace_id': workspace_id,
        'status': 'in_progress'
    }).execute()
    request_id = res.data[0]['id']

    try:
        # 1.5 Abort any in-flight background processing jobs for this workspace
        try:
            supabase_client.table('processing_jobs').update({
                'status': 'failed',
                'error_msg': 'Workspace purged under GDPR Article 17'
            }).eq('workspace_id', workspace_id).eq('status', 'running').execute()
        except Exception as _pj_err:
            logger.debug(f"Non-fatal abort of in-flight processing jobs: {_pj_err}")

        # 2. Explicitly delete vector embeddings from knowledge_chunks first
        # (Though ON DELETE CASCADE might handle it, explicitly logging it is required)
        kc_res = supabase_client.table('knowledge_chunks').delete().eq('workspace_id', workspace_id).execute()

        # 2.2 Collect parent IDs for child tables that do NOT have a workspace_id column
        campaign_ids = []
        campaign_version_ids = []
        account_ids = []
        api_key_ids = []
        try:
            c_res = supabase_client.table('campaigns').select('id').eq('workspace_id', workspace_id).execute()
            campaign_ids = [r['id'] for r in (getattr(c_res, 'data', None) or []) if r.get('id')]
        except Exception as _cid_err:
            logger.debug(f"Non-fatal campaign_ids fetch: {_cid_err}")
        if campaign_ids:
            try:
                cv_res = supabase_client.table('campaign_versions').select('id').in_('campaign_id', campaign_ids).execute()
                campaign_version_ids = [r['id'] for r in (getattr(cv_res, 'data', None) or []) if r.get('id')]
            except Exception as _cv_err:
                logger.debug(f"Non-fatal campaign_version_ids fetch: {_cv_err}")
        try:
            a_res = supabase_client.table('accounts').select('id').eq('workspace_id', workspace_id).execute()
            account_ids = [r['id'] for r in (getattr(a_res, 'data', None) or []) if r.get('id')]
        except Exception as _aid_err:
            logger.debug(f"Non-fatal account_ids fetch: {_aid_err}")
        try:
            k_res = supabase_client.table('api_keys').select('id').eq('workspace_id', workspace_id).execute()
            api_key_ids = [r['id'] for r in (getattr(k_res, 'data', None) or []) if r.get('id')]
        except Exception as _kid_err:
            logger.debug(f"Non-fatal api_key_ids fetch: {_kid_err}")

        # 2.3 Delete child tables keyed by api_key_id or account_id (no workspace_id column)
        if api_key_ids:
            try:
                supabase_client.table('api_rate_limits_window').delete().in_('api_key_id', api_key_ids).execute()
            except Exception as _arl_err:
                logger.debug(f"Non-fatal purge skip on api_rate_limits_window: {_arl_err}")

        if account_ids:
            for acc_child in ('account_health_checks', 'account_reconnect_requests', 'account_tags', 'account_limit_overrides'):
                try:
                    supabase_client.table(acc_child).delete().in_('account_id', account_ids).execute()
                except Exception as _ac_err:
                    logger.debug(f"Non-fatal purge skip on {acc_child}: {_ac_err}")

        # 2.5 Delete all workspace_id-scoped child/PII tables in strict leaf-to-parent dependency order
        tables_to_purge = [
            # Leaf approvals, webhooks, API key logs, and events first
            'approval_queue', 'ai_reply_approvals', 'ai_generations',
            'webhook_deliveries', 'webhook_endpoints',
            'api_key_audit_logs', 'api_request_logs', 'api_keys',
            'inbound_webhook_buffer', 'crm_sync_dead_letter_queue',
            'esp_webhook_events', 'outbox_messages',
            'email_events', 'emails', 'email_sender_inboxes', 'warmup_mailboxes',
            # Knowledge & RAG children
            'knowledge_vectors', 'knowledge_assets', 'knowledge_synthesis',
            'knowledge_synthesis_drafts', 'knowledge_objections',
            'personas', 'objections', 'processing_jobs',
            # Lead enrichment, social signals, objections, events, and lists
            'lead_tags', 'lead_social_signals', 'lead_social_posts', 'lead_objections',
            'lead_prewarm_events', 'enrichment_results', 'voice_notes',
            'profile_activity_snapshots', 'social_signal_cache',
            'icp_feedback_events', 'icp_signal_weights',
            'omnichannel_cascade_logs', 'omnichannel_fallback_configs',
            'thought_leadership_posts', 'copy_variants', 'bandit_experiments',
            'trigger_events', 'event_attendees', 'harvested_events',
            'meeting_bookings', 'competitor_displacements',
            'suppression_list', 'workspace_domain_suppressions',
            'list_members', 'lead_lists',
            # Campaign execution & stats children (workspace_id-scoped)
            'campaign_events', 'campaign_roi_certificates', 'daily_campaign_stats',
            'daily_workspace_stats', 'daily_rollup_log',
            'campaign_lead_sender_locks', 'campaign_execution_states',
            'campaign_node_executions', 'campaign_enrollments',
            # Sender pods, accounts children, and proxies
            'sender_pod_audit_logs', 'sender_pod_accounts', 'sender_pods',
            'account_daily_action_counts', 'account_rate_limits',
            'account_connection_sessions',
            # Notifications, outbox, audit, billing, and workspace config
            'notifications', 'notification_preferences', 'outbox_events',
            'workspace_audit_logs', 'audit_log', 'encryption_audit_log', 'workspace_deks',
            'workspace_settings', 'workspace_integrations', 'workspace_api_keys',
            'workspace_ai_settings', 'workspace_auto_recharge_settings',
            'workspace_sending_defaults', 'workspace_usage', 'workspace_blueprints',
            'credit_ledger_audit', 'credit_deductions', 'invoices',
            'billing_transactions', 'checkout_sessions', 'subscriptions',
            'agency_client_access', 'templates', 'proxies',
            'workspace_invites', 'workspace_members',
        ]
        for table in tables_to_purge:
            try:
                supabase_client.table(table).delete().eq('workspace_id', workspace_id).execute()
            except Exception as _t_err:
                logger.debug(f"Non-fatal purge skip on {table}: {_t_err}")

        # 2.6 Delete campaign graph child tables (no workspace_id column) in leaf-to-parent order
        if campaign_version_ids:
            for cv_child in ('campaign_edges', 'campaign_nodes'):
                try:
                    supabase_client.table(cv_child).delete().in_('campaign_version_id', campaign_version_ids).execute()
                except Exception as _cvc_err:
                    logger.debug(f"Non-fatal purge skip on {cv_child}: {_cvc_err}")
        if campaign_ids:
            for c_child in ('campaign_accounts', 'campaign_versions'):
                try:
                    supabase_client.table(c_child).delete().in_('campaign_id', campaign_ids).execute()
                except Exception as _cc_err:
                    logger.debug(f"Non-fatal purge skip on {c_child}: {_cc_err}")

        # 2.7 Clean up agency cross-references keyed by client_workspace_id / from_workspace_id / master_workspace_id
        for tbl, col in (
            ('agency_credit_allocations', 'client_workspace_id'),
            ('agency_credit_allocations', 'from_workspace_id'),
            ('agency_billing_statements', 'client_workspace_id'),
        ):
            try:
                supabase_client.table(tbl).delete().eq(col, workspace_id).execute()
            except Exception as _ag_err:
                logger.debug(f"Non-fatal purge skip on {tbl}.{col}: {_ag_err}")
        try:
            supabase_client.table('agencies').update({'master_workspace_id': None}).eq('master_workspace_id', workspace_id).execute()
        except Exception as _ag_null_err:
            logger.debug(f"Non-fatal nulling of agencies.master_workspace_id: {_ag_null_err}")
        
        # 3. Delete from PII tables in child-first dependency order
        # Action Logs
        al_res = supabase_client.table('action_log').delete().eq('workspace_id', workspace_id).execute()
        
        # Messages
        msg_res = supabase_client.table('messages').delete().eq('workspace_id', workspace_id).execute()
        
        # Leads
        leads_res = supabase_client.table('leads').delete().eq('workspace_id', workspace_id).execute()
        
        # Campaigns
        camp_res = supabase_client.table('campaigns').delete().eq('workspace_id', workspace_id).execute()

        # Accounts (LinkedIn Data, Cookies)
        acc_res = supabase_client.table('accounts').delete().eq('workspace_id', workspace_id).execute()

        # 4. Finally, delete the workspace record itself
        # This will trigger the ON DELETE CASCADE for any remaining tables
        supabase_client.table('workspaces').delete().eq('id', workspace_id).execute()

        # 5. Mark as completed
        supabase_client.table('gdpr_deletion_requests').update({
            'status': 'completed'
        }).eq('id', request_id).execute()
        
        return True

    except Exception as e:
        # Mark as failed for retry cron
        logger.error(f"GDPR purge failure for workspace {workspace_id}: {e}")
        supabase_client.table('gdpr_deletion_requests').update({
            'status': 'failed',
            'error_log': str(e)
        }).eq('id', request_id).execute()
        return False
