"""
==============================================================================
CRUCIBLE TEST SUITE: FLAW SEC-02 & SEC-03
MULTI-TENANT LEAD MUTATION & CROSS-TENANT PII / INBOUND MESSAGE LEAKAGE
==============================================================================
Architecture: Sovereign Paranoid Framework (Three-Layer Architecture)
- Layer 0: Foundational Layer (Workspace scoping on all leads/messages queries, open profile isolation)
- Layer 1: Environmental Failure Analysis (Foreign lead ID trapping, pre-dispatch scoping, contacted status sync)
- Layer 2: Human Paranoia (Tenant isolation on AI circuit breakers, missing workspace safety)
"""

import pytest
from unittest.mock import MagicMock, patch

from campaigns.backend.services.elein_executor import EleInNodeExecutor, Branch


# ============================================================================
# LAYER 0: THE FOUNDATIONAL LAYER
# ============================================================================

def test_layer0_open_profile_shared_url_does_not_mutate_other_workspaces():
    """
    Layer 0: Verifies that when a lead is identified as Open Profile,
    the update query on the leads table is strictly scoped with workspace_id,
    preventing mutations to other tenants tracking the same LinkedIn URL.
    """
    mock_supabase = MagicMock()
    mock_supabase.rpc.return_value.execute.return_value.data = {"success": True}
    mock_table = MagicMock()
    mock_select = MagicMock()
    mock_update = MagicMock()
    
    mock_supabase.table.return_value = mock_table
    mock_table.select.return_value = mock_select
    mock_table.update.return_value = mock_update
    
    mock_select.eq.return_value = mock_select
    mock_select.execute.return_value = MagicMock(data=[])
    
    mock_update.eq.return_value = mock_update
    mock_update.execute.return_value = MagicMock(data=[])
    
    mock_worker = MagicMock()
    mock_worker.check_open_profile.return_value = {"status": "success", "branch": "Open", "open": True}
    
    workspace_a = "ws-tenant-alpha"
    executor_a = EleInNodeExecutor(
        worker=mock_worker,
        supabase=mock_supabase,
        workspace_id=workspace_a,
    )
    
    shared_url = "https://www.linkedin.com/in/shared-executive-42"
    data = {"lead_id": "lead-alpha-1"}
    
    res = executor_a.handle_open_profile_check(data, linkedin_url=shared_url)
    assert res.get("branch") == "Open"
    assert res.get("open") is True
    
    # Assert that mock_update.eq was called with workspace_id == workspace_a
    update_arg_calls = [c[0] for c in mock_update.eq.call_args_list]
    assert ("workspace_id", workspace_a) in update_arg_calls
    assert ("id", "lead-alpha-1") in update_arg_calls


def test_layer0_open_profile_url_only_update_strictly_scoped_to_workspace():
    """
    Layer 0: Verifies that when lead_id is absent and update occurs via linkedin_url,
    the update query STILL includes .eq('workspace_id', self.workspace_id).
    """
    mock_supabase = MagicMock()
    mock_supabase.rpc.return_value.execute.return_value.data = {"success": True}
    mock_table = MagicMock()
    mock_select = MagicMock()
    mock_update = MagicMock()
    
    mock_supabase.table.return_value = mock_table
    mock_table.select.return_value = mock_select
    mock_table.update.return_value = mock_update
    
    mock_select.eq.return_value = mock_select
    mock_select.execute.return_value = MagicMock(data=[])
    
    mock_update.eq.return_value = mock_update
    mock_update.execute.return_value = MagicMock(data=[])
    
    mock_worker = MagicMock()
    mock_worker.check_open_profile.return_value = {"status": "success", "branch": "Open", "open": True}
    
    workspace_b = "ws-tenant-beta"
    executor_b = EleInNodeExecutor(
        worker=mock_worker,
        supabase=mock_supabase,
        workspace_id=workspace_b,
    )
    
    shared_url = "https://www.linkedin.com/in/shared-executive-42"
    # No lead_id passed, only linkedin_url
    data = {}
    
    res = executor_b.handle_open_profile_check(data, linkedin_url=shared_url)
    assert res.get("open") is True
    
    update_arg_calls = [c[0] for c in mock_update.eq.call_args_list]
    assert ("workspace_id", workspace_b) in update_arg_calls
    assert ("linkedin_url", shared_url) in update_arg_calls


def test_layer0_ai_generate_reply_scopes_messages_to_current_workspace():
    """
    Layer 0: Verifies that handle_ai_generate_reply queries the messages table
    strictly filtered by workspace_id, preventing inbound conversation history leakage.
    """
    mock_supabase = MagicMock()
    mock_supabase.rpc.return_value.execute.return_value.data = {"success": True}
    mock_table = MagicMock()
    mock_select = MagicMock()
    
    mock_supabase.table.return_value = mock_table
    mock_table.select.return_value = mock_select
    mock_select.eq.return_value = mock_select
    mock_select.order.return_value = mock_select
    mock_select.limit.return_value = mock_select
    mock_select.execute.return_value = MagicMock(data=[])
    
    workspace_id = "ws-tenant-gamma"
    executor = EleInNodeExecutor(
        supabase=mock_supabase,
        workspace_id=workspace_id,
    )
    
    data = {"lead_id": "lead-gamma-99"}
    res = executor.handle_ai_generate_reply(data, linkedin_url="https://linkedin.com/in/gamma-prospect")
    
    assert res.get("status") == "error"
    assert res.get("error") == "No inbound message found for lead"
    
    select_arg_calls = [c[0] for c in mock_select.eq.call_args_list]
    assert ("workspace_id", workspace_id) in select_arg_calls
    assert ("lead_id", "lead-gamma-99") in select_arg_calls
    assert ("direction", "inbound") in select_arg_calls


def test_layer0_if_connected_does_not_read_foreign_lead_status():
    """
    Layer 0: Verifies that handle_if_connected queries the leads table
    with .eq('workspace_id', self.workspace_id) and does not execute unscoped queries.
    """
    mock_supabase = MagicMock()
    mock_supabase.rpc.return_value.execute.return_value.data = {"success": True}
    mock_table = MagicMock()
    mock_select = MagicMock()
    
    mock_supabase.table.return_value = mock_table
    mock_table.select.return_value = mock_select
    mock_select.eq.return_value = mock_select
    mock_select.execute.return_value = MagicMock(data=[{"status": "1st", "is_connected": True}])
    
    workspace_id = "ws-tenant-delta"
    executor = EleInNodeExecutor(
        supabase=mock_supabase,
        workspace_id=workspace_id,
    )
    
    data = {"_lead_id": "lead-delta-1"}
    res = executor.handle_if_connected(data, linkedin_url="https://linkedin.com/in/delta-prospect")
    
    assert res.get("status") == "success"
    assert res.get("connected") is True
    assert res.get("branch") == Branch.CONNECTED.value
    
    select_arg_calls = [c[0] for c in mock_select.eq.call_args_list]
    assert ("workspace_id", workspace_id) in select_arg_calls
    assert ("id", "lead-delta-1") in select_arg_calls


# ============================================================================
# LAYER 1: ENVIRONMENTAL FAILURE ANALYSIS
# ============================================================================

def test_layer1_foreign_lead_id_trapped_and_fails_closed():
    """
    Layer 1: Verifies that when a foreign lead ID is supplied (not present in current workspace),
    the scoped query safely returns empty data and the node returns a clean error
    without leaking foreign tenant data or crashing with unhandled exceptions.
    """
    mock_supabase = MagicMock()
    mock_supabase.rpc.return_value.execute.return_value.data = {"success": True}
    mock_table = MagicMock()
    mock_select = MagicMock()
    
    mock_supabase.table.return_value = mock_table
    mock_table.select.return_value = mock_select
    mock_select.eq.return_value = mock_select
    mock_select.order.return_value = mock_select
    mock_select.limit.return_value = mock_select
    # Foreign lead ID yields no rows under this workspace
    mock_select.execute.return_value = MagicMock(data=[])
    
    workspace_id = "ws-tenant-secure"
    executor = EleInNodeExecutor(
        supabase=mock_supabase,
        workspace_id=workspace_id,
    )
    
    # An attacker attempts to read inbound message history for a foreign lead
    data = {"lead_id": "lead-foreign-victim-888"}
    res = executor.handle_ai_generate_reply(data, linkedin_url=None)
    
    assert res.get("status") == "error"
    assert "No inbound message found for lead" in res.get("error")


def test_layer1_outbound_status_contacted_sync_strictly_scoped():
    """
    Layer 1: Verifies that when _log_outbound_message synchronizes a lead status to 'contacted',
    both the select query and update query are strictly scoped to self.workspace_id.
    """
    mock_supabase = MagicMock()
    mock_supabase.rpc.return_value.execute.return_value.data = {"success": True}
    mock_table = MagicMock()
    mock_select = MagicMock()
    mock_update = MagicMock()
    mock_insert = MagicMock()
    
    mock_supabase.table.return_value = mock_table
    mock_table.select.return_value = mock_select
    mock_table.update.return_value = mock_update
    mock_table.insert.return_value = mock_insert
    
    mock_select.eq.return_value = mock_select
    mock_select.execute.return_value = MagicMock(data=[{"status": "enrolled"}])
    
    mock_update.eq.return_value = mock_update
    mock_update.execute.return_value = MagicMock(data=[])
    mock_insert.execute.return_value = MagicMock(data=[])
    
    workspace_id = "ws-tenant-contacted-test"
    executor = EleInNodeExecutor(
        supabase=mock_supabase,
        workspace_id=workspace_id,
    )
    
    data = {"lead_id": "lead-sync-1", "workspace_id": workspace_id}
    with patch("integrations.backend.services.webhook_service.emit_webhook_event"):
        executor._log_outbound_message(data, "Hello from outbound campaign touch!")
    
    # Assert select was scoped to workspace
    select_arg_calls = [c[0] for c in mock_select.eq.call_args_list]
    assert ("workspace_id", workspace_id) in select_arg_calls
    assert ("id", "lead-sync-1") in select_arg_calls
    
    # Assert update was scoped to workspace
    update_arg_calls = [c[0] for c in mock_update.eq.call_args_list]
    assert ("workspace_id", workspace_id) in update_arg_calls
    assert ("id", "lead-sync-1") in update_arg_calls


def test_layer1_waterfall_enrichment_scopes_select_and_update_to_workspace():
    """
    Layer 1: Verifies that handle_waterfall_enrichment queries and updates leads
    strictly scoped to self.workspace_id.
    """
    mock_supabase = MagicMock()
    mock_supabase.rpc.return_value.execute.return_value.data = {"success": True}
    mock_table = MagicMock()
    mock_select = MagicMock()
    mock_update = MagicMock()
    
    mock_supabase.table.return_value = mock_table
    mock_table.select.return_value = mock_select
    mock_table.update.return_value = mock_update
    
    mock_select.eq.return_value = mock_select
    mock_select.limit.return_value = mock_select
    mock_select.execute.return_value = MagicMock(data=[{
        "id": "lead-enrich-1",
        "first_name": "John",
        "last_name": "Doe",
        "domain": "acme.com",
        "email": None
    }])
    
    mock_update.eq.return_value = mock_update
    mock_update.execute.return_value = MagicMock(data=[])
    
    workspace_id = "ws-tenant-enrichment"
    executor = EleInNodeExecutor(
        supabase=mock_supabase,
        workspace_id=workspace_id,
    )
    
    with patch("core.backend.services.credit_service.check_tier_access", return_value=True), \
         patch("integrations.backend.services.email_verifier.EmailVerifier.discover_email", return_value="john.doe@acme.com"):
        data = {"_lead_id": "lead-enrich-1"}
        res = executor.handle_waterfall_enrichment(data, linkedin_url=None)
        
        assert res.get("status") == "success"
        assert res.get("email") == "john.doe@acme.com"
        
        # Verify select scoped to workspace
        select_arg_calls = [c[0] for c in mock_select.eq.call_args_list]
        assert ("workspace_id", workspace_id) in select_arg_calls
        
        # Verify update scoped to workspace
        update_arg_calls = [c[0] for c in mock_update.eq.call_args_list]
        assert ("workspace_id", workspace_id) in update_arg_calls


# ============================================================================
# LAYER 2: HUMAN PARANOIA
# ============================================================================

def test_layer2_ai_circuit_breaker_outbound_count_isolated_by_tenant():
    """
    Layer 2: Human Paranoia: Verifies that the AI Circuit Breaker (max 3 outbound auto-replies)
    counts only messages belonging to the current workspace, preventing foreign tenant touches
    from triggering false circuit breaker pauses on a prospect.
    """
    mock_supabase = MagicMock()
    mock_supabase.rpc.return_value.execute.return_value.data = {"success": True}
    mock_table = MagicMock()
    mock_select = MagicMock()
    
    mock_supabase.table.return_value = mock_table
    mock_table.select.return_value = mock_select
    mock_select.eq.return_value = mock_select
    mock_select.gt.return_value = mock_select
    mock_select.order.return_value = mock_select
    mock_select.limit.return_value = mock_select
    
    # 1. Inbound message exists
    mock_inbound_res = MagicMock(data=[{"message_text": "Sounds interesting, tell me more."}])
    # 2. Outbound message count under current workspace is 1 (well below circuit limit of 3)
    mock_outbound_res = MagicMock(count=1, data=[{"id": "msg-1"}])
    
    mock_select.execute.side_effect = [mock_inbound_res, mock_outbound_res]
    
    workspace_id = "ws-tenant-circuit-test"
    executor = EleInNodeExecutor(
        supabase=mock_supabase,
        workspace_id=workspace_id,
    )
    
    import json
    with patch("knowledge.backend.services.vector_store.SemanticBrain.retrieve", return_value=[]), \
         patch.object(executor, "_get_unified_brain", return_value={"core_value_prop": "Best sales automation"}), \
         patch("knowledge.backend.services.elein_ai_service._run_llm_with_failover", return_value=json.dumps({"reply": "Great! Let's schedule a demo.", "confidence": 9, "grounded_in_knowledge": True})):
        
        data = {"lead_id": "lead-prospect-shared"}
        res = executor.handle_ai_generate_reply(data, linkedin_url="https://linkedin.com/in/prospect-shared")
        
        # Verify circuit breaker query was scoped to workspace_id
        eq_calls = [c[0] for c in mock_select.eq.call_args_list]
        assert ("workspace_id", workspace_id) in eq_calls
        assert ("direction", "outbound") in eq_calls


def test_layer2_handle_sentiment_decision_scopes_leads_to_workspace():
    """
    Layer 2: Verifies that handle_sentiment_decision (if_replied) queries the leads table
    strictly filtered by workspace_id to prevent cross-tenant reply sentiment and text leakage.
    """
    mock_supabase = MagicMock()
    mock_supabase.rpc.return_value.execute.return_value.data = {"success": True}
    mock_table = MagicMock()
    mock_select = MagicMock()
    
    mock_supabase.table.return_value = mock_table
    mock_table.select.return_value = mock_select
    mock_select.eq.return_value = mock_select
    mock_select.execute.return_value = MagicMock(data=[{
        "has_replied": True,
        "last_message_received": "I love your product, let's talk next week!",
        "reply_sentiment": "Positive"
    }])
    
    workspace_id = "ws-tenant-sentiment"
    executor = EleInNodeExecutor(
        supabase=mock_supabase,
        workspace_id=workspace_id,
    )
    
    data = {"_lead_id": "lead-sentiment-1"}
    res = executor.handle_sentiment_decision(data, linkedin_url=None)
    
    assert res.get("status") == "success"
    assert res.get("branch") == Branch.POSITIVE.value
    
    select_arg_calls = [c[0] for c in mock_select.eq.call_args_list]
    assert ("workspace_id", workspace_id) in select_arg_calls
    assert ("id", "lead-sentiment-1") in select_arg_calls
