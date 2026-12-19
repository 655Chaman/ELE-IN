-- Migration 133: Enforce Row Level Security on public.billing_transactions
-- Idempotent lockdown closing any live-schema gap where billing_transactions
-- existed without RLS enabled (preventing unauthenticated anon-key reads).

ALTER TABLE IF EXISTS public.billing_transactions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own workspace billing transactions" ON public.billing_transactions;
DROP POLICY IF EXISTS billing_transactions_tenant_isolation ON public.billing_transactions;
DROP POLICY IF EXISTS billing_transactions_service_role_all ON public.billing_transactions;

-- Authenticated workspace members may only read their own workspace's billing transactions.
CREATE POLICY billing_transactions_tenant_isolation
  ON public.billing_transactions
  FOR SELECT
  TO authenticated
  USING (
    workspace_id IN (SELECT public.my_workspace_ids())
  );

-- Service role retains full access for backend checkout/webhook writes.
CREATE POLICY billing_transactions_service_role_all
  ON public.billing_transactions
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- Explicitly revoke direct anon access as defense-in-depth.
REVOKE ALL ON TABLE public.billing_transactions FROM anon;
