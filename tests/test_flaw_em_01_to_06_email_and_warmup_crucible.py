"""
test_flaw_em_01_to_06_email_and_warmup_crucible.py — Sovereign Paranoia Crucible for Domain 5:
Email Infrastructure, DNS Health Auditor, Deliverability & Warmup Swarm Engine.

Strict 3-Pass Crucible Protocol:
  Pass 1: Layer 0 - Foundational Deterministic Verification
  Pass 2: Layer 1 - Environmental Failure Analysis
  Pass 3: Layer 2 - Human / Cognitive Paranoia & Adversarial Defense
"""

import os
import time
import base64
import hmac
import hashlib
import uuid
import pytest
from datetime import datetime, timezone
from unittest.mock import MagicMock, patch

from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives import hashes, serialization

from campaigns.backend.services.warmup_service import (
    audit_domain_dns_health,
    simulate_swarm_cycle,
    _dns_txt_lookup,
    _dns_mx_lookup,
)
from core.backend.services.dmarc_alignment_service import (
    evaluate_dmarc_alignment,
    DMARCAlignmentService,
    DMARCPolicy,
)
from integrations.backend.services.esp_webhook_processor import (
    verify_sendgrid_signature,
    process_esp_event,
    ESPProvider,
    WebhookEventType,
    ESPWebhookProcessor,
)
from integrations.backend.services.mailbox_warmup_service import (
    simulate_peer_warmup_exchange,
    execute_warmup_swarm_batch,
)


# ==============================================================================
# PASS 1: LAYER 0 — FOUNDATIONAL DETERMINISTIC VERIFICATION
# ==============================================================================

class TestPass1Layer0FoundationalVerification:
    """Pass 1: Core deterministic mechanics for DNS auditing, DMARC authentication, and ESP webhooks."""

    def test_dns_health_real_and_mock_resolution(self):
        """FLAW-EM-02: audit_domain_dns_health correctly scores fully configured domains as 100/100."""
        mock_dns = {
            "deliverability-scale.com": ["v=spf1 include:_spf.google.com ~all"],
            "_dmarc.deliverability-scale.com": ["v=DMARC1; p=quarantine; rua=mailto:dmarc@deliverability-scale.com"],
            "google._domainkey.deliverability-scale.com": ["v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDd1234567890123456"],
            "mx:deliverability-scale.com": ["aspmx.l.google.com", "alt1.aspmx.l.google.com"]
        }
        res = audit_domain_dns_health("https://deliverability-scale.com", mock_dns=mock_dns)
        assert res["valid"] is True
        assert res["domain"] == "deliverability-scale.com"
        assert res["spf_valid"] is True
        assert res["dmarc_valid"] is True
        assert res["dkim_valid"] is True
        assert res["mx_valid"] is True
        assert res["overall_dns_health_score"] == 100
        assert len(res["recommendations"]) == 0

    def test_dns_health_missing_records_honest_penalties(self):
        """FLAW-EM-02: Unconfigured domains receive genuine 0/100, eliminating the 100/100 deception."""
        # Empty DNS responses
        res = audit_domain_dns_health("unconfigured-ghost-domain-8877.com", mock_dns={})
        assert res["valid"] is True
        assert res["domain"] == "unconfigured-ghost-domain-8877.com"
        assert res["spf_valid"] is False
        assert res["dmarc_valid"] is False
        assert res["dkim_valid"] is False
        assert res["mx_valid"] is False
        assert res["overall_dns_health_score"] == 0
        assert len(res["recommendations"]) >= 4

    def test_dmarc_cryptographic_auth_enforcement_rfc7489(self):
        """FLAW-EM-03: DMARC evaluation enforces RFC 7489 Section 4.2 cryptographic pass."""
        dmarc_record = "v=DMARC1; p=reject; rua=mailto:dmarc@sovereign.io"

        # Case A: Domains align, but SPF authentication explicitly failed, and no DKIM
        eval_failed_spf = evaluate_dmarc_alignment(
            from_header_domain="sovereign.io",
            return_path_domain="sovereign.io",
            dkim_domain=None,
            dmarc_record=dmarc_record,
            spf_auth_pass=False,
        )
        assert eval_failed_spf["spf_aligned"] is True
        assert eval_failed_spf["spf_auth_pass"] is False
        assert eval_failed_spf["spf_dmarc_pass"] is False
        assert eval_failed_spf["dmarc_aligned"] is False
        assert eval_failed_spf["deliverability_risk"] == "CRITICAL_REJECT_RISK"
        assert eval_failed_spf["can_safely_send"] is False
        assert eval_failed_spf["rejection_reason"] == "DMARC_REJECT_UNALIGNED"

        # Case B: Domains align, but DKIM authentication explicitly failed, and no SPF
        eval_failed_dkim = evaluate_dmarc_alignment(
            from_header_domain="sovereign.io",
            return_path_domain=None,
            dkim_domain="sovereign.io",
            dmarc_record=dmarc_record,
            dkim_auth_pass=False,
        )
        assert eval_failed_dkim["dkim_aligned"] is True
        assert eval_failed_dkim["dkim_auth_pass"] is False
        assert eval_failed_dkim["dkim_dmarc_pass"] is False
        assert eval_failed_dkim["dmarc_aligned"] is False
        assert eval_failed_dkim["can_safely_send"] is False

        # Case C: Both SPF and DKIM pass cryptographic authentication and align
        eval_passed = evaluate_dmarc_alignment(
            from_header_domain="sovereign.io",
            return_path_domain="sovereign.io",
            dkim_domain="sovereign.io",
            dmarc_record=dmarc_record,
            spf_auth_pass=True,
            dkim_auth_pass=True,
        )
        assert eval_passed["dmarc_aligned"] is True
        assert eval_passed["deliverability_risk"] == "SAFE"
        assert eval_passed["can_safely_send"] is True

    def test_sendgrid_ecdsa_strict_verification(self):
        """FLAW-EM-05: Authenticates valid NIST P-256 ECDSA signatures and rejects tampered payloads."""
        private_key = ec.generate_private_key(ec.SECP256R1())
        pub_pem = private_key.public_key().public_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        ).decode("utf-8")

        payload = b'[{"event":"bounce","email":"bounced@tenant.org"}]'
        ts = str(int(time.time()))
        signed_data = ts.encode("utf-8") + payload
        sig_bytes = private_key.sign(signed_data, ec.ECDSA(hashes.SHA256()))
        sig_b64 = base64.b64encode(sig_bytes).decode("utf-8")

        # Valid ECDSA signature
        assert verify_sendgrid_signature(pub_pem, payload, sig_b64, ts) is True

        # Tampered payload
        assert verify_sendgrid_signature(pub_pem, b'[{"event":"tampered"}]', sig_b64, ts) is False

    def test_sendgrid_hmac_disabled_by_default(self):
        """FLAW-EM-05: Insecure HMAC fallback is rejected by default in production."""
        secret_key = "test-hmac-secret-attempt"
        payload = b'[{"event":"delivered"}]'
        ts = str(int(time.time()))
        signed_data = ts.encode("utf-8") + payload
        raw_mac = hmac.new(secret_key.encode("utf-8"), signed_data, hashlib.sha256).digest()
        sig_b64 = base64.b64encode(raw_mac).decode("utf-8")

        # Default production invocation strictly fails closed
        assert verify_sendgrid_signature(secret_key, payload, sig_b64, ts, allow_hmac_fallback=False) is False

        # Only explicitly authorized testing hook allows HMAC
        assert verify_sendgrid_signature(secret_key, payload, sig_b64, ts, allow_hmac_fallback=True) is True

    def test_multi_tenant_webhook_unambiguous_resolution(self):
        """FLAW-EM-04: Resolves tenant unambiguously when inbox_id or campaign_id or single lead matches."""
        mock_supabase = MagicMock()
        mock_supabase.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"workspace_id": "ws-tenant-alpha"}]
        )

        norm_event = {
            "provider": "SENDGRID",
            "event_type": "BOUNCE_HARD",
            "email": "lead@target.com",
            "inbox_id": "inbox-uuid-1234",
            "event_id": f"evt-{uuid.uuid4().hex[:8]}",
        }

        res = process_esp_event(mock_supabase, norm_event, auto_cascade=False)
        assert res["workspace_id"] == "ws-tenant-alpha"
        assert res["action_taken"] == "LEAD_BOUNCED_AND_SUPPRESSED"

    def test_warmup_simulation_telemetry_honest_indicators(self):
        """FLAW-EM-01: Peer exchanges and batches report honest simulation telemetry."""
        inbox_a = {"id": "box-a", "email": "a@tenant.com", "sender_name": "Alice"}
        inbox_b = {"id": "box-b", "email": "b@tenant.com", "sender_name": "Bob"}

        sim_exchange = simulate_peer_warmup_exchange(inbox_a, inbox_b)
        assert sim_exchange["is_simulated"] is True
        assert sim_exchange["execution_mode"] == "SIMULATED"
        assert sim_exchange["live_dispatch_verified"] is False
        assert sim_exchange["real_emails_dispatched"] == 0
        assert sim_exchange["real_rescued_from_spam"] == 0

        # Swarm batch
        batch = execute_warmup_swarm_batch([inbox_a, inbox_b], target_exchanges_per_box=1, supabase=None)
        assert batch["execution_mode"] == "SIMULATED"
        assert batch["is_simulated"] is True
        assert batch["real_emails_dispatched"] == 0
        assert batch["real_rescued_from_spam"] == 0


# ==============================================================================
# PASS 2: LAYER 1 — ENVIRONMENTAL FAILURE ANALYSIS
# ==============================================================================

class TestPass2Layer1EnvironmentalFailureAnalysis:
    """Pass 2: System and protocol edge cases (RFC collisions, timeouts, permissive records)."""

    def test_dns_resolver_timeout_and_nxdomain_resilience(self):
        """FLAW-EM-02: Handles DNS timeouts, NXDOMAIN, and missing nameservers cleanly without crashing."""
        # Query on non-existent domain with live/mock resolver
        res = audit_domain_dns_health("non-existent-nxdomain-9999.invalid", mock_dns=None)
        assert res["valid"] is True
        assert res["overall_dns_health_score"] == 0
        assert res["spf_valid"] is False

    def test_rfc7208_multiple_spf_collision_penalized(self):
        """FLAW-EM-02: Multiple SPF records trigger RFC 7208 PermError penalty."""
        mock_dns = {
            "collision-domain.com": [
                "v=spf1 include:_spf.google.com ~all",
                "v=spf1 include:mailgun.org ~all",
            ],
            "_dmarc.collision-domain.com": ["v=DMARC1; p=reject"],
            "google._domainkey.collision-domain.com": ["v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDd1234567890123456"],
            "mx:collision-domain.com": ["mail.collision-domain.com"],
        }
        res = audit_domain_dns_health("collision-domain.com", mock_dns=mock_dns)
        assert res["spf_valid"] is False
        # 100 - 25 (SPF collision) = 75
        assert res["overall_dns_health_score"] == 75
        assert any("RFC 7208" in rec for rec in res["recommendations"])

    def test_permissive_spf_plus_all_penalized(self):
        """FLAW-EM-02: Permissive '+all' in SPF record is flagged as insecure and penalized."""
        mock_dns = {
            "permissive-spf.com": ["v=spf1 +all"],
            "_dmarc.permissive-spf.com": ["v=DMARC1; p=reject"],
            "google._domainkey.permissive-spf.com": ["v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDd1234567890123456"],
            "mx:permissive-spf.com": ["mail.permissive-spf.com"],
        }
        res = audit_domain_dns_health("permissive-spf.com", mock_dns=mock_dns)
        assert res["spf_valid"] is False
        # 100 - 15 (Permissive SPF) = 85
        assert res["overall_dns_health_score"] == 85
        assert any("+all" in rec for rec in res["recommendations"])

    def test_dmarc_none_policy_penalized(self):
        """FLAW-EM-02: DMARC 'p=none' is recognized as monitor-only and penalized 10 points."""
        mock_dns = {
            "monitoring-dmarc.com": ["v=spf1 include:_spf.google.com ~all"],
            "_dmarc.monitoring-dmarc.com": ["v=DMARC1; p=none; rua=mailto:dmarc@monitoring-dmarc.com"],
            "google._domainkey.monitoring-dmarc.com": ["v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDd1234567890123456"],
            "mx:monitoring-dmarc.com": ["mail.monitoring-dmarc.com"],
        }
        res = audit_domain_dns_health("monitoring-dmarc.com", mock_dns=mock_dns)
        assert res["dmarc_valid"] is True
        # 100 - 10 (p=none monitoring mode) = 90
        assert res["overall_dns_health_score"] == 90
        assert any("p=none" in rec for rec in res["recommendations"])

    def test_revoked_dkim_key_rejected(self):
        """FLAW-EM-02: DKIM records with empty or revoked public keys (RFC 6376) are rejected."""
        mock_dns = {
            "revoked-dkim.com": ["v=spf1 include:_spf.google.com ~all"],
            "_dmarc.revoked-dkim.com": ["v=DMARC1; p=reject"],
            "google._domainkey.revoked-dkim.com": ["v=DKIM1; k=rsa; p="],  # Revoked key per RFC 6376
            "mx:revoked-dkim.com": ["mail.revoked-dkim.com"],
        }
        res = audit_domain_dns_health("revoked-dkim.com", mock_dns=mock_dns)
        assert res["dkim_valid"] is False
        # 100 - 30 (DKIM missing/revoked) = 70
        assert res["overall_dns_health_score"] == 70

    def test_webhook_replay_attack_timestamp_drift(self):
        """FLAW-EM-05: Rejects webhooks with timestamps >600s in the past or future."""
        private_key = ec.generate_private_key(ec.SECP256R1())
        pub_pem = private_key.public_key().public_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        ).decode("utf-8")

        payload = b'[{"event":"click"}]'

        # Stale timestamp (1000s in past)
        stale_ts = str(int(time.time()) - 1000)
        sig = base64.b64encode(private_key.sign(stale_ts.encode("utf-8") + payload, ec.ECDSA(hashes.SHA256()))).decode("utf-8")
        assert verify_sendgrid_signature(pub_pem, payload, sig, stale_ts) is False

        # Future-dated timestamp (1000s in future)
        future_ts = str(int(time.time()) + 1000)
        sig_future = base64.b64encode(private_key.sign(future_ts.encode("utf-8") + payload, ec.ECDSA(hashes.SHA256()))).decode("utf-8")
        assert verify_sendgrid_signature(pub_pem, payload, sig_future, future_ts) is False


# ==============================================================================
# PASS 3: LAYER 2 — HUMAN / COGNITIVE PARANOIA & ADVERSARIAL DEFENSE
# ==============================================================================

class TestPass3Layer2HumanParanoiaAndAdversarialDefense:
    """Pass 3: Adversarial attacks, cross-tenant collisions, SSRF probes, and schema verification."""

    def test_cross_tenant_ambiguity_refusal(self):
        """FLAW-EM-04: When email matches multiple workspaces, webhook processor fails closed."""
        mock_supabase = MagicMock()
        # Mock leads table query returning matching rows in two distinct workspaces
        mock_supabase.table.return_value.select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[
                {"id": "lead-1", "workspace_id": "ws-tenant-alpha", "campaign_id": "camp-1"},
                {"id": "lead-2", "workspace_id": "ws-tenant-beta", "campaign_id": "camp-2"},
            ]
        )

        norm_event = {
            "provider": "SENDGRID",
            "event_type": "SPAM_COMPLAINT",
            "email": "shared_prospect@enterprise.com",
            "event_id": f"evt-{uuid.uuid4().hex[:8]}",
        }

        res = process_esp_event(mock_supabase, norm_event, auto_cascade=False)
        assert res["status"] == "refused_cross_tenant_ambiguity"
        assert res["action_taken"] == "REFUSED_CROSS_TENANT_AMBIGUITY"
        assert res["workspace_id"] is None
        assert set(res["ambiguous_workspaces"]) == {"ws-tenant-alpha", "ws-tenant-beta"}
        assert res["is_suppressed"] is False

    def test_ssrf_and_private_ip_domain_rejection(self):
        """FLAW-EM-02: Rejects SSRF targets, loopback, private subnets, and cloud metadata IPs."""
        ssrf_targets = [
            "127.0.0.1",
            "http://127.0.0.1:8000/internal",
            "169.254.169.254",
            "http://169.254.169.254/latest/meta-data/",
            "localhost",
            "0.0.0.0",
            "::1",
            "",
            "   ",
        ]
        for target in ssrf_targets:
            res = audit_domain_dns_health(target)
            assert res["valid"] is False
            assert res["overall_dns_health_score"] == 0
            assert "error" in res

    def test_sendgrid_forged_hmac_signature_adversarial_attack(self):
        """FLAW-EM-05: Attacker forging HMAC signature using known public key is rejected in production."""
        # Generate an authentic public key that an attacker can read
        private_key = ec.generate_private_key(ec.SECP256R1())
        pub_pem = private_key.public_key().public_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        ).decode("utf-8")

        payload = b'[{"event":"spamreport","email":"victim@company.com"}]'
        ts = str(int(time.time()))
        signed_data = ts.encode("utf-8") + payload

        # Attacker tries to compute HMAC using the public key as the secret
        forged_mac = hmac.new(pub_pem.encode("utf-8"), signed_data, hashlib.sha256).digest()
        forged_sig_b64 = base64.b64encode(forged_mac).decode("utf-8")

        # The system must reject the forged HMAC
        assert verify_sendgrid_signature(pub_pem, payload, forged_sig_b64, ts) is False
        assert ESPWebhookProcessor.verify_sendgrid_signature(pub_pem, payload, forged_sig_b64, ts) is False

    def test_dmarc_spoofing_domain_equality_without_auth(self):
        """FLAW-EM-03: Attacker spoofing matching Return-Path domain fails DMARC when SPF fails auth."""
        dmarc_record = "v=DMARC1; p=reject; rua=mailto:dmarc@bank.com"

        res = evaluate_dmarc_alignment(
            from_header_domain="bank.com",
            return_path_domain="bank.com",  # Attacker set matching Return-Path
            dkim_domain=None,
            dmarc_record=dmarc_record,
            spf_auth_pass=False,  # But SPF IP check failed!
        )
        assert res["spf_aligned"] is True
        assert res["spf_dmarc_pass"] is False
        assert res["dmarc_aligned"] is False
        assert res["can_safely_send"] is False
        assert res["deliverability_risk"] == "CRITICAL_REJECT_RISK"
        assert res["rejection_reason"] == "DMARC_REJECT_UNALIGNED"

    def test_migration_129_schema_and_rls_integrity(self):
        """FLAW-EM-06: Verifies Migration 129 creates canonical public.email_sender_inboxes with strict RLS."""
        mig_path = "backend/migrations/129_email_sender_inboxes_and_deliverability_reconciliation.sql"
        assert os.path.exists(mig_path), f"Migration file missing at {mig_path}"

        with open(mig_path, "r", encoding="utf-8") as f:
            sql = f.read()

        # Check required columns
        assert "CREATE TABLE IF NOT EXISTS public.email_sender_inboxes" in sql
        assert "workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE" in sql
        assert "uq_email_sender_inboxes_workspace_email UNIQUE (workspace_id, email)" in sql
        assert "status TEXT DEFAULT 'active' CHECK" in sql
        assert "warmup_status TEXT DEFAULT 'warming' CHECK" in sql
        assert "health_score INT DEFAULT 100 CHECK" in sql
        assert "tracking_domain TEXT" in sql
        assert "ssl_verified BOOLEAN DEFAULT FALSE" in sql

        # Check indexes
        assert "CREATE INDEX IF NOT EXISTS idx_email_sender_inboxes_ws_status" in sql
        assert "CREATE INDEX IF NOT EXISTS idx_email_sender_inboxes_ws_domain" in sql
        assert "CREATE INDEX IF NOT EXISTS idx_email_sender_inboxes_tracking" in sql

        # Check RLS policies
        assert "ALTER TABLE public.email_sender_inboxes ENABLE ROW LEVEL SECURITY;" in sql
        assert "CREATE POLICY email_sender_inboxes_service_role" in sql
        assert "CREATE POLICY email_sender_inboxes_tenant_isolation" in sql
        assert "public.my_workspace_ids()" in sql
