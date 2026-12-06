import useSWR from "swr"
import { fetcher, getActiveWorkspaceId } from "@/lib/apiClient"
import { useWorkspace } from "@/contexts/WorkspaceContext"

export interface UsageData {
  account_id: string
  action_type: string
  count: number
}

export interface AccountLimits {
  effective_limit: number
  used_today: number
  is_clamped_by_warmup: boolean
  has_manual_override: boolean
}

export function useAccountUsage(accountId?: string) {
  const { activeWorkspaceId, workspaces } = useWorkspace()
  const ready = Boolean(activeWorkspaceId && workspaces.length > 0 && getActiveWorkspaceId())
  const { data, error, isLoading, mutate } = useSWR<UsageData[]>(
    ready ? ["/api/elein/accounts/usage", activeWorkspaceId, accountId || "all"] : null,
    ([url]: [string, string, string]) => fetcher(url)
  )
  return { usageData: data, isLoading, error, mutate }
}

export function useAccountLimits(accountId: string, actionType: string = "connection_request") {
  const { activeWorkspaceId, workspaces } = useWorkspace()
  const ready = Boolean(activeWorkspaceId && workspaces.length > 0 && getActiveWorkspaceId())
  const { data, error, isLoading, mutate } = useSWR<AccountLimits>(
    accountId && ready ? [`/api/elein/accounts/${accountId}/limits?action_type=${actionType}`, activeWorkspaceId] : null,
    ([url]: [string, string]) => fetcher(url)
  )
  return { limits: data, isLoading, error, mutate }
}
