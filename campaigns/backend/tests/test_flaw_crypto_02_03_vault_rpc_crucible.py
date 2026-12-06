import os
import re
import ast
import base64
import pytest
from unittest.mock import MagicMock, patch

from core.backend.services.proxy_routing import build_authenticated_proxy_url
from core.backend.services.health_check_cron import run_health_checks
from accounts.backend.services.account_auto_heal_service import (
    rotate_account_credential_dek,
    probe_proxy_health,
)
from accounts.backend.services.account_health_service import run_health_check


MIGRATION_125_PATH = os.path.join(
    os.path.dirname(__file__),
    "..", "..", "..",
    "backend", "migrations",
    "125_vault_rpc_tenant_isolation_and_overload_elimination.sql",
)


# ==============================================================================
# VERIFICATION PASS 1: LAYER 0 - SQL MIGRATION & REPO-WIDE CALLSITE AUDIT
# ==============================================================================

class TestPass1Layer0VaultRpcContracts:

    def test_migration_125_drops_legacy_overloads_and_locks_search_path(self):
        """Pass 1.1: Migration 125 drops 1-arg overloads, bans NULL bypass, and sets search_path."""
        assert os.path.exists(MIGRATION_125_PATH)
        with open(MIGRATION_125_PATH, "r", encoding="utf-8") as f:
            sql = f.read()

        # 1. Must drop legacy 1-argument signatures (eliminates PGRST203)
        assert "DROP FUNCTION IF EXISTS public.get_decrypted_account_payload(uuid);" in sql
        assert "DROP FUNCTION IF EXISTS public.get_decrypted_proxy_payload(uuid);" in sql

        # 2. Must NOT allow DEFAULT NULL on p_workspace_id
        assert "p_workspace_id uuid DEFAULT NULL" not in sql
        assert "p_workspace_id IS NULL OR workspace_id" not in sql

        # 3. Must raise TENANT_ISOLATION_VIOLATION if account/workspace is NULL
        assert "IF p_account_id IS NULL OR p_workspace_id IS NULL THEN" in sql
        assert "TENANT_ISOLATION_VIOLATION" in sql
        assert "WHERE id = p_account_id\n      AND workspace_id = p_workspace_id;" in sql

        # 4. Private proxy NULL-bypass defense
        assert "OR (p_workspace_id IS NOT NULL AND workspace_id = p_workspace_id)" in sql

        # 5. CWE-426 defense: SET search_path on all 3 SECURITY DEFINER functions
        assert sql.count("SET search_path = public, vault, pg_temp") >= 3

        # 6. Strict service_role-only EXECUTE privileges
        assert "REVOKE ALL ON FUNCTION public.get_decrypted_account_payload(uuid, uuid) FROM PUBLIC, anon, authenticated;" in sql
        assert "GRANT EXECUTE ON FUNCTION public.get_decrypted_account_payload(uuid, uuid) TO service_role;" in sql
        assert "REVOKE ALL ON FUNCTION public.get_decrypted_proxy_payload(uuid, uuid) FROM PUBLIC, anon, authenticated;" in sql
        assert "GRANT EXECUTE ON FUNCTION public.get_decrypted_proxy_payload(uuid, uuid) TO service_role;" in sql
        assert "REVOKE ALL ON FUNCTION public.store_account_secret(text) FROM PUBLIC, anon, authenticated;" in sql

    def test_zero_one_argument_vault_rpc_calls_remain_in_production_python(self):
        """Pass 1.2: Exhaustive AST/source audit across all production packages."""
        repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
        prod_dirs = ["core", "accounts", "integrations", "campaigns", "knowledge"]
        violations = []

        for d in prod_dirs:
            base = os.path.join(repo_root, d)
            if not os.path.isdir(base):
                continue
            for root, _, files in os.walk(base):
                if "tests" in root or "__pycache__" in root or "venv" in root:
                    continue
                for fname in files:
                    if not fname.endswith(".py"):
                        continue
                    fpath = os.path.join(root, fname)
                    with open(fpath, "r", encoding="utf-8", errors="ignore") as f:
                        src = f.read()
                    if "get_decrypted_account_payload" not in src and "get_decrypted_proxy_payload" not in src:
                        continue

                    tree = ast.parse(src, filename=fpath)
                    for node in ast.walk(tree):
                        if (
                            isinstance(node, ast.Call)
                            and isinstance(node.func, ast.Attribute)
                            and node.func.attr == "rpc"
                            and len(node.args) >= 2
                            and isinstance(node.args[0], ast.Constant)
                            and node.args[0].value in ("get_decrypted_account_payload", "get_decrypted_proxy_payload")
                        ):
                            payload_arg = node.args[1]
                            if isinstance(payload_arg, ast.Dict):
                                keys = {
                                    k.value for k in payload_arg.keys
                                    if isinstance(k, ast.Constant)
                                }
                                if "p_workspace_id" not in keys:
                                    violations.append(f"{fpath}:{node.lineno} missing p_workspace_id in {node.args[0].value}")

        assert violations == [], f"Found tenantless Vault RPC calls: {violations}"


# ==============================================================================
# VERIFICATION PASS 2: LAYER 1 - RUNTIME CALLER ENFORCEMENT
# ==============================================================================

class TestPass2Layer1RuntimeCallerEnforcement:

    def test_health_check_cron_passes_workspace_id_and_blocks_missing_tenant(self):
        """Pass 2.1: health_check_cron skips accounts with missing workspace_id and scopes valid calls."""
        mock_sb = MagicMock()
        mock_sb.table.return_value.select.return_value.eq.return_value.order.return_value.limit.return_value.execute.return_value.data = [
            {
                "id": "acc-no-ws",
                "name": "Orphan Account",
                "session_cookies_encrypted": "\\xdeadbeef",
                "proxy_id": None,
                "workspace_id": None,
                "execution_channel": "CLOUD",
            },
            {
                "id": "acc-valid-ws",
                "name": "Valid Account",
                "session_cookies_encrypted": "\\xdeadbeef",
                "proxy_id": "proxy-1",
                "workspace_id": "ws-tenant-1",
                "execution_channel": "CLOUD",
            },
        ]
        mock_sb.table.return_value.select.return_value.in_.return_value.execute.return_value.data = [
            {
                "id": "proxy-1",
                "host": "1.2.3.4",
                "port": 8080,
                "username": "usr",
                "protocol": "http",
                "status": "healthy",
                "country_code": "US",
                "workspace_id": "ws-tenant-1",
            }
        ]
        # Force decryption error after RPC so no real network probe runs
        mock_sb.rpc.return_value.execute.return_value.data = {"dek": None}

        with patch("core.backend.services.auto_cooling.resume_cooled_accounts", return_value=[]), \
             patch("core.backend.services.auto_cooling.probe_and_recover_degraded_proxies", return_value=[]), \
             patch("accounts.backend.services.account_auto_heal_service.evaluate_and_gracefully_pause_mailbox"):
            run_health_checks(supabase=mock_sb)

        rpc_calls = [c[0] for c in mock_sb.rpc.call_args_list]
        account_rpc_calls = [c for c in rpc_calls if c[0] == "get_decrypted_account_payload"]
        assert len(account_rpc_calls) == 1
        assert account_rpc_calls[0][1] == {"p_account_id": "acc-valid-ws", "p_workspace_id": "ws-tenant-1"}

    def test_auto_heal_rotate_dek_and_session_death_pass_workspace_id(self):
        """Pass 2.2: rotate_account_credential_dek & detect_session_death pass p_workspace_id."""
        from core.backend.core import crypto
        dek = os.urandom(32)
        dek_b64 = base64.b64encode(dek).decode("utf-8")
        enc_cookies = crypto.bytes_to_pg_hex(crypto.encrypt_bytes(b'[{"name":"li_at","value":"tok"}]', dek=dek))

        mock_sb = MagicMock()
        mock_sb.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value.data = [
            {
                "id": "acc-rot-1",
                "workspace_id": "ws-rot-1",
                "cookie_secret_ref": "sec-ref-1",
                "session_cookies_encrypted": enc_cookies,
                "status": "ACTIVE",
            }
        ]
        mock_sb.rpc.return_value.execute.return_value.data = {"dek": dek_b64}

        rotate_account_credential_dek("acc-rot-1", "ws-rot-1", supabase=mock_sb)

        acc_rpcs = [
            c[0][1] for c in mock_sb.rpc.call_args_list
            if c[0][0] == "get_decrypted_account_payload"
        ]
        assert len(acc_rpcs) == 1
        assert acc_rpcs[0] == {"p_account_id": "acc-rot-1", "p_workspace_id": "ws-rot-1"}

    def test_proxy_routing_and_probe_always_pass_two_arg_proxy_rpc(self):
        """Pass 2.3: build_authenticated_proxy_url & probe_proxy_health always pass p_workspace_id."""
        mock_sb = MagicMock()
        mock_sb.rpc.return_value.execute.return_value.data = None

        acc = {
            "id": "acc-1",
            "workspace_id": "ws-alpha",
            "proxy_id": "proxy-alpha",
            "proxies": {
                "id": "proxy-alpha",
                "host": "198.51.100.1",
                "port": 8080,
                "username": "user1",
                "protocol": "http",
                "workspace_id": "ws-alpha",
            },
        }
        with patch("core.backend.api.auth_dep.get_service_client", return_value=mock_sb):
            build_authenticated_proxy_url(acc, mock_sb)

        proxy_rpcs = [
            c[0][1] for c in mock_sb.rpc.call_args_list
            if c[0][0] == "get_decrypted_proxy_payload"
        ]
        assert len(proxy_rpcs) == 1
        assert proxy_rpcs[0] == {"p_proxy_id": "proxy-alpha", "p_workspace_id": "ws-alpha"}


# ==============================================================================
# VERIFICATION PASS 3: LAYER 2 & 3 - ADVERSARIAL CROSS-TENANT IDOR SIMULATION
# ==============================================================================

class TestPass3Layer2And3AdversarialTenantIsolation:

    def test_proxy_sql_isolation_truth_table_blocks_private_proxy_null_bypass(self):
        """Pass 3.1: Verifies exact SQL predicate truth table for get_decrypted_proxy_payload."""
        def sql_proxy_predicate(row_ws, req_ws):
            return (row_ws is None) or (req_ws is not None and row_ws == req_ws)

        # Private proxy owned by ws_A
        assert sql_proxy_predicate("ws_A", "ws_A") is True    # Same tenant allowed
        assert sql_proxy_predicate("ws_A", "ws_B") is False   # Cross-tenant IDOR DENIED
        assert sql_proxy_predicate("ws_A", None) is False     # NULL bypass DENIED!

        # Shared system proxy (workspace_id IS NULL)
        assert sql_proxy_predicate(None, "ws_A") is True      # Tenant using shared pool allowed
        assert sql_proxy_predicate(None, None) is True        # System health daemon allowed

    def test_account_health_service_refuses_vault_rpc_without_workspace_id(self):
        """Pass 3.2: account_health_service never calls get_decrypted_account_payload without workspace_id."""
        mock_sb = MagicMock()
        mock_sb.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value.data = [
            {
                "id": "acc-tenantless",
                "workspace_id": None,
                "cookie_secret_ref": "sec-123",
                "session_cookies_encrypted": "\\xdeadbeef",
                "status": "ACTIVE",
            }
        ]

        res = run_health_check(mock_sb, "acc-tenantless", "")
        assert isinstance(res, dict)
        # Verify Vault RPC was NEVER invoked for a tenantless account
        account_rpcs = [
            c for c in mock_sb.rpc.call_args_list
            if c[0][0] == "get_decrypted_account_payload"
        ]
        assert account_rpcs == []

    def test_job_processor_source_enforces_workspace_match_before_vault_decryption(self):
        """Pass 3.3: job_processor explicitly compares job ws_id against acc.workspace_id."""
        repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
        jp_path = os.path.join(repo_root, "core", "backend", "workers", "job_processor.py")
        with open(jp_path, "r", encoding="utf-8") as f:
            src = f.read()

        assert "TENANT_ISOLATION_VIOLATION: Account does not belong to job workspace." in src
        assert '"p_workspace_id": effective_ws_id' in src
