import {
  api,
  getAuthToken,
  setAuthToken,
  setStoredUser,
  getStoredUser,
  clearAuthSession,
  subscribeAuthChange,
} from '../apiClient';

export interface User {
  id: string;
  email: string;
  name?: string;
  emoji?: string;
  color?: string;
  avatar_url?: string | null;
  profile_completed?: boolean;
  user_metadata?: {
    name?: string;
    emoji?: string;
    color?: string;
    avatar_url?: string | null;
    profile_completed?: boolean;
  };
}

export interface UserIdentity {
  id: string;
  user_id: string;
  identity_data?: Record<string, any>;
  provider: string;
  created_at?: string;
  last_sign_in_at?: string;
  updated_at?: string;
}

export async function getCurrentUser(): Promise<User | null> {
  const token = getAuthToken();
  if (!token) {
    clearAuthSession();
    return null;
  }

  const cached = getStoredUser();
  try {
    const res = await api.get<{ user: User }>('/api/auth/me');
    if (res?.user) {
      setStoredUser(res.user, 'USER_UPDATED');
      return res.user;
    }
    return null;
  } catch (err: any) {
    if (err?.status === 401) {
      clearAuthSession();
      return null;
    }
    // Only fall back to cached user on transient offline/network error (not 401)
    return cached;
  }
}

export async function signUp(
  email: string,
  password: string,
  inviteToken?: string
): Promise<{ user: User; session: any }> {
  const res = await api.post<{ user: User; token: string; session: any }>('/api/auth/signup', {
    email,
    password,
    pin: password,
    invite_token: inviteToken || undefined,
  });

  if (res.token) {
    setAuthToken(res.token);
    setStoredUser(res.user, 'SIGNED_IN');
  }

  return { user: res.user, session: res.session };
}

export async function signIn(
  email: string,
  password: string,
  inviteToken?: string
): Promise<{ user: User; session: any }> {
  const res = await api.post<{ user: User; token: string; session: any }>('/api/auth/login', {
    email,
    password,
    pin: password,
    invite_token: inviteToken || undefined,
  });

  if (res.token) {
    setAuthToken(res.token);
    setStoredUser(res.user, 'SIGNED_IN');
  }

  return { user: res.user, session: res.session };
}

export async function signOut(): Promise<void> {
  clearAuthSession();
}

export function onAuthChange(callback: (user: User | null, event: string) => void) {
  const unsubscribe = subscribeAuthChange((user, event) => {
    callback(user, event);
  });

  return {
    data: {
      subscription: {
        unsubscribe,
      },
    },
  };
}

export async function verifySession(): Promise<boolean> {
  try {
    const res = await api.get<{ user: User }>('/api/auth/me');
    return Boolean(res?.user);
  } catch {
    return false;
  }
}

// ── Profile ──────────────────────────────────────────

export async function checkProfileCompleted(userId: string): Promise<boolean> {
  try {
    const res = await api.get<{ profileCompleted: boolean }>(`/api/auth/check-profile/${userId}`);
    return res.profileCompleted === true;
  } catch (err: any) {
    if (err?.status === 401) return false;
    return true;
  }
}

export async function updateProfile(
  name: string,
  emoji: string,
  color: string,
  avatarUrl?: string | null
): Promise<void> {
  const res = await api.put<{ user: User }>('/api/auth/profile', {
    name,
    emoji,
    color,
    avatar_url: avatarUrl,
  });
  if (res?.user) {
    setStoredUser(res.user, 'USER_UPDATED');
  }
}

export async function uploadAvatar(blob: Blob, ext: string = 'jpg'): Promise<string> {
  const formData = new FormData();
  formData.append('image', blob, `avatar.${ext}`);
  const res = await api.post<{ url: string }>('/api/upload/avatar', formData);
  return res.url;
}
