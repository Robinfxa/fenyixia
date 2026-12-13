/**
 * Unified API Client for fenyixia DuckDB Backend
 * Automatically handles Bearer tokens, JSON serialization, 401 session expiry cleanup, and asset URLs.
 */

function resolveDefaultApiBase(): string {
  if (import.meta.env.VITE_API_URL) {
    return import.meta.env.VITE_API_URL.replace(/\/+$/, '');
  }
  if (typeof window !== 'undefined') {
    if (window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1') {
      return window.location.origin;
    }
  }
  return 'http://localhost:3001';
}

export const API_BASE = resolveDefaultApiBase();

const TOKEN_KEY = 'fenyixia_auth_token';
const USER_KEY = 'fenyixia_current_user';

export type AuthEvent = 'SIGNED_IN' | 'SIGNED_OUT' | 'USER_UPDATED';
type AuthListener = (user: any | null, event: AuthEvent) => void;
const authListeners = new Set<AuthListener>();

export function getAuthToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setAuthToken(token: string | null) {
  try {
    if (token) {
      localStorage.setItem(TOKEN_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_KEY);
    }
  } catch (e) {
    console.error('Failed to set auth token in localStorage', e);
  }
}

export function getStoredUser(): any | null {
  try {
    const raw = localStorage.getItem(USER_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function setStoredUser(user: any | null, event: AuthEvent = 'SIGNED_IN') {
  try {
    if (user) {
      localStorage.setItem(USER_KEY, JSON.stringify(user));
      notifyAuthListeners(user, event);
    } else {
      localStorage.removeItem(USER_KEY);
      notifyAuthListeners(null, 'SIGNED_OUT');
    }
  } catch (e) {
    console.error('Failed to set stored user in localStorage', e);
  }
}

export function clearAuthSession() {
  const hadSession = Boolean(getAuthToken() || getStoredUser());
  setAuthToken(null);
  try {
    localStorage.removeItem(USER_KEY);
  } catch {}
  if (hadSession) {
    notifyAuthListeners(null, 'SIGNED_OUT');
  }
}

/**
 * Resolve uploaded image URLs, attaching authentication token query parameter
 * for protected `/uploads/proofs/*` and `/uploads/receipts/*` assets.
 */
export function resolveUploadUrl(rawUrl?: string | null): string {
  if (!rawUrl) return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return trimmed;

  const isLocalUpload = trimmed.startsWith('/uploads/');
  if (!isLocalUpload) return trimmed;

  const isPublicAvatar = trimmed.startsWith('/uploads/avatars/');
  const basePrefixed =
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') &&
    window.location.port === '5173'
      ? trimmed // Vite dev proxy handles /uploads
      : trimmed.startsWith('http')
        ? trimmed
        : `${API_BASE}${trimmed}`;

  if (isPublicAvatar) return basePrefixed;

  const token = getAuthToken();
  if (!token) return basePrefixed;
  const sep = basePrefixed.includes('?') ? '&' : '?';
  return `${basePrefixed}${sep}token=${encodeURIComponent(token)}`;
}

export function subscribeAuthChange(listener: AuthListener): () => void {
  authListeners.add(listener);
  return () => {
    authListeners.delete(listener);
  };
}

function notifyAuthListeners(user: any | null, event: AuthEvent) {
  authListeners.forEach((listener) => {
    try {
      listener(user, event);
    } catch (e) {
      console.error('Auth listener error:', e);
    }
  });
}

export interface ApiRequestOptions extends RequestInit {
  params?: Record<string, string | number | boolean | undefined>;
}

const AUTH_EXEMPT_401_PATHS = [
  '/api/auth/login',
  '/api/auth/signin',
  '/api/auth/signup',
  '/api/auth/change-pin',
];

export async function request<T = any>(endpoint: string, options: ApiRequestOptions = {}): Promise<T> {
  const token = getAuthToken();

  let url = endpoint.startsWith('http')
    ? endpoint
    : `${API_BASE}${endpoint.startsWith('/') ? '' : '/'}${endpoint}`;

  if (options.params) {
    const searchParams = new URLSearchParams();
    Object.entries(options.params).forEach(([key, val]) => {
      if (val !== undefined) {
        searchParams.append(key, String(val));
      }
    });
    const qs = searchParams.toString();
    if (qs) {
      url += (url.includes('?') ? '&' : '?') + qs;
    }
  }

  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string>),
  };

  if (token && !headers['Authorization']) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  let body = options.body;
  if (body && typeof body === 'object' && !(body instanceof FormData) && !(body instanceof Blob)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }

  const res = await fetch(url, {
    ...options,
    headers,
    body,
  });

  if (!res.ok) {
    let errorMessage = `API Error ${res.status}`;
    try {
      const errJson = await res.json();
      errorMessage = errJson.error || errJson.message || errorMessage;
    } catch {
      try {
        const text = await res.text();
        if (text) errorMessage = text;
      } catch {
        // use default
      }
    }

    // Automatically purge expired/invalid JWT sessions on 401 so ProtectedRoute redirects cleanly to /login
    const isExemptAuthEndpoint = AUTH_EXEMPT_401_PATHS.some((p) => endpoint.includes(p));
    if (res.status === 401 && !isExemptAuthEndpoint) {
      clearAuthSession();
    }

    const err = new Error(errorMessage) as any;
    err.status = res.status;
    throw err;
  }

  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    return (await res.json()) as T;
  }
  return (await res.text()) as unknown as T;
}

export const api = {
  get: <T = any>(endpoint: string, options?: ApiRequestOptions) =>
    request<T>(endpoint, { ...options, method: 'GET' }),
  post: <T = any>(endpoint: string, body?: any, options?: ApiRequestOptions) =>
    request<T>(endpoint, { ...options, method: 'POST', body }),
  put: <T = any>(endpoint: string, body?: any, options?: ApiRequestOptions) =>
    request<T>(endpoint, { ...options, method: 'PUT', body }),
  patch: <T = any>(endpoint: string, body?: any, options?: ApiRequestOptions) =>
    request<T>(endpoint, { ...options, method: 'PATCH', body }),
  delete: <T = any>(endpoint: string, options?: ApiRequestOptions) =>
    request<T>(endpoint, { ...options, method: 'DELETE' }),
};

export default api;
