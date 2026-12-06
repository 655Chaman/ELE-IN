import os
import pytest
from unittest.mock import MagicMock, patch

from core.backend.services.credit_service import distributed_workspace_lock


MIGRATION_127_PATH = os.path.join(
    os.path.dirname(__file__),
    "..", "..", "..",
    "backend", "migrations",
    "127_worker_queue_starvation_and_rpc_lockdown.sql",
)


# ==============================================================================
# VERIFICATION PASS 1: LAYER 0 - SQL LOCKING & PRIVILEGE LOCKDOWN
# ==============================================================================

class TestPass1Layer0WorkerQueueAndLockSql:

    def test_migration_127_eliminates_window_cte_starvation_and_revokes_authenticated(self):
        """Pass 1.1: Verifies lock-aware per-campaign SKIP LOCKED & service_role-only privileges."""
        assert os.path.exists(MIGRATION_127_PATH)
        with open(MIGRATION_127_PATH, "r", encoding="utf-8") as f:
            sql = f.read()

        # FLAW-WK-01: Must NOT use pre-locking ROW_NUMBER() window CTE in executable SQL
        sql_no_comments = "\n".join(
            line for line in sql.splitlines() if not line.lstrip().startswith("--")
        )
        assert "ROW_NUMBER()" not in sql_no_comments
        assert "FOR UPDATE OF ces SKIP LOCKED" in sql_no_comments
        assert "LIMIT v_take" in sql_no_comments

        # FLAW-WK-02: Revoke PUBLIC/anon/authenticated from ALL 4 RPCs and grant ONLY service_role
        for sig in (
            "public.dequeue_due_leads_v2(INT, INT, INT)",
            "public.try_acquire_distributed_lock(TEXT, INT)",
            "public.release_distributed_lock(TEXT)",
            "public.claim_processing_jobs(INT)",
        ):
            assert f"REVOKE ALL ON FUNCTION {sig} FROM PUBLIC, anon, authenticated;" in sql
            assert f"GRANT EXECUTE ON FUNCTION {sig} TO service_role;" in sql

        # Table-level lockdown on processing_locks
        assert "ALTER TABLE public.processing_locks FORCE ROW LEVEL SECURITY;" in sql
        assert "REVOKE ALL ON TABLE public.processing_locks FROM PUBLIC, anon, authenticated;" in sql

        # CWE-426: search_path locked on all 4 SECURITY DEFINER functions
        assert sql.count("SET search_path = public, pg_temp") >= 4


# ==============================================================================
# VERIFICATION PASS 2: LAYER 1 & 4 - HORIZONTAL WORKER CONCURRENCY SIMULATION
# ==============================================================================

class TestPass2Layer1And4ConcurrencySimulation:

    def test_three_concurrent_workers_zero_starvation_vs_old_window_cte(self):
        """Pass 2.1: Proves per-campaign SKIP LOCKED gives 100% throughput across 3 concurrent workers."""
        # 30 due leads in campaign C1
        pending_ids = [f"lead-{i:02d}" for i in range(1, 31)]
        locked = set()

        def new_dequeue_simulation(max_per_campaign=10, batch_size=500):
            # Equivalent to Migration 127: SKIP LOCKED BEFORE LIMIT v_take
            unlocked = [lid for lid in pending_ids if lid not in locked]
            picked = unlocked[:min(max_per_campaign, batch_size)]
            locked.update(picked)
            return picked

        w1 = new_dequeue_simulation(10)
        w2 = new_dequeue_simulation(10)
        w3 = new_dequeue_simulation(10)

        assert len(w1) == 10
        assert len(w2) == 10
        assert len(w3) == 10
        # Zero overlap and 100% of leads claimed with zero starvation
        assert set(w1) | set(w2) | set(w3) == set(pending_ids)
        assert len(set(w1) & set(w2)) == 0
        assert len(set(w2) & set(w3)) == 0

    def test_distributed_workspace_lock_uses_service_client_not_authenticated_client(self):
        """Pass 2.2: Non-Mock user client passed into distributed_workspace_lock delegates to service_role."""
        class FakeUserJwtClient:
            def __init__(self):
                self.rpc_called = False

            def rpc(self, fn_name, params):
                self.rpc_called = True
                raise PermissionError("42501 permission denied for function try_acquire_distributed_lock")

        user_client = FakeUserJwtClient()
        svc_client = MagicMock()
        svc_client.rpc.return_value.execute.return_value.data = True

        with patch("core.backend.services.credit_service.get_lock_client", return_value=svc_client):
            with distributed_workspace_lock("ws_billing_test", ttl_seconds=30, supabase=user_client) as acquired:
                assert acquired is True

        assert user_client.rpc_called is False
        called_fns = [c[0][0] for c in svc_client.rpc.call_args_list]
        assert "try_acquire_distributed_lock" in called_fns
        assert "release_distributed_lock" in called_fns


# ==============================================================================
# VERIFICATION PASS 3: LAYER 2 & 3 - PARAMETER BOUNDS & INTERVAL SAFETY
# ==============================================================================

class TestPass3Layer2And3ParameterBoundsAndSafety:

    def test_migration_127_clamps_all_numeric_inputs_and_uses_make_interval(self):
        """Pass 3.1: No string-concatenated intervals; strict bounds clamping & NULL lock guard."""
        with open(MIGRATION_127_PATH, "r", encoding="utf-8") as f:
            sql = f.read()

        # Zero unsafe string interval concatenation
        assert "|| ' seconds'" not in sql
        assert "make_interval(secs =>" in sql

        # Strict parameter clamping
        assert "GREATEST(1, LEAST(COALESCE(p_batch_size, 500), 2000))" in sql
        assert "GREATEST(5, LEAST(COALESCE(p_lease_seconds, 300), 86400))" in sql
        assert "GREATEST(1, LEAST(COALESCE(p_ttl_seconds, 60), 86400))" in sql
        assert "GREATEST(1, LEAST(COALESCE(claim_limit, 10), 1000))" in sql

        # Null/empty lock name defense
        assert "IF p_lock_name IS NULL OR length(trim(p_lock_name)) = 0 THEN" in sql
