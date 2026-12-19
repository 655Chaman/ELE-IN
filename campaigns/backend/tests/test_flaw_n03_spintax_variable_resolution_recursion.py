"""
test_flaw_n03_spintax_variable_resolution_recursion.py - Flaw N-03 Test Suite
Hardening Campaign Node Copy Execution against Spintax & Variable Resolution Recursion,
Circular References, Catastrophic Backtracking, and Delimiter Leakage.
Rigorously verified under the Three-Layer Logic Architecture (Sovereign Paranoia Framework).
Strict zero-emoji policy.
"""

import unittest
from unittest.mock import MagicMock
import time

from campaigns.backend.services.elein_executor import (
    EleInNodeExecutor,
    assert_fully_interpolated,
    UninterpolatedTemplateError,
)
from campaigns.backend.services.elein_orchestrator import interpolate
from campaigns.backend.services.template_spintax_guard import (
    resolve_spintax,
    clean_enrichment_value,
    calculate_spintax_combinations,
)


class TestFlawN03SpintaxVariableResolutionRecursion(unittest.TestCase):
    """
    Test Suite for Flaw N-03: Spintax Variable Resolution Recursion & Delimiter Hardening.
    Verifies that template expansion handles nested structures, cycles, malformed delimiters,
    and never leaks raw template syntax or empty messages to recipients.
    """

    def setUp(self):
        self.mock_worker = MagicMock()
        self.mock_supabase = MagicMock()
        self.mock_supabase.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(data=[])
        self.executor = EleInNodeExecutor(
            worker=self.mock_worker,
            supabase=self.mock_supabase,
            workspace_id="ws_n03_test",
            campaign_id="camp_n03_test"
        )

    # =========================================================================
    # Layer 0: The Foundational Layer (Standard Spintax & Variable Resolution)
    # =========================================================================

    def test_layer0_standard_spintax_and_variables_with_deterministic_seed(self):
        """Layer 0: Standard spintax and variable interpolation resolve deterministically with seed."""
        data = {
            "_lead_id": "lead_101",
            "_current_node_id": "node_202",
            "lead": {
                "first_name": "Alexander",
                "company": "Datadog",
            }
        }
        tpl = "{Hi|Hello|Hey} {{first_name}}, impressed by what {{company}} is building!"
        res1 = self.executor._interpolate_template(tpl, data)
        res2 = self.executor._interpolate_template(tpl, data)

        self.assertEqual(res1, res2)
        self.assertIn("Alexander", res1)
        self.assertIn("Datadog", res1)
        self.assertNotIn("{", res1)
        self.assertNotIn("}", res1)
        self.assertNotIn("|", res1)

    def test_layer0_nested_spintax_resolution(self):
        """Layer 0: Nested spintax branches resolve cleanly."""
        data = {
            "_lead_id": "lead_102",
            "lead": {"first_name": "Beatrix"}
        }
        tpl = "{Hi {there|friend}|Hello} {{first_name}}!"
        res = self.executor._interpolate_template(tpl, data)

        self.assertIn(res, ["Hi there Beatrix!", "Hi friend Beatrix!", "Hello Beatrix!"])

    def test_layer0_spintax_inside_variable_fallback(self):
        """Layer 0: Fallback parameter supports single-brace spintax like {{var | {opt1|opt2}}}."""
        data = {
            "_lead_id": "lead_103",
            "lead": {}  # Missing first_name
        }
        tpl = "Hello {{first_name | {friend|colleague}}}, hope you are doing well."
        res = self.executor._interpolate_template(tpl, data)

        self.assertIn(res, [
            "Hello friend, hope you are doing well.",
            "Hello colleague, hope you are doing well."
        ])
        self.assertNotIn("{{", res)

    def test_layer0_variables_nested_inside_spintax_branches(self):
        """Layer 0: Spintax options containing dynamic variables resolve completely."""
        data = {
            "_lead_id": "lead_104",
            "lead": {
                "first_name": "Cassandra",
                "company": "Snowflake"
            }
        }
        tpl = "{Hi {{first_name}}|Hello {{first_name}} from {{company}}|Hey there}"
        res = self.executor._interpolate_template(tpl, data)

        self.assertIn(res, [
            "Hi Cassandra",
            "Hello Cassandra from Snowflake",
            "Hey there"
        ])
        self.assertNotIn("{{", res)

    def test_layer0_spintax_telemetry_flag_applied(self):
        """Layer 0: Telemetry flag 'spintax_applied' is recorded in execution data dict."""
        data = {
            "_lead_id": "lead_105",
            "lead": {"first_name": "Daniel"}
        }
        tpl = "{Hi|Hello} {{first_name}}"
        self.executor._interpolate_template(tpl, data)
        self.assertTrue(data.get("spintax_applied"))

    # =========================================================================
    # Layer 1: Environmental Failure Analysis (Recursion, Cycles, ReDoS, Delimiters)
    # =========================================================================

    def test_layer1_recursive_variable_expansion_resolves_nested_tokens(self):
        """Layer 1: Variable value containing another variable is recursively expanded in multi-pass."""
        data = {
            "_lead_id": "lead_106",
            "lead": {"first_name": "Evelyn"},
            "variables": {
                "custom_hook": "Hey {{first_name}}, loved your recent article"
            }
        }
        tpl = "{{custom_hook}} on distributed systems."
        res = self.executor._interpolate_template(tpl, data)

        self.assertEqual(res, "Hey Evelyn, loved your recent article on distributed systems.")
        self.assertNotIn("{{", res)

    def test_layer1_recursive_variable_expanding_into_spintax(self):
        """Layer 1: Variable resolving to a spintax string is fully expanded and resolved."""
        data = {
            "_lead_id": "lead_107",
            "lead": {"first_name": "Frank"},
            "variables": {
                "dynamic_greeting": "{Hi|Hello|Hey}"
            }
        }
        tpl = "{{dynamic_greeting}} {{first_name}}!"
        res = self.executor._interpolate_template(tpl, data)

        self.assertIn(res, ["Hi Frank!", "Hello Frank!", "Hey Frank!"])
        self.assertNotIn("{", res)
        self.assertNotIn("|", res)

    def test_layer1_circular_variable_reference_cycle_detection(self):
        """Layer 1: Circular reference cycles (A -> B -> A) break safely without hanging or stack overflow."""
        data = {
            "_lead_id": "lead_108",
            "variables": {
                "var_a": "Referencing {{var_b}}",
                "var_b": "Pointing back to {{var_a}}",
            }
        }
        tpl = "Start: {{var_a}}"

        start = time.monotonic()
        res = self.executor._interpolate_template(tpl, data)
        elapsed = (time.monotonic() - start) * 1000.0

        self.assertLess(elapsed, 200.0)  # Must resolve in under 200ms
        self.assertNotIn("{{", res)

    def test_layer1_self_referencing_variable_cycle_detection(self):
        """Layer 1: Self-referencing variable (A -> A) breaks safely."""
        data = {
            "_lead_id": "lead_109",
            "variables": {
                "recursive_token": "I am {{recursive_token}}"
            }
        }
        tpl = "Notice: {{recursive_token}}"
        res = self.executor._interpolate_template(tpl, data)

        self.assertNotIn("{{", res)

    def test_layer1_scrubs_poison_enrichment_values(self):
        """Layer 1: Poison scraper literals ('None', 'null', 'undefined', 'N/A') are scrubbed to fallbacks."""
        data = {
            "_lead_id": "lead_110",
            "lead": {
                "first_name": "None",
                "company": "null",
                "title": "undefined",
            }
        }
        tpl = "Hi {{first_name | there}}, saw your work at {{company | your company}} as {{title | a leader}}."
        res = self.executor._interpolate_template(tpl, data)

        self.assertEqual(res, "Hi there, saw your work at your company as a leader.")
        self.assertNotIn("None", res)
        self.assertNotIn("null", res)
        self.assertNotIn("undefined", res)

    def test_layer1_delimiter_hardening_unclosed_double_brace_variable(self):
        """Layer 1: Unclosed double-brace variable ({{first_name) is resolved or stripped cleanly."""
        data = {
            "_lead_id": "lead_111",
            "lead": {"first_name": "Gwen"}
        }
        tpl = "Hi {{first_name, glad to meet you!"
        res = self.executor._interpolate_template(tpl, data)

        self.assertEqual(res, "Hi Gwen, glad to meet you!")
        self.assertNotIn("{{", res)

    def test_layer1_delimiter_hardening_unclosed_spintax_single_brace(self):
        """Layer 1: Unclosed single-brace spintax ({opt1|opt2) resolves one option and closes."""
        data = {"_lead_id": "lead_112"}
        tpl = "Hello {friend|colleague, welcome aboard."
        res = self.executor._interpolate_template(tpl, data)

        self.assertIn(res, [
            "Hello friend, welcome aboard.",
            "Hello colleague, welcome aboard."
        ])
        self.assertNotIn("{", res)
        self.assertNotIn("|", res)

    def test_layer1_delimiter_hardening_stray_unmatched_closing_braces(self):
        """Layer 1: Stray unmatched closing braces ('}}' or '}') are stripped cleanly."""
        data = {"_lead_id": "lead_113"}
        tpl = "Hi there}}, great connecting with you}!"
        res = self.executor._interpolate_template(tpl, data)

        self.assertEqual(res, "Hi there, great connecting with you!")
        self.assertNotIn("}", res)

    def test_layer1_action_node_call_sites_evaluate_spintax_without_double_braces(self):
        """Layer 1: Action nodes interpolate spintax even when message lacks '{{' variable brackets."""
        data = {
            "_lead_id": "lead_114",
            "message": "{Hi|Hello} there"
        }
        res_slack = self.executor._interpolate_template(data["message"], data)
        self.assertIn(res_slack, ["Hi there", "Hello there"])
        self.assertNotIn("{", res_slack)

    # =========================================================================
    # Layer 2: Human Paranoia (Zero Leaks, Safe Fallbacks, Typographical Hygiene)
    # =========================================================================

    def test_layer2_never_leaks_raw_variable_tags_when_unresolved(self):
        """Layer 2: Missing variables without explicit fallbacks resolve to safe standard defaults."""
        data = {
            "_lead_id": "lead_115",
            "lead": {}  # Completely empty lead
        }
        tpl = "Hi {{first_name}}, saw your team at {{company}}."
        res = self.executor._interpolate_template(tpl, data)

        self.assertEqual(res, "Hi there, saw your team at your company.")
        self.assertNotIn("{{", res)
        self.assertNotIn("}}", res)

    def test_layer2_cleanly_strips_unknown_custom_variables_without_leaking(self):
        """Layer 2: Unknown custom variables without fallbacks are stripped without leaking brackets."""
        data = {
            "_lead_id": "lead_116",
            "lead": {}
        }
        tpl = "Saw your post about {{unknown_custom_data_point}} recently!"
        res = self.executor._interpolate_template(tpl, data)

        self.assertEqual(res, "Saw your post about recently!")
        self.assertNotIn("{{", res)
        self.assertNotIn("}}", res)

    def test_layer2_typographical_hygiene_eliminates_orphan_punctuation(self):
        """Layer 2: Stripped variables do not leave orphan punctuation or double spacing."""
        data = {
            "_lead_id": "lead_117",
            "lead": {}
        }
        tpl = "Hello {{missing_role}} , hope all is well ."
        res = self.executor._interpolate_template(tpl, data)

        self.assertEqual(res, "Hello, hope all is well.")
        self.assertNotIn(" ,", res)
        self.assertNotIn(" .", res)

    def test_layer2_safe_copy_fallback_prevents_empty_outreach(self):
        """Layer 2: Non-empty template resulting in pure whitespace falls back to safe standard copy."""
        data = {
            "_lead_id": "lead_118",
            "lead": {}
        }
        tpl = "{{only_a_missing_custom_token}}"
        res = self.executor._interpolate_template(tpl, data)

        self.assertEqual(res, "Hi there, reaching out to connect.")
        self.assertTrue(len(res.strip()) > 0)

    def test_layer2_assert_fully_interpolated_catches_all_unrendered_syntax(self):
        """Layer 2: assert_fully_interpolated strictly blocks any unrendered variables or spintax."""
        # Unresolved variable
        with self.assertRaises(UninterpolatedTemplateError):
            assert_fully_interpolated("Hello {{first_name}}, how are you?", lead_id="1", node_id="1")

        # Unclosed variable
        with self.assertRaises(UninterpolatedTemplateError):
            assert_fully_interpolated("Hello {{first_name, how are you?", lead_id="1", node_id="1")

        # Unresolved spintax
        with self.assertRaises(UninterpolatedTemplateError):
            assert_fully_interpolated("Hello {friend|colleague}, welcome!", lead_id="1", node_id="1")

        # Unclosed spintax
        with self.assertRaises(UninterpolatedTemplateError):
            assert_fully_interpolated("Hello {friend|colleague, welcome!", lead_id="1", node_id="1")

        # Unclosed spintax with exclamation marks and punctuation
        with self.assertRaises(UninterpolatedTemplateError):
            assert_fully_interpolated("Hello {Hi!|Hello! there", lead_id="1", node_id="1")

        # Unclosed spintax with apostrophes
        with self.assertRaises(UninterpolatedTemplateError):
            assert_fully_interpolated("Hello {let's chat|quick call there", lead_id="1", node_id="1")

        # Unclosed variable with hyphen
        with self.assertRaises(UninterpolatedTemplateError):
            assert_fully_interpolated("Hello {{custom-field, welcome!", lead_id="1", node_id="1")

        # Clean message passes cleanly without exception
        try:
            assert_fully_interpolated("Hello Alice, welcome to the platform!", lead_id="1", node_id="1")
        except UninterpolatedTemplateError:
            self.fail("assert_fully_interpolated unexpectedly raised error on clean text")

    def test_layer1_unclosed_spintax_with_exclamation_marks(self):
        """Layer 1: Unclosed spintax with exclamation mark resolves cleanly without delimiter leakage."""
        tpl = "Hello {Hi!|Hello! there, welcome aboard."
        res = self.executor._interpolate_template(tpl, {"_lead_id": "lead_unclosed_punc"})
        self.assertNotIn("{", res)
        self.assertNotIn("|", res)
        self.assertIn(res, [
            "Hello Hi! there, welcome aboard.",
            "Hello Hello! there, welcome aboard.",
        ])

    def test_layer1_unclosed_spintax_with_apostrophes_and_heuristic_preserves_sentence(self):
        """Layer 1: Unclosed spintax with apostrophe and sentence continuation preserves trailing words."""
        tpl = "Hey {let's chat|quick call next Tuesday?"
        res = self.executor._interpolate_template(tpl, {"_lead_id": "lead_unclosed_apos"})
        self.assertNotIn("{", res)
        self.assertNotIn("|", res)
        self.assertIn(res, [
            "Hey let's chat next Tuesday?",
            "Hey quick call next Tuesday?",
        ])

    def test_layer1_unclosed_spintax_without_comma_preserves_trailing_words(self):
        """Layer 1: Unclosed spintax without comma does not delete the rest of the sentence."""
        tpl = "Hey {friend|colleague we should connect"
        res = self.executor._interpolate_template(tpl, {"_lead_id": "lead_unclosed_nocomma"})
        self.assertNotIn("{", res)
        self.assertNotIn("|", res)
        self.assertIn(res, [
            "Hey friend we should connect",
            "Hey colleague we should connect",
        ])

    def test_layer0_nested_variables_in_fallback(self):
        """Layer 0: Nested variables in fallback resolve cleanly and do not inflate spintax combinations."""
        tpl = "Hello {{first_name | {{alt_name | there}}}}!"
        combs = calculate_spintax_combinations(tpl)
        self.assertEqual(combs, 1)

        res_alt = self.executor._interpolate_template(tpl, {"_lead_id": "lead_alt", "variables": {"alt_name": "Sarah"}})
        self.assertEqual(res_alt, "Hello Sarah!")

        res_fallback = self.executor._interpolate_template(tpl, {"_lead_id": "lead_alt"})
        self.assertEqual(res_fallback, "Hello there!")

    def test_layer0_orchestrator_interpolate_handles_recursive_variables_and_spintax(self):
        """Layer 0 & 1: Orchestrator interpolate function handles multi-pass expansion and spintax fallbacks."""
        opp = {
            "id": "opp_999",
            "first_name": "Helena",
            "company_name": "Vercel",
            "variables": {
                "intro": "Welcome {{first_name}} at {{company_name}}"
            }
        }
        tpl = "{{intro}}! {Glad to connect|Great meeting you}."
        rendered = interpolate(tpl, opp)

        self.assertIn(rendered, [
            "Welcome Helena at Vercel! Glad to connect.",
            "Welcome Helena at Vercel! Great meeting you."
        ])
        self.assertNotIn("{{", rendered)
        self.assertNotIn("{", rendered)


if __name__ == "__main__":
    unittest.main()
