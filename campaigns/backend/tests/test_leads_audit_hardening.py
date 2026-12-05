import asyncio
import os
import sys
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "../../..")))

from leads.backend.routers.leads import export_leads_in_list
from leads.backend.services.lead_ingestion_service import execute_bulk_import_leads
from leads.backend.services.lead_segmentation_service import (
    evaluate_lead_against_rules,
    sync_dynamic_segment_members,
    validate_dynamic_rule_config,
)
from leads.backend.services.suppression_service import add_suppression_entries_bulk


def test_export_leads_fail_closed_outside_pytest_when_user_id_missing():
    supabase = MagicMock()
    orig = os.environ.pop("PYTEST_CURRENT_TEST", None)
    try:
        with pytest.raises(HTTPException) as exc_info:
            asyncio.run(
                export_leads_in_list(
                    list_id="list-1",
                    selected_ids=None,
                    supabase=supabase,
                    workspace_id="ws-1",
                    user_id=None,
                )
            )
        assert exc_info.value.status_code == 403
    finally:
        if orig is not None:
            os.environ["PYTEST_CURRENT_TEST"] = orig


def test_export_leads_uses_normalize_tier_plan_fallback():
    supabase = MagicMock()
    list_exec = MagicMock(data={"id": "list-1", "name": "VIP", "workspace_id": "ws-1"})
    mem_exec = MagicMock(data=[{"role": "owner"}])
    ws_exec = MagicMock(data={"owner_id": "user-1", "tier": None, "plan": "pro"})
    leads_exec = MagicMock(data=[{"id": "lead-1", "email": "alice@example.com", "phone": "+15551234567"}])

    def table_side_effect(name):
        t = MagicMock()
        chain = MagicMock()
        t.select.return_value = chain
        chain.eq.return_value = chain
        chain.in_.return_value = chain
        chain.limit.return_value = chain
        chain.maybe_single.return_value = chain
        chain.single.return_value = chain
        chain.order.return_value = chain
        chain.range.return_value = chain
        if name == "lead_lists":
            chain.execute = AsyncMock(return_value=list_exec)
        elif name == "workspace_members":
            chain.execute = AsyncMock(return_value=mem_exec)
        elif name == "workspaces":
            chain.execute = AsyncMock(return_value=ws_exec)
        elif name == "leads":
            chain.execute = AsyncMock(return_value=leads_exec)
        return t

    supabase.table.side_effect = table_side_effect
    res = asyncio.run(
        export_leads_in_list(
            list_id="list-1",
            selected_ids=None,
            supabase=supabase,
            workspace_id="ws-1",
            user_id="user-1",
        )
    )
    assert res["tier"] == "PRO"
    assert res["data"][0]["email"] == "alice@example.com"


def test_suppression_duplicate_empty_upsert_does_not_increment_inserted_count():
    supabase = MagicMock()
    upsert_chain = MagicMock()
    upsert_chain.execute.return_value = MagicMock(data=[])
    supabase.table.return_value.upsert.return_value = upsert_chain

    res = add_suppression_entries_bulk(
        supabase=supabase,
        workspace_id="ws-1",
        entries=[{"email": "dup@example.com"}],
        trigger_retroactive_purge=False,
    )
    assert res["inserted_count"] == 0


def test_segmentation_supports_nested_groups_and_gt_lt_operators():
    rules = {
        "match_type": "ALL",
        "conditions": [
            {"field": "intent_score", "operator": "gte", "value": 80},
            {
                "operator": "or",
                "conditions": [
                    {"field": "seniority", "operator": "equals", "value": "vp"},
                    {"field": "seniority", "operator": "equals", "value": "founder"},
                ],
            },
        ],
    }
    validate_dynamic_rule_config(rules)
    assert evaluate_lead_against_rules({"social_intent_score": 85, "seniority": "founder"}, rules) is True
    assert evaluate_lead_against_rules({"social_intent_score": 70, "seniority": "founder"}, rules) is False


def test_sync_dynamic_segment_skips_quarantined_and_dnc_leads():
    supabase = MagicMock()
    list_row = {
        "id": "list-1",
        "name": "Dynamic VPs",
        "workspace_id": "ws-1",
        "type": "dynamic",
        "metadata": {
            "dynamic_rules": {
                "match_type": "ALL",
                "conditions": [{"field": "seniority", "operator": "equals", "value": "vp"}],
            }
        },
    }
    leads_data = [
        {"id": "lead-ok", "seniority": "vp", "status": "ACTIVE"},
        {"id": "lead-q", "seniority": "vp", "status": "QUARANTINED"},
        {"id": "lead-dnc", "seniority": "vp", "status": "DO_NOT_CONTACT"},
    ]

    inserted_payloads = []

    def table_side_effect(name):
        t = MagicMock()
        chain = MagicMock()
        t.select.return_value = chain
        t.insert.side_effect = lambda payload: inserted_payloads.append((name, payload)) or MagicMock(
            execute=MagicMock(return_value=MagicMock(data=payload))
        )
        t.upsert.side_effect = lambda payload, **kw: inserted_payloads.append((name, payload)) or MagicMock(
            execute=MagicMock(return_value=MagicMock(data=payload))
        )
        t.update.return_value = chain
        t.delete.return_value = chain
        chain.eq.return_value = chain
        chain.in_.return_value = chain
        chain.range.return_value = chain
        chain.limit.return_value = chain
        if name == "lead_lists":
            chain.execute.return_value = MagicMock(data=[list_row])
        elif name == "leads":
            chain.execute.side_effect = [MagicMock(data=leads_data), MagicMock(data=[])]
        elif name == "list_members":
            chain.execute.return_value = MagicMock(data=[])
        return t

    supabase.table.side_effect = table_side_effect
    res = sync_dynamic_segment_members("list-1", "ws-1", supabase, auto_enroll=False)
    assert res["added_to_list"] == 1
    member_inserts = [p for n, p in inserted_payloads if n == "list_members"]
    assert len(member_inserts) == 1
    assert [row["opportunity_id"] for row in member_inserts[0]] == ["lead-ok"]


def test_ingest_leads_batch_title_and_headline_fallbacks():
    supabase = MagicMock()
    captured_rpc = []

    def rpc_side_effect(fn_name, payload):
        captured_rpc.append((fn_name, payload))
        return MagicMock(execute=MagicMock(return_value=MagicMock(data={"inserted_count": 2, "duplicate_count": 0})))

    supabase.rpc.side_effect = rpc_side_effect

    def table_side_effect(name):
        t = MagicMock()
        chain = MagicMock()
        t.select.return_value = chain
        chain.eq.return_value = chain
        chain.in_.return_value = chain
        chain.limit.return_value = chain
        if name == "workspaces":
            chain.execute.return_value = MagicMock(data=[{"tier": "PRO", "plan": "pro"}])
        elif name == "leads":
            chain.execute.return_value = MagicMock(data=[], count=0)
        else:
            chain.execute.return_value = MagicMock(data=[])
        return t

    supabase.table.side_effect = table_side_effect
    execute_bulk_import_leads(
        supabase=supabase,
        workspace_id="ws-1",
        list_id="list-1",
        leads=[
            {"title": "VP Sales", "email": "a@example.com"},
            {"headline": "CTO at Acme", "email": "b@example.com"},
        ],
    )
    assert len(captured_rpc) == 1
    titles = [r["job_title"] for r in captured_rpc[0][1]["p_leads"]]
    assert titles == ["VP Sales", "CTO at Acme"]
