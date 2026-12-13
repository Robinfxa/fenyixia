import { Hono } from 'hono';
import { db } from '../db/index.js';
import { authMiddleware, requireSessionAuth } from '../middleware/auth.js';
import {
  getSystemOpenAiConfig,
  normalizeModelName,
  callOpenAiApi,
  validateSafeBaseUrl,
} from '../ai/openai.js';
import { requestCodexDeviceCode, pollCodexDeviceToken } from '../ai/codexAuth.js';
import { syncCodexAuthFromDb, callCodex } from '../ai/codex.js';
import { getBackupConfig, listBackups, runDatabaseBackup } from '../db/backup.js';
import { AppEnv } from '../types.js';

export const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'robinfxa@gmail.com').trim();

const SUB_ADMIN_ALLOWED_PATHS = new Set([
  '/api/admin/role',
  '/api/admin/openai-config',
  '/api/admin/openai-test',
  '/api/admin/codex/device-code',
  '/api/admin/codex/poll-token',
  '/api/admin/token-stats',
]);

function maskEmail(email: string): string {
  const [local, domain] = String(email || '').split('@');
  if (!domain) return '***';
  const prefix = local.length <= 2 ? local[0] || '*' : local.slice(0, 2);
  return `${prefix}***@${domain}`;
}

export function getSafeDetectedApiUrl(c: any): string {
  const rawProto = c.req.header('x-forwarded-proto') || 'http';
  const proto = rawProto === 'https' ? 'https' : 'http';
  const rawHost = (c.req.header('host') || 'localhost:3001').trim();
  const safeHost = /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(rawHost) ? rawHost : 'localhost:3001';
  return `${proto}://${safeHost}/api`;
}

export async function getSubAdminEmails(): Promise<string[]> {
  const envSubAdmins = (process.env.SUB_ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  const row = await db.queryOne<{ value: string }>(
    "SELECT value FROM system_settings WHERE key = 'sub_admin_emails'"
  );
  let dbSubAdmins: string[] = [];
  if (row?.value) {
    try {
      dbSubAdmins = JSON.parse(row.value);
    } catch {
      dbSubAdmins = row.value
        .split(',')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean);
    }
  }

  return Array.from(new Set([...envSubAdmins, ...dbSubAdmins]));
}

export async function saveSubAdminEmails(emails: string[]): Promise<void> {
  const cleanList = Array.from(new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean)));
  await db.run(
    `INSERT OR REPLACE INTO system_settings (key, value, updated_at)
     VALUES ('sub_admin_emails', ?, CURRENT_TIMESTAMP)`,
    JSON.stringify(cleanList)
  );
}

export async function getAdminRole(email?: string): Promise<'super_admin' | 'sub_admin' | null> {
  if (!email) return null;
  const cleanEmail = email.trim().toLowerCase();
  if (cleanEmail === ADMIN_EMAIL.toLowerCase()) return 'super_admin';

  const subAdmins = await getSubAdminEmails();
  if (subAdmins.includes(cleanEmail)) return 'sub_admin';

  return null;
}

export const adminRoute = new Hono<AppEnv>();
adminRoute.use('*', authMiddleware);
adminRoute.use('*', requireSessionAuth);

// GET /api/admin/role - Check current user's admin role (returns 200 with role: null for regular users to avoid 403 console noise)
adminRoute.get('/role', async (c) => {
  const user = c.get('user');
  if (!user) {
    return c.json({ error: '未登录' }, 401);
  }
  const role = await getAdminRole(user.email);
  return c.json({
    role,
    email: user.email,
    is_super_admin: role === 'super_admin',
    is_sub_admin: role === 'sub_admin',
  });
});

// Strict role-based admin guardrail with exact route allowlist for sub_admin
adminRoute.use('*', async (c, next) => {
  const user = c.get('user');
  if (!user) {
    return c.json({ error: '未登录' }, 401);
  }

  const role = await getAdminRole(user.email);
  if (!role) {
    return c.json({ error: '未授权：仅管理员可访问管理控制台' }, 403);
  }

  const normalizedPath = c.req.path.replace(/\/+$/, '') || '/';
  if (role === 'sub_admin' && !SUB_ADMIN_ALLOWED_PATHS.has(normalizedPath)) {
    return c.json({ error: '权限不足：二级管理员仅可配置与管理 OpenAI 多模态视觉 / Codex 凭证' }, 403);
  }

  await next();
});

// GET /api/admin/sub-admins - List secondary admins (super admin only)
adminRoute.get('/sub-admins', async (c) => {
  const user = c.get('user');
  if ((await getAdminRole(user.email)) !== 'super_admin') {
    return c.json({ error: '仅超级管理员可查看和管理二级管理员' }, 403);
  }
  const subAdmins = await getSubAdminEmails();
  return c.json({ sub_admins: subAdmins });
});

// POST /api/admin/sub-admins - Grant secondary admin rights (super admin only)
adminRoute.post('/sub-admins', async (c) => {
  const user = c.get('user');
  if ((await getAdminRole(user.email)) !== 'super_admin') {
    return c.json({ error: '仅超级管理员可添加二级管理员' }, 403);
  }
  const body: any = await c.req.json().catch(() => ({}));
  const email = String(body.email || '').trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return c.json({ error: '请输入有效的邮箱地址' }, 400);
  }
  if (email === ADMIN_EMAIL.toLowerCase()) {
    return c.json({ error: '该邮箱为超级管理员，无需设为二级管理员' }, 400);
  }

  const current = await getSubAdminEmails();
  if (!current.includes(email)) {
    current.push(email);
    await saveSubAdminEmails(current);
  }

  return c.json({
    success: true,
    message: `已成功将 ${email} 授权为二级管理员（可配置 OpenAI / Codex 凭证）`,
    sub_admins: current,
  });
});

// DELETE /api/admin/sub-admins/:email - Revoke secondary admin rights (super admin only)
adminRoute.delete('/sub-admins/:email', async (c) => {
  const user = c.get('user');
  if ((await getAdminRole(user.email)) !== 'super_admin') {
    return c.json({ error: '仅超级管理员可移除二级管理员' }, 403);
  }
  const targetEmail = decodeURIComponent(c.req.param('email')).trim().toLowerCase();
  const current = await getSubAdminEmails();
  const updated = current.filter((e) => e !== targetEmail);
  await saveSubAdminEmails(updated);

  return c.json({
    success: true,
    message: `已移除 ${targetEmail} 的二级管理员权限`,
    sub_admins: updated,
  });
});

// GET /api/admin/users (super admin only)
adminRoute.get('/users', async (c) => {
  const user = c.get('user');
  if ((await getAdminRole(user.email)) !== 'super_admin') {
    return c.json({ error: '仅超级管理员可查看全站用户列表' }, 403);
  }

  const users = await db.query<any>(
    'SELECT id, email, name, emoji, color, created_at FROM users ORDER BY created_at DESC'
  );

  const formatted = users.map((u) => ({
    id: u.id,
    email: u.email,
    name: u.name,
    emoji: u.emoji,
    color: u.color,
    created_at: u.created_at,
    last_sign_in_at: u.created_at,
  }));

  return c.json({ users: formatted });
});

// GET /api/admin/email-stats (super admin only)
adminRoute.get('/email-stats', async (c) => {
  return c.json({
    last_hour: 0,
    last_day: 0,
    recent: [],
  });
});

async function queryFormattedTokenStats(maskEmails: boolean) {
  const stats = await db.query<any>(
    `SELECT u.id as user_id, u.name, u.emoji, u.email,
            COUNT(t.id) as calls,
            COALESCE(SUM(t.input_tokens), 0) as input_tokens,
            COALESCE(SUM(t.output_tokens), 0) as output_tokens,
            MAX(t.created_at) as last_at
     FROM users u
     LEFT JOIN token_usage t ON t.user_id = u.id
     GROUP BY u.id, u.name, u.emoji, u.email
     ORDER BY calls DESC`
  );

  return stats
    .filter((s) => !maskEmails || Number(s.calls) > 0)
    .map((s) => ({
      user_id: s.user_id,
      name: s.name,
      emoji: s.emoji,
      email: maskEmails ? maskEmail(s.email) : s.email,
      calls: Number(s.calls),
      input_tokens: Number(s.input_tokens),
      output_tokens: Number(s.output_tokens),
      last_at: s.last_at || new Date().toISOString(),
    }));
}

// GET /api/admin/token-stats
adminRoute.get('/token-stats', async (c) => {
  const user = c.get('user');
  const role = await getAdminRole(user.email);
  const formatted = await queryFormattedTokenStats(role !== 'super_admin');
  return c.json({ stats: formatted });
});

// POST /api/admin/ops (super admin only, BigInt-safe)
adminRoute.post('/ops', async (c) => {
  const user = c.get('user');
  if ((await getAdminRole(user.email)) !== 'super_admin') {
    return c.json({ error: '仅超级管理员可执行运维操作' }, 403);
  }

  const body: any = await c.req.json().catch(() => ({}));
  const { action, email } = body;

  if (action === 'list_users') {
    const users = await db.query<any>(
      'SELECT id, email, name, emoji, created_at FROM users ORDER BY created_at DESC'
    );
    return c.json({ users });
  }

  if (action === 'get_email_stats') {
    return c.json({ last_hour: 0, last_day: 0, recent: [] });
  }

  if (action === 'get_token_stats') {
    const stats = await queryFormattedTokenStats(false);
    return c.json({ stats });
  }

  if (action === 'generate_magic_link') {
    return c.json({ action_link: `/login?email=${encodeURIComponent(email || '')}` });
  }

  return c.json({ error: `Unknown action: ${action}` }, 400);
});

// GET /api/admin/openai-config
adminRoute.get('/openai-config', async (c) => {
  const sysConfig = await getSystemOpenAiConfig();
  const maskedToken = sysConfig.token
    ? sysConfig.token.length > 16
      ? sysConfig.token.slice(0, 7) + '•'.repeat(16) + sysConfig.token.slice(-4)
      : '•'.repeat(8)
    : '';

  return c.json({
    configured: Boolean(sysConfig.token || sysConfig.authMode === 'codex_oauth'),
    source: sysConfig.source,
    auth_mode: sysConfig.authMode,
    account_email: sysConfig.accountEmail || '',
    model: sysConfig.model,
    base_url: sysConfig.baseUrl || 'https://api.openai.com/v1',
    masked_token: maskedToken,
  });
});

// POST /api/admin/openai-config
adminRoute.post('/openai-config', async (c) => {
  const body: any = await c.req.json().catch(() => ({}));
  const { token, model = 'gpt-5.6-luna', auth_mode = 'api_key', base_url } = body;

  if (!token || !String(token).trim()) {
    return c.json({ error: 'Token 不能为空' }, 400);
  }

  const cleanToken = String(token).trim();
  const cleanModel = normalizeModelName(model);
  const cleanMode = auth_mode || 'api_key';
  let cleanBaseUrl = '';

  if (base_url && String(base_url).trim()) {
    try {
      cleanBaseUrl = await validateSafeBaseUrl(String(base_url));
    } catch (err: any) {
      return c.json({ error: err.message || '无效的 Base URL' }, 400);
    }
  }

  await db.run(
    `INSERT OR REPLACE INTO system_settings (key, value, updated_at)
     VALUES ('openai_token', ?, CURRENT_TIMESTAMP)`,
    cleanToken
  );
  await db.run(
    `INSERT OR REPLACE INTO system_settings (key, value, updated_at)
     VALUES ('openai_model', ?, CURRENT_TIMESTAMP)`,
    cleanModel
  );
  await db.run(
    `INSERT OR REPLACE INTO system_settings (key, value, updated_at)
     VALUES ('openai_auth_mode', ?, CURRENT_TIMESTAMP)`,
    cleanMode
  );
  if (cleanBaseUrl) {
    await db.run(
      `INSERT OR REPLACE INTO system_settings (key, value, updated_at)
       VALUES ('openai_base_url', ?, CURRENT_TIMESTAMP)`,
      cleanBaseUrl
    );
  } else {
    await db.run("DELETE FROM system_settings WHERE key = 'openai_base_url'");
  }

  return c.json({
    success: true,
    message: 'OpenAI 凭证与模型配置已保存',
    model: cleanModel,
    base_url: cleanBaseUrl || 'https://api.openai.com/v1',
    auth_mode: cleanMode,
  });
});

// DELETE /api/admin/openai-config
adminRoute.delete('/openai-config', async (c) => {
  await db.run(
    "DELETE FROM system_settings WHERE key IN ('openai_token', 'openai_refresh_token', 'openai_id_token', 'openai_auth_mode', 'openai_account_email', 'openai_model', 'openai_base_url')"
  );
  return c.json({ success: true, message: '系统 OpenAI 凭证已清除' });
});

// POST /api/admin/codex/device-code
adminRoute.post('/codex/device-code', async (c) => {
  try {
    const deviceResult = await requestCodexDeviceCode();
    return c.json(deviceResult);
  } catch (err: any) {
    return c.json({ error: err.message || '获取 Codex 设备代码失败' }, 500);
  }
});

// POST /api/admin/codex/poll-token
adminRoute.post('/codex/poll-token', async (c) => {
  const body: any = await c.req.json().catch(() => ({}));
  const { device_auth_id, user_code } = body;

  if (!device_auth_id || !user_code) {
    return c.json({ error: '缺少 device_auth_id 或 user_code' }, 400);
  }

  try {
    const pollResult = await pollCodexDeviceToken(device_auth_id, user_code);

    if (pollResult.status === 'pending') {
      return c.json({ status: 'pending' });
    }

    if (pollResult.status === 'error') {
      return c.json({ status: 'error', message: pollResult.message }, 400);
    }

    if (pollResult.status === 'success') {
      await db.run(
        `INSERT OR REPLACE INTO system_settings (key, value, updated_at)
         VALUES ('openai_token', ?, CURRENT_TIMESTAMP)`,
        pollResult.access_token
      );

      if (pollResult.refresh_token) {
        await db.run(
          `INSERT OR REPLACE INTO system_settings (key, value, updated_at)
           VALUES ('openai_refresh_token', ?, CURRENT_TIMESTAMP)`,
          pollResult.refresh_token
        );
      }

      if (pollResult.id_token) {
        await db.run(
          `INSERT OR REPLACE INTO system_settings (key, value, updated_at)
           VALUES ('openai_id_token', ?, CURRENT_TIMESTAMP)`,
          pollResult.id_token
        );
      }

      await db.run(
        `INSERT OR REPLACE INTO system_settings (key, value, updated_at)
         VALUES ('openai_auth_mode', 'codex_oauth', CURRENT_TIMESTAMP)`
      );

      if (pollResult.email) {
        await db.run(
          `INSERT OR REPLACE INTO system_settings (key, value, updated_at)
           VALUES ('openai_account_email', ?, CURRENT_TIMESTAMP)`,
          pollResult.email
        );
      }

      const existingModel = await db.queryOne<{ value: string }>(
        "SELECT value FROM system_settings WHERE key = 'openai_model'"
      );
      if (!existingModel?.value) {
        await db.run(
          `INSERT OR REPLACE INTO system_settings (key, value, updated_at)
           VALUES ('openai_model', 'gpt-5.6-luna', CURRENT_TIMESTAMP)`
        );
      }

      await syncCodexAuthFromDb(true);

      return c.json({
        status: 'success',
        email: pollResult.email,
        message: 'Codex 设备代码授权成功，凭证已保存并激活',
      });
    }

    return c.json({ status: 'pending' });
  } catch (err: any) {
    return c.json({ status: 'error', message: err.message || '轮询凭证失败' }, 500);
  }
});

// POST /api/admin/openai-test (prevents credential exfiltration & SSRF)
adminRoute.post('/openai-test', async (c) => {
  const body: any = await c.req.json().catch(() => ({}));
  const sysConfig = await getSystemOpenAiConfig();
  const providedToken = typeof body.token === 'string' ? body.token.trim() : '';
  const providedBaseUrl = typeof body.base_url === 'string' ? body.base_url.trim().replace(/\/+$/, '') : '';
  const savedBaseUrl = (sysConfig.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = normalizeModelName(body.model?.trim() || sysConfig.model);
  const authMode = body.auth_mode || (providedToken ? 'api_key' : sysConfig.authMode);

  // Critical exfiltration defense: never send stored system token to an unsaved custom base_url!
  if (providedBaseUrl && providedBaseUrl !== savedBaseUrl && !providedToken) {
    return c.json(
      {
        success: false,
        message: '安全策略：测试自定义 Base URL 时必须同时输入对应的 API Key，禁止携带已保存的系统密钥发往外部新地址',
      },
      400
    );
  }

  const token = providedToken || sysConfig.token;
  const targetBaseUrl = providedBaseUrl || savedBaseUrl;

  try {
    if (authMode === 'codex_oauth' && !providedToken) {
      await syncCodexAuthFromDb();
      const res = await callCodex([{ role: 'user', content: 'Say "OK"' }], model);
      return c.json({
        success: true,
        message: `Codex 订阅运行时连接成功！模型: ${res.model}，响应: ${res.content.slice(0, 100)}`,
        model: res.model,
      });
    }

    if (!token) {
      return c.json({ error: '未提供或未配置 Token' }, 400);
    }

    const validatedBaseUrl = await validateSafeBaseUrl(targetBaseUrl);
    const res = await callOpenAiApi([{ role: 'user', content: 'Say "OK"' }], token, model, validatedBaseUrl);
    return c.json({
      success: true,
      message: `OpenAI 兼容接口连接成功！端点: ${validatedBaseUrl}，模型: ${model}，响应: ${res.content.slice(0, 100)}`,
      model,
      base_url: validatedBaseUrl,
    });
  } catch (err: any) {
    return c.json(
      {
        success: false,
        message: `测试连接失败: ${err.message}`,
      },
      400
    );
  }
});

// POST /api/admin/clean-db (super admin only, pre-backup + confirmation phrase + ADMIN_EMAIL safe)
adminRoute.post('/clean-db', async (c) => {
  const user = c.get('user');
  if ((await getAdminRole(user.email)) !== 'super_admin') {
    return c.json({ error: '仅超级管理员可执行清空数据库操作' }, 403);
  }

  const body: any = await c.req.json().catch(() => ({}));
  if (body.confirm_phrase !== 'CLEAN_DATABASE') {
    return c.json({ error: '危险操作保护：必须在请求中确认 confirm_phrase: "CLEAN_DATABASE"' }, 400);
  }

  // Always create a safety backup snapshot before wiping production data
  let preCleanBackup: string | null = null;
  try {
    const bkp = await runDatabaseBackup({ trigger: 'pre-clean-db' });
    preCleanBackup = bkp.filename;
  } catch (err) {
    console.warn('[Admin] Pre-clean backup warning:', err);
  }

  const adminEmailLower = ADMIN_EMAIL.toLowerCase();
  await db.run('DELETE FROM users WHERE lower(email) != ?', adminEmailLower);
  await db.run('DELETE FROM bills');
  await db.run('DELETE FROM bill_items');
  await db.run('DELETE FROM bill_item_members');
  await db.run('DELETE FROM friendships');
  await db.run('DELETE FROM friend_requests');
  await db.run('DELETE FROM invitations');
  await db.run('DELETE FROM groups');
  await db.run('DELETE FROM group_members');
  await db.run('DELETE FROM user_tags');
  await db.run('DELETE FROM friend_tags');
  await db.run('DELETE FROM payment_proofs');
  await db.run('DELETE FROM manual_payments');
  await db.run('DELETE FROM bill_disputes');
  await db.run('DELETE FROM bill_reactions');
  await db.run('DELETE FROM receipt_scans');
  await db.run('DELETE FROM api_tokens');
  await db.run('DELETE FROM token_usage');
  await db.run('DELETE FROM settlement_cycles');
  await db.run('CHECKPOINT;');
  await db.run('VACUUM;');

  return c.json({
    success: true,
    pre_backup: preCleanBackup,
    message: `数据库已清空业务数据并执行 VACUUM，保留管理员 ${ADMIN_EMAIL}`,
  });
});

// GET /api/admin/public-url
adminRoute.get('/public-url', async (c) => {
  const user = c.get('user');
  if ((await getAdminRole(user.email)) !== 'super_admin') {
    return c.json({ error: '仅超级管理员可查看公网地址配置' }, 403);
  }

  const row = await db.queryOne<{ value: string }>(
    "SELECT value FROM system_settings WHERE key = 'public_api_base_url'"
  );
  const detectedUrl = getSafeDetectedApiUrl(c);

  return c.json({
    configured_url: row?.value || '',
    detected_url: detectedUrl,
    active_url: row?.value || detectedUrl,
    is_custom: Boolean(row?.value),
  });
});

// POST /api/admin/public-url (super admin only)
adminRoute.post('/public-url', async (c) => {
  const user = c.get('user');
  if ((await getAdminRole(user.email)) !== 'super_admin') {
    return c.json({ error: '仅超级管理员可配置公网地址' }, 403);
  }

  const body: any = await c.req.json().catch(() => ({}));
  const rawUrl = body.public_api_base_url !== undefined ? String(body.public_api_base_url).trim() : '';

  if (rawUrl) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return c.json({ error: '请输入合法的 http:// 或 https:// URL' }, 400);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return c.json({ error: '仅支持 http:// 或 https:// 协议' }, 400);
    }
    const cleanUrl = rawUrl.replace(/\/+$/, '');
    await db.run(
      `INSERT OR REPLACE INTO system_settings (key, value, updated_at)
       VALUES ('public_api_base_url', ?, CURRENT_TIMESTAMP)`,
      cleanUrl
    );
    return c.json({
      success: true,
      message: '公开 API 服务地址已保存生效',
      public_api_base_url: cleanUrl,
    });
  } else {
    await db.run("DELETE FROM system_settings WHERE key = 'public_api_base_url'");
    return c.json({
      success: true,
      message: '已清除自定义地址，恢复为随访问域名自动感知',
      public_api_base_url: '',
    });
  }
});

// GET /api/admin/backups (super admin only)
adminRoute.get('/backups', async (c) => {
  const user = c.get('user');
  if ((await getAdminRole(user.email)) !== 'super_admin') {
    return c.json({ error: '仅超级管理员可查看备份列表' }, 403);
  }
  const cfg = getBackupConfig();
  return c.json({
    config: {
      backup_dir: cfg.backupDir,
      retention_days: cfg.retentionDays,
      timezone: cfg.timeZone,
      schedule_hour: cfg.scheduleHour,
    },
    backups: listBackups(cfg.backupDir),
  });
});

// POST /api/admin/backups/run (super admin only)
adminRoute.post('/backups/run', async (c) => {
  const user = c.get('user');
  if ((await getAdminRole(user.email)) !== 'super_admin') {
    return c.json({ error: '仅超级管理员可执行数据库备份' }, 403);
  }
  const backup = await runDatabaseBackup({ trigger: 'admin-manual' });
  return c.json({ success: true, backup });
});
