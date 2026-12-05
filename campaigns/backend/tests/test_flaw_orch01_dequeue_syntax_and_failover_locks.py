import unittest
from unittest.mock import MagicMock, patch
from datetime import datetime, timezone, timedelta
from campaigns.backend.services.elein_orchestrator import EleInOrchestrator


class TestFlawOrch01DequeueSyntaxAndFailoverLocks(unittest.TestCase):
    """
    Paranoia Test Crucible for Flaw ORCH-01 & S-03:
    1. Layer 0: Empty array PostgREST query prevention (.in_ with empty lists).
    2. Layer 1: Working hours rescheduling preserves operator pause & sender affinity lock failover sync.
    3. Layer 2: Credit preflight lease cleanup & multi-tenant completion synchronization.
    """

    def setUp(self):
        self.mock_supabase = MagicMock()
        self.orchestrator = EleInOrchestrator(self.mock_supabase)
        self.workspace_id = "ws_orch_test_1"
        self.campaign_id = "camp_orch_test_1"

    # =========================================================================
    # LAYER 0: FOUNDATIONAL DIRECT GUARDS
    # =========================================================================

    def test_layer0_dequeue_handles_empty_active_campaigns_without_syntax_error(self):
        """
        Layer 0: Verifies that poll_due_leads does not query PostgREST .in_() with empty campaign IDs,
        which would generate malformed 'campaign_id=in.()' 400 Bad Request syntax errors.
        """
        # Mock active campaigns query returning 0 campaigns
        mock_camp_query = MagicMock()
        mock_camp_query.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[])
        self.mock_supabase.table.return_value = mock_camp_query

        res = self.orchestrator.process_pending_leads()
        self.assertEqual(res, [])

        # Assert no table query executed .in_ with an empty list
        for call_item in mock_camp_query.in_.call_args_list:
            args, _ = call_item
            if len(args) >= 2:
                self.assertTrue(len(args[1]) > 0, f"Query fired .in_('{args[0]}', []) with an empty array!")

    def test_layer0_dequeue_handles_empty_lead_ids_and_version_ids_safely(self):
        """
        Layer 0: Verifies that when states are claimed, but enrollments have no valid lead_id
        or campaign_version_id, the orchestrator does not execute .in_('id', []) on leads or nodes.
        """
        # 1. Provide 1 active campaign
        camp_mock = MagicMock()
        camp_mock.data = [{"id": "camp_1", "metadata": {}, "workspace_id": self.workspace_id, "status": "ACTIVE"}]

        # 2. Mock execution state claimed via RPC or fallback
        claimed_state = {
            "id": "state_1",
            "campaign_id": "camp_1",
            "enrollment_id": "enr_1",
            "current_node_id": "node_1",
            "status": "pending",
            "next_run_at": datetime.now(timezone.utc).isoformat(),
            "updated_at": datetime.now(timezone.utc).isoformat(),
            "attempts": 0,
            "max_attempts": 5,
            "variables": {},
            "lease_token": "token_123"
        }

        # 3. Enrollment with None lead_id and None campaign_version_id
        mock_enr_res = MagicMock(data=[{
            "id": "enr_1",
            "campaign_id": "camp_1",
            "lead_id": None,
            "campaign_version_id": None,
            "workspace_id": self.workspace_id,
            "account_id": "acc_1"
        }])

        table_mocks = {}
        def get_table_mock(table_name):
            if table_name not in table_mocks:
                m = MagicMock()
                table_mocks[table_name] = m
            return table_mocks[table_name]

        self.mock_supabase.table.side_effect = get_table_mock

        # Setup table returns
        get_table_mock("campaigns").select.return_value.eq.return_value.execute.return_value = camp_mock
        get_table_mock("workspaces").select.return_value.in_.return_value.execute.return_value = MagicMock(data=[{"id": self.workspace_id, "status": "active"}])
        get_table_mock("campaign_execution_states").select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(data=[])
        get_table_mock("campaign_enrollments").select.return_value.in_.return_value.execute.return_value = mock_enr_res

        # RPC returns claimed state
        self.mock_supabase.rpc.return_value.execute.return_value = MagicMock(data=[claimed_state])

        with patch("campaigns.backend.services.elein_orchestrator.is_working_hours", return_value=True), \
             patch.object(self.orchestrator, "_workspace_has_credits", return_value=True):
            res = self.orchestrator.process_pending_leads()

        # Check leads table mock was never called with .in_("id", [])
        leads_mock = get_table_mock("leads")
        for call_item in leads_mock.select.return_value.in_.call_args_list:
            args, _ = call_item
            if len(args) >= 2:
                self.assertTrue(len(args[1]) > 0, f"Leads query fired with empty array: {args}")

        # Check campaign_nodes mock was never called with .in_("campaign_version_id", [])
        nodes_mock = get_table_mock("campaign_nodes")
        for call_item in nodes_mock.select.return_value.in_.call_args_list:
            args, _ = call_item
            if len(args) >= 2:
                self.assertTrue(len(args[1]) > 0, f"Nodes query fired with empty array: {args}")

    def test_layer0_process_lead_scopes_lead_and_message_queries_to_workspace(self):
        """
        Layer 0: Verifies that in process_lead, lead status check and messages reply lookup
        are strictly scoped to the workspace_id.
        """
        lead_table_mock = MagicMock()
        lead_select_mock = MagicMock()
        lead_table_mock.select.return_value = lead_select_mock
        lead_select_mock.eq.return_value = lead_select_mock
        lead_select_mock.execute.return_value = MagicMock(data=[{
            "id": "lead_99",
            "status": "enrolled",
            "email": "lead@target.com",
            "linkedin_url": "https://linkedin.com/in/target",
            "domain": "target.com"
        }])

        msg_table_mock = MagicMock()
        msg_select_mock = MagicMock()
        msg_table_mock.select.return_value = msg_select_mock
        msg_select_mock.eq.return_value = msg_select_mock
        msg_select_mock.or_.return_value = msg_select_mock
        msg_select_mock.gt.return_value = msg_select_mock
        msg_select_mock.limit.return_value = msg_select_mock
        msg_select_mock.execute.return_value = MagicMock(data=[])

        def table_router(tbl):
            if tbl == "leads": return lead_table_mock
            if tbl == "messages": return msg_table_mock
            return MagicMock()

        self.mock_supabase.table.side_effect = table_router

        state = {
            "id": "state_scope_1",
            "workspace_id": "ws_scope_test",
            "campaign_id": "camp_scope_test",
            "opportunity_id": "lead_99",
            "lead_id": "lead_99",
            "current_node_id": "node_msg_1",
            "nodes": [{"id": "node_msg_1", "type": "send_message", "data": {"message": "Hello"}}],
            "edges": [],
            "campaign_metadata": {"stop_on_reply": True}
        }

        with patch.object(self.orchestrator, "execute_node_action", return_value={"status": "success", "branch": "Default"}):
            self.orchestrator.process_lead(state, lease_token="lease_token_1")

        # Assert leads table query was scoped to workspace_id
        lead_calls = [c[0] for c in lead_select_mock.eq.call_args_list]
        self.assertIn(("workspace_id", "ws_scope_test"), lead_calls)
        self.assertIn(("id", "lead_99"), lead_calls)

        # Assert messages table query was scoped to workspace_id
        msg_calls = [c[0] for c in msg_select_mock.eq.call_args_list]
        self.assertIn(("workspace_id", "ws_scope_test"), msg_calls)
        self.assertIn(("lead_id", "lead_99"), msg_calls)

    # =========================================================================
    # LAYER 1: ENVIRONMENTAL FAILURE ANALYSIS
    # =========================================================================

    def test_layer1_rescheduling_outside_working_hours_preserves_operator_pause(self):
        """
        Layer 1: Environmental Failure: If a lead execution state is paused by an operator while
        poll_due_leads is processing outside working hours, the update query MUST include
        .neq('status', 'paused') to avoid unpausing the lead.
        """
        camp_mock = MagicMock()
        camp_mock.data = [{
            "id": "camp_2",
            "metadata": {"enforce_working_hours": True, "schedule": {"days": [1, 2, 3, 4, 5], "start": "09:00", "end": "17:00"}},
            "workspace_id": self.workspace_id,
            "status": "ACTIVE"
        }]

        claimed_state = {
            "id": "state_outside_hrs",
            "campaign_id": "camp_2",
            "enrollment_id": "enr_2",
            "current_node_id": "node_1",
            "status": "pending",
            "next_run_at": datetime.now(timezone.utc).isoformat(),
            "updated_at": datetime.now(timezone.utc).isoformat(),
            "attempts": 0,
            "max_attempts": 5,
            "variables": {},
            "lease_token": "token_outside_hrs"
        }

        mock_enr = MagicMock(data=[{
            "id": "enr_2",
            "campaign_id": "camp_2",
            "lead_id": "lead_2",
            "campaign_version_id": "ver_2",
            "workspace_id": self.workspace_id,
            "account_id": "acc_2"
        }])

        state_update_mock = MagicMock()
        state_update_mock.update.return_value = state_update_mock
        state_update_mock.eq.return_value = state_update_mock
        state_update_mock.neq.return_value = state_update_mock
        state_update_mock.execute.return_value = MagicMock(data=[{"id": "state_outside_hrs"}])

        def table_router(tbl):
            if tbl == "campaigns":
                m = MagicMock()
                m.select.return_value.eq.return_value.execute.return_value = camp_mock
                return m
            if tbl == "workspaces":
                m = MagicMock()
                m.select.return_value.in_.return_value.execute.return_value = MagicMock(data=[{"id": self.workspace_id, "status": "active"}])
                return m
            if tbl == "campaign_enrollments":
                m = MagicMock()
                m.select.return_value.in_.return_value.execute.return_value = mock_enr
                return m
            if tbl == "leads":
                m = MagicMock()
                m.select.return_value.in_.return_value.execute.return_value = MagicMock(data=[{"id": "lead_2", "timezone": "UTC"}])
                return m
            if tbl in ("campaign_nodes", "campaign_edges"):
                m = MagicMock()
                m.select.return_value.in_.return_value.execute.return_value = MagicMock(data=[])
                return m
            if tbl == "campaign_execution_states":
                return state_update_mock
            return MagicMock()

        self.mock_supabase.table.side_effect = table_router
        self.mock_supabase.rpc.return_value.execute.return_value = MagicMock(data=[claimed_state])

        # Simulate currently OUTSIDE working hours
        with patch("campaigns.backend.services.elein_orchestrator.is_working_hours", return_value=False), \
             patch.object(self.orchestrator, "_workspace_has_credits", return_value=True):
            self.orchestrator.process_pending_leads()

        # Assert update had .neq("status", "paused")
        neq_calls = [c[0] for c in state_update_mock.neq.call_args_list]
        self.assertIn(("status", "paused"), neq_calls)

    def test_layer1_credit_preflight_clears_lease_token_on_pause(self):
        """
        Layer 1: Environmental Failure: When a workspace has exhausted credits, pausing the execution
        state MUST clear lease_token and lease_expires_at so the state does not remain locked.
        """
        camp_mock = MagicMock()
        camp_mock.data = [{
            "id": "camp_credits",
            "metadata": {},
            "workspace_id": "ws_no_credits",
            "status": "ACTIVE"
        }]

        claimed_state = {
            "id": "state_no_credits",
            "campaign_id": "camp_credits",
            "enrollment_id": "enr_credits",
            "current_node_id": "node_1",
            "status": "pending",
            "next_run_at": datetime.now(timezone.utc).isoformat(),
            "updated_at": datetime.now(timezone.utc).isoformat(),
            "attempts": 0,
            "max_attempts": 5,
            "variables": {},
            "lease_token": "token_nocredits_123"
        }

        mock_enr = MagicMock(data=[{
            "id": "enr_credits",
            "campaign_id": "camp_credits",
            "lead_id": "lead_c",
            "campaign_version_id": "ver_c",
            "workspace_id": "ws_no_credits",
            "account_id": "acc_c"
        }])

        state_update_mock = MagicMock()
        state_update_mock.update.return_value = state_update_mock
        state_update_mock.eq.return_value = state_update_mock
        state_update_mock.execute.return_value = MagicMock(data=[{"id": "state_no_credits"}])

        def table_router(tbl):
            if tbl == "campaigns":
                m = MagicMock()
                m.select.return_value.eq.return_value.execute.return_value = camp_mock
                return m
            if tbl == "workspaces":
                m = MagicMock()
                m.select.return_value.in_.return_value.execute.return_value = MagicMock(data=[{"id": "ws_no_credits", "status": "active"}])
                return m
            if tbl == "campaign_enrollments":
                m = MagicMock()
                m.select.return_value.in_.return_value.execute.return_value = mock_enr
                return m
            if tbl == "campaign_execution_states":
                return state_update_mock
            return MagicMock()

        self.mock_supabase.table.side_effect = table_router
        self.mock_supabase.rpc.return_value.execute.return_value = MagicMock(data=[claimed_state])

        # Workspace has no credits
        with patch.object(self.orchestrator, "_workspace_has_credits", return_value=False):
            self.orchestrator.process_pending_leads()

        # Check update payload had lease_token=None, lease_expires_at=None, next_run_at=None
        update_args = state_update_mock.update.call_args[0][0]
        self.assertEqual(update_args.get("status"), "paused")
        self.assertIsNone(update_args.get("next_run_at"))
        self.assertIsNone(update_args.get("lease_token"))
        self.assertIsNone(update_args.get("lease_expires_at"))

    def test_layer1_disconnected_account_failover_updates_sender_locks(self):
        """
        Layer 1: Environmental Failure: When an account reports 'account_disconnected' and successfully
        fails over to an active backup account, campaign_lead_sender_locks MUST be updated
        to prevent downstream nodes from reverting to the disconnected sender.
        """
        locks_mock = MagicMock()
        locks_mock.upsert.return_value = locks_mock
        locks_mock.execute.return_value = MagicMock(data=[])

        enr_mock = MagicMock()
        enr_mock.update.return_value = enr_mock
        enr_mock.eq.return_value = enr_mock
        enr_mock.execute.return_value = MagicMock(data=[])

        camp_acc_mock = MagicMock()
        camp_acc_mock.select.return_value = camp_acc_mock
        camp_acc_mock.eq.return_value = camp_acc_mock
        camp_acc_mock.neq.return_value = camp_acc_mock
        camp_acc_mock.limit.return_value = camp_acc_mock
        camp_acc_mock.execute.return_value = MagicMock(data=[{"account_id": "backup_acc_99"}])

        camp_mock = MagicMock()
        camp_mock.select.return_value = camp_mock
        camp_mock.eq.return_value = camp_mock
        camp_mock.execute.return_value = MagicMock(data=[{"id": "camp_failover_1", "status": "ACTIVE"}])

        def table_router(tbl):
            if tbl == "campaign_lead_sender_locks": return locks_mock
            if tbl == "campaign_enrollments": return enr_mock
            if tbl == "campaign_accounts": return camp_acc_mock
            if tbl == "campaigns": return camp_mock
            m = MagicMock()
            m.select.return_value = m
            m.eq.return_value = m
            m.or_.return_value = m
            m.gt.return_value = m
            m.limit.return_value = m
            m.update.return_value = m
            m.execute.return_value = MagicMock(data=[])
            return m

        self.mock_supabase.table.side_effect = table_router

        state = {
            "id": "state_disc_1",
            "workspace_id": "ws_failover_1",
            "campaign_id": "camp_failover_1",
            "opportunity_id": "lead_failover_1",
            "enrollment_id": "enr_failover_1",
            "account_id": "broken_acc_1",
            "current_node_id": "node_send_1",
            "nodes": [{"id": "node_send_1", "type": "send_message", "data": {"message": "Hello"}}],
            "edges": [],
            "campaign_metadata": {"stop_on_reply": False}
        }

        # Mock action returning account_disconnected
        with patch.object(self.orchestrator, "execute_node_action", return_value={"status": "account_disconnected", "account_id": "broken_acc_1"}), \
             patch.object(self.orchestrator, "update_state", return_value=True):
            self.orchestrator.process_lead(state, lease_token="lease_disc_123")

        # Assert locks table upsert was called with the backup account and scoped to workspace
        locks_mock.upsert.assert_called_once()
        upsert_payload = locks_mock.upsert.call_args[0][0]
        self.assertEqual(upsert_payload["workspace_id"], "ws_failover_1")
        self.assertEqual(upsert_payload["campaign_id"], "camp_failover_1")
        self.assertEqual(upsert_payload["lead_id"], "lead_failover_1")
        self.assertEqual(upsert_payload["account_id"], "backup_acc_99")

    # =========================================================================
    # LAYER 2: HUMAN PARANOIA
    # =========================================================================

    def test_layer2_sequence_completion_sync_strictly_scoped_to_tenant(self):
        """
        Layer 2: Human Paranoia: When a sequence completes, both campaign_enrollments and leads
        completion updates MUST be strictly scoped to workspace_id.
        """
        enr_table_mock = MagicMock()
        enr_upd_mock = MagicMock()
        enr_sel_mock = MagicMock()
        enr_table_mock.update.return_value = enr_upd_mock
        enr_table_mock.select.return_value = enr_sel_mock
        enr_upd_mock.eq.return_value = enr_upd_mock
        enr_upd_mock.execute.return_value = MagicMock(data=[])
        enr_sel_mock.eq.return_value = enr_sel_mock
        enr_sel_mock.execute.return_value = MagicMock(data=[{
            "lead_id": "lead_comp_1",
            "workspace_id": "ws_comp_1"
        }])

        lead_table_mock = MagicMock()
        lead_sel_mock = MagicMock()
        lead_upd_mock = MagicMock()
        lead_table_mock.select.return_value = lead_sel_mock
        lead_table_mock.update.return_value = lead_upd_mock
        lead_sel_mock.eq.return_value = lead_sel_mock
        lead_sel_mock.execute.return_value = MagicMock(data=[{"status": "in_campaign"}])
        lead_upd_mock.eq.return_value = lead_upd_mock
        lead_upd_mock.execute.return_value = MagicMock(data=[])

        def table_router(tbl):
            if tbl == "campaign_enrollments": return enr_table_mock
            if tbl == "leads": return lead_table_mock
            m = MagicMock()
            m.update.return_value.eq.return_value.neq.return_value.execute.return_value = MagicMock(data=[{"id": "st_comp"}])
            return m

        self.mock_supabase.table.side_effect = table_router
        self.orchestrator.workspace_id = "ws_comp_1"

        # RPC succeeds
        self.mock_supabase.rpc.return_value.execute.return_value = MagicMock(data=True)

        res = self.orchestrator.update_state(
            state_id="state_comp_1",
            node_id=None,
            status="completed",
            next_run_at=None,
            lease_token="lease_comp_123",
            enrollment_id="enr_comp_1"
        )
        self.assertTrue(res)

        # Assert campaign_enrollments update was scoped to workspace_id
        enr_calls = [c[0] for c in enr_upd_mock.eq.call_args_list]
        self.assertIn(("workspace_id", "ws_comp_1"), enr_calls)
        self.assertIn(("id", "enr_comp_1"), enr_calls)

        # Assert leads table update was scoped to workspace_id
        lead_calls = [c[0] for c in lead_upd_mock.eq.call_args_list]
        self.assertIn(("workspace_id", "ws_comp_1"), lead_calls)
        self.assertIn(("id", "lead_comp_1"), lead_calls)


if __name__ == "__main__":
    unittest.main()
