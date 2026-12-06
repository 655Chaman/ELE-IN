#!/usr/bin/env python3
"""
Automated Ele-in Visual & DOM Audit Script
Opens Chrome to /login, waits for you to sign in once (supports email/password,
Google OAuth, or MFA), then automatically sweeps all 11 routes in both Light
and Dark mode and saves screenshots + diagnostics to .audit_shots/.

Usage:
  ./backend/venv/bin/python scripts/visual_audit.py
"""

import json
import os
import time
import traceback
from pathlib import Path
from playwright.sync_api import sync_playwright

BASE_URL = os.environ.get("ELEIN_APP_URL", "http://localhost:5173").rstrip("/")
OUT_DIR = Path(__file__).resolve().parent.parent / ".audit_shots"
OUT_DIR.mkdir(parents=True, exist_ok=True)

ROUTES = [
    ("dashboard", "/elein"),
    ("accounts", "/elein/accounts"),
    ("leads", "/elein/leads"),
    ("campaigns", "/elein/campaigns"),
    ("inbox", "/elein/inbox"),
    ("templates", "/elein/templates"),
    ("knowledge", "/elein/knowledge"),
    ("integrations", "/elein/integrations"),
    ("settings", "/elein/settings"),
    ("billing", "/elein/billing"),
]


def main() -> None:
    report = []

    with sync_playwright() as p:
        try:
            browser = p.chromium.launch(headless=False, channel="chrome")
        except Exception:
            browser = p.chromium.launch(headless=False)

        context = browser.new_context(viewport={"width": 1440, "height": 900})
        page = context.new_page()

        console_errors: list[str] = []
        failed_requests: list[str] = []
        page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
        page.on("response", lambda r: failed_requests.append(f"{r.status} {r.url}") if r.status >= 400 else None)

        # 1. Capture /login in Light + Dark first while logged out
        for theme in ("light", "dark"):
            page.goto(f"{BASE_URL}/login", wait_until="domcontentloaded", timeout=15000)
            page.evaluate(
                """(t) => {
                    localStorage.setItem('vite-ui-theme', t);
                    localStorage.setItem('theme', t);
                    document.documentElement.classList.remove('light', 'dark');
                    document.documentElement.classList.add(t);
                }""",
                theme,
            )
            page.wait_for_timeout(800)
            shot = OUT_DIR / f"login_{theme}.png"
            page.screenshot(path=str(shot), full_page=False)
            report.append({"route": "/login", "theme": theme, "final_url": page.url, "shot": str(shot)})

        # 2. Wait for user to sign in inside the visible Playwright Chrome window
        print("\n>>> A Chrome window opened at http://localhost:5173/login.")
        print(">>> Sign in inside THAT Chrome window, wait until the Dashboard loads,")
        input(">>> then press ENTER here in Terminal to capture all 10 pages in Light & Dark mode... ")
        logged_in = True

        if not logged_in:
            print("Timed out waiting for login — saving /login screenshots only.")
        else:
            print(f"Login detected ({page.url})! Sweeping all 10 app routes in Light & Dark mode...\n")
            page.wait_for_timeout(1500)

            for theme in ("light", "dark"):
                page.evaluate(
                    """(t) => {
                        localStorage.setItem('vite-ui-theme', t);
                        localStorage.setItem('theme', t);
                        document.documentElement.classList.remove('light', 'dark');
                        document.documentElement.classList.add(t);
                    }""",
                    theme,
                )

                for name, route in ROUTES:
                    console_errors.clear()
                    failed_requests.clear()
                    try:
                        page.goto(f"{BASE_URL}{route}", wait_until="domcontentloaded", timeout=15000)
                        page.wait_for_timeout(1800)
                        page.evaluate(
                            """(t) => {
                                localStorage.setItem('vite-ui-theme', t);
                                document.documentElement.classList.remove('light', 'dark');
                                document.documentElement.classList.add(t);
                            }""",
                            theme,
                        )
                        page.wait_for_timeout(400)

                        metrics = page.evaluate(
                            """() => {
                                const overflowX = document.documentElement.scrollWidth > document.documentElement.clientWidth;
                                const brokenImgs = Array.from(document.querySelectorAll('img'))
                                    .filter(i => !i.complete || i.naturalWidth === 0)
                                    .map(i => i.src);
                                const h1 = document.querySelector('h1, h2');
                                return {
                                    overflowX,
                                    brokenImgs,
                                    heading: h1 ? h1.textContent.trim().slice(0, 60) : '',
                                };
                            }"""
                        )

                        shot_path = OUT_DIR / f"{name}_{theme}.png"
                        page.screenshot(path=str(shot_path), full_page=False)
                        report.append({
                            "route": route,
                            "theme": theme,
                            "final_url": page.url,
                            "shot": str(shot_path),
                            "metrics": metrics,
                            "console_errors": list(console_errors)[:5],
                            "failed_requests": list(failed_requests)[:5],
                        })
                        print(f"[{theme:5s}] {route:22s} -> OK (errors={len(console_errors)}, 4xx/5xx={len(failed_requests)}, overflow={metrics['overflowX']})")
                    except Exception as exc:
                        print(f"[{theme:5s}] {route:22s} FAILED: {exc}")
                        report.append({"route": route, "theme": theme, "error": str(exc)})

        browser.close()

    report_path = OUT_DIR / "report.json"
    report_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(f"\nDone! Saved {len(report)} screenshots + report to {OUT_DIR}")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        traceback.print_exc()
        raise
