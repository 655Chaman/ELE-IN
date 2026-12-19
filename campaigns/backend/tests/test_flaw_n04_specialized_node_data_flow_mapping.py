# Flaw N-04 Crucible: Specialized Multichannel Node Data-Flow Desynchronization
# Architecture: Three-Layer Logic Architecture (Paranoia Framework)
# Strict Zero-Emoji Compliance

import unittest
from unittest.mock import MagicMock, patch
from typing import Dict, Any

from campaigns.backend.services.elein_executor import EleInNodeExecutor, Branch
from campaigns.backend.services.displacement_service import (
    resolve_displacement_battlecard_for_execution,
    generate_displacement_battlecard_copy,
    normalize_vendor_name,
)
from campaigns.backend.services.abm_multithreading_service import (
    resolve_abm_context_for_execution,
)
from campaigns.backend.services.calendar_concierge_service import (
    resolve_calendar_slots_for_execution,
)
from campaigns.backend.services.boomerang_revival_service import (
    resolve_boomerang_hook_for_execution,
)


class TestFlawN04SpecializedNodeDataFlowMapping(unittest.TestCase):

    # ══════════════════════════════════════════════════════════════════════════
    # LAYER 0: FOUNDATIONAL DATA FLOW & MAPPING MECHANICS
    # ══════════════════════════════════════════════════════════════════════════

    def test_layer0_competitive_displacement_target_vendor_and_slug_normalization(self):
        """Layer 0: Maps target_vendor ("Salesloft", "Apollo.io", "Outreach") to canonical vendor slug."""
        executor = EleInNodeExecutor(worker=None, supabase=None, workspace_id="ws-default")

        # 1. Explicit target_vendor="Salesloft"
        with patch("campaigns.backend.services.displacement_service.resolve_displacement_battlecard_for_execution") as mock_disp:
            mock_disp.return_value = {
                "window_status": "PEAK_EVALUATION",
                "renewal_days": 60,
                "vulnerability_score": 90,
                "displacement_wedge": "Wedge",
                "displacement_hook": "Hook",
                "competitor_name": "Salesloft",
                "buyout_offer": "",
                "annual_savings": 12000,
                "duplicate_prevented": False,
            }
            res = executor.handle_competitive_displacement({
                "target_company": "Acme Corp",
                "target_vendor": "Salesloft",
                "contract_renewal_days": 60,
            }, None)
            self.assertEqual(res["status"], "success")
            self.assertEqual(res["target_vendor"], "Salesloft")
            # Verify resolve_displacement_battlecard_for_execution received incumbent_vendor="Salesloft"
            mock_disp.assert_called_once()
            call_kwargs = mock_disp.call_args[1]
            self.assertEqual(call_kwargs["incumbent_vendor"], "Salesloft")

        # 2. "All Incumbents" with technographics on lead
        with patch("campaigns.backend.services.displacement_service.resolve_displacement_battlecard_for_execution") as mock_disp2:
            mock_disp2.return_value = {
                "window_status": "URGENT_RENEWAL",
                "renewal_days": 20,
                "vulnerability_score": 88,
                "displacement_wedge": "Wedge",
                "displacement_hook": "Hook",
                "competitor_name": "Outreach",
                "buyout_offer": "",
                "annual_savings": 18000,
                "duplicate_prevented": False,
            }
            res2 = executor.handle_competitive_displacement({
                "target_company": "Beta Corp",
                "target_vendor": "All Incumbents",
                "lead": {"incumbent_vendor": "Outreach"},
                "contract_renewal_days": 20,
            }, None)
            self.assertEqual(res2["status"], "success")
            call_kwargs2 = mock_disp2.call_args[1]
            self.assertEqual(call_kwargs2["incumbent_vendor"], "Outreach")

    def test_layer0_competitive_displacement_min_vulnerability_score_diverts_to_standard_outreach(self):
        """Layer 0: Prospects with vulnerability score below min_vulnerability_score are diverted to Standard Outreach."""
        executor = EleInNodeExecutor(worker=None, supabase=None, workspace_id="ws-default")

        with patch("campaigns.backend.services.displacement_service.resolve_displacement_battlecard_for_execution") as mock_disp:
            # Urgent renewal window (normally "Renewal Imminent"), but vulnerability is only 60
            mock_disp.return_value = {
                "window_status": "URGENT_RENEWAL",
                "renewal_days": 25,
                "vulnerability_score": 60,
                "displacement_wedge": "Wedge",
                "displacement_hook": "Hook",
                "competitor_name": "Apollo.io",
                "buyout_offer": "",
                "annual_savings": 8000,
                "duplicate_prevented": False,
            }
            # Operator set min_vulnerability_score = 80
            res = executor.handle_competitive_displacement({
                "target_company": "Acme Corp",
                "contract_renewal_days": 25,
                "min_vulnerability_score": 80,
            }, None)
            # Diverted to Standard Outreach because 60 < 80
            self.assertEqual(res["branch"], "Standard Outreach")

            # If prospect vulnerability meets threshold (85 >= 80), routes to Renewal Imminent
            mock_disp.return_value["vulnerability_score"] = 85
            res2 = executor.handle_competitive_displacement({
                "target_company": "Acme Corp",
                "contract_renewal_days": 25,
                "min_vulnerability_score": 80,
            }, None)
            self.assertEqual(res2["branch"], "Renewal Imminent")

    def test_layer0_competitive_displacement_include_buyout_credit_suppression(self):
        """Layer 0: When include_buyout_credit is False, buyout_offer is suppressed and stripped from copy."""
        executor = EleInNodeExecutor(worker=None, supabase=None, workspace_id="ws-default")

        res = executor.handle_competitive_displacement({
            "target_company": "NorthStar Logistics",
            "target_contact_name": "Arthur Pendelton",
            "target_vendor": "Apollo.io",
            "contract_renewal_days": 60,
            "seat_count": 10,
            "include_buyout_credit": False,
        }, None)
        self.assertEqual(res["status"], "success")
        self.assertEqual(res["variables"]["buyout_offer"], "")
        self.assertEqual(res["displacement"]["buyout_offer"], "")
        # Copy must not contain contract buyout promises
        body_text = res["variables"]["displacement_wedge"]
        self.assertNotIn("credit your remaining", body_text.lower())
        self.assertNotIn("buyout", body_text.lower())

    def test_layer0_calendar_concierge_duration_and_rep_email_mapping(self):
        """Layer 0: Maps meeting_duration_minutes and assigned_rep_email to execution payload."""
        executor = EleInNodeExecutor(worker=None, supabase=None, workspace_id="ws-default")

        with patch("campaigns.backend.services.calendar_concierge_service.resolve_calendar_slots_for_execution") as mock_cal:
            mock_cal.return_value = {
                "booking_id": "bk-123",
                "confirmation_token": "tok-abc",
                "slots": [{"slot_iso": "2026-11-25T14:00:00Z"}],
                "slots_inline_text": "Thursday at 2pm EST",
                "reply_copy": "Here are slots...",
            }
            res = executor.handle_calendar_concierge({
                "meeting_duration_minutes": 45,
                "assigned_rep_email": "sarah.connor@acme.com",
                "lead": {"first_name": "John", "last_name": "Doe", "email": "john@enterprise.com"},
            }, None)
            self.assertEqual(res["status"], "success")
            self.assertEqual(res["meeting_duration_minutes"], 45)
            self.assertEqual(res["assigned_rep_email"], "sarah.connor@acme.com")
            call_kwargs = mock_cal.call_args[1]
            self.assertEqual(call_kwargs["duration_minutes"], 45)
            self.assertEqual(call_kwargs["rep_email"], "sarah.connor@acme.com")
            self.assertEqual(call_kwargs["rep_name"], "Sarah Connor")

    def test_layer0_calendar_concierge_auto_halt_outbound_flag(self):
        """Layer 0: When auto_halt_outbound is True and meeting booked, sets halt_cadence=True."""
        executor = EleInNodeExecutor(worker=None, supabase=None, workspace_id="ws-default")

        # 1. auto_halt_outbound=True (default) with meeting booked
        with patch("campaigns.backend.services.calendar_concierge_service.resolve_calendar_slots_for_execution") as mock_cal:
            mock_cal.return_value = {
                "booking": {"status": "confirmed"},
                "meeting_booked": True,
                "slots": [],
            }
            res = executor.handle_calendar_concierge({
                "auto_halt_outbound": True,
                "lead": {"first_name": "Jane"},
            }, None)
            self.assertEqual(res["branch"], "Meeting Booked")
            self.assertTrue(res["halt_cadence"])
            self.assertTrue(res["variables"]["calendar_auto_halt"])

        # 2. auto_halt_outbound=False with meeting booked
        with patch("campaigns.backend.services.calendar_concierge_service.resolve_calendar_slots_for_execution") as mock_cal2:
            mock_cal2.return_value = {
                "booking": {"status": "confirmed"},
                "meeting_booked": True,
                "slots": [],
            }
            res2 = executor.handle_calendar_concierge({
                "auto_halt_outbound": False,
                "lead": {"first_name": "Jane"},
            }, None)
            self.assertEqual(res2["branch"], "Meeting Booked")
            self.assertFalse(res2["halt_cadence"])
            self.assertFalse(res2["variables"]["calendar_auto_halt"])

    def test_layer0_like_post_quantity_and_reaction_mapping(self):
        """Layer 0: Maps quantity (1-5) and reaction_type to worker method."""
        mock_worker = MagicMock()
        mock_worker.like_top_3_posts.return_value = {"status": "success", "count": 3}
        mock_worker.react_to_post.return_value = {"status": "success", "action": "react_insightful"}
        mock_worker.like_post.return_value = {"status": "success", "action": "like_post"}

        executor = EleInNodeExecutor(worker=mock_worker, supabase=None, workspace_id="ws-default")

        # Quantity > 1: invokes like_top_3_posts with mapped reaction
        res = executor.handle_like_post({
            "quantity": 3,
            "reaction_type": "Celebrate",
            "skip_promotional": True,
        }, "https://linkedin.com/in/prospect")
        self.assertEqual(res["status"], "success")
        self.assertEqual(res["branch"], Branch.THEN.value)
        self.assertEqual(res["quantity"], 3)
        self.assertTrue(res["skip_promotional"])
        mock_worker.like_top_3_posts.assert_called_once_with(
            "https://linkedin.com/in/prospect", reaction="PRAISE", max_posts=3
        )

        # Quantity = 1 with Insightful reaction
        res2 = executor.handle_like_post({
            "quantity": 1,
            "reaction_type": "Insightful",
        }, "https://linkedin.com/in/prospect")
        self.assertEqual(res2["status"], "success")
        mock_worker.react_to_post.assert_called_once_with(
            "https://linkedin.com/in/prospect", "EMPATHY"
        )

    def test_layer0_abm_committee_touch_target_archetype_and_stagger_mapping(self):
        """Layer 0: Maps target_archetype, stagger_hours, and cross_thread_referencing."""
        executor = EleInNodeExecutor(worker=None, supabase=None, workspace_id="ws-default")

        with patch("campaigns.backend.services.abm_multithreading_service.resolve_abm_context_for_execution") as mock_abm:
            mock_abm.return_value = {
                "role_archetype": "economic_buyer",
                "abm_peer_reference": "Alice (VP Sales)",
                "angle": "Budget Consolidator",
                "subject": "Enterprise Budget",
                "body": "Hi there",
                "collision_deferred": False,
            }
            res = executor.handle_abm_multithread({
                "target_archetype": "Economic Buyer",
                "stagger_hours": 8,
                "cross_thread_referencing": False,
                "company_name": "MegaCorp",
            }, None)
            self.assertEqual(res["branch"], "Economic Buyer")
            self.assertEqual(res["stagger_hours"], 8)
            self.assertFalse(res["cross_thread_referencing"])
            self.assertEqual(res["variables"]["abm_peer_reference"], "")

            call_kwargs = mock_abm.call_args[1]
            self.assertEqual(call_kwargs["target_archetype"], "Economic Buyer")
            self.assertEqual(call_kwargs["staggered_interval_hours"], 8)
            self.assertFalse(call_kwargs["cross_thread_referencing"])

    def test_layer0_champion_job_change_min_score_and_relationship_filter(self):
        """Layer 0: Maps relationship_filter, min_buying_window_score, and anti_pestering_guard."""
        executor = EleInNodeExecutor(worker=None, supabase=None, workspace_id="ws-default")

        with patch("campaigns.backend.services.boomerang_revival_service.resolve_boomerang_hook_for_execution") as mock_boom:
            mock_boom.return_value = {
                "score": 65,
                "hook_message": "Congrats on the new role!",
                "mode": "job_change",
            }

            # 1. min_buying_window_score = 80: Lead score 65 is routed to Unqualified
            res = executor.handle_boomerang_revival({
                "min_buying_window_score": 80,
                "relationship_filter": "Past Customer",
                "anti_pestering_guard": False,
                "lead": {"first_name": "Tom", "days_in_new_role": 30},
            }, None)
            self.assertEqual(res["branch"], "Unqualified")
            self.assertEqual(res["min_buying_window_score"], 80.0)

            call_kwargs = mock_boom.call_args[1]
            self.assertEqual(call_kwargs["relationship_type"], "past_customer")
            self.assertTrue(call_kwargs["force_override"])

            # 2. min_buying_window_score = 50: Lead score 65 qualifies for Peak 90-Day Window (30 days in role)
            res2 = executor.handle_boomerang_revival({
                "min_buying_window_score": 50,
                "relationship_filter": "Former Champion",
                "days_in_new_role": 30,
            }, None)
            self.assertEqual(res2["branch"], "Peak 90-Day Window")

    def test_layer0_omnichannel_cascade_priority_string_parsing(self):
        """Layer 0: Parses comma-delimited cascade_priority ("email,inmail,linkedin") into custom order."""
        executor = EleInNodeExecutor(worker=None, supabase=None, workspace_id="ws-default")

        # Prospect with deliverable email and open profile
        node_data = {
            "cascade_priority": "email,inmail,linkedin",
            "email": "verified.prospect@enterprise.com",
            "inmail_eligible": True,
            "is_connected": True,
        }
        res = executor.handle_retarget_omnichannel(node_data, "https://linkedin.com/in/prospect")
        self.assertEqual(res["status"], "success")
        # Since email was first in cascade_priority, it routes to Email
        self.assertEqual(res["branch"], "Email")

    # ══════════════════════════════════════════════════════════════════════════
    # LAYER 1: ENVIRONMENTAL FAILURE ANALYSIS & RESILIENCE
    # ══════════════════════════════════════════════════════════════════════════

    def test_layer1_like_post_no_posts_fallback_to_profile_view(self):
        """Layer 1: If prospect has no recent posts to like, falls back to profile view without campaign abort."""
        mock_worker = MagicMock()
        mock_worker.like_post.return_value = {"status": "error", "error": "No recent posts found to like"}
        mock_worker.view_profile.return_value = {"status": "success", "action": "view_profile"}

        executor = EleInNodeExecutor(worker=mock_worker, supabase=None, workspace_id="ws-default")
        res = executor.handle_like_post({
            "quantity": 1,
            "reaction_type": "Like",
        }, "https://linkedin.com/in/quiet-prospect")

        self.assertEqual(res["status"], "success")
        self.assertEqual(res["branch"], Branch.THEN.value)
        self.assertTrue(res["fallback"])
        self.assertEqual(res["action"], "like_post_fallback_view")
        mock_worker.view_profile.assert_called_once_with("https://linkedin.com/in/quiet-prospect")

    def test_layer1_displacement_expired_renewal_window_fails_closed(self):
        """Layer 1: When contract renewal window has already passed (<= 0 days), fails closed safely."""
        executor = EleInNodeExecutor(worker=None, supabase=None, workspace_id="ws-default")

        res = executor.handle_competitive_displacement({
            "target_company": "Expired Corp",
            "contract_renewal_days": 0,
        }, None)
        self.assertEqual(res["status"], "renewal_passed")
        self.assertEqual(res["branch"], Branch.FAILED.value)
        self.assertTrue(res["variables"]["renewal_expired"])

    def test_layer1_calendar_concierge_no_available_slots(self):
        """Layer 1: When rep has no available conflict-free slots, routes to Declined / No Slot."""
        executor = EleInNodeExecutor(worker=None, supabase=None, workspace_id="ws-default")

        with patch("campaigns.backend.services.calendar_concierge_service.resolve_calendar_slots_for_execution") as mock_cal:
            mock_cal.return_value = {
                "booking_id": "bk-exhausted",
                "slots": [],
            }
            res = executor.handle_calendar_concierge({
                "assigned_rep_email": "busy.rep@ele-in.com",
            }, None)
            self.assertEqual(res["status"], "success")
            self.assertEqual(res["branch"], "Declined / No Slot")

    # ══════════════════════════════════════════════════════════════════════════
    # LAYER 2: HUMAN PARANOIA & EDGE CASE GUARDS
    # ══════════════════════════════════════════════════════════════════════════

    def test_layer2_formula_injection_defense_across_specialized_nodes(self):
        """Layer 2: Formula injection prefixes (=, +, -, @) are sanitized across all specialized nodes."""
        executor = EleInNodeExecutor(worker=None, supabase=None, workspace_id="ws-default")

        # Formula in target company and contact name
        res = executor.handle_competitive_displacement({
            "target_company": "=cmd|' /C calc'!A0 Acme",
            "target_contact_name": "@Samantha Wu",
            "contract_renewal_days": 45,
            "target_vendor": "Salesloft",
        }, None)
        self.assertEqual(res["status"], "success")
        wedge = res["variables"]["displacement_wedge"]
        self.assertNotIn("=cmd", wedge)
        self.assertNotIn("@Samantha", wedge)

    def test_layer2_numeric_bounds_clamping(self):
        """Layer 2: Impossible or extreme numeric parameters are clamped within safe operational bounds."""
        mock_worker = MagicMock()
        mock_worker.like_top_3_posts.return_value = {"status": "success", "count": 5}
        executor = EleInNodeExecutor(worker=mock_worker, supabase=None, workspace_id="ws-default")

        # 1. Quantity clamped to 5 max
        res_like = executor.handle_like_post({"quantity": 999}, "https://linkedin.com/in/user")
        self.assertEqual(res_like["quantity"], 5)

        # 2. Quantity clamped to 1 min
        res_like_min = executor.handle_like_post({"quantity": -10}, "https://linkedin.com/in/user")
        self.assertEqual(res_like_min["quantity"], 1)

        # 3. Calendar duration clamped to 5 min and 120 max
        with patch("campaigns.backend.services.calendar_concierge_service.resolve_calendar_slots_for_execution") as mock_cal:
            mock_cal.return_value = {"slots": [{"slot_iso": "2026-11-25T14:00:00Z"}]}
            res_cal_max = executor.handle_calendar_concierge({"meeting_duration_minutes": 1000}, None)
            self.assertEqual(res_cal_max["meeting_duration_minutes"], 120)

            res_cal_min = executor.handle_calendar_concierge({"meeting_duration_minutes": 1}, None)
            self.assertEqual(res_cal_min["meeting_duration_minutes"], 5)

        # 4. ABM Stagger hours clamped to 1 min and 48 max
        with patch("campaigns.backend.services.abm_multithreading_service.resolve_abm_context_for_execution") as mock_abm:
            mock_abm.return_value = {"role_archetype": "champion"}
            res_abm_max = executor.handle_abm_multithread({"stagger_hours": 500}, None)
            self.assertEqual(res_abm_max["stagger_hours"], 48)

            res_abm_min = executor.handle_abm_multithread({"stagger_hours": 0}, None)
            self.assertEqual(res_abm_min["stagger_hours"], 1)

        # 5. Boomerang min score clamped to 0 min and 100 max
        with patch("campaigns.backend.services.boomerang_revival_service.resolve_boomerang_hook_for_execution") as mock_boom:
            mock_boom.return_value = {"score": 50, "mode": "job_change"}
            res_boom_max = executor.handle_boomerang_revival({"min_buying_window_score": 9999}, None)
            self.assertEqual(res_boom_max["min_buying_window_score"], 100.0)

            res_boom_min = executor.handle_boomerang_revival({"min_buying_window_score": -50}, None)
            self.assertEqual(res_boom_min["min_buying_window_score"], 0.0)

    def test_layer2_buyout_credit_clause_not_leaked_in_outreach_copy(self):
        """Layer 2: Disabling contract buyout credits guarantees no contractual buyout promise leaks in text."""
        # Test copy generation across all vendor types with include_buyout_credit=False
        for vendor in ("apollo", "outreach", "salesloft", "expandi", "other"):
            copy = generate_displacement_battlecard_copy(
                incumbent_vendor=vendor,
                target_company="Stripe",
                target_contact_name="Patrick",
                target_contact_title="CEO",
                seat_count=20,
                renewal_days=45,
                include_buyout_credit=False,
            )
            self.assertEqual(copy["contract_buyout_offer"], "")
            body_text = copy["body"].lower()
            self.assertNotIn("contract buyout", body_text)
            self.assertNotIn("buyout credits", body_text)
            self.assertNotIn("credit your remaining", body_text)


if __name__ == "__main__":
    unittest.main()
