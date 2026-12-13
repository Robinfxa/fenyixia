import { createContext, useContext, useState, useEffect, createElement, type ReactNode } from 'react'
import { mutate } from 'swr'
import type { User } from '../lib/api/auth'
import {
  getCurrentUser,
  onAuthChange,
  signIn as apiSignIn,
  signUp as apiSignUp,
  signOut as apiSignOut,
  updateProfile as apiUpdateProfile,
} from '../lib/api/auth'

interface AuthContextType {
  user: User | null
  loading: boolean
  profileCompleted: boolean | null
  signIn: (email: string, password: string, inviteToken?: string) => Promise<void>
  signUp: (email: string, password: string, inviteToken?: string) => Promise<void>
  signOut: () => Promise<void>
  updateProfile: (name: string, emoji: string, color: string) => Promise<void>
}

const AuthContext = createContext<AuthContextType | null>(null)

function deriveProfileCompleted(u: User | null): boolean | null {
  if (!u) return null
  if (typeof u.profile_completed === 'boolean') return u.profile_completed
  if (typeof u.user_metadata?.profile_completed === 'boolean') return u.user_metadata.profile_completed
  return Boolean(u.name)
}

function clearSwrGlobalCache() {
  void mutate(() => true, undefined, { revalidate: false })
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [loading, setLoading] = useState(true)
  const [profileCompleted, setProfileCompleted] = useState<boolean | null>(null)

  useEffect(() => {
    getCurrentUser()
      .then((u) => {
        setUser(u)
        setProfileCompleted(deriveProfileCompleted(u))
        setLoading(false)
      })
      .catch(() => {
        setUser(null)
        setProfileCompleted(null)
        setLoading(false)
      })

    const {
      data: { subscription },
    } = onAuthChange((u, event) => {
      if (event === 'SIGNED_OUT') {
        clearSwrGlobalCache()
        setUser(null)
        setProfileCompleted(null)
        setLoading(false)
        return
      }

      if (event === 'SIGNED_IN') {
        clearSwrGlobalCache()
      }

      setUser((prev) => {
        if (
          event === 'USER_UPDATED' &&
          prev &&
          u &&
          prev.id === u.id &&
          prev.name === u.name &&
          prev.emoji === u.emoji &&
          prev.color === u.color &&
          prev.avatar_url === u.avatar_url &&
          prev.profile_completed === u.profile_completed
        ) {
          return prev
        }
        return u
      })
      setProfileCompleted(deriveProfileCompleted(u))
      setLoading(false)
    })

    return () => subscription.unsubscribe()
  }, [])

  const signIn = async (email: string, password: string, inviteToken?: string) => {
    await apiSignIn(email, password, inviteToken)
  }

  const signUp = async (email: string, password: string, inviteToken?: string) => {
    await apiSignUp(email, password, inviteToken)
  }

  const signOut = async () => {
    await apiSignOut()
    clearSwrGlobalCache()
    setProfileCompleted(null)
  }

  const updateProfile = async (name: string, emoji: string, color: string) => {
    await apiUpdateProfile(name, emoji, color)
    setProfileCompleted(true)
  }

  return createElement(
    AuthContext.Provider,
    { value: { user, loading, profileCompleted, signIn, signUp, signOut, updateProfile } },
    children
  )
}

export function useAuth(): AuthContextType {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
