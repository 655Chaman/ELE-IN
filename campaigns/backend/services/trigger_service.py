"""
Trigger Service
Manages incoming webhooks and schedule-based triggers for workflows.
"""

from typing import Optional, Any

import structlog

try:
    from core.backend.services.workflow_executor import execute_workflow_sync
except ImportError:
    execute_workflow_sync = None

try:
    from core.backend.services.workflow_service import get_workflow
except ImportError:
    get_workflow = None

logger = structlog.get_logger()


def trigger_workflow_by_webhook(
    workflow_id: str,
    payload: dict[str, Any],
    workspace_id: Optional[str] = None,
) -> Optional[str]:
    """
    Trigger a workflow from an inbound webhook payload.
    Enforces workspace tenant ownership when workspace_id is known and provides
    both webhook.body and webhook.payload in seed_context.
    """
    if not callable(get_workflow) or not callable(execute_workflow_sync):
        logger.warning("trigger.webhook.workflow_engine_unavailable", workflow_id=workflow_id)
        return None
    wf = get_workflow(workflow_id)
    if not wf:
        logger.warning("trigger.webhook.workflow_not_found", workflow_id=workflow_id)
        return None

    wf_ws = getattr(wf, "workspace_id", None) if not isinstance(wf, dict) else wf.get("workspace_id")
    if workspace_id is not None:
        clean_ws = str(workspace_id).strip()
        if not clean_ws or (wf_ws is not None and str(wf_ws).strip() != clean_ws):
            logger.warning(
                "trigger.webhook.workspace_mismatch",
                workflow_id=workflow_id,
                expected_workspace_id=wf_ws,
                provided_workspace_id=clean_ws,
            )
            return None

    # Check if this workflow actually has a webhook trigger node
    nodes = wf.definition.nodes if hasattr(wf, "definition") else wf.get("definition", {}).get("nodes", [])
    has_webhook_trigger = any(
        (getattr(node, "type", None) if not isinstance(node, dict) else node.get("type")) == "trigger_webhook"
        for node in nodes
    )
    if not has_webhook_trigger:
        logger.warning("trigger.webhook.no_webhook_node", workflow_id=workflow_id)
        return None

    # Seed context provides both {{webhook.body}} and {{webhook.payload}}
    seed_context = {
        "webhook": {
            "body": payload,
            "payload": payload,
        }
    }

    run_id = execute_workflow_sync(workflow_id, seed_context)
    logger.info("trigger.webhook.started", workflow_id=workflow_id, run_id=run_id)
    return run_id
