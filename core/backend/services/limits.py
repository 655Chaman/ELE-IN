from datetime import datetime, timezone
import logging
from typing import Optional
import pytz

logger = logging.getLogger(__name__)

def get_effective_usage_date(tz_str: Optional[str] = None) -> str:
    """
    Paranoia Layer 0, 1 & 2: Calculates the current date in YYYY-MM-DD format
    respecting the account's or campaign's target timezone.
    - Layer 0: Computes local date using pytz timezone.
    - Layer 1: Falls back gracefully to UTC if tz_str is missing, unknown, or malformed.
    - Layer 2: Sanitizes inputs against unexpected types.
    """
    if not tz_str or not isinstance(tz_str, str):
        return datetime.now(timezone.utc).strftime("%Y-%m-%d")
    
    clean_tz = tz_str.strip()
    try:
        tz = pytz.timezone(clean_tz)
        return datetime.now(tz).strftime("%Y-%m-%d")
    except Exception:
        return datetime.now(timezone.utc).strftime("%Y-%m-%d")

def check_and_increment_limit(supabase, account_id: str, action_type: str, account_data: dict, tz_str: Optional[str] = None) -> bool:
    """
    DEPRECATED: Use the Postgres RPC `try_consume_daily_action` directly.
    This Python wrapper exists for backward compatibility only.
    """
    try:
        usage_date = get_effective_usage_date(tz_str)
        result = supabase.rpc('try_consume_daily_action', {
            'p_account_id': account_id,
            'p_action_type': action_type,
            'p_usage_date': usage_date
        }).execute()
        return bool(result.data)
    except Exception as e:
        logger.error(f"Error in check_and_increment_limit: {e}")
        return False
