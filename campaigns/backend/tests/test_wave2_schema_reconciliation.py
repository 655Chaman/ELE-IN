"""
Wave 2 Schema & Migration Reconciliation Test Suite.
Paranoia Framework: Layer 0 (Foundational), Layer 1 (Environmental), Layer 2 (Human & Multi-Tenant Security).

Verifies:
1. Migration runner (apply_migrations.py) sequencing, omitted files, and environment configuration.
2. Migration linter & pre-flight checker (verify_migrations.py) checks for insecure policies and window locking.
3. Canonical reconciliation migration (134_wave2_canonical_reconciliation.sql):
   - Partition split-brain elimination & default partition creation.
   - Elimination of RPC overloads and installation of canonical signatures.
   - Strict service_role lockouts on queues and distributed locks.
   - Comprehensive multi-tenant RLS lockdown, agency access, and elimination of FOR ALL USING (true).
   - Type-safe RLS policies preventing PostgreSQL 42883 (TEXT = UUID) errors.
   - Schema column reconciliation across all live campaign models.
"""

import os
import re
from pathlib import Path
import pytest

from backend.scripts.apply_migrations import ORDERED_MIGRATIONS, MIGRATIONS_DIR
from backend.scripts.verify_migrations import (
    check_permissive_policies,
    check_unguarded_window_locking,
    verify_master_migration,
    verify_master_coverage,
    verify_all_batch_migrations,
)

REPO_ROOT = Path(__file__).resolve().parent.parent.parent.parent
MIGRATIONS_PATH = REPO_ROOT / "backend" / "migrations"
MIGRATION_134_PATH = MIGRATIONS_PATH / "134_wave2_canonical_reconciliation.sql"


# ==============================================================================
# LAYER 0: FOUNDATIONAL MIGRATION RUNNER & SEQUENCING TESTS
# ==============================================================================

class TestLayer0MigrationRunnerAndEnvironment:
    """Foundational verification that migration runners and config are coherent."""

    def test_migrations_dir_is_repo_relative(self):
        """MIGRATIONS_DIR must be dynamically computed relative to the repo, not hardcoded."""
        assert Path(MIGRATIONS_DIR).exists(), f"MIGRATIONS_DIR does not exist: {MIGRATIONS_DIR}"
        expected = (REPO_ROOT / "backend" / "migrations").resolve()
        assert Path(MIGRATIONS_DIR).resolve() == expected, (
            f"MIGRATIONS_DIR ({MIGRATIONS_DIR}) does not resolve to expected repo path ({expected})"
        )
        assert Path(MIGRATIONS_DIR).name == "migrations"

    def test_database_url_documented_in_env_example(self):
        """backend/.env.example must document DATABASE_URL for administrative direct connections."""
        env_example_path = REPO_ROOT / "backend" / ".env.example"
        assert env_example_path.exists(), "backend/.env.example must exist"
        content = env_example_path.read_text(encoding="utf-8")
        assert "DATABASE_URL=" in content, "DATABASE_URL must be documented in backend/.env.example"
        assert "postgresql://" in content, "DATABASE_URL example must use postgresql connection format"

    def test_ordered_migrations_includes_omitted_migrations(self):
        """ORDERED_MIGRATIONS must include previously omitted migrations in their correct order."""
        expected_additions = [
            "002_missing_columns.sql",
            "105_production_rls_and_schema_lockdown.sql",
            "119_tier_parity_indexes_and_atomic_quotas.sql",
            "121_fix_dequeue_window_locking.sql",
            "20261110_create_waitlist.sql",
            "999_fix_get_account_action_limit_and_partitions.sql",
            "134_wave2_canonical_reconciliation.sql",
        ]
        for migration in expected_additions:
            assert migration in ORDERED_MIGRATIONS, f"Missing required migration in ORDERED_MIGRATIONS: {migration}"

    def test_ordered_migrations_excludes_reverting_and_stale_scripts(self):
        """ORDERED_MIGRATIONS must not run 999_master_pending_sync.sql or raw RPC files that revert security."""
        forbidden_scripts = [
            "999_master_pending_sync.sql",
            "rpc_claim_jobs.sql",
            "rpc_decrement_count.sql",
        ]
        for script in forbidden_scripts:
            assert script not in ORDERED_MIGRATIONS, f"Stale/reverting script must not be in ORDERED_MIGRATIONS: {script}"

    def test_all_ordered_migrations_exist_on_disk(self):
        """Every single migration in ORDERED_MIGRATIONS must exist in backend/migrations."""
        mig_dir = Path(MIGRATIONS_DIR)
        missing = [m for m in ORDERED_MIGRATIONS if not (mig_dir / m).exists()]
        assert not missing, f"Migrations listed in ORDERED_MIGRATIONS do not exist on disk: {missing}"

    def test_wave2_canonical_reconciliation_is_terminal_migration(self):
        """134 runs after legacy/999 migrations, followed strictly by post-Wave-2 hardening 135..143."""
        idx_134 = ORDERED_MIGRATIONS.index("134_wave2_canonical_reconciliation.sql")
        post_wave2 = [
            "135_campaign_lead_sender_locks_fail_closed_rls.sql",
            "136_knowledge_storage_and_rls_hardening.sql",
            "137_option_b_hardening.sql",
            "138_dashboard_accounts_proxy_hardening.sql",
            "139_section_c_security_rpc_rls_lockdown.sql",
            "140_option_d_inbox_approvals_outbox_hardening.sql",
            "141_leads_paranoia_hardening.sql",
            "142_fleet_pentest_remediation.sql",
            "143_phase3_architectural_lockdown.sql",
        ]
        assert ORDERED_MIGRATIONS[idx_134 + 1 :] == post_wave2, (
            "134_wave2_canonical_reconciliation.sql must immediately precede 135..143 security lockdowns."
        )


class TestLayer0MigrationLinterAndPreflight:
    """Verifies that the migration linter correctly identifies syntax and security flaws."""

    def test_verify_migrations_script_passes_cleanly(self):
        """The enhanced verify_migrations preflight check must pass cleanly across the migration suite."""
        master_sql = MIGRATIONS_PATH / "999_master_pending_sync.sql"
        passed_syntax, errors, stats = verify_master_migration(master_sql)
        assert passed_syntax, f"Master migration syntax verification failed: {errors}"
        assert not errors, f"Unexpected master errors: {errors}"

        passed_coverage, missing, security_warnings = verify_master_coverage(master_sql)
        assert passed_coverage, f"Master migration coverage check failed: {missing}"
        assert not missing, f"Missing key tables/RPCs in master: {missing}"
        assert not security_warnings, f"Unexpected master SQL security/CTE warnings: {security_warnings}"

        passed_batches, count, batch_errors, batch_warnings = verify_all_batch_migrations(MIGRATIONS_PATH)
        assert passed_batches, f"Batch migration verification failed: {batch_errors}"
        assert not batch_warnings, f"Unexpected batch SQL security/CTE warnings: {batch_warnings}"
        assert count >= 190, f"Expected at least 190 batch files, found: {count}"

    def test_linter_detects_insecure_permissive_policies(self):
        """Linter must detect CREATE POLICY ... FOR ALL ... USING (true) without TO service_role."""
        bad_sql = "CREATE POLICY test_leak ON public.leads FOR ALL USING (true);"
        warnings = check_permissive_policies(bad_sql, "test.sql")
        assert len(warnings) == 1
        assert "Permissive policy" in warnings[0]
        assert "without 'TO service_role'" in warnings[0]

        good_sql = "CREATE POLICY test_ok ON public.leads FOR ALL TO service_role USING (true);"
        assert len(check_permissive_policies(good_sql, "test.sql")) == 0

    def test_linter_detects_unguarded_window_locking(self):
        """Linter must detect ROW_NUMBER() combined with FOR UPDATE in the same query block (PostgreSQL 0A000)."""
        bad_sql = """
        WITH prioritized AS (
            SELECT ces.id, ROW_NUMBER() OVER (ORDER BY ces.created_at) as r
            FROM public.ces
            FOR UPDATE OF ces SKIP LOCKED
        )
        SELECT * FROM prioritized;
        """
        warnings = check_unguarded_window_locking(bad_sql, "test.sql")
        assert len(warnings) == 1
        assert "PostgreSQL 0A000 error" in warnings[0]

        good_sql = """
        WITH picked AS (
            SELECT ces.id FROM public.ces WHERE ces.status = 'pending' LIMIT 10
            FOR UPDATE OF ces SKIP LOCKED
        )
        UPDATE public.ces SET status = 'running' FROM picked WHERE ces.id = picked.id;
        """
        assert len(check_unguarded_window_locking(good_sql, "test.sql")) == 0


# ==============================================================================
# LAYER 1: ENVIRONMENTAL FAILURE & RPC / PARTITION INTEGRITY TESTS
# ==============================================================================

class TestLayer1EnvironmentalPartitionAndRpcIntegrity:
    """Verifies that 134 eliminates partition split-brain and RPC overloads."""

    @pytest.fixture(scope="class")
    def migration_134_sql(self) -> str:
        assert MIGRATION_134_PATH.exists(), f"Migration file missing: {MIGRATION_134_PATH}"
        return MIGRATION_134_PATH.read_text(encoding="utf-8")

    def test_migration_134_transaction_boundaries(self, migration_134_sql):
        """Migration 134 must be wrapped strictly in BEGIN ... COMMIT;"""
        stripped_header = re.sub(r"^(?:\s*--[^\n]*\n)*\s*", "", migration_134_sql)
        assert stripped_header.startswith("BEGIN;"), "134 must start with BEGIN; after header comments"
        assert migration_134_sql.strip().endswith("COMMIT;"), "134 must end with COMMIT;"

    def test_migration_134_dollar_quotes_balance(self, migration_134_sql):
        """Dollar quotes in migration 134 must be perfectly balanced."""
        count = migration_134_sql.count("$$")
        assert count > 0, "Expected PL/pgSQL $$ blocks"
        assert count % 2 == 0, f"Unbalanced $$ quotes: {count}"

    def test_partition_split_brain_eliminated(self, migration_134_sql):
        """134 must drop orphaned _partitioned tables and functions after draining rows dynamically."""
        # Must use dynamic EXECUTE with column intersection to avoid 42703 column errors
        assert "EXECUTE format(" in migration_134_sql
        assert "information_schema.columns" in migration_134_sql
        assert "FROM public.campaign_execution_states_partitioned" in migration_134_sql
        assert "FROM public.action_log_partitioned" in migration_134_sql

        # Assert no hardcoded static INSERT with node_id on campaign_execution_states
        assert "INSERT INTO public.campaign_execution_states (id, enrollment_id, node_id" not in migration_134_sql, (
            "134 must not contain hardcoded static INSERT with node_id on campaign_execution_states"
        )
        assert "current_node_id" in migration_134_sql, (
            "134 must dynamically map node_id -> current_node_id where appropriate"
        )

        assert "DROP FUNCTION IF EXISTS public.claim_execution_states_v3" in migration_134_sql
        assert "DROP FUNCTION IF EXISTS public.release_and_reschedule_execution_state" in migration_134_sql
        assert "DROP TABLE IF EXISTS public.campaign_execution_states_partitioned CASCADE;" in migration_134_sql
        assert "DROP TABLE IF EXISTS public.action_log_partitioned CASCADE;" in migration_134_sql

    def test_campaign_events_default_partition_and_node_id_type(self, migration_134_sql):
        """134 must add default partition to campaign_events and relax node_id to TEXT."""
        assert "campaign_events_default" in migration_134_sql
        assert "PARTITION OF public.campaign_events DEFAULT" in migration_134_sql
        assert "ALTER TABLE public.campaign_events ALTER COLUMN node_id TYPE TEXT" in migration_134_sql

    def test_telemetry_prune_rpc_created_and_locked(self, migration_134_sql):
        """prune_stale_telemetry_and_events must exist with service_role gate."""
        assert "CREATE OR REPLACE FUNCTION public.prune_stale_telemetry_and_events" in migration_134_sql
        assert "p_retention_days INT DEFAULT 90" in migration_134_sql
        assert "SET search_path = public, pg_temp" in migration_134_sql
        assert "GRANT EXECUTE ON FUNCTION public.prune_stale_telemetry_and_events(INT) TO service_role;" in migration_134_sql
        assert "REVOKE ALL ON FUNCTION public.prune_stale_telemetry_and_events(INT) FROM PUBLIC, anon, authenticated;" in migration_134_sql

    def test_deduct_credits_safely_canonical_signature(self, migration_134_sql):
        """134 must drop 4-arg overloads and establish single canonical 5-arg deduct_credits_safely."""
        assert "DROP FUNCTION IF EXISTS public.deduct_credits_safely(UUID, INTEGER, TEXT, TEXT);" in migration_134_sql
        assert "DROP FUNCTION IF EXISTS public.deduct_credits_safely(UUID, INTEGER, TEXT, TEXT, JSONB);" in migration_134_sql
        assert "CREATE OR REPLACE FUNCTION public.deduct_credits_safely(" in migration_134_sql
        assert "p_metadata JSONB DEFAULT '{}'::jsonb" in migration_134_sql
        assert "p_workspace_id IN (SELECT public.my_workspace_ids())" in migration_134_sql
        assert "data_cleaning_credits" in migration_134_sql
        assert "SET search_path = public, pg_temp" in migration_134_sql

    def test_try_consume_daily_action_canonical_signature(self, migration_134_sql):
        """134 must drop conflicting overloads and establish single 4-arg try_consume_daily_action."""
        assert "DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT);" in migration_134_sql
        assert "DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, DATE);" in migration_134_sql
        assert "DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, INTEGER);" in migration_134_sql
        assert "DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER);" in migration_134_sql
        assert "CREATE OR REPLACE FUNCTION public.try_consume_daily_action(" in migration_134_sql
        assert "RETURNS BOOLEAN" in migration_134_sql
        assert "account_daily_action_counts" in migration_134_sql

    def test_get_account_action_limit_fail_closed_and_safe_search_path(self, migration_134_sql):
        """get_account_action_limit must return fail-closed 0 and set secure search_path."""
        assert "CREATE OR REPLACE FUNCTION public.get_account_action_limit" in migration_134_sql
        assert "SET search_path = public, pg_temp" in migration_134_sql
        assert "RETURN 0;" in migration_134_sql

    def test_increment_account_daily_scrape_workspace_authorization(self, migration_134_sql):
        """increment_account_daily_scrape must verify account workspace against public.my_workspace_ids()."""
        assert "CREATE OR REPLACE FUNCTION public.increment_account_daily_scrape" in migration_134_sql
        assert "v_ws_id IN (SELECT public.my_workspace_ids())" in migration_134_sql
        assert "Unauthorized: account does not belong to user workspace" in migration_134_sql

    def test_dequeue_due_leads_v2_loop_based_skip_locked(self, migration_134_sql):
        """dequeue_due_leads_v2 must be loop-based, avoiding CTE window locking, locked to service_role."""
        assert "CREATE OR REPLACE FUNCTION public.dequeue_due_leads_v2" in migration_134_sql
        assert "SET search_path = public, pg_temp" in migration_134_sql
        assert "FOR UPDATE OF ces SKIP LOCKED" in migration_134_sql
        assert "ROW_NUMBER()" not in migration_134_sql.split("dequeue_due_leads_v2")[1].split("$$;")[0], (
            "dequeue_due_leads_v2 in 134 must not contain ROW_NUMBER() window function"
        )
        assert "REVOKE ALL ON FUNCTION public.dequeue_due_leads_v2(INT, INT, INT) FROM PUBLIC, anon, authenticated;" in migration_134_sql
        assert "GRANT EXECUTE ON FUNCTION public.dequeue_due_leads_v2(INT, INT, INT) TO service_role;" in migration_134_sql

    def test_distributed_locks_locked_to_service_role(self, migration_134_sql):
        """Distributed lock functions and tables must be locked strictly to service_role."""
        assert "processing_locks_service_role_only" in migration_134_sql
        assert "REVOKE ALL ON FUNCTION public.try_acquire_distributed_lock(TEXT, INT) FROM PUBLIC, anon, authenticated;" in migration_134_sql
        assert "GRANT EXECUTE ON FUNCTION public.try_acquire_distributed_lock(TEXT, INT) TO service_role;" in migration_134_sql
        assert "REVOKE ALL ON FUNCTION public.release_distributed_lock(TEXT) FROM PUBLIC, anon, authenticated;" in migration_134_sql
        assert "GRANT EXECUTE ON FUNCTION public.release_distributed_lock(TEXT) TO service_role;" in migration_134_sql


# ==============================================================================
# LAYER 2: HUMAN ERROR & MULTI-TENANT SECURITY PARANOIA TESTS
# ==============================================================================

class TestLayer2HumanErrorAndMultiTenantSecurity:
    """Verifies complete eradication of wide-open policies and type mismatches."""

    @pytest.fixture(scope="class")
    def migration_134_sql(self) -> str:
        return MIGRATION_134_PATH.read_text(encoding="utf-8")

    def test_my_workspace_ids_unifies_direct_members_owners_and_agencies(self, migration_134_sql):
        """public.my_workspace_ids() must include direct members, owners, agency admins, and delegates."""
        assert "CREATE OR REPLACE FUNCTION public.my_workspace_ids()" in migration_134_sql
        assert "workspace_members" in migration_134_sql
        assert "workspaces" in migration_134_sql
        assert "agency_members" in migration_134_sql
        assert "agency_client_access" in migration_134_sql
        assert "am.role IN ('owner', 'admin')" in migration_134_sql
        assert "aca.agency_member_id = am.id" in migration_134_sql
        assert "aca.workspace_id" in migration_134_sql
        assert "CREATE OR REPLACE FUNCTION public.get_user_workspace_ids()" in migration_134_sql

    def test_zero_permissive_for_all_using_true_policies_in_134(self, migration_134_sql):
        """134 must contain ZERO FOR ALL USING (true) policies without TO service_role."""
        warnings = check_permissive_policies(migration_134_sql, "134_wave2_canonical_reconciliation.sql")
        assert not warnings, f"Found permissive policies in 134: {warnings}"

    def test_all_20_tables_secured_with_tenant_isolation(self, migration_134_sql):
        """Every single one of the 20 legacy tables must have tenant isolation in 134."""
        tables_to_check = [
            "workspace_auto_recharge_settings",
            "agency_credit_allocations",
            "sender_pod_audit_logs",
            "agency_billing_statements",
            "lead_social_posts",
            "lead_social_signals",
            "icp_feedback_events",
            "lead_objections",
            "lead_prewarm_events",
            "omnichannel_fallback_configs",
            "omnichannel_cascade_logs",
            "thought_leadership_posts",
            "bandit_experiments",
            "copy_variants",
            "trigger_events",
            "harvested_events",
            "event_attendees",
            "multimodal_assets",
            "esp_webhook_events",
            "impossible_travel_logs",
        ]
        for tbl in tables_to_check:
            assert f"table_name = '{tbl}'" in migration_134_sql, f"Missing RLS lockdown block for {tbl}"

    def test_esp_webhook_events_restricted_to_service_role(self, migration_134_sql):
        """esp_webhook_events must be revoked from anon/authenticated and restricted to service_role."""
        assert "esp_webhook_events_policy" in migration_134_sql
        assert "REVOKE ALL ON TABLE public.esp_webhook_events FROM PUBLIC, anon, authenticated;" in migration_134_sql
        assert "GRANT ALL ON TABLE public.esp_webhook_events TO service_role;" in migration_134_sql

    def test_impossible_travel_logs_isolated(self, migration_134_sql):
        """impossible_travel_logs must allow SELECT only to authenticated users whose account matches their workspace."""
        assert "impossible_travel_logs_authenticated_select" in migration_134_sql
        assert "account_id::text IN (" in migration_134_sql
        assert "SELECT id::text FROM public.accounts WHERE workspace_id IN (SELECT public.my_workspace_ids())" in migration_134_sql

    def test_text_uuid_42883_type_mismatches_fixed(self, migration_134_sql):
        """RLS policies on tables with TEXT workspace_id must cast public.my_workspace_ids() to text."""
        assert "workspace_id::text IN (SELECT id::text FROM public.my_workspace_ids() AS id)" in migration_134_sql
        assert "DROP POLICY IF EXISTS campaign_lead_sender_locks_workspace_isolation" in migration_134_sql

    def test_migration_105_zero_policy_gaps_closed(self, migration_134_sql):
        """Tables with RLS enabled in 105 but zero policies must have policies defined in 134."""
        gaps = [
            "displacement_runs",
            "crm_deals",
            "agency_whitelabel",
            "account_limit_overrides",
            "action_type_limits",
            "list_members",
            "daily_campaign_stats",
        ]
        for tbl in gaps:
            assert f"table_name = '{tbl}'" in migration_134_sql, f"Missing policy coverage for 105 gap table: {tbl}"

    def test_roi_certificates_public_anon_direct_query_closed(self, migration_134_sql):
        """campaign_roi_certificates must drop direct public SELECT policies."""
        assert "DROP POLICY IF EXISTS roi_certificates_public_select ON public.campaign_roi_certificates;" in migration_134_sql
        assert "DROP POLICY IF EXISTS campaign_roi_certificates_public_verify ON public.campaign_roi_certificates;" in migration_134_sql
        assert "roi_certificates_tenant_isolation" in migration_134_sql

    def test_schema_column_parity_reconciled(self, migration_134_sql):
        """134 must reconcile missing columns across workspaces, accounts, campaign_enrollments, etc."""
        assert "ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS metadata JSONB" in migration_134_sql
        assert "ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS default_connection_limit" in migration_134_sql
        assert "ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS default_message_limit" in migration_134_sql

        assert "ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS daily_scrape_count" in migration_134_sql
        assert "ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS last_scrape_date" in migration_134_sql
        assert "ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS timezone" in migration_134_sql
        assert "ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS execution_channel" in migration_134_sql
        assert "ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS daily_inmail_limit" in migration_134_sql
        assert "ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS warmup_max_inmails" in migration_134_sql
        assert "ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS cooling_until" in migration_134_sql
        assert "ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS cooling_reason" in migration_134_sql

        assert "ALTER TABLE public.campaign_enrollments ADD COLUMN IF NOT EXISTS completed_at" in migration_134_sql
        assert "ALTER TABLE public.campaign_enrollments ADD COLUMN IF NOT EXISTS paused_reason" in migration_134_sql
        assert "ALTER TABLE public.campaign_enrollments ADD COLUMN IF NOT EXISTS exit_reason" in migration_134_sql

        assert "ALTER TABLE public.campaign_execution_states ADD COLUMN IF NOT EXISTS campaign_id" in migration_134_sql
        assert "ALTER TABLE public.campaign_execution_states ADD COLUMN IF NOT EXISTS account_id" in migration_134_sql

        assert "emergency_paused" in migration_134_sql
        assert "displacement_id" in migration_134_sql
        assert "campaign_nodes" in migration_134_sql
        assert "outbox_event_status" in migration_134_sql

    def test_captain_single_click_deployment_includes_drop_guards_and_134_to_141(self):
        """CAPTAIN_SINGLE_CLICK_SUPABASE_DEPLOYMENT.sql drops RPCs before recreate (no 42P13) and includes 134..141."""
        cap_sql = (MIGRATIONS_PATH / "CAPTAIN_SINGLE_CLICK_SUPABASE_DEPLOYMENT.sql").read_text(encoding="utf-8")
        assert "DROP FUNCTION IF EXISTS public.try_acquire_distributed_lock(TEXT, INT);" in cap_sql
        assert "waitlist_service_role_all" in cap_sql
        assert "139_section_c_security_rpc_rls_lockdown.sql" in cap_sql
        assert "141_leads_paranoia_hardening.sql" in cap_sql
        assert cap_sql.count("BEGIN;") == cap_sql.count("COMMIT;")
        assert not check_permissive_policies(cap_sql, "CAPTAIN_SINGLE_CLICK_SUPABASE_DEPLOYMENT.sql")
        assert not check_unguarded_window_locking(cap_sql, "CAPTAIN_SINGLE_CLICK_SUPABASE_DEPLOYMENT.sql")
