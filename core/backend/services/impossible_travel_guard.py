"""
Three-Layer Paranoia Framework: Impossible Travel & Geodesic Velocity Guard
=============================================================================
- Layer 0: Computes Haversine great-circle distance and geodesic velocity (km/h)
           between consecutive account operations. Flags velocities > 800 km/h.
- Layer 1: Enforces an automatic 3-hour cooldown window when impossible travel is detected,
           preventing LinkedIn Akamai edge challenge storms and session invalidation.
           Provides strict Channel Mutex: mutes cloud background execution (inbox_sync, health checks)
           whenever the user's Chrome Extension is actively executing from their home residential connection.
- Layer 2: Human paranoia: Validates coordinate boundaries, handles missing timestamps,
           resolves sub-national and country centroids across all ~250 ISO-3166-1/2 jurisdictions,
           filters border-crossing false positives, and validates reverse-proxy headers against spoofing.
"""

import os
import re
import math
import logging
import ipaddress
from datetime import datetime, timezone, timedelta
from typing import Optional, Dict, Any, Tuple, List, Set

logger = logging.getLogger(__name__)

# Max commercial aircraft velocity threshold before triggering impossible travel anomaly
MAX_CREDIBLE_VELOCITY_KMH = 800.0
# Minimum time between disparate geographic operations before velocity check applies
MIN_TIME_DELTA_SECONDS = 30.0
# Mandatory cooling period when impossible travel is flagged
IMPOSSIBLE_TRAVEL_COOLING_HOURS = 3
# Threshold in minutes to consider the extension actively running
EXTENSION_ACTIVE_WINDOW_MINUTES = 25

# ------------------------------------------------------------------------------
# Comprehensive ISO-3166-1 Alpha-2 Country & Dependency Centroids (~250 Total)
# Eliminates FLAW-PR-01 (blindspot where ~90% of global nations resolved to None).
# ------------------------------------------------------------------------------
COUNTRY_CENTROIDS: Dict[str, Tuple[float, float]] = {
    "AD": (42.5462, 1.6016),      # Andorra
    "AE": (23.4241, 53.8478),     # United Arab Emirates
    "AF": (33.9391, 67.7100),     # Afghanistan
    "AG": (17.0608, -61.7964),    # Antigua and Barbuda
    "AI": (18.2206, -63.0686),    # Anguilla
    "AL": (41.1533, 20.1683),     # Albania
    "AM": (40.0691, 45.0382),     # Armenia
    "AO": (-11.2027, 17.8739),    # Angola
    "AQ": (-75.2509, -0.0714),    # Antarctica
    "AR": (-38.4161, -63.6167),   # Argentina
    "AS": (-14.2710, -170.1322),  # American Samoa
    "AT": (47.5162, 14.5501),     # Austria
    "AU": (-25.2744, 133.7751),   # Australia
    "AW": (12.5211, -69.9683),    # Aruba
    "AX": (60.1785, 19.9156),     # Aland Islands
    "AZ": (40.1431, 47.5769),     # Azerbaijan
    "BA": (43.9159, 17.6791),     # Bosnia and Herzegovina
    "BB": (13.1939, -59.5432),    # Barbados
    "BD": (23.6850, 90.3563),     # Bangladesh
    "BE": (50.5039, 4.4699),      # Belgium
    "BF": (12.2383, -1.5616),     # Burkina Faso
    "BG": (42.7339, 25.4858),     # Bulgaria
    "BH": (26.0667, 50.5577),     # Bahrain
    "BI": (-3.3731, 29.9189),     # Burundi
    "BJ": (9.3077, 2.3158),       # Benin
    "BL": (17.9000, -62.8333),    # Saint Barthelemy
    "BM": (32.3214, -64.7574),    # Bermuda
    "BN": (4.5353, 114.7277),     # Brunei
    "BO": (-16.2902, -63.5887),   # Bolivia
    "BQ": (12.1784, -68.2385),    # Bonaire, Sint Eustatius and Saba
    "BR": (-14.2350, -51.9253),   # Brazil
    "BS": (25.0343, -77.3963),    # Bahamas
    "BT": (27.5142, 90.4336),     # Bhutan
    "BV": (-54.4232, 3.4132),     # Bouvet Island
    "BW": (-22.3285, 24.6849),    # Botswana
    "BY": (53.7098, 27.9534),     # Belarus
    "BZ": (17.1899, -88.4976),    # Belize
    "CA": (56.1304, -106.3468),   # Canada
    "CC": (-12.1642, 96.8710),    # Cocos (Keeling) Islands
    "CD": (-4.0383, 21.7587),     # Congo (DRC)
    "CF": (6.6111, 20.9395),      # Central African Republic
    "CG": (-0.2280, 15.8277),     # Congo (Republic)
    "CH": (46.8182, 8.2275),      # Switzerland
    "CI": (7.5400, -5.5471),      # Cote d'Ivoire
    "CK": (-21.2367, -159.7777),  # Cook Islands
    "CL": (-35.6751, -71.5430),   # Chile
    "CM": (7.3697, 12.3547),      # Cameroon
    "CN": (35.8617, 104.1954),    # China
    "CO": (4.5709, -74.2973),     # Colombia
    "CR": (9.7489, -83.7534),     # Costa Rica
    "CU": (21.5218, -77.7812),    # Cuba
    "CV": (16.0022, -24.0132),    # Cape Verde
    "CW": (12.1696, -68.9900),    # Curacao
    "CX": (-10.4475, 105.6904),   # Christmas Island
    "CY": (35.1264, 33.4299),     # Cyprus
    "CZ": (49.8175, 15.4730),     # Czechia
    "DE": (51.1657, 10.4515),     # Germany
    "DJ": (11.8251, 42.5903),     # Djibouti
    "DK": (56.2639, 9.5018),      # Denmark
    "DM": (15.4150, -61.3710),    # Dominica
    "DO": (18.7357, -70.1627),    # Dominican Republic
    "DZ": (28.0339, 1.6596),      # Algeria
    "EC": (-1.8312, -78.1834),    # Ecuador
    "EE": (58.5953, 25.0136),     # Estonia
    "EG": (26.8206, 30.8025),     # Egypt
    "EH": (24.2155, -12.8858),    # Western Sahara
    "ER": (15.1794, 39.7823),     # Eritrea
    "ES": (40.4637, -3.7492),     # Spain
    "ET": (9.1450, 40.4897),      # Ethiopia
    "FI": (61.9241, 25.7482),     # Finland
    "FJ": (-17.7134, 178.0650),   # Fiji
    "FK": (-51.7963, -59.5236),   # Falkland Islands
    "FM": (7.4256, 150.5508),     # Micronesia
    "FO": (61.8926, -6.9118),     # Faroe Islands
    "FR": (46.2276, 2.2137),      # France
    "GA": (-0.8037, 11.6094),     # Gabon
    "GB": (55.3781, -3.4360),     # United Kingdom
    "GD": (12.1165, -61.6790),    # Grenada
    "GE": (42.3154, 43.3569),     # Georgia
    "GF": (3.9339, -53.1258),     # French Guiana
    "GG": (49.4657, -2.5853),     # Guernsey
    "GH": (7.9465, -1.0232),      # Ghana
    "GI": (36.1408, -5.3536),     # Gibraltar
    "GL": (71.7069, -42.6043),    # Greenland
    "GM": (13.4432, -15.3101),    # Gambia
    "GN": (9.9456, -9.6966),      # Guinea
    "GP": (16.2650, -61.5510),    # Guadeloupe
    "GQ": (1.6508, 10.2679),      # Equatorial Guinea
    "GR": (39.0742, 21.8243),     # Greece
    "GS": (-54.4296, -36.5879),   # South Georgia
    "GT": (15.7835, -90.2308),    # Guatemala
    "GU": (13.4443, 144.7937),    # Guam
    "GW": (11.8037, -15.1804),    # Guinea-Bissau
    "GY": (4.8604, -58.9302),     # Guyana
    "HK": (22.3193, 114.1694),    # Hong Kong
    "HM": (-53.1000, 73.5000),    # Heard Island
    "HN": (15.2000, -86.2419),    # Honduras
    "HR": (45.1000, 15.2000),     # Croatia
    "HT": (18.9712, -72.2852),    # Haiti
    "HU": (47.1625, 19.5033),     # Hungary
    "ID": (-0.7893, 113.9213),    # Indonesia
    "IE": (53.1424, -7.6921),     # Ireland
    "IL": (31.0461, 34.8516),     # Israel
    "IM": (54.2361, -4.5481),     # Isle of Man
    "IN": (20.5937, 78.9629),     # India
    "IO": (-6.3432, 71.8765),     # British Indian Ocean Territory
    "IQ": (33.2232, 43.6793),     # Iraq
    "IR": (32.4279, 53.6880),     # Iran
    "IS": (64.9631, -19.0208),    # Iceland
    "IT": (41.8719, 12.5674),     # Italy
    "JE": (49.2144, -2.1312),     # Jersey
    "JM": (18.1096, -77.2975),    # Jamaica
    "JO": (30.5852, 36.2384),     # Jordan
    "JP": (36.2048, 138.2529),    # Japan
    "KE": (-0.0236, 37.9062),     # Kenya
    "KG": (41.2044, 74.7661),     # Kyrgyzstan
    "KH": (12.5657, 104.9910),    # Cambodia
    "KI": (-3.3704, -168.7340),   # Kiribati
    "KM": (-11.8750, 43.8722),    # Comoros
    "KN": (17.3578, -62.7830),    # Saint Kitts and Nevis
    "KP": (40.3399, 127.5101),    # North Korea
    "KR": (35.9078, 127.7669),    # South Korea
    "KW": (29.3117, 47.4818),     # Kuwait
    "KY": (19.5135, -80.5670),    # Cayman Islands
    "KZ": (48.0196, 66.9237),     # Kazakhstan
    "LA": (19.8563, 102.4955),    # Laos
    "LB": (33.8547, 35.8623),     # Lebanon
    "LC": (13.9094, -60.9789),    # Saint Lucia
    "LI": (47.1660, 9.5554),      # Liechtenstein
    "LK": (7.8731, 80.7718),      # Sri Lanka
    "LR": (6.4281, -9.4295),      # Liberia
    "LS": (-29.6099, 28.2336),    # Lesotho
    "LT": (55.1694, 23.8813),     # Lithuania
    "LU": (49.8153, 6.1296),      # Luxembourg
    "LV": (56.8796, 24.6032),     # Latvia
    "LY": (26.3351, 17.2283),     # Libya
    "MA": (31.7917, -7.0926),     # Morocco
    "MC": (43.7384, 7.4246),      # Monaco
    "MD": (47.4116, 28.3699),     # Moldova
    "ME": (42.7087, 19.3744),     # Montenegro
    "MF": (18.0708, -63.0501),    # Saint Martin
    "MG": (-18.7669, 46.8691),    # Madagascar
    "MH": (7.1315, 171.1845),     # Marshall Islands
    "MK": (41.6086, 21.7453),     # North Macedonia
    "ML": (17.5707, -3.9962),     # Mali
    "MM": (21.9162, 95.9560),     # Myanmar
    "MN": (46.8625, 103.8467),    # Mongolia
    "MO": (22.1987, 113.5439),    # Macau
    "MP": (15.0979, 145.6739),    # Northern Mariana Islands
    "MQ": (14.6415, -61.0242),    # Martinique
    "MR": (21.0079, -10.9408),    # Mauritania
    "MS": (16.7425, -62.1874),    # Montserrat
    "MT": (35.9375, 14.3754),     # Malta
    "MU": (-20.3484, 57.5522),    # Mauritius
    "MV": (3.2028, 73.2207),      # Maldives
    "MW": (-13.2543, 34.3015),    # Malawi
    "MX": (23.6345, -102.5528),   # Mexico
    "MY": (4.2105, 101.9758),     # Malaysia
    "MZ": (-18.6657, 35.5296),    # Mozambique
    "NA": (-22.9576, 18.4904),    # Namibia
    "NC": (-20.9043, 165.6180),   # New Caledonia
    "NE": (17.6078, 8.0817),      # Niger
    "NF": (-29.0408, 167.9547),   # Norfolk Island
    "NG": (9.0820, 8.6753),       # Nigeria
    "NI": (12.8654, -85.2072),    # Nicaragua
    "NL": (52.1326, 5.2913),      # Netherlands
    "NO": (60.4720, 8.4689),      # Norway
    "NP": (28.3949, 84.1240),     # Nepal
    "NR": (-0.5228, 166.9315),    # Nauru
    "NU": (-19.0544, -169.8672),  # Niue
    "NZ": (-40.9006, 174.8860),   # New Zealand
    "OM": (21.4735, 55.9754),     # Oman
    "PA": (8.5379, -80.7821),     # Panama
    "PE": (-9.1899, -75.0152),    # Peru
    "PF": (-17.6797, -149.4068),  # French Polynesia
    "PG": (-6.3150, 143.9555),    # Papua New Guinea
    "PH": (12.8797, 121.7740),    # Philippines
    "PK": (30.3753, 69.3451),     # Pakistan
    "PL": (51.9194, 19.1451),     # Poland
    "PM": (46.8852, -56.3159),    # Saint Pierre and Miquelon
    "PN": (-24.7036, -127.4393),  # Pitcairn Islands
    "PR": (18.2208, -66.5901),    # Puerto Rico
    "PS": (31.9522, 35.2332),     # Palestine
    "PT": (39.3999, -8.2245),     # Portugal
    "PW": (7.5150, 134.5825),     # Palau
    "PY": (-23.4425, -58.4438),   # Paraguay
    "QA": (25.3548, 51.1839),     # Qatar
    "RE": (-21.1151, 55.5364),    # Reunion
    "RO": (45.9432, 24.9668),     # Romania
    "RS": (44.0165, 21.0059),     # Serbia
    "RU": (61.5240, 105.3188),    # Russia
    "RW": (-1.9403, 29.8739),     # Rwanda
    "SA": (23.8859, 45.0792),     # Saudi Arabia
    "SB": (-9.6457, 160.1562),    # Solomon Islands
    "SC": (-4.6796, 55.4920),     # Seychelles
    "SD": (12.8628, 30.2176),     # Sudan
    "SE": (60.1282, 18.6435),     # Sweden
    "SG": (1.3521, 103.8198),     # Singapore
    "SH": (-24.1435, -10.0307),   # Saint Helena
    "SI": (46.1512, 14.9955),     # Slovenia
    "SJ": (77.5536, 23.6703),     # Svalbard and Jan Mayen
    "SK": (48.6690, 19.6990),     # Slovakia
    "SL": (8.4606, -11.7799),     # Sierra Leone
    "SM": (43.9424, 12.4578),     # San Marino
    "SN": (14.4974, -14.4524),    # Senegal
    "SO": (5.1521, 46.1996),      # Somalia
    "SR": (3.9193, -56.0278),     # Suriname
    "SS": (6.8770, 31.3070),      # South Sudan
    "ST": (0.1864, 6.6131),       # Sao Tome and Principe
    "SV": (13.7942, -88.8965),    # El Salvador
    "SX": (18.0425, -63.0548),    # Sint Maarten
    "SY": (34.8021, 38.9968),     # Syria
    "SZ": (-26.5225, 31.4659),    # Eswatini
    "TC": (21.6940, -71.7979),    # Turks and Caicos
    "TD": (15.4542, 18.7322),     # Chad
    "TF": (-49.2804, 69.3486),    # French Southern Territories
    "TG": (8.6195, 0.8248),       # Togo
    "TH": (15.8700, 100.9925),    # Thailand
    "TJ": (38.8610, 71.2761),     # Tajikistan
    "TK": (-8.9674, -171.8559),   # Tokelau
    "TL": (-8.8742, 125.7275),    # Timor-Leste
    "TM": (38.9697, 59.5563),     # Turkmenistan
    "TN": (33.8869, 9.5375),      # Tunisia
    "TO": (-21.1790, -175.1982),  # Tonga
    "TR": (38.9637, 35.2433),     # Turkey
    "TT": (10.6918, -61.2225),    # Trinidad and Tobago
    "TV": (-7.1095, 177.6493),    # Tuvalu
    "TW": (23.6978, 120.9605),    # Taiwan
    "TZ": (-6.3690, 34.8888),     # Tanzania
    "UA": (48.3794, 31.1656),     # Ukraine
    "UG": (1.3733, 32.2903),      # Uganda
    "UM": (19.2823, 166.6470),    # U.S. Outlying Islands
    "US": (37.0902, -95.7129),    # United States
    "UY": (-32.5228, -55.7658),   # Uruguay
    "UZ": (41.3775, 64.5853),     # Uzbekistan
    "VA": (41.9029, 12.4534),     # Vatican City
    "VC": (13.2528, -61.1971),    # Saint Vincent and the Grenadines
    "VE": (6.4238, -66.5897),     # Venezuela
    "VG": (18.4207, -64.6400),    # British Virgin Islands
    "VI": (18.3358, -64.8963),    # U.S. Virgin Islands
    "VN": (14.0583, 108.2772),    # Vietnam
    "VU": (-15.3767, 166.9592),   # Vanuatu
    "WF": (-13.7688, -177.1561),  # Wallis and Futuna
    "WS": (-13.7590, -172.1046),  # Samoa
    "YE": (15.5527, 48.5164),     # Yemen
    "YT": (-12.8275, 45.1662),    # Mayotte
    "ZA": (-30.5595, 22.9375),    # South Africa
    "ZM": (-13.1339, 27.8493),    # Zambia
    "ZW": (-19.0154, 29.1549),    # Zimbabwe
}

# ------------------------------------------------------------------------------
# Sub-National ISO-3166-2 Centroids (States, Provinces, Territories)
# Eliminates FLAW-PR-02: Intra-national blindspots (e.g. US-NY to US-CA hops).
# ------------------------------------------------------------------------------
SUB_NATIONAL_CENTROIDS: Dict[str, Tuple[float, float]] = {
    # United States (50 states + DC)
    "US-AL": (32.806671, -86.791130),
    "US-AK": (61.370716, -152.404419),
    "US-AZ": (33.729759, -111.431221),
    "US-AR": (34.969704, -92.373123),
    "US-CA": (36.116203, -119.681564),
    "US-CO": (39.059811, -105.311104),
    "US-CT": (41.597782, -72.755371),
    "US-DE": (39.318523, -75.507141),
    "US-FL": (27.766279, -81.686783),
    "US-GA": (33.040619, -83.643074),
    "US-HI": (21.094318, -157.498337),
    "US-ID": (44.240459, -114.478828),
    "US-IL": (40.349457, -88.986137),
    "US-IN": (39.849426, -86.258278),
    "US-IA": (42.011539, -93.210526),
    "US-KS": (38.526600, -96.726486),
    "US-KY": (37.668140, -84.670067),
    "US-LA": (31.169546, -91.867805),
    "US-ME": (44.693947, -69.381927),
    "US-MD": (39.063946, -76.802101),
    "US-MA": (42.230171, -71.530106),
    "US-MI": (43.326618, -84.536095),
    "US-MN": (45.694454, -93.900192),
    "US-MS": (32.741646, -89.678696),
    "US-MO": (38.456085, -92.288368),
    "US-MT": (46.921925, -110.454353),
    "US-NE": (41.125370, -98.268082),
    "US-NV": (38.313515, -117.055374),
    "US-NH": (43.452492, -71.563896),
    "US-NJ": (40.298904, -74.521011),
    "US-NM": (34.840515, -106.248482),
    "US-NY": (42.165726, -74.948051),
    "US-NC": (35.630066, -79.806419),
    "US-ND": (47.528912, -99.784012),
    "US-OH": (40.388783, -82.764915),
    "US-OK": (35.565342, -96.928917),
    "US-OR": (44.572021, -122.070938),
    "US-PA": (40.590752, -77.209755),
    "US-RI": (41.680893, -71.511780),
    "US-SC": (33.856892, -80.945007),
    "US-SD": (44.299782, -99.438828),
    "US-TN": (35.747845, -86.692345),
    "US-TX": (31.054487, -97.563461),
    "US-UT": (40.150032, -111.862434),
    "US-VT": (44.045876, -72.710686),
    "US-VA": (37.769337, -78.169968),
    "US-WA": (47.400902, -121.490494),
    "US-WV": (38.491226, -80.954453),
    "US-WI": (44.268543, -89.616508),
    "US-WY": (42.755966, -107.302490),
    "US-DC": (38.897438, -77.026817),
    # Canada (Provinces & Territories)
    "CA-ON": (51.2538, -85.3232),
    "CA-QC": (52.9399, -73.5491),
    "CA-BC": (53.7267, -127.6476),
    "CA-AB": (53.9333, -116.5765),
    "CA-MB": (53.7609, -98.8139),
    "CA-SK": (52.9399, -106.4509),
    "CA-NS": (44.6820, -63.7443),
    "CA-NB": (46.5653, -66.4619),
    "CA-NL": (53.1355, -57.6604),
    "CA-PE": (46.5107, -63.4168),
    "CA-NT": (64.8255, -124.8457),
    "CA-YT": (64.2823, -135.0000),
    "CA-NU": (70.2998, -83.1076),
    # Australia (States & Territories)
    "AU-NSW": (-31.8402, 145.6128),
    "AU-VIC": (-37.4713, 144.7852),
    "AU-QLD": (-20.9176, 142.7028),
    "AU-WA": (-27.6728, 121.6283),
    "AU-SA": (-30.0002, 136.2092),
    "AU-TAS": (-42.0409, 146.8087),
    "AU-ACT": (-35.4735, 149.0124),
    "AU-NT": (-19.4914, 132.5510),
    # United Kingdom (Home Nations)
    "GB-ENG": (52.3555, -1.1743),
    "GB-SCT": (56.4907, -4.2026),
    "GB-WLS": (52.1307, -3.7837),
    "GB-NIR": (54.7877, -6.4923),
}

# ------------------------------------------------------------------------------
# Adjacent Land-Border Country Pairs
# Eliminates FLAW-PR-02: Border-commute false positives (e.g. Geneva to Ferney-Voltaire).
# ------------------------------------------------------------------------------
ADJACENT_COUNTRY_PAIRS: Set[frozenset] = {
    frozenset({"FR", "CH"}), frozenset({"DE", "CH"}), frozenset({"IT", "CH"}), frozenset({"AT", "CH"}),
    frozenset({"FR", "DE"}), frozenset({"FR", "BE"}), frozenset({"BE", "NL"}), frozenset({"DE", "NL"}),
    frozenset({"DE", "AT"}), frozenset({"DE", "PL"}), frozenset({"DE", "CZ"}), frozenset({"AT", "IT"}),
    frozenset({"US", "CA"}), frozenset({"US", "MX"}), frozenset({"ES", "PT"}), frozenset({"GB", "IE"}),
    frozenset({"SG", "MY"}), frozenset({"DK", "DE"}), frozenset({"NO", "SE"}), frozenset({"SE", "FI"}),
    frozenset({"BE", "LU"}), frozenset({"FR", "LU"}), frozenset({"DE", "LU"}), frozenset({"FR", "IT"}),
    frozenset({"FR", "ES"}), frozenset({"IT", "SI"}), frozenset({"AT", "SI"}), frozenset({"CZ", "SK"}),
}

# ------------------------------------------------------------------------------
# Reverse Proxy Trusted CIDRs (FLAW-PR-03: Header Spoofing Protection)
# ------------------------------------------------------------------------------
TRUSTED_PRIVATE_NETWORKS = [
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("169.254.0.0/16"),
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("fc00::/7"),
]


class ImpossibleTravelAnomaly(Exception):
    """Raised when an operation is attempted with impossible geographic velocity."""
    pass


def haversine_distance_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """
    Paranoia Layer 0: Calculates the great-circle distance between two points
    on the Earth using the Haversine formula.
    """
    R = 6371.0  # Earth radius in kilometers

    # Sanitize inputs
    lat1 = max(-90.0, min(90.0, float(lat1)))
    lat2 = max(-90.0, min(90.0, float(lat2)))
    lon1 = max(-180.0, min(180.0, float(lon1)))
    lon2 = max(-180.0, min(180.0, float(lon2)))

    d_lat = math.radians(lat2 - lat1)
    d_lon = math.radians(lon2 - lon1)

    a = (
        math.sin(d_lat / 2.0) ** 2
        + math.cos(math.radians(lat1))
        * math.cos(math.radians(lat2))
        * math.sin(d_lon / 2.0) ** 2
    )
    c = 2.0 * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))
    return R * c


def resolve_geo_coordinates(
    country_code: Optional[str],
    lat: Optional[float] = None,
    lon: Optional[float] = None
) -> Optional[Tuple[float, float]]:
    """
    Paranoia Layer 2: Resolves explicit lat/lon, falling back to sub-national region
    or country centroid. Covers all ~250 ISO-3166 nations and territories.
    """
    if lat is not None and lon is not None:
        try:
            flat, flon = float(lat), float(lon)
            if -90.0 <= flat <= 90.0 and -180.0 <= flon <= 180.0:
                return flat, flon
        except (ValueError, TypeError):
            pass

    if country_code:
        norm_code = country_code.strip().upper()
        # 1. Check if sub-national code (e.g. US-CA, US-NY)
        if norm_code in SUB_NATIONAL_CENTROIDS:
            return SUB_NATIONAL_CENTROIDS[norm_code]

        # 2. Check base ISO-3166-1 alpha-2 country code
        base_code = norm_code.split("-")[0] if "-" in norm_code else norm_code
        if base_code in COUNTRY_CENTROIDS:
            return COUNTRY_CENTROIDS[base_code]

    return None


def calculate_geographic_velocity(
    prev_country: Optional[str],
    prev_lat: Optional[float],
    prev_lon: Optional[float],
    prev_timestamp: Optional[datetime],
    curr_country: Optional[str],
    curr_lat: Optional[float],
    curr_lon: Optional[float],
    curr_timestamp: Optional[datetime] = None,
) -> Dict[str, Any]:
    """
    Paranoia Layer 0 & 1: Computes distance, time delta, and velocity in km/h.
    Detects impossible travel anomalies.
    Accounts for sub-national state hops (FLAW-PR-02) and border commutes.
    """
    if curr_timestamp is None:
        curr_timestamp = datetime.now(timezone.utc)

    if prev_timestamp is None:
        return {
            "is_anomaly": False,
            "velocity_kmh": 0.0,
            "distance_km": 0.0,
            "delta_hours": 0.0,
            "reason": "No previous timestamp recorded",
        }

    # Ensure UTC timezone awareness
    if prev_timestamp.tzinfo is None:
        prev_timestamp = prev_timestamp.replace(tzinfo=timezone.utc)
    if curr_timestamp.tzinfo is None:
        curr_timestamp = curr_timestamp.replace(tzinfo=timezone.utc)

    delta_seconds = (curr_timestamp - prev_timestamp).total_seconds()
    if delta_seconds < 0:
        # Clock skew or out-of-order event; treat conservatively
        delta_seconds = abs(delta_seconds)

    prev_coords = resolve_geo_coordinates(prev_country, prev_lat, prev_lon)
    curr_coords = resolve_geo_coordinates(curr_country, curr_lat, curr_lon)

    if not prev_coords or not curr_coords:
        return {
            "is_anomaly": False,
            "velocity_kmh": 0.0,
            "distance_km": 0.0,
            "delta_hours": delta_seconds / 3600.0,
            "reason": "Insufficient coordinate data to evaluate velocity",
        }

    distance_km = haversine_distance_km(
        prev_coords[0], prev_coords[1], curr_coords[0], curr_coords[1]
    )

    # If within 50km (same city or metro region), consider safe regardless of time delta
    if distance_km < 50.0:
        return {
            "is_anomaly": False,
            "velocity_kmh": 0.0,
            "distance_km": distance_km,
            "delta_hours": delta_seconds / 3600.0,
            "reason": "Intra-metro operations within safe threshold",
        }

    # Centroid Geometry and Cross-Border Adjustment (FLAW-PR-02)
    # If using coarse country-level centroids without exact coordinates:
    is_country_centroid_used = (prev_lat is None or prev_lon is None or curr_lat is None or curr_lon is None)
    pair = frozenset({(prev_country or "").split("-")[0].upper(), (curr_country or "").split("-")[0].upper()})

    effective_distance_km = distance_km
    if is_country_centroid_used and pair in ADJACENT_COUNTRY_PAIRS and len(pair) == 2:
        # Bordering countries have 0 km ground border distance, while their centroids may be 300-600 km apart.
        # If delta time is at least 3 minutes (180s), discount centroid distance by the border buffer (450 km)
        # to avoid false positive impossible travel on normal border commutes (e.g. Geneva to Ferney-Voltaire).
        if delta_seconds >= 180.0:
            effective_distance_km = max(0.0, distance_km - 450.0)

    # If occurred within minimum delta seconds across significant distance (> 50km)
    if delta_seconds < MIN_TIME_DELTA_SECONDS:
        return {
            "is_anomaly": True,
            "velocity_kmh": 99999.0,
            "distance_km": effective_distance_km,
            "delta_hours": delta_seconds / 3600.0,
            "reason": f"Near-instantaneous cross-regional shift ({effective_distance_km:.1f} km in {delta_seconds:.1f}s)",
        }

    delta_hours = max(0.0001, delta_seconds / 3600.0)
    velocity_kmh = effective_distance_km / delta_hours

    is_anomaly = velocity_kmh > MAX_CREDIBLE_VELOCITY_KMH
    reason = (
        f"Velocity {velocity_kmh:.1f} km/h exceeds maximum threshold {MAX_CREDIBLE_VELOCITY_KMH} km/h"
        if is_anomaly
        else "Geographic velocity within credible commercial travel limits"
    )

    return {
        "is_anomaly": is_anomaly,
        "velocity_kmh": round(velocity_kmh, 2),
        "distance_km": round(effective_distance_km, 2),
        "delta_hours": round(delta_hours, 4),
        "reason": reason,
    }


def should_mute_cloud_execution(account: dict) -> Tuple[bool, str]:
    """
    Paranoia Layer 1: Strict Channel Mutex.
    Mutes cloud background execution (inbox_sync, health_checks) whenever
    the user's Chrome Extension is actively executing from their local browser.
    Prevents dual-IP flapping between user residential connection and cloud datacenter.
    """
    if account.get("execution_channel") != "EXTENSION":
        return False, "Account configured for cloud execution"

    last_active_raw = account.get("last_extension_active_at")
    if not last_active_raw:
        # Never active via extension yet; safe to run cloud sync
        return False, "Extension channel configured but no recent heartbeat recorded"

    try:
        if isinstance(last_active_raw, str):
            clean_ts = last_active_raw.replace("Z", "+00:00")
            last_dt = datetime.fromisoformat(clean_ts)
        elif isinstance(last_active_raw, datetime):
            last_dt = last_active_raw
        else:
            return False, "Invalid timestamp format"

        if last_dt.tzinfo is None:
            last_dt = last_dt.replace(tzinfo=timezone.utc)

        now = datetime.now(timezone.utc)
        elapsed = (now - last_dt).total_seconds() / 60.0

        if elapsed <= EXTENSION_ACTIVE_WINDOW_MINUTES:
            return True, (
                f"Chrome Extension was active {elapsed:.1f}m ago "
                f"(window: {EXTENSION_ACTIVE_WINDOW_MINUTES}m). "
                "Cloud execution muted to prevent dual-IP collision."
            )
        else:
            return False, f"Extension idle for {elapsed:.1f}m (> {EXTENSION_ACTIVE_WINDOW_MINUTES}m threshold)"
    except Exception as e:
        logger.warning(f"[ImpossibleTravelGuard] Error checking extension activity: {e}")
        return True, "Error checking extension activity — failing safe by muting cloud execution"


def is_trusted_proxy_ip(ip_str: Optional[str], custom_trusted_cidrs: Optional[List[str]] = None) -> bool:
    """
    Paranoia Layer 1: Determines whether an upstream peer IP is a trusted reverse proxy.
    """
    if not ip_str:
        return False
    try:
        addr = ipaddress.ip_address(ip_str.strip())
        for net in TRUSTED_PRIVATE_NETWORKS:
            if addr in net:
                return True
        if custom_trusted_cidrs:
            for cidr in custom_trusted_cidrs:
                if addr in ipaddress.ip_network(cidr.strip()):
                    return True
    except (ValueError, TypeError):
        return False
    return False


def extract_trusted_client_ip_and_country(
    request: Any,
    trusted_proxy_cidrs: Optional[List[str]] = None
) -> Tuple[Optional[str], Optional[str]]:
    """
    Paranoia Layer 0, 1 & 2: Resolves client IP and geo-country securely.
    - Prevents spoofed cf-connecting-ip / x-forwarded-for / cf-ipcountry header injection (FLAW-PR-03).
    - If request is directly from an untrusted public client without a reverse proxy,
      headers are ignored and peer IP is enforced.
    - Sanitizes country code against strict ISO 3166-1/2 format.
    """
    if not request:
        return None, None

    peer_ip = request.client.host if (hasattr(request, "client") and request.client) else None
    headers = getattr(request, "headers", {})

    behind_proxy_env = os.environ.get("BEHIND_REVERSE_PROXY", "").lower() in ("true", "1", "yes")
    trusted_env_cidrs = [c.strip() for c in os.environ.get("TRUSTED_PROXIES", "").split(",") if c.strip()]
    all_trusted_cidrs = (trusted_proxy_cidrs or []) + trusted_env_cidrs

    # Never blindly trust public direct peers solely because BEHIND_REVERSE_PROXY=true.
    is_peer_trusted = (
        is_trusted_proxy_ip(peer_ip, all_trusted_cidrs)
        if (all_trusted_cidrs or behind_proxy_env)
        else False
    )

    client_ip = peer_ip
    raw_country = None

    if is_peer_trusted:
        is_prod_runtime = (
            (os.environ.get("ENVIRONMENT") or "").lower() == "production"
            and not os.environ.get("PYTEST_CURRENT_TEST")
        )
        trust_cf = os.environ.get("TRUST_CLOUDFLARE_HEADERS", "").lower() in ("true", "1", "yes")
        allow_cf_headers = trust_cf or not is_prod_runtime

        cf_ip = headers.get("cf-connecting-ip") if allow_cf_headers else None
        x_real_ip = headers.get("x-real-ip")
        xff = headers.get("x-forwarded-for")

        def _valid_ip(cand: Optional[str]) -> Optional[str]:
            if not cand or not str(cand).strip():
                return None
            val = str(cand).strip()
            try:
                return str(ipaddress.ip_address(val))
            except ValueError:
                return None

        picked_ip = _valid_ip(cf_ip) or _valid_ip(x_real_ip)
        if not picked_ip and xff:
            parts = [p.strip() for p in xff.split(",") if p.strip()]
            if parts:
                # Pick rightmost untrusted valid IP hop so spoofed leftmost XFF headers cannot forge client IP
                selected_hop = None
                for hop in reversed(parts):
                    valid_hop = _valid_ip(hop)
                    if valid_hop and not is_trusted_proxy_ip(valid_hop, all_trusted_cidrs):
                        selected_hop = valid_hop
                        break
                picked_ip = selected_hop or _valid_ip(parts[-1])

        if picked_ip:
            client_ip = picked_ip

        raw_country = (
            (headers.get("cf-ipcountry") if allow_cf_headers else None)
            or headers.get("x-vercel-ip-country")
        )
    else:
        logger.debug(f"[ImpossibleTravelGuard] Untrusted peer {peer_ip}; ignoring unverified proxy headers.")
        client_ip = peer_ip
        raw_country = None

    clean_country = None
    if raw_country:
        cand = str(raw_country).strip().upper()
        if re.match(r"^[A-Z]{2}(-[A-Z0-9]{1,3})?$", cand):
            clean_country = cand

    return client_ip, clean_country


_geo_hop_locks_guard = threading.Lock() if "threading" in globals() else None


def _get_account_geo_lock(account_id: str):
    import threading
    global _geo_hop_locks_guard
    if _geo_hop_locks_guard is None:
        _geo_hop_locks_guard = threading.Lock()
    if not hasattr(_get_account_geo_lock, "_locks"):
        _get_account_geo_lock._locks = {}
    with _geo_hop_locks_guard:
        if account_id not in _get_account_geo_lock._locks:
            _get_account_geo_lock._locks[account_id] = threading.Lock()
        return _get_account_geo_lock._locks[account_id]


def record_and_verify_account_geodesic_hop(
    account_id: str,
    new_country: Optional[str],
    new_ip: Optional[str],
    channel: str,
    supabase: Any,
    new_lat: Optional[float] = None,
    new_lon: Optional[float] = None
) -> Dict[str, Any]:
    """
    Paranoia Layer 1 & 2: Atomically inspects and updates geographic footprint of the account in Supabase.
    If an impossible travel anomaly is tripped:
      1. Logs forensic record to 'impossible_travel_logs' table.
      2. Puts the account into a 3-hour cooldown window AND marks status RATE_LIMITED.
      3. Returns anomaly details.
    """
    with _get_account_geo_lock(str(account_id)):
        try:
            res = (
                supabase.table("accounts")
                .select("id, last_ip, last_country_code, last_geo_lat, last_geo_lon, last_activity_at, cooling_until")
                .eq("id", account_id)
                .single()
                .execute()
            )
            row = res.data or {}
        except Exception as fetch_err:
            logger.warning(f"[ImpossibleTravelGuard] Could not fetch account {account_id} geo footprint: {fetch_err}")
            return {"is_anomaly": False, "reason": "Failed to query historical footprint"}

        last_country = row.get("last_country_code")
        last_lat = row.get("last_geo_lat")
        last_lon = row.get("last_geo_lon")
        last_act_raw = row.get("last_activity_at")

        last_ts = None
        if last_act_raw:
            try:
                if isinstance(last_act_raw, str):
                    clean_ts = last_act_raw.replace("Z", "+00:00")
                    last_ts = datetime.fromisoformat(clean_ts)
                elif isinstance(last_act_raw, datetime):
                    last_ts = last_act_raw
                if last_ts is not None and last_ts.tzinfo is None:
                    last_ts = last_ts.replace(tzinfo=timezone.utc)
            except Exception:
                pass

        now = datetime.now(timezone.utc)
        evaluation = calculate_geographic_velocity(
            prev_country=last_country,
            prev_lat=last_lat,
            prev_lon=last_lon,
            prev_timestamp=last_ts,
            curr_country=new_country,
            curr_lat=new_lat,
            curr_lon=new_lon,
            curr_timestamp=now,
        )

        if evaluation.get("is_anomaly"):
            cooling_until = (now + timedelta(hours=IMPOSSIBLE_TRAVEL_COOLING_HOURS)).isoformat()
            logger.error(
                f"[ImpossibleTravelGuard] CRITICAL: Impossible travel detected for account {account_id}! "
                f"From {last_country} to {new_country} ({evaluation.get('distance_km')}km in "
                f"{evaluation.get('delta_hours')}h, velocity: {evaluation.get('velocity_kmh')} km/h). "
                f"Cooling account until {cooling_until}."
            )

            try:
                supabase.table("accounts").update({
                    "status": "RATE_LIMITED",
                    "status_changed_at": now.isoformat(),
                    "cooling_until": cooling_until,
                    "cooling_reason": f"IMPOSSIBLE_TRAVEL: {evaluation.get('reason')}",
                }).eq("id", account_id).execute()
            except Exception as upd_err:
                logger.error(f"[ImpossibleTravelGuard] Failed to cool account: {upd_err}")

            try:
                supabase.table("impossible_travel_logs").insert({
                    "account_id": account_id,
                    "prev_country": last_country,
                    "curr_country": new_country,
                    "prev_ip": row.get("last_ip"),
                    "curr_ip": new_ip,
                    "distance_km": evaluation.get("distance_km"),
                    "velocity_kmh": evaluation.get("velocity_kmh"),
                    "channel": channel,
                    "detected_at": now.isoformat(),
                }).execute()
            except Exception:
                pass

            return evaluation

        resolved = resolve_geo_coordinates(new_country, new_lat, new_lon)
        upd_payload = {
            "last_country_code": new_country,
            "last_ip": new_ip,
            "last_activity_at": now.isoformat(),
        }
        if resolved:
            upd_payload["last_geo_lat"] = resolved[0]
            upd_payload["last_geo_lon"] = resolved[1]

        try:
            supabase.table("accounts").update(upd_payload).eq("id", account_id).execute()
        except Exception as save_err:
            logger.debug(f"[ImpossibleTravelGuard] Non-blocking error saving geo footprint: {save_err}")

        return evaluation
