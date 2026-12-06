export function computeFunnelStepTransitionRate(currentCount: number, nextCount: number): number | null {
  const safeCurrent = Number(currentCount) || 0
  const safeNext = Number(nextCount) || 0
  if (safeCurrent <= 0) return null
  return Math.max(0, Math.round((safeNext / safeCurrent) * 100))
}

export function hasAnyConnectedSender(opts: {
  fleetAccountsCount?: number
  summaryTotalAccounts?: number
  filterSendersCount?: number
}): boolean {
  return Boolean(
    (Number(opts.fleetAccountsCount) || 0) > 0 ||
    (Number(opts.summaryTotalAccounts) || 0) > 0 ||
    (Number(opts.filterSendersCount) || 0) > 0
  )
}
