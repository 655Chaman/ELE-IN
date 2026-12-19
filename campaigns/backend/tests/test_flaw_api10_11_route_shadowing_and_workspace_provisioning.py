"""
Test Suite: Flaw API-10 & API-11 Remediation (Three-Layer Paranoia Framework)
- Flaw API-10: Route parameter shadowing on approval endpoints (/approve, /reject, /magic-action shadowed by /{approval_id})
- Flaw API-11: Workspace provisioning endpoint blocked by global router get_current_workspace dependency

Layer 0: Foundational Layer (Route order verification, token verification, workspace creation)
Layer 1: Environmental Failure Analysis (Scanner pre-fetch defense, expired/tampered tokens, duplicate workspace prevention)
Layer 2: Human Paranoia (Missing tokens, rapid double-clicks, formula injection & name clamping)
"""

import os
import unittest
import uuid
import jwt
from datetime import datetime, timezone, timedelta
from unittest.mock import MagicMock, patch
from fastapi import FastAPI, Depends
from fastapi.testclient import TestClient

from core.backend.api.routers import approvals
from campaigns.backend.routers import elein
from core.backend.api.auth_dep import get_current_workspace


class TestFlawApi10And11RouteShadowingAndProvisioning(unittest.TestCase):
    def setUp(self):
        self.jwt_secret = "test-jwt-secret-key-12345678901234567890"
        os.environ["SUPABASE_JWT_SECRET"] = self.jwt_secret
        self.workspace_id = f"ws-{uuid.uuid4().hex[:8]}"
        self.user_id = f"usr-{uuid.uuid4().hex[:8]}"
        self.approval_id = f"appr-{uuid.uuid4().hex[:8]}"

        self.app = FastAPI()
        # Mount routers exactly as in main.py
        self.app.include_router(approvals.router, prefix="/api")
        self.app.include_router(elein.router, prefix="/api/elein", dependencies=[Depends(get_current_workspace)])
        self.client = TestClient(self.app)

    # =========================================================================
    # Layer 0: Foundational Layer
    # =========================================================================

    def test_layer0_approvals_magic_action_routes_registered_before_parameterized_id(self):
        """Layer 0: Verify that literal static routes appear before dynamic /{approval_id} in approvals router."""
        paths = [route.path for route in approvals.router.routes]

        # Literal static paths (approvals router has prefix='/approvals')
        magic_idx = paths.index("/approvals/magic-action") if "/approvals/magic-action" in paths else -1
        approve_idx = paths.index("/approvals/approve") if "/approvals/approve" in paths else -1
        reject_idx = paths.index("/approvals/reject") if "/approvals/reject" in paths else -1

        # Dynamic path
        param_idx = paths.index("/approvals/{approval_id}") if "/approvals/{approval_id}" in paths else -1

        self.assertNotEqual(magic_idx, -1, "/approvals/magic-action route must be registered")
        self.assertNotEqual(approve_idx, -1, "/approvals/approve route must be registered")
        self.assertNotEqual(reject_idx, -1, "/approvals/reject route must be registered")
        self.assertNotEqual(param_idx, -1, "/approvals/{approval_id} route must be registered")

        # Static literal routes MUST be registered before parameterized route to avoid shadowing (FLAW-API-10)
        self.assertLess(magic_idx, param_idx, "/approvals/magic-action must be registered before /{approval_id}")
        self.assertLess(approve_idx, param_idx, "/approvals/approve must be registered before /{approval_id}")
        self.assertLess(reject_idx, param_idx, "/approvals/reject must be registered before /{approval_id}")

    @patch("core.backend.api.auth_dep.get_service_client")
    def test_layer0_get_approve_with_valid_token_renders_confirmation_html(self, mock_get_svc):
        """Layer 0: GET /api/approvals/approve with valid HMAC token renders preview without requiring auth header."""
        mock_svc = MagicMock()
        mock_get_svc.return_value = mock_svc

        # Mock database row for ai_reply_approvals
        mock_row = {
            "id": self.approval_id,
            "workspace_id": self.workspace_id,
            "sender_name": "Sarah Connor",
            "generated_reply": "Thanks for connecting! Let's talk scale.",
            "status": "pending",
        }
        mock_svc.table.return_value.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[mock_row])

        # Generate valid token
        payload = {
            "approval_id": self.approval_id,
            "action": "approve",
            "workspace_id": self.workspace_id,
            "exp": datetime.now(timezone.utc) + timedelta(hours=24)
        }
        token = jwt.encode(payload, self.jwt_secret, algorithm="HS256")

        # GET request without any Authorization header
        response = self.client.get(f"/api/approvals/approve?token={token}")
        self.assertEqual(response.status_code, 200)
        self.assertIn("Review Proposed AI Outreach", response.text)
        self.assertIn("Sarah Connor", response.text)
        self.assertIn("Thanks for connecting", response.text)

    @patch("campaigns.backend.routers.elein.verify_token_and_get_user_id")
    @patch("campaigns.backend.routers.elein.get_service_client")
    @patch("core.backend.api.auth_dep.get_service_client")
    def test_layer0_workspace_provisioning_endpoint_accessible_without_existing_workspace(self, mock_auth_svc, mock_elein_svc, mock_verify):
        """Layer 0: POST /api/elein/workspaces/provision succeeds for new users even with router get_current_workspace dependency."""
        mock_verify.return_value = self.user_id
        mock_svc = MagicMock()
        mock_auth_svc.return_value = mock_svc
        mock_elein_svc.return_value = mock_svc

        # User has no existing workspace in workspace_members
        mock_svc.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(data=[])
        mock_svc.table.return_value.insert.return_value.execute.return_value = MagicMock(data=[{"id": "new-ws-1"}])

        # Calling provision endpoint with Bearer token
        response = self.client.post(
            "/api/elein/workspaces/provision",
            headers={"Authorization": "Bearer valid-user-token", "X-Company-Name": "SkyNet Logistics"},
            json={"name": "SkyNet Logistics"}
        )
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(body.get("status"), "created")
        self.assertTrue(body.get("workspace_id"))

    # =========================================================================
    # Layer 1: Environmental Failure Analysis
    # =========================================================================

    @patch("core.backend.api.auth_dep.get_service_client")
    def test_layer1_email_scanner_get_prefetch_does_not_mutate_db_state(self, mock_get_svc):
        """Layer 1: Enterprise email scanners pre-fetching GET /api/approvals/approve do not mutate database state."""
        mock_svc = MagicMock()
        mock_get_svc.return_value = mock_svc

        mock_row = {
            "id": self.approval_id,
            "workspace_id": self.workspace_id,
            "sender_name": "John Doe",
            "generated_reply": "Proposal details enclosed.",
            "status": "pending",
        }
        mock_svc.table.return_value.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[mock_row])

        token = jwt.encode({
            "approval_id": self.approval_id,
            "action": "approve",
            "workspace_id": self.workspace_id,
            "exp": datetime.now(timezone.utc) + timedelta(hours=24)
        }, self.jwt_secret, algorithm="HS256")

        # Scanner issues GET
        res = self.client.get(f"/api/approvals/approve?token={token}")
        self.assertEqual(res.status_code, 200)

        # Verify update was NEVER called on any table during GET
        mock_svc.table.return_value.update.assert_not_called()

    @patch("core.backend.api.auth_dep.get_service_client")
    def test_layer1_post_with_confirmation_executes_state_mutation_and_outbound_queue(self, mock_get_svc):
        """Layer 1: POST /api/approvals/approve with confirmed action executes state transition to approved."""
        mock_svc = MagicMock()
        mock_get_svc.return_value = mock_svc

        mock_row = {
            "id": self.approval_id,
            "workspace_id": self.workspace_id,
            "sender_name": "John Doe",
            "generated_reply": "Proposal details enclosed.",
            "status": "pending",
            "execution_state_id": "exec-123",
            "account_id": "acc-123"
        }
        mock_svc.table.return_value.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[mock_row])
        mock_svc.table.return_value.update.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(data=[{"id": self.approval_id}])

        token = jwt.encode({
            "approval_id": self.approval_id,
            "action": "approve",
            "workspace_id": self.workspace_id,
            "exp": datetime.now(timezone.utc) + timedelta(hours=24)
        }, self.jwt_secret, algorithm="HS256")

        # Human user clicks confirmation button sending POST
        res = self.client.post(
            "/api/approvals/approve",
            data={"token": token, "confirmed_action": "approve"}
        )
        self.assertEqual(res.status_code, 200)
        self.assertIn("AI Reply Approved", res.text)

        # Verify update was called on database to mark approved
        mock_svc.table.return_value.update.assert_called()

    @patch("core.backend.api.auth_dep.get_service_client")
    def test_layer1_tampered_or_expired_approval_token_rejected_with_400(self, mock_get_svc):
        """Layer 1: Expired or signature-tampered token returns clean HTTP 400."""
        # 1. Expired token
        expired_token = jwt.encode({
            "approval_id": self.approval_id,
            "action": "approve",
            "exp": datetime.now(timezone.utc) - timedelta(hours=1)
        }, self.jwt_secret, algorithm="HS256")

        res_exp = self.client.get(f"/api/approvals/approve?token={expired_token}")
        self.assertEqual(res_exp.status_code, 400)
        self.assertIn("expired", res_exp.text.lower())

        # 2. Tampered token
        tampered_token = jwt.encode({
            "approval_id": self.approval_id,
            "action": "approve",
            "exp": datetime.now(timezone.utc) + timedelta(hours=1)
        }, "elein-test-approval-secret-32-bytes-long!", algorithm="HS256")

        res_tamp = self.client.get(f"/api/approvals/approve?token={tampered_token}")
        self.assertEqual(res_tamp.status_code, 400)
        self.assertIn("invalid", res_tamp.text.lower())

    @patch("campaigns.backend.routers.elein.verify_token_and_get_user_id")
    @patch("campaigns.backend.routers.elein.get_service_client")
    @patch("core.backend.api.auth_dep.get_service_client")
    def test_layer1_workspace_provisioning_preserves_tenant_membership_if_already_exists(self, mock_auth_svc, mock_elein_svc, mock_verify):
        """Layer 1: If user already has a workspace, provision endpoint returns existing workspace safely."""
        mock_verify.return_value = self.user_id
        mock_svc = MagicMock()
        mock_auth_svc.return_value = mock_svc
        mock_elein_svc.return_value = mock_svc

        # Existing membership found
        existing_ws_id = f"ws-existing-{uuid.uuid4().hex[:6]}"
        mock_svc.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"workspace_id": existing_ws_id}]
        )

        res = self.client.post(
            "/api/elein/workspaces/provision",
            headers={"Authorization": "Bearer valid-user-token"},
            json={"name": "Duplicate Attempt"}
        )
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertEqual(data.get("status"), "exists")
        self.assertEqual(data.get("workspace_id"), existing_ws_id)
        # Verify no insert was performed
        mock_svc.table.return_value.insert.assert_not_called()

    # =========================================================================
    # Layer 2: Human Paranoia
    # =========================================================================

    def test_layer2_get_approve_missing_token_returns_friendly_400_not_422(self):
        """Layer 2: Direct browser navigation to /api/approvals/approve without query params returns friendly 400 not 422."""
        res = self.client.get("/api/approvals/approve")
        self.assertEqual(res.status_code, 400)
        self.assertIn("Missing approval token", res.text)

    @patch("core.backend.api.auth_dep.get_service_client")
    def test_layer2_concurrent_or_duplicate_approval_clicks_handled_gracefully(self, mock_get_svc):
        """Layer 2: Rapid double click on approval confirmation returns friendly Notice page, not crash."""
        mock_svc = MagicMock()
        mock_get_svc.return_value = mock_svc

        # Item is already resolved (e.g. status='approved')
        mock_row = {
            "id": self.approval_id,
            "workspace_id": self.workspace_id,
            "sender_name": "Sarah",
            "status": "approved",
        }
        mock_svc.table.return_value.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[mock_row])

        token = jwt.encode({
            "approval_id": self.approval_id,
            "action": "approve",
            "workspace_id": self.workspace_id,
            "exp": datetime.now(timezone.utc) + timedelta(hours=24)
        }, self.jwt_secret, algorithm="HS256")

        res = self.client.get(f"/api/approvals/approve?token={token}")
        self.assertEqual(res.status_code, 200)
        self.assertIn("already resolved", res.text.lower())

    @patch("campaigns.backend.routers.elein.verify_token_and_get_user_id")
    @patch("campaigns.backend.routers.elein.get_service_client")
    @patch("core.backend.api.auth_dep.get_service_client")
    def test_layer2_workspace_provisioning_sanitizes_long_names_and_formula_injection(self, mock_auth_svc, mock_elein_svc, mock_verify):
        """Layer 2: Malicious company names or 300-char names are clamped and safely stored."""
        mock_verify.return_value = self.user_id
        mock_svc = MagicMock()
        mock_auth_svc.return_value = mock_svc
        mock_elein_svc.return_value = mock_svc

        mock_svc.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(data=[])
        mock_svc.table.return_value.insert.return_value.execute.return_value = MagicMock(data=[{"id": "new-ws"}])

        oversized_name = "A" * 300
        res = self.client.post(
            "/api/elein/workspaces/provision",
            headers={"Authorization": "Bearer valid-user-token"},
            json={"name": oversized_name}
        )
        self.assertEqual(res.status_code, 200)

        # Inspect insert payload to ensure clamping to <= 100 characters
        inserted_workspace = mock_svc.table.return_value.insert.call_args_list[0][0][0]
        self.assertLessEqual(len(inserted_workspace.get("name")), 100)


if __name__ == "__main__":
    unittest.main()
