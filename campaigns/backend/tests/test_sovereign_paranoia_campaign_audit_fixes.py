import json
import os
import pathlib
import unittest
from collections import defaultdict
from unittest.mock import MagicMock, patch

from fastapi import HTTPException

from campaigns.backend.routers.elein import (
    RollbackDraftEnrollmentRequest,
    _activate_campaign_core,
    create_campaign,
    delete_campaign,
    rollback_draft_enrollment,
)
from campaigns.backend.schemas.elein import CampaignCreate
from campaigns.backend.services.elein_orchestrator import EleInOrchestrator
from integrations.backend.routers.extension import get_extension_tasks


class TestSovereignParanoiaCampaignAuditFixes(unittest.TestCase):
    def setUp(self):
        self.workspace_id = "ws_paranoia_audit"
        self.account_id = "acc_ext_primary"

    def _setup_tables(self):
        mock_sb = MagicMock()
        tables = defaultdict(MagicMock)
        mock_sb.table.side_effect = lambda name: tables[name]
        return mock_sb, tables

    def test_extension_skips_draft_or_paused_campaigns(self):
        """Layer 0/2: Chrome Extension must NEVER execute leads from DRAFT or PAUSED campaigns."""
        mock_sb, tables = self._setup_tables()
        tables["accounts"].select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.account_id, "status": "ACTIVE", "execution_channel": "EXTENSION"}]
        )
        tables["campaign_accounts"].select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"campaign_id": "camp_draft"}]
        )
        tables["campaign_execution_states"].select.return_value.eq.return_value.eq.return_value.lte.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{
                "id": "state_1",
                "current_node_id": "n1",
                "campaign_enrollments": {
                    "campaign_id": "camp_draft",
                    "account_id": self.account_id,
                    "leads": {"linkedin_url": "https://linkedin.com/in/alice", "first_name": "Alice"},
                },
            }]
        )
        tables["campaigns"].select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{
                "id": "camp_draft",
                "status": "DRAFT",
                "nodes_json": json.dumps([{"id": "n1", "type": "connection_request", "data": {"note": "Hi"}}]),
                "edges_json": "[]",
            }]
        )

        res = get_extension_tasks(self.account_id, workspace_id=self.workspace_id, supabase=mock_sb)
        self.assertEqual(res["tasks"], [])

    def test_extension_enforces_enrollment_sender_affinity(self):
        """Layer 1/3: Account A extension poller must NOT hijack leads assigned to Account B."""
        mock_sb, tables = self._setup_tables()
        tables["accounts"].select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.account_id, "status": "ACTIVE", "execution_channel": "EXTENSION"}]
        )
        tables["campaign_accounts"].select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"campaign_id": "camp_active"}]
        )
        tables["campaign_execution_states"].select.return_value.eq.return_value.eq.return_value.lte.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{
                "id": "state_other_sender",
                "current_node_id": "n1",
                "campaign_enrollments": {
                    "campaign_id": "camp_active",
                    "account_id": "acc_ext_other",
                    "leads": {"linkedin_url": "https://linkedin.com/in/bob", "first_name": "Bob"},
                },
            }]
        )
        tables["campaigns"].select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{
                "id": "camp_active",
                "status": "ACTIVE",
                "nodes_json": json.dumps([{"id": "n1", "type": "connection_request", "data": {"note": "Hi"}}]),
                "edges_json": "[]",
            }]
        )

        res = get_extension_tasks(self.account_id, workspace_id=self.workspace_id, supabase=mock_sb)
        self.assertEqual(res["tasks"], [])

    def test_extension_resolves_spintax_and_skips_unresolved_placeholders(self):
        """Layer 2/6: Extension resolves {Hi|Hello} + {{first_name|there}} and refuses raw {{missing}}."""
        mock_sb, tables = self._setup_tables()
        tables["accounts"].select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.account_id, "status": "ACTIVE", "execution_channel": "EXTENSION"}]
        )
        tables["campaign_accounts"].select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"campaign_id": "camp_spintax"}]
        )
        tables["campaign_execution_states"].select.return_value.eq.return_value.eq.return_value.lte.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[
                {
                    "id": "state_bad_var",
                    "current_node_id": "n_bad",
                    "campaign_enrollments": {
                        "campaign_id": "camp_spintax",
                        "account_id": self.account_id,
                        "leads": {"linkedin_url": "https://linkedin.com/in/missing", "first_name": ""},
                    },
                },
                {
                    "id": "state_ok",
                    "current_node_id": "n_ok",
                    "campaign_enrollments": {
                        "campaign_id": "camp_spintax",
                        "account_id": self.account_id,
                        "leads": {"linkedin_url": "https://linkedin.com/in/ok", "first_name": ""},
                    },
                },
            ]
        )
        tables["campaigns"].select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{
                "id": "camp_spintax",
                "status": "ACTIVE",
                "nodes_json": json.dumps([
                    {"id": "n_bad", "type": "connection_request", "data": {"note": "Hi {{unknown_required_var}}"}},
                    {"id": "n_ok", "type": "connection_request", "data": {"note": "{Hi|Hello} {{first_name|there}}!"}},
                ]),
                "edges_json": "[]",
            }]
        )
        tables["campaign_execution_states"].update.return_value.eq.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "state_ok", "status": "running"}]
        )

        res = get_extension_tasks(self.account_id, workspace_id=self.workspace_id, supabase=mock_sb)
        self.assertEqual(len(res["tasks"]), 1)
        task = res["tasks"][0]
        self.assertEqual(task["task_id"], "state_ok")
        self.assertIn(task["message"], ("Hi there!", "Hello there!"))
        self.assertNotIn("{", task["message"])

    def test_orchestrator_fails_fast_on_unsupported_extension_action(self):
        """Layer 5: Unsupported LinkedIn nodes (like_post) fail explicitly instead of looping extension_delegated forever."""
        mock_sb, tables = self._setup_tables()
        tables["accounts"].select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{
                "id": self.account_id,
                "workspace_id": self.workspace_id,
                "status": "ACTIVE",
                "execution_channel": "EXTENSION",
            }]
        )
        orch = EleInOrchestrator(supabase=mock_sb)
        state = {"id": "st_like", "workspace_id": self.workspace_id, "opportunity_id": "opp_1", "campaign_id": "c_1"}

        with patch("campaigns.backend.services.elein_orchestrator.try_acquire_session_lock", return_value=True), \
             patch("campaigns.backend.services.elein_orchestrator.release_session_lock"):
            res = orch.execute_node_action(
                action="like_post",
                data={},
                opportunity_id="opp_1",
                account_id=self.account_id,
                state=state,
                lease_token="lease_1",
                current_node_id="n_like",
            )
        self.assertEqual(res.get("status"), "error")
        self.assertTrue(res.get("requires_approval"))
        self.assertIn("Cloud Proxy", res.get("error", ""))

    def test_create_campaign_lowercase_active_enforces_tier_and_touchpoint_guards(self):
        """Layer 3: Sending lowercase 'active' must NOT bypass ACTIVE tier & validation checks."""
        mock_sb, tables = self._setup_tables()
        tables["workspaces"].select.return_value.eq.return_value.execute.return_value = MagicMock(data=[{"tier": "FREE"}])
        tables["campaigns"].select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(count=1, data=[{"id": "existing"}])

        payload = CampaignCreate(
            name="Bypass Attempt",
            status="active",
            nodes=[{"id": "n1", "type": "connection_request", "data": {"note": "Hi"}}],
            edges=[],
            senders=[],
        )
        with self.assertRaises(HTTPException) as ctx:
            create_campaign(payload, supabase=mock_sb, workspace_id=self.workspace_id, user_id="u_1")
        self.assertEqual(ctx.exception.status_code, 403)

    def test_activate_rejects_unhealthy_sender_even_when_is_active_true(self):
        """Layer 3/6: Banned/Disconnected senders with is_active=True must fail activation with no_active_senders."""
        mock_sb, tables = self._setup_tables()
        tables["campaigns"].select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{
                "id": "camp_bad_sender",
                "status": "DRAFT",
                "nodes_json": json.dumps([{"id": "n1", "type": "connection_request", "data": {"note": "Hi"}}]),
                "edges_json": "[]",
                "metadata": {},
            }]
        )
        tables["workspaces"].select.return_value.eq.return_value.execute.return_value = MagicMock(data=[{"tier": "PRO"}])
        tables["campaign_accounts"].select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"account_id": "acc_banned"}]
        )
        tables["accounts"].select.return_value.in_.return_value.eq.return_value.or_.return_value.execute.return_value = MagicMock(
            data=[{"id": "acc_banned", "status": "BANNED", "is_active": True}]
        )

        with self.assertRaises(HTTPException) as ctx:
            _activate_campaign_core("camp_bad_sender", self.workspace_id, mock_sb)
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertEqual(ctx.exception.detail, "no_active_senders")

    def test_delete_campaign_normalizes_lowercase_active_status_guard(self):
        """Layer 2: Lowercase 'active' campaign with enrollments must still be protected from deletion."""
        mock_sb, tables = self._setup_tables()
        tables["campaigns"].select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "camp_lc", "name": "Live", "status": "active"}]
        )
        tables["campaign_enrollments"].select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            count=5, data=[{"id": "enr_1"}]
        )

        with self.assertRaises(HTTPException) as ctx:
            delete_campaign("camp_lc", force=False, workspace_id=self.workspace_id, client=mock_sb)
        self.assertEqual(ctx.exception.status_code, 400)

    def test_rls_migrations_fail_closed(self):
        """Layer 3: campaign_lead_sender_locks RLS policy must never include OR current_setting(...) IS NULL."""
        for path_str in (
            "backend/migrations/111_campaign_lead_sender_locks_and_dag_hardening.sql",
            "backend/migrations/135_campaign_lead_sender_locks_fail_closed_rls.sql",
        ):
            sql_no_comments = "\n".join(
                line for line in pathlib.Path(path_str).read_text().splitlines()
                if not line.strip().startswith("--")
            ).upper()
            self.assertNotIn("IS NULL", sql_no_comments)
            self.assertIn("WORKSPACE_ID::TEXT = NULLIF(CURRENT_SETTING('APP.CURRENT_WORKSPACE_ID', TRUE), '')", sql_no_comments)

    def test_rollback_draft_enrollment_releases_only_draft_unheld_leads(self):
        """Layer 1/3: Failed launch activation rolls back DRAFT enrollments & frees unheld leads."""
        mock_sb, tables = self._setup_tables()
        tables["campaigns"].select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "camp_failed_act", "status": "DRAFT"}]
        )
        tables["campaign_enrollments"].select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[
                {"id": "enr_1", "lead_id": "lead_free_me"},
                {"id": "enr_2", "lead_id": "lead_held_elsewhere"},
            ]
        )
        tables["leads"].update.return_value.in_.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "lead_free_me"}]
        )

        with patch("campaigns.backend.routers.elein._resolve_conflicting_active_leads_fn", return_value=lambda *a, **kw: {"lead_held_elsewhere"}):
            res = rollback_draft_enrollment(
                "camp_failed_act",
                RollbackDraftEnrollmentRequest(lead_ids=["lead_free_me", "lead_held_elsewhere"]),
                supabase=mock_sb,
                workspace_id=self.workspace_id,
                _rbac="ok",
            )

        self.assertEqual(res["status"], "rolled_back")
        self.assertEqual(res["removed_enrollments"], 2)
        self.assertEqual(res["released_leads"], 1)
        # Verify leads.update was only called with lead_free_me
        in_calls = tables["leads"].update.return_value.in_.call_args_list
        self.assertEqual(in_calls[0][0][1], ["lead_free_me"])

    def test_rollback_draft_enrollment_blocks_non_draft_campaign(self):
        """Layer 3: Never allow rollback_draft_enrollment on an ACTIVE or PAUSED campaign."""
        mock_sb, tables = self._setup_tables()
        tables["campaigns"].select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "camp_active", "status": "ACTIVE"}]
        )

        with self.assertRaises(HTTPException) as ctx:
            rollback_draft_enrollment(
                "camp_active",
                RollbackDraftEnrollmentRequest(lead_ids=["lead_1"]),
                supabase=mock_sb,
                workspace_id=self.workspace_id,
                _rbac="ok",
            )
        self.assertEqual(ctx.exception.status_code, 409)

    def test_executor_hubspot_and_sendgrid_fail_closed_without_test_env(self):
        """Layer 6: Missing HubSpot/SendGrid credentials must fail closed outside pytest/mock flags."""
        from campaigns.backend.services.elein_executor import EleInNodeExecutor

        mock_sb, tables = self._setup_tables()
        tables["leads"].select.return_value.eq.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": "lead_1", "email": "alice@acme.com", "first_name": "Alice"}]
        )
        tables["workspaces"].select.return_value.eq.return_value.single.return_value.execute.return_value = MagicMock(
            data={}
        )
        executor = EleInNodeExecutor(worker=None, supabase_client=mock_sb, workspace_id=self.workspace_id)

        clean_env = {
            k: v
            for k, v in os.environ.items()
            if k not in ("PYTEST_CURRENT_TEST", "TEST_MODE", "MOCK_EXTERNAL_SERVICES", "HUBSPOT_ACCESS_TOKEN", "SENDGRID_API_KEY", "ENV")
        }
        with patch.dict(os.environ, clean_env, clear=True):
            hs_res = executor.handle_push_to_hubspot({"lead_id": "lead_1"}, "https://linkedin.com/in/alice")
            self.assertEqual(hs_res["status"], "error")
            self.assertEqual(hs_res["branch"], "Failed")

    def test_orchestrator_reply_webhook_uses_canonical_live_columns_only(self):
        """Layer 0/1: Inbound reply query must never select non-existent tz_str/is_deleted/created_at on live tables."""
        mock_sb, tables = self._setup_tables()
        tables["inbound_webhook_buffer"].select.return_value.eq.return_value.eq.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[]
        )
        tables["campaigns"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": "camp_1", "status": "PAUSED"}]
        )
        tables["campaign_enrollments"].select.return_value.eq.return_value.eq.return_value.order.return_value.execute.return_value = MagicMock(
            data=[{"id": "enr_1", "campaign_id": "camp_1", "enrolled_at": "2026-11-29T00:00:00Z"}]
        )
        tables["campaign_execution_states"].select.return_value.in_.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "st_1", "current_node_id": "n1", "status": "waiting_for_reply", "variables": {}, "enrollment_id": "enr_1", "workspace_id": self.workspace_id}]
        )

        orch = EleInOrchestrator(supabase=mock_sb)
        orch.process_inbound_reply(
            workspace_id=self.workspace_id,
            lead_id="lead_1",
            reply_text="Sounds good",
            channel="linkedin",
            event_id="evt_live_schema_chk",
        )

        state_selects = [c[0][0] for c in tables["campaign_execution_states"].select.call_args_list if c[0]]
        self.assertTrue(len(state_selects) > 0)
        for sel in state_selects:
            self.assertNotIn("tz_str", sel)
            self.assertNotIn("lead_id", sel)

        camp_selects = [c[0][0] for c in tables["campaigns"].select.call_args_list if c[0]]
        self.assertTrue(len(camp_selects) > 0)
        for sel in camp_selects:
            self.assertNotIn("is_deleted", sel)

        enr_selects = [c[0][0] for c in tables["campaign_enrollments"].select.call_args_list if c[0]]
        for sel in enr_selects:
            self.assertNotIn("created_at", sel)

    def test_dag_simulation_parses_wait_delay_and_unit_keys(self):
        """Layer 0/1: Wait nodes using delay + delayUnit must advance simulation timeline days (not ~0d)."""
        from campaigns.backend.services.dag_simulation_service import DAGSimulationService

        engine = DAGSimulationService()
        nodes = [
            {"id": "n1", "type": "connection_request", "data": {"note": "Hi {{first_name|there}} at {{company|your team}}"}},
            {"id": "n2", "type": "delay", "data": {"delay": 3, "delayUnit": "days"}},
            {"id": "n3", "type": "send_message", "data": {"message": "Following up {{first_name|there}}!"}},
        ]
        edges = [
            {"id": "e1", "source": "n1", "target": "n2"},
            {"id": "e2", "source": "n2", "target": "n3"},
        ]
        res = engine.simulate(dag={"nodes": nodes, "edges": edges}, sample_leads=[], sender_profiles=[])
        self.assertTrue(res["valid"])
        self.assertGreaterEqual(res["simulation_summary"]["timeline_span_days"], 3.0)
        self.assertEqual(res["simulation_summary"]["collisions_detected"], 0)

        # Inline wait delays on action nodes (treeToDag format: send_message with delay+delayUnit)
        inline_nodes = [
            {"id": "a1", "type": "connection_request", "data": {"note": "Hi {{first_name|there}}"}},
            {"id": "a2", "type": "send_message", "data": {"delay": 1, "delayUnit": "days", "message": "Step 2"}},
            {"id": "a3", "type": "send_message", "data": {"delay": 3, "delayUnit": "days", "message": "Step 3"}},
        ]
        inline_edges = [
            {"id": "e1", "source": "a1", "target": "a2"},
            {"id": "e2", "source": "a2", "target": "a3"},
        ]
        inline_res = engine.simulate(dag={"nodes": inline_nodes, "edges": inline_edges}, sample_leads=[], sender_profiles=[])
        self.assertTrue(inline_res["valid"])
        self.assertGreaterEqual(inline_res["simulation_summary"]["timeline_span_days"], 4.0)
        self.assertEqual(inline_res["simulation_summary"]["collisions_detected"], 0)

    def test_roi_hmac_secret_dev_derivation_and_prod_fail_closed(self):
        """Layer 1/3: ROI HMAC derives a key when ENV is unset/dev but fails closed in explicit production."""
        from campaigns.backend.services.roi_certificate_service import _get_hmac_secret

        with patch.dict(os.environ, {"SUPABASE_JWT_SECRET": "local-jwt-secret"}, clear=False):
            os.environ.pop("PYTEST_CURRENT_TEST", None)
            os.environ.pop("ELEIN_HMAC_SECRET", None)
            os.environ.pop("ROI_HMAC_SECRET", None)
            os.environ.pop("ENV", None)
            os.environ.pop("APP_ENV", None)
            os.environ.pop("ENVIRONMENT", None)
            derived = _get_hmac_secret()
            self.assertEqual(len(derived), 32)

        with patch.dict(os.environ, {"ENV": "production", "SUPABASE_JWT_SECRET": "local-jwt-secret"}, clear=False):
            os.environ.pop("PYTEST_CURRENT_TEST", None)
            os.environ.pop("ELEIN_HMAC_SECRET", None)
            os.environ.pop("ROI_HMAC_SECRET", None)
            with self.assertRaises(RuntimeError):
                _get_hmac_secret()

    def test_distributed_lock_degrades_on_pgrst202_missing_rpc(self):
        """Layer 1: Missing schema RPC (PGRST202) degrades to in-memory mutex instead of permanent 423."""
        from core.backend.services.credit_service import distributed_workspace_lock

        mock_client = MagicMock()
        mock_client.rpc.return_value.execute.side_effect = Exception(
            "{'message': 'Could not find the function public.try_acquire_distributed_lock', 'code': 'PGRST202'}"
        )
        with distributed_workspace_lock(f"campaign_status:{self.workspace_id}:camp_pgrst202", ttl_seconds=30, supabase=mock_client, blocking=True) as acquired:
            self.assertTrue(acquired)

    def test_withdraw_stale_invitations_falls_back_from_22p02_enum_error(self):
        """Layer 1: Lead status update falls back to 'available' + metadata when enum rejects 'WITHDRAWN' (22P02)."""
        from datetime import datetime, timedelta, timezone
        from integrations.backend.services.linkedin_invitation_manager import withdraw_stale_invitations

        mock_sb = MagicMock()
        update_calls = []

        def fake_table(name):
            t = MagicMock()
            if name == "leads":
                def update_fn(payload):
                    update_calls.append(dict(payload))
                    eq_chain = MagicMock()
                    if payload.get("status") == "WITHDRAWN":
                        eq_chain.eq.return_value.execute.side_effect = Exception(
                            "{'message': 'invalid input value for enum lead_status: \"WITHDRAWN\"', 'code': '22P02'}"
                        )
                    else:
                        eq_chain.eq.return_value.execute.return_value = MagicMock(data=[{"id": "lead-1"}])
                    return eq_chain

                t.update.side_effect = update_fn
                t.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
                    data=[{"metadata": {"source": "apollo"}}]
                )
            return t

        mock_sb.table.side_effect = fake_table
        old_sent = (datetime.now(timezone.utc) - timedelta(days=20)).isoformat()
        res = withdraw_stale_invitations(
            account={"id": "acc_1", "pending_count": 1},
            max_age_days=14,
            supabase=mock_sb,
            mock_invitations=[{"id": "inv_1", "lead_id": "lead-1", "sent_at": old_sent}],
        )
        self.assertEqual(res["withdrawn_count"], 1)
        self.assertEqual(len(update_calls), 2)
        self.assertEqual(update_calls[1]["status"], "available")
        self.assertEqual(update_calls[1]["metadata"]["invitation_status"], "WITHDRAWN")

    def test_workspace_studio_policies_roundtrip_and_clamping(self):
        """Layer 0/3: Studio policies validate snooze bounds and persist in workspaces.metadata."""
        from campaigns.backend.routers.elein import (
            StudioPoliciesUpdateRequest,
            get_workspace_studio_policies,
            update_workspace_studio_policies,
        )

        stored = {"metadata": {}}
        mock_sb = MagicMock()

        def fake_table(name):
            t = MagicMock()
            if name == "workspaces":
                t.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
                    data=[{"metadata": stored["metadata"]}]
                )
                def do_update(vals):
                    stored["metadata"] = dict(vals["metadata"])
                    eq_obj = MagicMock()
                    eq_obj.eq.return_value.execute.return_value = MagicMock(data=[{"metadata": stored["metadata"]}])
                    return eq_obj
                t.update.side_effect = do_update
            return t

        mock_sb.table.side_effect = fake_table
        with patch("campaigns.backend.routers.elein.get_service_client", return_value=mock_sb):
            saved = update_workspace_studio_policies(
                payload=StudioPoliciesUpdateRequest(
                    sentiment_policy={"fallbackSnoozeDays": 99, "maxSnoozeDays": 45, "autoHaltOnOptOut": False},
                    deliverability_rotation_strategy="ROUND_ROBIN",
                ),
                supabase=mock_sb,
                workspace_id=self.workspace_id,
            )
            self.assertEqual(saved["sentiment_policy"]["fallbackSnoozeDays"], 30)
            self.assertEqual(saved["sentiment_policy"]["maxSnoozeDays"], 45)
            self.assertFalse(saved["sentiment_policy"]["autoHaltOnOptOut"])
            self.assertEqual(saved["deliverability_rotation_strategy"], "ROUND_ROBIN")

            fetched = get_workspace_studio_policies(supabase=mock_sb, workspace_id=self.workspace_id)
            self.assertEqual(fetched["sentiment_policy"]["fallbackSnoozeDays"], 30)
            self.assertEqual(fetched["deliverability_rotation_strategy"], "ROUND_ROBIN")
