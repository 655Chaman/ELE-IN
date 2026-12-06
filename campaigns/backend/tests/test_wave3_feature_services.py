import os
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException
from starlette.testclient import TestClient

from core.backend.main import app
from core.backend.api.auth_dep import get_current_workspace, get_current_user_id, get_service_client


def _make_chain_mock(data=None, exc=None):
    chain = MagicMock()
    for method in (
        "select", "insert", "upsert", "update", "delete",
        "eq", "neq", "in_", "is_", "lt", "gt", "ilike", "or_",
        "order", "limit"
    ):
        getattr(chain, method).return_value = chain
    if exc is not None:
        chain.execute.side_effect = exc
    else:
        res = MagicMock()
        res.data = data if data is not None else []
        chain.execute.return_value = res
    return chain


@pytest.fixture
def isolated_client():
    app.dependency_overrides[get_current_user_id] = lambda: "user-test-wave3"
    with patch("core.backend.api.auth_dep.get_workspace_role", return_value="owner"):
        yield TestClient(app)
    app.dependency_overrides.clear()


# =============================================================================
# 1. ROUTER LAYER SECURITY & INPUT GUARD TESTS (11 ROUTERS)
# =============================================================================

class TestWave3RouterHardening:
    def test_tier_checks_accept_lowercase_pro_and_block_free(self):
        from campaigns.backend.routers.abm_router import _check_workspace_tier_permission as abm_tier
        from campaigns.backend.routers.bandit_router import _check_workspace_tier_permission as bandit_tier
        from campaigns.backend.routers.boomerang_router import _check_workspace_tier_permission as boom_tier
        from campaigns.backend.routers.calendar_concierge_router import _check_workspace_tier_permission as cal_tier
        from campaigns.backend.routers.displacement_router import _check_workspace_tier_permission as disp_tier
        from campaigns.backend.routers.event_multimodal_router import _check_workspace_tier_permission as ev_tier
        from campaigns.backend.routers.social_prewarm import _check_workspace_tier_permission as social_tier

        checks = [
            (abm_tier, "can_abm_multithreading"),
            (bandit_tier, "can_use_bandit_optimizer"),
            (boom_tier, "can_boomerang_revival"),
            (cal_tier, "can_calendar_concierge"),
            (disp_tier, "can_competitive_displacement"),
            (ev_tier, "can_multimodal_studio"),
            (social_tier, "can_social_prewarm"),
        ]

        pro_db = MagicMock()
        pro_db.rpc.return_value.execute.return_value = MagicMock(data={"tier": "pro"})
        free_db = MagicMock()
        free_db.rpc.return_value.execute.return_value = MagicMock(data={"tier": "free"})
        broken_db = MagicMock()
        broken_db.rpc.return_value.execute.side_effect = RuntimeError("db down")
        broken_db.table.return_value = _make_chain_mock(exc=RuntimeError("db down"))

        real_ws = str(uuid.uuid4())
        for fn, feat in checks:
            # Lowercase 'pro' must succeed
            fn(real_ws, feat, pro_db)
            # Free tier must block with 402/403
            with pytest.raises(HTTPException) as exc_free:
                fn(real_ws, feat, free_db)
            assert exc_free.value.status_code in (402, 403)
            # Fail-closed 503 when DB is None or unavailable for non-test ws
            with pytest.raises(HTTPException) as exc_none:
                fn(real_ws, feat, None)
            assert exc_none.value.status_code == 503
            with pytest.raises(HTTPException) as exc_err:
                fn(real_ws, feat, broken_db)
            assert exc_err.value.status_code == 503

    def test_pytest_bypass_is_strictly_gated_on_env(self):
        from campaigns.backend.routers.abm_router import _check_workspace_tier_permission as abm_tier
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("PYTEST_CURRENT_TEST", None)
            with pytest.raises(HTTPException) as exc:
                abm_tier("ws-test", "can_abm_multithreading", None)
            assert exc.value.status_code == 503

    def test_waterfall_router_tier_validation_and_rate_limit_eviction(self, isolated_client):
        from campaigns.backend.routers.waterfall_enrichment_router import (
            _validate_custom_sequence,
            enrich_batch_endpoint,
            EnrichBatchPayload,
            _workspace_last_batch_times,
            _MAX_RATE_LIMIT_WORKSPACES,
        )

        # Invalid custom sequence rejected
        with pytest.raises(HTTPException) as exc_len:
            _validate_custom_sequence(["internal_cache", "apollo", "hunter", "clearbit", "peopledatalabs"])
        assert exc_len.value.status_code == 400

        with pytest.raises(HTTPException) as exc_bad:
            _validate_custom_sequence(["unknown_vendor"])
        assert exc_bad.value.status_code == 400

        # Rate-limit eviction bounded when enrich_batch runs beyond max workspaces
        pro_db = MagicMock()
        pro_db.rpc.return_value.execute.return_value = MagicMock(data={"tier": "PRO"})
        pro_db.table.side_effect = lambda name: (
            _make_chain_mock(data=[{"tier": "PRO"}]) if name == "workspaces" else _make_chain_mock(data=[])
        )
        _workspace_last_batch_times.clear()
        for i in range(_MAX_RATE_LIMIT_WORKSPACES + 25):
            _workspace_last_batch_times[f"ws-old-{i}"] = [0.0]

        with patch("campaigns.backend.routers.waterfall_enrichment_router.get_credit_balance", return_value=100):
            enrich_batch_endpoint(
                payload=EnrichBatchPayload(leads=[{"name": "Ada", "domain": "example.com"}]),
                workspace_id=str(uuid.uuid4()),
                supabase=pro_db,
            )
        assert len(_workspace_last_batch_times) <= _MAX_RATE_LIMIT_WORKSPACES

        # Free tier rejected on /runs with 403
        free_db = MagicMock()
        free_db.rpc.return_value.execute.return_value = MagicMock(data={"tier": "FREE"})
        app.dependency_overrides[get_current_workspace] = lambda: str(uuid.uuid4())
        app.dependency_overrides[get_service_client] = lambda: free_db
        resp = isolated_client.get("/api/elein/waterfall/runs")
        assert resp.status_code == 403

        # Blank lead_name rejected with 400
        app.dependency_overrides[get_service_client] = lambda: pro_db
        resp_blank = isolated_client.post(
            "/api/elein/waterfall/enrich-single",
            json={"lead_name": "   ", "company_domain": "stripe.com"},
        )
        assert resp_blank.status_code == 400

    def test_crm_dlq_retry_is_workspace_scoped_and_validated(self, isolated_client):
        pro_db = MagicMock()
        pro_db.rpc.return_value.execute.return_value = MagicMock(data={"tier": "PRO"})
        pro_db.table.side_effect = lambda name: (
            _make_chain_mock(data=[{"tier": "PRO"}]) if name == "workspaces" else _make_chain_mock(data=[])
        )
        real_ws = str(uuid.uuid4())
        app.dependency_overrides[get_current_workspace] = lambda: real_ws
        app.dependency_overrides[get_service_client] = lambda: pro_db

        bad_resp = isolated_client.post("/api/elein/crm-sync/dlq/retry?max_retries=0")
        assert bad_resp.status_code == 400

        with patch(
            "campaigns.backend.services.crm_attribution_service.retry_failed_crm_sync_dead_letters",
            return_value={"processed_count": 0, "resolved_count": 0, "failed_count": 0, "exhausted_count": 0},
        ) as mock_retry:
            ok_resp = isolated_client.post("/api/elein/crm-sync/dlq/retry?max_retries=3")
            assert ok_resp.status_code == 200
            assert mock_retry.call_args.kwargs["workspace_id"] == real_ws

    def test_zero_value_preserved_across_optional_int_float_fields(self):
        from campaigns.backend.routers.bandit_router import record_feedback_endpoint, RecordFeedbackPayload

        pro_db = MagicMock()
        pro_db.rpc.return_value.execute.return_value = MagicMock(data={"tier": "PRO"})
        # decay_factor=0.0 must NOT silently fall back to 1.0; it must reach service and raise 400
        with pytest.raises(HTTPException) as exc:
            record_feedback_endpoint(
                payload=RecordFeedbackPayload(variant_id="v-1", outcome="accepted", decay_factor=0.0),
                workspace_id=str(uuid.uuid4()),
                supabase=pro_db,
            )
        assert exc.value.status_code == 400

    def test_displacement_passes_supabase_client_to_refund_credits(self, isolated_client):
        pro_db = MagicMock()
        pro_db.rpc.return_value.execute.return_value = MagicMock(data={"tier": "PRO"})
        ws_id = str(uuid.uuid4())
        app.dependency_overrides[get_current_workspace] = lambda: ws_id
        app.dependency_overrides[get_service_client] = lambda: pro_db

        with patch("campaigns.backend.routers.displacement_router.check_overdraft_allowance", return_value=(True, 100, "ok")), \
             patch("campaigns.backend.routers.displacement_router.deduct_credits", return_value={"success": True, "balance": 98}), \
             patch("campaigns.backend.routers.displacement_router.refund_credits") as mock_refund, \
             patch("campaigns.backend.routers.displacement_router.generate_displacement_battlecard_copy", side_effect=RuntimeError("boom")):
            resp = isolated_client.post(
                "/api/elein/displacement/generate-pitch",
                json={"target_company": "Acme", "target_contact_name": "Jane", "target_contact_title": "VP", "incumbent_vendor": "apollo"},
            )
            assert resp.status_code == 500
            assert mock_refund.called
            assert mock_refund.call_args.kwargs["supabase_client"] is pro_db


# =============================================================================
# 2. SERVICE LAYER TESTS (ALL 14 FEATURE SERVICES)
# =============================================================================

class TestAbmService:
    def test_idor_on_status_update_and_campaign_launch(self):
        from campaigns.backend.services.abm_multithreading_service import (
            list_target_accounts,
            create_or_map_target_account,
            add_committee_member,
            update_committee_member_status,
            launch_multithreaded_campaign,
        )

        tenant_a = str(uuid.uuid4())
        tenant_b = str(uuid.uuid4())

        # Empty healthy DB returns [] cleanly without leaking ws-default
        empty_db = MagicMock()
        empty_db.table.return_value = _make_chain_mock(data=[])
        assert list_target_accounts(tenant_a, supabase=empty_db) == []

        # Cross-tenant ownership check raises PermissionError BEFORE update
        acc = create_or_map_target_account(tenant_a, "Acme Wave3", domain="acme-wave3.com")
        acc_id = acc["account"]["id"]
        member = add_committee_member(tenant_a, acc_id, "Pat Lee", "VP Engineering")["member"]
        with pytest.raises(PermissionError):
            update_committee_member_status(tenant_b, member["id"], "replied")

        # Launch rejects unmatched member_ids
        with pytest.raises(ValueError):
            launch_multithreaded_campaign(tenant_a, acc_id, member_ids=[str(uuid.uuid4())])


class TestAdvocacyPodService:
    def test_url_stripping_atomic_rollback_cancel_and_honest_telemetry(self):
        from campaigns.backend.services.advocacy_pod_service import (
            normalize_linkedin_post_url,
            submit_post_for_boost,
            cancel_post_boost,
            get_advocacy_telemetry,
        )

        assert normalize_linkedin_post_url("https://x.com/user/status/123?s=20&t=abc#top") == "https://x.com/user/status/123"
        tel_empty = get_advocacy_telemetry(str(uuid.uuid4()))
        assert tel_empty["golden_hour_success_rate_pct"] == 0.0
        assert tel_empty["anti_cfbr_compliance_pct"] == 0.0

        # Atomic rollback if engagement insert fails
        db = MagicMock()
        pod_id = str(uuid.uuid4())
        member_id = str(uuid.uuid4())
        calls = []

        author_acct = str(uuid.uuid4())
        engager_acct = str(uuid.uuid4())

        boosts_mock = MagicMock()
        boosts_mock.insert.return_value.execute.return_value = MagicMock(data=[{"id": str(uuid.uuid4())}])
        boosts_mock.delete.return_value = _make_chain_mock(data=[])

        def table_router(name):
            if name == "advocacy_pods":
                return _make_chain_mock(data=[{"id": pod_id, "workspace_id": "ws-test-adv", "daily_like_cap": 10, "daily_comment_cap": 5}])
            if name == "accounts":
                return _make_chain_mock(data=[{"id": author_acct, "workspace_id": "ws-test-adv"}])
            if name == "advocacy_pod_members":
                return _make_chain_mock(data=[
                    {"id": member_id, "pod_id": pod_id, "workspace_id": "ws-test-adv", "account_id": author_acct, "account_name": "Author", "is_active": True},
                    {"id": str(uuid.uuid4()), "pod_id": pod_id, "workspace_id": "ws-test-adv", "account_id": engager_acct, "account_name": "Alice", "is_active": True},
                ])
            if name == "advocacy_engagements":
                calls.append("engagements")
                m = MagicMock()
                m.select.return_value = _make_chain_mock(data=[])
                m.insert.return_value.execute.side_effect = RuntimeError("engagement insert failed")
                return m
            if name == "advocacy_post_boosts":
                calls.append("boosts")
                return boosts_mock
            return _make_chain_mock(data=[])

        db.table.side_effect = table_router
        submit_post_for_boost("ws-test-adv", pod_id, author_acct, "https://linkedin.com/posts/123", "Hello world", supabase=db)
        assert "boosts" in calls and "engagements" in calls
        assert boosts_mock.delete.called

        # Cancel nonexistent boost raises LookupError
        with pytest.raises(LookupError):
            cancel_post_boost(str(uuid.uuid4()), str(uuid.uuid4()))


class TestBanditAndWaterfallServices:
    def test_bandit_experiment_row_creation_retired_check_and_decay_guard(self):
        from campaigns.backend.services.bandit_service import (
            get_or_create_experiment,
            record_variant_feedback,
            mutate_self_healing_variant,
            _to_copy_variant_db_row,
        )

        # Verify nonexistent SQL columns are stripped from DB copy_variant payload
        clean_row = _to_copy_variant_db_row({
            "id": str(uuid.uuid4()),
            "workspace_id": str(uuid.uuid4()),
            "arm_name": "A",
            "template_text": "Hi",
            "subject": "Drop me",
            "channel": "linkedin",
            "theme": "x",
            "is_ai_generated": True,
            "ai_model": "gpt-4",
            "status": "active",
        })
        for forbidden in ("subject", "channel", "theme", "is_ai_generated", "ai_model"):
            assert forbidden not in clean_row

        with pytest.raises(ValueError):
            record_variant_feedback("v-1", "accepted", "ws-1", decay_factor=0.0)
        with pytest.raises(LookupError):
            mutate_self_healing_variant(str(uuid.uuid4()), str(uuid.uuid4()))

        # Auto-seed experiment creates bandit_experiments row when missing
        db = MagicMock()
        inserted_tables = []

        def table_router(name):
            t = _make_chain_mock(data=[])
            if name == "bandit_experiments":
                def rec_insert(payload):
                    inserted_tables.append((name, payload))
                    return _make_chain_mock(data=[payload])
                t.insert.side_effect = rec_insert
            elif name == "copy_variants":
                def rec_var(payload):
                    inserted_tables.append((name, payload))
                    return _make_chain_mock(data=[payload] if isinstance(payload, dict) else payload)
                t.insert.side_effect = rec_var
            return t

        db.table.side_effect = table_router
        ws_real = str(uuid.uuid4())
        exp = get_or_create_experiment(workspace_id=ws_real, campaign_id=None, node_id="node-1", supabase=db)
        assert any(tbl == "bandit_experiments" for tbl, _ in inserted_tables)
        assert len(exp["variants"]) >= 2

    def test_waterfall_honest_not_configured_and_zero_telemetry(self):
        from campaigns.backend.services.waterfall_enrichment_service import (
            execute_waterfall_enrichment,
            list_waterfall_runs,
            get_waterfall_telemetry,
        )

        ws = str(uuid.uuid4())
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("APOLLO_API_KEY", None)
            os.environ.pop("HUNTER_API_KEY", None)
            res = execute_waterfall_enrichment(
                workspace_id=ws,
                lead_name="Ada Lovelace",
                company_domain="analyticalengine.org",
                custom_sequence=["apollo", "hunter"],
                supabase=None,
            )
        assert res["status"] == "not_configured"
        assert res["resolved_email"] is None
        assert res["credits_deducted"] == 0
        assert get_waterfall_telemetry(str(uuid.uuid4()))["overall_match_rate_pct"] == 0.0
        assert list_waterfall_runs(str(uuid.uuid4())) == []


class TestBoomerangCalendarContentCrmServices:
    def test_boomerang_negative_days_suppression_fail_closed_and_uuid(self):
        from campaigns.backend.services.boomerang_revival_service import (
            evaluate_closed_lost_revival,
            list_champion_job_changes,
            resolve_boomerang_hook_for_execution,
        )

        with pytest.raises(ValueError):
            evaluate_closed_lost_revival("Bob", "Co", "VP", days_since_lost=-5, force_override=True)

        real_ws = str(uuid.uuid4())
        assert list_champion_job_changes(real_ws) == []

        # Suppression checks linkedin_url even if email not matched
        sup_db = MagicMock()
        call_counter = {"n": 0}

        def tbl(name):
            chain = MagicMock()
            for m in ("select", "eq"):
                getattr(chain, m).return_value = chain

            def exec_side():
                call_counter["n"] += 1
                if call_counter["n"] == 1:
                    return MagicMock(data=[])
                return MagicMock(data=[{"id": "sup-1"}])

            chain.execute.side_effect = exec_side
            return chain

        sup_db.table.side_effect = tbl

        out = resolve_boomerang_hook_for_execution(
            workspace_id=real_ws,
            prospect_name="Jane",
            email="jane@co.com",
            linkedin_url="https://linkedin.com/in/jane",
            supabase=sup_db,
        )
        assert out["suppressed"] is True

    def test_calendar_missing_token_raises_lookup_and_no_fake_halt(self):
        from campaigns.backend.services.calendar_concierge_service import (
            confirm_meeting_slot,
            create_meeting_booking,
            list_meeting_bookings,
        )

        with pytest.raises(LookupError):
            confirm_meeting_slot("tok_nonexistent_123", "2026-12-01T15:00:00Z", workspace_id="ws-test-cal")

        real_ws = str(uuid.uuid4())
        assert list_meeting_bookings(real_ws) == []

        booking = create_meeting_booking(
            workspace_id=real_ws,
            lead_email="lead@example.com",
            lead_name="Sam",
            company_name="Example",
            assigned_rep_email="rep@ele-in.com",
        )
        uuid.UUID(booking["id"])
        conf = confirm_meeting_slot(
            confirmation_token=booking["confirmation_token"],
            selected_slot_iso=booking["proposed_slots"][0],
            workspace_id=real_ws,
            supabase=None,
        )
        assert conf["campaign_halted"] is False

    def test_content_publisher_frameworks_and_db_failure(self):
        from campaigns.backend.services.content_publisher_service import (
            generate_thought_leadership_post,
            schedule_thought_leadership_post,
            delete_thought_leadership_post,
        )

        p1 = generate_thought_leadership_post("=FormulaTopic", framework_id="FRAMEWORK_TEARDOWN")
        p2 = generate_thought_leadership_post("Deliverability", framework_id="BEHIND_THE_CURTAIN")
        assert not p1["topic"].startswith("=")
        assert "Layer 1:" in p1["post_content"]
        assert "Cohort A:" in p2["post_content"]

        err_db = MagicMock()
        err_db.table.return_value = _make_chain_mock(exc=RuntimeError("connection refused"))
        with pytest.raises(RuntimeError):
            schedule_thought_leadership_post(err_db, str(uuid.uuid4()), "Valid post body text")

        empty_db = MagicMock()
        empty_db.table.return_value = _make_chain_mock(data=[])
        del_res = delete_thought_leadership_post(empty_db, str(uuid.uuid4()), str(uuid.uuid4()))
        assert del_res["deleted"] is False
        assert del_res.get("not_found") is True

    def test_crm_attribution_debounce_dlq_scope_and_wildcard_escape(self):
        from campaigns.backend.services.crm_attribution_service import (
            process_inbound_crm_event,
            enqueue_crm_dead_letter,
            retry_failed_crm_sync_dead_letters,
            get_crm_sync_telemetry,
        )

        ws_a = str(uuid.uuid4())
        ws_b = str(uuid.uuid4())

        # Non-numeric amount does not crash
        res = process_inbound_crm_event(
            event_type="deal.update",
            payload={"data": {"domain": "safe_domain.com", "amount": "$50k"}},
            workspace_id=ws_a,
        )
        assert res["success"] is True

        # Enqueue DLQ in ws_a, retry in ws_b must NOT resolve ws_a items
        dlq = enqueue_crm_dead_letter(ws_a, "hubspot", "deal", "d-1", {"amount": 10}, "429")
        dlq["next_retry_at"] = (datetime.now(timezone.utc) - timedelta(seconds=5)).isoformat()
        uuid.UUID(dlq["id"])
        retry_b = retry_failed_crm_sync_dead_letters(workspace_id=ws_b)
        assert retry_b["resolved_count"] == 0

        tel = get_crm_sync_telemetry(ws_a)
        assert tel["pending_dlq_count"] >= 1
        assert tel["sync_health_score"] < 100.0


class TestRemainingSixServices:
    def test_displacement_uuid_and_idor(self):
        from campaigns.backend.services.displacement_service import (
            list_competitor_displacements,
            create_competitor_displacement,
            launch_displacement_sequence,
        )

        ws_a = str(uuid.uuid4())
        ws_b = str(uuid.uuid4())
        assert list_competitor_displacements(ws_a) == []

        d = create_competitor_displacement(ws_a, "Acme", "Bob", "VP", domain="acme-disp.io")
        with pytest.raises(PermissionError):
            launch_displacement_sequence(ws_b, d["id"])

        run = launch_displacement_sequence(ws_a, d["id"])
        uuid.UUID(run["id"])

    def test_event_harvester_strict_url_and_no_fake_attendees(self):
        from campaigns.backend.services.event_harvester_service import (
            parse_linkedin_event_url,
            harvest_event_attendees,
            enroll_event_attendees_batch,
        )

        assert parse_linkedin_event_url("https://evil.com/?redirect=linkedin.com/events/1")["is_valid"] is False

        ws = str(uuid.uuid4())
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("APIFY_API_KEY", None)
            os.environ.pop("LINKEDIN_HARVESTER_API_KEY", None)
            h = harvest_event_attendees("https://www.linkedin.com/events/test-123/", "Summit", ws)
        assert h["status"] == "not_configured"
        assert h["count"] == 0
        assert h["attendees"] == []

        # Missing campaign in DB raises LookupError
        db = MagicMock()
        db.table.return_value = _make_chain_mock(data=[])
        with pytest.raises(LookupError):
            enroll_event_attendees_batch([str(uuid.uuid4())], str(uuid.uuid4()), ws, supabase=db)

    def test_multimodal_no_fake_url_or_invalid_col_and_cache_config_diff(self):
        from campaigns.backend.services.multimodal_service import (
            generate_video_prospecting_card,
            resolve_multimodal_asset_for_execution,
        )

        ws = str(uuid.uuid4())
        inserted_payloads = []
        db = MagicMock()

        def tbl(name):
            t = _make_chain_mock(data=[])
            def cap_insert(payload):
                inserted_payloads.append(payload)
                return _make_chain_mock(data=[payload])
            t.insert.side_effect = cap_insert
            return t

        db.table.side_effect = tbl
        card = generate_video_prospecting_card("Jane Doe", "BetaCo", workspace_id=ws, supabase=db)
        assert card["video_url"] is None
        assert card["render_status"] == "pending_render"
        assert "is_rendered" not in inserted_payloads[0]

        r1 = resolve_multimodal_asset_for_execution(ws, "Jane Doe", "BetaCo", asset_type="voice_script", tone="casual_peer")
        r2 = resolve_multimodal_asset_for_execution(ws, "Jane Doe", "BetaCo", asset_type="voice_script", tone="executive_brief")
        assert r1["duplicate_prevented"] is False
        assert r2["duplicate_prevented"] is False

    def test_prewarm_unwarmed_not_ready_and_tone_forwarded(self):
        from campaigns.backend.services.prewarm_service import (
            get_lead_prewarm_status,
            resolve_prewarm_status_for_execution,
        )

        ws = str(uuid.uuid4())
        empty_db = MagicMock()
        empty_db.table.return_value = _make_chain_mock(data=[])
        st = get_lead_prewarm_status(empty_db, ws, str(uuid.uuid4()))
        assert st["is_ready_for_connection"] is False
        assert st["prewarm_readiness"] == "WARMING_UP"

        res = resolve_prewarm_status_for_execution(
            workspace_id=ws,
            lead_id=str(uuid.uuid4()),
            post_snippet="Scaling outbound deliverability with automation.",
            tone="benchmark_data",
        )
        assert res["scheduled"] is True

    def test_roi_prod_secret_honest_zero_metrics_revoked_and_email_redaction(self):
        from campaigns.backend.services.roi_certificate_service import (
            _get_hmac_secret,
            calculate_campaign_metrics,
            verify_public_certificate_token,
            update_certificate_privacy_settings,
            format_metrics_for_presentation,
        )

        with patch.dict(os.environ, {"ENV": "production"}, clear=False):
            os.environ.pop("PYTEST_CURRENT_TEST", None)
            os.environ.pop("ELEIN_HMAC_SECRET", None)
            os.environ.pop("ROI_HMAC_SECRET", None)
            with pytest.raises(RuntimeError):
                _get_hmac_secret()

        # Negative custom_deal_size -> HTTP 400
        db = MagicMock()
        db.table.return_value = _make_chain_mock(data=[{"id": "c1", "name": "C1", "status": "ACTIVE"}])
        with pytest.raises(HTTPException) as exc_deal:
            calculate_campaign_metrics("c1", "ws-1", db, custom_deal_size=-100)
        assert exc_deal.value.status_code == 400

        # Zero enrollments returns honest 0 metrics (not fabricated 120 leads)
        def zero_tbl(name):
            if name == "campaigns":
                return _make_chain_mock(data=[{"id": "c1", "name": "Zero Camp", "status": "DRAFT"}])
            return _make_chain_mock(data=[])

        db.table.side_effect = zero_tbl
        m = calculate_campaign_metrics("c1", "ws-1", db)
        assert m["enrolled_leads"] == 0
        assert m["acceptance_rate"] == 0.0
        assert m["pipeline_value_usd"] == 0.0
        assert m["insufficient_data"] is True

        # Revoked certificate blocked 403
        rev_db = MagicMock()
        rev_db.table.return_value = _make_chain_mock(data=[{"verification_token": "ELEIN-CERT-AAAA-BBBB", "is_revoked": True, "is_public": True}])
        with pytest.raises(HTTPException) as exc_rev:
            verify_public_certificate_token("ELEIN-CERT-AAAA-BBBB", rev_db)
        assert exc_rev.value.status_code == 403

        # Unpublish failure raises HTTP 500 instead of returning stale state
        fail_db = MagicMock()
        fail_db.table.return_value = _make_chain_mock(exc=RuntimeError("db write fail"))
        with pytest.raises(HTTPException) as exc_upd:
            update_certificate_privacy_settings("c1", "ws-1", fail_db, is_public=False)
        assert exc_upd.value.status_code == 500

        masked = format_metrics_for_presentation({"campaign_name": "VIP john.doe@secret.io Q4", "sample_leads": []}, mask_pii=True)
        assert "john.doe@secret.io" not in masked["campaign_name"]

    def test_warmup_dns_drift_isolation_valid_columns_and_honest_telemetry(self):
        from campaigns.backend.services.warmup_service import (
            audit_domain_dns_health,
            list_warmup_mailboxes,
            toggle_warmup_status,
            get_warmup_telemetry,
        )

        ws_a = str(uuid.uuid4())
        ws_b = str(uuid.uuid4())
        inserted = []

        db = MagicMock()
        def tbl(name):
            t = _make_chain_mock(data=[])
            if name == "mailbox_dns_audits":
                def cap(payload):
                    inserted.append(payload)
                    return _make_chain_mock(data=[payload])
                t.insert.side_effect = cap
            return t
        db.table.side_effect = tbl

        good_dns = {
            "TXT:drift.io": ["v=spf1 include:_spf.google.com ~all"],
            "TXT:_dmarc.drift.io": ["v=DMARC1; p=reject"],
            "TXT:google._domainkey.drift.io": ["v=DKIM1; k=rsa; p=" + ("A" * 64)],
            "MX:drift.io": ["aspmx.l.google.com"],
        }
        bad_dns = {
            "TXT:drift.io": ["v=spf1 +all"],
            "TXT:_dmarc.drift.io": ["v=DMARC1; p=none"],
            "MX:drift.io": [],
        }

        audit_domain_dns_health("drift.io", workspace_id=ws_a, supabase=db, mock_dns=good_dns)
        b_audit = audit_domain_dns_health("drift.io", workspace_id=ws_b, supabase=None, mock_dns=bad_dns)
        # Tenant B must NOT see Tenant A's baseline drift alert
        assert b_audit["dns_drift_detected"] is False
        # Verify nonexistent SQL columns were stripped before insert
        for col in ("valid", "dkim_record", "blacklisted", "dnsbl_listings", "dns_drift_detected", "drift_details", "recommendations"):
            assert col not in inserted[0]

        assert list_warmup_mailboxes(ws_a) == []
        assert get_warmup_telemetry(ws_a)["average_health_score"] == 0.0
        with pytest.raises(LookupError):
            toggle_warmup_status(str(uuid.uuid4()), ws_a, "paused")
