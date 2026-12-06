"""
CRUCIBLE VERIFICATION SUITE: FLAW-PR-01, FLAW-PR-02, FLAW-PR-03
Sovereign Paranoia Architecture (3-Layer Deterministic Verification)

Pass 1 (Layer 0): Core Deterministic Logic
- Comprehensive ISO-3166-1 alpha-2 country coverage (>= 240 nations & territories).
- Haversine distance and geodesic velocity calculation across global coordinates.
- Eradication of FLAW-PR-01 (impossible travel non-functional for ~90% of global nations).

Pass 2 (Layer 1): Environmental Failure Analysis
- Sub-national state/province coordinate resolution (FLAW-PR-02 intra-country blindspot eradication).
- Cross-border commute false positive immunity (adjacent country border buffer adjustment).
- High-velocity instantaneous hopping detection across borders.

Pass 3 (Layer 2): Kinetic/Cognitive Human Paranoia & Adversarial
- Reverse-proxy header spoofing defense (FLAW-PR-03 eradication).
- Untrusted direct peer rejection of cf-connecting-ip, cf-ipcountry, and x-forwarded-for.
- Strict ISO-3166-1/2 regex sanitization preventing header injection and false-cooling sabotage.
"""

import os
import pytest
from datetime import datetime, timezone, timedelta
from unittest.mock import MagicMock

from core.backend.services.impossible_travel_guard import (
    COUNTRY_CENTROIDS,
    SUB_NATIONAL_CENTROIDS,
    ADJACENT_COUNTRY_PAIRS,
    haversine_distance_km,
    resolve_geo_coordinates,
    calculate_geographic_velocity,
    is_trusted_proxy_ip,
    extract_trusted_client_ip_and_country,
    MAX_CREDIBLE_VELOCITY_KMH,
)


# ==============================================================================
# PASS 1: LAYER 0 - CORE DETERMINISTIC LOGIC (FLAW-PR-01)
# ==============================================================================

def test_pass1_layer0_country_centroids_comprehensive_coverage():
    """Verify COUNTRY_CENTROIDS covers all major global nations and territories (>= 240 entries)."""
    assert len(COUNTRY_CENTROIDS) >= 240, f"Expected >= 240 countries, found {len(COUNTRY_CENTROIDS)}"
    
    # Check previously omitted countries from audit
    previously_omitted = [
        "ZA",  # South Africa
        "MX",  # Mexico
        "BE",  # Belgium
        "NZ",  # New Zealand
        "HK",  # Hong Kong
        "KR",  # South Korea
        "DK",  # Denmark
        "FI",  # Finland
        "PT",  # Portugal
        "GR",  # Greece
        "TR",  # Turkey
        "AR",  # Argentina
        "CL",  # Chile
        "CO",  # Colombia
        "ID",  # Indonesia
        "MY",  # Malaysia
        "PH",  # Philippines
        "TH",  # Thailand
        "VN",  # Vietnam
    ]
    for code in previously_omitted:
        coords = COUNTRY_CENTROIDS.get(code)
        assert coords is not None, f"Omitted country {code} must be present in COUNTRY_CENTROIDS"
        lat, lon = coords
        assert -90.0 <= lat <= 90.0, f"Latitude {lat} out of bounds for {code}"
        assert -180.0 <= lon <= 180.0, f"Longitude {lon} out of bounds for {code}"


def test_pass1_layer0_haversine_formula_accuracy():
    """Verify Haversine distance formula calculates known distances accurately."""
    # London (51.5074, -0.1278) to Paris (48.8566, 2.3522) is ~343 km
    dist = haversine_distance_km(51.5074, -0.1278, 48.8566, 2.3522)
    assert 340.0 <= dist <= 350.0, f"Expected ~343 km, got {dist:.2f}"

    # New York (40.7128, -74.0060) to Tokyo (35.6762, 139.6503) is ~10,850 km
    dist_ny_tokyo = haversine_distance_km(40.7128, -74.0060, 35.6762, 139.6503)
    assert 10800.0 <= dist_ny_tokyo <= 10900.0, f"Expected ~10,850 km, got {dist_ny_tokyo:.2f}"


def test_pass1_layer0_velocity_detection_on_previously_omitted_countries():
    """Verify impossible travel detection now works for previously omitted countries (e.g. SG to ZA in 5 mins)."""
    now = datetime.now(timezone.utc)
    t1 = now - timedelta(minutes=5)
    t2 = now

    # Singapore (SG) to South Africa (ZA) is ~8,600 km
    res = calculate_geographic_velocity(
        prev_country="SG",
        prev_lat=None,
        prev_lon=None,
        prev_timestamp=t1,
        curr_country="ZA",
        curr_lat=None,
        curr_lon=None,
        curr_timestamp=t2,
    )

    assert res["is_anomaly"] is True
    assert res["distance_km"] > 8000.0
    assert res["velocity_kmh"] > MAX_CREDIBLE_VELOCITY_KMH
    assert "exceeds maximum threshold" in res["reason"]


# ==============================================================================
# PASS 2: LAYER 1 - ENVIRONMENTAL FAILURE ANALYSIS (FLAW-PR-02)
# ==============================================================================

def test_pass2_layer1_sub_national_us_coast_to_coast_detected():
    """Verify intra-country cross-coast hop (US-NY to US-CA in 10 mins) trips impossible travel."""
    now = datetime.now(timezone.utc)
    t1 = now - timedelta(minutes=10)
    t2 = now

    # US-NY to US-CA: ~3,900 km
    res = calculate_geographic_velocity(
        prev_country="US-NY",
        prev_lat=None,
        prev_lon=None,
        prev_timestamp=t1,
        curr_country="US-CA",
        curr_lat=None,
        curr_lon=None,
        curr_timestamp=t2,
    )

    assert res["is_anomaly"] is True
    assert res["distance_km"] > 3500.0
    # 3900 km in 10 min (0.166 h) = ~23,400 km/h
    assert res["velocity_kmh"] > 10000.0


def test_pass2_layer1_border_commute_false_positive_elimination():
    """Verify that moving between bordering countries (CH to FR) in 20 minutes does NOT falsely trip cooling."""
    now = datetime.now(timezone.utc)
    t1 = now - timedelta(minutes=20)
    t2 = now

    # Switzerland to France: centroids ~400km apart, but shared border.
    res = calculate_geographic_velocity(
        prev_country="CH",
        prev_lat=None,
        prev_lon=None,
        prev_timestamp=t1,
        curr_country="FR",
        curr_lat=None,
        curr_lon=None,
        curr_timestamp=t2,
    )

    assert res["is_anomaly"] is False
    assert res["velocity_kmh"] <= MAX_CREDIBLE_VELOCITY_KMH


def test_pass2_layer1_instantaneous_border_shift_still_flagged():
    """Verify that near-instantaneous cross-border shift (< 30s) IS flagged as an anomaly."""
    now = datetime.now(timezone.utc)
    t1 = now - timedelta(seconds=5)
    t2 = now

    # CH to FR in 5 seconds is a multi-login or proxy leak
    res = calculate_geographic_velocity(
        prev_country="CH",
        prev_lat=None,
        prev_lon=None,
        prev_timestamp=t1,
        curr_country="FR",
        curr_lat=None,
        curr_lon=None,
        curr_timestamp=t2,
    )

    assert res["is_anomaly"] is True
    assert "Near-instantaneous cross-regional shift" in res["reason"]


# ==============================================================================
# PASS 3: LAYER 2 - HUMAN PARANOIA & ADVERSARIAL DEFENSE (FLAW-PR-03)
# ==============================================================================

def test_pass3_layer2_untrusted_direct_peer_spoofed_headers_rejected():
    """Verify an untrusted public client cannot spoof cf-connecting-ip or cf-ipcountry."""
    # Attacker connects directly from public IP 198.51.100.55
    mock_request = MagicMock()
    mock_request.client.host = "198.51.100.55"
    mock_request.headers = {
        "cf-connecting-ip": "1.1.1.1",
        "cf-ipcountry": "SG",
        "x-forwarded-for": "8.8.8.8, 198.51.100.55"
    }

    # Ensure BEHIND_REVERSE_PROXY is not enabled for direct connection
    with pytest.MonkeyPatch.context() as mp:
        mp.delenv("BEHIND_REVERSE_PROXY", raising=False)
        mp.delenv("TRUSTED_PROXIES", raising=False)

        client_ip, country = extract_trusted_client_ip_and_country(mock_request)

        # Must reject the spoofed 1.1.1.1 / 8.8.8.8 and use true peer IP
        assert client_ip == "198.51.100.55"
        # Must discard untrusted client's cf-ipcountry
        assert country is None


def test_pass3_layer2_trusted_proxy_headers_accepted_and_sanitized():
    """Verify a verified reverse proxy (e.g. 127.0.0.1 or 10.0.0.1) forwards validated client IP and country."""
    mock_request = MagicMock()
    mock_request.client.host = "127.0.0.1"  # Local loopback reverse proxy
    mock_request.headers = {
        "cf-connecting-ip": "203.0.113.19",
        "cf-ipcountry": "FR",
        "x-forwarded-for": "203.0.113.19, 127.0.0.1"
    }

    client_ip, country = extract_trusted_client_ip_and_country(mock_request, trusted_proxy_cidrs=["127.0.0.1"])

    assert client_ip == "203.0.113.19"
    assert country == "FR"


def test_pass3_layer2_country_code_sanitization_rejects_injection():
    """Verify malicious or non-standard strings in country header are discarded."""
    mock_request = MagicMock()
    mock_request.client.host = "127.0.0.1"
    mock_request.headers = {
        "cf-connecting-ip": "203.0.113.19",
        "cf-ipcountry": "<script>alert(1)</script>"
    }

    client_ip, country = extract_trusted_client_ip_and_country(mock_request, trusted_proxy_cidrs=["127.0.0.1"])
    assert country is None

    # Test sub-national valid format
    mock_request.headers["cf-ipcountry"] = "US-CA"
    client_ip, country = extract_trusted_client_ip_and_country(mock_request, trusted_proxy_cidrs=["127.0.0.1"])
    assert country == "US-CA"
