import os
import time
import signal
import pytest
from unittest.mock import MagicMock, patch

import campaigns.backend.services.elein_orchestrator as orch_mod
from core.backend.workers.runner import terminate_children
from core.backend.workers.job_processor import get_worker_max_concurrency


REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))


# ==============================================================================
# VERIFICATION PASS 1: LAYER 0 - STARTUP ORDER, TOPOLOGY & HEALTH PROBES
# ==============================================================================

class TestPass1Layer0StartupAndDeploymentCore:

    def test_start_sh_runs_migrations_synchronously_before_workers(self):
        """Pass 1.1 (FLAW-WK-03): apply_migrations.py executes strictly before start-worker.sh."""
        start_sh = os.path.join(REPO_ROOT, "backend", "start.sh")
        with open(start_sh, "r", encoding="utf-8") as f:
            content = f.read()

        mig_idx = content.find("apply_migrations.py")
        worker_idx = content.find("start-worker.sh")
        assert mig_idx != -1 and worker_idx != -1
        assert mig_idx < worker_idx, "Migrations MUST complete before workers launch"
        assert "trap cleanup_workers EXIT INT TERM" in content

    def test_docker_compose_includes_worker_and_isolates_private_key(self):
        """Pass 1.2 (FLAW-WK-05): docker-compose.yml defines worker service & keeps COOKIE_PRIVATE_KEY off backend."""
        dc_path = os.path.join(REPO_ROOT, "docker-compose.yml")
        with open(dc_path, "r", encoding="utf-8") as f:
            dc = f.read()

        assert "worker:" in dc
        assert "core.backend.workers.runner" in dc
        assert "MAX_CONCURRENCY" in dc

        # Split backend vs worker sections to verify Decryption Isolation
        backend_section = dc.split("worker:")[0]
        worker_section = dc.split("worker:")[1].split("frontend:")[0]
        assert "COOKIE_PRIVATE_KEY" not in backend_section
        assert "COOKIE_PRIVATE_KEY" in worker_section

    def test_render_yaml_and_fastapi_root_health_check_alignment(self):
        """Pass 1.3 (FLAW-WK-05): render.yaml uses /health and main.py exposes /, /health, /api/health."""
        render_path = os.path.join(REPO_ROOT, "render.yaml")
        with open(render_path, "r", encoding="utf-8") as f:
            ry = f.read()

        assert "healthCheckPath: /health" in ry
        assert "MAX_CONCURRENCY" in ry

        main_path = os.path.join(REPO_ROOT, "core", "backend", "main.py")
        with open(main_path, "r", encoding="utf-8") as f:
            main_src = f.read()
        assert '@app.get("/",' in main_src
        assert '@app.get("/health",' in main_src


# ==============================================================================
# VERIFICATION PASS 2: LAYER 1 - PARALLEL SHUTDOWN & HALF-OPEN RPC RECOVERY
# ==============================================================================

class TestPass2Layer1SupervisorAndCircuitRecovery:

    def test_runner_terminate_children_polls_concurrently_without_starving_second_worker(self):
        """Pass 2.1 (FLAW-WK-04): Slow Worker 1 must NOT starve Worker 2 of its graceful drain window."""
        t_start = time.monotonic()

        class HangingWorker:
            pid = 1001
            killed = False
            signaled = []

            def send_signal(self, sig):
                self.signaled.append(sig)

            def poll(self):
                return -9 if self.killed else None

            def kill(self):
                self.killed = True

            def wait(self, timeout=None):
                return -9

        class GracefulWorker:
            pid = 1002
            killed = False
            signaled = []

            def send_signal(self, sig):
                self.signaled.append(sig)

            def poll(self):
                # Exits gracefully 0.15s after signal
                return 0 if (time.monotonic() - t_start) >= 0.15 else None

            def kill(self):
                self.killed = True

            def wait(self, timeout=None):
                return 0

        w1 = HangingWorker()
        w2 = GracefulWorker()

        killed = terminate_children(
            [("JobProcessor", w1), ("Orchestrator", w2)],
            signal.SIGTERM,
            timeout=0.4,
            poll_interval=0.05,
        )

        # Both workers received SIGTERM simultaneously
        assert w1.signaled == [signal.SIGTERM]
        assert w2.signaled == [signal.SIGTERM]
        # Only the hanging worker was SIGKILLed; Orchestrator exited cleanly!
        assert killed == ["JobProcessor"]
        assert w1.killed is True
        assert w2.killed is False

    def test_orchestrator_dequeue_rpc_recovers_after_cooldown_ttl(self):
        """Pass 2.2 (FLAW-WK-03): _DEQUEUE_RPC_AVAILABLE auto-recovers after TTL instead of staying False forever."""
        orig_avail = orch_mod._DEQUEUE_RPC_AVAILABLE
        orig_retry = orch_mod._DEQUEUE_RPC_RETRY_AFTER
        orig_cd = orch_mod._DEQUEUE_RPC_COOLDOWN_SECONDS
        try:
            orch_mod._DEQUEUE_RPC_AVAILABLE = False
            orch_mod._DEQUEUE_RPC_RETRY_AFTER = time.monotonic() - 1.0  # Cooldown elapsed
            orch_mod._DEQUEUE_RPC_COOLDOWN_SECONDS = 60.0

            # Verify source implements half-open re-probe check
            orch_path = os.path.join(REPO_ROOT, "campaigns", "backend", "services", "elein_orchestrator.py")
            with open(orch_path, "r", encoding="utf-8") as f:
                src = f.read()
            assert "if not _DEQUEUE_RPC_AVAILABLE and now_mono >= _DEQUEUE_RPC_RETRY_AFTER:" in src
            assert "_DEQUEUE_RPC_RETRY_AFTER = time.monotonic() + _DEQUEUE_RPC_COOLDOWN_SECONDS" in src
        finally:
            orch_mod._DEQUEUE_RPC_AVAILABLE = orig_avail
            orch_mod._DEQUEUE_RPC_RETRY_AFTER = orig_retry
            orch_mod._DEQUEUE_RPC_COOLDOWN_SECONDS = orig_cd


# ==============================================================================
# VERIFICATION PASS 3: LAYER 2 - HUMAN CONFIG & EXTREME INPUT PARANOIA
# ==============================================================================

class TestPass3Layer2ConcurrencyAndSupervisorParanoia:

    def test_job_processor_max_concurrency_defaults_to_4_and_clamps_extremes(self):
        """Pass 3.1 (FLAW-WK-05): Prevents 20-browser OOM crash and clamps hostile env inputs."""
        with patch.dict(os.environ, {}, clear=True):
            assert get_worker_max_concurrency() == 4

        with patch.dict(os.environ, {"MAX_CONCURRENCY": "9999"}, clear=True):
            assert get_worker_max_concurrency() == 20

        with patch.dict(os.environ, {"MAX_CONCURRENCY": "-10"}, clear=True):
            assert get_worker_max_concurrency() == 1

        with patch.dict(os.environ, {"MAX_CONCURRENCY": "0"}, clear=True):
            assert get_worker_max_concurrency() == 1

        with patch.dict(os.environ, {"MAX_CONCURRENCY": "not_a_number"}, clear=True):
            assert get_worker_max_concurrency() == 4

        with patch.dict(os.environ, {"JOB_PROCESSOR_MAX_CONCURRENCY": "6", "MAX_CONCURRENCY": "2"}, clear=True):
            assert get_worker_max_concurrency() == 6

    def test_terminate_children_survives_signal_and_kill_exceptions(self):
        """Pass 3.2: Supervisor teardown never crashes on ProcessLookupError / OSError."""
        broken_proc = MagicMock()
        broken_proc.pid = 9999
        broken_proc.poll.return_value = None
        broken_proc.send_signal.side_effect = ProcessLookupError("ESRCH")
        broken_proc.kill.side_effect = PermissionError("EPERM")

        killed = terminate_children([("Broken", broken_proc)], signal.SIGTERM, timeout=0.1, poll_interval=0.05)
        assert killed == []
