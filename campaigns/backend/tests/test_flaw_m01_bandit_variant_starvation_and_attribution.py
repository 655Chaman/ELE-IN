import os
import unittest
from unittest.mock import MagicMock, patch

from campaigns.backend.services.bandit_service import (
    _IN_MEMORY_EXPERIMENTS,
    _IN_MEMORY_VARIANTS,
    _LEAD_ARM_LOCKS,
    DEFAULT_SEED_VARIANTS,
    add_custom_variant,
    archive_variant,
    beta_sample,
    calculate_beta_credible_interval,
    compute_monte_carlo_win_probabilities,
    get_or_create_experiment,
    mutate_self_healing_variant,
    record_variant_feedback,
    resolve_bandit_arm_for_execution,
    select_variant_thompson_sampling,
)
from campaigns.backend.services.dag_validator import validate_campaign_dag
from campaigns.backend.services.elein_orchestrator import EleInOrchestrator


class TestFlawM01BanditVariantStarvationAndAttribution(unittest.TestCase):
    """
    Sovereign Paranoia Framework Crucible:
    Target Issue #13 (Flaw M-01): Multi-Armed Bandit Copy Variant Starvation & Thompson Sampling Epsilon Decay Bias.
    Validates Layer 0 (Foundational), Layer 1 (Environmental Failure Analysis), and Layer 2 (Human Paranoia).
    Strict zero-emoji enforcement across all code, tests, and assertions.
    """

    def setUp(self):
        _IN_MEMORY_EXPERIMENTS.clear()
        _IN_MEMORY_VARIANTS.clear()
        _LEAD_ARM_LOCKS.clear()
        os.environ["TEST_MODE"] = "true"

    # -------------------------------------------------------------------------
    # LAYER 0: THE FOUNDATIONAL LAYER
    # -------------------------------------------------------------------------
    def test_layer0_cold_start_uninformed_variant_guaranteed_exploration(self):
        """
        Layer 0: When an established variant has high impressions and a new variant with 0 impressions
        is added, the new variant is guaranteed immediate exploration, preventing cold-start starvation.
        """
        ws_id = "ws-m01-coldstart"
        exp_data = get_or_create_experiment(ws_id)
        exp_id = exp_data["experiment"]["id"]

        # Variant A is heavily established
        var_a = {
            "id": "var-established-a",
            "experiment_id": exp_id,
            "workspace_id": ws_id,
            "name": "Established Champion",
            "template_text": "Hi {{first_name}}, check out our benchmark.",
            "alpha_param": 40.0,
            "beta_param": 10.0,
            "impressions": 50,
            "positive_replies": 35,
            "objections": 5,
            "unsubscribes": 0,
            "status": "active",
            "generation": 1,
        }
        # Variant B is brand new with zero observations
        var_b = {
            "id": "var-new-challenger-b",
            "experiment_id": exp_id,
            "workspace_id": ws_id,
            "name": "Brand New Challenger",
            "template_text": "Hi {{first_name}}, quick question on outbound.",
            "alpha_param": 2.0,
            "beta_param": 2.0,
            "impressions": 0,
            "positive_replies": 0,
            "objections": 0,
            "unsubscribes": 0,
            "status": "active",
            "generation": 1,
        }
        _IN_MEMORY_VARIANTS[exp_id] = [var_a, var_b]

        # Draw 10 consecutive selections; the brand new variant B must be chosen on the first draw
        first_draw = select_variant_thompson_sampling(workspace_id=ws_id)
        self.assertEqual(first_draw["status"], "success")
        self.assertEqual(first_draw["selected_variant_id"], "var-new-challenger-b")
        self.assertEqual(first_draw["under_explored_count"], 1)

    def test_layer0_adaptive_epsilon_decay_schedule(self):
        """
        Layer 0: Exploration rate adaptive_epsilon smoothly decays as active variants accumulate
        observations towards MIN_BURNIN_OBSERVATIONS = 30, and respects the 10% floor once matured.
        """
        ws_id = "ws-m01-decay"
        exp_data = get_or_create_experiment(ws_id)
        exp_id = exp_data["experiment"]["id"]

        # 3 arms with varying impression counts
        arms = [
            {
                "id": "arm-1",
                "experiment_id": exp_id,
                "workspace_id": ws_id,
                "name": "Arm 1",
                "template_text": "Text 1",
                "alpha_param": 2.0,
                "beta_param": 2.0,
                "impressions": 0,
                "status": "active",
            },
            {
                "id": "arm-2",
                "experiment_id": exp_id,
                "workspace_id": ws_id,
                "name": "Arm 2",
                "template_text": "Text 2",
                "alpha_param": 2.0,
                "beta_param": 2.0,
                "impressions": 10,
                "status": "active",
            },
            {
                "id": "arm-3",
                "experiment_id": exp_id,
                "workspace_id": ws_id,
                "name": "Arm 3",
                "template_text": "Text 3",
                "alpha_param": 2.0,
                "beta_param": 2.0,
                "impressions": 20,
                "status": "active",
            },
        ]
        _IN_MEMORY_VARIANTS[exp_id] = arms

        res_cold = select_variant_thompson_sampling(workspace_id=ws_id, min_burnin=30)
        # Total required = 3 * 30 = 90. Progress = 0 + 10 + 20 + (prior obs 2+2+2) = 36. Deficit = 54/90 = 0.60
        self.assertGreaterEqual(res_cold["exploration_rate"], 0.40)
        self.assertLessEqual(res_cold["exploration_rate"], 0.80)

        # Now mature all arms to 30 impressions
        for a in arms:
            a["impressions"] = 35
        res_mature = select_variant_thompson_sampling(workspace_id=ws_id, min_burnin=30)
        self.assertEqual(res_mature["exploration_rate"], 0.10)
        self.assertEqual(res_mature["under_explored_count"], 0)

    def test_layer0_inline_node_variants_pool_synchronization(self):
        """
        Layer 0: Inline variants configured on a campaign sequence node are synchronized directly
        into the Thompson Sampling execution pool instead of falling back to default seed arms.
        """
        inline_arms = [
            {
                "id": "inline-exec-1",
                "name": "Fintech Cost Reduction Angle",
                "template_text": "Hi {{first_name}}, we reduced payment rails costs for {{company}}'s peers by 31%.",
                "subject": "Cost reduction for {{company}}",
                "alpha_param": 30.0,
                "beta_param": 2.0,
            },
            {
                "id": "inline-exec-2",
                "name": "General Inefficiency Angle",
                "template_text": "Hi {{first_name}}, following up on outbound.",
                "subject": "Quick question",
                "alpha_param": 1.0,
                "beta_param": 40.0,
            },
        ]

        resolved = resolve_bandit_arm_for_execution(
            workspace_id="ws-m01-inline",
            campaign_id="camp-fintech",
            node_id="node-email-1",
            lead_id="lead-fintech-101",
            inline_variants=inline_arms,
            sticky=False,
        )

        self.assertEqual(resolved["status"], "success")
        self.assertEqual(resolved["selected_variant_id"], "inline-exec-1")
        self.assertIn("Fintech Cost Reduction", resolved["arm_name"])
        self.assertIn("payment rails costs", resolved["template_text"])

    def test_layer0_single_variant_deterministic_bypass(self):
        """
        Layer 0: A bandit node configured with only 1 variant routes deterministically
        with 1.0 probability without sampling overhead or crashing.
        """
        single_variant = [
            {
                "id": "only-arm-1",
                "name": "Solo Angle",
                "template_text": "Hi {{first_name}}, our solitary pitch.",
                "alpha_param": 5.0,
                "beta_param": 5.0,
            }
        ]
        res = select_variant_thompson_sampling(
            workspace_id="ws-m01-single",
            variants_pool=single_variant,
        )
        self.assertEqual(res["status"], "success")
        self.assertTrue(res.get("is_single_variant"))
        self.assertEqual(res["selected_variant_id"], "only-arm-1")
        self.assertEqual(res["all_arms"][0]["win_probability"], 1.0)
        self.assertIn("requires at least 2 active variants", res["note"])

    def test_layer0_closed_loop_reply_attribution_in_advance_on_reply(self):
        """
        Layer 0: When an inbound reply is processed by the orchestrator advance_on_reply,
        it extracts _last_bandit_variant_id from state variables and updates the variant's
        Beta parameters via record_variant_feedback.
        """
        ws_id = "ws-m01-closed-loop"
        exp_data = get_or_create_experiment(ws_id)
        exp_id = exp_data["experiment"]["id"]

        test_variant = {
            "id": "var-attributed-target",
            "experiment_id": exp_id,
            "workspace_id": ws_id,
            "name": "Target Attribution Arm",
            "template_text": "Hi {{first_name}}, would love to book a demo.",
            "alpha_param": 3.0,
            "beta_param": 10.0,
            "impressions": 15,
            "positive_replies": 2,
            "objections": 1,
            "unsubscribes": 0,
            "status": "active",
        }
        _IN_MEMORY_VARIANTS[exp_id] = [test_variant]

        mock_supabase = MagicMock()
        mock_supabase.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = []
        mock_supabase.table.return_value.update.return_value.eq.return_value.execute.return_value.data = [{"id": "st-1"}]

        orchestrator = EleInOrchestrator(supabase=mock_supabase)

        state = {
            "id": "st-101",
            "workspace_id": ws_id,
            "current_node_id": "node_send_email",
            "variables": {
                "_last_bandit_variant_id": "var-attributed-target",
                "lead_email": "prospect@acme.corp",
            },
        }

        # Prospect replies positively
        adv_res = orchestrator.advance_on_reply(
            state=state,
            reply_text="Yes, let's schedule a demo on Tuesday at 10am.",
            channel="email",
            metadata={"intent": "meeting_booked", "sentiment": "positive"},
            workspace_id=ws_id,
            lead_id="lead-888",
        )

        self.assertEqual(adv_res["status"], "completed")
        self.assertEqual(adv_res["variables"]["_last_bandit_feedback"], "meeting_booked")

        # Verify that var-attributed-target had its alpha incremented
        updated_arm = next(v for v in _IN_MEMORY_VARIANTS[exp_id] if v["id"] == "var-attributed-target")
        self.assertGreater(updated_arm["alpha_param"], 3.0)
        self.assertGreater(updated_arm["positive_replies"], 2)

    # -------------------------------------------------------------------------
    # LAYER 1: ENVIRONMENTAL FAILURE ANALYSIS
    # -------------------------------------------------------------------------
    def test_layer1_archive_variant_tombstone_prevents_new_dispatches(self):
        """
        Layer 1: When an arm is soft-archived (tombstoned), it is immediately removed
        from the active selection pool for new prospect outreach dispatches.
        """
        ws_id = "ws-m01-archive"
        exp_data = get_or_create_experiment(ws_id)
        exp_id = exp_data["experiment"]["id"]

        arm_a = {
            "id": "arm-keep-active",
            "experiment_id": exp_id,
            "workspace_id": ws_id,
            "name": "Keep Active",
            "template_text": "Active template.",
            "alpha_param": 10.0,
            "beta_param": 10.0,
            "status": "active",
        }
        arm_b = {
            "id": "arm-to-archive",
            "experiment_id": exp_id,
            "workspace_id": ws_id,
            "name": "To Archive",
            "template_text": "Archive template.",
            "alpha_param": 2.0,
            "beta_param": 20.0,
            "status": "active",
        }
        _IN_MEMORY_VARIANTS[exp_id] = [arm_a, arm_b]

        # Archive arm_b
        arch_res = archive_variant(variant_id="arm-to-archive", workspace_id=ws_id)
        self.assertEqual(arch_res["status"], "success")
        self.assertEqual(arch_res["arm_status"], "retired")

        # Now select variant 20 times; arm-to-archive must never be selected
        for _ in range(20):
            sel = select_variant_thompson_sampling(workspace_id=ws_id)
            self.assertEqual(sel["selected_variant_id"], "arm-keep-active")

    def test_layer1_delayed_reply_attribution_to_archived_variant_preserves_tombstone(self):
        """
        Layer 1: A late-arriving reply for an outreach touch sent before the variant was archived
        correctly updates the variant's conversion and Beta parameters without flipping its status back to active.
        """
        ws_id = "ws-m01-tombstone-fb"
        exp_data = get_or_create_experiment(ws_id)
        exp_id = exp_data["experiment"]["id"]

        arm = {
            "id": "arm-tombstone-late",
            "experiment_id": exp_id,
            "workspace_id": ws_id,
            "name": "Tombstoned Arm",
            "template_text": "Old pitch.",
            "alpha_param": 5.0,
            "beta_param": 15.0,
            "positive_replies": 3,
            "impressions": 20,
            "status": "archived",
        }
        _IN_MEMORY_VARIANTS[exp_id] = [arm]

        fb = record_variant_feedback(
            variant_id="arm-tombstone-late",
            outcome="positive_reply",
            workspace_id=ws_id,
        )
        self.assertEqual(fb["status"], "success")
        self.assertEqual(fb["arm_status"], "archived")
        self.assertGreater(fb["alpha_param"], 5.0)

        # Status must still be archived in memory
        self.assertEqual(arm["status"], "archived")
        self.assertEqual(arm["positive_replies"], 4)

    def test_layer1_cannot_archive_sole_active_variant(self):
        """
        Layer 1: Archiving the only active variant in an experiment is rejected with ValueError,
        guaranteeing the experiment maintains at least one active variant.
        """
        ws_id = "ws-m01-sole-arm"
        exp_data = get_or_create_experiment(ws_id)
        exp_id = exp_data["experiment"]["id"]

        sole_arm = {
            "id": "arm-only-one-left",
            "experiment_id": exp_id,
            "workspace_id": ws_id,
            "name": "Only Arm Left",
            "template_text": "Lone template.",
            "status": "active",
        }
        _IN_MEMORY_VARIANTS[exp_id] = [sole_arm]

        with self.assertRaises(ValueError) as ctx:
            archive_variant(variant_id="arm-only-one-left", workspace_id=ws_id)
        self.assertIn("At least one active variant must be retained", str(ctx.exception))

    def test_layer1_cross_workspace_idor_on_archive_variant(self):
        """
        Layer 1: An operator in tenant Alpha attempting to archive a variant belonging to tenant Beta
        is strictly blocked with PermissionError.
        """
        ws_alpha = "ws-m01-alpha"
        ws_beta = "ws-m01-beta"

        created = add_custom_variant(
            workspace_id=ws_beta,
            name="Beta Proprietary Angle",
            template_text="Hi {{first_name}}, confidential beta angle.",
        )
        beta_var_id = created["variant"]["id"]

        with self.assertRaises(PermissionError):
            archive_variant(variant_id=beta_var_id, workspace_id=ws_alpha)

    def test_layer1_sticky_lead_to_arm_idempotency_prevents_flip(self):
        """
        Layer 1: Multiple execution retries for the same lead and node return sticky_hit=True,
        maintaining exact variant choice and preventing duplicate impression counts.
        """
        ws_id = "ws-m01-sticky-test"
        res1 = resolve_bandit_arm_for_execution(
            workspace_id=ws_id,
            campaign_id="camp-sticky",
            node_id="node-msg-1",
            lead_id="lead-unique-42",
            sticky=True,
        )
        self.assertFalse(res1["sticky_hit"])
        chosen_id = res1["selected_variant_id"]

        # Call again 3 times for the same lead and node
        for _ in range(3):
            res_retry = resolve_bandit_arm_for_execution(
                workspace_id=ws_id,
                campaign_id="camp-sticky",
                node_id="node-msg-1",
                lead_id="lead-unique-42",
                sticky=True,
            )
            self.assertTrue(res_retry["sticky_hit"])
            self.assertEqual(res_retry["selected_variant_id"], chosen_id)

    # -------------------------------------------------------------------------
    # LAYER 2: HUMAN PARANOIA (THE HUMAN ERROR ELEMENT)
    # -------------------------------------------------------------------------
    def test_layer2_dag_validator_flags_single_variant_bandit_misconfiguration(self):
        """
        Layer 2: When an operator configures use_bandit: True on a node but provides only 1 variant,
        validate_campaign_dag detects the human error and outputs an actionable warning.
        """
        nodes = [
            {
                "id": "node-bandit-misconfigured",
                "type": "send_message",
                "data": {
                    "use_bandit": True,
                    "bandit_variants": [
                        {
                            "id": "only-variant-1",
                            "name": "Solo Hook",
                            "template_text": "Hi {{first_name}}, checking in.",
                            "status": "active",
                        }
                    ],
                },
            }
        ]
        val_res = validate_campaign_dag(nodes=nodes, edges=[])
        self.assertIn("bandit_warnings", val_res)
        self.assertEqual(len(val_res["bandit_warnings"]), 1)
        warning = val_res["bandit_warnings"][0]
        self.assertEqual(warning["node_id"], "node-bandit-misconfigured")
        self.assertIn("requires at least 2 active variants", warning["warning"])

    def test_layer2_dag_validator_flags_duplicate_copy_variants(self):
        """
        Layer 2: When an operator creates multiple bandit variants with identical templates,
        validate_campaign_dag warns about redundant copy angles.
        """
        identical_text = "Hi {{first_name}}, saw your team is hiring reps."
        nodes = [
            {
                "id": "node-dup-bandit",
                "type": "send_email",
                "data": {
                    "use_bandit": True,
                    "bandit_variants": [
                        {
                            "id": "var-dup-1",
                            "name": "Angle One",
                            "template_text": identical_text,
                            "status": "active",
                        },
                        {
                            "id": "var-dup-2",
                            "name": "Angle Two",
                            "template_text": identical_text,
                            "status": "active",
                        },
                    ],
                },
            }
        ]
        val_res = validate_campaign_dag(nodes=nodes, edges=[])
        warnings = val_res.get("bandit_warnings", [])
        self.assertTrue(any("duplicate copy variants" in w["warning"] for w in warnings))

    def test_layer2_custom_variant_formula_injection_sanitization(self):
        """
        Layer 2: Malicious spreadsheet formula injection prefixes in custom variant names
        and templates (=, +, -, @) are sanitized before insertion into the bandit pool.
        """
        res = add_custom_variant(
            workspace_id="ws-m01-sanitize",
            name="=CMD|' /C calc'!A0 Exploit Variant",
            template_text="+@SUM(1+1) Hi {{first_name}}, review our teardown.",
        )
        self.assertEqual(res["status"], "success")
        variant = res["variant"]
        self.assertFalse(variant["name"].startswith("="))
        self.assertFalse(variant["template_text"].startswith(("+", "@")))

    def test_layer2_credible_intervals_bounded_and_non_zero_width(self):
        """
        Layer 2: Bayesian credible intervals must be strictly clamped in [0.0, 1.0],
        maintain lower <= mean <= upper, and provide wide intervals reflecting true uncertainty
        when sample counts are low.
        """
        # Low observations (cold arm)
        lower_cold, upper_cold = calculate_beta_credible_interval(alpha=2.0, beta=2.0, confidence=0.95)
        self.assertGreaterEqual(lower_cold, 0.0)
        self.assertLessEqual(upper_cold, 1.0)
        self.assertLess(lower_cold, 0.50)
        self.assertGreater(upper_cold, 0.50)
        # Interval width should be substantial (> 0.20)
        self.assertGreater(upper_cold - lower_cold, 0.20)

        # High observations (mature arm)
        lower_mature, upper_mature = calculate_beta_credible_interval(alpha=400.0, beta=600.0, confidence=0.95)
        mean_mature = 400.0 / 1000.0  # 0.40
        self.assertLessEqual(lower_mature, mean_mature)
        self.assertGreaterEqual(upper_mature, mean_mature)
        # Narrow interval (< 0.08)
        self.assertLess(upper_mature - lower_mature, 0.08)

    def test_layer0_monte_carlo_win_probabilities_clamped_and_ranked(self):
        """
        Layer 0: compute_monte_carlo_win_probabilities bounds draw count in [50, 5000]
        and assigns higher win probability to variants with superior conversion posteriors.
        """
        variants = [
            {"id": "var-winner", "alpha_param": 45.0, "beta_param": 5.0},  # 90% CVR
            {"id": "var-mediocre", "alpha_param": 10.0, "beta_param": 40.0}, # 20% CVR
            {"id": "var-poor", "alpha_param": 2.0, "beta_param": 48.0},    # 4% CVR
        ]
        probs = compute_monte_carlo_win_probabilities(variants, num_draws=300)
        self.assertEqual(len(probs), 3)
        self.assertGreater(probs["var-winner"], 0.90)
        self.assertLess(probs["var-mediocre"], 0.10)
        self.assertLess(probs["var-poor"], 0.05)

    def test_layer1_archive_variant_endpoint_via_test_client(self):
        """
        Layer 1: Archive variant endpoint verifies workspace isolation and returns HTTP 400
        when attempting to archive the sole active variant.
        """
        from unittest.mock import patch
        from fastapi.testclient import TestClient
        from fastapi import FastAPI
        from campaigns.backend.routers.bandit_router import router
        from core.backend.api.auth_dep import get_current_workspace, get_current_user_id, get_service_client

        app = FastAPI()
        app.include_router(router)
        ws_id = "ws-test-bandit"
        app.dependency_overrides[get_current_workspace] = lambda: ws_id
        app.dependency_overrides[get_current_user_id] = lambda: "user-test-bandit"
        app.dependency_overrides[get_service_client] = lambda: None
        with patch("core.backend.api.auth_dep.get_workspace_role", return_value="owner"):
            client = TestClient(app)

            exp_data = get_or_create_experiment(ws_id)
            exp_id = exp_data["experiment"]["id"]

            arm1 = {
                "id": "ep-arm-1",
                "experiment_id": exp_id,
                "workspace_id": ws_id,
                "name": "Arm 1",
                "template_text": "Text 1",
                "status": "active",
            }
            arm2 = {
                "id": "ep-arm-2",
                "experiment_id": exp_id,
                "workspace_id": ws_id,
                "name": "Arm 2",
                "template_text": "Text 2",
                "status": "active",
            }
            _IN_MEMORY_VARIANTS[exp_id] = [arm1, arm2]

            # Archive arm 1
            res = client.post("/bandit/variants/ep-arm-1/archive")
            self.assertEqual(res.status_code, 200)
            self.assertEqual(res.json()["arm_status"], "retired")

            # Now attempting to archive arm 2 (now the sole active variant) must return 400
            res_fail = client.post("/bandit/variants/ep-arm-2/archive")
            self.assertEqual(res_fail.status_code, 400)
            self.assertIn("At least one active variant must be retained", res_fail.json()["detail"])


if __name__ == "__main__":
    unittest.main()
