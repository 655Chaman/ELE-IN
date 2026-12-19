#!/usr/bin/env python3
"""Static UI hygiene, brand-token, and copy integrity gate for Ele-in frontend & motion assets."""

from __future__ import annotations

import glob
import json
import re
import sys
from pathlib import Path

FRONTEND_ROOTS = [
    "core/frontend",
    "campaigns",
    "admin",
    "leads",
    "accounts",
    "dashboard",
    "inbox",
    "integrations",
    "knowledge",
]

IGNORE_TEST_SUFFIXES = (".test.ts", ".test.tsx", ".spec.ts", ".spec.tsx")

BANNED_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("indigo_violet_purple_hex", re.compile(r"#(?:6366f1|4f46e5|818cf8|a855f7|8b5cf6)\b", re.I)),
    (
        "purple_indigo_tw_class",
        re.compile(r"\b(?:bg|text|border|from|via|to|ring)-(?:purple|indigo|violet)-\d+"),
    ),
    (
        "fictional_ai_model",
        re.compile(r"\b(?:DeepSeek V4 Pro|GPT-OS|Kimi k3|Nemotron 120B)\b"),
    ),
    ("personal_contact_email", re.compile(r"krdeeksha@gmail\.com", re.I)),
    ("autopilot_hype", re.compile(r"\b(?:on|full)\s+autopilot\b", re.I)),
    ("hardcoded_demo_password", re.compile(r"['\"]demo12345['\"]")),
    (
        "fake_telemetry_copy",
        re.compile(
            r"(?:99\.8% fleet health|Orbital Sender Mesh|Harmonic Sender|Elesium Lead Hygiene|Auto-halts on positive reply)"
        ),
    ),
    ("stale_billing_route", re.compile(r"navigate\(\s*['\"]/billing['\"]\s*\)")),
]


def iter_source_files() -> list[Path]:
    files: list[Path] = [Path("index.html")]
    for root in FRONTEND_ROOTS:
        for ext in ("ts", "tsx", "css", "html"):
            for match in glob.glob(f"{root}/**/*.{ext}", recursive=True):
                p = Path(match)
                if p.name.endswith(IGNORE_TEST_SUFFIXES):
                    continue
                files.append(p)
    for html in glob.glob("motion-graphics/*/index.html"):
        if "campaign-react-120fps" in html or "hero-drop" in html:
            continue
        files.append(Path(html))
    return sorted(set(files))


def main() -> int:
    failures: list[str] = []

    manifest_path = Path("public/manifest.webmanifest")
    if not manifest_path.is_file():
        failures.append("Missing public/manifest.webmanifest")
    else:
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            if not manifest.get("name") or not manifest.get("start_url"):
                failures.append("public/manifest.webmanifest missing required name or start_url")
        except json.JSONDecodeError as exc:
            failures.append(f"Invalid JSON in public/manifest.webmanifest: {exc}")

    lock_path = Path("package-lock.json")
    pkg_path = Path("package.json")
    if not lock_path.is_file() or not pkg_path.is_file():
        failures.append("package.json and package-lock.json must both exist")
    else:
        pkg = json.loads(pkg_path.read_text(encoding="utf-8"))
        lock = json.loads(lock_path.read_text(encoding="utf-8"))
        root_deps = lock.get("packages", {}).get("", {}).get("dependencies", {})
        if set(pkg.get("dependencies", {}).keys()) != set(root_deps.keys()):
            failures.append("package.json dependencies out of sync with package-lock.json")

    for path in iter_source_files():
        text = path.read_text(encoding="utf-8", errors="replace")
        for idx, line in enumerate(text.splitlines(), 1):
            for rule_name, pattern in BANNED_PATTERNS:
                if pattern.search(line):
                    failures.append(f"{path}:{idx}: [{rule_name}] {line.strip()[:120]}")

    if failures:
        print("UI hygiene gate FAILED:")
        for item in failures:
            print("  -", item)
        return 1

    print(f"UI hygiene gate passed ({len(iter_source_files())} files checked).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
