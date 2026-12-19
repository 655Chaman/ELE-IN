"""
core/backend/workers/runner.py — Production Multi-Worker Supervisor Daemon
Rigorously built under the Three-Layer Logic Architecture (Paranoia Framework).

Runs and supervises both:
1. core.backend.workers.job_processor (Knowledge base, embeddings, asset ingestion, HubSpot sync)
2. core.backend.workers.orchestrator_worker (Campaign execution states, sequence dispatch, outbox sweep)

Guarantees:
- Isolated memory spaces (Playwright browser memory will not corrupt async event loop).
- Clean signal forwarding (SIGTERM / SIGINT) for zero-downtime deployments.
- Automatic fail-fast restart: If either critical worker crashes, exits with error so Docker/Render restarts container.
"""

import sys
import os
import time
import signal
import subprocess
import logging

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] [Supervisor] %(message)s"
)
logger = logging.getLogger("elein.supervisor")

_CHILD_PROCESSES = []
_SHUTTING_DOWN = False


def terminate_children(children, sig, timeout: float = 12.0, poll_interval: float = 0.1):
    """
    Sovereign Paranoia Layer 1 (FLAW-WK-04): Symmetric Parallel Graceful Shutdown.
    - Signals ALL worker processes simultaneously.
    - Polls ALL workers concurrently against a shared monotonic deadline so a slow
      first worker NEVER starves subsequent workers of their graceful drain window.
    - Force-kills (SIGKILL) only stragglers that remain alive after the full deadline,
      then reaps their exit statuses to prevent zombie processes.
    """
    sig_name = signal.Signals(sig).name if isinstance(sig, (int, signal.Signals)) else str(sig)
    for name, proc in children:
        if proc.poll() is None:
            logger.info(f"Sending {sig_name} to {name} (PID: {proc.pid})...")
            try:
                proc.send_signal(sig)
            except Exception as e:
                logger.warning(f"Could not signal {name}: {e}")

    deadline = time.monotonic() + max(0.1, float(timeout))
    alive = [(name, proc) for name, proc in children if proc.poll() is None]

    while alive and time.monotonic() < deadline:
        still_alive = []
        for name, proc in alive:
            if proc.poll() is None:
                still_alive.append((name, proc))
            else:
                logger.info(f"Worker {name} terminated cleanly.")
        alive = still_alive
        if alive:
            sleep_for = min(poll_interval, max(0.0, deadline - time.monotonic()))
            if sleep_for > 0:
                time.sleep(sleep_for)

    killed = []
    for name, proc in alive:
        if proc.poll() is None:
            logger.warning(f"Worker {name} did not exit within {timeout}s timeout. Killing forcefully...")
            try:
                proc.kill()
                killed.append(name)
            except Exception as kill_err:
                logger.warning(f"Failed to kill worker {name}: {kill_err}")
            try:
                proc.wait(timeout=2)
            except Exception:
                pass
    return killed


def _forward_signal(sig, frame, exit_code: int = 0):
    global _SHUTTING_DOWN
    if _SHUTTING_DOWN:
        return
    _SHUTTING_DOWN = True
    sig_name = signal.Signals(sig).name
    logger.info(f"Received {sig_name}. Forwarding shutdown signal to all background workers...")

    terminate_children(_CHILD_PROCESSES, sig, timeout=12.0)

    logger.info("All background workers terminated. Exiting supervisor.")
    sys.exit(exit_code)


def main():
    signal.signal(signal.SIGINT, _forward_signal)
    signal.signal(signal.SIGTERM, _forward_signal)

    python_bin = sys.executable
    logger.info(f"Starting Ele-in Production Multi-Worker Supervisor using Python: {python_bin}")

    env = os.environ.copy()
    env["PYTHONUNBUFFERED"] = "1"

    # Worker 1: Job Processor (Knowledge Base, Scraping, Vector Embeddings, HubSpot)
    logger.info("Spawning Job Processor daemon (core.backend.workers.job_processor)...")
    job_proc = subprocess.Popen(
        [python_bin, "-m", "core.backend.workers.job_processor"],
        env=env
    )
    _CHILD_PROCESSES.append(("JobProcessor", job_proc))

    # Worker 2: Campaign Orchestrator Daemon (Sequence Engine, Outbox Events, Leads Dispatch)
    logger.info("Spawning Campaign Orchestrator daemon (core.backend.workers.orchestrator_worker)...")
    orch_proc = subprocess.Popen(
        [python_bin, "-m", "core.backend.workers.orchestrator_worker"],
        env=env
    )
    _CHILD_PROCESSES.append(("Orchestrator", orch_proc))

    # Worker 3: Outbound Webhook Dispatcher Daemon (Real-Time Event Delivery, Backoff, DLQ)
    logger.info("Spawning Outbound Webhook Dispatcher daemon (core.backend.workers.webhook_worker)...")
    wh_proc = subprocess.Popen(
        [python_bin, "-m", "core.backend.workers.webhook_worker"],
        env=env
    )
    _CHILD_PROCESSES.append(("WebhookWorker", wh_proc))

    # Worker 4: Transactional Outbox & Retention Poller Daemon (Invites, Alerts, GDPR Prune)
    logger.info("Spawning Outbox Poller daemon (inbox.backend.services.outbox_worker)...")
    outbox_proc = subprocess.Popen(
        [python_bin, "-m", "inbox.backend.services.outbox_worker"],
        env=env
    )
    _CHILD_PROCESSES.append(("OutboxWorker", outbox_proc))

    # Worker 5: Autonomous Account Health & Auto-Cooling Cron (15m cadence)
    logger.info("Spawning Health Check Cron daemon (core.backend.services.health_check_cron --loop)...")
    health_proc = subprocess.Popen(
        [python_bin, "-m", "core.backend.services.health_check_cron", "--loop"],
        env=env
    )
    _CHILD_PROCESSES.append(("HealthCheckCron", health_proc))

    logger.info(
        f"Workers spawned successfully. JobProcessor PID: {job_proc.pid}, "
        f"Orchestrator PID: {orch_proc.pid}, WebhookWorker PID: {wh_proc.pid}, "
        f"OutboxWorker PID: {outbox_proc.pid}, HealthCheckCron PID: {health_proc.pid}"
    )

    # Paranoia Layer 1: Continuous Liveness Monitoring
    # If either worker process dies unexpectedly, terminate remaining workers and fail fast so container restarts.
    while not _SHUTTING_DOWN:
        time.sleep(2)
        for name, proc in _CHILD_PROCESSES:
            poll_code = proc.poll()
            if poll_code is not None:
                logger.error(f"CRITICAL: Worker {name} (PID: {proc.pid}) unexpectedly exited with code {poll_code}!")
                logger.error("Initiating fail-fast shutdown to trigger container restart...")
                _forward_signal(signal.SIGTERM, None, exit_code=(poll_code or 1))
                sys.exit(poll_code or 1)


if __name__ == "__main__":
    main()
