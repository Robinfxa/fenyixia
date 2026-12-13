import '../env.js';
import { Context, Next } from 'hono';
import * as jose from 'jose';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { db } from '../db/index.js';
import { AppEnv } from '../types.js';

const scryptAsync = promisify(crypto.scrypt);
const MAX_SECRET_LEN = 128;

let cachedJwtSecret: Uint8Array | null = null;
export function getJwtSecret(): Uint8Array {
  if (cachedJwtSecret) return cachedJwtSecret;
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      console.error('🚨 FATAL: JWT_SECRET environment variable is required in production!');
      console.error('   Generate one with: node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"');
      process.exit(1);
    }
    console.warn('⚠️ Using development-only JWT secret. Do NOT use in production.');
    cachedJwtSecret = new TextEncoder().encode('fenyixia-dev-only-secret-key-not-for-prod!');
    return cachedJwtSecret;
  }
  cachedJwtSecret = new TextEncoder().encode(secret);
  return cachedJwtSecret;
}

export function isLegacyHash(hash?: string | null): boolean {
  return Boolean(hash && !hash.startsWith('s2$'));
}

/**
 * Per-user random-salted scrypt hash (format: s2$<saltHex>$<hashHex>)
 */
export function hashSecret(secret: string): string {
  if (secret.length > MAX_SECRET_LEN) {
    throw new Error('密码长度不能超过 128 个字符');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(secret, salt, 32).toString('hex');
  return `s2$${salt}$${derived}`;
}

export async function hashSecretAsync(secret: string): Promise<string> {
  if (secret.length > MAX_SECRET_LEN) {
    throw new Error('密码长度不能超过 128 个字符');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(secret, salt, 32)) as Buffer;
  return `s2$${salt}$${derived.toString('hex')}`;
}

function legacyPbkdf2Hex(secret: string): string {
  return crypto.pbkdf2Sync(secret, 'fenyixia_salt_secure', 10000, 32, 'sha256').toString('hex');
}

export function verifySecret(secret: string, hash: string): boolean {
  if (!hash || typeof hash !== 'string' || typeof secret !== 'string') return false;
  if (secret.length > MAX_SECRET_LEN) return false;

  if (hash.startsWith('s2$')) {
    const parts = hash.split('$');
    if (parts.length !== 3) return false;
    const [, salt, expectedHex] = parts;
    const computedHex = crypto.scryptSync(secret, salt, 32).toString('hex');
    const bufA = Buffer.from(computedHex, 'utf8');
    const bufB = Buffer.from(expectedHex, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  }

  // Backward-compatible verification for existing legacy PBKDF2 hashes
  const computed = legacyPbkdf2Hex(secret);
  const bufA = Buffer.from(computed, 'utf8');
  const bufB = Buffer.from(hash, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function verifySecretAsync(secret: string, hash: string): Promise<boolean> {
  if (!hash || typeof hash !== 'string' || typeof secret !== 'string') return false;
  if (secret.length > MAX_SECRET_LEN) return false;

  if (hash.startsWith('s2$')) {
    const parts = hash.split('$');
    if (parts.length !== 3) return false;
    const [, salt, expectedHex] = parts;
    const derived = (await scryptAsync(secret, salt, 32)) as Buffer;
    const bufA = Buffer.from(derived.toString('hex'), 'utf8');
    const bufB = Buffer.from(expectedHex, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  }

  return verifySecret(secret, hash);
}

export async function signToken(payload: { userId: string; email: string }): Promise<string> {
  return await new jose.SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('30d')
    .sign(getJwtSecret());
}

export async function verifyToken(token: string): Promise<{ userId: string; email: string } | null> {
  try {
    const { payload } = await jose.jwtVerify(token, getJwtSecret());
    return {
      userId: payload.userId as string,
      email: payload.email as string,
    };
  } catch (err: any) {
    if (err?.code !== 'ERR_JWT_EXPIRED') {
      console.warn('JWT verify failed:', err?.code || err?.message || 'invalid_token');
    }
    return null;
  }
}

export async function authenticateRawToken(
  rawToken: string
): Promise<{ user: any; authKind: 'session' | 'api_token' } | null> {
  const token = rawToken.trim();
  if (!token) return null;

  if (token.startsWith('fyx_')) {
    const apiTokenRow = await db.queryOne<{ user_id: string }>(
      'SELECT user_id FROM api_tokens WHERE token = ?',
      token
    );
    if (apiTokenRow) {
      const user = await db.queryOne('SELECT * FROM users WHERE id = ?', apiTokenRow.user_id);
      if (user) {
        db.run('UPDATE api_tokens SET last_used_at = CURRENT_TIMESTAMP WHERE token = ?', token).catch(() => {});
        return { user, authKind: 'api_token' };
      }
    }
    return null;
  }

  const decoded = await verifyToken(token);
  if (decoded) {
    const user = await db.queryOne('SELECT * FROM users WHERE id = ?', decoded.userId);
    if (user) {
      return { user, authKind: 'session' };
    }
    return null;
  }

  const fallbackTokenRow = await db.queryOne<{ user_id: string }>(
    'SELECT user_id FROM api_tokens WHERE token = ?',
    token
  );
  if (fallbackTokenRow) {
    const user = await db.queryOne('SELECT * FROM users WHERE id = ?', fallbackTokenRow.user_id);
    if (user) {
      db.run('UPDATE api_tokens SET last_used_at = CURRENT_TIMESTAMP WHERE token = ?', token).catch(() => {});
      return { user, authKind: 'api_token' };
    }
  }

  return null;
}

export async function authMiddleware(c: Context<AppEnv>, next: Next) {
  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json({ error: 'Unauthorized: Missing or invalid token' }, 401);
  }

  const authResult = await authenticateRawToken(authHeader.substring(7));
  if (!authResult) {
    return c.json({ error: 'Unauthorized: Invalid or expired token' }, 401);
  }

  c.set('user', authResult.user);
  c.set('userId', authResult.user.id);
  c.set('authKind', authResult.authKind);
  await next();
}

/**
 * Guardrail requiring interactive browser JWT session (blocks personal AI fyx_* tokens)
 */
export async function requireSessionAuth(c: Context<AppEnv>, next: Next) {
  if (c.get('authKind') === 'api_token') {
    return c.json({ error: '此安全敏感操作不允许使用 AI API Token，请在应用内登录后操作' }, 403);
  }
  await next();
}

export async function optionalAuthMiddleware(c: Context<AppEnv>, next: Next) {
  const authHeader = c.req.header('Authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const authResult = await authenticateRawToken(authHeader.substring(7));
    if (authResult) {
      c.set('user', authResult.user);
      c.set('userId', authResult.user.id);
      c.set('authKind', authResult.authKind);
    }
  }
  await next();
}
