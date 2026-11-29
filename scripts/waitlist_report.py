#!/usr/bin/env python3
"""
waitlist_report.py
==================
Automated Daily & Weekly Waitlist Intelligence Report for Ele-in.
Designed under the Three-Layer Logic Architecture (Paranoia Framework).

Layer 0 (Foundational):
- Queries Supabase `public.waitlist` via PostgREST using `SUPABASE_URL` and
  `SUPABASE_SERVICE_KEY`.
- Produces either:
  - `daily`: Yesterday's (IST calendar day) signup count, today-so-far count,
    rolling 24h count, business-vs-personal split, top channels/UTMs, recent
    notable signups, and all-time queue total.
  - `weekly`: Full 7-day completed week (Mon-Sun IST) vs prior 7-day week with
    WoW growth %, daily signup trend chart, top companies, top referrers,
    channel/volume/UTM breakdowns, and high-priority business prospects.
- Delivers an HTML + plain-text email via Gmail SMTP (`GMAIL_ADDRESS` +
  `GMAIL_APP_PASSWORD`) or Resend API (`RESEND_API_KEY`).

Layer 1 (Environmental Failure Analysis):
- Immune to GitHub Actions cron jitter: uses exact IST (`Asia/Kolkata`)
  calendar day/week boundaries instead of naive `now() - 24h`.
- Paginates PostgREST in 1,000-row pages (`Range` headers) so reports never
  truncate once the waitlist exceeds 1,000 rows.
- Retries transient HTTP 429/5xx network errors with exponential backoff.
- Zero third-party Python dependencies (pure stdlib) for fast, deterministic
  CI execution.

Layer 2 (Human Paranoia):
- Strips spaces from pasted Google App Passwords (e.g. `abcd efgh ijkl mnop`).
- Normalizes trailing slashes on `SUPABASE_URL` and validates `https://` scheme.
- Escapes all user-submitted waitlist fields with `html.escape(..., quote=True)`
  to prevent HTML/XSS injection inside email clients.
- Guards against division-by-zero on 0-signup baseline weeks and header
  injection in email subjects/addresses.
"""

from __future__ import annotations

import argparse
import html
import json
import os
import smtplib
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from datetime import datetime, timedelta, timezone
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from typing import Any, Dict, Iterable, List, Optional, Tuple

IST = timezone(timedelta(hours=5, minutes=30), name="IST")

FREE_EMAIL_DOMAINS = frozenset({
    "gmail.com", "googlemail.com", "yahoo.com", "yahoo.co.uk", "yahoo.co.in",
    "hotmail.com", "hotmail.co.uk", "outlook.com", "live.com", "msn.com",
    "icloud.com", "me.com", "mac.com", "proton.me", "protonmail.com",
    "mail.com", "aol.com", "zoho.com", "yandex.com", "gmx.com", "gmx.net",
    "fastmail.com", "tutanota.com", "inbox.com",
})

SELECT_COLUMNS = ",".join([
    "id",
    "email",
    "full_name",
    "company",
    "role",
    "team_size",
    "monthly_outbound_volume",
    "primary_channel",
    "referral_code",
    "referred_by_code",
    "referrals_count",
    "priority_score",
    "status",
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "created_at",
])


def _sanitize_header(value: str) -> str:
    """Prevent email header injection by stripping CR/LF characters."""
    return value.replace("\r", " ").replace("\n", " ").strip()


def _normalize_supabase_url(raw_url: str) -> str:
    """Validate and normalize Supabase base URL."""
    url = raw_url.strip().rstrip("/")
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("https", "http") or not parsed.netloc:
        raise ValueError("SUPABASE_URL must be a valid https:// URL.")
    if parsed.scheme == "http" and parsed.hostname not in ("localhost", "127.0.0.1"):
        raise ValueError("SUPABASE_URL must use https:// for remote hosts.")
    return url


def _normalize_app_password(raw_password: str) -> str:
    """Google displays 16-char App Passwords with spaces; strip all whitespace."""
    return "".join(raw_password.split())


def is_business_email(email: str) -> bool:
    parts = (email or "").strip().lower().split("@")
    if len(parts) != 2 or not parts[1]:
        return False
    return parts[1] not in FREE_EMAIL_DOMAINS


def parse_iso_datetime(value: Optional[str]) -> Optional[datetime]:
    """Parse PostgreSQL/ISO-8601 timestamp into timezone-aware UTC datetime."""
    if not value or not isinstance(value, str):
        return None
    cleaned = value.strip()
    if cleaned.endswith("Z"):
        cleaned = cleaned[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(cleaned)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _http_json_request(
    url: str,
    headers: Dict[str, str],
    method: str = "GET",
    body: Optional[bytes] = None,
    max_retries: int = 3,
) -> Tuple[int, Dict[str, str], Any]:
    """Perform an HTTPS request with bounded exponential backoff retries."""
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("https", "http"):
        raise ValueError(f"Blocked unsupported URL scheme: {parsed.scheme}")

    last_err: Optional[Exception] = None
    for attempt in range(max_retries):
        req = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:  # nosec B310 - scheme validated above
                raw = resp.read().decode("utf-8")
                resp_headers = {k.lower(): v for k, v in resp.headers.items()}
                payload = json.loads(raw) if raw.strip() else None
                return resp.status, resp_headers, payload
        except urllib.error.HTTPError as exc:
            err_body = exc.read().decode("utf-8", errors="replace")
            if exc.code in (429, 500, 502, 503, 504) and attempt < max_retries - 1:
                time.sleep(1.5 * (2 ** attempt))
                last_err = RuntimeError(f"HTTP {exc.code}: {err_body[:300]}")
                continue
            raise RuntimeError(f"HTTP {exc.code} from {parsed.netloc}: {err_body[:400]}") from exc
        except (urllib.error.URLError, TimeoutError) as exc:
            last_err = exc
            if attempt < max_retries - 1:
                time.sleep(1.5 * (2 ** attempt))
                continue
            raise RuntimeError(f"Network error contacting {parsed.netloc}: {exc}") from exc
    raise RuntimeError(f"Request failed after {max_retries} attempts: {last_err}")


def fetch_waitlist_entries_supabase(supabase_url: str, service_key: str) -> List[Dict[str, Any]]:
    """Fetch all rows from `public.waitlist` with 1,000-row PostgREST pagination."""
    base_url = _normalize_supabase_url(supabase_url)
    endpoint = f"{base_url}/rest/v1/waitlist"
    page_size = 1000
    offset = 0
    all_rows: List[Dict[str, Any]] = []

    while True:
        query = urllib.parse.urlencode({
            "select": SELECT_COLUMNS,
            "order": "created_at.desc",
        })
        headers = {
            "apikey": service_key,
            "Authorization": f"Bearer {service_key}",
            "Accept": "application/json",
            "Range-Unit": "items",
            "Range": f"{offset}-{offset + page_size - 1}",
        }
        _, _, rows = _http_json_request(f"{endpoint}?{query}", headers=headers)
        if not isinstance(rows, list):
            raise RuntimeError("Unexpected Supabase response format (expected list).")
        all_rows.extend(rows)
        if len(rows) < page_size:
            break
        offset += page_size

    return all_rows


def fetch_waitlist_entries_local(local_path: str) -> List[Dict[str, Any]]:
    """Fallback loader for offline testing against local_db/waitlist.json."""
    if not os.path.exists(local_path):
        return []
    with open(local_path, "r", encoding="utf-8") as f:
        data = json.load(f)
    return data if isinstance(data, list) else []


def compute_ist_windows(now_utc: Optional[datetime] = None) -> Dict[str, Any]:
    """
    Compute deterministic IST calendar windows so cron execution delays
    never drop or double-count signups.
    """
    ref_utc = (now_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
    now_ist = ref_utc.astimezone(IST)
    today_start_ist = now_ist.replace(hour=0, minute=0, second=0, microsecond=0)
    yesterday_start_ist = today_start_ist - timedelta(days=1)

    # Completed 7-day IST window ending yesterday 23:59:59 IST (Mon-Sun when run Monday 6 AM IST)
    week_end_ist = today_start_ist
    week_start_ist = week_end_ist - timedelta(days=7)
    prev_week_start_ist = week_start_ist - timedelta(days=7)

    return {
        "now_utc": ref_utc,
        "now_ist": now_ist,
        "today_start_utc": today_start_ist.astimezone(timezone.utc),
        "yesterday_start_utc": yesterday_start_ist.astimezone(timezone.utc),
        "yesterday_label": yesterday_start_ist.strftime("%a, %d %b %Y"),
        "today_label": today_start_ist.strftime("%a, %d %b %Y"),
        "rolling_24h_start_utc": ref_utc - timedelta(hours=24),
        "week_start_utc": week_start_ist.astimezone(timezone.utc),
        "week_end_utc": week_end_ist.astimezone(timezone.utc),
        "prev_week_start_utc": prev_week_start_ist.astimezone(timezone.utc),
        "week_start_ist": week_start_ist,
        "week_end_ist": week_end_ist,
        "week_label": f"{week_start_ist.strftime('%d %b')} - {(week_end_ist - timedelta(days=1)).strftime('%d %b %Y')}",
    }


def _filter_range(
    entries: Iterable[Dict[str, Any]],
    start_utc: datetime,
    end_utc: datetime,
) -> List[Dict[str, Any]]:
    matched: List[Dict[str, Any]] = []
    for item in entries:
        dt = parse_iso_datetime(item.get("created_at"))
        if dt is not None and start_utc <= dt < end_utc:
            matched.append(item)
    return matched


def _summarize_slice(entries: List[Dict[str, Any]]) -> Dict[str, Any]:
    total = len(entries)
    business = sum(1 for e in entries if is_business_email(str(e.get("email", ""))))
    personal = total - business
    referred = sum(1 for e in entries if (e.get("referred_by_code") or "").strip())
    referrals_generated = sum(int(e.get("referrals_count") or 0) for e in entries)

    channels = Counter((e.get("primary_channel") or "Unspecified").strip() or "Unspecified" for e in entries)
    volumes = Counter((e.get("monthly_outbound_volume") or "Unspecified").strip() or "Unspecified" for e in entries)
    utm_sources = Counter((e.get("utm_source") or "Direct / Organic").strip() or "Direct / Organic" for e in entries)
    companies = [
        (e.get("company") or "").strip()
        for e in entries
        if (e.get("company") or "").strip()
    ]

    return {
        "total": total,
        "business": business,
        "personal": personal,
        "referred": referred,
        "referrals_generated": referrals_generated,
        "channels": channels.most_common(6),
        "volumes": volumes.most_common(5),
        "utm_sources": utm_sources.most_common(6),
        "top_companies": Counter(companies).most_common(8),
    }


def _format_wow_delta(current: int, previous: int) -> str:
    if previous == 0:
        if current == 0:
            return "0% (flat at 0)"
        return f"+{current} (new vs 0 prior week)"
    diff = current - previous
    pct = (diff / previous) * 100.0
    sign = "+" if diff >= 0 else ""
    return f"{sign}{diff} ({sign}{pct:.1f}%)"


def build_daily_report(entries: List[Dict[str, Any]], now_utc: Optional[datetime] = None) -> Dict[str, str]:
    """Build subject, plain-text, and HTML for the Daily Waitlist Report."""
    w = compute_ist_windows(now_utc)
    yesterday_rows = _filter_range(entries, w["yesterday_start_utc"], w["today_start_utc"])
    day_before_rows = _filter_range(
        entries,
        w["yesterday_start_utc"] - timedelta(days=1),
        w["yesterday_start_utc"],
    )
    today_rows = _filter_range(entries, w["today_start_utc"], w["now_utc"])
    rolling_rows = _filter_range(entries, w["rolling_24h_start_utc"], w["now_utc"])

    y_summary = _summarize_slice(yesterday_rows)
    all_summary = _summarize_slice(entries)

    y_count = y_summary["total"]
    prev_count = len(day_before_rows)
    delta_num = y_count - prev_count
    delta_str = f"+{delta_num}" if delta_num >= 0 else str(delta_num)

    subject = _sanitize_header(
        f"[Ele-in Waitlist] Daily: {y_count} new opt-in{'s' if y_count != 1 else ''} on {w['yesterday_label']} (Total: {all_summary['total']})"
    )

    recent_leads = sorted(
        yesterday_rows if yesterday_rows else rolling_rows,
        key=lambda x: str(x.get("created_at") or ""),
        reverse=True,
    )[:10]

    # Plain-text version
    text_lines = [
        f"Ele-in Waitlist — Daily Report ({w['yesterday_label']} IST)",
        "=" * 56,
        f"Yesterday ({w['yesterday_label']}): {y_count} opt-ins ({delta_str} vs day before: {prev_count})",
        f"  - Business / Work emails : {y_summary['business']}",
        f"  - Personal emails        : {y_summary['personal']}",
        f"  - Referred signups       : {y_summary['referred']}",
        f"Today so far (since 12:00 AM IST): {len(today_rows)}",
        f"Rolling last 24 hours            : {len(rolling_rows)}",
        f"All-time waitlist signups        : {all_summary['total']} ({all_summary['business']} business)",
        "",
    ]
    if y_summary["utm_sources"]:
        text_lines.append("Yesterday's Sources:")
        for src, cnt in y_summary["utm_sources"]:
            text_lines.append(f"  - {src}: {cnt}")
        text_lines.append("")
    if recent_leads:
        text_lines.append("Latest Signups:")
        for lead in recent_leads:
            name = lead.get("full_name") or "Unknown"
            email = lead.get("email") or ""
            comp = f" @ {lead.get('company')}" if lead.get("company") else ""
            role = f" ({lead.get('role')})" if lead.get("role") else ""
            tag = " [WORK]" if is_business_email(email) else ""
            text_lines.append(f"  - {name}{role}{comp} <{email}>{tag}")
    else:
        text_lines.append("No new waitlist signups recorded in this window.")

    text_lines.append("")
    text_lines.append(f"Generated at {w['now_ist'].strftime('%Y-%m-%d %I:%M %p IST')}")

    # HTML version (XSS-hardened via html.escape)
    lead_rows_html = ""
    for lead in recent_leads:
        name = html.escape(str(lead.get("full_name") or "Unknown"), quote=True)
        email = html.escape(str(lead.get("email") or ""), quote=True)
        company = html.escape(str(lead.get("company") or "—"), quote=True)
        role = html.escape(str(lead.get("role") or "—"), quote=True)
        source = html.escape(str(lead.get("utm_source") or "Direct"), quote=True)
        badge = (
            '<span style="background:#dcfce7;color:#166534;padding:2px 6px;border-radius:4px;font-size:11px;font-weight:600;">WORK</span>'
            if is_business_email(str(lead.get("email") or ""))
            else '<span style="background:#f1f5f9;color:#475569;padding:2px 6px;border-radius:4px;font-size:11px;">PERSONAL</span>'
        )
        lead_rows_html += (
            f"<tr>"
            f"<td style='padding:8px;border-bottom:1px solid #e2e8f0;'>{name} {badge}<br><span style='color:#64748b;font-size:12px;'>{email}</span></td>"
            f"<td style='padding:8px;border-bottom:1px solid #e2e8f0;'>{company}<br><span style='color:#64748b;font-size:12px;'>{role}</span></td>"
            f"<td style='padding:8px;border-bottom:1px solid #e2e8f0;'>{source}</td>"
            f"</tr>"
        )

    leads_section_html = (
        f"""
        <h3 style="margin:24px 0 8px;font-size:15px;color:#0f172a;">Latest Signups</h3>
        <table style="width:100%;border-collapse:collapse;font-size:13px;">
          <thead>
            <tr style="background:#f8fafc;text-align:left;color:#475569;">
              <th style="padding:8px;border-bottom:1px solid #cbd5e1;">Lead</th>
              <th style="padding:8px;border-bottom:1px solid #cbd5e1;">Company / Role</th>
              <th style="padding:8px;border-bottom:1px solid #cbd5e1;">Source</th>
            </tr>
          </thead>
          <tbody>{lead_rows_html}</tbody>
        </table>
        """
        if recent_leads
        else "<p style='color:#64748b;font-size:13px;margin-top:20px;'>No new waitlist signups in this window.</p>"
    )

    html_body = f"""<!DOCTYPE html>
<html>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f8fafc;margin:0;padding:24px;color:#0f172a;">
  <div style="max-width:640px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;">
    <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.06em;color:#6366f1;font-weight:700;">Ele-in Waitlist Pulse</div>
    <h2 style="margin:6px 0 4px;font-size:20px;">Daily Report &mdash; {html.escape(w['yesterday_label'])}</h2>
    <p style="margin:0 0 20px;color:#64748b;font-size:13px;">Generated at {html.escape(w['now_ist'].strftime('%I:%M %p IST'))}</p>

    <table style="width:100%;border-collapse:separate;border-spacing:8px 0;margin:0 -8px;">
      <tr>
        <td style="background:#eef2ff;border-radius:8px;padding:14px;width:33%;">
          <div style="font-size:12px;color:#4338ca;">Yesterday (IST)</div>
          <div style="font-size:28px;font-weight:700;color:#1e1b4b;">{y_count}</div>
          <div style="font-size:12px;color:#4f46e5;">{html.escape(delta_str)} vs prior day ({prev_count})</div>
        </td>
        <td style="background:#f0fdf4;border-radius:8px;padding:14px;width:33%;">
          <div style="font-size:12px;color:#15803d;">Work Emails</div>
          <div style="font-size:28px;font-weight:700;color:#14532d;">{y_summary['business']}</div>
          <div style="font-size:12px;color:#16a34a;">{y_summary['personal']} personal</div>
        </td>
        <td style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:14px;width:33%;">
          <div style="font-size:12px;color:#475569;">All-Time Total</div>
          <div style="font-size:28px;font-weight:700;color:#0f172a;">{all_summary['total']}</div>
          <div style="font-size:12px;color:#64748b;">Today so far: {len(today_rows)}</div>
        </td>
      </tr>
    </table>

    {leads_section_html}
  </div>
</body>
</html>"""

    return {
        "subject": subject,
        "text": "\n".join(text_lines),
        "html": html_body,
    }


def _render_breakdown_table(title: str, items: List[Tuple[str, int]]) -> str:
    if not items:
        return ""
    rows = "".join(
        f"<tr><td style='padding:6px 8px;border-bottom:1px solid #e2e8f0;'>{html.escape(str(k), quote=True)}</td>"
        f"<td style='padding:6px 8px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:600;'>{v}</td></tr>"
        for k, v in items
    )
    return (
        f"<div style='margin-top:18px;'>"
        f"<h3 style='margin:0 0 8px;font-size:14px;color:#0f172a;'>{html.escape(title)}</h3>"
        f"<table style='width:100%;border-collapse:collapse;font-size:13px;'><tbody>{rows}</tbody></table>"
        f"</div>"
    )


def build_weekly_report(entries: List[Dict[str, Any]], now_utc: Optional[datetime] = None) -> Dict[str, str]:
    """Build subject, plain-text, and HTML for the Weekly Major Waitlist Report."""
    w = compute_ist_windows(now_utc)
    week_rows = _filter_range(entries, w["week_start_utc"], w["week_end_utc"])
    prev_week_rows = _filter_range(entries, w["prev_week_start_utc"], w["week_start_utc"])

    wk = _summarize_slice(week_rows)
    prev_wk = _summarize_slice(prev_week_rows)
    all_summary = _summarize_slice(entries)

    wow_str = _format_wow_delta(wk["total"], prev_wk["total"])

    # Day-by-day IST breakdown across the 7-day window
    daily_buckets: List[Tuple[str, int, int]] = []
    for day_idx in range(7):
        d_start_ist = w["week_start_ist"] + timedelta(days=day_idx)
        d_end_ist = d_start_ist + timedelta(days=1)
        d_rows = _filter_range(
            week_rows,
            d_start_ist.astimezone(timezone.utc),
            d_end_ist.astimezone(timezone.utc),
        )
        d_biz = sum(1 for r in d_rows if is_business_email(str(r.get("email", ""))))
        daily_buckets.append((d_start_ist.strftime("%a %d %b"), len(d_rows), d_biz))

    top_referrers = sorted(
        [e for e in entries if int(e.get("referrals_count") or 0) > 0],
        key=lambda x: (-int(x.get("referrals_count") or 0), -int(x.get("priority_score") or 0)),
    )[:5]

    business_leads_this_week = [
        e for e in sorted(week_rows, key=lambda x: str(x.get("created_at") or ""), reverse=True)
        if is_business_email(str(e.get("email") or ""))
    ][:15]

    subject = _sanitize_header(
        f"[Ele-in Waitlist] Weekly Major Report ({w['week_label']}): {wk['total']} new signups | Total {all_summary['total']}"
    )

    text_lines = [
        f"Ele-in Waitlist — Weekly Major Report ({w['week_label']} IST)",
        "=" * 64,
        f"Weekly Signups      : {wk['total']} ({wow_str})",
        f"Work / Business     : {wk['business']} ({(wk['business'] / wk['total'] * 100):.0f}% of week)" if wk["total"] else "Work / Business     : 0",
        f"Personal Emails     : {wk['personal']}",
        f"Referred Signups    : {wk['referred']}",
        f"All-Time Total      : {all_summary['total']} ({all_summary['business']} work, {all_summary['personal']} personal)",
        "",
        "Day-by-Day Breakdown (IST):",
    ]
    for label, cnt, biz in daily_buckets:
        bar = "#" * min(cnt, 30)
        text_lines.append(f"  {label}: {cnt:3d} ({biz} work) {bar}")

    if wk["utm_sources"]:
        text_lines.append("")
        text_lines.append("Top Acquisition Sources:")
        for src, cnt in wk["utm_sources"]:
            text_lines.append(f"  - {src}: {cnt}")

    if wk["channels"]:
        text_lines.append("")
        text_lines.append("Primary Outbound Channels:")
        for ch, cnt in wk["channels"]:
            text_lines.append(f"  - {ch}: {cnt}")

    if wk["top_companies"]:
        text_lines.append("")
        text_lines.append("Notable Companies This Week:")
        for comp, cnt in wk["top_companies"]:
            text_lines.append(f"  - {comp} ({cnt})")

    if top_referrers:
        text_lines.append("")
        text_lines.append("Top All-Time Referrers:")
        for ref in top_referrers:
            text_lines.append(
                f"  - {ref.get('full_name') or 'Unknown'} <{ref.get('email')}>: {ref.get('referrals_count')} referrals"
            )

    max_day = max((cnt for _, cnt, _ in daily_buckets), default=1) or 1
    daily_rows_html = ""
    for label, cnt, biz in daily_buckets:
        pct = int((cnt / max_day) * 100) if cnt > 0 else 0
        daily_rows_html += (
            f"<tr>"
            f"<td style='padding:6px 8px;width:110px;font-size:13px;'>{html.escape(label)}</td>"
            f"<td style='padding:6px 8px;'>"
            f"<div style='background:#e2e8f0;border-radius:4px;height:12px;width:100%;'>"
            f"<div style='background:#4f46e5;border-radius:4px;height:12px;width:{pct}%;'></div>"
            f"</div>"
            f"</td>"
            f"<td style='padding:6px 8px;width:110px;text-align:right;font-size:13px;font-weight:600;'>{cnt} <span style='color:#16a34a;font-weight:400;'>({biz} work)</span></td>"
            f"</tr>"
        )

    biz_rows_html = ""
    for lead in business_leads_this_week:
        biz_rows_html += (
            f"<tr>"
            f"<td style='padding:6px 8px;border-bottom:1px solid #e2e8f0;'>{html.escape(str(lead.get('full_name') or 'Unknown'), quote=True)}<br>"
            f"<span style='color:#64748b;font-size:12px;'>{html.escape(str(lead.get('email') or ''), quote=True)}</span></td>"
            f"<td style='padding:6px 8px;border-bottom:1px solid #e2e8f0;'>{html.escape(str(lead.get('company') or '—'), quote=True)}<br>"
            f"<span style='color:#64748b;font-size:12px;'>{html.escape(str(lead.get('role') or '—'), quote=True)}</span></td>"
            f"<td style='padding:6px 8px;border-bottom:1px solid #e2e8f0;'>{html.escape(str(lead.get('monthly_outbound_volume') or '—'), quote=True)}</td>"
            f"</tr>"
        )

    biz_section_html = (
        f"""
        <h3 style="margin:22px 0 8px;font-size:14px;color:#0f172a;">High-Intent Work Email Signups This Week</h3>
        <table style="width:100%;border-collapse:collapse;font-size:13px;">
          <thead>
            <tr style="background:#f8fafc;text-align:left;color:#475569;">
              <th style="padding:6px 8px;border-bottom:1px solid #cbd5e1;">Lead</th>
              <th style="padding:6px 8px;border-bottom:1px solid #cbd5e1;">Company / Role</th>
              <th style="padding:6px 8px;border-bottom:1px solid #cbd5e1;">Outbound Volume</th>
            </tr>
          </thead>
          <tbody>{biz_rows_html}</tbody>
        </table>
        """
        if business_leads_this_week
        else ""
    )

    biz_share = f"{(wk['business'] / wk['total'] * 100):.0f}%" if wk["total"] else "0%"

    html_body = f"""<!DOCTYPE html>
<html>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f8fafc;margin:0;padding:24px;color:#0f172a;">
  <div style="max-width:680px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;">
    <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.06em;color:#6366f1;font-weight:700;">Ele-in Weekly Executive Digest</div>
    <h2 style="margin:6px 0 4px;font-size:22px;">Weekly Major Report &mdash; {html.escape(w['week_label'])}</h2>
    <p style="margin:0 0 20px;color:#64748b;font-size:13px;">Generated at {html.escape(w['now_ist'].strftime('%a, %d %b %Y %I:%M %p IST'))}</p>

    <table style="width:100%;border-collapse:separate;border-spacing:8px 0;margin:0 -8px;">
      <tr>
        <td style="background:#eef2ff;border-radius:8px;padding:14px;width:25%;">
          <div style="font-size:12px;color:#4338ca;">This Week</div>
          <div style="font-size:26px;font-weight:700;color:#1e1b4b;">{wk['total']}</div>
          <div style="font-size:11px;color:#4f46e5;">{html.escape(wow_str)}</div>
        </td>
        <td style="background:#f0fdf4;border-radius:8px;padding:14px;width:25%;">
          <div style="font-size:12px;color:#15803d;">Work Emails</div>
          <div style="font-size:26px;font-weight:700;color:#14532d;">{wk['business']}</div>
          <div style="font-size:11px;color:#16a34a;">{biz_share} of weekly signups</div>
        </td>
        <td style="background:#fefce8;border-radius:8px;padding:14px;width:25%;">
          <div style="font-size:12px;color:#a16207;">Referred</div>
          <div style="font-size:26px;font-weight:700;color:#713f12;">{wk['referred']}</div>
          <div style="font-size:11px;color:#ca8a04;">Viral loop joins</div>
        </td>
        <td style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:14px;width:25%;">
          <div style="font-size:12px;color:#475569;">All-Time Total</div>
          <div style="font-size:26px;font-weight:700;color:#0f172a;">{all_summary['total']}</div>
          <div style="font-size:11px;color:#64748b;">{all_summary['business']} total work leads</div>
        </td>
      </tr>
    </table>

    <h3 style="margin:24px 0 8px;font-size:14px;color:#0f172a;">Daily Signup Trend (IST)</h3>
    <table style="width:100%;border-collapse:collapse;"><tbody>{daily_rows_html}</tbody></table>

    {_render_breakdown_table("Acquisition Sources (UTM)", wk["utm_sources"])}
    {_render_breakdown_table("Primary Outbound Channels", wk["channels"])}
    {_render_breakdown_table("Monthly Outbound Volume", wk["volumes"])}
    {_render_breakdown_table("Companies This Week", wk["top_companies"])}
    {biz_section_html}
  </div>
</body>
</html>"""

    return {
        "subject": subject,
        "text": "\n".join(text_lines),
        "html": html_body,
    }


def send_via_gmail_smtp(
    gmail_address: str,
    app_password: str,
    to_email: str,
    subject: str,
    text_body: str,
    html_body: str,
) -> None:
    """Send report via Gmail SMTP over SSL (port 465)."""
    sender = _sanitize_header(gmail_address)
    recipient = _sanitize_header(to_email or gmail_address)
    clean_password = _normalize_app_password(app_password)
    if not sender or not clean_password:
        raise ValueError("GMAIL_ADDRESS and GMAIL_APP_PASSWORD must be non-empty.")

    msg = MIMEMultipart("alternative")
    msg["Subject"] = _sanitize_header(subject)
    msg["From"] = f"Ele-in Waitlist Bot <{sender}>"
    msg["To"] = recipient
    msg.attach(MIMEText(text_body, "plain", "utf-8"))
    msg.attach(MIMEText(html_body, "html", "utf-8"))

    context = ssl.create_default_context()
    with smtplib.SMTP_SSL("smtp.gmail.com", 465, context=context, timeout=25) as server:
        server.login(sender, clean_password)
        server.sendmail(sender, [addr.strip() for addr in recipient.split(",") if addr.strip()], msg.as_string())


def send_via_resend(
    resend_api_key: str,
    from_email: str,
    to_email: str,
    subject: str,
    text_body: str,
    html_body: str,
) -> None:
    """Optional alternative sender using Resend HTTPS API."""
    payload = json.dumps({
        "from": _sanitize_header(from_email),
        "to": [_sanitize_header(x) for x in to_email.split(",") if x.strip()],
        "subject": _sanitize_header(subject),
        "text": text_body,
        "html": html_body,
    }).encode("utf-8")
    headers = {
        "Authorization": f"Bearer {resend_api_key.strip()}",
        "Content-Type": "application/json",
    }
    _http_json_request("https://api.resend.com/emails", headers=headers, method="POST", body=payload)


def deliver_report(report: Dict[str, str], dry_run: bool = False) -> None:
    """Deliver built report via configured email transport or print in dry-run mode."""
    if dry_run:
        print(f"SUBJECT: {report['subject']}\n")
        print(report["text"])
        return

    gmail_addr = os.environ.get("GMAIL_ADDRESS", "").strip()
    gmail_pass = os.environ.get("GMAIL_APP_PASSWORD", "").strip()
    to_email = os.environ.get("REPORT_TO_EMAIL", "").strip() or gmail_addr
    resend_key = os.environ.get("RESEND_API_KEY", "").strip()

    if gmail_addr and gmail_pass:
        send_via_gmail_smtp(
            gmail_address=gmail_addr,
            app_password=gmail_pass,
            to_email=to_email,
            subject=report["subject"],
            text_body=report["text"],
            html_body=report["html"],
        )
        print(f"Sent report via Gmail SMTP to {to_email}")
        return

    if resend_key and to_email:
        from_email = os.environ.get("RESEND_FROM_EMAIL", "").strip() or "Ele-in Reports <onboarding@resend.dev>"
        send_via_resend(
            resend_api_key=resend_key,
            from_email=from_email,
            to_email=to_email,
            subject=report["subject"],
            text_body=report["text"],
            html_body=report["html"],
        )
        print(f"Sent report via Resend API to {to_email}")
        return

    raise RuntimeError(
        "No email credentials configured. Set GMAIL_ADDRESS and GMAIL_APP_PASSWORD "
        "(recommended), or RESEND_API_KEY and REPORT_TO_EMAIL."
    )


def _load_dotenv_if_present(dotenv_path: str) -> None:
    """Minimal safe .env loader for local dry-runs without external dependencies."""
    if not os.path.exists(dotenv_path):
        return
    with open(dotenv_path, "r", encoding="utf-8") as f:
        for raw_line in f:
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            key = key.strip()
            val = val.strip().strip('"').strip("'")
            if key and key not in os.environ:
                os.environ[key] = val


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Generate and send Ele-in waitlist reports.")
    parser.add_argument("--mode", choices=["daily", "weekly"], required=True, help="Report cadence to generate.")
    parser.add_argument("--dry-run", action="store_true", help="Print report to stdout instead of emailing.")
    parser.add_argument("--local-file", default="", help="Read entries from a local JSON file instead of Supabase.")
    args = parser.parse_args(argv)

    repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    _load_dotenv_if_present(os.path.join(repo_root, "backend", ".env"))

    if args.local_file:
        entries = fetch_waitlist_entries_local(args.local_file)
    else:
        supabase_url = os.environ.get("SUPABASE_URL", "").strip()
        service_key = os.environ.get("SUPABASE_SERVICE_KEY", "").strip()
        if not supabase_url or not service_key:
            print("ERROR: SUPABASE_URL and SUPABASE_SERVICE_KEY must be set.", file=sys.stderr)
            return 1
        entries = fetch_waitlist_entries_supabase(supabase_url, service_key)

    report = build_daily_report(entries) if args.mode == "daily" else build_weekly_report(entries)
    deliver_report(report, dry_run=args.dry_run)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
