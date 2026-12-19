"""
Ele-in Native LinkedIn Voyager Scraper
=======================================
Uses the user's own li_at + JSESSIONID cookies to call LinkedIn's internal
Voyager JSON API (/voyager/api/search/hits). This replaces Apify entirely.

Anti-ban layers:
  1. Random human-like delays between paginated requests (8–20s)
  2. Per-account daily budget enforced in Supabase (max 150 profiles/day)
  3. Exact LinkedIn browser headers (csrf-token, x-restli, x-li-lang, UA)
  4. Exponential backoff on 429 / 999 throttle responses
  5. Clean failure — sets list status to 'throttled' so UI can surface it
"""

import json
import os
import time
import random
import logging
import re
import urllib.parse
from datetime import date, datetime, timezone
from typing import List, Dict, Any, Optional

import httpx
try:
    from curl_cffi import requests as curl_requests
    HAS_CURL_CFFI = True
except ImportError:
    HAS_CURL_CFFI = False

from core.backend.services.proxy_routing import ProxyRequiredError

logger = logging.getLogger(__name__)

# Safety config
DAILY_LIMIT = 150          # max profiles scraped per account per day
PAGE_SIZE = 10             # LinkedIn returns 10 results per page max
MIN_DELAY = 8.0            # minimum seconds between page requests
MAX_DELAY = 20.0           # maximum seconds between page requests
MAX_RETRIES = 3            # retry attempts on throttle before giving up
BACKOFF_BASE = 60          # seconds — first backoff is 60s, then 120s, then 240s


from knowledge.backend.services.elein_ai_service import UsageLimitExceededError
class DailyLimitExceeded(Exception):
    pass


class VoyagerThrottled(Exception):
    pass


class SessionExpired(Exception):
    """Raised when LinkedIn returns 401 — the li_at cookie has expired."""
    pass


class VoyagerScraper:
    """
    Calls LinkedIn's Voyager search API using the user's own session cookies.
    No headless browser required — pure httpx JSON requests.
    """

    def __init__(
        self,
        cookies_json: str,
        account_id: str,
        supabase,
        proxy_url: Optional[str] = None,
        timezone_name: Optional[str] = None,
        timezone_offset: Optional[float] = None
    ):
        """
        :param cookies_json: JSON string of cookies from the accounts table
        :param account_id: UUID of the LinkedIn account in Supabase
        :param supabase: Supabase service-role client
        :param proxy_url: Optional authenticated proxy URL (required for live execution)
        :param timezone_name: Dynamic timezone string aligned with proxy geo (e.g. "America/New_York")
        :param timezone_offset: Dynamic UTC offset in hours (e.g. -5.0)
        """
        self.account_id = account_id
        self.supabase = supabase
        self.proxy_url = proxy_url
        self.timezone_name = timezone_name or "America/New_York"
        self.timezone_offset = timezone_offset if timezone_offset is not None else -5.0
        try:
            self.cookies_raw: List[Dict] = json.loads(cookies_json or "[]") if isinstance(cookies_json, str) else (cookies_json or [])
        except Exception:
            self.cookies_raw = []

        # Extract the two cookies we need
        self.li_at = next(
            (c["value"] for c in self.cookies_raw if isinstance(c, dict) and c.get("name") == "li_at"), None
        )
        jsessionid_raw = next(
            (c["value"] for c in self.cookies_raw if isinstance(c, dict) and c.get("name") == "JSESSIONID"), None
        )
        # JSESSIONID is often wrapped in extra quotes from the browser export
        self.jsessionid = jsessionid_raw.strip('"') if jsessionid_raw else None

        if not self.li_at or not self.jsessionid:
            raise ValueError(
                "Missing li_at or JSESSIONID cookie. "
                "The user must reconnect their LinkedIn account."
            )

    # ─────────────────────────────────────────────────────────────────────────
    # RATE LIMIT MANAGEMENT
    # ─────────────────────────────────────────────────────────────────────────

    def _get_daily_usage(self) -> Dict:
        """Read current day's scrape usage from Supabase for this account."""
        res = (
            self.supabase.table("accounts")
            .select("daily_scrape_count, last_scrape_date")
            .eq("id", self.account_id)
            .single()
            .execute()
        )
        row = res.data or {}
        today = datetime.now(timezone.utc).date().isoformat()
        last_date = row.get("last_scrape_date")
        count = row.get("daily_scrape_count", 0) or 0

        # Reset counter if it's a new day
        if last_date != today:
            count = 0

        return {"count": count, "today": today, "last_date": last_date}

    def _check_daily_budget(self, requested: int):
        """Raise DailyLimitExceeded if the account has hit today's cap."""
        usage = self._get_daily_usage()
        remaining = DAILY_LIMIT - usage["count"]
        if remaining <= 0:
            raise DailyLimitExceeded(
                f"This LinkedIn account has already scraped {usage['count']} "
                f"profiles today (daily limit: {DAILY_LIMIT}). "
                f"The limit resets at midnight."
            )
        return min(requested, remaining)  # Cap import to remaining budget

    def _increment_daily_count(self, added: int):
        """Atomically increment the daily scrape counter in Supabase via row-locked RPC."""
        today_date = datetime.now(timezone.utc).date()
        today_str = today_date.isoformat()
        try:
            res = self.supabase.rpc('increment_account_daily_scrape', {
                'p_account_id': self.account_id,
                'p_amount': added,
                'p_daily_limit': DAILY_LIMIT,
                'p_usage_date': today_str
            }).execute()
            if res and getattr(res, "data", None) and len(res.data) > 0:
                row = res.data[0]
                if not row.get("success"):
                    logger.warning(
                        f"[VoyagerScraper] Daily limit reached during increment: {row.get('current_count')}/{DAILY_LIMIT}"
                    )
                else:
                    logger.info(
                        f"[VoyagerScraper] Daily count updated atomically: {row.get('current_count')}/{DAILY_LIMIT} "
                        f"(remaining: {row.get('remaining')})"
                    )
                return
        except Exception as e:
            logger.debug(f"[VoyagerScraper] RPC increment_account_daily_scrape unavailable, fallback: {e}")

        # Fallback to direct accounts table update
        try:
            usage = self._get_daily_usage()
            new_count = usage["count"] + added
            self.supabase.table("accounts").update({
                "daily_scrape_count": new_count,
                "last_scrape_date": usage["today"],
            }).eq("id", self.account_id).execute()
            logger.info(f"[VoyagerScraper] Daily count updated: {new_count}/{DAILY_LIMIT}")
        except Exception as e_up:
            logger.warning(f"[VoyagerScraper] Direct accounts update failed: {e_up}")

    # ─────────────────────────────────────────────────────────────────────────
    # HTTP LAYER
    # ─────────────────────────────────────────────────────────────────────────

    def _build_headers(self) -> Dict[str, str]:
        # Paranoia Layer 1 & 2: Dynamic timezone & locale matching account/proxy geo (Eradicates FLAW-14)
        return {
            "User-Agent": (
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/124.0.0.0 Safari/537.36"
            ),
            "Accept": "application/vnd.linkedin.normalized+json+2.1",
            "Accept-Language": "en-US,en;q=0.9",
            "csrf-token": self.jsessionid,
            "x-li-lang": "en_US",
            "x-li-track": json.dumps({
                "clientVersion": "1.13.5625",
                "mpVersion": "1.13.5625",
                "osName": "web",
                "timezoneOffset": self.timezone_offset,
                "timezone": self.timezone_name,
                "deviceFormFactor": "DESKTOP",
                "mpName": "voyager-web",
            }),
            "x-restli-protocol-version": "2.0.0",
            "x-li-page-instance": "urn:li:page:d_flagship3_search_srp_people;",
            "Referer": "https://www.linkedin.com/search/results/people/",
        }

    def _build_cookies(self) -> Dict[str, str]:
        # Paranoia Layer 1: Preserve full browser cookie jar alongside auth session tokens
        cookies = {
            "li_at": self.li_at,
            "JSESSIONID": f'"{self.jsessionid}"',
        }
        for c in self.cookies_raw:
            if isinstance(c, dict) and c.get("name") and c.get("value"):
                if c["name"] not in cookies:
                    cookies[c["name"]] = str(c["value"])
        return cookies

    def _fetch_page(self, search_params: Dict, start: int) -> Optional[Dict]:
        """
        Fetch one page of Voyager search results.
        Returns parsed JSON or None on soft failure.
        Raises VoyagerThrottled on 429/999.
        """
        # Paranoia Layer 0 & 1: Hard Fail-Closed Proxy Requirement (Eradicates FLAW-01)
        if not self.proxy_url and not os.environ.get("ALLOW_DIRECT_SCRAPE_FOR_TESTS"):
            raise ProxyRequiredError(
                f"[VoyagerScraper] Direct execution prohibited for account {self.account_id}. "
                "An authenticated residential proxy is strictly required to prevent datacenter IP bans."
            )

        variables = {
            "start": start,
            "count": PAGE_SIZE,
            "filters": "List()",
            "queryContext": "List(spellCorrectionEnabled->true,relatedSearchesEnabled->true)",
            "includeFiltersInResponse": False,
            **search_params,
        }

        # Build the Voyager search URL
        url = (
            "https://www.linkedin.com/voyager/api/search/hits"
            f"?decorationId=com.linkedin.voyager.dash.deco.search.SearchClusterCollection-175"
            f"&origin=FACETED_SEARCH"
            f"&q=people"
            f"&start={start}"
            f"&count={PAGE_SIZE}"
        )

        # Append search filters from the params dict
        if search_params.get("keywords"):
            url += f"&keywords={urllib.parse.quote(search_params['keywords'])}"
        if search_params.get("title"):
            url += f"&title={urllib.parse.quote(search_params['title'])}"
        if search_params.get("company"):
            url += f"&company={urllib.parse.quote(search_params['company'])}"
        if search_params.get("school"):
            url += f"&school={urllib.parse.quote(search_params['school'])}"
        if search_params.get("network"):
            url += f"&network={urllib.parse.quote(search_params['network'])}"
        if search_params.get("pastCompany"):
            url += f"&pastCompany={urllib.parse.quote(search_params['pastCompany'])}"
        if search_params.get("geoUrn"):
            url += f"&geoUrn={urllib.parse.quote(search_params['geoUrn'])}"
        if search_params.get("industry"):
            url += f"&industry={urllib.parse.quote(search_params['industry'])}"
        if search_params.get("function"):
            url += f"&function={urllib.parse.quote(search_params['function'])}"
        if search_params.get("companySize"):
            url += f"&companySize={urllib.parse.quote(search_params['companySize'])}"
        if search_params.get("seniority"):
            url += f"&seniority={urllib.parse.quote(search_params['seniority'])}"

        logger.info(f"[VoyagerScraper] Fetching page start={start}: {url[:120]}...")

        try:
            # Paranoia Layer 0 & 1: curl_cffi exact Chrome 124 TLS JA4 & HTTP/2 impersonation (Eradicates FLAW-02)
            if HAS_CURL_CFFI:
                proxies = {"http": self.proxy_url, "https": self.proxy_url} if self.proxy_url else None
                s = curl_requests.Session(impersonate="chrome124")
                resp = s.get(
                    url,
                    headers=self._build_headers(),
                    cookies=self._build_cookies(),
                    proxies=proxies,
                    timeout=15.0,
                )
            else:
                with httpx.Client(
                    headers=self._build_headers(),
                    cookies=self._build_cookies(),
                    proxies=self.proxy_url if self.proxy_url else None,
                    timeout=15.0,
                    follow_redirects=True,
                ) as client:
                    resp = client.get(url)

            if resp.status_code in (429, 999):
                raise VoyagerThrottled(
                    f"LinkedIn throttled the request (HTTP {resp.status_code}). "
                    "Backing off..."
                )

            if resp.status_code == 403:
                # 403 Forbidden: LinkedIn has revoked API access for this session.
                # Treat identically to 401 — mark account DISCONNECTED immediately.
                try:
                    self.supabase.table("accounts").update({
                        "status": "DISCONNECTED",
                    }).eq("id", self.account_id).execute()
                    logger.warning(
                        f"[VoyagerScraper] 403 Forbidden on account {self.account_id} — "
                        "marked DISCONNECTED in Supabase."
                    )
                except Exception as mark_err:
                    logger.error(f"[VoyagerScraper] Failed to mark account as DISCONNECTED on 403: {mark_err}")
                raise SessionExpired(
                    "LinkedIn has forbidden access to this session (403). "
                    "Please reconnect your LinkedIn account."
                )

            if resp.status_code == 401:
                # Immediately mark the account as DISCONNECTED in Supabase so the
                # frontend health badge and the session-expired banner fire right away.
                try:
                    self.supabase.table("accounts").update({
                        "status": "DISCONNECTED",
                    }).eq("id", self.account_id).execute()
                    logger.warning(
                        f"[VoyagerScraper] 401 on account {self.account_id} — "
                        "marked DISCONNECTED in Supabase."
                    )
                except Exception as mark_err:
                    logger.error(f"[VoyagerScraper] Failed to mark account as DISCONNECTED: {mark_err}")

                raise SessionExpired(
                    "Your LinkedIn session cookie has expired. "
                    "Please go to Accounts and reconnect your LinkedIn account."
                )

            if resp.status_code != 200:
                logger.warning(
                    f"[VoyagerScraper] Unexpected status {resp.status_code}, skipping page."
                )
                return None

            try:
                parsed = resp.json()
            except Exception:
                # Response is not JSON — LinkedIn returned an HTML page (auth-wall / login redirect).
                content_type = resp.headers.get("content-type", "")
                body_snippet = resp.text[:200] if resp.text else ""
                logger.warning(
                    f"[VoyagerScraper] Non-JSON response on account {self.account_id}. "
                    f"Content-Type: {content_type}. Body snippet: {body_snippet}"
                )
                # Detect authwall fingerprints
                if any(kw in resp.text for kw in ("authwall", "login", "sign-in", "checkpoint")):
                    try:
                        self.supabase.table("accounts").update({
                            "status": "DISCONNECTED",
                        }).eq("id", self.account_id).execute()
                        logger.warning(
                            f"[VoyagerScraper] Auth-wall redirect detected for account {self.account_id} — "
                            "marked DISCONNECTED."
                        )
                    except Exception as mark_err:
                        logger.error(f"[VoyagerScraper] Failed to mark account DISCONNECTED on authwall: {mark_err}")
                    raise SessionExpired(
                        "LinkedIn redirected to the login page (session silently expired). "
                        "Please reconnect your LinkedIn account."
                    )
                return None  # Unknown non-JSON but no authwall fingerprint — treat as soft failure
            return parsed

        except VoyagerThrottled:
            raise
        except SessionExpired:
            raise
        except Exception as e:
            logger.error(f"[VoyagerScraper] HTTP error on page start={start}: {e}")
            return None

    # ─────────────────────────────────────────────────────────────────────────
    # RESULT PARSING
    # ─────────────────────────────────────────────────────────────────────────

    def _parse_profiles(self, data: Dict) -> List[Dict[str, str]]:
        """
        Extract profile records from Voyager JSON response.
        LinkedIn's Voyager response structure can vary — we handle both
        the main 'elements' array and the nested 'included' entities.
        """
        profiles = []

        # Strategy 1: Walk the 'included' array for MiniProfile entities
        included = data.get("included", [])
        for entity in included:
            type_key = entity.get("$type", "")
            if "MiniProfile" not in type_key and "ProfileCard" not in type_key:
                continue

            first_name = entity.get("firstName", "")
            last_name = entity.get("lastName", "")
            headline = entity.get("occupation", "") or entity.get("headline", {})
            if isinstance(headline, dict):
                headline = headline.get("text", "")

            # The publicIdentifier gives us the /in/slug
            public_id = entity.get("publicIdentifier", "")
            if not public_id:
                # Try to pull from navigationUrl
                nav_url = entity.get("navigationUrl", "")
                match = re.search(r"/in/([^/?]+)", nav_url)
                if match:
                    public_id = match.group(1)

            location = entity.get("locationName", "") or entity.get("geoLocationName", "")
            company = ""
            if " at " in headline:
                company = headline.split(" at ", 1)[1].strip()
            elif "@" in headline:
                company = headline.split("@", 1)[1].strip()

            linkedin_url = f"https://www.linkedin.com/in/{public_id}" if public_id else ""

            profiles.append({
                "first_name": first_name,
                "last_name": last_name,
                "headline": headline,
                "company_name": company,
                "location": location,
                "linkedin_url": linkedin_url,
            })

        # Strategy 2: Walk the 'elements' → hits array if Strategy 1 yielded nothing
        if not profiles:
            elements = data.get("data", {}).get("elements", [])
            for element in elements:
                for hit in element.get("items", []):
                    target = hit.get("item", {}).get("entityResult", {})
                    if not target:
                        continue
                    
                    if os.environ.get("VOYAGER_DEBUG_LOG") == "1":
                        logger.warning(f"[VoyagerDebug] keys={list(target.keys())} raw={json.dumps(target)[:2000]}")

                    nav_url = target.get("navigationUrl", "")
                    match = re.search(r"/in/([^/?]+)", nav_url)
                    if not match:
                        continue
                    public_id = match.group(1)
                    title_obj = target.get("title", {})
                    full_name = title_obj.get("text", "") if isinstance(title_obj, dict) else ""
                    parts = full_name.strip().split(" ", 1)
                    first_name = parts[0] if parts else ""
                    last_name = parts[1] if len(parts) > 1 else ""
                    subtitle = target.get("primarySubtitle", {})
                    headline = subtitle.get("text", "") if isinstance(subtitle, dict) else ""
                    sec_sub = target.get("secondarySubtitle", {})
                    location = sec_sub.get("text", "") if isinstance(sec_sub, dict) else ""

                    company = ""
                    if " at " in headline:
                        company = headline.split(" at ", 1)[1].strip()
                    elif "@" in headline:
                        company = headline.split("@", 1)[1].strip()

                    profiles.append({
                        "first_name": first_name,
                        "last_name": last_name,
                        "headline": headline,
                        "company_name": company,
                        "location": location,
                        "linkedin_url": f"https://www.linkedin.com/in/{public_id}",
                    })

        return profiles

    # ─────────────────────────────────────────────────────────────────────────
    # PUBLIC SEARCH METHOD
    # ─────────────────────────────────────────────────────────────────────────
    def search_people(self, search_params: Dict, max_results: int = 100) -> List[Dict]:
        """
        Main entry point. Paginates through LinkedIn Voyager search results
        with human-like delays and anti-ban logic.

        :param search_params: Dict with optional keys: keywords, title, company,
                              school, network (same keys our URL builder uses)
        :param max_results: Hard cap on how many profiles to return
        :returns: List of lead dicts with first_name, last_name, headline, linkedin_url
        """
        ws_id = None
        # Paranoia Layer 1 & 2: Pre-flight Headroom Check (Eradicates FLAW-LI-05)
        # Verify workspace has sufficient credit headroom WITHOUT deducting upfront.
        try:
            acct_res = self.supabase.table("accounts").select("workspace_id").eq("id", self.account_id).single().execute()
            if acct_res and acct_res.data:
                ws_id = acct_res.data.get("workspace_id")
            if ws_id:
                usage_res = self.supabase.table("workspace_usage").select("leads_scraped_this_month").eq("workspace_id", ws_id).single().execute()
                current_used = usage_res.data.get("leads_scraped_this_month", 0) if usage_res and usage_res.data else 0
                monthly_limit = 10000
                if current_used >= monthly_limit:
                    logger.error(f"[VoyagerScraper] CRITICAL: Workspace {ws_id} exceeded monthly leads limit ({current_used}/{monthly_limit}).")
                    raise UsageLimitExceededError(f"Workspace {ws_id} exceeded monthly leads limit.")
        except UsageLimitExceededError:
            raise
        except Exception as e:
            logger.debug(f"[VoyagerScraper] Headroom check non-fatal note: {e}")

        # Layer 2: Check daily budget first
        allowed = self._check_daily_budget(max_results)
        logger.info(
            f"[VoyagerScraper] Starting search. Requested: {max_results}, "
            f"Allowed by daily budget: {allowed}"
        )

        all_profiles: List[Dict] = []
        start = 0
        retry_count = 0

        while len(all_profiles) < allowed:
            # Layer 4: Exponential backoff retry wrapper
            try:
                data = self._fetch_page(search_params, start)
            except SessionExpired:
                raise  # Always propagate session expiry immediately — no retry
            except VoyagerThrottled:
                retry_count += 1
                if retry_count > MAX_RETRIES:
                    logger.error(
                        f"[VoyagerScraper] Throttled {MAX_RETRIES} times in a row. Aborting."
                    )
                    raise
                backoff_secs = BACKOFF_BASE * (2 ** (retry_count - 1))
                logger.warning(
                    f"[VoyagerScraper] Throttled. Backing off for {backoff_secs}s "
                    f"(retry {retry_count}/{MAX_RETRIES})..."
                )
                time.sleep(backoff_secs)
                continue  # Retry same page

            if not data:
                logger.warning(f"[VoyagerScraper] Empty response at start={start}. Stopping.")
                break

            page_profiles = self._parse_profiles(data)
            if not page_profiles:
                logger.info(
                    f"[VoyagerScraper] No more profiles found at start={start}. "
                    "Reached end of results."
                )
                break

            all_profiles.extend(page_profiles)
            logger.info(
                f"[VoyagerScraper] Collected {len(all_profiles)}/{allowed} profiles so far."
            )
            retry_count = 0  # Reset retry counter on success
            start += PAGE_SIZE

            # Check if we have enough
            if len(all_profiles) >= allowed:
                break

            # Layer 1: Human-like random delay before next page
            delay = random.uniform(MIN_DELAY, MAX_DELAY)
            logger.info(f"[VoyagerScraper] Sleeping {delay:.1f}s before next page...")
            time.sleep(delay)

        # Trim to exact limit and update daily and workspace usage counts
        result = all_profiles[:allowed]
        if result:
            self._increment_daily_count(len(result))
            if ws_id:
                try:
                    self.supabase.rpc('increment_usage', {
                        'p_workspace_id': ws_id,
                        'p_type': 'leads',
                        'p_amount': len(result),
                        'p_limit': 10000
                    }).execute()
                    logger.info(f"[VoyagerScraper] Deducted exactly {len(result)} lead credits for workspace {ws_id}.")
                except Exception as e_deduct:
                    logger.warning(f"[VoyagerScraper] Post-scrape lead deduction note: {e_deduct}")

        logger.info(f"[VoyagerScraper] Done. Returning {len(result)} profiles.")
        return result

    # ─────────────────────────────────────────────────────────────────────────
    # DAILY BUDGET STATUS (for frontend meter)
    # ─────────────────────────────────────────────────────────────────────────

    def get_budget_status(self) -> Dict:
        """Return current day's usage for the frontend progress meter."""
        usage = self._get_daily_usage()
        return {
            "used": usage["count"],
            "limit": DAILY_LIMIT,
            "remaining": max(0, DAILY_LIMIT - usage["count"]),
            "reset_date": usage["today"],
        }
