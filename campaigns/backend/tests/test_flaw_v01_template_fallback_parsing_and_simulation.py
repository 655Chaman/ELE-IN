"""
Three-Layer Paranoia Test Suite for Flaw V-01:
Template Variable Pipe-Fallback Parsing & DAG Simulation String Injection
==========================================================================
Layer 0 (Foundational):
  - Normalizes and extracts variable fallbacks with 'fallback:', 'default:', and quote wrappers.
  - Correctly evaluates single-brace and nested spintax inside variable fallbacks without brace mangling.
  - Generates clean resolved copy during DAG dry-run simulation.

Layer 1 (Environmental Failure Analysis):
  - Scrubs poison lead enrichment literals ('None', 'null', 'undefined', 'n/a', etc.) so fallbacks engage cleanly.
  - Intercepts and flags poison fallbacks ('fallback: null', 'default: undefined') during template validation.
  - Protects variable tokens containing spintax fallbacks during outer spintax resolution so variables are never truncated.
  - Recovers gracefully from malformed or unclosed variable brackets.

Layer 2 (Human Paranoia):
  - Pre-flight preview never outputs embarrassing 'fallback: there' or 'default: there' prefixes to prospects.
  - End-to-end DAG simulation produces 100% clean, non-leaking message traces across multi-channel touches.
"""

import unittest
from typing import Dict, Any, List

from campaigns.backend.services.template_spintax_guard import (
    clean_fallback_literal,
    clean_enrichment_value,
    validate_template_and_spintax_syntax,
    resolve_spintax,
)
from campaigns.backend.services.dag_simulation_service import (
    DAGSimulationService,
    VAR_TOKEN_REGEX,
)


class TestFlawV01TemplateFallbackParsingAndSimulation(unittest.TestCase):
    def setUp(self):
        self.simulator = DAGSimulationService(spintax_seed=42)

    # -------------------------------------------------------------------------
    # Layer 0: Foundational Layer (Syntax, Normalization & Resolution)
    # -------------------------------------------------------------------------

    def test_clean_fallback_literal_standard(self):
        """Layer 0: Normalizes prefixes, quotes, and whitespace across fallback literals."""
        cases = [
            ("there", "there"),
            ("fallback: there", "there"),
            ("fallback:there", "there"),
            ("default: there", "there"),
            ("default:there", "there"),
            ("fallback=there", "there"),
            ("default=there", "there"),
            ('default: "your team"', "your team"),
            ("fallback: 'colleague'", "colleague"),
            ('"there"', "there"),
            ("'friend'", "friend"),
            ("fallback: {there|friend}", "{there|friend}"),
            ("fallback", "fallback"),  # Literal word 'fallback' without colon
        ]
        for raw, expected in cases:
            actual = clean_fallback_literal(raw)
            self.assertEqual(actual, expected, f"Failed on raw={raw!r}")

    def test_variable_resolution_with_fallback_prefixes(self):
        """Layer 0: Resolves variable tokens with 'fallback:' and 'default:' prefixes cleanly."""
        lead = {}
        template = "Hi {{first_name | fallback: there}}, welcome to {{company | default: \"your team\"}}!"
        rendered, unres, fallbacks, resolved = self.simulator.resolve_variables(template, lead)

        self.assertEqual(rendered, "Hi there, welcome to your team!")
        self.assertEqual(unres, [])
        self.assertEqual(len(fallbacks), 2)
        self.assertEqual(fallbacks[0]["token"], "first_name")
        self.assertEqual(fallbacks[0]["fallback"], "there")
        self.assertEqual(fallbacks[1]["token"], "company")
        self.assertEqual(fallbacks[1]["fallback"], "your team")

    def test_variable_resolution_with_spintax_fallback(self):
        """Layer 0: Resolves variable fallback that contains single-brace spintax."""
        lead = {}
        template = "Hi {{first_name | fallback: {there|friend}}}, glad to connect!"
        rendered, unres, fallbacks, resolved = self.simulator.resolve_variables(template, lead)

        self.assertIn(rendered, ["Hi there, glad to connect!", "Hi friend, glad to connect!"])
        self.assertNotIn("{", rendered)
        self.assertNotIn("}", rendered)
        self.assertEqual(unres, [])
        self.assertEqual(len(fallbacks), 1)
        self.assertEqual(fallbacks[0]["token"], "first_name")
        self.assertEqual(fallbacks[0]["fallback"], "{there|friend}")

    def test_variable_resolution_when_lead_attribute_present(self):
        """Layer 0: When lead attribute exists, it is used instead of fallback."""
        lead = {"first_name": "Marcus", "company": "Acme Corp"}
        template = "Hi {{first_name | fallback: there}}, saw your work at {{company | default: your team}}."
        rendered, unres, fallbacks, resolved = self.simulator.resolve_variables(template, lead)

        self.assertEqual(rendered, "Hi Marcus, saw your work at Acme Corp.")
        self.assertEqual(unres, [])
        self.assertEqual(len(fallbacks), 0)
        self.assertIn("first_name", resolved)
        self.assertIn("company", resolved)

    # -------------------------------------------------------------------------
    # Layer 1: Environmental Failure Analysis
    # -------------------------------------------------------------------------

    def test_poison_lead_attributes_trigger_fallback(self):
        """Layer 1: Poison lead strings ('None', 'null', 'undefined', etc.) trigger fallback cleanly."""
        lead = {
            "first_name": "None",
            "company": "null",
            "title": "undefined",
            "industry": "n/a",
        }
        template = "Hi {{first_name | fallback: there}}, saw you lead {{title | default: your team}} at {{company | fallback: your company}}."
        rendered, unres, fallbacks, resolved = self.simulator.resolve_variables(template, lead)

        self.assertEqual(rendered, "Hi there, saw you lead your team at your company.")
        self.assertNotIn("None", rendered)
        self.assertNotIn("null", rendered)
        self.assertNotIn("undefined", rendered)
        self.assertEqual(len(fallbacks), 3)

    def test_poison_fallback_scrubbing_and_validation(self):
        """Layer 1: Poison values inside fallbacks ('fallback: null') are scrubbed and flagged."""
        # 1. clean_fallback_literal scrubs poison values
        self.assertEqual(clean_fallback_literal("fallback: null"), "")
        self.assertEqual(clean_fallback_literal("default: None"), "")
        self.assertEqual(clean_fallback_literal("fallback: undefined"), "")
        self.assertEqual(clean_fallback_literal("default: N/A"), "")
        self.assertEqual(clean_fallback_literal("fallback: 'nan'"), "")

        # 2. validate_template_and_spintax_syntax flags poison fallbacks
        res = validate_template_and_spintax_syntax("Hi {{first_name | fallback: null}}!")
        self.assertFalse(res["valid"])
        self.assertTrue(any("unsafe poison fallback" in err for err in res["errors"]))

        res2 = validate_template_and_spintax_syntax("Hi {{first_name | default: undefined}}!")
        self.assertFalse(res2["valid"])
        self.assertTrue(any("unsafe poison fallback" in err for err in res2["errors"]))

    def test_spintax_resolution_protects_fallback_spintax(self):
        """Layer 1: Outer spintax resolution does not corrupt variables containing spintax fallbacks."""
        tpl = "{Hi|Hello|Hey} {{first_name | fallback: {there|friend}}}, welcome!"
        res = resolve_spintax(tpl, seed="crucible_seed")

        # Variable tag MUST survive intact without losing its closing braces or fallback content
        self.assertIn("{{first_name | fallback: {there|friend}}}", res)
        self.assertTrue(res.startswith(("Hi ", "Hello ", "Hey ")))
        self.assertNotIn("{Hi|Hello|Hey}", res)

    def test_dag_simulation_spintax_resolution_protects_nested_fallbacks(self):
        """Layer 1: DAGSimulationService.resolve_spintax preserves variables with single and nested spintax."""
        tpl = "Hey {there|colleague}, {{first_name | fallback: {friend|pal}}} from {{company | default: {team|org}}}!"
        spin_res, _ = self.simulator.resolve_spintax(tpl)

        self.assertIn("{{first_name | fallback: {friend|pal}}}", spin_res)
        self.assertIn("{{company | default: {team|org}}}", spin_res)
        self.assertNotIn("{there|colleague}", spin_res)

    def test_malformed_unclosed_variables_and_braces(self):
        """Layer 1: Unclosed braces or malformed tokens do not raise unhandled regex exceptions."""
        malformed = "Hi {{first_name | fallback: there, what about {{company and {unclosed|spintax"
        # Should not raise exception
        spin_res, _ = self.simulator.resolve_spintax(malformed)
        self.assertIsInstance(spin_res, str)

        var_res, unres, fb, res = self.simulator.resolve_variables(spin_res, {})
        self.assertIsInstance(var_res, str)

    # -------------------------------------------------------------------------
    # Layer 2: Human Paranoia (DAG Simulation Pre-Flight & Leakage Prevention)
    # -------------------------------------------------------------------------

    def test_preflight_sample_preview_never_injects_fallback_prefix(self):
        """Layer 2: Preflight preview simulation never outputs literal 'fallback: there' to user."""
        template = "Hi {{first_name | fallback: there}}, saw {{company | fallback: your company}}'s updates!"
        lead = {"first_name": "", "company": ""}
        rendered, unres, fallbacks, resolved = self.simulator.resolve_variables(template, lead)

        self.assertEqual(rendered, "Hi there, saw your company's updates!")
        self.assertNotIn("fallback:", rendered)
        self.assertNotIn("default:", rendered)

    def test_dag_simulation_end_to_end_trace_with_fallbacks(self):
        """Layer 2: Multi-step campaign simulation trace contains zero syntax artifacts."""
        dag = {
            "nodes": [
                {
                    "id": "node-1",
                    "type": "email",
                    "data": {
                        "subject": "Quick note for {{first_name | fallback: there}}",
                        "body": "{Hi|Hey} {{first_name | fallback: {there|friend}}}, noticed {{company | default: \"your team\"}}."
                    }
                },
                {
                    "id": "node-2",
                    "type": "time_delay",
                    "data": {"days": 1, "hours": 0}
                },
                {
                    "id": "node-3",
                    "type": "linkedin_message",
                    "data": {
                        "message": "Following up on my note {{first_name | fallback: there}}!"
                    }
                }
            ],
            "edges": [
                {"source": "node-1", "target": "node-2"},
                {"source": "node-2", "target": "node-3"}
            ]
        }
        leads = [
            {"id": "lead-1", "first_name": None, "company": None}  # Empty lead
        ]
        senders = [
            {"id": "sender-1", "email": "sdr@company.com", "channels": ["EMAIL", "LINKEDIN"], "daily_quota": 50}
        ]

        result = self.simulator.simulate(dag, leads, senders)
        self.assertTrue(result["valid"])
        self.assertEqual(result["errors"], [])

        trace = result["step_execution_trace"]
        self.assertEqual(len(trace), 3)

        # Step 1: Email
        self.assertEqual(trace[0]["rendered_subject"], "Quick note for there")
        self.assertNotIn("fallback:", trace[0]["rendered_body"])
        self.assertNotIn("default:", trace[0]["rendered_body"])
        self.assertNotIn("{", trace[0]["rendered_body"])
        self.assertNotIn("}", trace[0]["rendered_body"])
        self.assertIn("your team", trace[0]["rendered_body"])

        # Step 3: LinkedIn Message
        self.assertEqual(trace[2]["rendered_body"], "Following up on my note there!")
        self.assertNotIn("{{", trace[2]["rendered_body"])
        self.assertNotIn("fallback:", trace[2]["rendered_body"])


if __name__ == "__main__":
    unittest.main()
