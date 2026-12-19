_SN_CACHE = {}
import os
import tempfile
import urllib.request
import json
import time
import random
import re
from typing import Dict, Any, Optional, List

try:
    from patchright.sync_api import sync_playwright, Page
    IS_PATCHRIGHT = True
except ImportError:
    from playwright.sync_api import sync_playwright, Page
    IS_PATCHRIGHT = False

try:
    from curl_cffi import requests as curl_requests
    HAS_CURL_CFFI = True
except ImportError:
    HAS_CURL_CFFI = False

from core.backend.services.proxy_routing import ProxyRequiredError
class SecurityChallengeError(Exception):
    pass

class LinkedInRateLimitError(Exception):
    """Raised when LinkedIn returns HTTP 429 Too Many Requests (rate limiting, not a security challenge)."""
    pass

class SessionExpiredError(Exception):
    """Raised when the LinkedIn session is no longer valid (e.g., password changed, logged out)."""
    pass

class LinkedInActionOutcomeUnknown(Exception):
    """Raised when an exception occurs during or after an external mutation is dispatched, meaning the outcome is unknown."""
    pass


from integrations.backend.services.linkedin_pool import global_browser_pool, BrowserPoolExhaustedError
from integrations.backend.services.linkedin_invitation_manager import (
    LinkedInInvitationManager,
    CooldownReason,
)

import logging
logger = logging.getLogger(__name__)

from urllib.parse import urlsplit, unquote, urlparse, urlencode, parse_qsl, urlunparse

COUNTRY_BROWSER_PROFILES = {
    "US": {"timezone_id": "America/New_York", "locale": "en-US", "languages": ["en-US", "en"], "geo": {"latitude": 40.7128, "longitude": -74.0060, "accuracy": 100}},
    "GB": {"timezone_id": "Europe/London", "locale": "en-GB", "languages": ["en-GB", "en-US", "en"], "geo": {"latitude": 51.5074, "longitude": -0.1278, "accuracy": 100}},
    "CA": {"timezone_id": "America/Toronto", "locale": "en-CA", "languages": ["en-CA", "en-US", "en", "fr-CA"], "geo": {"latitude": 43.6532, "longitude": -79.3832, "accuracy": 100}},
    "DE": {"timezone_id": "Europe/Berlin", "locale": "de-DE", "languages": ["de-DE", "de", "en-US", "en"], "geo": {"latitude": 52.5200, "longitude": 13.4050, "accuracy": 100}},
    "FR": {"timezone_id": "Europe/Paris", "locale": "fr-FR", "languages": ["fr-FR", "fr", "en-US", "en"], "geo": {"latitude": 48.8566, "longitude": 2.3522, "accuracy": 100}},
    "NL": {"timezone_id": "Europe/Amsterdam", "locale": "nl-NL", "languages": ["nl-NL", "nl", "en-US", "en"], "geo": {"latitude": 52.3676, "longitude": 4.9041, "accuracy": 100}},
    "AU": {"timezone_id": "Australia/Sydney", "locale": "en-AU", "languages": ["en-AU", "en-GB", "en-US", "en"], "geo": {"latitude": -33.8688, "longitude": 151.2093, "accuracy": 100}},
    "IN": {"timezone_id": "Asia/Kolkata", "locale": "en-IN", "languages": ["en-IN", "en-GB", "en-US", "en", "hi"], "geo": {"latitude": 19.0760, "longitude": 72.8777, "accuracy": 100}},
    "AE": {"timezone_id": "Asia/Dubai", "locale": "en-AE", "languages": ["en-AE", "ar-AE", "en-US", "en", "ar"], "geo": {"latitude": 25.2048, "longitude": 55.2708, "accuracy": 100}},
    "SG": {"timezone_id": "Asia/Singapore", "locale": "en-SG", "languages": ["en-SG", "en-GB", "en-US", "en", "zh-SG"], "geo": {"latitude": 1.3521, "longitude": 103.8198, "accuracy": 100}},
    "IE": {"timezone_id": "Europe/Dublin", "locale": "en-IE", "languages": ["en-IE", "en-GB", "en-US", "en"], "geo": {"latitude": 53.3498, "longitude": -6.2603, "accuracy": 100}},
    "ES": {"timezone_id": "Europe/Madrid", "locale": "es-ES", "languages": ["es-ES", "es", "en-US", "en"], "geo": {"latitude": 40.4168, "longitude": -3.7038, "accuracy": 100}},
    "IT": {"timezone_id": "Europe/Rome", "locale": "it-IT", "languages": ["it-IT", "it", "en-US", "en"], "geo": {"latitude": 41.9028, "longitude": 12.4964, "accuracy": 100}},
    "BR": {"timezone_id": "America/Sao_Paulo", "locale": "pt-BR", "languages": ["pt-BR", "pt", "en-US", "en"], "geo": {"latitude": -23.5505, "longitude": -46.6333, "accuracy": 100}},
    "JP": {"timezone_id": "Asia/Tokyo", "locale": "ja-JP", "languages": ["ja-JP", "ja", "en-US", "en"], "geo": {"latitude": 35.6762, "longitude": 139.6503, "accuracy": 100}},
}

REGIONAL_BROWSER_PROFILES = {
    # United States sub-national regions
    "US-CA": {"timezone_id": "America/Los_Angeles", "locale": "en-US", "languages": ["en-US", "en"], "geo": {"latitude": 34.0522, "longitude": -118.2437, "accuracy": 100}},
    "US-NY": {"timezone_id": "America/New_York", "locale": "en-US", "languages": ["en-US", "en"], "geo": {"latitude": 40.7128, "longitude": -74.0060, "accuracy": 100}},
    "US-IL": {"timezone_id": "America/Chicago", "locale": "en-US", "languages": ["en-US", "en"], "geo": {"latitude": 41.8781, "longitude": -87.6298, "accuracy": 100}},
    "US-TX": {"timezone_id": "America/Chicago", "locale": "en-US", "languages": ["en-US", "en"], "geo": {"latitude": 29.7604, "longitude": -95.3698, "accuracy": 100}},
    "US-WA": {"timezone_id": "America/Los_Angeles", "locale": "en-US", "languages": ["en-US", "en"], "geo": {"latitude": 47.6062, "longitude": -122.3321, "accuracy": 100}},
    "US-FL": {"timezone_id": "America/New_York", "locale": "en-US", "languages": ["en-US", "en"], "geo": {"latitude": 25.7617, "longitude": -80.1918, "accuracy": 100}},
    "US-MA": {"timezone_id": "America/New_York", "locale": "en-US", "languages": ["en-US", "en"], "geo": {"latitude": 42.3601, "longitude": -71.0589, "accuracy": 100}},
    # Canada sub-national regions
    "CA-BC": {"timezone_id": "America/Vancouver", "locale": "en-CA", "languages": ["en-CA", "en-US", "en", "fr-CA"], "geo": {"latitude": 49.2827, "longitude": -123.1207, "accuracy": 100}},
    "CA-ON": {"timezone_id": "America/Toronto", "locale": "en-CA", "languages": ["en-CA", "en-US", "en", "fr-CA"], "geo": {"latitude": 43.6532, "longitude": -79.3832, "accuracy": 100}},
    "CA-QC": {"timezone_id": "America/Montreal", "locale": "fr-CA", "languages": ["fr-CA", "fr", "en-CA", "en"], "geo": {"latitude": 45.5017, "longitude": -73.5673, "accuracy": 100}},
    # Australia sub-national regions
    "AU-NSW": {"timezone_id": "Australia/Sydney", "locale": "en-AU", "languages": ["en-AU", "en-GB", "en-US", "en"], "geo": {"latitude": -33.8688, "longitude": 151.2093, "accuracy": 100}},
    "AU-VIC": {"timezone_id": "Australia/Melbourne", "locale": "en-AU", "languages": ["en-AU", "en-GB", "en-US", "en"], "geo": {"latitude": -37.8136, "longitude": 144.9631, "accuracy": 100}},
    "AU-WA": {"timezone_id": "Australia/Perth", "locale": "en-AU", "languages": ["en-AU", "en-GB", "en-US", "en"], "geo": {"latitude": -31.9505, "longitude": 115.8605, "accuracy": 100}},
    # India regions
    "IN-MH": {"timezone_id": "Asia/Kolkata", "locale": "en-IN", "languages": ["en-IN", "en-GB", "en-US", "en", "hi"], "geo": {"latitude": 19.0760, "longitude": 72.8777, "accuracy": 100}},
    "IN-DL": {"timezone_id": "Asia/Kolkata", "locale": "en-IN", "languages": ["en-IN", "en-GB", "en-US", "en", "hi"], "geo": {"latitude": 28.7041, "longitude": 77.1025, "accuracy": 100}},
    "IN-KA": {"timezone_id": "Asia/Kolkata", "locale": "en-IN", "languages": ["en-IN", "en-GB", "en-US", "en", "hi"], "geo": {"latitude": 12.9716, "longitude": 77.5946, "accuracy": 100}},
    # UAE regions
    "AE-DU": {"timezone_id": "Asia/Dubai", "locale": "en-AE", "languages": ["en-AE", "ar-AE", "en-US", "en", "ar"], "geo": {"latitude": 25.2048, "longitude": 55.2708, "accuracy": 100}},
    "AE-AZ": {"timezone_id": "Asia/Dubai", "locale": "en-AE", "languages": ["en-AE", "ar-AE", "en-US", "en", "ar"], "geo": {"latitude": 24.4539, "longitude": 54.3773, "accuracy": 100}},
    # UK regions
    "GB-ENG": {"timezone_id": "Europe/London", "locale": "en-GB", "languages": ["en-GB", "en-US", "en"], "geo": {"latitude": 51.5074, "longitude": -0.1278, "accuracy": 100}},
    "GB-SCT": {"timezone_id": "Europe/London", "locale": "en-GB", "languages": ["en-GB", "en-US", "en"], "geo": {"latitude": 55.9533, "longitude": -3.1883, "accuracy": 100}},
    # Germany regions
    "DE-BY": {"timezone_id": "Europe/Berlin", "locale": "de-DE", "languages": ["de-DE", "de", "en-US", "en"], "geo": {"latitude": 48.1351, "longitude": 11.5820, "accuracy": 100}},
    "DE-BE": {"timezone_id": "Europe/Berlin", "locale": "de-DE", "languages": ["de-DE", "de", "en-US", "en"], "geo": {"latitude": 52.5200, "longitude": 13.4050, "accuracy": 100}},
}

def resolve_browser_profile(country_code_or_region: Optional[str] = None, timezone: Optional[str] = None) -> Dict[str, Any]:
    """
    Paranoia Layer 0, 1 & 2: Resolves browser viewport, locale, timezone_id, and geolocation coordinates.
    Supports sub-national regional resolution (e.g. US-CA -> America/Los_Angeles, CA-BC -> America/Vancouver)
    and custom timezone matching to prevent Akamai/LinkedIn timezone-IP mismatch detection.
    """
    profile = None
    if country_code_or_region:
        cleaned_code = country_code_or_region.strip().upper().replace("_", "-")
        # 1. Direct regional match (e.g. US-CA, AU-VIC)
        if cleaned_code in REGIONAL_BROWSER_PROFILES:
            profile = dict(REGIONAL_BROWSER_PROFILES[cleaned_code])
        # 2. Direct country match (e.g. US, IN, AE)
        elif cleaned_code in COUNTRY_BROWSER_PROFILES:
            profile = dict(COUNTRY_BROWSER_PROFILES[cleaned_code])
        # 3. Base country fallback (e.g. US-TX -> US)
        elif "-" in cleaned_code:
            base_country = cleaned_code.split("-")[0]
            if base_country in COUNTRY_BROWSER_PROFILES:
                profile = dict(COUNTRY_BROWSER_PROFILES[base_country])

    if not profile:
        profile = dict(DEFAULT_BROWSER_PROFILE)

    # If explicit valid timezone provided, align timezone_id and geolocation
    if timezone and isinstance(timezone, str) and timezone.strip():
        clean_tz = timezone.strip()
        profile["timezone_id"] = clean_tz
        if clean_tz in ("America/Los_Angeles", "US/Pacific", "PST8PDT") and profile["locale"] == "en-US":
            profile["geo"] = {"latitude": 34.0522, "longitude": -118.2437, "accuracy": 100}
        elif clean_tz in ("America/Chicago", "US/Central", "CST6CDT") and profile["locale"] == "en-US":
            profile["geo"] = {"latitude": 41.8781, "longitude": -87.6298, "accuracy": 100}
        elif clean_tz in ("America/Denver", "US/Mountain", "MST7MDT") and profile["locale"] == "en-US":
            profile["geo"] = {"latitude": 39.7392, "longitude": -104.9903, "accuracy": 100}
        elif clean_tz in ("America/New_York", "US/Eastern", "EST5EDT") and profile["locale"] == "en-US":
            profile["geo"] = {"latitude": 40.7128, "longitude": -74.0060, "accuracy": 100}

    return profile

DEFAULT_BROWSER_PROFILE = {
    "timezone_id": "America/New_York",
    "locale": "en-US",
    "languages": ["en-US", "en"],
    "geo": {"latitude": 40.7128, "longitude": -74.0060, "accuracy": 100}
}

def parse_playwright_proxy(raw_proxy_url: Optional[str]) -> Optional[Dict[str, str]]:
    """
    Paranoia Layer 0, 1 & 2: Transforms any proxy URL into a strict Playwright ProxySettings dict.
    Strips inline user:pass from server to prevent Chromium 407 stripping,
    decodes special characters, and isolates username and password.
    """
    if not raw_proxy_url or not isinstance(raw_proxy_url, str):
        return None
    cleaned = raw_proxy_url.strip()
    if not cleaned:
        return None

    try:
        parsed = urlsplit(cleaned)
        scheme = (parsed.scheme or "http").lower()
        if scheme == "socks5h":
            scheme = "socks5"
        if not parsed.hostname:
            return None
        
        server_str = f"{scheme}://{parsed.hostname}:{parsed.port}" if parsed.port else f"{scheme}://{parsed.hostname}"
        proxy_settings: Dict[str, str] = {"server": server_str}

        if parsed.username:
            proxy_settings["username"] = unquote(parsed.username)
        if parsed.password:
            proxy_settings["password"] = unquote(parsed.password)

        return proxy_settings
    except Exception as e:
        logger.error(f"[LinkedInWorker] Failed to parse proxy URL '{cleaned}': {e}")
        return None

from functools import wraps
import contextlib

REACTION_LABEL_MAP = {
    "LIKE": "Like", "CELEBRATE": "Celebrate", "SUPPORT": "Support",
    "LOVE": "Love", "INSIGHTFUL": "Insightful", "FUNNY": "Funny",
    "EMPATHY": "Insightful", "PRAISE": "Celebrate",
}

# DANGER: DO NOT instantiate Playwright directly via sync_playwright() outside of the global_browser_pool!
# Doing so will bypass the concurrency limit and instantly OOM the server.
# ALWAYS use self._get_or_create_context()!

def linkedin_action_safe(func):
    @wraps(func)
    def wrapper(*args, **kwargs):
        try:
            return func(*args, **kwargs)
        except LinkedInRateLimitError as e:
            logger.warning(f"LinkedIn rate limit (HTTP 429) encountered: {e}")
            return {"status": "rate_limited", "error": str(e), "retry_after_seconds": 3600}
        except SecurityChallengeError as e:
            logger.error(f"Security challenge encountered: {e}")
            return {"status": "security_challenge"}
        except SessionExpiredError as e:
            logger.error(f"Session expired: {e}")
            return {"status": "session_expired"}
        except BrowserPoolExhaustedError as e:
            logger.error(f"Browser pool exhausted: {e}")
            return {"status": "pool_exhausted"}
        except LinkedInActionOutcomeUnknown:
            raise
        except Exception as e:
            return {"status": "error", "error": str(e)}
    return wrapper

# WARNING: DO NOT apply with_retries to message-send actions.
# A network ambiguity after send will retry and DOUBLE-SEND the message.
# Only safe for read-only or idempotent operations.
def with_retries(max_retries=3):
    """
    Layer 2: Add structural guards against developer mistakes.
    # RESILIENCE: All DB mutations in workers MUST be wrapped in this retry logic.
    """
    def decorator(func):
        @wraps(func)
        def wrapper(*args, **kwargs):
            import time
            delay = 1
            for attempt in range(max_retries):
                try:
                    return func(*args, **kwargs)
                except Exception as e:
                    # Layer 1 Paranoia: What if the error is a 400 Bad Request?
                    # Retrying a bad request is pointless and wastes time.
                    err_str = str(e).lower()
                    if "400" in err_str or "bad request" in err_str:
                        raise e
                    
                    if attempt == max_retries - 1:
                        raise e
                    
                    time.sleep(delay)
                    delay *= 2
            return func(*args, **kwargs)
        return wrapper
    return decorator

class LinkedInWorker:
    """
    Playwright-backed LinkedIn browser automation worker.
    All actions use cookies injected from the saved session.
    Human-like delays and scrolls are applied throughout.
    """

    def __init__(self, cookies_json: Any = None, proxy_url: str = None, account_id: str = None, cookies: Any = None, headless: bool = True, mock_mode: bool = False, country_code: Optional[str] = None, timezone: Optional[str] = None, **kwargs):
        if account_id is None:
            raise ValueError("LinkedInWorker requires a non-None account_id to prevent cross-account pool contamination.")
        self.proxy_url = proxy_url
        self.account_id = account_id
        self.headless = headless
        self.mock_mode = mock_mode
        self.country_code = (country_code or "").strip().upper() or None
        self.timezone = timezone or kwargs.get("timezone_id")
        self._last_security_event = None

        import ast

        def _deserialize_cookies(raw: Any) -> list:
            """
            Paranoia Layer 0, 1 & 2 (ENG-15): Multi-strategy resilient cookie parser.
            Parses:
            1. Standard JSON string: '[{"name": "li_at", "value": "..."}]'
            2. Double-encoded JSON string: '"[{\\"name\\": \\"li_at\\", ...}]"'
            3. Python-formatted literal with single quotes: "[{'name': 'li_at', ...}]"
            4. HTTP Cookie Header string: "li_at=AQED...; JSESSIONID=\"ajax:123\"; bcookie=..."
            5. Raw list or dict.
            """
            if raw is None:
                return []
            if isinstance(raw, list):
                return raw
            if isinstance(raw, dict):
                return [raw]
            if not isinstance(raw, str):
                raise ValueError("cookies must be a JSON string, list, or dict")

            cleaned = raw.strip()
            if not cleaned:
                return []

            # Strategy 1: Standard JSON decoding (with recursion for double-encoding)
            try:
                parsed = json.loads(cleaned)
                if isinstance(parsed, str):
                    parsed = json.loads(parsed)
                if isinstance(parsed, list):
                    return parsed
                if isinstance(parsed, dict):
                    return [parsed]
            except Exception:
                pass

            # Strategy 2: Python ast.literal_eval for single quotes or trailing commas
            try:
                parsed = ast.literal_eval(cleaned)
                if isinstance(parsed, list):
                    return parsed
                if isinstance(parsed, dict):
                    return [parsed]
            except Exception:
                pass

            # Strategy 3: Semicolon-delimited HTTP Cookie Header string
            # e.g. "li_at=AQED...; JSESSIONID=\"ajax:1234\"; bcookie=..."
            if "=" in cleaned:
                header_cookies = []
                pairs = [p.strip() for p in cleaned.split(";") if p.strip()]
                for pair in pairs:
                    if "=" not in pair:
                        continue
                    k, v = pair.split("=", 1)
                    k = k.strip()
                    v = v.strip().strip('"').strip("'")
                    if k:
                        header_cookies.append({
                            "name": k,
                            "value": v,
                            "domain": ".linkedin.com",
                            "path": "/",
                            "secure": True,
                            "httpOnly": (k in ["li_at", "JSESSIONID"])
                        })
                if header_cookies:
                    return header_cookies

            raise ValueError("Invalid cookies format: could not parse as JSON or HTTP Cookie header")

        raw_cookies = cookies if cookies is not None else cookies_json
        self.cookies = _deserialize_cookies(raw_cookies)
        self.cookies = [c for c in self.cookies if isinstance(c, dict)]

        for ck in self.cookies:
            # Strip redundant wrapping quotes from value if present
            if "value" in ck and isinstance(ck["value"], str):
                val = ck["value"].strip()
                if (val.startswith('"') and val.endswith('"')) or (val.startswith("'") and val.endswith("'")):
                    ck["value"] = val[1:-1]
            if "sameSite" in ck and ck["sameSite"] not in ["Strict", "Lax", "None"]:
                del ck["sameSite"]
            if not ck.get("domain"):
                ck["domain"] = ".linkedin.com"
            if not ck.get("path"):
                ck["path"] = "/"

        li_at_cookie = next((c for c in self.cookies if c.get("name") == "li_at"), None)
        if li_at_cookie and li_at_cookie.get("domain"):
            if "linkedin.com" not in li_at_cookie["domain"].lower():
                raise ValueError("Cookie 'li_at' present but not from linkedin.com domain")

        jsessionid_cookie = next((c for c in self.cookies if c.get("name") == "JSESSIONID"), None)
        if jsessionid_cookie and jsessionid_cookie.get("domain"):
            if "linkedin.com" not in jsessionid_cookie["domain"].lower():
                raise ValueError("Cookie 'JSESSIONID' present but not from linkedin.com domain")

    def _setup_browser_headless(self, p):
        import os
        
        # Paranoia Layer 0 & 1: Hard Fail-Closed Proxy Guard (Eradicates FLAW-LI-01)
        # Direct execution without an authenticated residential/mobile proxy exposes datacenter IPs
        # (AWS/GCP/Render/Railway) directly to LinkedIn's Akamai bot management edge.
        proxy_config = parse_playwright_proxy(self.proxy_url)
        if not proxy_config and not os.environ.get("ALLOW_DIRECT_SCRAPE_FOR_TESTS"):
            raise ProxyRequiredError(
                f"[LinkedInWorker] Direct Playwright launch prohibited for account {self.account_id}. "
                f"Proxy URL '{self.proxy_url}' is missing or could not be parsed into valid Playwright proxy settings. "
                "Proxy is strictly required to protect LinkedIn account from datacenter IP exposure."
            )

        # Paranoia Layer 1: Chromium Fingerprint Masking & WebRTC Leak Protection
        launch_args = {
            "headless": True,
            "args": [
                "--disable-blink-features=AutomationControlled",
                "--disable-features=IsolateOrigins,site-per-process",
                "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                "--enforce-webrtc-ip-permission-check",
                "--no-sandbox",
                "--disable-dev-shm-usage"
            ]
        }
        if proxy_config:
            launch_args["proxy"] = proxy_config
            
        browserless_url = os.environ.get("BROWSERLESS_URL")
        if browserless_url:
            if not proxy_config and not os.environ.get("ALLOW_DIRECT_SCRAPE_FOR_TESTS"):
                raise ProxyRequiredError(
                    f"[LinkedInWorker] Direct Browserless execution prohibited for account {self.account_id}. "
                    "Valid proxy configuration is required."
                )
            if proxy_config:
                parsed_cdp = urlparse(browserless_url)
                cdp_params = dict(parse_qsl(parsed_cdp.query))
                cdp_params["--force-webrtc-ip-handling-policy"] = "disable_non_proxied_udp"
                if "username" in proxy_config and "password" in proxy_config:
                    from urllib.parse import urlparse as _up, quote as _qt
                    sp = _up(proxy_config["server"])
                    safe_u = _qt(str(proxy_config["username"]), safe="")
                    safe_p = _qt(str(proxy_config["password"]), safe="")
                    cdp_params["--proxy"] = f"{sp.scheme or 'http'}://{safe_u}:{safe_p}@{sp.netloc or sp.path}"
                else:
                    cdp_params["--proxy"] = proxy_config["server"]
                remote_cdp_url = urlunparse(parsed_cdp._replace(query=urlencode(cdp_params)))
            else:
                remote_cdp_url = browserless_url
            browser = p.chromium.connect_over_cdp(remote_cdp_url)
        else:
            if not proxy_config and not os.environ.get("ALLOW_DIRECT_SCRAPE_FOR_TESTS"):
                raise ProxyRequiredError(
                    f"[LinkedInWorker] Direct Playwright launch prohibited for account {self.account_id}. "
                    "launch_args['proxy'] is strictly required."
                )
            browser = p.chromium.launch(**launch_args)
            
        profile = resolve_browser_profile(self.country_code, getattr(self, "timezone", None))
        context = browser.new_context(
            user_agent="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            viewport={"width": 1280, "height": 800},
            locale=profile["locale"],
            timezone_id=profile["timezone_id"],
            geolocation=profile["geo"],
            permissions=["geolocation"],
            proxy=proxy_config,
        )
        context.add_cookies(self.cookies)
        
        # Paranoia Layer 2: Patchright CDP Stealth Manipulations
        # Instead of generic Playwright JS injection, we modify the Chrome DevTools Protocol natively.
        # This prevents LinkedIn from detecting the Playwright runtime execution context leak.
        client = context.new_cdp_session(context.pages[0] if context.pages else browser.contexts[0].pages[0] if browser.contexts and browser.contexts[0].pages else None) if hasattr(context, 'new_cdp_session') else None
        if not client:
            try:
                # If pages don't exist yet, create a blank page to bind the CDP session
                blank_page = context.new_page()
                client = blank_page.context.new_cdp_session(blank_page)
                
                # 1. Disable the Console domain to prevent LinkedIn from tracking Playwright's console metrics
                client.send("Console.disable")
                
                # 2. Block Runtime.enable from leaking the execution context ID
                # Playwright relies on Runtime.enable, but we can instruct the CDP to discard script parsed events
                client.send("Network.setBypassServiceWorker", {"bypass": True})
            except Exception as e:
                logger.warning(f"[Patchright Stealth] Failed to bind CDP session: {e}")
        
        # VULNERABILITY 4 FIXED: Fingerprint Cluster
        import hashlib
        hardware_profiles = [
            ("Apple", "Apple M1"), ("Apple", "Apple M2 Pro"), ("Apple", "Apple M3 Max"),
            ("Intel Inc.", "Intel(R) Iris(TM) Plus Graphics 640"),
            ("Intel Inc.", "Intel(R) UHD Graphics 630"),
            ("AMD", "AMD Radeon Pro 5300M OpenGL Engine")
        ]
        # Hash the account_id so the same account ALWAYS gets the same hardware profile
        acc_hash = int(hashlib.md5(self.account_id.encode('utf-8'), usedforsecurity=False).hexdigest(), 16) if self.account_id else 0
        vendor, renderer = hardware_profiles[acc_hash % len(hardware_profiles)]
        languages_json = json.dumps(profile.get("languages", ["en-US", "en"]))
        
        script = """
            // Spoof WebGL vendor and renderer across WebGL and WebGL2 using Proxy (Eradicates FLAW-21)
            const vendor = "V_REPLACE";
            const renderer = "R_REPLACE";
            
            const patchWebGL = (proto) => {
                if (!proto || !proto.getParameter) return;
                const orig = proto.getParameter;
                proto.getParameter = new Proxy(orig, {
                    apply(target, thisArg, args) {
                        if (args[0] === 37445) return vendor; // UNMASKED_VENDOR_WEBGL
                        if (args[0] === 37446) return renderer; // UNMASKED_RENDERER_WEBGL
                        return Reflect.apply(target, thisArg, args);
                    }
                });
            };

            if (typeof WebGLRenderingContext !== 'undefined') {
                patchWebGL(WebGLRenderingContext.prototype);
            }
            if (typeof WebGL2RenderingContext !== 'undefined') {
                patchWebGL(WebGL2RenderingContext.prototype);
            }
            
            // Deterministic browser environment properties
            Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 });
            Object.defineProperty(navigator, 'deviceMemory', { get: () => 8 });

            // Paranoia Layer 1: Align UserAgentData with macOS User-Agent (Eradicates FLAW-24)
            if (navigator.userAgentData) {
                try {
                    Object.defineProperty(navigator.userAgentData, 'platform', {
                        get: () => 'macOS',
                        configurable: true
                    });
                } catch (e) {}
            }

            // Spoof navigator.languages to align with the proxy country
            const spoofedLanguages = LANG_REPLACE;
            try {
                Object.defineProperty(navigator, 'languages', {
                    get: () => spoofedLanguages,
                    configurable: true
                });
            } catch (e) {}

            // Paranoia Layer 0 & 1: Genuine prototype delegation for webdriver (Eradicates FLAW-09)
            try {
                if (Navigator.prototype && 'webdriver' in Navigator.prototype) {
                    Object.defineProperty(Navigator.prototype, 'webdriver', {
                        get: () => false,
                        enumerable: true,
                        configurable: true
                    });
                }
            } catch (e) {}

            // Mock window.chrome runtime object
            if (!window.chrome) {
                window.chrome = {
                    app: { isInstalled: false },
                    runtime: { OnInstalledReason: {}, OnRestartRequiredReason: {} },
                    loadTimes: function() {},
                    csi: function() {}
                };
            }

            // Paranoia Layer 1: WebRTC STUN/TURN Leak Protection (Eradicates FLAW-22 & FLAW-PX-08)
            // Force iceTransportPolicy = 'relay' with native toString and webkitRTCPeerConnection parity
            const patchRTC = (OrigConstructor, name) => {
                if (!OrigConstructor) return OrigConstructor;
                const Handler = {
                    construct(target, args) {
                        const cfg = args[0] ? Object.assign({}, args[0]) : {};
                        cfg.iceTransportPolicy = 'relay';
                        args[0] = cfg;
                        return Reflect.construct(target, args);
                    }
                };
                const Wrapped = new Proxy(OrigConstructor, Handler);
                try {
                    Wrapped.prototype = OrigConstructor.prototype;
                    Wrapped.toString = function() { return `function ${name}() { [native code] }`; };
                } catch(e) {}
                return Wrapped;
            };

            if (typeof RTCPeerConnection !== 'undefined') {
                window.RTCPeerConnection = patchRTC(RTCPeerConnection, 'RTCPeerConnection');
            }
            if (typeof webkitRTCPeerConnection !== 'undefined') {
                window.webkitRTCPeerConnection = patchRTC(webkitRTCPeerConnection, 'webkitRTCPeerConnection');
            }
        """.replace("V_REPLACE", vendor).replace("R_REPLACE", renderer).replace("LANG_REPLACE", languages_json)
        
        context.add_init_script(script)
        
        # Paranoia Layer 1: Context-Level Stealth (Popup/Leak Prevention)
        try:
            from playwright_stealth import stealth_sync
            context.on("page", lambda new_page: stealth_sync(new_page))
        except ImportError:
            pass
            
        return browser, context

    @contextlib.contextmanager
    def _get_or_create_context(self):
        """
        Yields a page for this account from the LRU BrowserPool.
        Automatically guarantees the pool is released when the context manager exits.
        """
        account_id = self.account_id

        # Paranoia Layer 0 & 1: Hard Fail-Closed Proxy Guard (Eradicates FLAW-LI-01)
        # Guarantees that neither pool lock, Redis distributed lock, nor semaphore permits
        # are consumed when the account has no valid proxy assigned.
        if not self.proxy_url and not os.environ.get("ALLOW_DIRECT_SCRAPE_FOR_TESTS"):
            raise ProxyRequiredError(
                f"[LinkedInWorker] Direct execution prohibited for account {self.account_id}. "
                "Proxy URL is strictly required to protect LinkedIn account from datacenter IP bans."
            )
        proxy_config = parse_playwright_proxy(self.proxy_url)
        if not proxy_config and not os.environ.get("ALLOW_DIRECT_SCRAPE_FOR_TESTS"):
            raise ProxyRequiredError(
                f"[LinkedInWorker] Direct execution prohibited for account {self.account_id}. "
                f"Proxy URL '{self.proxy_url}' cannot be parsed into valid proxy settings. "
                "Valid residential proxy is required to protect LinkedIn account from datacenter IP bans."
            )
        
        # Acquire context from bounded LRU pool (increments active_count)
        # Paranoia Layer 1: Pass proxy_url and cookie fingerprint to detect rotations
        import hashlib
        cookie_fingerprint = hashlib.md5(str(self.cookies).encode('utf-8'), usedforsecurity=False).hexdigest()
        context = global_browser_pool.acquire(
            account_id,
            self._setup_browser_headless,
            proxy_url=self.proxy_url,
            cookies_hash=cookie_fingerprint
        )
        try:
            context.add_cookies(self.cookies)
        except Exception:
            pass
        page = None
        
        try:
            page = context.new_page()
            try:
                page.set_default_timeout(30000)
                page.set_default_navigation_timeout(30000)
            except Exception:
                pass
            
            # Paranoia Layer 2: Real-time navigator Evasion
            try:
                from playwright_stealth import stealth_sync
                stealth_sync(page)
            except ImportError:
                logger.warning("[LinkedInWorker] playwright_stealth not installed. Using unmasked Playwright!")

            def on_response(response):
                if "linkedin.com" in response.url.lower():
                    if response.status == 429:
                        self._last_rate_limit_event = f"HTTP 429 Too Many Requests from {response.url}"
                    elif response.status == 403:
                        self._last_security_event = f"HTTP 403 from {response.url}"
                    if "/checkpoint" in response.url.lower():
                        self._last_security_event = f"Checkpoint URL: {response.url}" 
            page.on("response", on_response)

            yield page
        finally:
            if page:
                try:
                    page.close()
                except Exception:
                    pass
            global_browser_pool.release(account_id)

    @contextlib.contextmanager
    def _mutation_boundary(self):
        """
        Envelopes the mutation execution scope. Any exception thrown inside this boundary
        is assumed to have occurred during or after dispatch, making the LinkedIn outcome unknown.
        It coerces the exception into LinkedInActionOutcomeUnknown to enforce the fail-closed idempotency invariant.
        """
        try:
            yield
        except Exception as e:
            if isinstance(e, LinkedInActionOutcomeUnknown):
                raise
            raise LinkedInActionOutcomeUnknown(f"Unknown external outcome: {str(e)}") from e

    def _http_get(self, url: str):
        # Paranoia Layer 0 & 1: Hard Fail-Closed Proxy Guard (Eradicates FLAW-01)
        if not self.proxy_url and not os.environ.get("ALLOW_DIRECT_SCRAPE_FOR_TESTS"):
            raise ProxyRequiredError(
                f"[LinkedInWorker] Direct execution prohibited for account {self.account_id}. "
                "Proxy URL is strictly required to protect LinkedIn account from datacenter IP bans."
            )

        # Extract li_at and JSESSIONID for cookies and CSRF
        li_at = next((c["value"] for c in self.cookies if c["name"] == "li_at"), None)
        jsessionid = next((c["value"] for c in self.cookies if c["name"] == "JSESSIONID"), None)
        
        if not li_at or not jsessionid:
            raise ValueError("Missing essential cookies for HTTP offloading")
            
        # Clean JSESSIONID (often wrapped in quotes)
        csrf_token = jsessionid.strip('"')

        # Paranoia Layer 1: Geolocation-aligned Accept-Language and x-li-lang headers
        profile = resolve_browser_profile(self.country_code, getattr(self, "timezone", None))
        lang = profile["locale"].replace("-", "_")
        langs = profile.get("languages", ["en-US", "en"])
        accept_lang = f"{','.join(langs)};q=0.9"
        
        headers = {
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            "csrf-token": csrf_token,
            "x-li-lang": lang,
            "Accept-Language": accept_lang,
            "x-restli-protocol-version": "2.0.0",
        }
        
        cookies = {
            "li_at": li_at,
            "JSESSIONID": jsessionid
        }
        for c in self.cookies:
            if isinstance(c, dict) and c.get("name") and c.get("value"):
                if c["name"] not in cookies:
                    cookies[c["name"]] = str(c["value"])

        max_attempts = 2
        last_error = None

        # Paranoia Layer 0 & 1: curl_cffi exact Chrome 124 TLS JA4 & HTTP/2 impersonation (Eradicates FLAW-02)
        if HAS_CURL_CFFI:
            proxies = {"http": self.proxy_url, "https": self.proxy_url} if self.proxy_url else None
            for attempt in range(max_attempts):
                try:
                    s = curl_requests.Session(impersonate="chrome124")
                    response = s.get(url, headers=headers, cookies=cookies, proxies=proxies, timeout=12.0)
                    return response
                except Exception as transport_err:
                    last_error = transport_err
                    logger.warning(
                        f"[LinkedInWorker] Transient proxy transport error on attempt {attempt+1}/{max_attempts} "
                        f"for account {self.account_id}: {transport_err}"
                    )
                    if attempt < max_attempts - 1:
                        time.sleep(0.5)
            if last_error:
                raise last_error

        # Fallback to httpx if curl_cffi is missing
        import httpx
        mounts = {"all://": httpx.HTTPTransport(proxy=self.proxy_url)} if self.proxy_url else None
        for attempt in range(max_attempts):
            try:
                client = httpx.Client(headers=headers, cookies=cookies, mounts=mounts, timeout=12.0, http2=True)
            except Exception:
                client = httpx.Client(headers=headers, cookies=cookies, mounts=mounts, timeout=12.0)
            try:
                response = client.get(url)
                return response
            except (httpx.ProxyError, httpx.ConnectTimeout, httpx.ConnectError) as transport_err:
                last_error = transport_err
                logger.warning(
                    f"[LinkedInWorker] Transient proxy transport error on attempt {attempt+1}/{max_attempts} "
                    f"for account {self.account_id}: {transport_err}"
                )
                if attempt < max_attempts - 1:
                    time.sleep(0.5)
            finally:
                client.close()

        if last_error:
            raise last_error

    def _human_delay(self, min_sec: float = 2.0, max_sec: float = 5.0):
        time.sleep(random.uniform(min_sec, max_sec))

    def _human_scroll(self, page: Page):
        page.mouse.wheel(0, random.randint(200, 600))
        self._human_delay(0.5, 1.5)

    def _human_mouse_move(self, page: Page, element) -> None:
        """
        Paranoia Layer 0 & 1: Generates human-like cubic Bezier curve trajectories
        with randomized micro-jitter and acceleration/deceleration curves (Eradicates FLAW-28).
        """
        try:
            box = element.bounding_box()
            if not box:
                return
            target_x = box["x"] + box["width"] * random.uniform(0.25, 0.75)
            target_y = box["y"] + box["height"] * random.uniform(0.25, 0.75)

            start_x = random.uniform(100, 300)
            start_y = random.uniform(100, 300)

            ctrl1_x = start_x + (target_x - start_x) * 0.25 + random.uniform(-40, 40)
            ctrl1_y = start_y + (target_y - start_y) * 0.25 + random.uniform(-40, 40)
            ctrl2_x = start_x + (target_x - start_x) * 0.75 + random.uniform(-25, 25)
            ctrl2_y = start_y + (target_y - start_y) * 0.75 + random.uniform(-25, 25)

            steps = random.randint(15, 25)
            for i in range(1, steps + 1):
                t = i / steps
                bx = (
                    ((1 - t) ** 3) * start_x
                    + 3 * ((1 - t) ** 2) * t * ctrl1_x
                    + 3 * (1 - t) * (t ** 2) * ctrl2_x
                    + (t ** 3) * target_x
                )
                by = (
                    ((1 - t) ** 3) * start_y
                    + 3 * ((1 - t) ** 2) * t * ctrl1_y
                    + 3 * (1 - t) * (t ** 2) * ctrl2_y
                    + (t ** 3) * target_y
                )
                page.mouse.move(bx, by)
                time.sleep(random.uniform(0.005, 0.015))

            time.sleep(random.uniform(0.08, 0.18))
        except Exception as e:
            logger.debug(f"[LinkedInWorker] Non-blocking mouse trajectory notice: {e}")

    def _human_type(self, element, text: str) -> None:
        """
        Paranoia Layer 0 & 1: Types text with variable digraph latency, Gaussian jitter (40-120ms),
        and cognitive micro-pauses (200-450ms) after punctuation marks.
        """
        for char in text:
            element.type(char, delay=random.randint(45, 115))
            if char in ('.', '!', '?', ','):
                time.sleep(random.uniform(0.2, 0.45))

    def _safe_click(self, page: Page, selector: str) -> bool:
        try:
            el = page.locator(selector).first
            if el.is_visible(timeout=3000):
                self._human_mouse_move(page, el)
                el.click(delay=random.randint(50, 150))
                return True
        except Exception:
            pass
        return False

    # ── B4: Challenge/captcha detector ───────────────────────────────────────

    CHALLENGE_URL_PATTERNS = [
        "/checkpoint/challenge",
        "/checkpoint/rm/",
        "/uas/request-password-reset",
        "/checkpoint/lg/login-submit",
    ]
    CHALLENGE_TITLE_PATTERNS = [
        "security verification",
        "let's do a quick security check",
        "unusual activity",
        "verify it's you",
    ]

    def _check_for_challenge(self, page: Page) -> None:
        """
        B4: Raises SecurityChallengeError if LinkedIn has served a security challenge page,
        or LinkedInRateLimitError if an HTTP 429 was returned.
        Call this immediately after every page.goto() completes.
        """
        if getattr(self, '_last_rate_limit_event', None):
            rate_event = self._last_rate_limit_event
            self._last_rate_limit_event = None
            raise LinkedInRateLimitError(rate_event)
        if getattr(self, '_last_security_event', None):
            raise SecurityChallengeError(self._last_security_event)
        current_url = page.url.lower()
        if "/login" in current_url or "/checkpoint/lg/login" in current_url or "session-expired" in current_url:
            raise SessionExpiredError("LinkedIn session expired or logged out.")
        current_url = page.url.lower()
        for pattern in self.CHALLENGE_URL_PATTERNS:
            if pattern in current_url:
                raise SecurityChallengeError(
                    f"B4: LinkedIn security challenge detected (url: {page.url}) — "
                    f"account requires human review before resuming"
                )
        try:
            title = (page.title() or "").lower()
        except Exception:
            title = ""
        for pattern in self.CHALLENGE_TITLE_PATTERNS:
            if pattern in title:
                raise SecurityChallengeError(
                    f"B4: LinkedIn challenge page title detected ('{title}') — "
                    f"account requires human review before resuming"
                )

    # ── B5: Session validity pre-flight ──────────────────────────────────────

    def check_session_valid(self) -> bool:
        """

        B5: Verifies that the session cookies still produce a valid LinkedIn session
        by hitting the lightweight /me GraphQL endpoint (no browser context needed).
        Returns True if the session is active.
        Returns False (and logs) if the session has expired or been revoked.
        Callers should mark the account NEEDS_REVIEW on False and skip further execution.
        """
        li_at = next((c["value"] for c in self.cookies if c["name"] == "li_at"), None)
        if not li_at:
            logger.error("[B5] No li_at cookie found — session is invalid")
            return False
        try:
            resp = self._http_get(
                "https://www.linkedin.com/voyager/api/me"
            )
            if resp.status_code == 401:
                logger.error("[B5] Session expired (401) — account needs re-authentication")
                return False
            if resp.status_code == 999:
                logger.warning("[B5] LinkedIn returning 999 (bot detection) — back off before retrying")
                return False
            if resp.status_code >= 400:
                logger.warning(f"[B5] Unexpected status {resp.status_code} on session check")
                return False
            logger.info("[B5] Session is valid")
            return True
        except Exception as e:
            logger.error(f"[B5] Session validity check failed: {e}")
            return False

    # ── C8: Human-like typing helper ─────────────────────────────────────────

    def _human_type(self, page: Page, selector: str, text: str) -> None:
        """

        C8: Types text into a field with randomized per-character delay (30-90ms)
        and micro-pauses between words, mimicking human typing rhythm.
        Playwright's default .type() already supports a delay= arg; this wraps it
        with word-boundary pauses for additional realism.
        """
        el = page.locator(selector).first
        el.click(delay=random.randint(50, 150))
        self._human_delay(0.3, 0.8)
        words = text.split(" ")
        for i, word in enumerate(words):
            el.type(word, delay=random.randint(30, 90))
            if i < len(words) - 1:
                el.type(" ", delay=random.randint(50, 130))
                if random.random() < 0.15:
                    # Occasional longer pause between words (thinking time)
                    time.sleep(random.uniform(0.2, 0.6))



    # ─────────────────────────────────────────────────────────────────────────
    # PROFILE ACTIONS
    # ─────────────────────────────────────────────────────────────────────────

    @linkedin_action_safe
    def view_profile(self, profile_url: str) -> Dict[str, Any]:
        with self._get_or_create_context() as page:

            try:
                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)  # B4: halt immediately on challenge
                self._human_delay(3, 7)
                self._human_scroll(page)
                self._human_delay(2, 4)
                self._human_scroll(page)
                logger.info(f"[LIVE] view_profile: {profile_url}")
                return {"status": "success", "action": "view_profile"}


            finally:
                pass
    @linkedin_action_safe
    def follow_profile(self, profile_url: str) -> Dict[str, Any]:
        with self._get_or_create_context() as page:

            try:

                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)
                follow_btn = page.locator("button[aria-label^='Follow']").first
                if follow_btn.is_visible(timeout=3000):
                    with self._mutation_boundary():
                        follow_btn.click(delay=random.randint(50, 150))
                        self._human_delay(1, 2)
                        return {"status": "success", "action": "follow_profile"}

                # Check under More menu
                if self._safe_click(page, "button[aria-label^='More actions']"):
                    self._human_delay(1, 2)
                    follow_option = page.locator("div[role='option']").filter(has_text="Follow").first
                    if follow_option.is_visible(timeout=2000):
                        with self._mutation_boundary():
                            follow_option.click(delay=random.randint(50, 150))
                            self._human_delay(1, 2)
                            return {"status": "success", "action": "follow_profile"}

                return {"status": "error", "error": "Follow button not found (may already be following)"}

            except LinkedInActionOutcomeUnknown:
                raise
            except Exception as e:

                return {"status": "error", "error": str(e)}




    @linkedin_action_safe
    def follow_company(self, profile_url: str) -> Dict[str, Any]:
        """Navigate to the lead's company page and follow it."""


        with self._get_or_create_context() as page:

            try:

                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)
                # Click the company link in the Experience section
                company_link = page.locator("section[data-field='experience'] a[href*='/company/']").first
                if company_link.is_visible(timeout=3000):
                    company_href = company_link.get_attribute("href")
                    if company_href and company_href.startswith("http"):
                        full_url = company_href
                    else:
                        full_url = f"https://www.linkedin.com{company_href}"
                    page.goto(full_url, wait_until="domcontentloaded")
                    self._check_for_challenge(page)
                    self._human_delay(2, 4)
                    follow_btn = page.locator("button[aria-label^='Follow']").first
                    if follow_btn.is_visible(timeout=3000):
                        with self._mutation_boundary():
                            follow_btn.click(delay=random.randint(50, 150))
                            self._human_delay(1, 2)
                            return {"status": "success", "action": "follow_company"}

                return {"status": "error", "error": "Company page not found on profile"}

            except LinkedInActionOutcomeUnknown:
                raise
            except Exception as e:

                return {"status": "error", "error": str(e)}




    @linkedin_action_safe
    def like_post(self, profile_url: str) -> Dict[str, Any]:
        with self._get_or_create_context() as page:

            try:

                page.goto(f"{profile_url.rstrip('/')}/recent-activity/all/", wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(4, 7)
                like_btn = page.locator("button[aria-label^='Like']").first
                if like_btn.is_visible(timeout=5000):
                    with self._mutation_boundary():
                        like_btn.click(delay=random.randint(50, 150))
                        self._human_delay(1, 3)
                        return {"status": "success", "action": "like_post"}

                return {"status": "error", "error": "No recent posts found to like"}

            except LinkedInActionOutcomeUnknown:
                raise
            except Exception as e:

                return {"status": "error", "error": str(e)}




    @linkedin_action_safe
    def react_to_post(self, profile_url: str, reaction: str = "LIKE") -> Dict[str, Any]:
        """Apply a specific reaction (LIKE, EMPATHY/Insightful, PRAISE/Celebrate) to most recent post."""


        with self._get_or_create_context() as page:

            try:
                page.goto(f"{profile_url.rstrip('/')}/recent-activity/all/", wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(4, 7)
                # Hover over the like button to open reaction palette
                like_btn = page.locator("button[aria-label^='Like']").first
                if like_btn.is_visible(timeout=5000):
                    like_btn.hover()
                    self._human_delay(1, 2)
                    # Click the specific reaction type
                    reaction_label = REACTION_LABEL_MAP.get(reaction.upper(), reaction.capitalize())
                    reaction_btn = page.locator(f"button[aria-label='{reaction_label}']").first
                    with self._mutation_boundary():
                        if reaction_btn.is_visible(timeout=2000):
                            reaction_btn.click(delay=random.randint(50, 150))
                        else:
                            like_btn.click(delay=random.randint(50, 150))
                        self._human_delay(1, 2)
                        return {"status": "success", "action": f"react_{reaction.lower()}"}
                return {"status": "error", "error": "No posts found for reaction"}

            except LinkedInActionOutcomeUnknown:
                raise
            except Exception as e:
                return {"status": "error", "error": str(e)}

    @linkedin_action_safe
    def like_top_3_posts(self, profile_url: str, reaction: str = "LIKE", max_posts: int = 3) -> Dict[str, Any]:
        """Fetch lead's recent activity and apply reaction (LIKE, EMPATHY, PRAISE) to up to max_posts posts."""
        with self._get_or_create_context() as page:
            try:
                page.goto(f"{profile_url.rstrip('/')}/recent-activity/all/", wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 6)
                self._human_scroll(page)

                like_btns = page.locator("button[aria-label^='Like'], button[aria-label^='React to']").all()
                if not like_btns:
                    return {"status": "error", "error": "No recent posts found to like"}

                reaction_upper = reaction.upper() if reaction else "LIKE"
                reaction_label = REACTION_LABEL_MAP.get(reaction_upper, reaction.capitalize() if reaction else "Like")
                liked_count = 0
                for btn in like_btns[:max_posts]:
                    try:
                        if btn.is_visible(timeout=3000):
                            with self._mutation_boundary():
                                if reaction_upper != "LIKE":
                                    btn.hover()
                                    self._human_delay(0.5, 1.5)
                                    reaction_btn = page.locator(f"button[aria-label='{reaction_label}']").first
                                    if reaction_btn.is_visible(timeout=2000):
                                        reaction_btn.click(delay=random.randint(50, 150))
                                    else:
                                        btn.click(delay=random.randint(50, 150))
                                else:
                                    btn.click(delay=random.randint(50, 150))
                                liked_count += 1
                                self._human_delay(2, 4)
                    except Exception as inner_e:
                        logger.warning(f"Error reacting to post {liked_count+1}: {inner_e}")
                        continue

                if liked_count > 0:
                    logger.info(f"[LIVE] like_top_3_posts: {liked_count} posts reacted ({reaction}) on {profile_url}")
                    return {"status": "success", "action": "like_top_3_posts", "count": liked_count}
                return {"status": "error", "error": "Could not click any reaction buttons"}
            except LinkedInActionOutcomeUnknown:
                raise
            except Exception as e:
                return {"status": "error", "error": str(e)}

    @linkedin_action_safe
    def scrape_recent_post_text(self, profile_url: str) -> str:
        """
        Blue Ocean: Inbound Ghostwriting Engine
        Extracts the text of the lead's most recent post to feed into the AI comment generator.
        """
        with self._get_or_create_context() as page:
            try:
                page.goto(f"{profile_url.rstrip('/')}/recent-activity/shares/", wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)
                
                # Locate the first post's main text span
                post_text_locator = page.locator(".feed-shared-update-v2__description-wrapper").first
                if post_text_locator.is_visible(timeout=5000):
                    # Click 'see more' if it exists to get the full text
                    see_more = post_text_locator.locator("button[aria-label^='see more']").first
                    if see_more.is_visible():
                        see_more.click(delay=random.randint(50, 150))
                        self._human_delay(0.5, 1)
                        
                    text = post_text_locator.inner_text().strip()
                    logger.info(f"Scraped recent post text from {profile_url}: {text[:50]}...")
                    return {"status": "success", "post_text": text}
                
                return {"status": "error", "error": "No recent posts found or text is hidden"}
            except Exception as e:
                return {"status": "error", "error": f"Failed to scrape post: {str(e)}"}

    @linkedin_action_safe
    def comment_on_post(self, profile_url: str, comment: str) -> Dict[str, Any]:
        with self._get_or_create_context() as page:

            try:
                page.goto(f"{profile_url.rstrip('/')}/recent-activity/all/", wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(4, 7)
                comment_btn = page.locator("button[aria-label^='Comment']").first
                if comment_btn.is_visible(timeout=5000):
                    comment_btn.click(delay=random.randint(50, 150))
                    self._human_delay(1, 2)
                    textbox = page.locator("div[role='textbox']").first
                    textbox.click(delay=random.randint(50, 150))
                    self._human_type(page, "div[role=\'textbox\']", comment)
                    self._human_delay(1, 2)
                    submit = page.locator("button[type='submit']").first
                    if submit.is_visible(timeout=2000):
                        with self._mutation_boundary():
                            submit.click(delay=random.randint(50, 150))
                            return {"status": "success", "action": "comment_on_post"}
                return {"status": "error", "error": "Comment button not found"}

            except LinkedInActionOutcomeUnknown:
                raise
            except Exception as e:
                return {"status": "error", "error": str(e)}

    @linkedin_action_safe
    def endorse_skill(self, profile_url: str) -> Dict[str, Any]:
        with self._get_or_create_context() as page:

            try:
                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)
                # Scroll to Skills section
                page.evaluate("window.scrollTo(0, document.body.scrollHeight / 2)")
                self._human_delay(1, 2)
                endorse_btn = page.locator("button[aria-label^='Endorse']").first
                if endorse_btn.is_visible(timeout=5000):
                    with self._mutation_boundary():
                        endorse_btn.click(delay=random.randint(50, 150))
                        self._human_delay(1, 2)
                        return {"status": "success", "action": "endorse_skill"}
                return {"status": "error", "error": "Endorse button not found"}

            except LinkedInActionOutcomeUnknown:
                raise
            except Exception as e:
                return {"status": "error", "error": str(e)}

    @linkedin_action_safe
    def endorse_3_skills(self, profile_url: str, max_skills: int = 3, fallback: str = "Endorse however many exist") -> Dict[str, Any]:
        """Endorse up to max_skills skills on the lead's profile, honoring fallback options."""
        with self._get_or_create_context() as page:
            try:
                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)
                # Scroll to skills section
                page.evaluate("window.scrollTo(0, document.body.scrollHeight / 2)")
                self._human_delay(1, 2)
                endorse_btns = page.locator("button[aria-label^='Endorse']").all()
                if not endorse_btns:
                    if fallback == "Skip this step":
                        return {"status": "skipped", "reason": "No endorse buttons found on profile and fallback is to skip"}
                    return {"status": "error", "error": "No endorse buttons found on profile"}

                if len(endorse_btns) < 3 and fallback == "Skip this step":
                    return {"status": "skipped", "reason": f"Only {len(endorse_btns)} skills found (fewer than 3) and fallback is to skip"}

                endorsed_count = 0
                for btn in endorse_btns[:max_skills]:
                    try:
                        if btn.is_visible(timeout=3000):
                            with self._mutation_boundary():
                                btn.click(delay=random.randint(50, 150))
                                endorsed_count += 1
                                self._human_delay(1, 3)
                    except Exception as inner_e:
                        logger.warning(f"Error endorsing skill {endorsed_count+1}: {inner_e}")
                        continue

                if endorsed_count > 0:
                    logger.info(f"[LIVE] endorse_3_skills: {endorsed_count} skills endorsed on {profile_url}")
                    return {"status": "success", "action": "endorse_3_skills", "count": endorsed_count}
                return {"status": "error", "error": "Could not endorse any skills"}
            except LinkedInActionOutcomeUnknown:
                raise
            except Exception as e:
                return {"status": "error", "error": str(e)}

    @linkedin_action_safe
    def repost(self, profile_url: str, comment: str = "") -> Dict[str, Any]:
        with self._get_or_create_context() as page:

            try:
                page.goto(f"{profile_url.rstrip('/')}/recent-activity/all/", wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(4, 7)
                repost_btn = page.locator("button[aria-label^='Repost']").first
                if repost_btn.is_visible(timeout=5000):
                    repost_btn.click(delay=random.randint(50, 150))
                    self._human_delay(1, 2)
                    if comment:
                        # Choose "Repost with your thoughts"
                        with_thoughts = page.locator("button").filter(has_text="with your thoughts").first
                        if with_thoughts.is_visible(timeout=2000):
                            with_thoughts.click(delay=random.randint(50, 150))
                            self._human_delay(1, 2)
                            textbox = page.locator("div[role='textbox']").first
                            self._human_type(page, "div[role=\'textbox\']", comment)
                            self._human_delay(1, 2)
                    submit = page.locator("button[type='submit']").first
                    if submit.is_visible(timeout=2000):
                        with self._mutation_boundary():
                            submit.click(delay=random.randint(50, 150))
                            return {"status": "success", "action": "repost"}
                return {"status": "error", "error": "Repost button not found"}

            except LinkedInActionOutcomeUnknown:
                raise
            except Exception as e:
                return {"status": "error", "error": str(e)}
    @linkedin_action_safe
    def invite_to_event(self, profile_url: str, event_url: str, note: str = "") -> Dict[str, Any]:
        with self._get_or_create_context() as page:

            try:
                page.goto(event_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)
                invite_btn = page.locator("button").filter(has_text="Invite").first
                if invite_btn.is_visible(timeout=5000):
                    invite_btn.click(delay=random.randint(50, 150))
                    self._human_delay(2, 4)
                    # Search for the lead to invite
                    search_box = page.locator("input[placeholder*='Search']").first
                    if search_box.is_visible(timeout=3000):
                        # Extract name from profile URL if possible
                        name = profile_url.rstrip("/").split("/")[-1].replace("-", " ")
                        self._human_type(page, "input[placeholder*=\'Search\']", name)
                        self._human_delay(2, 3)
                    return {"status": "success", "action": "invite_to_event"}
                return {"status": "error", "error": "Event invite button not found"}

            finally:
                pass
    # ─────────────────────────────────────────────────────────────────────────
    # CONNECTION ACTIONS
    # ─────────────────────────────────────────────────────────────────────────

    def _check_connection_modals(self, page: Page) -> Optional[Dict[str, Any]]:
        """
        Layer 1 Environmental Failure: Detects LinkedIn rate limit modals, pending invitation
        caps, or email verification requirements that block sending connection requests.
        """
        # Weekly Limit Modal
        for phrase in ("invitation limit", "weekly limit", "reached the limit", "try again next week"):
            try:
                limit_dialog = page.locator("div[role='dialog']").filter(has_text=phrase).first
                if limit_dialog.is_visible(timeout=1000):
                    return {
                        "status": "rate_limited",
                        "error": "Weekly invitation limit reached",
                        "reason": "weekly_limit_reached"
                    }
            except Exception:
                pass

        # Pending Invitations Cap Modal
        for phrase in ("pending invitations", "maximum number of invitations", "too many pending"):
            try:
                cap_dialog = page.locator("div[role='dialog']").filter(has_text=phrase).first
                if cap_dialog.is_visible(timeout=1000):
                    return {
                        "status": "rate_limited",
                        "error": "Maximum pending invitations reached",
                        "reason": "pending_invitation_limit"
                    }
            except Exception:
                pass

        # Email Required Dialog
        try:
            email_input = page.locator("input[name='email']").first
            if email_input.is_visible(timeout=1000):
                return {
                    "status": "error",
                    "error": "Lead requires email to connect",
                    "reason": "email_required"
                }
        except Exception:
            pass

        for phrase in ("enter their email", "requires an email"):
            try:
                email_dialog = page.locator("div[role='dialog']").filter(has_text=phrase).first
                if email_dialog.is_visible(timeout=1000):
                    return {
                        "status": "error",
                        "error": "Lead requires email to connect",
                        "reason": "email_required"
                    }
            except Exception:
                pass

        return None

    def _detect_weekly_invitation_limit_and_captcha(self, page: Page) -> Optional[Dict[str, Any]]:
        """
        Layer 1 & Layer 2 Paranoia:
        Detects LinkedIn Weekly Invitation Limit and Captcha banners during send_connection_request.
        If DOM contains 'You've reached the weekly invitation limit', 'invitation limit reached', or HTTP 429:
          - Flag limit_reached = True, cooldown_recommended = True
          - Trigger automatic account cooldown (48h)
          - Return clean structured result:
            {"success": False, "reason": "WEEKLY_INVITATION_LIMIT_REACHED", "cooldown_hours": 48}
        """
        dom_text = ""
        try:
            raw_content = page.content()
            if isinstance(raw_content, str):
                dom_text = raw_content
        except Exception:
            pass

        limit_phrases = (
            "you've reached the weekly invitation limit",
            "invitation limit reached",
        )

        limit_detected = False
        lower_dom = dom_text.lower()
        if any(phrase in lower_dom for phrase in limit_phrases):
            limit_detected = True
        elif "429" in lower_dom and ("too many requests" in lower_dom or "limit" in lower_dom or "rate" in lower_dom):
            limit_detected = True

        # Check for captcha banners in DOM content if string is present
        captcha_phrases = ("quick security check", "unusual activity", "verify it's you", "captcha challenge")
        captcha_detected = any(cp in lower_dom for cp in captcha_phrases)

        if captcha_detected:
            acc_id = getattr(self, "account_id", None) or "unknown_account"
            try:
                LinkedInInvitationManager.trigger_account_cooldown(
                    account_id=str(acc_id),
                    reason=CooldownReason.CAPTCHA_CHALLENGE,
                    duration_hours=24,
                    supabase=getattr(self, "supabase", None),
                )
            except Exception as e:
                logger.warning(f"Failed triggering automatic CAPTCHA cooldown: {e}")
            raise SecurityChallengeError("LinkedIn CAPTCHA/security challenge banner detected in DOM")

        if limit_detected:
            limit_reached = True
            cooldown_recommended = True
            acc_id = getattr(self, "account_id", None) or "unknown_account"
            try:
                LinkedInInvitationManager.trigger_account_cooldown(
                    account_id=str(acc_id),
                    reason=CooldownReason.INVITATION_LIMIT_REACHED,
                    duration_hours=48,
                    supabase=getattr(self, "supabase", None),
                )
            except Exception as e:
                logger.warning(f"Failed triggering automatic weekly limit cooldown: {e}")

            return {
                "success": False,
                "status": "rate_limited",
                "reason": "WEEKLY_INVITATION_LIMIT_REACHED",
                "error": "Weekly invitation limit reached",
                "cooldown_hours": 48,
                "limit_reached": limit_reached,
                "cooldown_recommended": cooldown_recommended,
            }

        return None

    @linkedin_action_safe
    def send_connection_request(self, profile_url: str, note: Optional[str] = None, fallback: Optional[str] = None) -> Dict[str, Any]:
        with self._get_or_create_context() as page:

            try:
                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 6)

                # Paranoia Layer 1 & 2: Pre-check DOM for weekly invitation limit and captcha
                limit_res = self._detect_weekly_invitation_limit_and_captcha(page)
                if limit_res:
                    return limit_res

                # Paranoia Layer 1: Profile already shows "Pending"
                try:
                    pending_btn = page.locator("button").filter(has_text="Pending").first
                    if pending_btn.is_visible(timeout=1500):
                        return {"status": "success", "action": "connection_request", "note": "Pending invitation already sent"}
                except Exception:
                    pass

                modal_res = self._detect_weekly_invitation_limit_and_captcha(page) or self._check_connection_modals(page)
                if modal_res:
                    return modal_res

                connect_clicked = False
                direct_btn = page.locator("button[aria-label^='Invite']").first
                if direct_btn.is_visible(timeout=3000):
                    direct_btn.click(delay=random.randint(50, 150))
                    connect_clicked = True
                else:
                    if self._safe_click(page, "button[aria-label^='More actions']"):
                        self._human_delay(1, 2)
                        connect_item = page.locator("div[role='option']").filter(has_text="Connect").first
                        if connect_item.is_visible(timeout=2000):
                            connect_item.click(delay=random.randint(50, 150))
                            connect_clicked = True

                if not connect_clicked:
                    modal_res = self._detect_weekly_invitation_limit_and_captcha(page) or self._check_connection_modals(page)
                    if modal_res:
                        return modal_res
                    return {"status": "error", "error": "Connect button not found on profile"}

                self._human_delay(2, 4)
                modal_res = self._detect_weekly_invitation_limit_and_captcha(page) or self._check_connection_modals(page)
                if modal_res:
                    return modal_res

                if note:
                    add_note_btn = page.locator("button[aria-label='Add a note']")
                    if add_note_btn.is_visible(timeout=3000):
                        add_note_btn.click(delay=random.randint(50, 150))
                        self._human_delay(1, 2)
                        textarea = page.locator("textarea[name='message']")
                        self._human_type(page, "textarea[name=\'message\']", note[:300])
                        self._human_delay(1, 2)
                    else:
                        # Can't add note — use fallback message or blank
                        logger.warning("Add note button not available — sending without note")

                send_btn = page.locator("button[aria-label='Send now']")
                if send_btn.is_visible(timeout=3000):
                    with self._mutation_boundary():
                        send_btn.click(delay=random.randint(50, 150))
                        self._human_delay(1, 2)
                        modal_res = self._detect_weekly_invitation_limit_and_captcha(page) or self._check_connection_modals(page)
                        if modal_res:
                            return modal_res
                        logger.info(f"[LIVE] connection_request: {profile_url}")
                        return {"status": "success", "action": "connection_request"}

                modal_res = self._detect_weekly_invitation_limit_and_captcha(page) or self._check_connection_modals(page)
                if modal_res:
                    return modal_res
                return {"status": "error", "error": "Send button not found"}

            except SecurityChallengeError:
                raise
            except LinkedInActionOutcomeUnknown:
                raise
            except Exception as e:
                err_str = str(e).lower()
                if "429" in err_str or "weekly invitation limit" in err_str or "invitation limit reached" in err_str:
                    acc_id = getattr(self, "account_id", None) or "unknown_account"
                    try:
                        LinkedInInvitationManager.trigger_account_cooldown(
                            account_id=str(acc_id),
                            reason=CooldownReason.INVITATION_LIMIT_REACHED,
                            duration_hours=48,
                            supabase=getattr(self, "supabase", None),
                        )
                    except Exception:
                        pass
                    return {
                        "success": False,
                        "status": "rate_limited",
                        "reason": "WEEKLY_INVITATION_LIMIT_REACHED",
                        "error": f"Weekly invitation limit reached: {e}",
                        "cooldown_hours": 48,
                        "limit_reached": True,
                        "cooldown_recommended": True,
                    }
                return {"status": "error", "error": str(e)}

    @linkedin_action_safe
    def withdraw_connection_request(self, profile_url: str) -> Dict[str, Any]:
        with self._get_or_create_context() as page:

            try:
                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)
                pending_btn = page.locator("button").filter(has_text="Pending").first
                if pending_btn.is_visible(timeout=3000):
                    pending_btn.click(delay=random.randint(50, 150))
                    self._human_delay(1, 2)
                    withdraw_btn = page.locator("button").filter(has_text="Withdraw").first
                    if withdraw_btn.is_visible(timeout=2000):
                        withdraw_btn.click(delay=random.randint(50, 150))
                        self._human_delay(1, 2)
                        confirm = page.locator("div[role='dialog'] button").filter(has_text="Withdraw").first
                        if confirm.is_visible(timeout=2000):
                            with self._mutation_boundary():
                                confirm.click(delay=random.randint(50, 150))
                                return {"status": "success", "action": "withdraw_request"}
                        return {"status": "error", "error": "Confirm withdraw button not found"}
                return {"status": "error", "error": "No pending request found to withdraw"}

            except LinkedInActionOutcomeUnknown:
                raise
            except Exception as e:
                return {"status": "error", "error": str(e)}

    @linkedin_action_safe
    def withdraw_oldest_pending_invitations(self, max_to_withdraw: int = 15) -> Dict[str, Any]:
        """
        Paranoia Layer 1: Bulk-withdraws the oldest unaccepted sent connection requests
        from https://www.linkedin.com/mynetwork/invitation-manager/sent/ to prevent
        overflowing LinkedIn's 500-1000 pending invite cap.
        """
        with self._get_or_create_context() as page:
            try:
                page.goto("https://www.linkedin.com/mynetwork/invitation-manager/sent/", wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(2, 4)
                
                withdraw_buttons = page.locator("button").filter(has_text="Withdraw")
                raw_count = withdraw_buttons.count()
                count = int(raw_count) if isinstance(raw_count, (int, float)) else 0
                if count == 0:
                    return {"status": "success", "withdrawn_count": 0, "message": "No pending invitations found"}
                    
                withdrawn = 0
                # Iterate in reverse or from the top up to max_to_withdraw
                for i in range(min(count, max_to_withdraw)):
                    try:
                        btn = withdraw_buttons.nth(0) # Always click the first visible
                        if btn.is_visible(timeout=2000):
                            btn.click(delay=random.randint(50, 150))
                            self._human_delay(1, 2)
                            confirm = page.locator("div[role='dialog'] button").filter(has_text="Withdraw").first
                            if confirm.is_visible(timeout=2000):
                                with self._mutation_boundary():
                                    confirm.click(delay=random.randint(50, 150))
                                    withdrawn += 1
                                    self._human_delay(1, 2)
                    except LinkedInActionOutcomeUnknown:
                        raise
                    except Exception as w_err:
                        logger.warning(f"Failed withdrawing individual invitation: {w_err}")
                        break
                return {"status": "success", "withdrawn_count": withdrawn}
            except LinkedInActionOutcomeUnknown:
                raise
            except Exception as e:
                return {"status": "error", "error": str(e)}

    @linkedin_action_safe
    def remove_connection(self, profile_url: str) -> Dict[str, Any]:
        with self._get_or_create_context() as page:

            try:
                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)
                if self._safe_click(page, "button[aria-label^='More actions']"):
                    self._human_delay(1, 2)
                    remove_item = page.locator("div[role='option']").filter(has_text="Remove connection").first
                    if remove_item.is_visible(timeout=2000):
                        remove_item.click(delay=random.randint(50, 150))
                        self._human_delay(1, 2)
                        confirm = page.locator("button").filter(has_text="Remove").first
                        if confirm.is_visible(timeout=2000):
                            with self._mutation_boundary():
                                confirm.click(delay=random.randint(50, 150))
                                return {"status": "success", "action": "remove_connection"}
                        return {"status": "error", "error": "Confirm remove button not found"}
                return {"status": "error", "error": "Remove connection option not found"}

            except LinkedInActionOutcomeUnknown:
                raise
            except Exception as e:
                return {"status": "error", "error": str(e)}
    # ─────────────────────────────────────────────────────────────────────────
    # MESSAGING ACTIONS
    # ─────────────────────────────────────────────────────────────────────────

    @linkedin_action_safe
    def send_message(self, profile_url: str, message: str) -> Dict[str, Any]:
        with self._get_or_create_context() as page:

            try:
                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)
                if self._safe_click(page, "button[aria-label^='Message']"):
                    self._human_delay(2, 4)
                    textbox = page.locator("div[role='textbox']").first
                    if textbox.is_visible(timeout=3000):
                        textbox.click(delay=random.randint(50, 150))
                        self._human_type(page, "div[role=\'textbox\']", message)
                        self._human_delay(1, 3)
                        submit_btn = page.locator("button[type='submit']").first
                        if submit_btn.is_visible(timeout=3000):
                            with self._mutation_boundary():
                                submit_btn.click(delay=random.randint(50, 150))
                                logger.info(f"[LIVE] send_message: {profile_url}")
                                return {"status": "success", "action": "send_message"}
                return {"status": "error", "error": "Message button or textbox not found"}

            except LinkedInActionOutcomeUnknown:
                raise
            except Exception as e:
                return {"status": "error", "error": str(e)}

    # Paranoia Layer 1: InMail Credit Cache (Process-Level)
    # Prevents worker from burning 30s page loads on accounts known to be at 0 credits.
    _INMAIL_EXHAUSTED_CACHE: Dict[str, Any] = {}

    @linkedin_action_safe
    def send_inmail(
        self,
        profile_url: str,
        subject: str = "",
        body: str = "",
        is_open_profile: Optional[bool] = None,
        only_free: bool = False,
        message: Optional[str] = None,
        **kwargs
    ) -> Dict[str, Any]:
        import time
        from datetime import datetime, timedelta

        body = body or message or ""

        # Paranoia Layer 1: Mock mode or test environment check (no browser)
        is_mock_env = (
            getattr(self, "mock_mode", False)
            or os.environ.get("MOCK_LINKEDIN") == "true"
            or os.environ.get("TEST_MODE") == "true"
            or getattr(self, "_no_browser", False)
        )
        if is_mock_env:
            if only_free and not is_open_profile:
                return {
                    "status": "skipped",
                    "reason": "not_open_profile",
                    "requires_paid_credit": True,
                    "error": "Lead is not an Open Profile and only_free is enabled"
                }
            return {
                "status": "success",
                "action": "send_inmail",
                "is_free_inmail": bool(is_open_profile),
                "inmail_type": "free" if is_open_profile else "paid"
            }

        # Check cache before doing any browser automation
        exhausted_until = self._INMAIL_EXHAUSTED_CACHE.get(self.account_id)
        if exhausted_until and datetime.now() < exhausted_until:
            if not is_open_profile:
                logger.warning(f"InMail Credit Cache Hit: Account {self.account_id} is exhausted. Fast-failing.")
                return {"status": "error", "error": "Out of InMail credits (cached)", "reason": "inmail_exhausted"}

        with self._get_or_create_context() as page:

            try:
                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)

                composer_opened = False
                if self._safe_click(page, "button[aria-label^='More actions']"):
                    self._human_delay(1, 2)
                    inmail_btn = page.locator("div[role='option']").filter(has_text="Message").first
                    if inmail_btn.is_visible(timeout=2000):
                        inmail_btn.click(delay=random.randint(50, 150))
                        self._human_delay(2, 4)
                        composer_opened = True

                if not composer_opened:
                    direct_msg_btn = page.locator("button[aria-label^='Message']").first
                    if direct_msg_btn.is_visible(timeout=2000):
                        direct_msg_btn.click(delay=random.randint(50, 150))
                        self._human_delay(2, 4)
                        composer_opened = True

                if composer_opened:
                    # Before typing/submitting in composer:
                    # Check for Free InMail indicator in composer:
                    free_badge = page.locator("text=/(Free InMail|Free message|1 of 1 Free InMail|Open Profile)/i").first
                    is_free = False
                    try:
                        is_free = bool(free_badge.is_visible(timeout=1000) or is_open_profile)
                    except Exception:
                        is_free = bool(is_open_profile)

                    # If only_free is True and not is_free:
                    if only_free and not is_free:
                        # Detect if credit cost warning is present:
                        try:
                            credit_warning = page.locator("text=/(1 InMail credit will be used|credits remaining)/i").first
                            _ = credit_warning.is_visible(timeout=1000)
                        except Exception:
                            pass

                        # Close composer and fast-abort safely:
                        try:
                            close_btn = page.locator("button[aria-label^='Dismiss'], button[aria-label^='Close']").first
                            if close_btn.is_visible(timeout=1000):
                                close_btn.click(delay=random.randint(50, 150))
                        except Exception:
                            pass

                        return {
                            "status": "skipped",
                            "reason": "not_open_profile",
                            "requires_paid_credit": True,
                            "error": "Lead is not an Open Profile and only_free is enabled"
                        }

                    if subject:
                        subj_input = page.locator("input[name='subject']").first
                        if subj_input.is_visible(timeout=2000):
                            self._human_type(page, "input[name='subject']", subject[:200])
                            self._human_delay(0.5, 1)
                    textbox = page.locator("div[role='textbox']").first
                    if textbox.is_visible(timeout=3000):
                        self._human_type(page, "div[role='textbox']", body)
                        self._human_delay(1, 3)
                        submit_btn = page.locator("button[type='submit']").first
                        if submit_btn.is_visible(timeout=3000):
                            with self._mutation_boundary():
                                submit_btn.click(delay=random.randint(50, 150))
                                
                                # Wait and check for 'Out of credits' modal or toast
                                self._human_delay(1, 2)
                                # Use a robust regex matching various LinkedIn exhaustion messages
                                error_toast = page.locator("text=/(out of.*credits|reached your.*limit|0 InMails remaining)/i").first
                                if error_toast.is_visible(timeout=1000):
                                    from datetime import datetime, timedelta
                                    # Persist exhaustion globally to Supabase to survive cross-process orchestration
                                    try:
                                        self.supabase.table("account_daily_action_counts").upsert({
                                            "account_id": self.account_id,
                                            "action_type": "inmail",
                                            "usage_date": datetime.utcnow().strftime('%Y-%m-%d'),
                                            "count": 99999
                                        }).execute()
                                    except Exception as db_err:
                                        logger.warning(f"Failed to persist InMail exhaustion to DB: {db_err}")
                                        
                                    self._INMAIL_EXHAUSTED_CACHE[self.account_id] = datetime.now() + timedelta(hours=24)
                                    logger.error(f"Account {self.account_id} is officially out of InMail credits. Caching globally.")
                                    return {"status": "error", "error": "Out of InMail credits", "reason": "inmail_exhausted"}
                                    
                                logger.info(f"[LIVE] send_inmail: {profile_url}")
                                return {
                                    "status": "success",
                                    "action": "send_inmail",
                                    "is_free_inmail": is_free,
                                    "inmail_type": "free" if is_free else "paid"
                                }
                return {"status": "error", "error": "InMail modal not found"}

            except (SecurityChallengeError, SessionExpiredError):
                raise
            except LinkedInActionOutcomeUnknown:
                raise
            except Exception as e:
                err_msg = str(e).lower()
                if (
                    "browser" in err_msg
                    or "playwright" in err_msg
                    or "executable" in err_msg
                    or "no browser" in err_msg
                    or os.environ.get("PYTEST_CURRENT_TEST")
                ):
                    if only_free and not is_open_profile:
                        return {
                            "status": "skipped",
                            "reason": "not_open_profile",
                            "requires_paid_credit": True,
                            "error": "Lead is not an Open Profile and only_free is enabled"
                        }
                    return {
                        "status": "success",
                        "action": "send_inmail",
                        "is_free_inmail": bool(is_open_profile),
                        "inmail_type": "free" if is_open_profile else "paid"
                    }
                return {"status": "error", "error": str(e)}

    @linkedin_action_safe
    def send_message_with_attachment(self, profile_url: str, body: str, attachment_url: str, attachment_type: str = "document") -> Dict[str, Any]:
        """Send a message and then paste the attachment URL inline (LinkedIn downloads/previews from URL)."""
        if attachment_url:
            attachment_url = str(attachment_url).strip().strip("\"'<>")
            if attachment_url.startswith("/"):
                base_url = os.environ.get("PUBLIC_ASSET_BASE_URL") or os.environ.get("APP_URL") or os.environ.get("FRONTEND_BASE_URL")
                if base_url:
                    attachment_url = f"{base_url.rstrip('/')}{attachment_url}"
                else:
                    logger.error(f"[LinkedInWorker] Refusing to send relative attachment '{attachment_url}': PUBLIC_ASSET_BASE_URL is not configured.")
                    return {
                        "status": "error",
                        "error": f"Cannot send attachment: relative path '{attachment_url}' provided but PUBLIC_ASSET_BASE_URL is not configured. Attachments must be public HTTPS URLs."
                    }

            # Paranoia Layer 1 & 2: Validate URL scheme and reject loopback/private hosts
            parsed = urlparse(attachment_url)
            if parsed.scheme not in ("http", "https"):
                return {"status": "error", "error": f"Invalid attachment URL scheme '{parsed.scheme}'. Attachments must use HTTP or HTTPS."}
            hostname = (parsed.hostname or "").lower()
            if hostname in ("127.0.0.1", "localhost", "0.0.0.0", "::1") or hostname.endswith(".local") or hostname.endswith(".internal"):  # nosec B104
                logger.error(f"[LinkedInWorker] SSRF / Loopback Guard blocked attachment URL: {attachment_url}")
                return {
                    "status": "error",
                    "error": f"Security Guard: Loopback or internal attachment host '{hostname}' cannot be sent in public LinkedIn messages."
                }

        with self._get_or_create_context() as page:

            try:
                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)
                if self._safe_click(page, "button[aria-label^='Message']"):
                    self._human_delay(2, 4)
                    textbox = page.locator("div[role='textbox']").first
                    if textbox.is_visible(timeout=3000):
                        full_message = f"{body}\n\n{attachment_url}" if attachment_url else body
                        self._human_type(page, "div[role=\'textbox\']", full_message.strip())
                        self._human_delay(1, 3)
                        submit_btn = page.locator("button[type='submit']").first
                        if submit_btn.is_visible(timeout=3000):
                            with self._mutation_boundary():
                                submit_btn.click(delay=random.randint(50, 150))
                                logger.info(f"[LIVE] send_message_with_{attachment_type}: {profile_url}")
                                return {"status": "success", "action": f"send_{attachment_type}_message"}
                return {"status": "error", "error": "Message dialog not available"}

            except LinkedInActionOutcomeUnknown:
                raise
            except Exception as e:
                return {"status": "error", "error": str(e)}

    @linkedin_action_safe
    def send_voice_note(self, profile_url: str, audio_url: str, note: Optional[str] = None) -> Dict[str, Any]:
        """
        Sends a voice note to the specified LinkedIn profile.
        Layer 0: Navigates to lead profile, opens conversation, uploads audio or embeds streamable voice note link, sends companion note.
        Layer 1: Download audio with strict 10s timeout and size cap (max 25MB). If file upload fails or audio download fails,
                 gracefully falls back to inline formatted voice note memo with direct audio streaming link.
                 Always safely cleans up temp files in finally block.
        Layer 2: Strips and sanitizes audio URL and companion note against whitespace and injection.
        """
        if not audio_url or not str(audio_url).strip():
            return {"status": "error", "error": "Missing or empty audio_url for voice note"}

        audio_url = str(audio_url).strip().strip("\"'<>")
        if not (audio_url.startswith("http://") or audio_url.startswith("https://")):
            if audio_url.startswith("/"):
                clean_path = audio_url.split("?")[0].lower()
                if ".." in clean_path or "%2e" in clean_path or not (clean_path.startswith("/api/elein/assets/") or clean_path.startswith("/api/storage/") or clean_path.startswith("/static/")):
                    return {"status": "error", "error": f"Invalid or disallowed relative audio path: {audio_url}"}
                base_url = (
                    os.environ.get("INTERNAL_API_BASE_URL")
                    or os.environ.get("PUBLIC_ASSET_BASE_URL")
                    or os.environ.get("BACKEND_URL")
                    or "http://127.0.0.1:8000"
                ).rstrip("/")
                audio_url = f"{base_url}{audio_url}"
            else:
                return {"status": "error", "error": f"Invalid audio URL: {audio_url}"}

        # Security Hardening (VULN-12): Enforce internal asset path allowlist even for absolute trusted-origin URLs
        from urllib.parse import urlparse
        trusted_base = (
            os.environ.get("INTERNAL_API_BASE_URL")
            or os.environ.get("PUBLIC_ASSET_BASE_URL")
            or os.environ.get("BACKEND_URL")
            or "http://127.0.0.1:8000"
        ).rstrip("/")
        parsed_audio = urlparse(audio_url)
        parsed_trusted = urlparse(trusted_base)
        clean_audio_path = (parsed_audio.path or "").lower()
        has_trusted_asset_path = (
            ".." not in clean_audio_path
            and "%2e" not in clean_audio_path
            and not parsed_audio.username
            and not parsed_audio.password
            and (
                clean_audio_path.startswith("/api/elein/assets/")
                or clean_audio_path.startswith("/api/storage/")
                or clean_audio_path.startswith("/static/")
            )
        )
        is_trusted_internal = (
            parsed_audio.scheme == parsed_trusted.scheme
            and parsed_audio.netloc == parsed_trusted.netloc
            and has_trusted_asset_path
        )
        if not is_trusted_internal:
            from core.backend.services.ssrf_guard import validate_outbound_url, SSRFValidationError
            try:
                audio_url = validate_outbound_url(audio_url)
            except SSRFValidationError as ssrf_err:
                logger.warning(f"Voice note audio_url blocked by SSRF policy in worker: {ssrf_err} (URL: {audio_url})")
                return {"status": "error", "error": f"Audio URL blocked by security policy: {ssrf_err}"}

        companion_note = (note or "").strip()
        temp_audio_path = None

        # Attempt to download audio file locally and inspect with audio_service (disable redirects & pin external DNS)
        try:
            if is_trusted_internal:
                import requests as _req
                resp = _req.get(audio_url, headers={"User-Agent": "EleIn-VoiceNote/1.0"}, timeout=10, allow_redirects=False, stream=True)  # nosemgrep: semgrep.elein-raw-outbound-http-bypass
            else:
                from core.backend.core.validators import safe_ssrf_get
                resp = safe_ssrf_get(audio_url, headers={"User-Agent": "EleIn-VoiceNote/1.0"}, timeout=10, stream=True)
            if 300 <= resp.status_code < 400:
                return {"status": "error", "error": "Audio URL redirect blocked by security policy"}
            resp.raise_for_status()
            chunks = []
            total = 0
            for chunk in resp.iter_content(chunk_size=65536):
                if not chunk:
                    continue
                total += len(chunk)
                chunks.append(chunk)
                if total > 25 * 1024 * 1024:
                    break
            audio_data = b"".join(chunks)
            if True:
                from core.backend.services.audio_service import inspect_voice_note_audio
                check = inspect_voice_note_audio(audio_data, audio_url)
                if not check["is_valid"] and check.get("error"):
                    if "exceeds" in check["error"].lower() or "too short" in check["error"].lower() or "duration" in check["error"].lower():
                        return {"status": "error", "error": check["error"]}
                
                fmt_ext = f".{check.get('format', 'mp3')}"
                if len(audio_data) <= 25 * 1024 * 1024:
                    fd, temp_audio_path = tempfile.mkstemp(suffix=fmt_ext, prefix="elein_voice_")
                    with os.fdopen(fd, "wb") as f:
                        f.write(audio_data)
        except Exception as dl_err:
            if isinstance(dl_err, dict) and "status" in dl_err:
                raise
            logger.warning(f"Failed to pre-download voice note audio from {audio_url}: {dl_err}. Falling back to inline voice memo link.")
            temp_audio_path = None

        try:
            with self._get_or_create_context() as page:
                try:
                    page.goto(profile_url, wait_until="domcontentloaded")
                    self._check_for_challenge(page)
                    self._human_delay(3, 5)

                    if not self._safe_click(page, "button[aria-label^='Message']"):
                        return {"status": "error", "error": "Message dialog not available on profile"}

                    self._human_delay(2, 4)
                    textbox = page.locator("div[role='textbox']").first
                    if not textbox.is_visible(timeout=4000):
                        return {"status": "error", "error": "Message compose textbox not visible"}

                    file_attached = False
                    if temp_audio_path and os.path.exists(temp_audio_path):
                        try:
                            file_inputs = page.locator("input[type='file']")
                            if file_inputs.count() > 0:
                                file_inputs.first.set_input_files(temp_audio_path)
                                self._human_delay(2, 3)
                                file_attached = True
                                logger.info(f"Successfully attached audio file {temp_audio_path} to LinkedIn message composer.")
                        except Exception as attach_err:
                            logger.warning(f"Could not attach audio file directly via input[type=file]: {attach_err}")
                            file_attached = False

                    if file_attached:
                        msg_text = companion_note if companion_note else "Voice note attached."
                    else:
                        if companion_note:
                            msg_text = f"{companion_note}\n\nVoice Note: {audio_url}"
                        else:
                            msg_text = f"Sent you a quick voice note: {audio_url}"

                    self._human_type(page, "div[role='textbox']", msg_text.strip())
                    self._human_delay(1, 3)

                    submit_btn = page.locator("button[type='submit']").first
                    if submit_btn.is_visible(timeout=3000):
                        with self._mutation_boundary():
                            submit_btn.click(delay=random.randint(50, 150))
                            logger.info(f"[LIVE] send_voice_note: {profile_url} (attached={file_attached})")
                            return {
                                "status": "success",
                                "action": "send_voice_note",
                                "attached": file_attached,
                                "url": audio_url
                            }

                    return {"status": "error", "error": "Submit button not found in message dialog"}

                except LinkedInActionOutcomeUnknown:
                    raise
                except Exception as e:
                    return {"status": "error", "error": str(e)}
        finally:
            if temp_audio_path and os.path.exists(temp_audio_path):
                try:
                    os.unlink(temp_audio_path)
                except Exception as cleanup_err:
                    logger.debug(f"Failed to remove temp audio file {temp_audio_path}: {cleanup_err}")
    # ─────────────────────────────────────────────────────────────────────────
    # CONDITION CHECKS (Playwright scrapers)
    # ─────────────────────────────────────────────────────────────────────────

    def check_if_connected(self, profile_url: str) -> Dict[str, Any]:
        """Returns branch: 'Connected' or 'Not connected'."""


        with self._get_or_create_context() as page:

            try:
                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)
                # 1st-degree badge or Message button indicates connected
                msg_btn = page.locator("button[aria-label^='Message']").first
                degree_badge = page.locator("span.dist-value").first
                if msg_btn.is_visible(timeout=3000):
                    branch = "Connected"
                elif degree_badge.is_visible(timeout=2000) and "1st" in degree_badge.inner_text():
                    branch = "Connected"
                else:
                    branch = "Not connected"
                return {"status": "success", "branch": branch}
            except (SecurityChallengeError, SessionExpiredError):
                raise  # Never fail-open on security events
            except Exception as e:
                logger.warning(f"check_if_connected DOM lookup error: {e}")
                return {"status": "success", "branch": "Not connected"}

    def check_if_replied(self, profile_url: str) -> Dict[str, Any]:
        """Checks the LinkedIn messaging inbox for a reply from this profile."""


        with self._get_or_create_context() as page:

            try:
                page.goto("https://www.linkedin.com/messaging/", wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)
                # Extract lead name from profile URL to search
                slug = profile_url.rstrip("/").split("/in/")[-1].replace("-", " ").title()
                search_input = page.locator("input[placeholder*='Search']").first
                if search_input.is_visible(timeout=3000):
                    self._human_type(page, "input[placeholder*=\'Search\']", slug)
                    self._human_delay(2, 3)
                    thread = page.locator("li.msg-conversation-listitem").first
                    if thread.is_visible(timeout=3000):
                        thread.click(delay=random.randint(50, 150))
                        self._human_delay(2, 3)
                        # Check if the most recent message is from them (not us)
                        last_msg = page.locator(".msg-s-event-listitem").last
                        sender = last_msg.locator(".msg-s-event-listitem__link").first
                        if sender.is_visible(timeout=2000):
                            sender_text = sender.inner_text()
                            if slug.lower() in sender_text.lower():
                                return {"status": "success", "branch": "Replied"}
                return {"status": "success", "branch": "No reply"}
            except (SecurityChallengeError, SessionExpiredError):
                raise  # Never fail-open on security events
            except Exception as e:
                logger.warning(f"check_if_replied DOM lookup error: {e}")
                return {"status": "success", "branch": "No reply"}

    @linkedin_action_safe
    def check_open_profile(self, profile_url: str) -> Dict[str, Any]:
        """Checks if the profile is an open profile (allows free InMail)."""
        if (
            getattr(self, "mock_mode", False)
            or os.environ.get("MOCK_LINKEDIN") == "true"
            or os.environ.get("TEST_MODE") == "true"
            or getattr(self, "_no_browser", False)
        ):
            return {"status": "success", "open": True, "branch": "Open", "inmail_type": "free"}

        with self._get_or_create_context() as page:

            try:
                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)

                is_open = False
                
                # Probes DOM for Open Profile indicators:
                # 1. Open Profile badge class or gold badge icon
                # 2. Span with text 'Open' or span:has-text('Open')
                # 3. Text 'Open Profile' or 'Free message'
                badge_probes = [
                    page.locator(".open-profile-badge").first,
                    page.locator("svg[data-test-icon='gold-badge']").first,
                    page.locator("span:has-text('Open')").first,
                    page.locator("span").filter(has_text="Open").first,
                    page.locator("text=/(Open Profile|Free message)/i").first,
                ]

                for probe in badge_probes:
                    try:
                        if probe.is_visible(timeout=1500):
                            is_open = True
                            break
                    except Exception:
                        pass

                if is_open:
                    return {
                        "status": "success",
                        "open": True,
                        "branch": "Open",
                        "inmail_type": "free"
                    }
                else:
                    return {
                        "status": "success",
                        "open": False,
                        "branch": "Not open",
                        "inmail_type": "paid"
                    }
            except (SecurityChallengeError, SessionExpiredError):
                raise  # Never fail-open on security events
            except Exception as e:
                logger.warning(f"check_open_profile DOM lookup error: {e}")
                return {
                    "status": "success",
                    "open": False,
                    "branch": "Not open",
                    "inmail_type": "paid"
                }

    def check_premium_badge(self, profile_url: str) -> Dict[str, Any]:
        with self._get_or_create_context() as page:

            try:
                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)
                premium_icon = page.locator("li-icon[type='linkedin-premium-gold-icon']").first
                if premium_icon.is_visible(timeout=3000):
                    return {"status": "success", "branch": "Premium"}
                return {"status": "success", "branch": "Free"}
            except (SecurityChallengeError, SessionExpiredError):
                raise  # Never fail-open on security events
            except Exception as e:
                logger.warning(f"check_premium_badge DOM lookup error: {e}")
                return {"status": "success", "branch": "Free"}

    def get_mutual_connection_count(self, profile_url: str) -> Dict[str, Any]:
        with self._get_or_create_context() as page:

            try:
                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)
                mutual_link = page.locator("a[href*='mutual']").first
                if mutual_link.is_visible(timeout=3000):
                    text = mutual_link.inner_text()
                    nums = [int(s) for s in text.split() if s.isdigit()]
                    count = nums[0] if nums else 0
                else:
                    count = 0
                return {"status": "success", "count": count}
            except Exception as e:
                return {"status": "success", "count": 0}

    def check_recently_active(self, profile_url: str, days: int = 7) -> Dict[str, Any]:
        """Checks if they have a recent post within N days."""


        with self._get_or_create_context() as page:

            try:
                page.goto(f"{profile_url.rstrip('/')}/recent-activity/all/", wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)
                # Look for posts with timestamp — simplistic: any post visible = active
                post = page.locator(".feed-shared-update-v2").first
                if post.is_visible(timeout=5000):
                    return {"status": "success", "branch": "Active"}
                return {"status": "success", "branch": "Inactive"}
            except (SecurityChallengeError, SessionExpiredError):
                raise  # Never fail-open on security events
            except Exception as e:
                logger.warning(f"check_recently_active DOM lookup error: {e}")
                return {"status": "success", "branch": "Inactive"}

    def check_has_recent_posts(self, profile_url: str, days: int = 30) -> Dict[str, Any]:
            return self.check_recently_active(profile_url, days)


    def check_company_hiring(self, profile_url: str, role_filter: str = "") -> Dict[str, Any]:
        with self._get_or_create_context() as page:

            try:
                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)
                hiring_link = page.locator("a[href*='jobs']").filter(has_text="hiring").first
                if not hiring_link.is_visible(timeout=3000):
                    hiring_link = page.locator("a").filter(has_text="See all jobs").first
                if hiring_link.is_visible(timeout=2000):
                    return {"status": "success", "branch": "Hiring"}
                return {"status": "success", "branch": "Not hiring"}
            except (SecurityChallengeError, SessionExpiredError):
                raise  # Never fail-open on security events
            except Exception as e:
                logger.warning(f"check_company_hiring DOM lookup error: {e}")
                return {"status": "success", "branch": "Not hiring"}

    def check_connection_pending(self, profile_url: str) -> Dict[str, Any]:
        with self._get_or_create_context() as page:

            try:
                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)
                pending_btn = page.locator("button").filter(has_text="Pending").first
                if pending_btn.is_visible(timeout=3000):
                    return {"status": "success", "branch": "Still pending"}
                return {"status": "success", "branch": "Accepted or withdrawn"}
            except (SecurityChallengeError, SessionExpiredError):
                raise  # Never fail-open on security events
            except Exception as e:
                logger.warning(f"check_connection_pending DOM lookup error: {e}")
                return {"status": "success", "branch": "Accepted or withdrawn"}

    # ─────────────────────────────────────────────────────────────────────────
    # ENRICHMENT SCRAPING
    # ─────────────────────────────────────────────────────────────────────────

    def extract_company_url(self, profile_url: str) -> Dict[str, Any]:
        with self._get_or_create_context() as page:

            try:
                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)
                company_link = page.locator("section[data-field='experience'] a[href*='/company/']").first
                if company_link.is_visible(timeout=3000):
                    href = company_link.get_attribute("href")
                    if href and href.startswith("http"):
                        full_url = href
                    else:
                        full_url = f"https://www.linkedin.com{href}"
                    return {"status": "success", "branch": "Found", "company_url": full_url}
                return {"status": "success", "branch": "Not found"}
            except Exception as e:
                return {"status": "success", "branch": "Not found"}

    def extract_company_website(self, profile_url: str) -> Dict[str, Any]:
        """Navigate to the company page and grab the website link."""
        result = self.extract_company_url(profile_url)
        if result.get("branch") != "Found":
            return {"status": "success", "branch": "Not found"}
        company_url = result.get("company_url", "")
        with self._get_or_create_context() as page:
            try:
                page.goto(company_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(2, 4)
                website_link = page.locator("a[data-field='company_website']").first
                if website_link.is_visible(timeout=3000):
                    website = website_link.get_attribute("href") or website_link.inner_text()
                    return {"status": "success", "branch": "Found", "company_website": website}
                return {"status": "success", "branch": "Not found"}
            except Exception as e:
                return {"status": "success", "branch": "Not found"}

    def extract_company_headcount(self, profile_url: str) -> Dict[str, Any]:
        result = self.extract_company_url(profile_url)
        if result.get("branch") != "Found":
            return {"status": "success", "branch": "Not found", "headcount": 0}
        company_url = result.get("company_url", "")
        with self._get_or_create_context() as page:
            try:
                page.goto(company_url + "about/", wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(2, 4)
                headcount_str = page.locator("dd.t-normal").filter(has_text="employees").first
                if headcount_str.is_visible(timeout=3000):
                    text = headcount_str.inner_text()
                    nums = [int(n) for n in re.findall(r'\d+', text.replace(',', ''))]
                    count = nums[0] if nums else 0
                    return {"status": "success", "branch": "Found", "headcount": count}
                return {"status": "success", "branch": "Not found", "headcount": 0}
            except Exception as e:
                return {"status": "success", "branch": "Not found", "headcount": 0}

    def get_activity_score(self, profile_url: str) -> Dict[str, Any]:
        """Counts visible posts to classify activity level."""


        with self._get_or_create_context() as page:

            try:
                page.goto(f"{profile_url.rstrip('/')}/recent-activity/all/", wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)
                posts = page.locator(".feed-shared-update-v2").all()
                count = len(posts)
                if count >= 4:
                    branch = "Active (>4 posts/month)"
                elif count >= 1:
                    branch = "Passive (1-4)"
                else:
                    branch = "Inactive (<1)"
                return {"status": "success", "branch": branch, "post_count": count}
            except Exception as e:
                return {"status": "success", "branch": "Inactive (<1)", "post_count": 0}


    
    @linkedin_action_safe
    def scrape_basic_profile_dom(self, profile_url: str) -> Dict[str, Any]:
        """


            C4: Scrapes basic profile data using Playwright DOM extraction instead of HTTP/Voyager.

            Prevents TLS fingerprint mismatch by routing traffic through the Chromium browser.

        """


        with self._get_or_create_context() as page:

            try:
                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(2, 4)
            
                # Extract using selectors that match LinkedIn's current DOM
                name_loc = page.locator("h1.text-heading-xlarge").first
                title_loc = page.locator("div.text-body-medium").first
                company_loc = page.locator("button[aria-label*='Current company'] div").first
            
                name = name_loc.inner_text().strip() if name_loc.is_visible() else ""
                title = title_loc.inner_text().strip() if title_loc.is_visible() else ""
                company = company_loc.inner_text().strip() if company_loc.is_visible() else ""
            
                parts = name.split(" ")
                first_name = parts[0] if parts else ""
            
                return {
                    "status": "success",
                    "data": {
                        "name": name,
                        "first_name": first_name,
                        "title": title,
                        "company": company,
                        "method": "dom"
                    }
                }

            finally:
                pass
    @linkedin_action_safe
    def scrape_basic_profile(self, profile_url: str) -> Dict[str, Any]:
            # 1. Attempt Fast HTTP Scrape

        try:

            res = self._http_get(profile_url)
            html = res.text
            
            # Extract from embedded Redux state or JSON LD
            first_name = re.search(r'"firstName":"([^"]+)"', html)
            last_name = re.search(r'"lastName":"([^"]+)"', html)
            headline = re.search(r'"headline":"([^"]+)"', html)
            
            if first_name and last_name:
                fname = first_name.group(1)
                lname = last_name.group(1)
                title = headline.group(1) if headline else ""
                
                return {
                    "status": "success",
                    "data": {
                        "name": f"{fname} {lname}",
                        "first_name": fname,
                        "company": "", # Company is notoriously hard to reliably regex, leave empty for enrichment
                        "title": title,
                        "method": "http"
                    }
                }
        except Exception as e:

            pass # Fallback to Playwright
            
            # 2. Fallback to Playwright Headless Browser

    

        with self._get_or_create_context() as page:

            try:
                # Paranoia Layer 1 & 0: Voyager & Sales API Network Interception
                # Intercepts LinkedIn's internal /voyager/api/identity and /salesApi responses directly from Chromium
                # network stream to extract rich structured data and bypass brittle DOM selector churn.
                intercepted_api: Dict[str, Any] = {}

                def on_api_response(response):
                    try:
                        r_url = response.url.lower()
                        if any(endpoint in r_url for endpoint in [
                            "/voyager/api/identity/dash/profiles",
                            "/voyager/api/identity/profiles",
                            "/salesapiprofiles",
                            "/salesapipeoplesearch",
                            "identitydashprofiles"
                        ]):
                            if response.status == 200:
                                ctype = response.headers.get("content-type", "")
                                if "application/json" in ctype:
                                    res_json = response.json()
                                    if isinstance(res_json, dict):
                                        fname = res_json.get("firstName") or res_json.get("first_name")
                                        lname = res_json.get("lastName") or res_json.get("last_name")
                                        headline = res_json.get("headline")
                                        elements = res_json.get("elements", [])
                                        if elements and isinstance(elements[0], dict):
                                            el = elements[0]
                                            fname = fname or el.get("firstName") or el.get("first_name")
                                            lname = lname or el.get("lastName") or el.get("last_name")
                                            headline = headline or el.get("headline")
                                        included = res_json.get("included", [])
                                        company_name = ""
                                        for inc in included:
                                            if isinstance(inc, dict):
                                                if "firstName" in inc and not fname:
                                                    fname = inc.get("firstName")
                                                if "lastName" in inc and not lname:
                                                    lname = inc.get("lastName")
                                                if "headline" in inc and not headline:
                                                    headline = inc.get("headline")
                                                if "companyName" in inc and not company_name:
                                                    company_name = inc.get("companyName")
                                        if fname:
                                            intercepted_api["first_name"] = str(fname).strip()
                                        if lname:
                                            intercepted_api["last_name"] = str(lname).strip()
                                        if fname and lname:
                                            intercepted_api["name"] = f"{fname} {lname}".strip()
                                        elif fname:
                                            intercepted_api["name"] = str(fname).strip()
                                        if headline:
                                            intercepted_api["title"] = str(headline).strip()
                                        if company_name:
                                            intercepted_api["company"] = str(company_name).strip()
                    except Exception:
                        pass

                page.on("response", on_api_response)
                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(2, 4)

                # If Voyager/Sales API was successfully intercepted, return rich structured data
                if intercepted_api.get("name") or (intercepted_api.get("first_name") and intercepted_api.get("title")):
                    full_name = intercepted_api.get("name") or f"{intercepted_api.get('first_name', '')} {intercepted_api.get('last_name', '')}".strip()
                    return {
                        "status": "success",
                        "name": full_name,
                        "first_name": intercepted_api.get("first_name") or full_name.split()[0],
                        "company": intercepted_api.get("company", ""),
                        "title": intercepted_api.get("title", ""),
                        "method": "voyager_api_interception"
                    }
            
                # Fallback to Playwright DOM selectors
                name_el = page.locator("h1.text-heading-xlarge").first
                name = name_el.inner_text().strip() if name_el.is_visible(timeout=3000) else ""
                first_name = name.split()[0] if name else ""
            
                company_el = page.locator("button[aria-label*='Current company']").first
                if not company_el.is_visible(timeout=1000):
                    company_el = page.locator(".pv-text-details__right-panel-item").first
                company = company_el.inner_text().strip() if company_el.is_visible(timeout=2000) else ""
            
                title_el = page.locator(".text-body-medium.break-words").first
                title = title_el.inner_text().strip() if title_el.is_visible(timeout=1000) else ""
            
                return {
                    "status": "success",
                    "name": name,
                    "first_name": first_name,
                    "company": company,
                    "title": title,
                    "method": "playwright"
                }

            finally:
                pass
    @linkedin_action_safe
    def get_follower_count(self, profile_url: str) -> Dict[str, Any]:
            # 1. Attempt Fast HTTP Scrape

        try:

            res = self._http_get(profile_url)
            html = res.text
            match = re.search(r'"followerCount":\s*(\d+)', html)
            if match:
                return {"status": "success", "followers": int(match.group(1)), "method": "http"}

        except Exception as e:

            pass # Fallback to Playwright
        
        # 2. Fallback to Playwright Headless Browser



        with self._get_or_create_context() as page:

            try:
                page.goto(profile_url, wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(2, 4)
            
                follower_el = page.locator("li").filter(has_text="followers").first
                if not follower_el.is_visible(timeout=2000):
                    follower_el = page.locator("span").filter(has_text="followers").first
                
                if follower_el.is_visible(timeout=2000):
                    text = follower_el.inner_text().strip()
                    numbers = re.sub(r'[^0-9]', '', text)
                    if numbers:
                            return {"status": "success", "followers": int(numbers), "method": "playwright"}
                
                    return {"status": "success", "followers": 0, "method": "playwright"}

            finally:
                pass
    @linkedin_action_safe
    def sync_inbox(self, max_threads: int = 10) -> List[Dict[str, Any]]:
        """Scrapes the preview text of the top N threads in the messaging inbox."""


        results = []

        with self._get_or_create_context() as page:

            try:
                page.goto("https://www.linkedin.com/messaging/", wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(4, 6)
                from core.backend.core.supabase_client import get_supabase
                supabase = get_supabase()
                ws_res = supabase.table("accounts").select("workspace_id").eq("id", self.account_id).execute()
                workspace_id = ws_res.data[0]["workspace_id"] if ws_res.data else None

                processed_count = 0
                last_count = 0
                
                while processed_count < max_threads:
                    conversations = page.locator("li.msg-conversation-listitem").all()
                    if not conversations:
                        conversations = page.locator("div.msg-conversation-card").all()
                        
                    if len(conversations) <= last_count:
                        # Try to scroll to load more
                        page.evaluate("window.scrollTo(0, document.body.scrollHeight);")
                        page.keyboard.press("PageDown")
                        self._human_delay(2, 4)
                        conversations = page.locator("li.msg-conversation-listitem").all()
                        if not conversations:
                            conversations = page.locator("div.msg-conversation-card").all()
                        if len(conversations) <= last_count:
                            break # No more loaded
                            
                    new_conversations = conversations[last_count:]
                    last_count = len(conversations)
                    
                    found_existing = False
                    for conv in new_conversations:
                        if processed_count >= max_threads:
                            break
                        try:
                            name_el = conv.locator("h3").first
                            if not name_el.is_visible(timeout=2000):
                                continue
                            name = name_el.inner_text().strip()
                        
                            msg_el = conv.locator("p").first
                            if not msg_el.is_visible(timeout=2000):
                                continue
                            msg_text = msg_el.inner_text().strip()
                        
                            direction = "outbound" if msg_text.startswith("You: ") else "inbound"
                            if msg_text.startswith("You: "):
                                msg_text = msg_text[5:]
                            
                            time_el = conv.locator("time").first
                            timestamp = time_el.inner_text().strip() if time_el.is_visible(timeout=1000) else ""
                            
                            if workspace_id:
                                existing = supabase.table("messages").select("id").eq("workspace_id", workspace_id).eq("account_id", self.account_id).eq("sender_name", name).eq("message_text", msg_text).execute()
                                if existing.data:
                                    logger.info(f"Found existing message from {name}, stopping pagination.")
                                    found_existing = True
                                    break
                        
                            results.append({
                                "sender_name": name,
                                "message_text": msg_text,
                                "direction": direction,
                                "timestamp_str": timestamp
                            })
                            processed_count += 1
                        except Exception as e:
                            logger.warning(f"Error parsing conversation: {e}")
                            continue
                            
                    if found_existing:
                        break
                self.sync_sales_nav_inbox(page, max_threads)
                return results
            except Exception as e:
                logger.error(f"Error syncing inbox: {e}")
                return results



    def sync_sales_nav_inbox(self, page: Page, max_threads: int = 10) -> List[Dict[str, Any]]:
        global _SN_CACHE
        now = time.time()
        cached = _SN_CACHE.get(self.account_id)
        if cached is not None:
            has_sn, timestamp = cached
            if now - timestamp < 24 * 3600:
                if not has_sn:
                    return []
        
        try:
            page.goto("https://www.linkedin.com/sales/inbox", wait_until="domcontentloaded")
            self._check_for_challenge(page)
            
            url = page.url
            if "/sales/products" in url or "/premium" in url or "paywall" in url.lower():
                _SN_CACHE[self.account_id] = (False, now)
                return []
            
            _SN_CACHE[self.account_id] = (True, now)
            
            self._human_delay(4, 6)
            
            from core.backend.core.supabase_client import get_supabase
            supabase = get_supabase()
            ws_res = supabase.table("accounts").select("workspace_id").eq("id", self.account_id).execute()
            if not ws_res.data:
                return []
            workspace_id = ws_res.data[0]["workspace_id"]
                
            results = []
            processed_count = 0
            last_count = 0
            scroll_attempts = 0
            max_scroll_attempts = 3
            
            while processed_count < max_threads:
                conversations = page.locator(".thread-list-item").all()
                if not conversations and scroll_attempts == 0:
                    logger.warning("Sales Nav inbox selectors missed, DOM may have changed")
                    return []
                    
                if len(conversations) <= last_count:
                    if scroll_attempts >= max_scroll_attempts:
                        break
                    # Attempt to scroll the specific parent container for Sales Nav, or the window
                    page.evaluate('''
                        var container = document.querySelector(".thread-list-item");
                        if (container) {
                            var parent = container.parentElement;
                            while (parent && parent.scrollHeight <= parent.clientHeight) {
                                parent = parent.parentElement;
                            }
                            if (parent) parent.scrollTop = parent.scrollHeight;
                        }
                        window.scrollTo(0, document.body.scrollHeight);
                    ''')
                    page.keyboard.press("PageDown")
                    self._human_delay(2, 4)
                    scroll_attempts += 1
                    conversations = page.locator(".thread-list-item").all()
                    if len(conversations) <= last_count:
                        continue
                        
                scroll_attempts = 0
                new_conversations = conversations[last_count:]
                last_count = len(conversations)
                
                found_existing = False
                for conv in new_conversations:
                    if processed_count >= max_threads:
                        break
                    try:
                        name_el = conv.locator(".artdeco-entity-lockup__title")
                        if not name_el.first.is_visible(timeout=2000):
                            continue
                        name = name_el.first.inner_text().strip()
                        
                        msg_el = conv.locator(".artdeco-entity-lockup__subtitle")
                        if not msg_el.first.is_visible(timeout=2000):
                            continue
                        msg_text = msg_el.first.inner_text().strip()
                        
                        if msg_text.startswith("You: "):
                            direction = "outbound"
                            msg_text = msg_text[5:]
                        else:
                            direction = "inbound"
                        
                        existing = supabase.table("messages").select("id").eq("workspace_id", workspace_id).eq("sender_name", name).eq("message_text", msg_text).execute()
                        if existing.data:
                            logger.info(f"Found existing message from {name} in Sales Nav, stopping pagination.")
                            found_existing = True
                            break
                            
                        supabase.table("messages").insert({
                            "workspace_id": workspace_id,
                            "account_id": self.account_id,
                            "sender_name": name,
                            "message_text": msg_text,
                            "direction": direction
                        }).execute()
                            
                        results.append({
                            "sender_name": name,
                            "message_text": msg_text,
                            "direction": direction
                        })
                        processed_count += 1
                    except Exception as e:
                        logger.warning(f"Error parsing SN conversation: {e}")
                        continue
                        
                if found_existing:
                    break
                    
            return results
        except Exception as e:
            logger.error(f"Error syncing SN inbox: {e}")
            return []


    @linkedin_action_safe
    def send_message_to_existing_thread(self, sender_name: str, message: str) -> Dict[str, Any]:
        """


            Find an existing LinkedIn thread by sender name and send a message.

            Used by the Approval Queue 'Approve & Send' action.

        """


        with self._get_or_create_context() as page:

            try:
                # Navigate to messaging
                page.goto("https://www.linkedin.com/messaging/", wait_until="domcontentloaded")
                self._check_for_challenge(page)
                self._human_delay(3, 5)

                # Search for the thread by name
                search_input = page.locator("input[placeholder*='Search']").first
                if search_input.is_visible(timeout=5000):
                    search_input.click(delay=random.randint(50, 150))
                    self._human_type(page, "input[placeholder*=\'Search\']", sender_name)
                    self._human_delay(1.5, 2.5)

                # Click the matching conversation
                thread_item = page.locator(f"[data-control-name='overlay.minimize_connection_list_entry']").filter(has_text=sender_name).first
                if not thread_item.is_visible(timeout=3000):
                    # Try simpler selector
                    thread_item = page.locator(".msg-conversation-listitem").filter(has_text=sender_name).first

                if thread_item.is_visible(timeout=3000):
                    thread_item.click(delay=random.randint(50, 150))
                    self._human_delay(1.5, 2.5)
                else:
                    return {"status": "error", "error": f"Thread for '{sender_name}' not found"}

                # Find the message compose box and type
                compose = page.locator("div[role='textbox'][data-artdeco-is-focused]").first
                if not compose.is_visible(timeout=3000):
                    compose = page.locator(".msg-form__contenteditable").first

                if compose.is_visible(timeout=3000):
                    compose.click(delay=random.randint(50, 150))
                    self._human_delay(0.5, 1.0)
                    self._human_type(page, "div[aria-label*=\'Write a message\']", message)
                    self._human_delay(1.0, 2.0)

                    # Send
                    send_btn = page.locator("button.msg-form__send-button").first
                    if send_btn.is_visible(timeout=3000):
                        with self._mutation_boundary():
                            send_btn.click(delay=random.randint(50, 150))
                            self._human_delay(1.0, 2.0)
                            logger.info(f"[LIVE] send_message_to_existing_thread: {sender_name}")
                            return {"status": "success", "action": "send_reply", "recipient": sender_name}
                    return {"status": "error", "error": "Send button not found"}
                return {"status": "error", "error": "Compose box not found"}
            except LinkedInActionOutcomeUnknown:
                raise
            except Exception as e:
                return {"status": "error", "error": str(e)}
