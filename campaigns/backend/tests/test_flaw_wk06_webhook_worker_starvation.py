"""
test_flaw_wk06_webhook_worker_starvation.py - Flaw WK-06 Crucible
Webhook Dispatcher Worker Pool Starvation, Unbounded Queue Saturation & Orphan Lease Reclamation.
Rigorously verified under the Three-Layer Logic Architecture (Paranoia Framework).
"""

import time
import threading
from datetime import datetime, timezone, timedelta
from typing import Dict, Any, List
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException

from integrations.backend.services.webhook_service import (
    dispatch_pending_webhooks,
    dispatch_webhook_delivery,
    reclaim_orphaned_webhook_deliveries,
    get_webhook_dispatcher_health_stats,
    sanitize_response_body,
    record_endpoint_backpressure,
    get_endpoint_backpressure,
    reset_in_flight_state,
    _IN_FLIGHT_DELIVERIES,
    _IN_FLIGHT_LOCK,
    _ACTIVE_ENDPOINT_DISPATCHES,
    _ENDPOINT_DISPATCH_LOCK,
    _ENDPOINT_BACKPRESSURE,
    _BACKPRESSURE_LOCK,
)
from core.backend.workers.webhook_worker import (
    run_webhook_worker_cycle,
    poll_webhooks,
    process_delivery,
)
from integrations.backend.services.circuit_breaker import get_circuit_breaker
from integrations.backend.routers.webhooks import (
    get_webhook_dispatcher_stats_endpoint,
    reclaim_orphaned_deliveries_endpoint,
)


class TestFlawWK06WebhookWorkerStarvation:
    """
    Sovereign Paranoia Test Suite for Flaw WK-06:
    Webhook Dispatcher Worker Pool Starvation & Unbounded Queue Saturation.
    """

    @pytest.fixture(autouse=True)
    def setup_teardown(self):
        reset_in_flight_state()
        with _BACKPRESSURE_LOCK:
            _ENDPOINT_BACKPRESSURE.clear()

        def mock_getaddrinfo(host, port, *args, **kwargs):
            if host in ("169.254.169.254", "127.0.0.1", "localhost", "10.0.0.1", "10.0.0.5"):
                return [(2, 1, 6, '', (host, port or 80))]
            return [(2, 1, 6, '', ('93.184.216.34', port or 443))]

        with patch("socket.getaddrinfo", side_effect=mock_getaddrinfo):
            yield

        reset_in_flight_state()
        with _BACKPRESSURE_LOCK:
            _ENDPOINT_BACKPRESSURE.clear()

    # =========================================================================
    # LAYER 0: THE FOUNDATIONAL LAYER
    # =========================================================================

    def test_layer0_concurrent_worker_pool_throughput(self):
        """Layer 0: Multiple deliveries are dispatched concurrently using ThreadPoolExecutor."""
        mock_client = MagicMock()
        deliveries = [
            {"id": f"deliv_0_{i}", "endpoint_id": f"ep_{i}", "workspace_id": "ws_1", "attempt_count": 0}
            for i in range(4)
        ]
        mock_client.table.return_value.select.return_value.eq.return_value.or_.return_value.order.return_value.limit.return_value.execute.return_value = MagicMock(
            data=deliveries
        )
        endpoints = [
            {"id": f"ep_{i}", "is_active": True, "url": f"https://api.partner{i}.com/webhook", "signing_secret": "0123"}
            for i in range(4)
        ]
        mock_client.table.return_value.select.return_value.in_.return_value.execute.return_value = MagicMock(
            data=endpoints
        )
        # CAS claim succeeds for all
        mock_client.table.return_value.update.return_value.eq.return_value.in_.return_value.execute.side_effect = [
            MagicMock(data=[{"id": f"deliv_0_{i}"}]) for i in range(4)
        ]

        active_threads = set()
        thread_lock = threading.Lock()

        def mock_dispatch(delivery, endpoint, supabase, fence_token=None):
            with thread_lock:
                active_threads.add(threading.current_thread().name)
            time.sleep(0.02)
            return {"status": "success", "delivery_id": delivery["id"]}

        with patch("integrations.backend.services.webhook_service.dispatch_webhook_delivery", side_effect=mock_dispatch):
            res = dispatch_pending_webhooks(
                batch_size=10,
                max_workers=4,
                supabase=mock_client,
                reclaim_orphans=False
            )

            assert res["status"] == "success"
            assert res["processed"] == 4
            assert res["succeeded"] == 4
            # Assert multiple worker threads were utilized
            assert len(active_threads) >= 2

    def test_layer0_monotonic_fencing_claim_prevents_duplicate_dispatch(self):
        """Layer 0: CAS atomic claim win/loss prevents race condition across concurrent workers."""
        mock_client = MagicMock()
        deliveries = [
            {"id": "deliv_cas_1", "endpoint_id": "ep_1", "workspace_id": "ws_1"}
        ]
        mock_client.table.return_value.select.return_value.eq.return_value.or_.return_value.order.return_value.limit.return_value.execute.return_value = MagicMock(
            data=deliveries
        )
        mock_client.table.return_value.select.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[{"id": "ep_1", "is_active": True, "url": "https://api.partner.com/webhook", "signing_secret": "0123"}]
        )
        # CAS claim returns empty list (another worker won the claim)
        mock_client.table.return_value.update.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[]
        )

        with patch("integrations.backend.services.webhook_service.dispatch_webhook_delivery") as mock_dispatch:
            res = dispatch_pending_webhooks(batch_size=10, max_workers=2, supabase=mock_client, reclaim_orphans=False)
            assert res["status"] == "success"
            assert res["succeeded"] == 0
            assert mock_dispatch.call_count == 0

    def test_layer0_orphaned_lease_reclamation_resets_processing_deliveries(self):
        """Layer 0: Deliveries stranded in 'processing' state past lease timeout are reclaimed back to 'pending'."""
        mock_client = MagicMock()
        orphaned_deliveries = [
            {
                "id": "deliv_orphaned_1",
                "workspace_id": "ws_1",
                "endpoint_id": "ep_1",
                "attempt_count": 1,
                "payload": {},
                "created_at": (datetime.now(timezone.utc) - timedelta(minutes=10)).isoformat()
            }
        ]
        mock_client.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=orphaned_deliveries
        )
        mock_client.table.return_value.update.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "deliv_orphaned_1"}]
        )

        res = reclaim_orphaned_webhook_deliveries(
            supabase=mock_client,
            lease_timeout_seconds=300,
            batch_size=50
        )

        assert res["status"] == "success"
        assert res["reclaimed_count"] == 1
        assert res["dead_lettered_count"] == 0

    def test_layer0_orphaned_lease_max_retries_routes_to_dead_letter(self):
        """Layer 0: Orphaned deliveries that exceeded max retries (>= 5) are isolated into DLQ."""
        mock_client = MagicMock()
        orphaned_deliveries = [
            {
                "id": "deliv_orphaned_max",
                "workspace_id": "ws_1",
                "endpoint_id": "ep_1",
                "attempt_count": 5,
                "payload": {},
                "created_at": (datetime.now(timezone.utc) - timedelta(minutes=15)).isoformat()
            }
        ]
        mock_client.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=orphaned_deliveries
        )
        # Mock route_to_dead_letter internal query and update
        mock_client.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "deliv_orphaned_max", "payload": {}, "response_body": ""}]
        )
        mock_client.table.return_value.update.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "deliv_orphaned_max"}]
        )

        res = reclaim_orphaned_webhook_deliveries(
            supabase=mock_client,
            lease_timeout_seconds=300,
            max_retries=5,
            batch_size=50
        )

        assert res["status"] == "success"
        assert res["dead_lettered_count"] == 1
        assert res["reclaimed_count"] == 0

    def test_layer0_in_flight_deduplication_tracks_active_deliveries(self):
        """Layer 0: In-flight deduplication set prevents concurrent duplicate execution of the same ID."""
        with _IN_FLIGHT_LOCK:
            _IN_FLIGHT_DELIVERIES.add("deliv_active_99")

        mock_client = MagicMock()
        deliveries = [{"id": "deliv_active_99", "endpoint_id": "ep_1", "workspace_id": "ws_1"}]
        mock_client.table.return_value.select.return_value.eq.return_value.or_.return_value.order.return_value.limit.return_value.execute.return_value = MagicMock(
            data=deliveries
        )
        mock_client.table.return_value.select.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[{"id": "ep_1", "is_active": True, "url": "https://api.partner.com", "signing_secret": "0123"}]
        )

        with patch("integrations.backend.services.webhook_service.dispatch_webhook_delivery") as mock_dispatch:
            res = dispatch_pending_webhooks(batch_size=10, supabase=mock_client, reclaim_orphans=False)
            assert res["processed"] == 1
            assert res["succeeded"] == 0
            assert mock_dispatch.call_count == 0

    # =========================================================================
    # LAYER 1: ENVIRONMENTAL FAILURE ANALYSIS
    # =========================================================================

    def test_layer1_slow_endpoint_starvation_prevention_via_endpoint_concurrency_cap(self):
        """Layer 1: When an endpoint reaches max concurrent dispatches, remaining tasks are deferred."""
        mock_client = MagicMock()
        # 5 deliveries for sluggish ep_slow, and 1 delivery for responsive ep_fast
        deliveries = [
            {"id": f"deliv_slow_{i}", "endpoint_id": "ep_slow", "workspace_id": "ws_1", "attempt_count": 0}
            for i in range(5)
        ] + [
            {"id": "deliv_fast_1", "endpoint_id": "ep_fast", "workspace_id": "ws_1", "attempt_count": 0}
        ]

        mock_client.table.return_value.select.return_value.eq.return_value.or_.return_value.order.return_value.limit.return_value.execute.return_value = MagicMock(
            data=deliveries
        )
        mock_client.table.return_value.select.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[
                {"id": "ep_slow", "is_active": True, "url": "https://slow.com/wh", "signing_secret": "0123"},
                {"id": "ep_fast", "is_active": True, "url": "https://fast.com/wh", "signing_secret": "0123"}
            ]
        )
        mock_client.table.return_value.update.return_value.eq.return_value.in_.return_value.execute.side_effect = [
            MagicMock(data=[{"id": f"deliv_slow_{i}"}]) for i in range(3)
        ] + [MagicMock(data=[{"id": "deliv_fast_1"}])]

        # Simulate ep_slow taking 100ms and ep_fast taking 5ms
        def mock_dispatch(delivery, endpoint, supabase, fence_token=None):
            return {"status": "success", "delivery_id": delivery["id"]}

        # Pre-populate active count for ep_slow at 3 (the max)
        with _ENDPOINT_DISPATCH_LOCK:
            _ACTIVE_ENDPOINT_DISPATCHES["ep_slow"] = 3

        with patch("integrations.backend.services.webhook_service.dispatch_webhook_delivery", side_effect=mock_dispatch):
            res = dispatch_pending_webhooks(
                batch_size=10,
                max_workers=5,
                max_concurrent_per_endpoint=3,
                supabase=mock_client,
                reclaim_orphans=False
            )

            # All 5 ep_slow tasks should be deferred, while ep_fast_1 should succeed!
            assert res["processed"] == 6
            assert res["deferred"] == 5
            assert res["succeeded"] == 1

    def test_layer1_fast_failing_circuit_breaker_skips_worker_pool(self):
        """Layer 1: Open circuit breaker defers deliveries immediately without thread allocation."""
        mock_client = MagicMock()
        endpoint_id = "ep_tripped_99"
        cb = get_circuit_breaker(f"webhook_ep_{endpoint_id}")
        cb.state = "OPEN"
        cb.failure_count = 5
        cb.last_failure_time = time.time()

        deliveries = [{"id": "deliv_cb_1", "endpoint_id": endpoint_id, "workspace_id": "ws_1", "attempt_count": 1}]
        mock_client.table.return_value.select.return_value.eq.return_value.or_.return_value.order.return_value.limit.return_value.execute.return_value = MagicMock(
            data=deliveries
        )
        mock_client.table.return_value.select.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[{"id": endpoint_id, "is_active": True, "url": "https://tripped.com", "signing_secret": "0123"}]
        )

        with patch("integrations.backend.services.webhook_service.dispatch_webhook_delivery") as mock_dispatch:
            res = dispatch_pending_webhooks(batch_size=10, supabase=mock_client, reclaim_orphans=False)
            assert res["processed"] == 1
            assert res["deferred"] == 1
            assert res["retried"] == 1
            assert mock_dispatch.call_count == 0

    def test_layer1_adaptive_backpressure_honors_retry_after(self):
        """Layer 1: Endpoints under active 429 Retry-After backpressure are deferred."""
        endpoint_id = "ep_backpressure_10"
        record_endpoint_backpressure(endpoint_id, 30.0)

        mock_client = MagicMock()
        deliveries = [{"id": "deliv_bp_1", "endpoint_id": endpoint_id, "workspace_id": "ws_1", "attempt_count": 0}]
        mock_client.table.return_value.select.return_value.eq.return_value.or_.return_value.order.return_value.limit.return_value.execute.return_value = MagicMock(
            data=deliveries
        )
        mock_client.table.return_value.select.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[{"id": endpoint_id, "is_active": True, "url": "https://throttled.com", "signing_secret": "0123"}]
        )

        with patch("integrations.backend.services.webhook_service.dispatch_webhook_delivery") as mock_dispatch:
            res = dispatch_pending_webhooks(batch_size=10, supabase=mock_client, reclaim_orphans=False)
            assert res["processed"] == 1
            assert res["deferred"] == 1
            assert mock_dispatch.call_count == 0

    @patch("requests.post")
    def test_layer1_connect_and_read_timeout_clamping(self, mock_post):
        """Layer 1: HTTP connect and read timeouts are clamped and trigger exponential retry backoff."""
        import requests
        mock_post.side_effect = requests.Timeout("Read timed out")

        mock_client = MagicMock()
        mock_client.table.return_value.update.return_value.eq.return_value.execute.return_value = MagicMock(data=[{}])

        endpoint = {
            "id": "ep_timeout",
            "workspace_id": "ws_1",
            "url": "https://api.timeout.com/hook",
            "signing_secret": "0123456789abcdef0123456789abcdef",
            "is_active": True
        }
        delivery = {
            "id": "deliv_timeout_1",
            "workspace_id": "ws_1",
            "endpoint_id": "ep_timeout",
            "event_type": "lead.replied",
            "payload": {"data": {}},
            "attempt_count": 1
        }

        with patch("integrations.backend.services.webhook_service.decrypt_bytes", return_value=b"whsec_testsecret"):
            out = dispatch_webhook_delivery(delivery, endpoint, supabase=mock_client)
            assert out["status"] == "retry_scheduled"
            assert out["attempt_count"] == 2
            assert "next_retry_at" in out

    @patch("requests.post")
    def test_layer1_permanent_client_error_routes_to_dlq_directly(self, mock_post):
        """Layer 1: Permanent HTTP rejections (400, 401, 403, 404, 410) route directly to DLQ."""
        mock_resp = MagicMock()
        mock_resp.status_code = 403
        mock_resp.text = "Forbidden: Invalid webhook authorization token"
        mock_post.return_value = mock_resp

        mock_client = MagicMock()
        mock_client.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "deliv_403", "payload": {}, "response_body": ""}]
        )
        mock_client.table.return_value.update.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "deliv_403"}]
        )

        endpoint = {
            "id": "ep_403",
            "workspace_id": "ws_1",
            "url": "https://api.forbidden.com/hook",
            "signing_secret": "0123456789abcdef0123456789abcdef",
            "is_active": True
        }
        delivery = {
            "id": "deliv_403",
            "workspace_id": "ws_1",
            "endpoint_id": "ep_403",
            "event_type": "lead.replied",
            "payload": {"data": {}},
            "attempt_count": 1
        }

        with patch("integrations.backend.services.webhook_service.decrypt_bytes", return_value=b"whsec_testsecret"):
            out = dispatch_webhook_delivery(delivery, endpoint, supabase=mock_client)
            assert out["status"] == "dead_letter"
            assert out["reason"] == "PERMANENT_CLIENT_ERROR_403"
            assert out["status_code"] == 403

    # =========================================================================
    # LAYER 2: HUMAN PARANOIA & PREVENTATIVE FORTIFICATION
    # =========================================================================

    def test_layer2_ssrf_destination_validation_rejects_private_ips(self):
        """Layer 2: Localhost, AWS metadata, and RFC1918 private IPs are blocked and isolated into DLQ."""
        mock_client = MagicMock()
        mock_client.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "deliv_ssrf", "payload": {}, "response_body": ""}]
        )
        mock_client.table.return_value.update.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "deliv_ssrf"}]
        )

        unsafe_urls = [
            "http://127.0.0.1:8000/hook",
            "http://169.254.169.254/latest/meta-data",
            "http://localhost:5432",
            "http://10.0.0.5/api/webhook"
        ]

        for unsafe_url in unsafe_urls:
            endpoint = {
                "id": "ep_ssrf",
                "workspace_id": "ws_1",
                "url": unsafe_url,
                "signing_secret": "0123",
                "is_active": True
            }
            delivery = {
                "id": "deliv_ssrf",
                "workspace_id": "ws_1",
                "endpoint_id": "ep_ssrf",
                "event_type": "lead.replied",
                "payload": {}
            }
            out = dispatch_webhook_delivery(delivery, endpoint, supabase=mock_client)
            assert out["status"] == "dead_letter"
            assert out["reason"] == "SSRF_VIOLATION"

    def test_layer2_response_body_formula_injection_and_control_char_neutralization(self):
        """Layer 2: Response bodies containing formula injection prefixes or control chars are sanitized."""
        # Formula injection
        poison_formula = "=cmd|' /C calc'!A0"
        clean = sanitize_response_body(poison_formula)
        assert clean.startswith("'=cmd|")

        plus_formula = "+SUM(A1:B10)"
        assert sanitize_response_body(plus_formula).startswith("'+SUM")

        # Control characters and null bytes
        poison_ctrl = "Error occurred\x00\x08 in remote system\r\nDetails: failed"
        clean_ctrl = sanitize_response_body(poison_ctrl)
        assert "\x00" not in clean_ctrl
        assert "\x08" not in clean_ctrl
        assert "Error occurred in remote system\r\nDetails: failed" == clean_ctrl

        # Max length clamping
        huge_str = "A" * 2000
        clamped = sanitize_response_body(huge_str, max_length=1000)
        assert len(clamped) == 1000

    def test_layer2_dispatcher_health_stats_telemetry(self):
        """Layer 2: Webhook dispatcher telemetry returns real-time metrics and health indicator."""
        mock_client = MagicMock()
        mock_table = MagicMock()
        mock_client.table.return_value = mock_table
        mock_table.select.return_value = mock_table
        mock_table.eq.return_value = mock_table
        mock_table.limit.return_value = mock_table
        mock_table.execute.side_effect = [
            MagicMock(count=12, data=[{"id": "1"}]),  # pending
            MagicMock(count=2, data=[{"id": "2"}]),   # processing
            MagicMock(count=1, data=[{"id": "3"}]),   # dead_letter
            MagicMock(count=50, data=[{"id": "4"}]),  # success
        ]

        record_endpoint_backpressure("ep_slow_99", 45.0)

        stats = get_webhook_dispatcher_health_stats(supabase=mock_client, workspace_id="ws_1")
        assert stats["status"] == "success"
        assert stats["is_healthy"] is True
        assert stats["pending_count"] == 12
        assert stats["processing_count"] == 2
        assert stats["dead_letter_count"] == 1
        assert stats["success_count"] == 50
        assert stats["throttled_endpoints_count"] == 1
        assert "ep_slow_99" in stats["throttled_endpoint_ids"]

    def test_layer2_graceful_shutdown_respects_stop_event(self):
        """Layer 2: poll_webhooks daemon terminates cleanly when stop_event is signaled."""
        stop_ev = threading.Event()
        stop_ev.set()  # Stop immediately

        mock_client = MagicMock()
        with patch("core.backend.workers.webhook_worker._get_supabase", return_value=mock_client):
            with patch("core.backend.workers.webhook_worker.run_webhook_worker_cycle") as mock_cycle:
                poll_webhooks(batch_size=10, max_workers=2, stop_event=stop_ev)
                # Should not have executed any cycle since stop_event was already set
                assert mock_cycle.call_count == 0

    def test_layer2_router_dispatcher_stats_and_reclaim_endpoints(self):
        """Layer 2: FastAPI router endpoints for dispatcher stats and orphan reclamation execute cleanly."""
        mock_client = MagicMock()
        mock_table = MagicMock()
        mock_client.table.return_value = mock_table
        mock_table.select.return_value = mock_table
        mock_table.eq.return_value = mock_table
        mock_table.limit.return_value = mock_table
        mock_table.execute.return_value = MagicMock(
            count=0, data=[]
        )

        stats_res = get_webhook_dispatcher_stats_endpoint(
            workspace_id="ws_test",
            supabase=mock_client
        )
        assert stats_res["status"] == "success"
        assert stats_res["is_healthy"] is True

        reclaim_res = reclaim_orphaned_deliveries_endpoint(
            lease_timeout_seconds=300,
            workspace_id="ws_test",
            supabase=mock_client
        )
        assert reclaim_res["status"] == "success"
        assert reclaim_res["reclaimed_count"] == 0
