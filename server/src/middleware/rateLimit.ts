import { Context, Next } from 'hono';

interface RateLimitRecord {
  count: number;
  resetAt: number;
}

const MAX_STORE_SIZE = 10_000;
const memoryStore = new Map<string, RateLimitRecord>();

interface FailureRecord {
  failures: number;
  lastFailure: number;
  lockedUntil: number;
}

const failureStore = new Map<string, FailureRecord>();

const MAX_FAILURES = 5;
const LOCK_WINDOW_MS = 15 * 60 * 1000; // 15 minutes lockout
const FAILURE_EXPIRY_MS = 15 * 60 * 1000; // Failures expire after 15 mins of no attempts

function isLoopbackAddr(addr: string): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

/**
 * Extract trusted client IP without allowing header spoofing.
 * Only trusts X-Real-IP / X-Forwarded-For when socket comes from local reverse proxy (Nginx)
 * or when TRUST_PROXY=true is explicitly set. Never trusts client-spoofable CF-Connecting-IP directly.
 */
export function getTrustedClientIp(c: Context): string {
  const socketIp = String((c.env as any)?.incoming?.socket?.remoteAddress || '').trim();
  const trustProxy = process.env.TRUST_PROXY === 'true' || !socketIp || isLoopbackAddr(socketIp);

  if (trustProxy) {
    const realIp = c.req.header('x-real-ip')?.trim();
    if (realIp) return realIp.slice(0, 64);

    const xff = c.req.header('x-forwarded-for');
    if (xff) {
      const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
      // Take the right-most hop appended by trusted reverse proxy, or first if single
      if (parts.length > 0) return parts[parts.length - 1].slice(0, 64);
    }
  }

  return (socketIp || 'unknown').slice(0, 64);
}

// Cleanup expired entries periodically to prevent memory leaks
const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, record] of memoryStore.entries()) {
    if (now > record.resetAt) {
      memoryStore.delete(key);
    }
  }
  for (const [key, record] of failureStore.entries()) {
    if (
      (record.lockedUntil > 0 && now > record.lockedUntil) ||
      (record.lockedUntil === 0 && now - record.lastFailure > FAILURE_EXPIRY_MS)
    ) {
      failureStore.delete(key);
    }
  }
}, 60 * 1000);
cleanupTimer.unref();

export function rateLimit(options: {
  windowMs: number;
  max: number;
  message?: string;
  keyGenerator?: (c: Context) => string;
}) {
  const { windowMs, max, message = '请求过于频繁，请稍后再试' } = options;

  return async function rateLimitMiddleware(c: Context, next: Next) {
    const key = options.keyGenerator ? options.keyGenerator(c) : getTrustedClientIp(c);

    const now = Date.now();
    const record = memoryStore.get(key);

    if (!record || now > record.resetAt) {
      if (memoryStore.size >= MAX_STORE_SIZE) {
        const oldestKey = memoryStore.keys().next().value;
        if (oldestKey !== undefined) memoryStore.delete(oldestKey);
      }
      memoryStore.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }

    if (record.count >= max) {
      const retryAfterSec = Math.ceil((record.resetAt - now) / 1000);
      c.header('Retry-After', String(retryAfterSec));
      return c.json(
        {
          error: message,
          retry_after: retryAfterSec,
        },
        429
      );
    }

    record.count++;
    return next();
  };
}

export function isLoginLocked(key: string): { locked: boolean; remainingSec: number } {
  const record = failureStore.get(key);
  if (!record) return { locked: false, remainingSec: 0 };

  const now = Date.now();
  if (record.lockedUntil > now) {
    return {
      locked: true,
      remainingSec: Math.ceil((record.lockedUntil - now) / 1000),
    };
  }

  if ((record.lockedUntil > 0 && now > record.lockedUntil) || now - record.lastFailure > FAILURE_EXPIRY_MS) {
    failureStore.delete(key);
  }
  return { locked: false, remainingSec: 0 };
}

export function recordLoginFailure(key: string): void {
  const now = Date.now();
  let record = failureStore.get(key);
  if (!record || now - record.lastFailure > FAILURE_EXPIRY_MS) {
    record = { failures: 0, lastFailure: now, lockedUntil: 0 };
  }
  record.failures++;
  record.lastFailure = now;
  if (record.failures >= MAX_FAILURES) {
    record.lockedUntil = now + LOCK_WINDOW_MS;
  }
  if (!failureStore.has(key) && failureStore.size >= MAX_STORE_SIZE) {
    const oldestKey = failureStore.keys().next().value;
    if (oldestKey !== undefined) failureStore.delete(oldestKey);
  }
  failureStore.set(key, record);
}

export function resetLoginFailure(key: string): void {
  failureStore.delete(key);
}
