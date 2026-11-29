"""
test_waitlist_report.py
=======================
Tests for scripts/waitlist_report.py covering Layer 0, Layer 1, and Layer 2
of the Three-Layer Logic Architecture.
"""

from datetime import datetime, timezone

from scripts.waitlist_report import (
    _format_wow_delta,
    _normalize_app_password,
    _normalize_supabase_url,
    _sanitize_header,
    build_daily_report,
    build_weekly_report,
    compute_ist_windows,
    is_business_email,
)


def test_layer0_daily_and_weekly_ist_counts():
    # Simulated run: Monday 2026-11-30 06:15 IST (00:45 UTC — simulating 15m cron jitter)
    now_utc = datetime(2026, 11, 30, 0, 45, tzinfo=timezone.utc)

    entries = [
        # Yesterday IST (Sun Nov 29 23:30 IST = Nov 29 18:00 UTC) -> included in Yesterday & Week
        {
            "email": "founder@acme.io",
            "full_name": "Alice Founder",
            "company": "Acme",
            "role": "CEO",
            "primary_channel": "LinkedIn",
            "monthly_outbound_volume": "5000+",
            "utm_source": "linkedin",
            "referrals_count": 2,
            "priority_score": 20,
            "created_at": "2026-11-29T18:00:00+00:00",
        },
        # Yesterday IST (Sun Nov 29 01:00 IST = Nov 28 19:30 UTC) -> included in Yesterday & Week
        {
            "email": "bob@gmail.com",
            "full_name": "Bob Personal",
            "company": "",
            "role": "",
            "primary_channel": "Email",
            "utm_source": "direct",
            "referrals_count": 0,
            "priority_score": 0,
            "created_at": "2026-11-28T19:30:00Z",
        },
        # Today so far IST (Mon Nov 30 05:30 IST = Nov 30 00:00 UTC) -> Today only, NOT Yesterday
        {
            "email": "carol@startup.co",
            "full_name": "Carol Early",
            "company": "Startup",
            "created_at": "2026-11-30T00:00:00Z",
        },
        # Prior week (Wed Nov 18 12:00 IST = Nov 18 06:30 UTC) -> prior week baseline
        {
            "email": "dave@corp.com",
            "full_name": "Dave Prior",
            "company": "Corp",
            "created_at": "2026-11-18T06:30:00Z",
        },
    ]

    daily = build_daily_report(entries, now_utc=now_utc)
    assert "2 new opt-ins on Sun, 29 Nov 2026 (Total: 4)" in daily["subject"]
    assert "Today so far (since 12:00 AM IST): 1" in daily["text"]

    weekly = build_weekly_report(entries, now_utc=now_utc)
    assert "2 new signups | Total 4" in weekly["subject"]
    assert "+1 (+100.0%)" in weekly["text"]


def test_layer1_ist_window_deterministic_under_cron_jitter():
    w_on_time = compute_ist_windows(datetime(2026, 11, 30, 0, 30, tzinfo=timezone.utc))
    w_delayed = compute_ist_windows(datetime(2026, 11, 30, 1, 15, tzinfo=timezone.utc))
    assert w_on_time["yesterday_start_utc"] == w_delayed["yesterday_start_utc"]
    assert w_on_time["today_start_utc"] == w_delayed["today_start_utc"]
    assert w_on_time["week_start_utc"] == w_delayed["week_start_utc"]


def test_layer2_human_paranoia_and_xss_escaping():
    # App password pasted with spaces
    assert _normalize_app_password("abcd efgh ijkl mnop") == "abcdefghijklmnop"
    # Trailing slash normalized
    assert _normalize_supabase_url("https://demo.supabase.co/") == "https://demo.supabase.co"
    # Header injection stripped
    assert "\n" not in _sanitize_header("Subj\nBcc: evil@attacker.com")
    # Zero division safe
    assert _format_wow_delta(5, 0) == "+5 (new vs 0 prior week)"
    assert _format_wow_delta(0, 0) == "0% (flat at 0)"
    # Business vs personal email check
    assert is_business_email("alex@ele-in.com") is True
    assert is_business_email("alex@gmail.com") is False

    # XSS payload in waitlist lead name/company must be escaped in HTML email
    now_utc = datetime(2026, 11, 30, 0, 30, tzinfo=timezone.utc)
    xss_entries = [
        {
            "email": "xss@acme.io",
            "full_name": "<script>alert(1)</script>",
            "company": '<img src=x onerror="alert(2)">',
            "created_at": "2026-11-29T12:00:00Z",
        }
    ]
    daily = build_daily_report(xss_entries, now_utc=now_utc)
    assert "<script>" not in daily["html"]
    assert "&lt;script&gt;alert(1)&lt;/script&gt;" in daily["html"]
    assert "<img " not in daily["html"]
