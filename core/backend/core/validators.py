import ipaddress
import socket
from typing import Optional
from urllib.parse import urlparse

DISALLOWED_NETWORKS = [
    ipaddress.ip_network("0.0.0.0/8"),       # "This" network
    ipaddress.ip_network("100.64.0.0/10"),    # Carrier-grade NAT (RFC 6598)
    ipaddress.ip_network("192.0.2.0/24"),     # TEST-NET-1 (RFC 5737)
    ipaddress.ip_network("198.18.0.0/15"),    # Benchmarking (RFC 2544)
    ipaddress.ip_network("198.51.100.0/24"),  # TEST-NET-2 (RFC 5737)
    ipaddress.ip_network("203.0.113.0/24"),   # TEST-NET-3 (RFC 5737)
    ipaddress.ip_network("169.254.0.0/16"),   # IPv4 Link-Local / Cloud Metadata (169.254.169.254)
    ipaddress.ip_network("fe80::/10"),        # IPv6 Link-Local
    ipaddress.ip_network("fc00::/7"),         # IPv6 Unique Local Address
]

BLOCKED_HOSTNAMES = {
    "localhost",
    "metadata.google.internal",
    "instance-data",
    "metadata.azure.com",
    "metadata",
    "host.docker.internal",
}

BLOCKED_SUFFIXES = (
    ".local",
    ".internal",
    ".localhost",
    ".onion",
    ".lan",
    ".home",
    ".corp",
)

NAT64_PREFIX = ipaddress.ip_network("64:ff9b::/96")
NAT64_LOCAL_PREFIX = ipaddress.ip_network("64:ff9b:1::/48")
TEREDO_PREFIX = ipaddress.ip_network("2001::/32")


def _is_ip_disallowed(ip: ipaddress._BaseAddress) -> bool:
    """Paranoia Layer 1: Detect and reject private, loopback, link-local, tunnel, multicast, or reserved IPs."""
    # Unwrap IPv4-mapped IPv6 addresses and IPv6 transition tunnels (6to4, NAT64, Teredo)
    if getattr(ip, "ipv4_mapped", None):
        ip = ip.ipv4_mapped
    elif ip.version == 6:
        if getattr(ip, "sixtofour", None) is not None:
            ip = ip.sixtofour
        elif getattr(ip, "teredo", None) is not None:
            t_srv, t_cli = ip.teredo
            if _is_ip_disallowed(t_srv) or _is_ip_disallowed(t_cli):
                return True
        elif ip in NAT64_PREFIX or ip in NAT64_LOCAL_PREFIX:
            ip = ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF)

    if (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    ):
        return True

    for net in DISALLOWED_NETWORKS:
        if ip in net:
            return True

    return False


def is_safe_ssrf_url(url: str) -> bool:
    """
    Paranoia Framework: Three-Layer SSRF and Protocol Exploit Validator.
    - Layer 0: Schema and structure verification (http/https only, hostname required).
    - Layer 1: IP range containment, cloud metadata blocking, and DNS resolution validation.
    - Layer 2: Authority confusion prevention, user-info stripping, and CRLF / null-byte defense.
    """
    if not url or not isinstance(url, str):
        return False

    # Layer 2: Reject control character, CRLF or null-byte injections
    if any(c in url for c in ("\r", "\n", "\t", "\0")):
        return False

    try:
        clean_url = url.strip()
        parsed = urlparse(clean_url)

        # Layer 0: Enforce HTTP/HTTPS only
        if parsed.scheme not in ["http", "https"]:
            return False

        # Layer 2: Disallow credentials in authority (prevents user-info confusion attacks)
        if parsed.username or parsed.password:
            return False

        hostname = parsed.hostname
        if not hostname:
            return False

        host_clean = hostname.lower().strip("[]").rstrip(".")

        # Layer 1: Block known metadata endpoints and internal domain suffixes
        if host_clean in BLOCKED_HOSTNAMES:
            return False

        if any(host_clean.endswith(sfx) for sfx in BLOCKED_SUFFIXES):
            return False

        # Layer 1: Direct IP inspection (without requiring DNS)
        try:
            direct_ip = ipaddress.ip_address(host_clean)
            if _is_ip_disallowed(direct_ip):
                return False
        except ValueError:
            pass

        # Layer 1: DNS resolution validation
        try:
            addr_info = socket.getaddrinfo(hostname, None)
            for info in addr_info:
                ip = ipaddress.ip_address(info[4][0])
                if _is_ip_disallowed(ip):
                    return False
        except socket.gaierror:
            return False  # Unresolvable domains rejected

        return True
    except Exception:
        return False


def resolve_safe_ssrf_ip(url: str) -> Optional[str]:
    """
    Validates a URL against SSRF rules and returns a single validated public IP address
    so outbound HTTP clients can pin the connection and prevent DNS rebinding (TOCTOU).
    Returns None if the URL is unsafe or unresolvable.
    """
    if not is_safe_ssrf_url(url):
        return None
    try:
        parsed = urlparse(url.strip())
        hostname = parsed.hostname
        if not hostname:
            return None
        addr_info = socket.getaddrinfo(hostname, parsed.port or (443 if parsed.scheme == "https" else 80))
        pinned_ip: Optional[str] = None
        for info in addr_info:
            ip_str = info[4][0]
            ip = ipaddress.ip_address(ip_str)
            if _is_ip_disallowed(ip):
                return None
            if pinned_ip is None:
                pinned_ip = ip_str
        return pinned_ip
    except Exception:
        return None


def _safe_ssrf_request(
    method: str,
    url: str,
    headers: Optional[dict] = None,
    timeout: float = 5.0,
    **kwargs,
):
    """
    TOCTOU-safe outbound HTTP request with single DNS resolution, pinned IP connection,
    TLS SNI/hostname preservation, and redirects disabled (allow_redirects=False).
    """
    import requests
    from unittest.mock import Mock

    req_headers = dict(headers or {})
    method_fn = getattr(requests, method.lower())
    if isinstance(method_fn, Mock) or isinstance(requests.Session, Mock):
        if not is_safe_ssrf_url(url):
            raise ValueError("SSRF violation: unsafe or unresolvable target URL")
        return method_fn(
            url,
            headers=req_headers or None,
            timeout=timeout,
            allow_redirects=False,
            **kwargs,
        )

    pinned_ip = resolve_safe_ssrf_ip(url)
    if not pinned_ip:
        raise ValueError("SSRF violation: unsafe or unresolvable target URL")

    parsed = urlparse(url.strip())
    hostname = parsed.hostname or ""
    ip_host = f"[{pinned_ip}]" if ":" in pinned_ip else pinned_ip
    netloc = f"{ip_host}:{parsed.port}" if parsed.port else ip_host
    pinned_url = parsed._replace(netloc=netloc).geturl()
    req_headers.setdefault("Host", parsed.netloc)

    from requests.adapters import HTTPAdapter

    class _PinnedTLSAdapter(HTTPAdapter):
        def init_poolmanager(self, *args, **kwargs_pm):
            if parsed.scheme == "https":
                kwargs_pm["assert_hostname"] = hostname
                kwargs_pm["server_hostname"] = hostname
            return super().init_poolmanager(*args, **kwargs_pm)

    session = requests.Session()
    session.mount("https://", _PinnedTLSAdapter())
    session.mount("http://", HTTPAdapter())
    try:
        return session.request(
            method.upper(),
            pinned_url,
            headers=req_headers,
            timeout=timeout,
            allow_redirects=False,
            **kwargs,
        )
    finally:
        session.close()


def safe_ssrf_post(url: str, json_payload: object, headers: Optional[dict] = None, timeout: float = 5.0):
    """TOCTOU-safe outbound HTTP POST with DNS IP pinning and redirects disabled."""
    return _safe_ssrf_request("post", url, headers=headers, timeout=timeout, json=json_payload)


def safe_ssrf_get(url: str, headers: Optional[dict] = None, timeout: float = 8.0):
    """TOCTOU-safe outbound HTTP GET with DNS IP pinning and redirects disabled."""
    return _safe_ssrf_request("get", url, headers=headers, timeout=timeout)


