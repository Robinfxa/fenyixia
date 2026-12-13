import { Hono } from 'hono';
import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { authMiddleware, requireSessionAuth } from '../middleware/auth.js';
import { getSafeDetectedApiUrl } from './admin.js';
import { AppEnv } from '../types.js';

export const tokensRoute = new Hono<AppEnv>();
tokensRoute.use('*', authMiddleware);
tokensRoute.use('*', requireSessionAuth);

// GET /api/tokens
tokensRoute.get('/', async (c) => {
  const user = c.get('user');
  const token = await db.queryOne(
    'SELECT id, token, name, created_at, last_used_at FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC LIMIT 1',
    user.id
  );
  const publicApiSetting = await db.queryOne<{ value: string }>(
    "SELECT value FROM system_settings WHERE key = 'public_api_base_url'"
  );
  const detectedUrl = getSafeDetectedApiUrl(c);

  return c.json({
    token: token || null,
    api_base_url: publicApiSetting?.value || detectedUrl,
    is_custom_url: Boolean(publicApiSetting?.value),
  });
});

// POST /api/tokens
tokensRoute.post('/', async (c) => {
  const user = c.get('user');
  const body: any = await c.req.json().catch(() => ({}));
  const name = String(body.name || 'AI Token').trim().slice(0, 50) || 'AI Token';

  await db.transaction(async (tx) => {
    await tx.run('DELETE FROM api_tokens WHERE user_id = ?', user.id);
    const tokenId = crypto.randomUUID();
    const tokenVal = `fyx_${crypto.randomBytes(24).toString('hex')}`;
    await tx.run(
      'INSERT INTO api_tokens (id, user_id, token, name) VALUES (?, ?, ?, ?)',
      tokenId,
      user.id,
      tokenVal,
      name
    );
  });

  const created = await db.queryOne(
    'SELECT id, token, name, created_at, last_used_at FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC LIMIT 1',
    user.id
  );
  const publicApiSetting = await db.queryOne<{ value: string }>(
    "SELECT value FROM system_settings WHERE key = 'public_api_base_url'"
  );
  const detectedUrl = getSafeDetectedApiUrl(c);

  return c.json({
    token: created,
    api_base_url: publicApiSetting?.value || detectedUrl,
    is_custom_url: Boolean(publicApiSetting?.value),
  });
});

// DELETE /api/tokens
tokensRoute.delete('/', async (c) => {
  const user = c.get('user');
  await db.run('DELETE FROM api_tokens WHERE user_id = ?', user.id);
  return c.json({ success: true });
});
