import httpx
from fastapi import HTTPException
import structlog
from typing import Any, Optional, Dict
import time
import threading
import asyncio
import random
from urllib.parse import urlparse, urlsplit, urlunsplit, urljoin

logger = structlog.get_logger(__name__)

# ==============================================================================
# PARANOIA FRAMEWORK: ALL OUTBOUND HTTP CALLS TO THIRD PARTIES MUST GO THROUGH 
# async_external_request(). NEVER USE requests OR httpx DIRECTLY. 
# BYPASSING THIS WILL GET OUR SERVER IP BLACKLISTED.
# ==============================================================================

# PER-SERVICE RATE LIMIT CONFIGURATION (calls per minute)
# Future devs: Tune these values here or add new services as needed.
RATE_LIMIT_CONFIG = {
    "hubspot": 100,
    "apollo": 50,
    "ghl": 100
}

# Domain mapping to service name
DOMAIN_TO_SERVICE = {
    "api.hubapi.com": "hubspot",
    "api.apollo.io": "apollo",
    "services.leadconnectorhq.com": "ghl"
}

class ThirdPartyRateLimitError(HTTPException):
    def __init__(self, detail: str):
        super().__init__(status_code=429, detail=detail)

class TokenBucketRateLimiter:
    def __init__(self, calls_per_minute: int):
        self.capacity = calls_per_minute
        self.tokens = calls_per_minute
        self.last_refill = time.monotonic()
        self.lock = threading.Lock()
        
    def consume(self) -> float:
        """
        Consumes one token if available. 
        Returns the sleep time required if no tokens are available.
        """
        now = time.monotonic()
        with self.lock:
            # Refill tokens based on time passed
            time_passed = now - self.last_refill
            if time_passed >= 60.0:
                self.tokens = self.capacity
                self.last_refill = now
            elif self.tokens < self.capacity:
                refill_amount = int((time_passed / 60.0) * self.capacity)
                if refill_amount > 0:
                    self.tokens = min(self.capacity, self.tokens + refill_amount)
                    self.last_refill = now

            if self.tokens >= 1:
                self.tokens -= 1
                return 0.0
            
            # Not enough tokens, calculate time until next full minute refill
            return 60.0 - (now - self.last_refill)

# Initialize token buckets for each service
rate_limiters = {
    service: TokenBucketRateLimiter(limit) 
    for service, limit in RATE_LIMIT_CONFIG.items()
}

def get_service_from_url(url: str) -> Optional[str]:
    domain = urlparse(url).netloc
    for known_domain, service in DOMAIN_TO_SERVICE.items():
        if known_domain in domain:
            return service
    return None

def _build_pinned_request_target(
    url: str,
    pinned_ip: Optional[str],
    headers: Optional[Dict[str, str]],
) -> tuple[str, Dict[str, str], Optional[str]]:
    parts = urlsplit(url)
    req_headers = dict(headers or {})
    sni_hostname: Optional[str] = None
    if pinned_ip:
        ip_host = f"[{pinned_ip}]" if ":" in pinned_ip else pinned_ip
        pinned_netloc = f"{ip_host}:{parts.port}" if parts.port else ip_host
        target_url = urlunsplit((parts.scheme, pinned_netloc, parts.path, parts.query, parts.fragment))
        if not any(k.lower() == "host" for k in req_headers):
            req_headers["Host"] = parts.netloc
        if parts.scheme.lower() == "https" and parts.hostname:
            sni_hostname = parts.hostname
        return target_url, req_headers, sni_hostname
    return url, req_headers, None


async def async_external_request(
    method: str,
    url: str,
    headers: Optional[Dict[str, str]] = None,
    json_data: Optional[Dict[str, Any]] = None,
    timeout: float = 10.0,
    enforce_ssrf: bool = True,
    follow_redirects: bool = False,
    **kwargs
) -> httpx.Response:
    """
    Central helper function to make external HTTP requests safely.
    Enforces SSRF validation + DNS IP pinning, validates redirect hops explicitly, and enforces strict timeouts.
    """
    pinned_ip: Optional[str] = None
    if enforce_ssrf:
        from core.backend.services.ssrf_guard import resolve_and_validate_outbound_url, SSRFValidationError
        try:
            url, pinned_ip = resolve_and_validate_outbound_url(url)
        except SSRFValidationError as ssrf_err:
            logger.warning("external_api.ssrf_blocked", url=url.split("?")[0], error=str(ssrf_err))
            raise HTTPException(status_code=400, detail=f"Outbound URL blocked by SSRF policy: {ssrf_err}")

    safe_url = url.split("?")[0]
    service = get_service_from_url(safe_url)
    
    # Layer 0 & 1: Rate limiting with Jitter
    if service and service in rate_limiters:
        limiter = rate_limiters[service]
        sleep_time = limiter.consume()
        if sleep_time > 0:
            jitter = random.uniform(0.1, 2.0)
            total_sleep = sleep_time + jitter
            logger.warning("external_api.rate_limit_throttle", service=service, sleep_time=total_sleep)
            await asyncio.sleep(total_sleep)

    max_retries = 3
    base_backoff = 2.0
    max_redirects = 5

    for attempt in range(max_retries + 1):
        try:
            current_url = url
            current_pinned_ip = pinned_ip
            active_method = method
            active_headers = dict(headers or {})
            active_json = json_data
            active_kwargs = dict(kwargs)

            async with httpx.AsyncClient(timeout=timeout, follow_redirects=False) as client:
                for hop in range(max_redirects + 1):
                    target_url, hop_headers, sni_hostname = (
                        _build_pinned_request_target(current_url, current_pinned_ip, active_headers)
                        if enforce_ssrf
                        else (current_url, active_headers, None)
                    )
                    req_kwargs = dict(active_kwargs)
                    if sni_hostname:
                        extensions = dict(req_kwargs.get("extensions") or {})
                        extensions.setdefault("sni_hostname", sni_hostname)
                        req_kwargs["extensions"] = extensions

                    response = await client.request(
                        method=active_method,
                        url=target_url,
                        headers=hop_headers,
                        json=active_json,
                        **req_kwargs,
                    )

                    if follow_redirects and response.status_code in (301, 302, 303, 307, 308):
                        location = response.headers.get("location")
                        if not location:
                            break
                        if hop >= max_redirects:
                            raise HTTPException(status_code=502, detail="Too many redirects from third-party API.")
                        next_url = urljoin(current_url, location)
                        if enforce_ssrf:
                            try:
                                next_url, current_pinned_ip = resolve_and_validate_outbound_url(next_url)
                            except SSRFValidationError as ssrf_err:
                                logger.warning("external_api.ssrf_redirect_blocked", url=next_url.split("?")[0], error=str(ssrf_err))
                                raise HTTPException(status_code=400, detail=f"Outbound redirect blocked by SSRF policy: {ssrf_err}")
                        else:
                            current_pinned_ip = None

                        curr_parts = urlsplit(current_url)
                        next_parts = urlsplit(next_url)
                        if (curr_parts.scheme.lower(), curr_parts.netloc.lower()) != (next_parts.scheme.lower(), next_parts.netloc.lower()):
                            active_headers = {
                                k: v for k, v in active_headers.items()
                                if k.lower() not in ("authorization", "cookie", "proxy-authorization", "host")
                            }
                        if response.status_code in (301, 302, 303) and active_method.upper() not in ("GET", "HEAD"):
                            active_method = "GET"
                            active_json = None
                            active_kwargs.pop("content", None)
                            active_kwargs.pop("data", None)
                        current_url = next_url
                        continue
                    break

                # Layer 1: Exponential backoff on 429
                if response.status_code == 429:
                    if attempt < max_retries:
                        backoff = base_backoff * (2 ** attempt) + random.uniform(0.1, 1.0)
                        logger.warning("external_api.429_received", url=safe_url, attempt=attempt+1, backoff=backoff)
                        await asyncio.sleep(backoff)
                        continue
                    else:
                        raise ThirdPartyRateLimitError(f"Third-party API rate limit exceeded ({safe_url}).")
                        
                return response
                
        except httpx.TimeoutException as e:
            if attempt < max_retries:
                backoff = base_backoff * (2 ** attempt) + random.uniform(0.1, 1.0)
                logger.warning("external_api.timeout_retry", url=safe_url, attempt=attempt+1, backoff=backoff)
                await asyncio.sleep(backoff)
                continue
            logger.error("external_api.timeout", url=safe_url, error=str(e))
            raise HTTPException(
                status_code=504,
                detail=f"Third-party API timeout ({safe_url}). The service is currently unreachable."
            )
        except httpx.RequestError as e:
            logger.error("external_api.request_error", url=safe_url, error=str(e))
            raise HTTPException(
                status_code=502,
                detail=f"Third-party API request failed ({safe_url}). The service is currently unreachable."
            )
        except (ThirdPartyRateLimitError, HTTPException):
            raise
        except Exception as e:
            logger.error("external_api.unknown_error", url=safe_url, error=str(e))
            raise HTTPException(
                status_code=502,
                detail="An unexpected error occurred while communicating with a third-party API."
            )


def validate_outbound_url_for_ssrf(url: str) -> tuple[bool, str]:
    """
    Security Hardening (VULN-11 & VULN-12):
    Delegates SSRF validation to canonical ssrf_guard so tunnel/CGNAT/port/userinfo checks stay consistent.
    """
    try:
        if not url or not isinstance(url, str):
            return False, "Invalid or empty URL"
        clean_url = url.strip().strip("\"'<>")
        from core.backend.services.ssrf_guard import validate_outbound_url
        validate_outbound_url(clean_url)
        return True, ""
    except Exception as e:
        return False, f"SSRF security validation error: {e}"
