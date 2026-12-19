import pytest
from unittest.mock import MagicMock
from fastapi import HTTPException

from campaigns.backend.schemas.elein import CampaignCreate
from campaigns.backend.routers.elein import (
    run_campaign_preflight_audit,
    validate_campaign_node_entitlements,
)


def _mock_preflight_supabase(
    accounts_data=None,
    lead_list_data=None,
    tier="FREE",
    credit_balance=100,
):
    sb = MagicMock()

    def table_side_effect(table_name):
        tbl = MagicMock()
        for m in ("select", "eq", "in_", "limit", "order", "neq"):
            getattr(tbl, m).return_value = tbl

        if table_name == "accounts":
            tbl.execute.return_value = MagicMock(data=accounts_data if accounts_data is not None else [])
        elif table_name == "lead_lists":
            tbl.execute.return_value = MagicMock(data=lead_list_data if lead_list_data is not None else [])
        elif table_name == "workspaces":
            tbl.execute.return_value = MagicMock(data=[{"tier": tier}])
        elif table_name == "campaign_enrollments":
            tbl.execute.return_value = MagicMock(data=[], count=0)
        else:
            tbl.execute.return_value = MagicMock(data=[])
        return tbl

    sb.table.side_effect = table_side_effect
    rpc_mock = MagicMock()
    rpc_mock.execute.return_value = MagicMock(data=credit_balance)
    sb.rpc.return_value = rpc_mock
    return sb


def _sample_nodes():
    return [
        {
            "id": "n1",
            "type": "connection_request",
            "data": {"note_strategy": "No note", "delayDays": 0},
            "position": {"x": 0, "y": 0},
        }
    ]


class TestSteps1To4ParanoiaRegressions:
    def test_campaign_create_accepts_top_level_exclude_list_id(self):
        payload = CampaignCreate(
            name="Q4 Outreach",
            nodes=_sample_nodes(),
            edges=[],
            lead_list_id="list-1",
            exclude_list_id="list-exclude-99",
        )
        assert payload.exclude_list_id == "list-exclude-99"

    def test_preflight_blocks_importing_and_failed_lead_lists(self):
        accounts = [{"id": "acc-1", "name": "Alice", "status": "ACTIVE", "is_active": True, "session_cookies_encrypted": b"enc"}]

        for sentinel, expected_substr in [(-1, "still importing"), (-2, "failed to import")]:
            sb = _mock_preflight_supabase(
                accounts_data=accounts,
                lead_list_data=[{"id": "ll-1", "name": "Importing List", "row_count": sentinel, "workspace_id": "ws-1"}],
                tier="PRO",
            )
            res = run_campaign_preflight_audit(
                supabase=sb,
                workspace_id="ws-1",
                campaign_name="Test Campaign",
                nodes_raw=_sample_nodes(),
                edges_raw=[],
                sender_ids=["acc-1"],
                lead_list_id="ll-1",
            )
            assert res["can_launch"] is False
            assert any(expected_substr in err.lower() for err in res["critical_errors"])

    def test_preflight_accepts_pending_and_legacy_empty_status_but_rejects_missing_session(self):
        lead_lists = [{"id": "ll-1", "name": "Founders", "row_count": 25, "workspace_id": "ws-1"}]

        # PENDING + valid session => passes
        sb_pending = _mock_preflight_supabase(
            accounts_data=[{"id": "acc-p", "name": "Warmup", "status": "PENDING", "is_active": True, "session_cookies_encrypted": b"enc"}],
            lead_list_data=lead_lists,
            tier="PRO",
        )
        res_pending = run_campaign_preflight_audit(
            supabase=sb_pending,
            workspace_id="ws-1",
            campaign_name="Pending Test",
            nodes_raw=_sample_nodes(),
            edges_raw=[],
            sender_ids=["acc-p"],
            lead_list_id="ll-1",
        )
        assert res_pending["can_launch"] is True

        # Legacy empty status + valid session => passes
        sb_legacy = _mock_preflight_supabase(
            accounts_data=[{"id": "acc-l", "name": "Legacy", "status": "", "is_active": True, "session_cookies_encrypted": b"enc"}],
            lead_list_data=lead_lists,
            tier="PRO",
        )
        res_legacy = run_campaign_preflight_audit(
            supabase=sb_legacy,
            workspace_id="ws-1",
            campaign_name="Legacy Test",
            nodes_raw=_sample_nodes(),
            edges_raw=[],
            sender_ids=["acc-l"],
            lead_list_id="ll-1",
        )
        assert res_legacy["can_launch"] is True

        # Empty session_cookies_encrypted => fails
        sb_no_cookie = _mock_preflight_supabase(
            accounts_data=[{"id": "acc-bad", "name": "Dead Cookie", "status": "ACTIVE", "is_active": True, "session_cookies_encrypted": None}],
            lead_list_data=lead_lists,
            tier="PRO",
        )
        res_bad = run_campaign_preflight_audit(
            supabase=sb_no_cookie,
            workspace_id="ws-1",
            campaign_name="Dead Cookie Test",
            nodes_raw=_sample_nodes(),
            edges_raw=[],
            sender_ids=["acc-bad"],
            lead_list_id="ll-1",
        )
        assert res_bad["can_launch"] is False

    def test_preflight_blocks_free_tier_ai_sto_and_inverted_hours_without_contradiction(self):
        accounts = [{"id": "acc-1", "name": "Alice", "status": "ACTIVE", "is_active": True, "session_cookies_encrypted": b"enc"}]
        lead_lists = [{"id": "ll-1", "name": "Founders", "row_count": 25, "workspace_id": "ws-1"}]

        # Free tier + ai_sto => fails
        sb_sto = _mock_preflight_supabase(accounts_data=accounts, lead_list_data=lead_lists, tier="FREE")
        res_sto = run_campaign_preflight_audit(
            supabase=sb_sto,
            workspace_id="ws-1",
            campaign_name="STO Test",
            nodes_raw=_sample_nodes(),
            edges_raw=[],
            sender_ids=["acc-1"],
            lead_list_id="ll-1",
            schedule={"mode": "ai_sto", "start_hour": 9, "end_hour": 17},
        )
        assert res_sto["can_launch"] is False
        assert any("Send-Time Optimization" in err for err in res_sto["critical_errors"])

        # Inverted hours => fails and does NOT emit contradictory "Active window:" detail
        sb_inv = _mock_preflight_supabase(accounts_data=accounts, lead_list_data=lead_lists, tier="PRO")
        res_inv = run_campaign_preflight_audit(
            supabase=sb_inv,
            workspace_id="ws-1",
            campaign_name="Inverted Hours Test",
            nodes_raw=_sample_nodes(),
            edges_raw=[],
            sender_ids=["acc-1"],
            lead_list_id="ll-1",
            schedule={"mode": "campaign_timezone", "startTime": "17:00", "endTime": "09:00", "start_hour": 17, "end_hour": 9},
        )
        assert res_inv["can_launch"] is False
        warmup_check = next(c for c in res_inv["checks"] if c["id"] == "warmup")
        assert not any(d.startswith("Active window:") for d in warmup_check["details"])

    def test_validate_entitlements_blocks_free_tier_weekend_sending(self):
        with pytest.raises(HTTPException) as exc:
            validate_campaign_node_entitlements(
                _sample_nodes(),
                "FREE",
                metadata={"weekend_sending_enabled": True, "schedule": {"weekend_sending": True}},
            )
        assert exc.value.status_code == 403
        assert "Weekend" in str(exc.value.detail)

    def test_preflight_blocks_same_and_deleted_exclude_list(self):
        accounts = [{"id": "acc-1", "name": "Alice", "status": "ACTIVE", "is_active": True, "session_cookies_encrypted": b"enc"}]
        lead_lists = [{"id": "ll-1", "name": "Founders", "row_count": 25, "workspace_id": "ws-1"}]

        # Self-collision: exclude_list_id == lead_list_id
        sb_same = _mock_preflight_supabase(accounts_data=accounts, lead_list_data=lead_lists, tier="PRO")
        res_same = run_campaign_preflight_audit(
            supabase=sb_same,
            workspace_id="ws-1",
            campaign_name="Same Exclude Test",
            nodes_raw=_sample_nodes(),
            edges_raw=[],
            sender_ids=["acc-1"],
            lead_list_id="ll-1",
            exclude_list_id="ll-1",
        )
        assert res_same["can_launch"] is False
        assert any("same as the target lead list" in err.lower() for err in res_same["critical_errors"])

        # Deleted exclude list: lead_lists query returns ll-1 for target list and [] for ll-deleted
        sb_del = _mock_preflight_supabase(accounts_data=accounts, lead_list_data=lead_lists, tier="PRO")
        orig_side_effect = sb_del.table.side_effect

        def custom_table(name):
            tbl = orig_side_effect(name)
            if name == "lead_lists":
                queried_id = {"val": None}
                def track_eq(col, val):
                    if col == "id":
                        queried_id["val"] = val
                    return tbl

                tbl.eq.side_effect = track_eq
                tbl.execute.side_effect = lambda: MagicMock(
                    data=lead_lists if queried_id["val"] == "ll-1" else []
                )
            return tbl

        sb_del.table.side_effect = custom_table
        res_del = run_campaign_preflight_audit(
            supabase=sb_del,
            workspace_id="ws-1",
            campaign_name="Deleted Exclude Test",
            nodes_raw=_sample_nodes(),
            edges_raw=[],
            sender_ids=["acc-1"],
            lead_list_id="ll-1",
            exclude_list_id="ll-deleted",
        )
        assert res_del["can_launch"] is False
        assert any("exclude list was deleted" in err.lower() for err in res_del["critical_errors"])

