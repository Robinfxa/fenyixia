import useSWR, { mutate } from 'swr'
import { getFriends, getReceivedRequests, getSentRequests } from '../lib/api/friends'
import type { FriendWithAlias, FriendRequest } from '../lib/api/friends'
import { useAuth } from './useAuth'

const matchKey = (prefix: string) => (k: unknown) => Array.isArray(k) && k[0] === prefix

export function useFriends() {
  const { user } = useAuth()

  const { data: friends, isLoading: friendsLoading } = useSWR<FriendWithAlias[]>(
    user ? ['friends', user.id] : null,
    () => getFriends()
  )

  return {
    friends: friends || [],
    loading: friendsLoading,
  }
}

export function useReceivedRequests() {
  const { user } = useAuth()

  const { data, isLoading } = useSWR<FriendRequest[]>(
    user ? ['received-requests', user.id] : null,
    () => getReceivedRequests()
  )

  return {
    received: data || [],
    loading: isLoading,
  }
}

export function useSentRequests() {
  const { user } = useAuth()

  const { data, isLoading } = useSWR<FriendRequest[]>(
    user ? ['sent-requests', user.id] : null,
    () => getSentRequests()
  )

  return {
    sent: data || [],
    loading: isLoading,
  }
}

export function mutateFriends() {
  return mutate(matchKey('friends'))
}

export function mutateReceivedRequests() {
  return mutate(matchKey('received-requests'))
}

export function mutateSentRequests() {
  return mutate(matchKey('sent-requests'))
}

export function mutateAllFriendData() {
  return Promise.all([
    mutateFriends(),
    mutateReceivedRequests(),
    mutateSentRequests(),
    mutate(matchKey('groups')),
    mutate(matchKey('tags')),
    mutate(matchKey('weekly-settlements')),
  ])
}
