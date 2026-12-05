import pytest
import asyncio
from unittest.mock import MagicMock, patch, AsyncMock
from fastapi import HTTPException
from knowledge.backend.routers.assets import update_manual_synthesis, add_knowledge_url, profile_knowledge_target_url, UrlUpload, UrlProfileRequest
from knowledge.backend.services.knowledge_service import KnowledgeService
from core.backend.workers.job_processor import process_single_job

def test_update_manual_synthesis_excludes_nonexistent_columns():
    mock_supabase = MagicMock()
    mock_table = MagicMock()
    mock_supabase.table.return_value = mock_table
    mock_table.upsert.return_value.execute.return_value = MagicMock(data=[{"workspace_id": "ws-123"}])

    payload = {
        "core_value_prop": "Best outreach platform",
        "identified_tone": ["Professional"],
        "target_customer_profile": "VP Sales",
        "key_differentiators": ["Fastest", "Accurate"],
        "proof_points": ["10x ROI"],
        "primary_pain_points_solved": ["Slow outreach"],
        "banned_phrases": "guaranteed meetings",
        "objection_playbook": "Handle pricing objections",
        "buyer_personas": ["SDR Lead"]
    }

    res = update_manual_synthesis(payload, supabase=mock_supabase, workspace_id="ws-123")
    assert res == {"status": "success"}

    # Verify upsert call
    upsert_args, upsert_kwargs = mock_table.upsert.call_args
    passed_dict = upsert_args[0]
    # Layer 0 Paranoia: banned_phrases and objection_playbook are now persisted in schema 131
    assert passed_dict["banned_phrases"] == "guaranteed meetings"
    assert passed_dict["objection_playbook"] == "Handle pricing objections"
    # Unpersisted / non-schema columns (e.g. buyer_personas) must still be excluded
    assert "buyer_personas" not in passed_dict
    assert passed_dict["core_value_prop"] == "Best outreach platform"
    assert passed_dict["workspace_id"] == "ws-123"
    assert upsert_kwargs.get("on_conflict") == "workspace_id"


def test_update_manual_synthesis_fallback_on_pgrst204():
    mock_supabase = MagicMock()
    mock_table = MagicMock()
    mock_supabase.table.return_value = mock_table
    
    # First call raises column not found error (PGRST204)
    mock_table.upsert.return_value.execute.side_effect = [
        Exception("PGRST204: column 'proof_points' does not exist"),
        MagicMock(data=[{"workspace_id": "ws-123"}])
    ]

    payload = {
        "core_value_prop": "Best outreach platform",
        "identified_tone": ["Professional"],
        "proof_points": ["10x ROI"]
    }

    res = update_manual_synthesis(payload, supabase=mock_supabase, workspace_id="ws-123")
    assert res == {"status": "success"}
    assert mock_table.upsert.call_count == 2
    fallback_dict = mock_table.upsert.call_args_list[1][0][0]
    assert "proof_points" not in fallback_dict
    assert fallback_dict["core_value_prop"] == "Best outreach platform"


def test_add_knowledge_url_blocks_loopback_and_private():
    async def _run():
        mock_supabase = MagicMock()
        mock_supabase.table.return_value.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[{"tier": "PRO"}])
        mock_supabase.table.return_value.select.return_value.eq.return_value.neq.return_value.execute.return_value = MagicMock(count=0)

        loopback_urls = [
            "http://127.0.0.1/secrets",
            "http://localhost:8000/api",
            "http://127.0.0.2:3000",
            "http://0.0.0.0/test",
            "http://internal.service.local/leak"
        ]
        for url in loopback_urls:
            with pytest.raises(HTTPException) as exc_info:
                await add_knowledge_url(UrlUpload(url=url), supabase=mock_supabase, workspace_id="ws-123")
            assert exc_info.value.status_code == 400
    asyncio.run(_run())


def test_profile_knowledge_target_url_blocks_loopback_and_private():
    mock_supabase = MagicMock()
    loopback_urls = [
        "http://127.0.0.1:8080",
        "http://localhost/test",
        "http://company.internal/admin"
    ]
    for url in loopback_urls:
        with pytest.raises(HTTPException) as exc_info:
            profile_knowledge_target_url(UrlProfileRequest(url=url), supabase=mock_supabase, workspace_id="ws-123")
        assert exc_info.value.status_code == 400


def test_finalize_asset_processing_defaults_to_trigger_synthesis_true():
    import inspect
    sig = inspect.signature(KnowledgeService._finalize_asset_processing)
    assert sig.parameters["trigger_synthesis"].default is True


def test_job_processor_syncs_before_synthesis():
    async def _run():
        mock_supabase = MagicMock()
        mock_table = MagicMock()
        mock_supabase.table.return_value = mock_table
        
        execution_order = []
        
        def mock_update(payload):
            call_mock = MagicMock()
            def mock_eq(col, val):
                exec_mock = MagicMock()
                def mock_exec():
                    if "status" in payload:
                        execution_order.append(f"update_status_{payload['status']}")
                    return MagicMock(data=[])
                exec_mock.execute = mock_exec
                return exec_mock
            call_mock.eq = mock_eq
            return call_mock
            
        mock_table.update = mock_update
        
        with patch.object(KnowledgeService, "process_url_bg", new_callable=AsyncMock), \
             patch.object(KnowledgeService, "update_synthesis", new_callable=AsyncMock) as mock_synth:
            async def mock_update_synthesis(*args, **kwargs):
                execution_order.append("update_synthesis_called")
            mock_synth.side_effect = mock_update_synthesis

            job = {
                "id": "job-1",
                "job_type": "url",
                "workspace_id": "ws-123",
                "asset_id": "asset-1",
                "payload": {"url": "https://example.com"}
            }
            await process_single_job(job, mock_supabase)
            
            # Verify asset was marked synced BEFORE update_synthesis was called
            assert "update_status_synced" in execution_order
            assert "update_synthesis_called" in execution_order
            synced_idx = execution_order.index("update_status_synced")
            synth_idx = execution_order.index("update_synthesis_called")
            assert synced_idx < synth_idx

    asyncio.run(_run())


def test_ai_test_endpoints_have_rate_limiting():
    from knowledge.backend.routers.assets import router
    from core.backend.api.rate_limit import enforce_ai_rate_limit
    from fastapi.routing import APIRoute

    target_paths = {
        "/knowledge/profile-url",
        "/knowledge/test-objection",
        "/knowledge/test-drive",
        "/knowledge/test-node-sample",
    }

    found_paths = set()
    for route in router.routes:
        if isinstance(route, APIRoute) and route.path in target_paths:
            found_paths.add(route.path)
            dep_callables = [dep.dependency for dep in route.dependencies]
            assert enforce_ai_rate_limit in dep_callables, f"{route.path} missing enforce_ai_rate_limit dependency"

    assert found_paths == target_paths, f"Expected all {target_paths} to have rate limiting, but found {found_paths}"


def test_enforce_ai_rate_limit_exceeded_raises_429():
    from core.backend.api.rate_limit import enforce_ai_rate_limit, _global_limiter
    from fastapi import HTTPException

    mock_request = MagicMock()
    mock_request.headers = {"X-Forwarded-For": "198.51.100.55"}
    mock_request.client = MagicMock(host="198.51.100.55")
    mock_request.url.path = "/api/assets/knowledge/test-objection"
    mock_request.state = MagicMock(workspace_id="ws-rate-limit-test", user_id=None, api_key_id=None)
    mock_request.query_params = {}
    mock_request.path_params = {}

    mock_supabase = MagicMock()
    mock_supabase.table.return_value.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[{"tier": "FREE"}])

    test_key = "ws:ws-rate-limit-test"
    with _global_limiter.lock:
        _global_limiter.windows.pop(test_key, None)

    try:
        # First 30 requests should succeed (free tier max_requests=30)
        for _ in range(30):
            assert enforce_ai_rate_limit(request=mock_request, supabase=mock_supabase) is True

        # 31st request within the window should raise HTTP 429
        with pytest.raises(HTTPException) as exc_info:
            enforce_ai_rate_limit(request=mock_request, supabase=mock_supabase)
        assert exc_info.value.status_code == 429
        assert "Rate limit exceeded" in exc_info.value.detail
    finally:
        with _global_limiter.lock:
            _global_limiter.windows.pop(test_key, None)


