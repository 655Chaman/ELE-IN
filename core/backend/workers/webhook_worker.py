import time
import os
import signal
import threading
import logging
from datetime import datetime, timedelta
from typing import Dict, Any, Optional
from supabase import create_client

from core.backend.core.crypto import decrypt_bytes
from integrations.backend.services.webhook_service import generate_webhook_signature

logger = logging.getLogger(__name__)

# Safe Supabase client retrieval (Layer 1 Paranoia)
def _get_supabase():
    try:
        from core.backend.api.auth_dep import get_service_client
        return get_service_client()
    except Exception:
        url = os.environ.get("SUPABASE_URL")
        key = os.environ.get("SUPABASE_SERVICE_KEY")
        if url and key:
            return create_client(url, key)
        return None

def process_delivery(delivery: Dict[str, Any], endpoint: Dict[str, Any], client: Any = None) -> Dict[str, Any]:
    """Processes a single webhook delivery using the hardened dispatcher service (Paranoia Layer 0, 1 & 2)."""
    sb = client or _get_supabase()
    if not sb:
        return {"status": "error", "message": "Supabase client unavailable"}
    from integrations.backend.services.webhook_service import dispatch_webhook_delivery
    return dispatch_webhook_delivery(delivery=delivery, endpoint=endpoint, supabase=sb)

def run_webhook_worker_cycle(
    batch_size: int = 50,
    max_workers: int = 10,
    max_concurrent_per_endpoint: int = 3,
    supabase: Any = None,
    reclaim_orphans: bool = True
) -> Dict[str, Any]:
    """
    Paranoia Layer 0, 1 & 2: Single iteration of the outbound webhook dispatcher worker.
    Enforces bounded concurrency, orphan lease reclamation, and fast-fail circuit breaking.
    """
    sb = supabase or _get_supabase()
    if not sb:
        return {"status": "error", "message": "Supabase client unavailable", "processed": 0}

    from integrations.backend.services.webhook_service import dispatch_pending_webhooks
    return dispatch_pending_webhooks(
        batch_size=batch_size,
        max_workers=max_workers,
        max_concurrent_per_endpoint=max_concurrent_per_endpoint,
        supabase=sb,
        reclaim_orphans=reclaim_orphans
    )

def poll_webhooks(
    batch_size: Optional[int] = None,
    max_workers: Optional[int] = None,
    stop_event: Optional[threading.Event] = None
):
    """
    Paranoia Layer 0, 1 & 2: Background polling daemon with graceful shutdown and thread pool execution.
    """
    logger.info("Starting Webhook Dispatch Worker (Sync with DLQ, Circuit Breaker & Worker Pool)...")
    eff_batch_size = batch_size or int(os.environ.get("WEBHOOK_WORKER_BATCH_SIZE", "50"))
    eff_max_workers = max_workers or int(os.environ.get("WEBHOOK_WORKER_CONCURRENCY", "10"))

    # Local stop event if none provided
    shutdown_ev = stop_event or threading.Event()

    def _handle_exit(sig, frame):
        logger.info(f"[Webhook Worker] Received signal {sig}. Requesting graceful shutdown...")
        shutdown_ev.set()

    # Register OS signals only in main thread
    if threading.current_thread() is threading.main_thread():
        try:
            signal.signal(signal.SIGTERM, _handle_exit)
            signal.signal(signal.SIGINT, _handle_exit)
        except (ValueError, AttributeError):
            pass

    cycle_count = 0
    while not shutdown_ev.is_set():
        try:
            cycle_count += 1
            sb = _get_supabase()
            if not sb:
                if shutdown_ev.wait(5):
                    break
                continue

            # Run cycle with periodic orphan reclamation
            reclaim = (cycle_count % 6 == 1)  # Every ~30 seconds (6 * 5s)
            result = run_webhook_worker_cycle(
                batch_size=eff_batch_size,
                max_workers=eff_max_workers,
                supabase=sb,
                reclaim_orphans=reclaim
            )

            if result.get("processed", 0) > 0:
                logger.info(f"[Webhook Worker] Batch processed: {result}")
        except Exception as e:
            logger.error(f"[Webhook Worker] Error in webhook polling loop: {e}", exc_info=True)

        if shutdown_ev.wait(5):
            break

    logger.info("[Webhook Worker] Polling daemon exited cleanly.")

if __name__ == "__main__":
    poll_webhooks()
