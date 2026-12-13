import { Hono } from 'hono';
import crypto from 'node:crypto';
import { db } from '../db/index.js';
import {
  hashSecretAsync,
  verifySecretAsync,
  isLegacyHash,
  signToken,
  authMiddleware,
  requireSessionAuth,
} from '../middleware/auth.js';
import {
  rateLimit,
  getTrustedClientIp,
  isLoginLocked,
  recordLoginFailure,
  resetLoginFailure,
} from '../middleware/rateLimit.js';
import { safeDeleteUploadFile } from './upload.js';
import { AppEnv } from '../types.js';

const authRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  message: '登录尝试过于频繁，请 1 分钟后再试',
});

const signupRateLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 10,
  message: '注册请求过于频繁，请稍后再试',
});

const pinChangeRateLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 8,
  message: 'PIN 码修改尝试过于频繁，请稍后再试',
  keyGenerator: (c) => `pin:${c.get('userId') || getTrustedClientIp(c)}`,
});

const searchRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  message: '搜索过于频繁，请稍后再试',
  keyGenerator: (c) => `search:${c.get('userId') || getTrustedClientIp(c)}`,
});

export const authRoute = new Hono<AppEnv>();

function formatUser(raw: any) {
  return {
    id: raw.id,
    email: raw.email,
    name: raw.name,
    emoji: raw.emoji,
    color: raw.color,
    avatar_url: raw.avatar_url || null,
    profile_completed: Boolean(raw.profile_completed),
    created_at: raw.created_at,
    user_metadata: {
      name: raw.name,
      emoji: raw.emoji,
      color: raw.color,
      avatar_url: raw.avatar_url || null,
      profile_completed: Boolean(raw.profile_completed),
    },
  };
}

// Signup
authRoute.post('/signup', signupRateLimiter, async (c) => {
  try {
    const body: any = await c.req.json().catch(() => ({}));
    const email = body.email?.trim().toLowerCase();
    const rawPin = body.pin ?? body.password;
    const rawName = typeof body.name === 'string' ? body.name.trim().slice(0, 50) : '';
    const name = rawName || email?.split('@')[0]?.slice(0, 50) || 'New User';
    const emoji = (typeof body.emoji === 'string' ? body.emoji.trim().slice(0, 10) : '') || '😊';
    const color =
      typeof body.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(body.color.trim())
        ? body.color.trim()
        : '#4F46E5';
    const inviteToken = typeof body.invite_token === 'string' ? body.invite_token.trim() : '';

    if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return c.json({ error: '请输入有效的邮箱地址' }, 400);
    }

    const pinStr = rawPin !== undefined && rawPin !== null ? String(rawPin).trim() : '';
    if (pinStr.length < 6 || pinStr.length > 128) {
      return c.json({ error: 'PIN 码为必填项，长度需在 6 ~ 128 位之间' }, 400);
    }

    const existing = await db.queryOne('SELECT id FROM users WHERE lower(email) = ?', email);
    if (existing) {
      return c.json({ error: '用户已存在，请直接登录' }, 400);
    }

    const userId = crypto.randomUUID();
    const pinHash = await hashSecretAsync(pinStr);

    await db.run(
      `INSERT INTO users (id, name, email, emoji, color, pin_hash, password_hash, profile_completed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      userId,
      name,
      email,
      emoji,
      color,
      pinHash,
      pinHash,
      Boolean(rawName)
    );

    // Auto-link pending invitations by email or explicit invite_token
    try {
      const invites = inviteToken
        ? await db.query(
            "SELECT * FROM invitations WHERE (token = ? OR claimed_by = ?) AND COALESCE(status, 'pending') = 'pending'",
            inviteToken,
            email
          )
        : await db.query(
            "SELECT * FROM invitations WHERE (token = ? OR claimed_by = ?) AND COALESCE(status, 'pending') = 'pending'",
            email,
            email
          );
      const seenInviters = new Set<string>();
      for (const inv of invites) {
        if (inv.inviter_id && inv.inviter_id !== userId && !seenInviters.has(inv.inviter_id)) {
          seenInviters.add(inv.inviter_id);
          if (inviteToken && inv.token === inviteToken) {
            const [a, b] = [String(inv.inviter_id), userId].sort();
            await db.run(
              `INSERT INTO friendships (id, user_a, user_b, status) VALUES (?, ?, ?, 'accepted')`,
              crypto.randomUUID(),
              a,
              b
            );
          } else {
            await db.run(
              `INSERT INTO friend_requests (id, from_user_id, to_user_id, message, status) VALUES (?, ?, ?, ?, ?)`,
              crypto.randomUUID(),
              inv.inviter_id,
              userId,
              '通过邀请成为好友',
              'pending'
            );
          }
        }
        await db.run("UPDATE invitations SET status = 'claimed', claimed_by = ? WHERE id = ?", email, inv.id);
      }
    } catch (e) {
      console.warn('Auto invitation link skipped:', e);
    }

    const token = await signToken({ userId, email });
    const user = await db.queryOne('SELECT * FROM users WHERE id = ?', userId);
    const formatted = formatUser(user);

    return c.json({
      success: true,
      token,
      user: formatted,
      session: {
        access_token: token,
        token_type: 'bearer',
        user: formatted,
      },
    });
  } catch (err: any) {
    console.error('Signup error:', err);
    return c.json({ error: err.message || '注册失败' }, 500);
  }
});

async function handleLoginLogic(c: any) {
  try {
    const body: any = await c.req.json().catch(() => ({}));
    const email = body.email?.trim().toLowerCase();
    const rawPin = body.pin ?? body.password;

    if (!email || email.length > 254) {
      return c.json({ error: '请输入有效邮箱' }, 400);
    }

    const clientIp = getTrustedClientIp(c);
    // Bind lockout key to (email + trusted client IP) to block brute-force while preventing remote account lockout DoS
    const lockKey = `login:${email}:${clientIp}`;

    const lockStatus = isLoginLocked(lockKey);
    if (lockStatus.locked) {
      return c.json(
        {
          error: `连续错误尝试过多，当前网络已临时锁定保护，请 ${lockStatus.remainingSec} 秒后再试`,
          retry_after: lockStatus.remainingSec,
        },
        429
      );
    }

    const pinStr = rawPin !== undefined && rawPin !== null ? String(rawPin) : '';
    if (pinStr.length > 128) {
      recordLoginFailure(lockKey);
      return c.json({ error: '邮箱或 PIN 码错误' }, 401);
    }

    const user = await db.queryOne('SELECT * FROM users WHERE lower(email) = ?', email);
    if (!user) {
      recordLoginFailure(lockKey);
      await verifySecretAsync(
        'dummy_pin',
        'd99f19ab39ac5e0931a4abf7f995f3a82c0d4a922f1113209c5d5ba6f49dc596'
      );
      return c.json({ error: '邮箱或 PIN 码错误' }, 401);
    }

    const storedHash = user.pin_hash || user.password_hash;
    if (storedHash) {
      if (!pinStr) {
        return c.json({ error: '请输入 PIN 码或密码' }, 400);
      }
      const isValid = await verifySecretAsync(pinStr, storedHash);
      if (!isValid) {
        recordLoginFailure(lockKey);
        return c.json({ error: '邮箱或 PIN 码错误' }, 401);
      }

      // Transparent migration: upgrade legacy static-salt PBKDF2 hash to per-user random-salted scrypt
      if (isLegacyHash(storedHash)) {
        try {
          const upgradedHash = await hashSecretAsync(pinStr.trim());
          await db.run(
            'UPDATE users SET pin_hash = ?, password_hash = ? WHERE id = ?',
            upgradedHash,
            upgradedHash,
            user.id
          );
        } catch (upgradeErr) {
          console.warn('Legacy hash auto-upgrade skipped:', upgradeErr);
        }
      }
    }

    resetLoginFailure(lockKey);

    // Optional invite_token claiming upon login for existing users
    const inviteToken = typeof body.invite_token === 'string' ? body.invite_token.trim() : '';
    if (inviteToken) {
      try {
        const inv = await db.queryOne<any>(
          "SELECT * FROM invitations WHERE token = ? AND COALESCE(status, 'pending') = 'pending'",
          inviteToken
        );
        if (inv && inv.inviter_id && inv.inviter_id !== user.id) {
          const [a, b] = [String(inv.inviter_id), String(user.id)].sort();
          const alreadyFriends = await db.queryOne(
            'SELECT id FROM friendships WHERE LEAST(user_a, user_b) = ? AND GREATEST(user_a, user_b) = ?',
            a,
            b
          );
          if (!alreadyFriends) {
            await db.run(
              `INSERT INTO friendships (id, user_a, user_b, status) VALUES (?, ?, ?, 'accepted')`,
              crypto.randomUUID(),
              a,
              b
            );
            await db.run(
              "UPDATE friend_requests SET status = 'accepted' WHERE ((from_user_id = ? AND to_user_id = ?) OR (from_user_id = ? AND to_user_id = ?)) AND status = 'pending'",
              inv.inviter_id,
              user.id,
              user.id,
              inv.inviter_id
            );
          }
          await db.run("UPDATE invitations SET status = 'claimed', claimed_by = ? WHERE id = ?", user.email, inv.id);
        }
      } catch {}
    }

    const token = await signToken({ userId: user.id, email: user.email });
    const formatted = formatUser(user);

    return c.json({
      success: true,
      token,
      user: formatted,
      session: {
        access_token: token,
        token_type: 'bearer',
        user: formatted,
      },
    });
  } catch (err: any) {
    console.error('Login error:', err);
    return c.json({ error: err.message || '登录失败' }, 500);
  }
}

authRoute.post('/login', authRateLimiter, handleLoginLogic);
authRoute.post('/signin', authRateLimiter, handleLoginLogic);

// Current user verification
authRoute.get('/me', authMiddleware, async (c) => {
  const user = c.get('user');
  return c.json({
    user: formatUser(user),
  });
});

// Update Profile (interactive session only)
authRoute.put('/profile', authMiddleware, requireSessionAuth, async (c) => {
  try {
    const user = c.get('user');
    const body: any = await c.req.json().catch(() => ({}));
    const { name, emoji, color, avatar_url } = body;

    let cleanName: string | null = null;
    if (name !== undefined) {
      const trimmedName = String(name).trim().slice(0, 50);
      if (!trimmedName) {
        return c.json({ error: '昵称不能为空' }, 400);
      }
      cleanName = trimmedName;
    }

    const cleanEmoji = emoji !== undefined ? String(emoji).trim().slice(0, 10) || null : null;
    const cleanColor = color && /^#[0-9a-fA-F]{3,8}$/.test(color) ? color : null;

    let cleanAvatar = avatar_url;
    if (cleanAvatar) {
      const trimmed = String(cleanAvatar).trim();
      if (!trimmed.startsWith('/uploads/') && !trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
        return c.json({ error: '无效的头像地址格式' }, 400);
      }
      cleanAvatar = trimmed.slice(0, 500);
    }

    const previousAvatar = user.avatar_url as string | null | undefined;

    if (avatar_url !== undefined) {
      const nextAvatar = cleanAvatar || null;
      await db.run(
        `UPDATE users
         SET name = COALESCE(?, name),
             emoji = COALESCE(?, emoji),
             color = COALESCE(?, color),
             avatar_url = ?,
             profile_completed = true
         WHERE id = ?`,
        cleanName,
        cleanEmoji,
        cleanColor,
        nextAvatar,
        user.id
      );

      // Clean up replaced or cleared local avatar file
      if (previousAvatar && previousAvatar !== nextAvatar && previousAvatar.startsWith('/uploads/avatars/')) {
        void safeDeleteUploadFile(previousAvatar);
      }
    } else {
      await db.run(
        `UPDATE users
         SET name = COALESCE(?, name),
             emoji = COALESCE(?, emoji),
             color = COALESCE(?, color),
             profile_completed = true
         WHERE id = ?`,
        cleanName,
        cleanEmoji,
        cleanColor,
        user.id
      );
    }

    const updated = await db.queryOne('SELECT * FROM users WHERE id = ?', user.id);
    return c.json({
      success: true,
      user: formatUser(updated),
    });
  } catch (err: any) {
    console.error('Update profile error:', err);
    return c.json({ error: err.message || '更新个人资料失败' }, 500);
  }
});

// Change PIN / password (interactive session only + rate limited + lockout protected)
authRoute.post('/change-pin', authMiddleware, requireSessionAuth, pinChangeRateLimiter, async (c) => {
  try {
    const user = c.get('user');
    const lockKey = `changepin:${user.id}`;
    const lockStatus = isLoginLocked(lockKey);
    if (lockStatus.locked) {
      return c.json(
        {
          error: `原 PIN 码连续输错过多，请 ${lockStatus.remainingSec} 秒后再试`,
          retry_after: lockStatus.remainingSec,
        },
        429
      );
    }

    const body: any = await c.req.json().catch(() => ({}));
    const { old_pin, new_pin } = body;

    const newPinStr = new_pin !== undefined && new_pin !== null ? String(new_pin).trim() : '';
    if (newPinStr.length < 6 || newPinStr.length > 128) {
      return c.json({ error: '新 PIN 码长度需在 6 ~ 128 位之间' }, 400);
    }

    const storedHash = user.pin_hash || user.password_hash;
    if (storedHash) {
      if (!old_pin || String(old_pin).length > 128) {
        return c.json({ error: '请输入原 PIN 码' }, 400);
      }
      if (!(await verifySecretAsync(String(old_pin), storedHash))) {
        recordLoginFailure(lockKey);
        return c.json({ error: '原 PIN 码错误' }, 400);
      }
    }

    resetLoginFailure(lockKey);
    const newHash = await hashSecretAsync(newPinStr);
    await db.run(
      'UPDATE users SET pin_hash = ?, password_hash = ? WHERE id = ?',
      newHash,
      newHash,
      user.id
    );

    return c.json({
      success: true,
      message: 'PIN 码修改成功',
    });
  } catch (err: any) {
    console.error('Change PIN error:', err);
    return c.json({ error: err.message || '修改 PIN 码失败' }, 500);
  }
});

// Check profile completed (authenticated)
authRoute.get('/check-profile/:id', authMiddleware, async (c) => {
  const id = c.req.param('id');
  const user = await db.queryOne('SELECT profile_completed FROM users WHERE id = ?', id);
  return c.json({
    profileCompleted: Boolean(user?.profile_completed),
  });
});

// Get user profile by id (authenticated, public info only — no email)
authRoute.get('/user/:id', authMiddleware, async (c) => {
  const id = c.req.param('id');
  const user = await db.queryOne('SELECT id, name, emoji, color, avatar_url FROM users WHERE id = ?', id);
  if (!user) return c.json({ user: null });
  return c.json({ user });
});

// Search user by email (for adding friends)
authRoute.get('/search', authMiddleware, searchRateLimiter, async (c) => {
  const email = c.req.query('email')?.trim().toLowerCase();
  if (!email) return c.json({ user: null });
  const user = await db.queryOne('SELECT id, name, email, emoji, color FROM users WHERE lower(email) = ?', email);
  return c.json({ user: user ? formatUser(user) : null });
});
