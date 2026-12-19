"""
ssrf_guard.py — Comprehensive Server-Side Request Forgery (SSRF) & Private Network Defense
Pillar 7 (Phase 7.3) — Master Platform Hardening & Execution Plan

Rigorously designed under the Three-Layer Logic Architecture (Paranoia Framework):
  - Layer 0 (Foundational):
      * Strict protocol gating: only http and https allowed.
      * Strict port gating: only ports 80 and 443 allowed (blocks internal DBs, Redis, SSH, SMTP).
      * URL normalization and userinfo stripping.
  - Layer 1 (Environmental Failure Analysis — DNS & Subnet Resolution):
      * Synchronous DNS resolution to all IPv4 and IPv6 target addresses.
      * Hard block on Loopback (127.0.0.0/8, ::1), Link-Local / Cloud Metadata (169.254.0.0/16, fe80::/10),
        RFC 1918 Private Subnets (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16), CGNAT (100.64.0.0/10),
        IPv6 Unique-Local (fc00::/7), and Multicast/Reserved subnets.
      * Wildcard DNS domain block (.nip.io, .sslip.io, .xip.io, .vcap.me, .localtest.me).
      * Cloud internal metadata hostname block (metadata.google.internal, instance-data).
  - Layer 2 (Human Paranoia — Obfuscated IP Formats & Parser Exploits):
      * Normalizes and blocks decimal IPs (e.g. 2852039166 -> 169.254.169.254).
      * Normalizes and blocks octal IPs (e.g. 0251.0376.0251.0376 -> 169.254.169.254).
      * Normalizes and blocks hex IPs (e.g. 0xa9fea9fe -> 169.254.169.254).
      * Normalizes IPv4-mapped IPv6 (::ffff:169.254.169.254).
      * Throws HTTP 422 Unprocessable Entity with structured rejection details.
"""

from __future__ import annotations

import socket
import ipaddress
import re
from urllib.parse import urlsplit, urlunsplit
from typing import Optional, List, Tuple, Set, Union
from fastapi import HTTPException
import logging

logger = logging.getLogger(__name__)

ALLOWED_PROTOCOLS = {"http", "https"}
ALLOWED_PORTS = {80, 443}

WILDCARD_DNS_SUFFIXES = (
    ".nip.io",
    ".sslip.io",
    ".xip.io",
    ".vcap.me",
    ".localtest.me",
    ".127.0.0.1.traefik.me",
)

BLOCKED_INTERNAL_HOSTNAMES = {
    "localhost",
    "metadata.google.internal",
    "instance-data",
    "internal",
    "kube-dns",
    "kubernetes.default",
}

CGNAT_NETWORK = ipaddress.ip_network("100.64.0.0/10")
BENCHMARK_NETWORK = ipaddress.ip_network("198.18.0.0/15")
THIS_HOST_NETWORK = ipaddress.ip_network("0.0.0.0/8")
TEST_NET_NETWORKS = (
    ipaddress.ip_network("192.0.2.0/24"),
    ipaddress.ip_network("198.51.100.0/24"),
    ipaddress.ip_network("203.0.113.0/24"),
)
NAT64_PREFIX = ipaddress.ip_network("64:ff9b::/96")
NAT64_LOCAL_PREFIX = ipaddress.ip_network("64:ff9b:1::/48")


class SSRFValidationError(HTTPException):
    def __init__(self, detail: str, code: str = "SSRF_DETECTED"):
        super().__init__(status_code=422, detail={"code": code, "message": detail})


# =============================================================================
# 1. IP DE-OBFUSCATION (Layer 2 Paranoia)
# =============================================================================

def _extract_embedded_ips(ip: Union[ipaddress.IPv4Address, ipaddress.IPv6Address]) -> List[Union[ipaddress.IPv4Address, ipaddress.IPv6Address]]:
    """Unwraps IPv4-mapped, IPv4-compatible, NAT64, 6to4, and Teredo IPv6 addresses."""
    candidates: List[Union[ipaddress.IPv4Address, ipaddress.IPv6Address]] = [ip]
    if not isinstance(ip, ipaddress.IPv6Address):
        return candidates

    if getattr(ip, "ipv4_mapped", None):
        candidates.append(ip.ipv4_mapped)
    ip_int = int(ip)
    # Deprecated IPv4-compatible IPv6 (::x.x.x.x)
    if 0 < ip_int <= 0xFFFFFFFF and ip != ipaddress.IPv6Address("::1"):
        candidates.append(ipaddress.IPv4Address(ip_int))
    # RFC 6052 / 8215 NAT64 prefixes
    if ip in NAT64_PREFIX or ip in NAT64_LOCAL_PREFIX:
        candidates.append(ipaddress.IPv4Address(ip_int & 0xFFFFFFFF))
    # 6to4 (2002::/16)
    sixtofour = getattr(ip, "sixtofour", None)
    if sixtofour is not None:
        candidates.append(sixtofour)
    # Teredo (2001:0000::/32) -> (server, client)
    teredo = getattr(ip, "teredo", None)
    if teredo is not None:
        candidates.extend([teredo[0], teredo[1]])
    return candidates


def parse_and_normalize_ip(host_str: str) -> Optional[Union[ipaddress.IPv4Address, ipaddress.IPv6Address]]:
    """
    Paranoia Layer 2: Parses standard and obfuscated IP representations
    (decimal integer, octal notation, hex notation, IPv4-mapped/NAT64/6to4/IPv4-compat IPv6,
    and abbreviated IPv4 literals like 127.1).
    """
    clean = host_str.strip().strip("[]").lower()
    if "%" in clean:
        clean = clean.split("%", 1)[0]

    # 1. Standard IP
    try:
        ip = ipaddress.ip_address(clean)
        if getattr(ip, "ipv4_mapped", None):
            return ip.ipv4_mapped
        if isinstance(ip, ipaddress.IPv6Address):
            ip_int = int(ip)
            if 0 < ip_int <= 0xFFFFFFFF and ip != ipaddress.IPv6Address("::1"):
                return ipaddress.IPv4Address(ip_int)
            if ip in NAT64_PREFIX or ip in NAT64_LOCAL_PREFIX:
                return ipaddress.IPv4Address(ip_int & 0xFFFFFFFF)
            if getattr(ip, "sixtofour", None) is not None:
                return ip.sixtofour
        return ip
    except ValueError:
        pass

    # 2. Decimal integer IP (e.g. 2852039166 -> 169.254.169.254, or 2130706433 -> 127.0.0.1)
    if clean.isdigit():
        try:
            val = int(clean)
            if 0 <= val <= 0xFFFFFFFF:
                return ipaddress.IPv4Address(val)
        except ValueError:
            pass

    # 3. Hexadecimal integer IP (e.g. 0xa9fea9fe -> 169.254.169.254, or 0x7f000001 -> 127.0.0.1)
    if clean.startswith("0x"):
        try:
            val = int(clean, 16)
            if 0 <= val <= 0xFFFFFFFF:
                return ipaddress.IPv4Address(val)
        except ValueError:
            pass

    # 4. Octal or Dotted Hexadecimal notation (e.g. 0251.0376.0251.0376 or 0x7f.0.0.1)
    parts = clean.split(".")
    if len(parts) == 4:
        try:
            byte_vals = []
            for p in parts:
                if p.startswith("0x"):
                    v = int(p, 16)
                elif p.startswith("0") and len(p) > 1:
                    v = int(p, 8)
                else:
                    v = int(p, 10)
                if not (0 <= v <= 255):
                    raise ValueError("Byte out of range")
                byte_vals.append(v)
            return ipaddress.IPv4Address(bytes(byte_vals))
        except (ValueError, Exception):
            pass

    # 5. Abbreviated IPv4 forms (e.g. 127.1, 10.0.1, 0177.1) via socket.inet_aton
    if 1 <= len(parts) <= 4 and all(re.fullmatch(r"(?:0x[0-9a-f]+|0[0-7]*|[1-9][0-9]*)", p) for p in parts):
        try:
            packed = socket.inet_aton(clean)
            return ipaddress.IPv4Address(packed)
        except OSError:
            pass

    return None


def is_ip_blocked(ip: Union[ipaddress.IPv4Address, ipaddress.IPv6Address]) -> Tuple[bool, str]:
    """
    Paranoia Layer 1: Evaluates whether an IP address (or any IPv6-embedded IPv4 tunnel)
    belongs to any restricted or private CIDR range.
    """
    for candidate in _extract_embedded_ips(ip):
        if candidate.is_loopback:
            return True, f"Loopback address ({candidate}) is strictly forbidden"

        if candidate.is_link_local:
            return True, f"Link-local / cloud metadata address ({candidate}) is strictly forbidden"

        if candidate.is_private:
            return True, f"Private RFC 1918 / unique-local address ({candidate}) is strictly forbidden"

        if isinstance(candidate, ipaddress.IPv4Address):
            if candidate in CGNAT_NETWORK:
                return True, f"Carrier-Grade NAT / Shared address ({candidate}) is strictly forbidden"
            if candidate in THIS_HOST_NETWORK:
                return True, f"Current-network address ({candidate}) is strictly forbidden"
            if candidate in BENCHMARK_NETWORK:
                return True, f"Benchmark network address ({candidate}) is strictly forbidden"
            if any(candidate in net for net in TEST_NET_NETWORKS):
                return True, f"Documentation/TEST-NET address ({candidate}) is strictly forbidden"

        if candidate.is_unspecified:
            return True, f"Unspecified address ({candidate}) is strictly forbidden"

        if candidate.is_multicast:
            return True, f"Multicast address ({candidate}) is strictly forbidden"

        if getattr(candidate, "is_reserved", False):
            return True, f"Reserved address ({candidate}) is strictly forbidden"

        if str(candidate) == "169.254.169.254":
            return True, "Cloud Instance Metadata Service (169.254.169.254) is strictly forbidden"

    return False, ""


# =============================================================================
# 2. UNIVERSAL OUTBOUND URL VALIDATION (SSRF GUARD)
# =============================================================================

def _resolve_and_verify_ips(host: str, port: int) -> List[str]:
    """Resolves host via DNS twice and ensures every resolved IP is safe and consistent against rebinding."""
    resolved_lists: List[List[str]] = []
    for _ in range(2):
        try:
            addr_info = socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP)
            if not addr_info:
                raise SSRFValidationError(f"DNS resolution returned no valid IP addresses for host '{host}'")
        except SSRFValidationError:
            raise
        except socket.gaierror as dns_err:
            raise SSRFValidationError(f"Failed to resolve host '{host}' via DNS: {dns_err}")
        except Exception as exc:
            raise SSRFValidationError(f"DNS resolution error for '{host}': {exc}")

        ips_this_pass: List[str] = []
        for _family, _socktype, _proto, _canonname, sockaddr in addr_info:
            ip_str = str(sockaddr[0]).split("%", 1)[0]
            resolved_ip = parse_and_normalize_ip(ip_str)
            if resolved_ip is None:
                raise SSRFValidationError(f"SSRF Guard: Host '{host}' returned unparseable address '{ip_str}'")
            blocked, reason = is_ip_blocked(resolved_ip)
            if blocked:
                raise SSRFValidationError(
                    f"SSRF Guard: Host '{host}' resolves to forbidden address: {reason}"
                )
            ips_this_pass.append(ip_str)
        resolved_lists.append(ips_this_pass)

    # Fail closed if DNS resolution passes return disjoint IP sets (DNS rebinding indicator)
    common = [ip for ip in resolved_lists[0] if ip in set(resolved_lists[1])]
    if not common:
        raise SSRFValidationError(f"SSRF Guard: DNS rebinding detected for '{host}' (inconsistent resolution across passes)")
    return common


def resolve_and_validate_outbound_url(
    url: str,
    allowed_protocols: Optional[Set[str]] = None,
    allowed_ports: Optional[Set[int]] = None,
    allow_private: bool = False
) -> Tuple[str, Optional[str]]:
    """
    Paranoia Layer 0, 1 & 2: Validates outbound URLs against SSRF, CRLF/userinfo parser confusion,
    obfuscated/tunneled IPv6 formats (NAT64/6to4/Teredo), and returns (clean_url, pinned_ip)
    for DNS-rebinding TOCTOU elimination.
    """
    if not url or not isinstance(url, str):
        raise SSRFValidationError("Target URL cannot be empty")

    # Layer 2: Reject CRLF, tabs, null bytes, and ASCII control characters before parsing
    if any(ord(c) < 0x20 or ord(c) == 0x7F for c in url):
        raise SSRFValidationError("URL contains forbidden control characters or CRLF sequences")

    clean_url = url.strip()
    if not clean_url:
        raise SSRFValidationError("Target URL cannot be empty")

    try:
        parts = urlsplit(clean_url)
    except Exception as parse_err:
        raise SSRFValidationError(f"Invalid URL structure: {parse_err}")

    # 1. Protocol Gating (Layer 0)
    protocols = allowed_protocols or ALLOWED_PROTOCOLS
    scheme = (parts.scheme or "").lower()
    if scheme not in protocols:
        raise SSRFValidationError(
            f"Protocol '{scheme}' is forbidden. Allowed protocols: {', '.join(sorted(protocols))}"
        )

    # Layer 2: Block userinfo/credentials in authority and backslash authority confusion
    if parts.username is not None or parts.password is not None or "@" in (parts.netloc or "") or "\\" in (parts.netloc or ""):
        raise SSRFValidationError("URL authority must not contain userinfo credentials or backslashes")

    # 2. Hostname extraction (strip trailing DNS root dot before suffix/hostname checks)
    host = (parts.hostname or "").lower().strip().rstrip(".")
    if not host:
        raise SSRFValidationError("URL must include a valid target hostname")

    # 3. Port Gating (Layer 0)
    ports = allowed_ports or ALLOWED_PORTS
    port = parts.port
    if port is None:
        port = 443 if scheme == "https" else 80

    if port not in ports:
        raise SSRFValidationError(
            f"Port {port} is forbidden for outbound requests. Allowed ports: {', '.join(map(str, sorted(ports)))}"
        )

    if allow_private:
        return clean_url, None

    # 4. Block explicit internal hostnames & wildcard DNS services (Layer 1)
    if (
        host in BLOCKED_INTERNAL_HOSTNAMES
        or host.endswith(".localhost")
        or host.endswith(".internal")
        or host.endswith(".local")
    ):
        raise SSRFValidationError(f"Internal hostname '{host}' is forbidden")

    if any(host.endswith(sfx) for sfx in WILDCARD_DNS_SUFFIXES):
        raise SSRFValidationError(f"Wildcard DNS domain '{host}' is forbidden to prevent SSRF bypass")

    # 5. Check if host is direct IP (including decimal/octal/hex/IPv6-tunnel obfuscations)
    direct_ip = parse_and_normalize_ip(host)
    if direct_ip:
        blocked, reason = is_ip_blocked(direct_ip)
        if blocked:
            raise SSRFValidationError(f"SSRF Guard: {reason}")
        return clean_url, str(direct_ip)

    # 6. Synchronous DNS Resolution & Rebinding Check (Layer 1 Paranoia)
    safe_ips = _resolve_and_verify_ips(host, port)
    return clean_url, safe_ips[0]


def validate_outbound_url(
    url: str,
    allowed_protocols: Optional[Set[str]] = None,
    allowed_ports: Optional[Set[int]] = None,
    allow_private: bool = False
) -> str:
    """
    Paranoia Layer 0, 1 & 2: Validates outbound target URLs against SSRF, internal network probing,
    cloud metadata theft, obfuscated/tunneled IPs, CRLF/userinfo injection, and port scanning.
    """
    clean_url, _pinned_ip = resolve_and_validate_outbound_url(
        url,
        allowed_protocols=allowed_protocols,
        allowed_ports=allowed_ports,
        allow_private=allow_private,
    )
    return clean_url
