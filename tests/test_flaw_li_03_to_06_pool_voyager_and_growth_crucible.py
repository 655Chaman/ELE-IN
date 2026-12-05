"""
test_flaw_li_03_to_06_pool_voyager_and_growth_crucible.py — Sovereign Paranoia Crucible for Domain 1:
LinkedIn Browser Pool Deadlocks, Voyager Scraper Atomic Quota, Honest Credit Billing & Growth Engines.

Strict 3-Pass Crucible Protocol:
  Pass 1: Layer 0 - Foundational Deterministic Verification
  Pass 2: Layer 1 - Environmental Failure Analysis
  Pass 3: Layer 2 - Human / Cognitive Paranoia & Adversarial Defense
"""

import os
import json
import time
import uuid
import threading
from datetime import datetime, timezone
import pytest
from unittest.mock import MagicMock, patch

MOCK_COOKIES = json.dumps([
    {"name": "li_at", "value": "mock_li_at_secret_token"},
    {"name": "JSESSIONID", "value": "ajax:998877665544"}
])

from integrations.backend.services.linkedin_pool import (
    BrowserPool,
    BrowserPoolExhaustedError,
)
from integrations.backend.services.voyager_scraper import (
    VoyagerScraper,
    DailyLimitExceeded,
    UsageLimitExceededError,
    VoyagerThrottled,
    SessionExpired,
)
from campaigns.backend.services.elein_executor import EleInNodeExecutor


@pytest.fixture(autouse=True)
def mock_sync_playwright():
    """Mocks sync_playwright subprocess execution to avoid node driver dependency and sets low timeout."""
    with patch("integrations.backend.services.linkedin_pool.sync_playwright") as mock_pw_factory:
        mock_pw_inst = MagicMock()
        mock_pw_factory.return_value.start.return_value = mock_pw_inst
        with patch("integrations.backend.services.linkedin_pool.BROWSER_ACQUIRE_TIMEOUT_SECONDS", 0.05):
            yield mock_pw_inst


# ==============================================================================
# PASS 1: LAYER 0 — FOUNDATIONAL DETERMINISTIC VERIFICATION
# ==============================================================================

class TestPass1Layer0FoundationalVerification:
    """Pass 1: Core deterministic mechanics for BrowserPool permits, atomic increments, and lead deduction."""

    def test_browser_pool_eviction_safe_semaphore_accounting(self):
        """FLAW-LI-03: Evicting an in-flight browser context does NOT leak semaphore permits on release."""
        pool = BrowserPool(max_size=3)
        acc_id = "test-acc-permits-1"

        mock_browser = MagicMock()
        mock_context = MagicMock()
        mock_browser.is_connected.return_value = True

        def setup_func(pw):
            return mock_browser, mock_context

        # Acquire a browser context (permit 1 consumed, 2 remaining)
        ctx = pool.acquire(acc_id, setup_func)
        assert ctx == mock_context
        assert pool.active_semaphore_holders.get(acc_id) == 1

        # Simulate eviction while active (e.g. proxy rotation or security challenge)
        pool.evict(acc_id)
        assert acc_id not in pool.pool

        # Release the account
        pool.release(acc_id)
        assert acc_id not in pool.active_semaphore_holders

        # Now verify all 3 permits can be acquired simultaneously without deadlock
        acquired_accs = []
        for i in range(3):
            sub_id = f"test-sub-{i}"
            c = pool.acquire(sub_id, setup_func)
            acquired_accs.append(sub_id)

        # 4th acquire must timeout, proving exact capacity of 3
        with pytest.raises(BrowserPoolExhaustedError):
            pool.acquire("test-overflow", setup_func)

        # Clean up
        for a in acquired_accs:
            pool.release(a)

    def test_browser_pool_redis_lock_released_on_semaphore_timeout(self):
        """FLAW-LI-03: When semaphore acquisition times out, Redis distributed lock is properly released."""
        pool = BrowserPool(max_size=1)
        mock_redis = MagicMock()
        mock_redis.set.return_value = True

        mock_browser = MagicMock()
        mock_context = MagicMock()
        mock_browser.is_connected.return_value = True

        def setup_func(pw):
            return mock_browser, mock_context

        with patch("integrations.backend.services.linkedin_pool._get_redis_client", return_value=mock_redis):
            # Fill the pool
            pool.acquire("acc-holder-1", setup_func)

            # Second account attempts acquire with 0.1s timeout and fails semaphore
            with patch("integrations.backend.services.linkedin_pool.BROWSER_ACQUIRE_TIMEOUT_SECONDS", 0.05):
                with pytest.raises(BrowserPoolExhaustedError):
                    pool.acquire("acc-blocked-2", setup_func)

            # Verify Redis lock cleanup was called for acc-blocked-2
            assert "acc-blocked-2" not in pool.active_lock_tokens

            # Release acc-holder-1
            pool.release("acc-holder-1")

    def test_browser_pool_exception_releases_all_locks_and_permits(self):
        """FLAW-LI-03: Exception in setup_func releases semaphore permit, Redis lock, and local lock."""
        pool = BrowserPool(max_size=2)
        mock_redis = MagicMock()
        mock_redis.set.return_value = True

        def failing_setup(pw):
            raise RuntimeError("Simulated browser launch crash")

        with patch("integrations.backend.services.linkedin_pool._get_redis_client", return_value=mock_redis):
            with pytest.raises(RuntimeError, match="Simulated browser launch crash"):
                pool.acquire("acc-crash", failing_setup)

            # Verify permit was released and account is not in active holders
            assert "acc-crash" not in pool.active_semaphore_holders
            assert "acc-crash" not in pool.active_lock_tokens

            # Acc lock should be unlocked
            assert not pool.account_locks["acc-crash"].locked()

    def test_voyager_scraper_atomic_daily_scrape_rpc(self):
        """FLAW-LI-04: _increment_daily_count calls increment_account_daily_scrape atomic RPC."""
        mock_supabase = MagicMock()
        mock_supabase.rpc.return_value.execute.return_value = MagicMock(
            data=[{"success": True, "current_count": 25, "remaining": 125}]
        )

        scraper = VoyagerScraper(MOCK_COOKIES, "acc-uuid-1234", supabase=mock_supabase)
        scraper._increment_daily_count(added=10)

        # Assert RPC was invoked with exact parameter contract
        mock_supabase.rpc.assert_called_with(
            "increment_account_daily_scrape",
            {
                "p_account_id": "acc-uuid-1234",
                "p_amount": 10,
                "p_daily_limit": 150,
                "p_usage_date": datetime.now(timezone.utc).date().isoformat(),
            }
        )

    def test_voyager_scraper_no_upfront_lead_deduction(self):
        """FLAW-LI-05: search_people does NOT deduct leads upfront; deducts exact results post-flight."""
        mock_supabase = MagicMock()
        # Mock workspace resolution
        mock_supabase.table.return_value.select.return_value.eq.return_value.single.return_value.execute.return_value = MagicMock(
            data={"workspace_id": "ws-growth-alpha", "leads_scraped_this_month": 50}
        )
        mock_supabase.rpc.return_value.execute.return_value = MagicMock(data=[])

        scraper = VoyagerScraper(MOCK_COOKIES, "acc-uuid-1234", supabase=mock_supabase)
        scraper._check_daily_budget = MagicMock(return_value=50)

        # Mock page fetch returning 5 profiles on page 0 and then empty
        sample_profiles = [{"name": f"Lead {i}"} for i in range(5)]
        with patch.object(scraper, "_fetch_page", side_effect=[{"elements": []}, None]):
            with patch.object(scraper, "_parse_profiles", side_effect=[sample_profiles, []]):
                with patch.object(scraper, "_increment_daily_count"):
                    results = scraper.search_people(search_params={"keywords": "VP Sales"}, max_results=50)

        assert len(results) == 5
        # Verify post-flight deduction was called with EXACTLY 5 leads, not 50
        mock_supabase.rpc.assert_called_with(
            "increment_usage",
            {
                "p_workspace_id": "ws-growth-alpha",
                "p_type": "leads",
                "p_amount": 5,
                "p_limit": 10000,
            }
        )

    def test_growth_engines_wired_in_executor(self):
        """FLAW-LI-06: EleInNodeExecutor routes mobile_sync_invite and community_message actions."""
        mock_sb = MagicMock()
        mock_sb.table.return_value.select.return_value.eq.return_value.eq.return_value.limit.return_value.execute.return_value.data = []
        mock_sb.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value.data = []
        mock_sb.table.return_value.select.return_value.eq.return_value.execute.return_value.data = []
        mock_worker = MagicMock()
        mock_worker.send_mobile_sync_invite.return_value = {"status": "success"}
        mock_worker.send_community_message.return_value = {"status": "success"}
        executor = EleInNodeExecutor(worker=mock_worker, supabase=mock_sb, workspace_id="ws-enterprise")

        # 1. Test mobile sync invite dispatch
        mobile_data = {
            "first_name": "Sarah",
            "last_name": "Connor",
            "email": "sarah.connor@cyberdyne.io",
            "company": "Cyberdyne Systems",
        }
        res_mobile = executor.execute("mobile_sync_invite", mobile_data, "https://linkedin.com/in/sconnor")
        assert res_mobile["status"] == "success"
        assert res_mobile["mobile_sync"] is True
        assert res_mobile["batch_size"] >= 1

        # 2. Test community message dispatch
        comm_data = {
            "first_name": "John",
            "last_name": "Doe",
            "email": "johndoe@enterprise.org",
            "shared_group_id": "grp-9988",
            "message": "Hey John, saw you in the B2B SaaS Founders group!",
        }
        res_comm = executor.execute("community_message", comm_data, "https://linkedin.com/in/johndoe")
        assert res_comm["status"] == "success"
        assert res_comm["community_messaging"] is True
        assert res_comm["payload_ready"] is True


# ==============================================================================
# PASS 2: LAYER 1 — ENVIRONMENTAL FAILURE ANALYSIS
# ==============================================================================

class TestPass2Layer1EnvironmentalFailureAnalysis:
    """Pass 2: System and protocol edge cases (scrape failures, credit protection, concurrency)."""

    def test_voyager_scraper_failed_scrape_deducts_zero_credits(self):
        """FLAW-LI-05: When search encounters an immediate error, ZERO lead credits are deducted."""
        mock_supabase = MagicMock()
        mock_supabase.table.return_value.select.return_value.eq.return_value.single.return_value.execute.return_value = MagicMock(
            data={"workspace_id": "ws-growth-alpha", "leads_scraped_this_month": 50}
        )

        scraper = VoyagerScraper(MOCK_COOKIES, "acc-uuid-1234", supabase=mock_supabase)
        scraper._check_daily_budget = MagicMock(return_value=50)

        # Scraper encounters an immediate session expired error on page 0
        with patch.object(scraper, "_fetch_page", side_effect=SessionExpired("Session expired on page 0")):
            with pytest.raises(SessionExpired):
                scraper.search_people(search_params={"keywords": "CTO"}, max_results=50)

        # Zero credits must have been deducted via increment_usage
        mock_supabase.rpc.assert_not_called()

    def test_voyager_scraper_monthly_limit_exceeded_raises_immediately(self):
        """FLAW-LI-05: Pre-flight check halts execution immediately when monthly limit is exhausted."""
        mock_supabase = MagicMock()
        # Monthly limit is 10,000, current used is 10,000
        mock_supabase.table.return_value.select.return_value.eq.return_value.single.return_value.execute.return_value = MagicMock(
            data={"workspace_id": "ws-maxed-out", "leads_scraped_this_month": 10000}
        )

        scraper = VoyagerScraper(MOCK_COOKIES, "acc-uuid-1234", supabase=mock_supabase)

        with pytest.raises(UsageLimitExceededError, match="exceeded monthly leads limit"):
            scraper.search_people(search_params={"keywords": "Engineer"}, max_results=25)

    def test_browser_pool_eviction_under_concurrency(self):
        """FLAW-LI-03: High-concurrency acquire-evict-release cycle does not leak semaphore permits."""
        pool = BrowserPool(max_size=3)

        mock_browser = MagicMock()
        mock_context = MagicMock()
        mock_browser.is_connected.return_value = True

        def setup_func(pw):
            return mock_browser, mock_context

        def worker_cycle(acc_id):
            ctx = pool.acquire(acc_id, setup_func)
            time.sleep(0.01)
            # Evict during execution
            pool.evict(acc_id)
            pool.release(acc_id)

        threads = []
        for i in range(15):
            t = threading.Thread(target=worker_cycle, args=(f"concurrent-acc-{i}",))
            threads.append(t)
            t.start()

        for t in threads:
            t.join()

        # After 15 concurrent cycles with mid-flight evictions, pool must be able to acquire full max_size
        assert len(pool.active_semaphore_holders) == 0
        c1 = pool.acquire("check-1", setup_func)
        c2 = pool.acquire("check-2", setup_func)
        c3 = pool.acquire("check-3", setup_func)

        # 4th must fail cleanly
        with pytest.raises(BrowserPoolExhaustedError):
            pool.acquire("check-4", setup_func)

        pool.release("check-1")
        pool.release("check-2")
        pool.release("check-3")


# ==============================================================================
# PASS 3: LAYER 2 — HUMAN / COGNITIVE PARANOIA & ADVERSARIAL DEFENSE
# ==============================================================================

class TestPass3Layer2HumanParanoiaAndAdversarialDefense:
    """Pass 3: Malformed inputs, poisonous lead filtering, and migration integrity."""

    def test_migration_130_schema_and_rpc_lockdown(self):
        """FLAW-LI-04: Verifies Migration 130 creates increment_account_daily_scrape with row locking."""
        mig_path = "backend/migrations/130_atomic_daily_scrape_and_lead_deduction_safeguards.sql"
        assert os.path.exists(mig_path), f"Migration 130 missing at {mig_path}"

        with open(mig_path, "r", encoding="utf-8") as f:
            sql = f.read()

        assert "CREATE OR REPLACE FUNCTION public.increment_account_daily_scrape" in sql
        assert "p_account_id UUID" in sql
        assert "p_amount INT" in sql
        assert "p_daily_limit INT" in sql
        assert "p_usage_date DATE" in sql
        assert "FOR UPDATE" in sql
        assert "SECURITY DEFINER" in sql
        assert "SET search_path = public, pg_temp" in sql
        assert "REVOKE ALL ON FUNCTION public.increment_account_daily_scrape" in sql
        assert "GRANT EXECUTE ON FUNCTION public.increment_account_daily_scrape" in sql

    def test_mobile_sync_invite_rejects_poison_and_dnc_leads(self):
        """FLAW-LI-06: Mobile sync invite rejects malformed emails and DNC contacts defensively."""
        executor = EleInNodeExecutor(supabase=MagicMock(), workspace_id="ws-safe")

        # Poisoned email
        poison_data = {
            "first_name": "Attacker",
            "last_name": "Smith",
            "email": "not-an-email",
            "company": "Acme",
        }
        res_poison = executor.execute("mobile_sync_invite", poison_data, "https://linkedin.com/in/attacker")
        assert res_mobile_skipped(res_poison)

        # Missing email entirely
        no_email_data = {
            "first_name": "Ghost",
            "last_name": "User",
            "email": "",
            "company": "Acme",
        }
        res_no_email = executor.execute("mobile_sync_invite", no_email_data, "https://linkedin.com/in/ghost")
        assert res_mobile_skipped(res_no_email)

    def test_community_message_rejects_ineligible_candidates(self):
        """FLAW-LI-06: Community message rejects candidates without mutual group or event ID."""
        executor = EleInNodeExecutor(supabase=MagicMock(), workspace_id="ws-safe")

        # Candidate with no mutual community
        orphan_data = {
            "first_name": "Stranger",
            "last_name": "Prospect",
            "email": "stranger@cold.io",
            "shared_group_id": None,
            "shared_event_id": None,
            "message": "Hello!",
        }
        res = executor.execute("community_message", orphan_data, "https://linkedin.com/in/stranger")
        assert res["status"] == "skipped"
        assert "No mutual group" in res["reason"] or "NO_SHARED_COMMUNITY" in res["reason"]


def res_mobile_skipped(res):
    return res.get("status") in ("skipped", "error") or res.get("branch") == "failed"
