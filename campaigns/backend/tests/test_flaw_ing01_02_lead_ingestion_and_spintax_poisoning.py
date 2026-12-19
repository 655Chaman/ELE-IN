"""
Three-Layer Paranoia Crucible: Lead Ingestion Multi-Channel Deduplication,
Unreachable Lead Quarantine, Non-Destructive Merge & Spintax Poisoning Remediation (Flaws ING-01 & ING-02)

Adheres strictly to the Three-Layer Logic Architecture:
- Layer 0: Foundational Layer
  * Multi-channel intra-batch deduplication across LinkedIn URL, email, and phone.
  * Symmetric, associative, and transitive deduplication in DataHygieneService.deduplicate_leads.
  * Poison enrichment literals ("None", "null", "undefined", "nan", "N/A", "[object Object]") scrubbed to empty strings.
- Layer 1: Environmental Failure Analysis
  * Unreachable leads lacking all contact channels quarantined with NO_REACHABLE_CHANNEL.
  * Duplicate anonymous rows deduplicated intra-batch to prevent ghost DB record flooding.
  * Non-destructive DB merge (collision_policy="merge") guarantees valid lead attributes are never overwritten by poison strings.
  * Active/reachable leads in DB never demoted to QUARANTINED during partial channel imports.
- Layer 2: Human Paranoia
  * Spintax variable interpolation triggers clean fallbacks ("there", "your company") when lead attributes are poison literals.
  * Formula injection attempts in CSV headers/cells sanitized against CWE-1236.
  * Zero emojis anywhere in code, tests, logs, or responses.
"""
import unittest
from unittest.mock import MagicMock, patch

from leads.backend.services.data_hygiene import DataHygieneService, POISON_ENRICHMENT_VALUES
from leads.backend.services.lead_ingestion_service import execute_bulk_import_leads
from campaigns.backend.services.template_spintax_guard import clean_enrichment_value
from campaigns.backend.services.elein_executor import EleInNodeExecutor


class TestLeadIngestionAndSpintaxPoisoningCrucible(unittest.TestCase):
    """Exhaustive test crucible for Flaws ING-01 and ING-02."""

    def setUp(self):
        self.workspace_id = "ws-ingest-paranoia"
        self.list_id = "list-ingest-paranoia"
        self.executor = EleInNodeExecutor(campaign_id="cmp-ingest-test", workspace_id=self.workspace_id)

    # =========================================================================
    # Layer 0: Foundational Mechanics
    # =========================================================================

    def test_layer0_intra_batch_multi_channel_deduplication(self):
        """
        Layer 0: Lead 1 has LinkedIn + Email. Lead 2 has only Email. Lead 3 has only LinkedIn.
        All three belong to the same person.
        Ingestion must recognize Leads 2 and 3 as duplicates and consolidate channels into 1 lead.
        """
        mock_supabase = MagicMock()
        mock_supabase.rpc.side_effect = Exception("RPC unmigrated - fallback to direct table")

        # Mock select queries returning no existing rows in DB
        select_mock = MagicMock()
        select_mock.eq.return_value = select_mock
        select_mock.in_.return_value = select_mock
        select_mock.execute.return_value = MagicMock(data=[])
        mock_supabase.table.return_value.select.return_value = select_mock

        insert_mock = MagicMock()
        insert_mock.execute.return_value = MagicMock(data=[{"id": "lead-alice-01"}])
        mock_supabase.table.return_value.insert.return_value = insert_mock

        batch_leads = [
            {
                "linkedin_url": "https://www.linkedin.com/in/alice-smith/",
                "email": "alice@example.com",
                "first_name": "Alice",
                "last_name": "Smith",
                "company_name": "Acme Inc"
            },
            {
                "linkedin_url": "",
                "email": "alice@example.com",
                "first_name": "Alice",
                "last_name": "Smith"
            },
            {
                "linkedin_url": "https://www.linkedin.com/in/alice-smith/",
                "email": "",
                "first_name": "Alice",
                "last_name": "Smith"
            }
        ]

        res = execute_bulk_import_leads(
            supabase=mock_supabase,
            list_id=self.list_id,
            workspace_id=self.workspace_id,
            leads=batch_leads,
            collision_policy="merge"
        )

        self.assertTrue(res["success"])
        self.assertEqual(res["duplicate_count"], 2)
        self.assertEqual(res["inserted_count"], 1)

    def test_layer0_data_hygiene_deduplicate_leads_multi_channel(self):
        """
        Layer 0: DataHygieneService.deduplicate_leads with match_field="auto"
        deduplicates across LinkedIn URL, email, and phone transitively.
        """
        raw_leads = [
            {"email": "bob@example.com", "first_name": "Bob"},
            {"linkedin_url": "https://www.linkedin.com/in/bob-jones/", "email": "bob@example.com", "company": "Cyberdyne"},
            {"linkedin_url": "https://www.linkedin.com/in/bob-jones/", "phone": "+15551234567"}
        ]

        deduped = DataHygieneService.deduplicate_leads(raw_leads, match_field="auto")
        self.assertEqual(len(deduped), 1)
        single = deduped[0]
        self.assertEqual(single.get("email"), "bob@example.com")
        self.assertIn("bob-jones", single.get("linkedin_url", ""))
        self.assertEqual(single.get("phone"), "+15551234567")
        self.assertEqual(single.get("first_name"), "Bob")
        self.assertEqual(single.get("company"), "Cyberdyne")

    def test_layer0_poison_enrichment_values_scrubbed_in_data_hygiene(self):
        """
        Layer 0: DataHygieneService cleans personal and company names,
        returning empty strings for poison literals ("None", "null", "undefined", "N/A", "[object Object]").
        """
        poison_samples = ["None", "null", "undefined", "nan", "N/A", "n.a.", "na", "[object Object]", "unknown"]
        for p in poison_samples:
            self.assertEqual(DataHygieneService.clean_first_name(p), "", f"Failed for first_name: {p}")
            self.assertEqual(DataHygieneService.clean_company(p), "", f"Failed for company: {p}")

        # Legitimate names must be preserved with clean casing
        self.assertEqual(DataHygieneService.clean_first_name("SARAH"), "Sarah")
        self.assertEqual(DataHygieneService.clean_first_name("René"), "René")
        self.assertEqual(DataHygieneService.clean_first_name("Mary-Jane"), "Mary-Jane")
        self.assertEqual(DataHygieneService.clean_company("Stripe, Inc."), "Stripe")
        self.assertEqual(DataHygieneService.clean_company("APPLE CORP"), "Apple")

    # =========================================================================
    # Layer 1: Environmental Failure Analysis
    # =========================================================================

    def test_layer1_unreachable_leads_quarantined_with_no_reachable_channel(self):
        """
        Layer 1: Rows lacking LinkedIn URL, email, and phone cannot be reached.
        They must be quarantined with NO_REACHABLE_CHANNEL rather than enrolled as active leads.
        """
        mock_supabase = MagicMock()
        mock_supabase.rpc.side_effect = Exception("RPC fallback")

        leads_inserted = []

        def table_router(table_name):
            t_mock = MagicMock()
            if table_name == "leads":
                select_mock = MagicMock()
                select_mock.eq.return_value = select_mock
                select_mock.in_.return_value = select_mock
                select_mock.limit.return_value = select_mock
                select_mock.execute.return_value = MagicMock(data=[], count=0)
                t_mock.select.return_value = select_mock

                def ins_leads(rows):
                    if isinstance(rows, list):
                        leads_inserted.extend(rows)
                    else:
                        leads_inserted.append(rows)
                    return MagicMock(data=[{"id": r.get("id", "lead-1")} for r in leads_inserted])

                ins_mock = MagicMock()
                ins_mock.execute.side_effect = lambda: ins_leads(t_mock.insert.call_args[0][0])
                t_mock.insert.return_value = ins_mock
            elif table_name == "workspaces":
                select_mock = MagicMock()
                select_mock.eq.return_value = select_mock
                select_mock.execute.return_value = MagicMock(data=[{"tier": "GROWTH"}])
                t_mock.select.return_value = select_mock
            else:
                t_mock.select.return_value.execute.return_value = MagicMock(data=[])
                t_mock.insert.return_value.execute.return_value = MagicMock(data=[])
            return t_mock

        mock_supabase.table.side_effect = table_router

        leads = [
            {
                "linkedin_url": "",
                "email": "",
                "phone": "",
                "first_name": "Ghost",
                "last_name": "Prospect",
                "company_name": "Nowhere LLC"
            }
        ]

        res = execute_bulk_import_leads(
            supabase=mock_supabase,
            list_id=self.list_id,
            workspace_id=self.workspace_id,
            leads=leads,
            collision_policy="merge"
        )

        self.assertTrue(res["success"])
        self.assertEqual(len(leads_inserted), 1)
        lead_row = leads_inserted[0]
        self.assertEqual(lead_row.get("status"), "QUARANTINED")
        self.assertEqual(lead_row.get("quarantine_reason"), "NO_REACHABLE_CHANNEL")

    def test_layer1_intra_batch_anonymous_leads_deduplicated(self):
        """
        Layer 1: If an imported CSV contains duplicate blank/anonymous rows,
        they must be deduplicated intra-batch instead of spamming the database with duplicate quarantined records.
        """
        mock_supabase = MagicMock()
        mock_supabase.rpc.side_effect = Exception("RPC fallback")

        select_mock = MagicMock()
        select_mock.eq.return_value = select_mock
        select_mock.in_.return_value = select_mock
        select_mock.execute.return_value = MagicMock(data=[])
        mock_supabase.table.return_value.select.return_value = select_mock

        insert_mock = MagicMock()
        insert_mock.execute.return_value = MagicMock(data=[{"id": "anon-01"}])
        mock_supabase.table.return_value.insert.return_value = insert_mock

        anon_leads = [
            {"first_name": "Jane", "last_name": "Doe", "company_name": "Acme"},
            {"first_name": "Jane", "last_name": "Doe", "company_name": "Acme"},
            {"first_name": "Jane", "last_name": "Doe", "company_name": "Acme"}
        ]

        res = execute_bulk_import_leads(
            supabase=mock_supabase,
            list_id=self.list_id,
            workspace_id=self.workspace_id,
            leads=anon_leads,
            collision_policy="merge"
        )

        self.assertTrue(res["success"])
        self.assertEqual(res["duplicate_count"], 2)
        self.assertEqual(res["inserted_count"], 1)

    def test_layer1_non_destructive_merge_preserves_valid_fields_against_poison(self):
        """
        Layer 1: Existing lead has first_name='Alice' and company_name='Acme Corp'.
        Incoming CSV has matching email, but first_name='None' and company_name='N/A'.
        Merge policy must NOT overwrite 'Alice' with 'None' or 'Acme Corp' with 'N/A'.
        """
        mock_supabase = MagicMock()
        mock_supabase.rpc.side_effect = Exception("RPC fallback")

        # Existing lead in database
        existing_lead_row = {
            "id": "lead-alice-existing",
            "workspace_id": self.workspace_id,
            "linkedin_url": "https://www.linkedin.com/in/alice-smith/",
            "email": "alice@example.com",
            "first_name": "Alice",
            "last_name": "Smith",
            "company_name": "Acme Corp",
            "job_title": "VP Engineering",
            "status": "active"
        }

        select_mock = MagicMock()
        select_mock.eq.return_value = select_mock
        select_mock.in_.return_value = select_mock
        select_mock.execute.return_value = MagicMock(data=[existing_lead_row])
        mock_supabase.table.return_value.select.return_value = select_mock

        update_mock = MagicMock()
        update_mock.eq.return_value = update_mock
        update_mock.execute.return_value = MagicMock(data=[])
        mock_supabase.table.return_value.update.return_value = update_mock

        incoming_batch = [
            {
                "email": "alice@example.com",
                "first_name": "None",
                "company_name": "N/A",
                "job_title": "undefined",
                "last_name": "Smith-Updated"
            }
        ]

        res = execute_bulk_import_leads(
            supabase=mock_supabase,
            list_id=self.list_id,
            workspace_id=self.workspace_id,
            leads=incoming_batch,
            collision_policy="merge"
        )

        self.assertTrue(res["success"])
        update_calls = mock_supabase.table.return_value.update.call_args_list
        if update_calls:
            payload = update_calls[0][0][0]
            self.assertNotIn("first_name", payload, "Poison 'None' should never be written to DB")
            self.assertNotIn("company_name", payload, "Poison 'N/A' should never be written to DB")
            self.assertNotIn("job_title", payload, "Poison 'undefined' should never be written to DB")
            self.assertEqual(payload.get("last_name"), "Smith-Updated")

    def test_layer1_merge_does_not_quarantine_already_reachable_lead(self):
        """
        Layer 1: Existing lead in DB has email='bob@example.com' and status='in_campaign'.
        Incoming row matches Bob by LinkedIn URL but has no email or phone in the incoming CSV row.
        Ingestion must NOT demote Bob's status to QUARANTINED because he already has a reachable email in DB.
        """
        mock_supabase = MagicMock()
        mock_supabase.rpc.side_effect = Exception("RPC fallback")

        existing_bob = {
            "id": "lead-bob-existing",
            "workspace_id": self.workspace_id,
            "linkedin_url": "https://www.linkedin.com/in/bob-jones/",
            "email": "bob@example.com",
            "first_name": "Bob",
            "last_name": "Jones",
            "status": "in_campaign"
        }

        select_mock = MagicMock()
        select_mock.eq.return_value = select_mock
        select_mock.in_.return_value = select_mock
        select_mock.execute.return_value = MagicMock(data=[existing_bob])
        mock_supabase.table.return_value.select.return_value = select_mock

        update_mock = MagicMock()
        update_mock.eq.return_value = update_mock
        update_mock.execute.return_value = MagicMock(data=[])
        mock_supabase.table.return_value.update.return_value = update_mock

        incoming_batch = [
            {
                "linkedin_url": "https://www.linkedin.com/in/bob-jones/",
                "email": "",
                "phone": "",
                "company_name": "Tech Giants"
            }
        ]

        res = execute_bulk_import_leads(
            supabase=mock_supabase,
            list_id=self.list_id,
            workspace_id=self.workspace_id,
            leads=incoming_batch,
            collision_policy="merge"
        )

        self.assertTrue(res["success"])
        update_calls = mock_supabase.table.return_value.update.call_args_list
        if update_calls:
            payload = update_calls[0][0][0]
            self.assertNotEqual(payload.get("status"), "QUARANTINED", "Reachable lead must not be quarantined")

    # =========================================================================
    # Layer 2: Human Paranoia & Outreach Fallbacks
    # =========================================================================

    def test_layer2_spintax_template_fallback_triggers_on_poison_attributes(self):
        """
        Layer 2: When an imported lead has poison literals ("None", "N/A"),
        the template engine must scrub them and trigger the clean fallback instead of sending 'Hi None'.
        """
        template = "Hi {{first_name | there}}, hope all is well at {{company | your company}}!"
        data = {
            "lead": {
                "first_name": "None",
                "company": "N/A"
            }
        }
        res = self.executor._interpolate_template(template, data, None)
        self.assertEqual(res, "Hi there, hope all is well at your company!")

    def test_layer2_spintax_template_fallback_triggers_on_empty_attributes(self):
        """
        Layer 2: Standard template fallbacks trigger cleanly on missing attributes.
        """
        template = "Hey {{first_name | friend}}, heard great things about {{company_name | the team}}."
        data = {
            "lead": {
                "first_name": "",
                "company_name": None
            }
        }
        res = self.executor._interpolate_template(template, data, None)
        self.assertEqual(res, "Hey friend, heard great things about the team.")

    def test_layer2_formula_injection_sanitization_in_ingested_lead_fields(self):
        """
        Layer 2: Untrusted CSV rows with formula injection triggers (=, +, -, @, Tab)
        are sanitized against CWE-1236 to prevent spreadsheet exploit execution on lead export.
        """
        self.assertTrue(DataHygieneService.sanitize_text("=CMD|' /C calc'!A0").startswith("'="))
        self.assertTrue(DataHygieneService.sanitize_text("@SUM(1,1)").startswith("'@"))

        # Preserves legitimate signed numbers
        self.assertEqual(DataHygieneService.sanitize_text("-42"), "-42")
        self.assertEqual(DataHygieneService.sanitize_text("+3.14"), "+3.14")


if __name__ == "__main__":
    unittest.main()
