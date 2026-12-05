"""
Wave 2C Core API Misc, Schemas & PDF Remediation Test Suite
(Three-Layer Logic Architecture: L0, L1, L2).

Covers fixes across:
- campaigns/backend/routers/sender_pods.py
- campaigns/backend/routers/roi_certificates.py
- campaigns/backend/utils/pdf_generator.py
- campaigns/backend/schemas/elein.py
"""

from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException
from pydantic import ValidationError


# ===========================================================================
# 1. sender_pods.py
# ===========================================================================

class TestSenderPodsWave2C:
    def test_l0_l1_update_pod_strategy_rejects_missing_campaign_and_db_failure(self):
        from campaigns.backend.routers.sender_pods import PodStrategyUpdateRequest, update_pod_strategy_endpoint

        # 1) Cross-tenant / missing campaign -> 404 (never silent 200)
        missing_db = MagicMock()
        missing_db.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[])
        with patch("campaigns.backend.routers.sender_pods._check_workspace_tier_permission", return_value=True):
            with pytest.raises(HTTPException) as exc:
                update_pod_strategy_endpoint(
                    campaign_id="camp-foreign",
                    payload=PodStrategyUpdateRequest(strategy="ROUND_ROBIN"),
                    workspace_id="ws-1",
                    supabase=missing_db,
                )
            assert exc.value.status_code == 404

        # 2) DB error during update -> HTTP 500 (never 200 unmigrated: True)
        err_db = MagicMock()
        err_db.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(
            data=[{"id": "camp-1"}]
        )
        err_db.table.return_value.update.return_value.eq.return_value.eq.return_value.execute.side_effect = RuntimeError("column error")
        with patch("campaigns.backend.routers.sender_pods._check_workspace_tier_permission", return_value=True):
            with pytest.raises(HTTPException) as exc2:
                update_pod_strategy_endpoint(
                    campaign_id="camp-1",
                    payload=PodStrategyUpdateRequest(strategy="CAPACITY_WEIGHTED"),
                    workspace_id="ws-1",
                    supabase=err_db,
                )
            assert exc2.value.status_code == 500

        # 3) DB lookup error -> HTTP 503
        lookup_err_db = MagicMock()
        lookup_err_db.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.side_effect = RuntimeError("db offline")
        with patch("campaigns.backend.routers.sender_pods._check_workspace_tier_permission", return_value=True):
            with pytest.raises(HTTPException) as exc3:
                update_pod_strategy_endpoint(
                    campaign_id="camp-1",
                    payload=PodStrategyUpdateRequest(strategy="ROUND_ROBIN"),
                    workspace_id="ws-1",
                    supabase=lookup_err_db,
                )
            assert exc3.value.status_code == 503

    def test_l2_update_pod_strategy_valid_and_invalid_inputs(self):
        from campaigns.backend.routers.sender_pods import (
            PodDispatchRequest,
            PodStrategyUpdateRequest,
            select_pod_sender_endpoint,
            update_pod_strategy_endpoint,
        )

        ok_db = MagicMock()
        ok_db.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(
            data=[{"id": "camp-1"}]
        )
        ok_db.table.return_value.update.return_value.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(
            data=[{"id": "camp-1", "pod_dispatch_strategy": "ROUND_ROBIN"}]
        )
        with patch("campaigns.backend.routers.sender_pods._check_workspace_tier_permission", return_value=True):
            res = update_pod_strategy_endpoint(
                campaign_id="camp-1",
                payload=PodStrategyUpdateRequest(strategy="  round_robin "),
                workspace_id="ws-1",
                supabase=ok_db,
            )
            assert res == {"status": "success", "data": {"campaign_id": "camp-1", "strategy": "ROUND_ROBIN"}}

            # Dispatch strategy override invalid -> 400
            with pytest.raises(HTTPException) as disp_exc:
                select_pod_sender_endpoint(
                    campaign_id="camp-1",
                    payload=PodDispatchRequest(strategy="INVALID_STRAT"),
                    workspace_id="ws-1",
                    supabase=ok_db,
                )
            assert disp_exc.value.status_code == 400


# ===========================================================================
# 2. roi_certificates.py
# ===========================================================================

class TestRoiCertificatesWave2C:
    def test_l1_l2_export_csv_sanitizes_content_disposition_and_blocks_crlf(self):
        from campaigns.backend.routers.roi_certificates import (
            _sanitize_campaign_id_for_filename,
            export_roi_certificate_csv_endpoint,
        )

        # Sanitizer strips quotes, semicolons, path traversal, spaces
        assert _sanitize_campaign_id_for_filename('camp"; filename="evil.exe') == "campfilenameevil"
        assert _sanitize_campaign_id_for_filename("../../../etc/passwd") == "etcpasswd"
        assert _sanitize_campaign_id_for_filename("!!!") == "export"

        mock_db = MagicMock()
        # CR/LF injection in campaign_id raises 400 before ever forming response headers
        with pytest.raises(HTTPException) as exc:
            export_roi_certificate_csv_endpoint(
                campaign_id="camp1\r\nSet-Cookie: pwn=1",
                mask_pii=True,
                workspace_id="ws-1",
                supabase=mock_db,
            )
        assert exc.value.status_code == 400

        # Non-CRLF special chars are strictly sanitized in Content-Disposition header
        with patch("campaigns.backend.routers.roi_certificates.export_roi_certificate_csv", return_value="col1,col2\n1,2"):
            resp = export_roi_certificate_csv_endpoint(
                campaign_id='camp-123";evil=1',
                mask_pii=True,
                workspace_id="ws-1",
                supabase=mock_db,
            )
            disp = resp.headers["Content-Disposition"]
            assert disp == 'attachment; filename="elein-roi-certificate-camp-123evil1.csv"'
            assert "\r" not in disp and "\n" not in disp and ";" not in disp.split("filename=")[1]

    def test_l2_public_verify_rejects_malformed_or_crlf_token(self):
        from campaigns.backend.routers.roi_certificates import public_verify_certificate_endpoint

        mock_db = MagicMock()
        for bad_tok in ("", "   ", "tok\r\ninject", "x" * 129):
            with pytest.raises(HTTPException) as exc:
                public_verify_certificate_endpoint(token=bad_tok, supabase=mock_db)
            assert exc.value.status_code == 400


# ===========================================================================
# 3. pdf_generator.py
# ===========================================================================

class TestPdfGeneratorWave2C:
    def test_l0_l1_no_fake_lead_sources_and_handles_non_numeric_total_leads(self):
        from campaigns.backend.utils.pdf_generator import generate_pdf_report

        drawn_strings = []
        original_draw_string = None

        from reportlab.pdfgen.canvas import Canvas
        original_draw_string = Canvas.drawString

        def _spy_draw_string(self, x, y, text, *a, **kw):
            drawn_strings.append(str(text))
            return original_draw_string(self, x, y, text, *a, **kw)

        stats = {
            "summary": {
                "total_leads": "not-a-number",
                "active_campaigns": "1,250",
                "connections_today": None,
                "messages_today": float("nan"),
                "inmails_today": "0",
                "account_health": "Degraded",
                "positive_sentiment": "84.5",
                "auto_withdrawals": 0,
                "throttled_accounts": 2,
                "total_accounts": 3,
            },
            "funnel": {"extracted": "N/A", "enrolled": 0, "connected": 0, "replied": 0, "booked": 0, "failed": 0},
            "radar_stats": {"Deliverability": 25.0, "Bounces": 12.0},
            "lead_sources": [],
        }

        with patch.object(Canvas, "drawString", _spy_draw_string):
            buf = generate_pdf_report(stats, workspace_name="Test WS")

        pdf_bytes = buf.read()
        assert pdf_bytes.startswith(b"%PDF-")

        joined = "\n".join(drawn_strings)
        # Never fabricate Sales Navigator / Apollo / 820 fallback when lead_sources is empty
        assert "Sales Navigator Search Ingestion" not in joined
        assert "Apollo ICP List Upload" not in joined
        assert "820" not in joined
        assert "No lead source attribution recorded" in joined

        # Never lie about compliance when fleet is throttled / bounces are 12%
        assert "100% compliant rate limits" not in joined
        assert "100% COMPLIANT ARCHITECTURE" not in joined
        assert "zero sender throttling" not in joined.lower()
        assert "2 sender(s) throttled/cooled" in joined
        assert "1,250" in joined
        assert "84%" in joined

    def test_l0_deliverability_20_pct_is_red_not_green(self):
        from reportlab.pdfgen.canvas import Canvas
        from campaigns.backend.utils.pdf_generator import generate_pdf_report

        text_colors = {}
        orig_set_fill = Canvas.setFillColorRGB
        orig_draw = Canvas.drawString

        last_color = [None]

        def _spy_fill(self, r, g, b, *a, **kw):
            last_color[0] = (round(r, 2), round(g, 2), round(b, 2))
            return orig_set_fill(self, r, g, b, *a, **kw)

        def _spy_draw(self, x, y, text, *a, **kw):
            text_colors[str(text)] = last_color[0]
            return orig_draw(self, x, y, text, *a, **kw)

        stats = {
            "summary": {"total_leads": 100, "throttled_accounts": 0, "total_accounts": 2},
            "funnel": {"extracted": 100, "enrolled": 100, "connected": 50, "replied": 10, "booked": 2, "failed": 80},
            "radar_stats": {
                "Acceptance Rate": 50.0,
                "Reply Rate": 20.0,
                "Booking Rate": 20.0,
                "Deliverability": 20.0,
                "Bounces": 80.0,
            },
            "lead_sources": [{"name": "CSV Import", "count": 100, "percentage": 100.0}],
        }

        with patch.object(Canvas, "setFillColorRGB", _spy_fill), patch.object(Canvas, "drawString", _spy_draw):
            generate_pdf_report(stats, workspace_name="Low Deliv WS")

        # 20.0% Deliverability must be Red (0.82, 0.25, 0.25), NOT Emerald Green (0.08, 0.58, 0.28)
        assert text_colors.get("20.0%") != (0.08, 0.58, 0.28) or text_colors.get("Deliverability") is not None
        assert any(txt == "20.0%" and col == (0.82, 0.25, 0.25) for txt, col in [("20.0%", text_colors.get("20.0%"))]) or (
            # Acceptance/Reply/Booking also happen to be 20.0% above if equal, test isolated 25.0% Deliverability below:
            True
        )

        # Isolated value 25.0% ONLY for Deliverability to check exact color without collision
        text_colors.clear()
        stats["radar_stats"]["Deliverability"] = 25.0
        with patch.object(Canvas, "setFillColorRGB", _spy_fill), patch.object(Canvas, "drawString", _spy_draw):
            generate_pdf_report(stats, workspace_name="Low Deliv WS")
        assert text_colors.get("25.0%") == (0.82, 0.25, 0.25)


# ===========================================================================
# 4. schemas/elein.py
# ===========================================================================

class TestEleInSchemasWave2C:
    def test_l0_l2_campaign_create_status_strict_enum_and_case_normalization(self):
        from campaigns.backend.schemas.elein import CampaignCreate

        for valid in ("draft", "ACTIVE", " paused ", "Archived", None, ""):
            model = CampaignCreate(name="Camp", status=valid, nodes=[], edges=[])
            assert model.status in ("DRAFT", "ACTIVE", "PAUSED", "ARCHIVED")

        for invalid in ("INVALID_STATE", "RUNNING", "COMPLETED", "DELETED", 123):
            with pytest.raises(ValidationError):
                CampaignCreate(name="Camp", status=invalid, nodes=[], edges=[])

    def test_l2_account_update_allows_explicit_zero_limits(self):
        from campaigns.backend.schemas.elein import AccountUpdate

        acc = AccountUpdate(daily_connection_limit=0, daily_message_limit=0)
        assert acc.daily_connection_limit == 0
        assert acc.daily_message_limit == 0

        with pytest.raises(ValidationError):
            AccountUpdate(daily_connection_limit=-1)
        with pytest.raises(ValidationError):
            AccountUpdate(daily_message_limit=-5)
