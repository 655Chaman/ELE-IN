import unittest
from unittest.mock import MagicMock, patch
from datetime import datetime, timezone, timedelta

from campaigns.backend.services.warmup_service import (
    calculate_daily_ramp_limit,
    check_domain_dnsbl,
    audit_domain_dns_health,
)
from integrations.backend.services.mailbox_warmup_service import (
    advance_inbox_warmup_tick,
    calculate_inbox_warmup_health_score,
)
from campaigns.backend.services.elein_executor import EleInNodeExecutor, Branch
from campaigns.backend.services.elein_orchestrator import EleInOrchestrator
from campaigns.backend.services.dag_validator import validate_campaign_dag


class TestFlawW02WarmupRampAnomalyAndBlacklistDrift(unittest.TestCase):
    """
    Sovereign Paranoia Crucible: Flaw W-02
    Warmup Pod Ramp Velocity Anomaly Detection & Toxic Domain Deliverability Blacklist Drift.
    Exhaustive verification across Layer 0, Layer 1, and Layer 2.
    """

    # =========================================================================
    # LAYER 0: FOUNDATIONAL MECHANICS
    # =========================================================================

    def test_layer0_calculate_daily_ramp_limit_normal_progression(self):
        """Verifies standard gentle, balanced, aggressive curves advance properly when no anomalies exist."""
        # Gentle: starts at 3, +1 every 2 days
        self.assertEqual(calculate_daily_ramp_limit(1, "gentle", 40), 3)
        self.assertEqual(calculate_daily_ramp_limit(2, "gentle", 40), 4)
        self.assertEqual(calculate_daily_ramp_limit(4, "gentle", 40), 5)

        # Balanced: starts at 5, +2 every day
        self.assertEqual(calculate_daily_ramp_limit(1, "balanced", 40), 7)
        self.assertEqual(calculate_daily_ramp_limit(5, "balanced", 40), 15)

        # Aggressive: starts at 8, +3 every day
        self.assertEqual(calculate_daily_ramp_limit(1, "aggressive", 40), 11)
        self.assertEqual(calculate_daily_ramp_limit(5, "aggressive", 40), 23)

    def test_layer0_calculate_daily_ramp_limit_bounce_anomaly_tripwire(self):
        """Verifies elevated bounce rate (>2.0%) freezes ramp at base floor and critical bounce rate (>=3.0%) throttles limit by 50%."""
        # Balanced day 10 normal is 5 + (10 * 2) = 25
        self.assertEqual(calculate_daily_ramp_limit(10, "balanced", 40), 25)

        # Elevated bounce rate (2.5% > 2.0%): frozen to base floor (5)
        throttled_elevated = calculate_daily_ramp_limit(10, "balanced", 40, bounce_rate=2.5)
        self.assertEqual(throttled_elevated, 5)

        # Critical bounce rate (3.5% >= 3.0%): throttles 25 down by 50% -> 12
        throttled_critical = calculate_daily_ramp_limit(10, "balanced", 40, bounce_rate=3.5)
        self.assertEqual(throttled_critical, 12)

    def test_layer0_calculate_daily_ramp_limit_spam_anomaly_tripwire(self):
        """Verifies spam complaint rate >0.08% throttles volume by 50% to prevent Google/Yahoo postmaster cliff."""
        # Balanced day 10 normal is 25
        throttled_spam = calculate_daily_ramp_limit(10, "balanced", 40, spam_rate=0.09)
        self.assertEqual(throttled_spam, 12)

    def test_layer0_calculate_daily_ramp_limit_blacklist_tripwire(self):
        """Verifies blacklisted mailbox immediately returns 0 daily limit to protect domain reputation."""
        zero_limit = calculate_daily_ramp_limit(10, "balanced", 40, blacklisted=True)
        self.assertEqual(zero_limit, 0)

        # Also via recent_metrics dictionary
        zero_via_metrics = calculate_daily_ramp_limit(
            10, "balanced", 40, recent_metrics={"blacklisted": True}
        )
        self.assertEqual(zero_via_metrics, 0)

    def test_layer0_advance_inbox_warmup_tick_normal_advances_day(self):
        """Verifies clean inbox increments current_ramp_day from day 1 to day 2."""
        clean_inbox = {
            "id": "inb-clean-01",
            "current_ramp_day": 1,
            "warmup_days_active": 1,
            "bounce_rate_pct": 0.0,
            "spam_rate_pct": 0.0,
            "ramp_strategy": "LOGARITHMIC",
            "max_daily_limit": 40,
        }
        updated = advance_inbox_warmup_tick(clean_inbox, supabase=None)
        self.assertEqual(updated["current_ramp_day"], 2)
        self.assertEqual(updated["warmup_days_active"], 2)
        self.assertFalse(updated["ramp_anomaly_detected"])
        self.assertGreater(updated["today_cold_cap"], 0)

    def test_layer0_advance_inbox_warmup_tick_freezes_on_bounce_spike(self):
        """Verifies inbox with elevated bounce rate (2.5% > 2.0%) freezes current_ramp_day and flags anomaly."""
        elevated_inbox = {
            "id": "inb-bounce-01",
            "current_ramp_day": 5,
            "warmup_days_active": 5,
            "bounce_rate_pct": 2.5,
            "spam_rate_pct": 0.0,
            "ramp_strategy": "LOGARITHMIC",
            "max_daily_limit": 40,
        }
        updated = advance_inbox_warmup_tick(elevated_inbox, supabase=None)
        # Ramp day frozen at 5 (not stepped to 6)
        self.assertEqual(updated["current_ramp_day"], 5)
        self.assertEqual(updated["warmup_days_active"], 5)
        self.assertTrue(updated["ramp_anomaly_detected"])
        self.assertTrue(any("bounce" in r.lower() for r in updated["ramp_anomaly_reasons"]))

    def test_layer0_advance_inbox_warmup_tick_decelerates_on_critical_bounce_or_blacklist(self):
        """Verifies inbox with critical bounce rate (4.0% >= 3.0%) or blacklisted status decelerates day and zeroes cold outreach."""
        critical_inbox = {
            "id": "inb-crit-01",
            "current_ramp_day": 7,
            "warmup_days_active": 7,
            "bounce_rate_pct": 4.0,
            "spam_rate_pct": 0.0,
            "ramp_strategy": "LOGARITHMIC",
            "max_daily_limit": 40,
        }
        updated = advance_inbox_warmup_tick(critical_inbox, supabase=None)
        # Decelerated from 7 to 6
        self.assertEqual(updated["current_ramp_day"], 6)
        self.assertTrue(updated["ramp_anomaly_detected"])

        # Blacklisted inbox zeroes cold outreach
        blacklisted_inbox = {
            "id": "inb-bl-01",
            "current_ramp_day": 5,
            "warmup_days_active": 5,
            "blacklisted": True,
            "ramp_strategy": "LOGARITHMIC",
            "max_daily_limit": 40,
        }
        bl_updated = advance_inbox_warmup_tick(blacklisted_inbox, supabase=None)
        self.assertEqual(bl_updated["current_ramp_day"], 4)  # decelerated
        self.assertEqual(bl_updated["today_cold_cap"], 0)    # zero cold outreach
        self.assertTrue(bl_updated["ramp_anomaly_detected"])

    def test_layer0_executor_dynamic_failover_replaces_burned_sender(self):
        """
        Verifies that when the assigned sender is burned/quarantined, EleInNodeExecutor
        dynamically fails over to a healthy inbox in the pool, breaks stale affinity, and continues.
        """
        import os
        import urllib.request
        mock_sb = MagicMock()
        # Mock stale lock deletion
        mock_delete = MagicMock()
        mock_delete.eq.return_value.eq.return_value.execute.return_value = MagicMock(data=[])
        mock_sb.table.return_value.delete.return_value = mock_delete
        # Mock affinity lock insertion
        mock_insert = MagicMock()
        mock_insert.execute.return_value = MagicMock(data=[{"id": "lock-new"}])
        mock_sb.table.return_value.insert.return_value = mock_insert

        executor = EleInNodeExecutor(
            campaign_id="cmp-w02-failover",
            workspace_id="ws-test",
            supabase=mock_sb,
        )

        healthy_replacement = {
            "id": "inb-healthy-99",
            "email": "sarah@outbound-scale.com",
            "status": "ACTIVE",
            "domain_burnout_status": "HEALTHY",
            "emergency_paused": False,
            "sent_today": 5,
            "max_daily_limit": 50,
            "deliverability_score": 95,
            "warmup_health_score": 95,
        }

        burned_inbox = {
            "id": "inb-burned-01",
            "email": "alex@burned-domain.com",
            "status": "QUARANTINED",
            "domain_burnout_status": "BURNOUT_QUARANTINED",
            "emergency_paused": True,
        }

        node_data = {
            "action": "send_email",
            "lead_id": "lead-1234",
            "to_email": "prospect@targetcorp.com",
            "subject": "Quick partnership sync",
            "body": "Hi there, wanted to follow up.",
            "selected_inbox": burned_inbox,
            "from_email": "alex@burned-domain.com",
            "sender_pool_inboxes": [burned_inbox, healthy_replacement],
            "use_sender_pool": True,
        }

        mock_resp = MagicMock()
        mock_resp.status = 202
        mock_resp.__enter__.return_value = mock_resp

        with patch.dict(os.environ, {"SENDGRID_API_KEY": "SG.test_key_w02"}):
            with patch("urllib.request.urlopen", return_value=mock_resp):
                with patch("campaigns.backend.services.warmup_service.audit_domain_dns_health", return_value={"overall_dns_health_score": 95}):
                    res = executor.execute("send_email", node_data, linkedin_url=None)

        # Must NOT fail the lead
        self.assertNotEqual(res.get("branch"), Branch.FAILED.value)
        self.assertEqual(res.get("status"), "success")
        # Sender email must have been dynamically replaced with healthy replacement
        self.assertEqual(res.get("from_email"), "sarah@outbound-scale.com")

    def test_layer0_executor_defers_when_no_healthy_senders_available(self):
        """
        Verifies that when all senders are burned/quarantined and no healthy failover inboxes exist,
        EleInNodeExecutor returns status="deferred" with delta hours rather than terminating prospect via Branch.FAILED.
        """
        mock_sb = MagicMock()
        mock_delete = MagicMock()
        mock_delete.eq.return_value.eq.return_value.execute.return_value = MagicMock(data=[])
        mock_sb.table.return_value.delete.return_value = mock_delete

        executor = EleInNodeExecutor(
            campaign_id="cmp-w02-exhausted",
            workspace_id="ws-test",
            supabase=mock_sb,
        )

        burned_inbox_1 = {
            "id": "inb-burned-01",
            "email": "alex@burned-domain.com",
            "status": "QUARANTINED",
            "domain_burnout_status": "BURNOUT_QUARANTINED",
            "emergency_paused": True,
        }
        burned_inbox_2 = {
            "id": "inb-burned-02",
            "email": "support@burned-domain.com",
            "status": "PAUSED",
            "domain_burnout_status": "BURNOUT",
            "emergency_paused": True,
        }

        node_data = {
            "action": "send_email",
            "lead_id": "lead-1234",
            "to_email": "prospect@targetcorp.com",
            "subject": "Meeting request",
            "body": "Hello",
            "selected_inbox": burned_inbox_1,
            "from_email": "alex@burned-domain.com",
            "sender_pool_inboxes": [burned_inbox_1, burned_inbox_2],
            "use_sender_pool": True,
        }

        res = executor.execute("send_email", node_data, linkedin_url=None)

        # Must be deferred, NOT fatal error or Branch.FAILED
        self.assertEqual(res.get("status"), "deferred")
        self.assertIn(
            res.get("reason"),
            ("no_healthy_inboxes_available", "sender_inbox_burned_and_no_healthy_failover")
        )
        self.assertEqual(res.get("next_run_delta_hours"), 6)
        self.assertTrue(res.get("reschedule"))

    # =========================================================================
    # LAYER 1: ENVIRONMENTAL FAILURE ANALYSIS
    # =========================================================================

    def test_layer1_dnsbl_mock_lookup_detects_blacklisting(self):
        """Verifies check_domain_dnsbl detects public blacklist listings via mock_dns mappings."""
        # 1. Clean domain
        clean_res = check_domain_dnsbl("clean-agency.com", mock_dns={})
        self.assertFalse(clean_res["blacklisted"])
        self.assertEqual(clean_res["dnsbl_listings"], [])

        # 2. Blacklisted domain via 127.0.0.2 A-record
        blacklisted_mock = {
            "toxic-domain.com.zen.spamhaus.org": {"A": "127.0.0.2"},
            "toxic-domain.com.bl.spamcop.net": {"A": "127.0.0.2"},
        }
        bl_res = check_domain_dnsbl("toxic-domain.com", mock_dns=blacklisted_mock)
        self.assertTrue(bl_res["blacklisted"])
        self.assertIn("zen.spamhaus.org", bl_res["dnsbl_listings"])
        self.assertIn("bl.spamcop.net", bl_res["dnsbl_listings"])

        # 3. Blacklist flag via shortcut
        shortcut_res = check_domain_dnsbl("banned-domain.com", mock_dns={"blacklisted": True})
        self.assertTrue(shortcut_res["blacklisted"])

    def test_layer1_dns_drift_detection_spf_downgrade(self):
        """Verifies audit_domain_dns_health flags dns_drift_detected when SPF drops from ~all to permissive +all."""
        previous_audit = {
            "domain": "outbound-corp.com",
            "spf_valid": True,
            "spf_record": "v=spf1 include:_spf.google.com ~all",
            "dmarc_valid": True,
            "dmarc_policy": "v=DMARC1; p=quarantine",
            "mx_valid": True,
            "mx_records": ["aspmx.l.google.com"],
        }

        # Current DNS has permissive +all
        current_mock_dns = {
            "outbound-corp.com": ["v=spf1 include:_spf.google.com +all"],
            "_dmarc.outbound-corp.com": ["v=DMARC1; p=quarantine"],
            "google._domainkey.outbound-corp.com": ["v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC"],
            "mx:outbound-corp.com": ["aspmx.l.google.com"],
        }

        audit = audit_domain_dns_health(
            "outbound-corp.com",
            mock_dns=current_mock_dns,
            previous_audit=previous_audit,
            supabase=None,
        )

        self.assertTrue(audit["dns_drift_detected"])
        self.assertTrue(any("spf" in d.lower() for d in audit["drift_details"]))
        # Score must be penalized for both +all and drift
        self.assertLess(audit["overall_dns_health_score"], 85)

    def test_layer1_dns_drift_detection_dmarc_downgrade(self):
        """Verifies audit_domain_dns_health flags dns_drift_detected when DMARC drops from quarantine to none."""
        previous_audit = {
            "domain": "outbound-corp.com",
            "spf_valid": True,
            "spf_record": "v=spf1 include:_spf.google.com ~all",
            "dmarc_valid": True,
            "dmarc_policy": "v=DMARC1; p=quarantine",
            "mx_valid": True,
            "mx_records": ["aspmx.l.google.com"],
        }

        # Current DNS downgraded to p=none
        current_mock_dns = {
            "outbound-corp.com": ["v=spf1 include:_spf.google.com ~all"],
            "_dmarc.outbound-corp.com": ["v=DMARC1; p=none"],
            "google._domainkey.outbound-corp.com": ["v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC"],
            "mx:outbound-corp.com": ["aspmx.l.google.com"],
        }

        audit = audit_domain_dns_health(
            "outbound-corp.com",
            mock_dns=current_mock_dns,
            previous_audit=previous_audit,
            supabase=None,
        )

        self.assertTrue(audit["dns_drift_detected"])
        self.assertTrue(any("dmarc" in d.lower() for d in audit["drift_details"]))

    def test_layer1_dns_drift_detection_mx_vanished(self):
        """Verifies audit_domain_dns_health flags dns_drift_detected when MX records vanish."""
        previous_audit = {
            "domain": "outbound-corp.com",
            "spf_valid": True,
            "spf_record": "v=spf1 include:_spf.google.com ~all",
            "dmarc_valid": True,
            "dmarc_policy": "v=DMARC1; p=quarantine",
            "mx_valid": True,
            "mx_records": ["aspmx.l.google.com"],
        }

        # Current DNS has no MX records
        current_mock_dns = {
            "outbound-corp.com": ["v=spf1 include:_spf.google.com ~all"],
            "_dmarc.outbound-corp.com": ["v=DMARC1; p=quarantine"],
            "google._domainkey.outbound-corp.com": ["v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC"],
            "mx:outbound-corp.com": [],
        }

        audit = audit_domain_dns_health(
            "outbound-corp.com",
            mock_dns=current_mock_dns,
            previous_audit=previous_audit,
            supabase=None,
        )

        self.assertTrue(audit["dns_drift_detected"])
        self.assertTrue(any("mx" in d.lower() for d in audit["drift_details"]))

    def test_layer1_orchestrator_handles_deferred_and_postponed_without_exit(self):
        """
        Verifies that EleInOrchestrator schedules future retry and keeps campaign state pending
        when receiving status="deferred" or status="postponed" with next_run_delta_hours.
        """
        mock_sb = MagicMock()
        mock_camp_query = MagicMock()
        mock_camp_query.execute.return_value = MagicMock(data=[{"status": "ACTIVE", "status_reason": ""}])
        mock_sb.table.return_value.select.return_value.eq.return_value = mock_camp_query

        orchestrator = EleInOrchestrator(supabase=mock_sb)

        state = {
            "id": "state-w02-defer",
            "campaign_id": "cmp-test",
            "opportunity_id": "lead-100",
            "status": "in_progress",
            "current_node_id": "node-email-01",
            "workspace_id": "ws-test",
            "tz_str": "UTC",
            "campaign_metadata": {"stop_on_reply": False},
            "nodes": [
                {
                    "id": "node-email-01",
                    "type": "send_email",
                    "data": {"action": "send_email"},
                }
            ],
            "edges": [],
        }

        # Simulate executor returning deferred
        action_result = {
            "status": "deferred",
            "reason": "sender_inbox_burned_and_no_healthy_failover",
            "next_run_delta_hours": 6,
            "error": "Outreach deferred for sender cooling.",
        }

        with patch.object(orchestrator, "execute_node_action", return_value=action_result):
            with patch.object(orchestrator, "update_state") as mock_update:
                orchestrator.process_lead(state, lease_token="lease-valid-01")

                # update_state must be called with status="pending" (NOT "exited" or "failed")
                mock_update.assert_called_once()
                args, kwargs = mock_update.call_args
                self.assertEqual(args[0], "state-w02-defer")
                self.assertEqual(args[1], "node-email-01")
                self.assertEqual(args[2], "pending")  # Preserved as pending
                # Next retry time must be ~6 hours in future
                next_retry = args[3]
                self.assertIsInstance(next_retry, datetime)
                expected_min = datetime.now(timezone.utc) + timedelta(hours=5, minutes=50)
                self.assertGreaterEqual(next_retry, expected_min)

    # =========================================================================
    # LAYER 2: HUMAN PARANOIA & MALFORMED INPUT RESILIENCE
    # =========================================================================

    def test_layer2_hard_velocity_ceiling_for_young_inboxes(self):
        """Verifies newly enrolled inboxes (<14 days active) cannot exceed 50 emails/day cap even if user configured 200."""
        # Operator configured 200 daily limit, but inbox is on day 5
        cap_young = calculate_daily_ramp_limit(5, "aggressive", max_limit=200)
        self.assertLessEqual(cap_young, 50)

    def test_layer2_resilience_to_malformed_erratic_inputs(self):
        """Verifies calculate_daily_ramp_limit and advance_inbox_warmup_tick handle negative days, strings, None, and NaN safely."""
        # None and negative days
        self.assertEqual(calculate_daily_ramp_limit(-5, "balanced", None), 7)
        self.assertEqual(calculate_daily_ramp_limit(None, "UNKNOWN_STRAT", 40), 7)

        # advance_inbox_warmup_tick with malformed dictionary
        malformed_inbox = {
            "current_ramp_day": -10,
            "warmup_days_active": "invalid_number",
            "bounce_rate_pct": "NaN",
            "max_daily_limit": None,
        }
        res = advance_inbox_warmup_tick(malformed_inbox, supabase=None)
        self.assertGreaterEqual(res["current_ramp_day"], 1)
        self.assertGreaterEqual(res["current_daily_limit"], 1)

    def test_layer2_dag_validator_deliverability_warnings(self):
        """
        Verifies validate_campaign_dag flags deliverability_warnings for non-routable domains
        and attached sender inboxes in BURNOUT_QUARANTINED or EMERGENCY_PAUSED status.
        """
        nodes = [
            {
                "id": "node-1",
                "type": "email",
                "data": {
                    "action": "send_email",
                    "from_email": "test@example.com",  # Non-routable example.com
                },
            },
            {
                "id": "node-2",
                "type": "email",
                "data": {
                    "action": "send_email",
                    "from_email": "support@burned.com",
                    "selected_inbox": {
                        "email": "support@burned.com",
                        "domain_burnout_status": "BURNOUT_QUARANTINED",
                        "status": "QUARANTINED",
                    },
                },
            },
        ]
        edges = [{"source": "node-1", "target": "node-2"}]

        res = validate_campaign_dag(nodes, edges)
        self.assertIn("deliverability_warnings", res)
        warnings = res["deliverability_warnings"]
        self.assertEqual(len(warnings), 2)

        # First warning: test domain
        self.assertEqual(warnings[0]["node_id"], "node-1")
        self.assertEqual(warnings[0]["reason"], "INVALID_OR_TEST_DOMAIN")

        # Second warning: burned inbox
        self.assertEqual(warnings[1]["node_id"], "node-2")
        self.assertIn("BURNOUT_QUARANTINED", warnings[1]["reason"])


if __name__ == "__main__":
    unittest.main()
