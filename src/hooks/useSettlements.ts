import useSWR, { mutate } from 'swr'
import { fetchSettlementCycles, confirmSettlement, skipSettlement } from '../lib/api/settlements'
import type { SettlementListResponse } from '../lib/api/settlements'
import { useAuth } from './useAuth'

export function useSettlements() {
  const { user } = useAuth()

  const { data, error, isLoading, mutate: revalidate } = useSWR<SettlementListResponse>(
    user ? ['weekly-settlements', user.id] : null,
    () => fetchSettlementCycles(),
    { revalidateOnFocus: true }
  )

  const confirmCycle = async (cycleId: string, proofImageUrl?: string | null, proofNote?: string) => {
    const res = await confirmSettlement(cycleId, proofImageUrl, proofNote)
    await Promise.all([
      revalidate(),
      mutate((k) => Array.isArray(k) && k[0] === 'bills'),
    ])
    return res
  }

  const skipCycle = async (cycleId: string) => {
    const res = await skipSettlement(cycleId)
    await revalidate()
    return res
  }

  return {
    cycles: data?.cycles || [],
    currentWeek: data?.current_week || null,
    loading: isLoading,
    error,
    refresh: revalidate,
    confirmCycle,
    skipCycle,
  }
}

export function mutateSettlements() {
  return mutate((k) => Array.isArray(k) && k[0] === 'weekly-settlements')
}
