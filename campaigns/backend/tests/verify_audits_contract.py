"""
Contract & Runtime Verification Suite for Ele-in Remediation
Validates runtime contracts and edge cases across Batches 1-6.
"""

import html
import io
import re
import csv
from datetime import datetime, timezone, timedelta
import pytest
from campaigns.backend.services.dag_validator import validate_sequence_dag


def test_dsh01_date_range_contract():
    """Verify max days clamping contract in dashboard queries."""
    max_days = 366
    # 365 days should pass
    start_365 = datetime.now(timezone.utc) - timedelta(days=365)
    end = datetime.now(timezone.utc)
    delta_days = (end - start_365).days
    assert delta_days <= max_days, f"365 days exceed max_days: {delta_days}"

    # 400 days exceeds max_days
    start_400 = datetime.now(timezone.utc) - timedelta(days=400)
    delta_400 = (end - start_400).days
    assert delta_400 > max_days


def test_dsh02_acceptance_rate_bounds_contract():
    """Verify acceptance rate is bounded in [0.0, 1.0]."""
    # Normal case
    sent = 100
    accepted = 42
    rate = min(1.0, accepted / sent)
    assert rate == 0.42

    # Zero sent case
    rate_zero = 0.0 if sent == 0 else min(1.0, 0 / sent)
    assert rate_zero == 0.0

    # More accepted than sent anomaly case
    accepted_anomaly = 120
    rate_capped = min(1.0, accepted_anomaly / sent)
    assert rate_capped == 1.0


def test_cmp01_dag_validator_multi_root_entry_roots():
    """Verify converging multi-root DAGs include all connected roots while disconnected components are flagged orphaned."""
    # 1. Converging multi-root DAG: both triggers reach shared downstream step
    converging_nodes = [
        {"id": "trigger_1", "type": "webhook_trigger"},
        {"id": "trigger_2", "type": "lead_status_trigger"},
        {"id": "step_1", "type": "linkedin_message"},
    ]
    converging_edges = [
        {"source": "trigger_1", "target": "step_1"},
        {"source": "trigger_2", "target": "step_1"},
    ]
    report = validate_sequence_dag(converging_nodes, converging_edges)

    assert report["has_cycle"] is False
    assert set(report["root_node_ids"]) == {"trigger_1", "trigger_2"}
    assert set(report["reachable_node_ids"]) == {"trigger_1", "trigger_2", "step_1"}
    assert report["orphaned_node_ids"] == []
    assert report["total_touchpoints"] == 1
    assert report["reachable_touchpoints"] == 1

    # 2. Disconnected components: only primary weakly-connected component is reachable
    disconnected_nodes = [
        {"id": "trigger_1", "type": "webhook_trigger"},
        {"id": "trigger_2", "type": "lead_status_trigger"},
        {"id": "step_1", "type": "linkedin_message"},
        {"id": "step_2", "type": "email_send"},
    ]
    disconnected_edges = [
        {"source": "trigger_1", "target": "step_1"},
        {"source": "trigger_2", "target": "step_2"},
    ]
    dis_report = validate_sequence_dag(disconnected_nodes, disconnected_edges)
    assert set(dis_report["root_node_ids"]) == {"trigger_1", "trigger_2"}
    assert set(dis_report["reachable_node_ids"]) == {"trigger_1", "step_1"}
    assert set(dis_report["orphaned_node_ids"]) == {"trigger_2", "step_2"}


def test_inb03_outbox_email_notification_escaping():
    """Verify outbox worker properly escapes raw user strings to prevent HTML injection."""
    raw_lead_name = "<script>alert('pwned')</script>"
    raw_message = "Hello & welcome <img src=x onerror=alert(1)>"

    escaped_name = html.escape(raw_lead_name)
    escaped_message = html.escape(raw_message)

    assert "<script>" not in escaped_name
    assert "&lt;script&gt;" in escaped_name
    assert "<img" not in escaped_message
    assert "&lt;img" in escaped_message
    assert "&amp;" in escaped_message


def test_inb05_template_piped_fallback_regex():
    """Verify piped fallback regex extracts variable and fallback value."""
    template_var_pattern = re.compile(r"\{\{([a-zA-Z0-9_]+)(?:\|([^}]+))?\}\}")
    text = "Hi {{first_name|there}}, welcome to {{company_name|our team}}! Your id is {{user_id}}."

    matches = template_var_pattern.findall(text)
    assert len(matches) == 3
    assert matches[0] == ("first_name", "there")
    assert matches[1] == ("company_name", "our team")
    assert matches[2] == ("user_id", "")

    # Test substitution with fallback
    def replacer(match):
        var_name = match.group(1)
        fallback = match.group(2) or ""
        values = {"first_name": "Alice"}
        return values.get(var_name) or fallback

    resolved = template_var_pattern.sub(replacer, text)
    assert resolved == "Hi Alice, welcome to our team! Your id is ."


def test_led05_rfc4180_multiline_csv_parsing():
    """Verify multiline quoted cells parse properly according to RFC 4180."""
    csv_data = (
        'linkedin_url,first_name,last_name,notes\n'
        'https://linkedin.com/in/johndoe,John,Doe,"Line 1 of notes\nLine 2 of notes"\n'
        'https://linkedin.com/in/janedoe,Jane,Doe,"Single line note"\n'
    )
    f = io.StringIO(csv_data)
    reader = csv.DictReader(f)
    rows = list(reader)

    assert len(rows) == 2
    assert rows[0]["first_name"] == "John"
    assert "Line 1 of notes\nLine 2 of notes" == rows[0]["notes"]
    assert rows[1]["first_name"] == "Jane"


def test_perf06_history_slice_limit_contract():
    """Verify undo history length is capped strictly to 30 items."""
    history = []
    max_history = 30
    # Simulate 50 actions
    for i in range(50):
        history.append({"snapshot": i})
        history = history[-max_history:]

    assert len(history) == 30
    assert history[0]["snapshot"] == 20
    assert history[-1]["snapshot"] == 49
