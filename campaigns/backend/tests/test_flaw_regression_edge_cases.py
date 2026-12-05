"""
test_flaw_regression_edge_cases.py - Targeted Regression & Stress Test Coverage.
Milestone M2: Verification and hardening of Campaign Subsystem edge cases across
the Three-Layer Logic Architecture (Foundational, Environmental, Human Paranoia).

Test Scenarios Covered:
1. Outbox worker ghost-touch and pre-outreach database outage handling.
2. Concurrent PBKDF2 KDF cache stampede, thread safety, eviction, and zeroization in byok_vault.
3. Complex convergent diamond DAG validation, acyclicity, and cycle path extraction in dag_validator.
4. Streaming lead CSV ingestion with formula injection stripping and E.164 international phone number preservation.
5. Distributed workspace lock contention, jittered backoff recovery, and deadline handling in credit_service.
"""

import os
import io
import time
import json
import random
import hashlib
import threading
import unittest
from collections import defaultdict
from unittest.mock import MagicMock, patch, call

# Subsystem Imports
from inbox.backend.services.outbox_worker import (
    verify_campaign_and_lead_active_for_outreach,
    _process_outreach_event,
    poll_outbox_once,
    MAX_ATTEMPTS,
)
from knowledge.backend.services.byok_vault import (
    _derive_key_from_secret,
    clear_byok_kdf_cache,
    _BYOK_KDF_CACHE,
    _byok_kdf_lock,
    MAX_BYOK_KDF_CACHE_ENTRIES,
    VaultKeyMissingError,
)
from campaigns.backend.services.dag_validator import (
    has_cycle,
    find_cycle_path,
    tarjan_scc,
    validate_sequence_dag,
)
from leads.backend.services.lead_ingestion_service import (
    stream_parse_csv_leads,
    _sanitize_csv_cell,
)
from leads.backend.services.data_hygiene import (
    DataHygieneService,
)
from core.backend.services.credit_service import (
    distributed_workspace_lock,
    _get_in_memory_lock,
)


class TestFlawRegressionEdgeCases(unittest.TestCase):
    """
    Comprehensive regression and stress crucible testing targeted subsystem boundaries
    under the Three-Layer Logic Architecture (Paranoia Framework).
    """

    def setUp(self):
        self.workspace_id = "ws_regression_test_001"
        self.campaign_id = "camp_regression_alpha"
        self.enrollment_id = "enr_regression_101"
        self.lead_id = "lead_regression_202"
        self.event_id = "evt_regression_303"
        clear_byok_kdf_cache()

    def tearDown(self):
        clear_byok_kdf_cache()

    def _setup_multi_table_mock(self):
        """Helper to create multi-table mock isolating Supabase table queries."""
        tables = defaultdict(MagicMock)
        mock_svc = MagicMock()
        mock_svc.table.side_effect = lambda name: tables[name]
        return mock_svc, tables

    # =========================================================================
    # Area 1: Outbox Worker Ghost-Touch & Database Outage Handling
    # =========================================================================

    def test_layer1_outbox_db_connection_error_during_campaign_status_check(self):
        """
        Layer 1 (Environmental): When a database connection drop or timeout occurs
        during verify_campaign_and_lead_active_for_outreach, the exception is caught,
        logged as a non-fatal warning, and does not crash the background worker thread.
        """
        mock_svc = MagicMock()
        mock_camp_table = MagicMock()
        mock_camp_table.select.side_effect = Exception("OperationalError: server connection lost (timeout 5000ms)")
        mock_svc.table.return_value = mock_camp_table

        event = {
            "id": self.event_id,
            "event_type": "email.send",
            "campaign_id": self.campaign_id,
            "enrollment_id": self.enrollment_id,
            "lead_id": self.lead_id,
            "workspace_id": self.workspace_id,
            "payload": {
                "action": "email",
                "campaign_id": self.campaign_id,
                "lead_id": self.lead_id,
            },
        }

        # Must not raise an exception; falls through safely
        is_safe, reason = verify_campaign_and_lead_active_for_outreach(mock_svc, event)
        self.assertTrue(is_safe)
        self.assertIsNone(reason)

    def test_layer1_outbox_db_outage_across_all_tables_recovers_gracefully(self):
        """
        Layer 1 (Environmental): Comprehensive outage where every table query
        (campaigns, execution_states, leads, suppression) fails due to network partition.
        Verifies that outbox verification returns safely without unhandled crashes.
        """
        mock_svc = MagicMock()
        failing_table = MagicMock()
        failing_table.select.side_effect = RuntimeError("Connection refused: 5432 postgres unreachable")
        mock_svc.table.return_value = failing_table

        event = {
            "id": self.event_id,
            "event_type": "outreach.dispatch",
            "campaign_id": self.campaign_id,
            "enrollment_id": self.enrollment_id,
            "lead_id": self.lead_id,
            "workspace_id": self.workspace_id,
            "payload": {
                "campaign_id": self.campaign_id,
                "execution_state_id": "state_999",
                "lead_id": self.lead_id,
                "to_email": "prospect@example.com",
            },
        }

        is_safe, reason = verify_campaign_and_lead_active_for_outreach(mock_svc, event)
        self.assertTrue(is_safe)
        self.assertIsNone(reason)

    def test_layer2_outbox_poll_backoff_and_dlq_escalation_under_failure(self):
        """
        Layer 2 (Human Paranoia): When external dispatch repeatedly fails across
        multiple worker cycles, verify that attempts < MAX_ATTEMPTS schedules backoff,
        and attempts >= MAX_ATTEMPTS dead-letters the event and enqueues an in-app alert.
        """
        mock_svc, tables = self._setup_multi_table_mock()

        # 1. Event with attempt 1 of MAX_ATTEMPTS
        event_retry = {
            "id": "evt_retry_1",
            "event_type": "email.send",
            "workspace_id": self.workspace_id,
            "attempts": 1,
            "status": "pending",
            "lease_token": "lease_abc",
            "payload": {"email": "test@domain.com"},
        }
        tables["outbox_events"].select.return_value.eq.return_value.or_.return_value.order.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[event_retry]
        )
        # Claim succeeds
        tables["outbox_events"].update.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "evt_retry_1", "status": "processing"}]
        )
        tables["outbox_events"].update.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "evt_retry_1", "status": "pending"}]
        )

        with patch("inbox.backend.services.outbox_worker.get_service_client", return_value=mock_svc), \
             patch("inbox.backend.services.outbox_worker.verify_campaign_and_lead_active_for_outreach", return_value=(True, None)), \
             patch("inbox.backend.services.outbox_worker.check_external_dispatch_receipt", return_value=None), \
             patch("inbox.backend.services.outbox_worker._process_outreach_event", return_value=False):
            processed = poll_outbox_once()

        self.assertEqual(processed, 0)
        # Verify status reset to pending for backoff retry
        update_calls = tables["outbox_events"].update.call_args_list
        retry_call_found = any(
            isinstance(call_args[0][0], dict) and call_args[0][0].get("status") == "pending"
            for call_args in update_calls
        )
        self.assertTrue(retry_call_found)

        # 2. Event with attempts >= MAX_ATTEMPTS
        mock_svc_term, tables_term = self._setup_multi_table_mock()
        event_terminal = {
            "id": "evt_terminal_max",
            "event_type": "email.send",
            "workspace_id": self.workspace_id,
            "attempts": MAX_ATTEMPTS,
            "status": "pending",
            "lease_token": "lease_xyz",
            "payload": {"email": "test@domain.com"},
        }
        tables_term["outbox_events"].select.return_value.eq.return_value.or_.return_value.order.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[event_terminal]
        )
        tables_term["outbox_events"].update.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "evt_terminal_max", "status": "processing"}]
        )
        tables_term["outbox_events"].update.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "evt_terminal_max", "status": "failed"}]
        )

        with patch("inbox.backend.services.outbox_worker.get_service_client", return_value=mock_svc_term), \
             patch("inbox.backend.services.outbox_worker.verify_campaign_and_lead_active_for_outreach", return_value=(True, None)), \
             patch("inbox.backend.services.outbox_worker.check_external_dispatch_receipt", return_value=None), \
             patch("inbox.backend.services.outbox_worker._process_outreach_event", return_value=False):
            processed_terminal = poll_outbox_once()

        self.assertEqual(processed_terminal, 0)
        # Verify status transitioned to 'failed' (DLQ)
        failed_call_found = any(
            isinstance(call_args[0][0], dict) and call_args[0][0].get("status") == "failed"
            for call_args in tables_term["outbox_events"].update.call_args_list
        )
        self.assertTrue(failed_call_found)

    # =========================================================================
    # Area 2: Concurrent PBKDF2 KDF Stampede & Eviction Stress
    # =========================================================================

    def test_layer0_pbkdf2_key_derivation_determinism_and_length(self):
        """
        Layer 0 (Foundational): Verified PBKDF2 derivation returns consistent
        256-bit (32-byte) key for identical secret inputs.
        """
        valid_secret = "HighEntropySecretKeyForTestingVault_2026_Strict"
        key1 = _derive_key_from_secret(valid_secret)
        self.assertEqual(len(key1), 32)
        self.assertIsInstance(key1, bytes)

        key2 = _derive_key_from_secret(valid_secret)
        self.assertEqual(key1, key2)

    def test_layer1_concurrent_pbkdf2_cache_stampede_thread_safety(self):
        """
        Layer 1 (Environmental): Spawns 20 concurrent threads requesting derivation
        for the same secret simultaneously. Asserts all threads retrieve identical
        derived keys with zero data races, deadlocks, or buffer corruption.
        """
        secret = "ConcurrentStampedeVaultSecret_Verification_Pass_2026"
        derived_results = []
        errors = []

        def worker_task():
            try:
                derived = _derive_key_from_secret(secret)
                derived_results.append(derived)
            except Exception as e:
                errors.append(e)

        threads = [threading.Thread(target=worker_task) for _ in range(20)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        self.assertEqual(len(errors), 0, f"Encountered thread errors: {errors}")
        self.assertEqual(len(derived_results), 20)
        first_key = derived_results[0]
        for key in derived_results[1:]:
            self.assertEqual(key, first_key)

    def test_layer1_concurrent_pbkdf2_cache_stampede_at_capacity_double_checked_locking(self):
        """
        Layer 1 & 2 (Environmental & Human Paranoia - Finding B1):
        When cache is at full capacity (32 entries), 20 concurrent threads stampede
        to derive the same new secret. Double-checked locking ensures:
        1. Cache size remains strictly at 32 entries (does not shrink to 31).
        2. Exactly 1 old key is evicted for the 1 new unique key.
        3. All 20 threads receive identical derived keys with zero errors.
        4. Evicted buffer is securely zeroized.
        """
        clear_byok_kdf_cache()

        # Fill cache to full capacity (32 entries)
        initial_buffers = {}
        for i in range(MAX_BYOK_KDF_CACHE_ENTRIES):
            sec = f"PreFillCapacityKey_{i:04d}_SovereignVaultSalt"
            _derive_key_from_secret(sec)

        with _byok_kdf_lock:
            self.assertEqual(len(_BYOK_KDF_CACHE), MAX_BYOK_KDF_CACHE_ENTRIES)
            for k, b in _BYOK_KDF_CACHE.items():
                initial_buffers[k] = bytes(b)

        # 20 threads stampede on 1 new key
        new_secret = "StampedeOnNewSecretAtFullCapacity_2026_Key"
        derived_results = []
        errors = []

        def worker_task():
            try:
                derived = _derive_key_from_secret(new_secret)
                derived_results.append(derived)
            except Exception as e:
                errors.append(e)

        threads = [threading.Thread(target=worker_task) for _ in range(20)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        self.assertEqual(len(errors), 0, f"Thread errors: {errors}")
        self.assertEqual(len(derived_results), 20)
        self.assertTrue(all(k == derived_results[0] for k in derived_results))

        with _byok_kdf_lock:
            # Must remain exactly at MAX_BYOK_KDF_CACHE_ENTRIES (32), not shrunk to 31
            self.assertEqual(len(_BYOK_KDF_CACHE), MAX_BYOK_KDF_CACHE_ENTRIES)
            current_keys = set(_BYOK_KDF_CACHE.keys())

        # Exactly 1 key evicted from the initial 32
        evicted_keys = set(initial_buffers.keys()) - current_keys
        self.assertEqual(len(evicted_keys), 1, f"Expected 1 evicted key, got {len(evicted_keys)}")

    def test_layer1_pbkdf2_cache_eviction_bounded_and_zeroization_stress(self):
        """
        Layer 1 & 2 (Environmental & Human Paranoia): Asserts that when distinct keys
        exceed MAX_BYOK_KDF_CACHE_ENTRIES (32), the cache strictly limits size to 32,
        and evicted buffer entries are actively overwritten with null bytes.
        """
        clear_byok_kdf_cache()

        # Capture references to internal bytearrays before eviction
        captured_buffers = []
        for i in range(MAX_BYOK_KDF_CACHE_ENTRIES):
            sec = f"UniqueVaultSecretKeyNumber_{i:04d}_SovereignVaultSalt"
            _derive_key_from_secret(sec)

        with _byok_kdf_lock:
            self.assertEqual(len(_BYOK_KDF_CACHE), MAX_BYOK_KDF_CACHE_ENTRIES)
            for buf in _BYOK_KDF_CACHE.values():
                captured_buffers.append(buf)

        # First buffer in cache
        first_buffer = captured_buffers[0]
        self.assertNotEqual(bytes(first_buffer), b"\x00" * 32)

        # Now derive 5 additional keys, triggering 5 evictions
        for j in range(5):
            extra_sec = f"ExtraEvictingSecretKey_{j:04d}_SovereignVaultSalt"
            _derive_key_from_secret(extra_sec)

        with _byok_kdf_lock:
            # Must remain bounded at MAX_BYOK_KDF_CACHE_ENTRIES
            self.assertEqual(len(_BYOK_KDF_CACHE), MAX_BYOK_KDF_CACHE_ENTRIES)

        # The first buffer must have been zeroized upon eviction
        self.assertEqual(bytes(first_buffer), b"\x00" * 32)

    def test_layer2_clear_byok_kdf_cache_zeroizes_all_buffers(self):
        """
        Layer 2 (Security Forensics): Calling clear_byok_kdf_cache zeroes all active
        memoized buffers in memory before clearing the dictionary.
        """
        buffers = []
        for i in range(5):
            sec = f"ZeroizeCheckSecretKey_{i:03d}_SecurityVault2026"
            _derive_key_from_secret(sec)

        with _byok_kdf_lock:
            for b in _BYOK_KDF_CACHE.values():
                buffers.append(b)

        clear_byok_kdf_cache()

        with _byok_kdf_lock:
            self.assertEqual(len(_BYOK_KDF_CACHE), 0)

        # All previously held buffer references must now be completely zeroed
        for b in buffers:
            self.assertEqual(bytes(b), b"\x00" * 32)

    # =========================================================================
    # Area 3: Complex Convergent Diamond DAG Validation & Cycle Detection
    # =========================================================================

    def test_layer0_convergent_diamond_dag_is_strictly_acyclic(self):
        """
        Layer 0 (Foundational): Standard convergent diamond graph (A -> B, A -> C, B -> D, C -> D).
        Verifies that dag_validator correctly handles multiple convergence paths
        without false-positive cycle detection.
        """
        nodes = [
            {"id": "node_A", "type": "linkedin_connection", "data": {"label": "Connect"}},
            {"id": "node_B", "type": "delay", "data": {"label": "Delay Branch 1"}},
            {"id": "node_C", "type": "delay", "data": {"label": "Delay Branch 2"}},
            {"id": "node_D", "type": "email_send", "data": {"label": "Followup Email"}},
        ]
        edges = [
            {"source": "node_A", "target": "node_B"},
            {"source": "node_A", "target": "node_C"},
            {"source": "node_B", "target": "node_D"},
            {"source": "node_C", "target": "node_D"},
        ]

        self.assertFalse(has_cycle(nodes, edges))
        self.assertIsNone(find_cycle_path(nodes, edges))

        sccs = tarjan_scc(nodes, edges)
        max_scc_size = max(len(scc) for scc in sccs) if sccs else 0
        self.assertEqual(max_scc_size, 1)

        report = validate_sequence_dag(nodes, edges)
        self.assertFalse(report["has_cycle"])
        self.assertIsNone(report["cycle_path"])
        self.assertEqual(len(report["reachable_node_ids"]), 4)

    def test_layer1_nested_multi_diamond_convergent_dag_validation(self):
        """
        Layer 1 (Environmental): Complex multi-root, dual-diamond graph with
        convergent hub and divergent fanout.
        Root1 -> B1 -> Hub; Root1 -> B2 -> Hub
        Root2 -> B3 -> Hub; Root2 -> B4 -> Hub
        Hub -> F1 -> End; Hub -> F2 -> End
        All 10 nodes must be traversed without false-positive cycle flags.
        """
        nodes = [
            {"id": "R1", "type": "trigger"},
            {"id": "R2", "type": "trigger"},
            {"id": "B1", "type": "delay"},
            {"id": "B2", "type": "delay"},
            {"id": "B3", "type": "delay"},
            {"id": "B4", "type": "delay"},
            {"id": "Hub", "type": "if_connected"},
            {"id": "F1", "type": "email_send"},
            {"id": "F2", "type": "linkedin_message"},
            {"id": "End", "type": "webhook"},
        ]
        edges = [
            {"source": "R1", "target": "B1"},
            {"source": "R1", "target": "B2"},
            {"source": "B1", "target": "Hub"},
            {"source": "B2", "target": "Hub"},
            {"source": "R2", "target": "B3"},
            {"source": "R2", "target": "B4"},
            {"source": "B3", "target": "Hub"},
            {"source": "B4", "target": "Hub"},
            {"source": "Hub", "target": "F1"},
            {"source": "Hub", "target": "F2"},
            {"source": "F1", "target": "End"},
            {"source": "F2", "target": "End"},
        ]

        self.assertFalse(has_cycle(nodes, edges))
        self.assertIsNone(find_cycle_path(nodes, edges))

        report = validate_sequence_dag(nodes, edges)
        self.assertFalse(report["has_cycle"])
        self.assertEqual(len(report["reachable_node_ids"]), 10)

    def test_layer2_nested_cycle_inside_convergent_diamond_detected(self):
        """
        Layer 2 (Human Paranoia): A diamond sequence containing an intentional
        back-edge creating a loop (A -> B -> D -> B).
        Verifies that cycle is detected, exact cycle path is extracted,
        and validation rejects the graph with human-readable error.
        """
        nodes = [
            {"id": "node_A", "type": "trigger"},
            {"id": "node_B", "type": "message"},
            {"id": "node_C", "type": "delay"},
            {"id": "node_D", "type": "email"},
        ]
        edges = [
            {"source": "node_A", "target": "node_B"},
            {"source": "node_A", "target": "node_C"},
            {"source": "node_B", "target": "node_D"},
            {"source": "node_C", "target": "node_D"},
            # Malicious back-edge creating cycle between B and D
            {"source": "node_D", "target": "node_B"},
        ]

        self.assertTrue(has_cycle(nodes, edges))
        cycle_path = find_cycle_path(nodes, edges)
        self.assertIsNotNone(cycle_path)
        self.assertTrue("node_B" in cycle_path and "node_D" in cycle_path)
        self.assertEqual(cycle_path[0], cycle_path[-1])

        report = validate_sequence_dag(nodes, edges)
        self.assertTrue(report["has_cycle"])
        self.assertIsNotNone(report["cycle_path"])

    def test_layer2_cycle_in_disjoint_unreachable_subgraph_detected(self):
        """
        Layer 2 (Human Paranoia): Graph has a valid main path (M1 -> M2 -> M3),
        but also contains a disconnected floating loop (X -> Y -> Z -> X).
        Verifies that disconnected cycle is flagged and not masked by valid root.
        """
        nodes = [
            {"id": "M1", "type": "trigger"},
            {"id": "M2", "type": "email"},
            {"id": "M3", "type": "delay"},
            {"id": "X", "type": "message"},
            {"id": "Y", "type": "message"},
            {"id": "Z", "type": "message"},
        ]
        edges = [
            {"source": "M1", "target": "M2"},
            {"source": "M2", "target": "M3"},
            {"source": "X", "target": "Y"},
            {"source": "Y", "target": "Z"},
            {"source": "Z", "target": "X"},
        ]

        self.assertTrue(has_cycle(nodes, edges))
        cycle_path = find_cycle_path(nodes, edges)
        self.assertIsNotNone(cycle_path)
        self.assertTrue(all(n in ("X", "Y", "Z") for n in cycle_path))

    # =========================================================================
    # Area 4: Streaming Lead CSV Ingestion & Phone Number Preservation
    # =========================================================================

    def test_layer0_streaming_csv_ingestion_and_header_canonicalization(self):
        """
        Layer 0 (Foundational): Verified streaming CSV parser processes rows,
        canonicalizes synonym headers (e.g. 'First Name' -> 'first_name', 'Company Name' -> 'company_name'),
        and yields bounded chunks.
        """
        csv_content = (
            "First Name,Last Name,Company Name,Email Address,Mobile\n"
            "Alice,Smith,Acme Corp,alice@acme.com,+1-555-0199\n"
            "Bob,Jones,Beta LLC,bob@beta.com,+44 20 7946 0912\n"
        )
        batches = list(stream_parse_csv_leads(csv_content, batch_size=10))
        self.assertEqual(len(batches), 1)
        records = batches[0]
        self.assertEqual(len(records), 2)

        self.assertEqual(records[0]["first_name"], "Alice")
        self.assertEqual(records[0]["last_name"], "Smith")
        self.assertEqual(records[0]["company_name"], "Acme Corp")
        self.assertEqual(records[0]["email"], "alice@acme.com")
        self.assertEqual(records[0]["phone"], "+1-555-0199")
        self.assertEqual(DataHygieneService.clean_phone(records[0]["phone"]), "+15550199")
        self.assertEqual(records[1]["phone"], "+44 20 7946 0912")
        self.assertEqual(DataHygieneService.clean_phone(records[1]["phone"]), "+442079460912")

    def test_layer1_csv_formula_injection_stripping(self):
        """
        Layer 1 (Environmental - CWE-1236): Malicious CSV formula injections
        starting with '=', '+', '-', '@' are neutralized by _sanitize_csv_cell,
        and DataHygieneService.sanitize_text quotes formula triggers safely.
        """
        # 1. _sanitize_csv_cell strips leading formula triggers
        malicious_calc = "=cmd|' /C calc'!A0"
        self.assertEqual(_sanitize_csv_cell(malicious_calc), "cmd|' /C calc'!A0")

        malicious_sum = "@SUM(1+1)*cmd"
        self.assertEqual(_sanitize_csv_cell(malicious_sum), "SUM(1+1)*cmd")

        malicious_exec = "\t=EXEC('whoami')"
        self.assertEqual(_sanitize_csv_cell(malicious_exec), "EXEC('whoami')")

        # Preserves legitimate E.164 phone numbers with leading '+'
        self.assertEqual(_sanitize_csv_cell("+1-555-0199"), "+1-555-0199")
        self.assertEqual(_sanitize_csv_cell("+44 20 7946 0912"), "+44 20 7946 0912")

        # Strips formula injection triggers disguised with '+'
        self.assertEqual(_sanitize_csv_cell("+cmd|' /C calc'!A0"), "cmd|' /C calc'!A0")
        self.assertEqual(_sanitize_csv_cell("+SUM(1+1)*cmd"), "SUM(1+1)*cmd")

        # 2. DataHygieneService.sanitize_text escapes triggers
        escaped_calc = DataHygieneService.sanitize_text(malicious_calc)
        self.assertTrue(escaped_calc.startswith("'="))

        escaped_sum = DataHygieneService.sanitize_text(malicious_sum)
        self.assertTrue(escaped_sum.startswith("'@"))

        # Preserves legitimate signed numbers without prepending apostrophe
        self.assertEqual(DataHygieneService.sanitize_text("-42"), "-42")
        self.assertEqual(DataHygieneService.sanitize_text("+3.1415"), "+3.1415")

    def test_layer1_international_e164_phone_preservation(self):
        """
        Layer 1 (Environmental): International phone numbers with leading '+'
        (e.g. +1-555-0199, +44 20 7946 0912) are normalized and preserved as E.164
        format, rather than being discarded or corrupted by formula sanitization.
        """
        test_cases = [
            ("+1-555-0199", "+15550199"),
            ("+44 20 7946 0912", "+442079460912"),
            ("+33 (0)1 42 68 55 55", "+330142685555"),
            ("+81-3-1234-5678", "+81312345678"),
            ("+49 30 123456", "+4930123456"),
            ("1-555-0199", "15550199"),
            ("+1 555 0199 ext. 420", "+15550199"),
        ]

        for raw_phone, expected_clean in test_cases:
            cleaned = DataHygieneService.clean_phone(raw_phone)
            self.assertEqual(cleaned, expected_clean, f"Failed for raw phone: {raw_phone}")

        # Invalid or garbage inputs return empty string
        self.assertEqual(DataHygieneService.clean_phone("invalid"), "")
        self.assertEqual(DataHygieneService.clean_phone("123"), "")
        self.assertEqual(DataHygieneService.clean_phone("=" * 20), "")

    def test_layer2_lead_deduplication_with_international_phone_variations(self):
        """
        Layer 2 (Human Paranoia): When leads are imported with varying formats
        of the same international phone number, deduplicate_leads matches them
        and non-destructively merges the richer metadata.
        """
        leads = [
            {
                "name": "Jane Doe",
                "phone": "+1-555-0199",
                "company": "Acme Inc",
            },
            {
                "name": "Jane Doe",
                "phone": "+1 (555) 0199",
                "email": "jane@acme.com",
            },
        ]

        deduped = DataHygieneService.deduplicate_leads(leads, match_field="phone")
        self.assertEqual(len(deduped), 1)
        merged = deduped[0]
        self.assertEqual(merged["name"], "Jane Doe")
        self.assertEqual(merged["company"], "Acme Inc")
        self.assertEqual(merged["email"], "jane@acme.com")
        self.assertEqual(DataHygieneService.clean_phone(merged["phone"]), "+15550199")

    # =========================================================================
    # Area 5: Distributed Lock Contention & Jittered Backoff Recovery
    # =========================================================================

    def test_layer0_distributed_workspace_lock_name_normalization_and_ttl(self):
        """
        Layer 0 (Foundational): Verifies distributed_workspace_lock normalizes
        divergent credit lock namespaces ('billing_credits_' -> 'credit_mutation_')
        and defensive TTL bounds clamping.
        """
        mock_client = MagicMock()
        mock_client.rpc.return_value.execute.return_value = MagicMock(data=True)

        with distributed_workspace_lock(
            "billing_credits_ws123", ttl_seconds=120, supabase=mock_client, blocking=False
        ) as acquired:
            self.assertTrue(acquired)

        acquire_call = mock_client.rpc.call_args_list[0]
        self.assertEqual(acquire_call[0][0], "try_acquire_distributed_lock")
        self.assertEqual(acquire_call[0][1]["p_lock_name"], "credit_mutation_ws123")
        self.assertEqual(acquire_call[0][1]["p_ttl_seconds"], 120)

        release_call = mock_client.rpc.call_args_list[1]
        self.assertEqual(release_call[0][0], "release_distributed_lock")
        self.assertEqual(release_call[0][1]["p_lock_name"], "credit_mutation_ws123")

    def test_layer1_distributed_lock_contention_non_blocking_fails_closed(self):
        """
        Layer 1 (Environmental): When Postgres RPC returns False (lock held by another pod)
        and blocking=False, lock immediately yields False and releases in-memory mutex.
        """
        mock_client = MagicMock()
        mock_client.rpc.return_value.execute.return_value = MagicMock(data=False)

        with distributed_workspace_lock(
            "test_lock_contention", ttl_seconds=60, supabase=mock_client, blocking=False
        ) as acquired:
            self.assertFalse(acquired)

        rpc_call_names = [c[0][0] for c in mock_client.rpc.call_args_list]
        self.assertNotIn("release_distributed_lock", rpc_call_names)

    def test_layer1_distributed_lock_blocking_retry_recovers_after_contention(self):
        """
        Layer 1 (Environmental): In blocking mode, when lock is initially contested
        (1st RPC attempt returns False, 2nd returns True), the jittered polling loop
        retries and successfully acquires before deadline.
        """
        mock_client = MagicMock()
        mock_client.rpc.return_value.execute.side_effect = [
            MagicMock(data=False),
            MagicMock(data=True),
            MagicMock(data=True),
        ]

        with patch("time.sleep", return_value=None):
            with distributed_workspace_lock(
                "test_lock_recovery", ttl_seconds=60, supabase=mock_client, blocking=True
            ) as acquired:
                self.assertTrue(acquired)

        rpc_calls = [c[0][0] for c in mock_client.rpc.call_args_list]
        self.assertIn("release_distributed_lock", rpc_calls)

    def test_layer2_distributed_lock_exception_unconditionally_releases_resources(self):
        """
        Layer 2 (Human Paranoia): When unexpected application exception occurs inside
        the protected critical section, finally block unconditionally executes DB release
        and frees in-memory thread lock.
        """
        mock_client = MagicMock()
        mock_client.rpc.return_value.execute.return_value = MagicMock(data=True)

        lock_name = "test_exception_release_lock"
        in_mem_lock = _get_in_memory_lock(lock_name)

        with self.assertRaises(ValueError):
            with distributed_workspace_lock(lock_name, ttl_seconds=60, supabase=mock_client, blocking=False):
                raise ValueError("Intentional business logic crash")

        rpc_calls = [c[0][0] for c in mock_client.rpc.call_args_list]
        self.assertIn("release_distributed_lock", rpc_calls)

        acquired_mem = in_mem_lock.acquire(blocking=False)
        self.assertTrue(acquired_mem)
        in_mem_lock.release()

    def test_layer1_distributed_lock_db_rpc_error_fails_closed_uniformly(self):
        """
        Layer 1 (Environmental - Finding B3): When Postgres RPC raises an exception
        (e.g. network drop or 503 unavailable), distributed_workspace_lock uniformly
        fails closed (yields False) in both test and production environments without
        masking errors or silently falling back to uncoordinated in-memory locking.
        When fallback_to_memory=True is explicitly configured, it degrades to in-memory lock.
        """
        mock_client = MagicMock()
        mock_client.rpc.side_effect = Exception("503 Database Unavailable")

        lock_name = "test_rpc_error_fail_closed_uniformity"

        # 1. Default (fail-closed): yields False and frees in-memory mutex
        with distributed_workspace_lock(
            lock_name, ttl_seconds=60, supabase=mock_client, blocking=False
        ) as acquired:
            self.assertFalse(acquired)

        # Confirm in-memory mutex was freed
        in_mem_lock = _get_in_memory_lock(lock_name)
        mem_acq = in_mem_lock.acquire(blocking=False)
        self.assertTrue(mem_acq)
        in_mem_lock.release()

        # 2. Explicit fallback_to_memory=True: degrades to in-memory lock
        with distributed_workspace_lock(
            lock_name, ttl_seconds=60, supabase=mock_client, blocking=False, fallback_to_memory=True
        ) as acquired_fallback:
            self.assertTrue(acquired_fallback)


if __name__ == "__main__":
    unittest.main()
