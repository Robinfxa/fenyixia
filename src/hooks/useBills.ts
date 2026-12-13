import useSWR, { mutate } from 'swr'
import type { Bill } from '../lib/types'
import { fetchMyBills } from '../lib/api/bills'
import { useAuth } from './useAuth'

function isLedgerKey(k: unknown, prefix: string): boolean {
  return Array.isArray(k) && k[0] === prefix
}

export function useBills() {
  const { user } = useAuth()

  const { data: bills, isLoading, error } = useSWR<Bill[]>(
    user ? ['bills', user.id] : null,
    () => fetchMyBills(user!.id)
  )

  return {
    bills: bills || [],
    loading: isLoading,
    error,
    reload: () => mutateBills(),
  }
}

/**
 * Revalidate user-scoped bills AND weekly settlements together
 * so SummaryCards / SettlementsPage never drift out of sync after bill mutations.
 */
export function mutateBills() {
  return Promise.all([
    mutate((k) => isLedgerKey(k, 'bills')),
    mutate((k) => isLedgerKey(k, 'weekly-settlements')),
  ])
}
