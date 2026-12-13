import './env.js';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { initDb, closeDb, isDbReady } from './db/index.js';
import { uploadRoute, UPLOADS_DIR } from './routes/upload.js';
import { authRoute } from './routes/auth.js';
import { billsRoute } from './routes/bills.js';
import { friendsRoute } from './routes/friends.js';
import { groupsRoute } from './routes/groups.js';
import { tagsRoute } from './routes/tags.js';
import { disputesRoute } from './routes/disputes.js';
import { paymentsRoute } from './routes/payments.js';
import { aiRoute } from './routes/ai.js';
import { adminRoute, getSafeDetectedApiUrl } from './routes/admin.js';
import { tokensRoute } from './routes/tokens.js';
import { settlementsRoute } from './routes/settlements.js';
import { summaryRoute, contactsRoute } from './routes/agent.js';
import { syncCodexAuthFromDb } from './ai/codex.js';
import { runDatabaseBackup, startBackupScheduler, stopBackupScheduler } from './db/backup.js';
import { authenticateRawToken } from './middleware/auth.js';
import { AppEnv } from './types.js';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';

const app = new Hono<AppEnv>();

// Initialize Database on launch, gate incoming requests until ready, and fail-fast on fatal DB error
const dbInitPromise = initDb()
  .then(async () => {
    await syncCodexAuthFromDb();
    startBackupScheduler();
  })
  .catch((err) => {
    console.error('FATAL: Database initialization failed:', err);
    process.exit(1);
  });

app.use('*', logger());
app.use(
  '*',
  cors({
    origin: '*',
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    exposeHeaders: ['Content-Length', 'Content-Range'],
    maxAge: 600,
    credentials: false,
  })
);

// Health checks reflect true DB readiness
const healthHandler = (c: any) => {
  const ready = isDbReady();
  return c.json(
    {
      status: ready ? 'ok' : 'starting',
      db_ready: ready,
      timestamp: new Date().toISOString(),
      service: 'fenyixia-duckdb-server',
      version: '1.0.0',
    },
    ready ? 200 : 503
  );
};

app.get('/health', healthHandler);
app.get('/api/health', healthHandler);

// Ensure DB initialization completes before handling any application or upload request
app.use('*', async (c, next) => {
  await dbInitPromise;
  return next();
});

// Static files serving for /uploads/* (public avatars vs authenticated sensitive proofs & receipts)
app.get('/uploads/*', async (c) => {
  const relPath = c.req.path.replace(/^\/uploads\//, '');
  const resolvedRoot = path.resolve(UPLOADS_DIR);
  const fullPath = path.resolve(resolvedRoot, path.normalize(relPath));

  // Strict path traversal defense
  if (!fullPath.startsWith(resolvedRoot + path.sep)) {
    return c.text('Forbidden', 403);
  }

  const normalizedRel = path.relative(resolvedRoot, fullPath).split(path.sep).join('/');
  const isPublicAvatar = normalizedRel.startsWith('avatars/');

  if (!isPublicAvatar) {
    const authHeader = c.req.header('Authorization');
    const tokenParam = c.req.query('token');
    const rawToken =
      authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.substring(7).trim()
        : (tokenParam || '').trim();

    if (!rawToken) {
      return c.json({ error: 'Unauthorized: 凭证与小票图片需登录后查看' }, 401);
    }
    const authResult = await authenticateRawToken(rawToken);
    if (!authResult) {
      return c.json({ error: 'Unauthorized: 登录凭证无效或已过期' }, 401);
    }
  }

  if (!fs.existsSync(fullPath)) {
    return c.text('Not Found', 404);
  }

  const stat = fs.statSync(fullPath);
  if (!stat.isFile()) {
    return c.text('Not Found', 404);
  }

  const ext = path.extname(fullPath).toLowerCase();
  // Safe raster image MIME allowlist (SVG intentionally excluded from inline rendering to prevent same-origin XSS)
  const inlineMimeMap: Record<string, string> = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
  };

  const contentType = inlineMimeMap[ext] || 'application/octet-stream';
  const fileStream = fs.createReadStream(fullPath);

  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Content-Length': stat.size.toString(),
    'Cache-Control': isPublicAvatar ? 'public, max-age=86400' : 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  };
  if (!inlineMimeMap[ext]) {
    headers['Content-Disposition'] = 'attachment';
  }

  return c.body(fileStream as any, 200, headers);
});

// Self-documenting API root & docs for AI Assistants & Developers
const getApiDocs = (c: any) => {
  const baseUrl = getSafeDetectedApiUrl(c);

  return c.json({
    service: 'fenyixia-api',
    name: '分一哈开放 API (AI Assistant & Developers)',
    version: '1.0.0',
    base_url: baseUrl,
    currency: 'CA$',
    authentication: {
      type: 'Bearer Token',
      header: 'Authorization: Bearer <token>',
      instructions: '在前端「设置」中生成个人 AI API Token 并在 HTTP 请求头携带 Authorization: Bearer <token>',
    },
    endpoints: [
      {
        method: 'GET',
        path: '/api/summary',
        description: '获取当前账户全局财务总览与待结算清单',
        query_params: {
          all: 'boolean (admin only: 查看全站数据)',
        },
      },
      {
        method: 'GET',
        path: '/api/contacts',
        description: '获取联系人与好友列表（含成员 UUID，可用于创建账单 member_ids）',
      },
      {
        method: 'GET',
        path: '/api/bills',
        description: '查询账单列表',
        query_params: {
          filter: 'all | pending | collect (默认 all)',
          all: 'boolean (admin only: 跨用户查询平台所有账单)',
        },
      },
      {
        method: 'POST',
        path: '/api/bills',
        description: '创建新账单（所有明细需包含至少 1 名分摊成员 member_ids，若省略则默认记在创建人名下）',
        body: {
          title: 'string (必填, 账单名称)',
          icon: 'string (选填, 单个 Emoji 图标)',
          date: 'string (选填, 日期 YYYY-MM-DD)',
          description: 'string (选填, 备注说明)',
          items: [
            {
              name: 'string (明细项目名称)',
              price: 'number (单价金额 CA$)',
              qty: 'number (数量 > 0, 默认 1)',
              member_ids: ['string (参与分摊成员的 user UUID 数组，至少 1 人)'],
            },
          ],
        },
      },
      {
        method: 'POST',
        path: '/api/bills/:id/mark-paid',
        description: '标记账单结算状态',
        body: {
          settled: 'boolean (是否结清, 默认 true)',
          member_id: 'string (选填, 仅结算指定成员)',
        },
      },
    ],
  });
};

app.get('/api', getApiDocs);
app.get('/api/', getApiDocs);
app.get('/api/docs', getApiDocs);

// Internal scheduled backup endpoint (strict localhost-only, triggered by OS systemd timer with BACKUP_CRON_TOKEN)
app.post('/api/internal/backup', async (c) => {
  const forwarded = c.req.header('x-forwarded-for') || c.req.header('x-real-ip');
  const remoteAddr = String((c.env as any)?.incoming?.socket?.remoteAddress || '').trim();
  const isLoopback =
    remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
  if (forwarded || !isLoopback) {
    return c.json({ error: 'Forbidden' }, 403);
  }

  const expected = process.env.BACKUP_CRON_TOKEN || '';
  if (!expected || expected.length < 16) {
    return c.json({ error: 'Backup cron token not configured' }, 503);
  }

  const authHeader = c.req.header('Authorization') || '';
  const provided = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');

  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  try {
    const summary = await runDatabaseBackup({ trigger: 'systemd-timer' });
    return c.json({ success: true, backup: summary });
  } catch (err: any) {
    console.error('[Backup] Internal backup endpoint failed:', err);
    return c.json({ error: err?.message || 'Backup failed' }, 500);
  }
});

// Mount Routes
app.route('/api/upload', uploadRoute);
app.route('/api/auth', authRoute);
app.route('/api/bills', billsRoute);
app.route('/api/friends', friendsRoute);
app.route('/api/groups', groupsRoute);
app.route('/api/tags', tagsRoute);
app.route('/api/disputes', disputesRoute);
app.route('/api/payments', paymentsRoute);
app.route('/api/admin', adminRoute);
app.route('/api/tokens', tokensRoute);
app.route('/api/settlements', settlementsRoute);
app.route('/api/summary', summaryRoute);
app.route('/api/contacts', contactsRoute);
app.route('/api', aiRoute);

const PORT = process.env.PORT !== undefined ? Number(process.env.PORT) : 3001;
console.log(`Server starting on port ${PORT}...`);

const server = serve({
  fetch: app.fetch,
  port: PORT,
});

const cleanup = async () => {
  console.log('Shutting down server...');
  stopBackupScheduler();
  await closeDb();
  process.exit(0);
};

process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);

export { app, server };
