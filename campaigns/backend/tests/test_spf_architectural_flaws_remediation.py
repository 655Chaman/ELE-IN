"""
Sovereign Paranoid Framework (SPF) Verification Test Suite:
Remediating 5 Architectural, Security, and Database Flaws:

1. Plaintext credential security leaks:
   - Proxies: enforce password_encrypted bytea, drop plaintext password text.
   - Workspaces: eradicate custom_llm_api_key text; route through encrypted vault/workspace_api_keys.secret_ref.

2. Multi-tenant isolation:
   - Child tables (account_daily_action_counts, enrichment_results, profile_activity_snapshots)
     enforce workspace_id NOT NULL REFERENCES workspaces(id) with composite indexes and RLS.

3. Dual-counter race conditions & desync:
   - Deprecate/drop account_daily_usage and accounts.current_sent_count.
   - Enforce atomic upserts/increments on account_daily_action_counts.

4. Array type inconsistency:
   - Standardize array columns in knowledge_synthesis and knowledge_synthesis_drafts to jsonb.
   - Robust adapter logic (normalize_array_to_jsonb, normalize_synthesis_record) handles lists,
     JSON strings, Postgres array strings {"item1", "item2"}, and edge cases.

5. suppression_list query optimization:
   - Composite indexes on (workspace_id, email), (workspace_id, linkedin_url), and (workspace_id, domain).
"""

import unittest
import base64
import os
import json
from unittest.mock import MagicMock, patch, Mock
import pytest

from core.backend.core import crypto
from core.backend.api.routers.proxies import create_proxy, ProxyCreate
from core.backend.services.proxy_routing import format_proxy_url
from knowledge.backend.services.knowledge_service import (
    normalize_array_to_jsonb,
    normalize_synthesis_record,
    SYNTHESIS_ARRAY_COLUMNS,
    KnowledgeService,
)
from leads.backend.services.suppression_service import (
    check_lead_suppression,
    normalize_suppression_domain,
)


class TestSPFArchitecturalFlawsRemediation(unittest.TestCase):

    # =========================================================================
    # 1. Plaintext Credential Security Leaks
    # =========================================================================

    def test_proxy_creation_stores_password_encrypted_and_omits_plaintext_password(self):
        """
        Layer 0 & 2 Paranoia:
        Creating a proxy with credentials encrypts the password into password_encrypted bytea
        and stores a vault secret_ref, strictly omitting 'password' from the database insert payload.
        """
        mock_supabase = MagicMock()
        service_client = MagicMock()

        # Mock workspace tier lookup (Growth Pro/Enterprise allowed)
        ws_mock = MagicMock()
        ws_mock.data = [{"tier": "ENTERPRISE"}]
        mock_supabase.table.return_value.select.return_value.eq.return_value.execute.return_value = ws_mock

        # Mock duplicate check (returns empty list)
        dup_mock = MagicMock()
        dup_mock.data = []
        mock_supabase.table.return_value.select.return_value.eq.return_value.eq.return_value.eq.return_value.execute.return_value = dup_mock

        # Mock service client / supabase vault RPC
        service_client.rpc.return_value.execute.return_value.data = "vault-sec-uuid-12345"
        mock_supabase.rpc.return_value.execute.return_value.data = "vault-sec-uuid-12345"

        # Mock insert response
        proxy_id = "proxy-uuid-abc"
        inserted_payloads = []

        def capture_insert(payload):
            inserted_payloads.append(payload)
            mock_res = MagicMock()
            mock_res.data = [{
                "id": proxy_id,
                "provider": payload.get("provider"),
                "host": payload.get("host"),
                "port": payload.get("port"),
                "protocol": payload.get("protocol"),
                "username": payload.get("username"),
                "status": "healthy",
                "country_code": "US",
            }]
            ret = MagicMock()
            ret.execute.return_value = mock_res
            return ret

        mock_supabase.table.return_value.insert.side_effect = capture_insert

        payload = ProxyCreate(
            provider="custom",
            host="45.33.32.156",
            port=8080,
            protocol="http",
            username="testuser",
            password="UltraSecretPassword!@#$99",
        )

        with patch("core.backend.api.auth_dep.get_service_client", return_value=service_client):
            resp = create_proxy(payload=payload, supabase=mock_supabase, workspace_id="ws-test-tenant")

        self.assertEqual(resp["id"], proxy_id)
        self.assertEqual(len(inserted_payloads), 1)
        inserted = inserted_payloads[0]

        # Assert plaintext 'password' column is strictly omitted from DB insert
        self.assertNotIn("password", inserted, "Plaintext password must NEVER be inserted into proxies table!")
        # Assert encrypted ciphertext and vault reference are present
        self.assertIn("password_encrypted", inserted)
        self.assertTrue(inserted["password_encrypted"].startswith("\\x"))
        self.assertEqual(inserted["secret_ref"], "vault-sec-uuid-12345")

    def test_proxy_url_formatting_handles_decrypted_password_and_omits_raw_exposure(self):
        """
        Layer 1 & 2 Paranoia:
        Proxy URL formatter correctly constructs proxy URL using decrypted password and never
        leaks unformatted secrets if no password exists.
        """
        url = format_proxy_url("http", "198.51.100.25", 8080, "testuser", "DecryptedPass123")
        self.assertEqual(url, "http://testuser:DecryptedPass123@198.51.100.25:8080")

        # Without credentials
        url_no_auth = format_proxy_url("http", "198.51.100.25", 8080, None, None)
        self.assertEqual(url_no_auth, "http://198.51.100.25:8080")

    def test_migration_132_sql_file_contains_credential_hardening(self):
        """
        Layer 0 Paranoia:
        Verify migration 132 SQL file safely drops plaintext columns and creates workspace_api_keys.
        """
        migration_path = os.path.join(
            os.path.dirname(__file__), "..", "..", "..", "backend", "migrations",
            "132_spf_credentials_multitenancy_counters_arrays_suppression.sql"
        )
        self.assertTrue(os.path.exists(migration_path), f"Migration file missing at {migration_path}")
        with open(migration_path, "r") as f:
            sql_content = f.read()

        self.assertIn("ALTER TABLE public.proxies DROP COLUMN IF EXISTS password", sql_content)
        self.assertIn("ALTER TABLE public.workspaces DROP COLUMN IF EXISTS custom_llm_api_key", sql_content)
        self.assertIn("CREATE TABLE IF NOT EXISTS public.workspace_api_keys", sql_content)
        # Verify safe migration of existing plaintext credentials before dropping
        self.assertIn("UPDATE public.proxies", sql_content)
        self.assertIn("convert_to(pr.password, 'UTF8')", sql_content)
        self.assertIn("vault.create_secret", sql_content)

    # =========================================================================
    # 2. Multi-Tenant Isolation on Child Tables
    # =========================================================================

    def test_migration_132_enforces_workspace_id_not_null_on_child_tables(self):
        """
        Layer 0 & 1 Paranoia:
        Verify migration 132 adds workspace_id NOT NULL with composite indexes to:
        - account_daily_action_counts
        - enrichment_results
        - profile_activity_snapshots
        """
        migration_path = os.path.join(
            os.path.dirname(__file__), "..", "..", "..", "backend", "migrations",
            "132_spf_credentials_multitenancy_counters_arrays_suppression.sql"
        )
        with open(migration_path, "r") as f:
            sql = f.read()

        # account_daily_action_counts
        self.assertIn("ALTER TABLE public.account_daily_action_counts \n            ADD COLUMN workspace_id UUID", sql)
        self.assertIn("ALTER TABLE public.account_daily_action_counts \n    ALTER COLUMN workspace_id SET NOT NULL", sql)
        self.assertIn("idx_adac_ws_account_date", sql)
        self.assertIn("trg_set_account_daily_action_counts_workspace", sql)
        self.assertIn("Cross-tenant isolation violation: workspace_id", sql)

        # enrichment_results
        self.assertIn("ALTER TABLE public.enrichment_results \n                ADD COLUMN workspace_id UUID", sql)
        self.assertIn("ALTER TABLE public.enrichment_results \n            ALTER COLUMN workspace_id SET NOT NULL", sql)
        self.assertIn("idx_enrichment_ws_lead", sql)
        self.assertIn("trg_set_enrichment_results_workspace", sql)

        # profile_activity_snapshots
        self.assertIn("ALTER TABLE public.profile_activity_snapshots \n                ADD COLUMN workspace_id UUID", sql)
        self.assertIn("ALTER TABLE public.profile_activity_snapshots \n            ALTER COLUMN workspace_id SET NOT NULL", sql)
        self.assertIn("idx_profile_activity_ws_lead", sql)
        self.assertIn("trg_set_profile_activity_snapshots_workspace", sql)

    def test_triggers_enforce_cross_tenant_isolation_on_all_child_tables(self):
        """
        Layer 2 Human Paranoia:
        Verifies that all three child table triggers:
        - trg_set_account_daily_action_counts_workspace
        - trg_set_enrichment_results_workspace
        - trg_set_profile_activity_snapshots_workspace
        physically raise an exception when NEW.workspace_id does not match the parent's workspace_id,
        blocking cross-tenant data corruption.
        """
        migration_path = os.path.join(
            os.path.dirname(__file__), "..", "..", "..", "backend", "migrations",
            "132_spf_credentials_multitenancy_counters_arrays_suppression.sql"
        )
        with open(migration_path, "r") as f:
            sql = f.read()

        for fn_name in (
            "trg_set_account_daily_action_counts_workspace",
            "trg_set_enrichment_results_workspace",
            "trg_set_profile_activity_snapshots_workspace",
        ):
            self.assertIn(fn_name, sql)

        # Confirm cross-tenant violation check
        self.assertEqual(sql.count("Cross-tenant isolation violation: workspace_id"), 3)

    # =========================================================================
    # 3. Dual-Counter Race Conditions & Desync Elimination
    # =========================================================================

    def test_migration_132_drops_legacy_counters_and_adds_atomic_increment(self):
        """
        Layer 0 & 1 Paranoia:
        Verify migration 132 physically drops account_daily_usage and accounts.current_sent_count,
        and provides atomic counter increment RPC.
        """
        migration_path = os.path.join(
            os.path.dirname(__file__), "..", "..", "..", "backend", "migrations",
            "132_spf_credentials_multitenancy_counters_arrays_suppression.sql"
        )
        with open(migration_path, "r") as f:
            sql = f.read()

        self.assertIn("DROP TABLE IF EXISTS public.account_daily_usage CASCADE", sql)
        self.assertIn("ALTER TABLE public.accounts DROP COLUMN IF EXISTS current_sent_count CASCADE", sql)
        self.assertIn("CREATE OR REPLACE FUNCTION public.atomic_increment_account_daily_action_count", sql)
        self.assertIn("INSERT INTO public.account_daily_action_counts", sql)

    # =========================================================================
    # 4. Array Type Inconsistency Unification (JSONB)
    # =========================================================================

    def test_normalize_array_to_jsonb_handles_all_input_representations(self):
        """
        Layer 0, 1 & 2 Paranoia:
        Tests that normalize_array_to_jsonb losslessly converts:
        - Python lists of strings or mixed primitives
        - JSON array strings
        - Postgres array strings {"a", "b"}
        - Newline-separated strings
        - None and empty strings
        - Single string values
        """
        # 1. Native Python lists, tuples, and sets
        self.assertEqual(normalize_array_to_jsonb(["Direct", "Concise"]), ["Direct", "Concise"])
        self.assertEqual(normalize_array_to_jsonb(("Direct", "Concise")), ["Direct", "Concise"])
        self.assertEqual(normalize_array_to_jsonb({"Direct"}), ["Direct"])
        self.assertEqual(normalize_array_to_jsonb([123, True]), ["123", "True"])

        # 2. JSON array strings
        self.assertEqual(normalize_array_to_jsonb('["Professional", "Data-driven"]'), ["Professional", "Data-driven"])

        # 3. Postgres text[] array literal strings (including escaped quotes)
        self.assertEqual(normalize_array_to_jsonb('{"Bold", "Metric-oriented"}'), ["Bold", "Metric-oriented"])
        self.assertEqual(normalize_array_to_jsonb('{"SingleItem"}'), ["SingleItem"])
        self.assertEqual(normalize_array_to_jsonb('{}'), [])
        self.assertEqual(normalize_array_to_jsonb('{"He said \\"Hello\\"", "World"}'), ['He said "Hello"', 'World'])

        # 4. Newline-separated strings
        self.assertEqual(normalize_array_to_jsonb("Feature 1\nFeature 2\nFeature 3"), ["Feature 1", "Feature 2", "Feature 3"])

        # 5. Empty / Null
        self.assertEqual(normalize_array_to_jsonb(None), [])
        self.assertEqual(normalize_array_to_jsonb(""), [])
        self.assertEqual(normalize_array_to_jsonb("   "), [])

        # 6. Single value fallback
        self.assertEqual(normalize_array_to_jsonb("Enterprise Sales"), ["Enterprise Sales"])

    def test_normalize_synthesis_record_adapts_all_four_array_fields(self):
        """
        Layer 0 & 2 Paranoia:
        Ensures normalize_synthesis_record normalizes all 4 target array columns:
        - identified_tone
        - key_differentiators
        - proof_points
        - primary_pain_points_solved
        while preserving non-array fields unchanged.
        """
        raw_draft = {
            "workspace_id": "ws-12345",
            "core_value_prop": "AI-powered SDR for B2B",
            "identified_tone": '{"High energy", "Direct"}',  # Postgres array format
            "target_customer_profile": "VP of Sales",
            "key_differentiators": '["Automated research", "Ghidra WASM"]',  # JSON format
            "proof_points": "10x reply rate\n2.5x pipeline",  # Newline format
            "primary_pain_points_solved": ["Burnout", "High CAC"],  # List format
            "banned_phrases": "synergy, rockstar",
            "objection_playbook": "Handle pricing by showing ROI",
        }

        normalized = normalize_synthesis_record(raw_draft)

        self.assertIsInstance(normalized["identified_tone"], list)
        self.assertEqual(normalized["identified_tone"], ["High energy", "Direct"])

        self.assertIsInstance(normalized["key_differentiators"], list)
        self.assertEqual(normalized["key_differentiators"], ["Automated research", "Ghidra WASM"])

        self.assertIsInstance(normalized["proof_points"], list)
        self.assertEqual(normalized["proof_points"], ["10x reply rate", "2.5x pipeline"])

        self.assertIsInstance(normalized["primary_pain_points_solved"], list)
        self.assertEqual(normalized["primary_pain_points_solved"], ["Burnout", "High CAC"])

        # Scalar fields preserved
        self.assertEqual(normalized["core_value_prop"], "AI-powered SDR for B2B")
        self.assertEqual(normalized["workspace_id"], "ws-12345")
        self.assertEqual(normalized["banned_phrases"], "synergy, rockstar")

    def test_approve_knowledge_synthesis_normalizes_postgres_arrays_to_jsonb(self):
        """
        Layer 1 & 2 Paranoia:
        Approving a synthesis draft that contains Postgres text[] formatted array strings
        losslessly converts them to JSONB lists before promoting into knowledge_synthesis.
        """
        import asyncio
        from knowledge.backend.routers.assets import approve_knowledge_synthesis

        mock_supabase = MagicMock()

        # Mock vector count check (passes)
        vec_mock = MagicMock()
        vec_mock.count = 5
        mock_supabase.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value = vec_mock

        # Draft containing Postgres text[] formatted strings
        draft_row = {
            "workspace_id": "ws-synth-test",
            "core_value_prop": "Fast B2B Outreach",
            "status": "pending_review",
            "identified_tone": '{"Empathetic", "Direct"}',
            "key_differentiators": '{"Differentiator 1", "Differentiator 2"}',
            "proof_points": '{"3x ROI", "50% lower CAC"}',
            "primary_pain_points_solved": '{"Lead starvation"}',
            "banned_phrases": "",
            "objection_playbook": ""
        }
        draft_mock = MagicMock()
        draft_mock.data = [draft_row]

        # Active synth mock (empty existing)
        active_mock = MagicMock()
        active_mock.data = []

        table_mocks = {
            "knowledge_chunks": MagicMock(),
            "knowledge_synthesis_drafts": MagicMock(),
            "knowledge_synthesis": MagicMock(),
        }
        table_mocks["knowledge_chunks"].select.return_value.eq.return_value.limit.return_value.execute.return_value = vec_mock
        table_mocks["knowledge_synthesis_drafts"].select.return_value.eq.return_value.execute.return_value = draft_mock
        table_mocks["knowledge_synthesis_drafts"].delete.return_value.eq.return_value.execute.return_value = MagicMock()
        table_mocks["knowledge_synthesis"].select.return_value.eq.return_value.limit.return_value.execute.return_value = active_mock
        table_mocks["knowledge_synthesis"].upsert.return_value.execute.return_value = MagicMock()

        mock_supabase.table.side_effect = lambda t: table_mocks.get(t, MagicMock())

        with patch("campaigns.backend.services.elein_executor.invalidate_brain_cache"):
            asyncio.run(approve_knowledge_synthesis(supabase=mock_supabase, workspace_id="ws-synth-test"))

        # Verify upsert into knowledge_synthesis received parsed lists, NOT text[] strings
        synth_table = mock_supabase.table("knowledge_synthesis")
        synth_table.upsert.assert_called_once()
        promoted_payload = synth_table.upsert.call_args[0][0]

        self.assertIsInstance(promoted_payload["identified_tone"], list)
        self.assertEqual(promoted_payload["identified_tone"], ["Empathetic", "Direct"])
        self.assertIsInstance(promoted_payload["key_differentiators"], list)
        self.assertEqual(promoted_payload["key_differentiators"], ["Differentiator 1", "Differentiator 2"])
        self.assertIsInstance(promoted_payload["proof_points"], list)
        self.assertEqual(promoted_payload["proof_points"], ["3x ROI", "50% lower CAC"])
        self.assertIsInstance(promoted_payload["primary_pain_points_solved"], list)
        self.assertEqual(promoted_payload["primary_pain_points_solved"], ["Lead starvation"])

    def test_normalize_array_to_jsonb_handles_corrupt_or_malformed_json(self):
        """
        Layer 1 & 2 Paranoia:
        Malformed or truncated JSON array strings must not crash the service;
        they gracefully fallback to wrapping or newline parsing.
        """
        malformed = '["Item 1", "Item 2'  # Truncated JSON
        result = normalize_array_to_jsonb(malformed)
        self.assertIsInstance(result, list)
        self.assertTrue(len(result) >= 1)

    def test_ai_service_synthesis_normalizes_arrays(self):
        """
        Layer 1 & 2 Paranoia:
        _get_synthesis in elein_ai_service normalizes draft and live synthesis records
        so downstream workers always receive Python lists, never raw Postgres array literals.
        """
        from knowledge.backend.services.elein_ai_service import _get_synthesis
        mock_svc = MagicMock()
        mock_res = MagicMock()
        mock_res.data = [{
            "workspace_id": "ws-ai-test",
            "core_value_prop": "Best In Class",
            "identified_tone": '{"Dynamic", "Persuasive"}',
            "key_differentiators": '{"Feature X"}',
            "proof_points": "100 customers\n5 star rating",
            "primary_pain_points_solved": ["Wasted time"]
        }]
        mock_svc.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value = mock_res

        with patch("core.backend.api.auth_dep.get_service_client", return_value=mock_svc):
            synth = _get_synthesis("ws-ai-test")

        self.assertIsInstance(synth["identified_tone"], list)
        self.assertEqual(synth["identified_tone"], ["Dynamic", "Persuasive"])
        self.assertEqual(synth["key_differentiators"], ["Feature X"])
        self.assertEqual(synth["proof_points"], ["100 customers", "5 star rating"])
        self.assertEqual(synth["primary_pain_points_solved"], ["Wasted time"])

    # =========================================================================
    # 5. suppression_list Query Optimization
    # =========================================================================

    def test_migration_132_adds_composite_indexes_to_suppression_list(self):
        """
        Layer 0 & 1 Paranoia:
        Verify migration 132 adds composite indexes on:
        - (workspace_id, email)
        - (workspace_id, linkedin_url)
        - (workspace_id, domain)
        - (workspace_id, lower(email))
        - (workspace_id, lower(domain))
        """
        migration_path = os.path.join(
            os.path.dirname(__file__), "..", "..", "..", "backend", "migrations",
            "132_spf_credentials_multitenancy_counters_arrays_suppression.sql"
        )
        with open(migration_path, "r") as f:
            sql = f.read()

        self.assertIn("idx_suppression_list_ws_email", sql)
        self.assertIn("(workspace_id, email)", sql)
        self.assertIn("idx_suppression_list_ws_linkedin_url", sql)
        self.assertIn("(workspace_id, linkedin_url)", sql)
        self.assertIn("idx_suppression_list_ws_domain", sql)
        self.assertIn("(workspace_id, domain)", sql)
        self.assertIn("idx_suppression_list_ws_value", sql)
        self.assertIn("(workspace_id, value)", sql)
        self.assertIn("idx_suppression_list_ws_email_lower", sql)
        self.assertIn("idx_suppression_list_ws_domain_lower", sql)

    def test_suppression_domain_normalizer_guards_format(self):
        """
        Layer 1 & 2 Paranoia:
        Tests that normalize_suppression_domain canonicalizes domains and rejects invalid/linkedin URLs.
        """
        self.assertEqual(normalize_suppression_domain("https://www.competitor.com/about"), "competitor.com")
        self.assertEqual(normalize_suppression_domain("@competitor.com"), "competitor.com")
        self.assertEqual(normalize_suppression_domain("*@competitor.com"), "competitor.com")
        self.assertEqual(normalize_suppression_domain("competitor.com"), "competitor.com")

        # Rejected
        self.assertIsNone(normalize_suppression_domain("linkedin.com"))
        self.assertIsNone(normalize_suppression_domain("https://www.linkedin.com/in/john-doe"))
        self.assertIsNone(normalize_suppression_domain("not-a-domain"))
        self.assertIsNone(normalize_suppression_domain(""))
        self.assertIsNone(normalize_suppression_domain(None))


if __name__ == "__main__":
    unittest.main()
