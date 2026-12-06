import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock, patch

from fastapi import HTTPException

from campaigns.backend.routers.elein import (
    update_account,
    update_account_status,
    verify_account_shield,
)
from campaigns.backend.routers.master_view import (
    FunnelLeadsRequest,
    MasterViewRequest,
    _master_view_stats_cache,
    _master_view_stats_lock,
    compute_today_live,
    get_funnel_leads,
    get_master_view_stats,
)
from campaigns.backend.schemas.elein import AccountResponse, AccountUpdate
from campaigns.backend.services.sender_pod_service import _is_account_quarantined
from core.backend.services.account_rate_limiter import (
    check_and_increment_account_action,
    is_account_in_cooldown,
    reset_account_rate_limiter_state,
)
from core.backend.services.auto_cooling import (
    _parse_utc_datetime,
    probe_and_recover_degraded_proxies,
)
from core.backend.services.proxy_routing import (
    find_sticky_failover_proxy,
    probe_proxy_health_and_latency,
    reset_proxy_failure_counts,
)


def _mock_exec(data=None, count=None):
    res = MagicMock()
    res.data = data if data is not None else []
    res.count = count
    return res


class TestOptionCDashboardAndAccounts(unittest.TestCase):
    def setUp(self):
        reset_account_rate_limiter_state()
        reset_proxy_failure_counts()
        with _master_view_stats_lock:
            _master_view_stats_cache.clear()

    def test_auto_cooling_handles_naive_iso_timestamps_without_typeerror(self):
        naive_future = (datetime.now(timezone.utc) + timedelta(minutes=30)).strftime("%Y-%m-%dT%H:%M:%S")
        naive_recent = (datetime.now(timezone.utc) - timedelta(seconds=10)).strftime("%Y-%m-%dT%H:%M:%S")

        parsed = _parse_utc_datetime(naive_future)
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed.tzinfo, timezone.utc)

        mock_sb = MagicMock()
        mock_sb.table.return_value.select.return_value.or_.return_value.execute.return_value = _mock_exec([
            {
                "id": "px-1",
                "host": "104.244.42.10",
                "port": 8080,
                "is_active": False,
                "quarantined_until": naive_future,
                "last_checked_at": naive_recent,
                "consecutive_failures": 2,
            }
        ])
        with patch("core.backend.services.proxy_routing.probe_proxy_health_and_latency") as mock_probe:
            recovered = probe_and_recover_degraded_proxies(mock_sb)
        self.assertEqual(recovered, [])
        mock_probe.assert_not_called()

    def test_sticky_failover_fetches_tainted_subnet_when_current_proxy_inactive(self):
        mock_sb = MagicMock()
        active_candidates = [
            {
                "id": "cand-same-subnet",
                "host": "185.220.101.22",
                "port": 8080,
                "status": "healthy",
                "is_active": True,
                "latency_ms": 50,
                "country_code": "US",
                "provider": "webshare",
            },
            {
                "id": "cand-diff-subnet",
                "host": "104.244.42.45",
                "port": 8080,
                "status": "healthy",
                "is_active": True,
                "latency_ms": 90,
                "country_code": "US",
                "provider": "webshare",
            },
        ]

        def table_router(name):
            tbl = MagicMock()
            if name == "proxies":
                def select_fn(*args, **kwargs):
                    q = MagicMock()
                    q.eq.side_effect = lambda col, val: (
                        _EqResult([{"id": "cur-px", "host": "185.220.101.11"}])
                        if col == "id"
                        else _EqResult(active_candidates)
                    )
                    return q

                class _EqResult:
                    def __init__(self, rows):
                        self._rows = rows

                    def eq(self, col, val):
                        return self

                    def is_(self, col, val):
                        return self

                    def limit(self, n):
                        return self

                    def execute(self):
                        return _mock_exec(self._rows)

                tbl.select.side_effect = select_fn
            elif name == "accounts":
                q = MagicMock()
                q.eq.return_value = q
                q.in_.return_value = q
                q.execute.return_value = _mock_exec([])
                tbl.select.return_value = q
            return tbl

        mock_sb.table.side_effect = table_router
        chosen = find_sticky_failover_proxy(mock_sb, workspace_id="ws-1", current_proxy_id="cur-px", target_country="US")
        self.assertIsNotNone(chosen)
        self.assertEqual(chosen["id"], "cand-diff-subnet")

    def test_probe_proxy_l7_uses_httpx_proxy_kwarg_and_fails_closed_on_exception(self):
        mock_sock = MagicMock()
        mock_client_instance = MagicMock()
        mock_client_instance.__enter__.return_value.get.side_effect = RuntimeError("SOCKS/TLS error")

        with (
            patch("socket.create_connection", return_value=mock_sock),
            patch("httpx.Client", return_value=mock_client_instance) as mock_client_cls,
        ):
            res = probe_proxy_health_and_latency(
                {"id": "px-1", "host": "104.244.42.20", "port": 8080, "protocol": "http"},
                timeout_seconds=1.0,
                perform_layer7_probe=True,
                proxy_url="http://104.244.42.20:8080",
            )

        self.assertFalse(res["is_healthy"])
        self.assertEqual(res["status"], "l7_probe_failed")
        _, kwargs = mock_client_cls.call_args
        self.assertIn("proxy", kwargs)
        self.assertNotIn("proxies", kwargs)
        self.assertIs(kwargs["follow_redirects"], False)

    def test_rate_limiter_blocks_challenge_even_after_cooldown_expiry_and_isolates_hourly_cas(self):
        past_iso = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
        mock_sb = MagicMock()

        def sb_router(name):
            tbl = MagicMock()
            q = MagicMock()
            q.eq.return_value = q
            q.order.return_value = q
            q.limit.return_value = q
            if name == "accounts":
                q.execute.return_value = _mock_exec([
                    {
                        "id": "acc-1",
                        "status": "CHALLENGE_REQUIRED",
                        "cooling_until": past_iso,
                        "cooling_reason": "SECURITY_CHECKPOINT",
                    }
                ])
            else:
                q.execute.return_value = _mock_exec([])
            tbl.select.return_value = q
            return tbl

        mock_sb.table.side_effect = sb_router
        in_cd, reason, _until = is_account_in_cooldown("acc-1", supabase=mock_sb)
        self.assertTrue(in_cd)
        self.assertEqual(reason, "SECURITY_CHECKPOINT")

        mock_sb_cas = MagicMock()

        def cas_router(name):
            tbl = MagicMock()
            q = MagicMock()
            q.eq.return_value = q
            q.order.return_value = q
            q.limit.return_value = q
            if name == "accounts":
                q.execute.return_value = _mock_exec([
                    {"id": "acc-1", "status": "ACTIVE", "daily_connection_limit": 20, "daily_message_limit": 40}
                ])
            else:
                q.execute.return_value = _mock_exec([])
            tbl.select.return_value = q
            return tbl

        class _FakeRpc:
            def __init__(self, fn, params):
                self.fn = fn
                self.params = params

            def execute(self):
                if ":hour:" in str(self.params.get("p_usage_date", "")):
                    raise Exception("violates foreign key constraint")
                return MagicMock(data=True)

        mock_sb_cas.table.side_effect = cas_router
        mock_sb_cas.rpc.side_effect = lambda fn, params: _FakeRpc(fn, params)

        res = check_and_increment_account_action(
            account_id="acc-1",
            workspace_id="ws-1",
            action_type="connection_request",
            supabase=mock_sb_cas,
        )
        self.assertTrue(res["allowed"], msg=f"Hourly FK failure should not reject daily CAS: {res}")

    def test_sender_pod_quarantine_includes_hard_stops_and_preserves_expired_quarantined(self):
        past_iso = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()
        self.assertTrue(_is_account_quarantined({"status": "BANNED"}))
        self.assertTrue(_is_account_quarantined({"status": "SUSPENDED"}))
        self.assertTrue(_is_account_quarantined({"status": "DISABLED"}))
        self.assertTrue(_is_account_quarantined({"status": "NEEDS_ATTENTION"}))
        self.assertFalse(_is_account_quarantined({"status": "QUARANTINED", "quarantined_until": past_iso}))

    def test_account_response_includes_option_c_fields_and_update_strips_secrets(self):
        row = AccountResponse(
            id="acc-1",
            name="Alex",
            is_active=True,
            status="ACTIVE",
            proxy_id="px-1",
            warmup_target_days=21,
            warmup_max_connections=30,
            warmup_max_messages=50,
            cooling_until="2026-12-03T00:00:00Z",
            cooling_reason="Throttle",
            created_at="2026-11-01T00:00:00Z",
            updated_at="2026-12-02T00:00:00Z",
        )
        self.assertEqual(row.proxy_id, "px-1")
        self.assertEqual(row.warmup_target_days, 21)

        mock_sb = MagicMock()
        updated_payload = {}

        def table_router(name):
            tbl = MagicMock()
            if name == "accounts":
                tbl.select.return_value.eq.return_value.eq.return_value.execute.side_effect = [
                    _mock_exec([{"id": "acc-1", "workspace_id": "ws-1", "name": "Alex", "status": "ACTIVE"}]),
                    _mock_exec([{"id": "acc-1", "name": "Alex Updated", "status": "ACTIVE"}]),
                ]

                def capture_update(data):
                    updated_payload.clear()
                    updated_payload.update(data)
                    upd = MagicMock()
                    upd.eq.return_value.eq.return_value.execute.return_value = _mock_exec([
                        {"id": "acc-1", "name": "Alex Updated", "status": "ACTIVE"}
                    ])
                    return upd

                tbl.update.side_effect = capture_update
            return tbl

        mock_sb.table.side_effect = table_router
        body = AccountUpdate(name="Alex Updated", daily_connection_limit=25)
        injected = {
            "name": "Alex Updated",
            "session_cookies_encrypted": "secret",
            "cookie_secret_ref": "vault-1",
            "session_lock_worker_id": "w1",
        }
        with patch.object(AccountUpdate, "model_dump", return_value=injected):
            update_account("acc-1", body, supabase=mock_sb, workspace_id="ws-1", _rbac={})

        self.assertNotIn("session_cookies_encrypted", updated_payload)
        self.assertNotIn("cookie_secret_ref", updated_payload)
        self.assertNotIn("session_lock_worker_id", updated_payload)
        self.assertEqual(updated_payload.get("name"), "Alex Updated")

    def test_update_account_status_blocks_unsafe_active_resume_and_allows_paused(self):
        mock_sb = MagicMock()
        mock_sb.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value = _mock_exec([
            {"id": "acc-1", "status": "CHALLENGE_REQUIRED"}
        ])
        with self.assertRaises(HTTPException) as ctx:
            update_account_status(
                "acc-1",
                {"status": "ACTIVE"},
                supabase=mock_sb,
                workspace_id="ws-1",
                _rbac={},
            )
        self.assertEqual(ctx.exception.status_code, 409)

        mock_sb.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value = _mock_exec([
            {"id": "acc-1", "status": "ACTIVE"}
        ])
        mock_sb.table.return_value.update.return_value.eq.return_value.eq.return_value.execute.return_value = _mock_exec([
            {"id": "acc-1", "status": "PAUSED"}
        ])
        res = update_account_status(
            "acc-1",
            {"status": "PAUSED"},
            supabase=mock_sb,
            workspace_id="ws-1",
            _rbac={},
        )
        self.assertEqual(res["status"], "success")
        self.assertEqual(res["new_status"], "PAUSED")

    def test_verify_account_shield_flags_degraded_proxy_and_expired_cookie(self):
        mock_sb = MagicMock()

        def table_router(name):
            tbl = MagicMock()
            if name == "accounts":
                tbl.select.return_value.eq.return_value.eq.return_value.execute.return_value = _mock_exec([
                    {
                        "id": "acc-1",
                        "name": "Alex",
                        "status": "CHALLENGE_REQUIRED",
                        "proxy_id": "px-1",
                        "is_warmup": True,
                        "warmup_start_date": "2026-11-20T00:00:00Z",
                        "created_at": "2026-11-20T00:00:00Z",
                        "is_cookie_expired": True,
                        "cookie_expires_at": "2026-11-01T00:00:00Z",
                    }
                ])
            elif name == "proxies":
                tbl.select.return_value.eq.return_value.execute.return_value = _mock_exec([
                    {
                        "id": "px-1",
                        "host": "104.244.42.10",
                        "port": 8080,
                        "country_code": "US",
                        "is_active": False,
                        "latency_ms": 1200,
                    }
                ])
            elif name == "account_daily_action_counts":
                tbl.select.return_value.eq.return_value.eq.return_value.execute.return_value = _mock_exec([])
            return tbl

        mock_sb.table.side_effect = table_router
        res = verify_account_shield("acc-1", supabase=mock_sb, workspace_id="ws-1", _rbac={})
        self.assertEqual(res["overall_status"], "ACTION_REQUIRED")
        self.assertLess(res["overall_score"], 100)

    def test_master_view_fallback_includes_inmails_and_sender_filter_isolates_metrics(self):
        broken_sb = MagicMock()
        broken_sb.table.side_effect = RuntimeError("db down")
        today_fallback = compute_today_live("ws-1", broken_sb, "2026-12-01")
        self.assertIn("inmails_today", today_fallback)
        self.assertEqual(today_fallback["inmails_today"], 0)

        mock_sb = MagicMock()
        daily_stats_campaign_filters = []

        def table_router(name):
            tbl = MagicMock()
            q = MagicMock()
            q.eq.return_value = q
            q.gte.return_value = q
            q.lte.return_value = q
            q.order.return_value = q
            q.limit.return_value = q

            def in_recorder(col, vals):
                if name == "daily_campaign_stats" and col == "campaign_id":
                    daily_stats_campaign_filters.append(list(vals))
                return q

            q.in_.side_effect = in_recorder

            if name == "campaign_accounts":
                q.execute.return_value = _mock_exec([{"campaign_id": "c-s1"}])
            elif name == "campaigns":
                q.execute.return_value = _mock_exec([
                    {"id": "c-s1", "name": "Camp S1", "sender_account_ids_json": ["s-1"], "status": "ACTIVE"},
                    {"id": "c-s2", "name": "Camp S2", "sender_account_ids_json": ["s-2"], "status": "ACTIVE"},
                ])
            elif name == "daily_campaign_stats":
                q.execute.return_value = _mock_exec([
                    {
                        "campaign_id": "c-s1",
                        "stat_date": "2026-12-01",
                        "connections_sent": 4,
                        "connections_accepted": 2,
                        "messages_sent": 3,
                        "replies_received": 1,
                        "meetings_booked": 1,
                    }
                ])
            elif name == "action_log":
                q.execute.return_value = _mock_exec([
                    {
                        "action_type": "send_paid_inmail",
                        "result": "success",
                        "executed_at": "2026-12-01T10:00:00Z",
                        "campaign_id": "c-s1",
                        "account_id": "s-1",
                    }
                ])
            elif name == "accounts":
                q.execute.return_value = _mock_exec([
                    {
                        "id": "s-1",
                        "name": "Sender One",
                        "status": "COOLING_DOWN",
                        "health_score": 68,
                        "daily_connection_limit": 20,
                        "actions_today": 12,
                    }
                ])
            else:
                q.execute.return_value = _mock_exec([], count=0)
            tbl.select.return_value = q
            return tbl

        mock_sb.table.side_effect = table_router
        res = get_master_view_stats(
            MagicMock(),
            MasterViewRequest(
                date_start="2026-12-01",
                date_end="2026-12-02",
                senders=["s-1"],
                timezone="America/New_York",
            ),
            supabase=mock_sb,
            workspace_id="ws-1",
        )
        self.assertFalse(res.get("degraded"), msg=f"Unexpected degraded fallback: {res}")
        self.assertIn(["c-s1"], daily_stats_campaign_filters)
        self.assertTrue(any(pt.get("inmails", 0) >= 1 for pt in res["time_series"]))

    def test_get_funnel_leads_extracted_and_enrolled_fallback_when_older_than_window(self):
        mock_sb = MagicMock()

        def table_router(name):
            tbl = MagicMock()
            q = MagicMock()
            q.eq.return_value = q
            q.in_.return_value = q
            q.order.return_value = q
            q.limit.return_value = q

            if name == "leads":
                def select_leads(*args, **kwargs):
                    sub = MagicMock()
                    sub.eq.return_value = sub
                    sub.gte.return_value = sub
                    sub.lte.return_value = sub
                    sub.limit.return_value.execute.return_value = _mock_exec([])
                    sub.order.return_value.limit.return_value.execute.return_value = _mock_exec([{"id": "lead-old-1"}])
                    sub.in_.return_value.execute.return_value = _mock_exec([
                        {
                            "id": "lead-old-1",
                            "first_name": "Ada",
                            "last_name": "Lovelace",
                            "job_title": "CTO",
                            "company_name": "Analytical",
                            "linkedin_url": "https://linkedin.com/in/ada",
                            "email": "ada@example.com",
                        }
                    ])
                    return sub

                tbl.select.side_effect = select_leads
            elif name == "campaign_execution_states":
                q.execute.return_value = _mock_exec([])
                tbl.select.return_value = q
            elif name == "campaign_enrollments":
                q.execute.return_value = _mock_exec([{"lead_id": "lead-old-1", "campaign_id": "c-1"}])
                tbl.select.return_value = q
            else:
                q.execute.return_value = _mock_exec([])
                tbl.select.return_value = q
            return tbl

        mock_sb.table.side_effect = table_router
        ext = get_funnel_leads(
            MagicMock(),
            FunnelLeadsRequest(step="Extracted", date_start="2026-11-25", date_end="2026-12-02"),
            supabase=mock_sb,
            workspace_id="ws-1",
        )
        self.assertEqual(len(ext), 1)
        self.assertEqual(ext[0]["id"], "lead-old-1")

        enr = get_funnel_leads(
            MagicMock(),
            FunnelLeadsRequest(step="Enrolled", date_start="2026-11-25", date_end="2026-12-02"),
            supabase=mock_sb,
            workspace_id="ws-1",
        )
        self.assertEqual(len(enr), 1)
        self.assertEqual(enr[0]["id"], "lead-old-1")


if __name__ == "__main__":
    unittest.main()
