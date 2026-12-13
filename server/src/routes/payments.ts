import { Hono } from 'hono';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';
import { db } from '../db/index.js';
import { authMiddleware } from '../middleware/auth.js';
import { rateLimit, getTrustedClientIp } from '../middleware/rateLimit.js';
import { UPLOADS_DIR, detectImageExtension, safeDeleteUploadFile } from './upload.js';
import {
  checkBillParticipant,
  isSuperAdminSession,
  isSuperAdminReadAllowed,
  buildConfirmedMemberSettlementsMap,
  syncBillSettledFlag,
} from './ledgerHelpers.js';
import { AppEnv } from '../types.js';

export const paymentsRoute = new Hono<AppEnv>();
paymentsRoute.use('*', authMiddleware);

const proofUploadLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 30,
  message: '上传付款凭证过于频繁，请稍后再试',
  keyGenerator: (c) => `proof:${c.get('userId') || getTrustedClientIp(c)}`,
});

// GET /api/payments/proofs/:billId - Get payment proofs for a bill
paymentsRoute.get('/proofs/:billId', async (c) => {
  const user = c.get('user');
  const billId = c.req.param('billId');

  const access = await checkBillParticipant(billId, user.id, isSuperAdminReadAllowed(c));
  if (!access.exists) {
    return c.json({ error: 'Bill not found' }, 404);
  }
  if (!access.allowed) {
    return c.json({ error: 'Forbidden: 您无权查看该账单的凭证' }, 403);
  }

  const proofs = await db.query<any>(
    `SELECT p.*, u.name as user_name, u.emoji as user_emoji
     FROM payment_proofs p
     LEFT JOIN users u ON u.id = p.user_id
     WHERE p.bill_id = ?
     ORDER BY p.created_at DESC`,
    billId
  );

  const formatted = proofs.map((p) => ({
    id: p.id,
    bill_id: p.bill_id,
    user_id: p.user_id,
    image_url: p.image_url,
    note: p.note || '',
    created_at: p.created_at,
    user: p.user_name ? { id: p.user_id, name: p.user_name, emoji: p.user_emoji } : null,
  }));

  return c.json({ proofs: formatted, data: formatted });
});

// POST /api/payments/proofs - Save payment proof record
paymentsRoute.post('/proofs', async (c) => {
  const user = c.get('user');
  const body: any = await c.req.json().catch(() => ({}));
  const billId = String(body.bill_id || '').trim();
  const imageUrl = String(body.image_url || '').trim();
  const note = String(body.note || '').trim().slice(0, 300);

  if (!billId || !imageUrl) {
    return c.json({ error: 'bill_id and image_url are required' }, 400);
  }

  if (!imageUrl.startsWith('/uploads/proofs/') || imageUrl.includes('..')) {
    return c.json({ error: '无效的付款凭证图片路径' }, 400);
  }

  const access = await checkBillParticipant(billId, user.id, false);
  if (!access.exists) {
    return c.json({ error: '账单不存在' }, 404);
  }
  if (!access.allowed) {
    return c.json({ error: 'Forbidden: 您不是该账单成员，无法添加付款凭证' }, 403);
  }
  if (access.payerId === user.id) {
    return c.json({ error: '您是该账单垫付人，无需给自己上传还款凭证' }, 400);
  }

  const proofId = crypto.randomUUID();
  await db.transaction(async (tx) => {
    await tx.run(
      'INSERT INTO payment_proofs (id, bill_id, user_id, image_url, note) VALUES (?, ?, ?, ?, ?)',
      proofId,
      billId,
      user.id,
      imageUrl,
      note
    );
    await syncBillSettledFlag(billId, tx);
  });

  const created = {
    id: proofId,
    bill_id: billId,
    user_id: user.id,
    image_url: imageUrl,
    note,
    created_at: new Date().toISOString(),
    user: { id: user.id, name: user.name, emoji: user.emoji },
  };

  return c.json({ proof: created, success: true }, 201);
});

// POST /api/payments/proofs/upload - Direct upload & record creation in one step
paymentsRoute.post('/proofs/upload', proofUploadLimiter, async (c) => {
  const user = c.get('user');
  const body = await c.req.parseBody();
  const billId = String(body['bill_id'] || body['billId'] || '').trim();
  const file = body['file'] || body['image'];

  if (!billId || !file || !(file instanceof File)) {
    return c.json({ error: 'bill_id and file are required' }, 400);
  }

  const access = await checkBillParticipant(billId, user.id, false);
  if (!access.exists) {
    return c.json({ error: '账单不存在' }, 404);
  }
  if (!access.allowed) {
    return c.json({ error: 'Forbidden: 您不是该账单成员，无法上传付款凭证' }, 403);
  }
  if (access.payerId === user.id) {
    return c.json({ error: '您是该账单垫付人，无需给自己上传还款凭证' }, 400);
  }

  const MAX_PROOF_BYTES = 10 * 1024 * 1024;
  if (file.size > MAX_PROOF_BYTES) {
    return c.json({ error: '上传付款凭证图片大小不能超过 10MB' }, 400);
  }

  const ALLOWED_PROOF_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
  const rawExt = path.extname(file.name).toLowerCase();
  if (rawExt && !ALLOWED_PROOF_EXTS.has(rawExt)) {
    return c.json({ error: '不支持的文件类型，仅支持 JPG、PNG、WEBP、GIF 格式图片' }, 400);
  }

  const arrayBuffer = await file.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  if (buffer.length > MAX_PROOF_BYTES) {
    return c.json({ error: '上传付款凭证图片大小不能超过 10MB' }, 400);
  }

  const detected = detectImageExtension(buffer);
  if (!detected) {
    return c.json({ error: '无效的图片文件：文件内容与图片格式不匹配' }, 400);
  }

  // High-entropy unpredictable filename (no billId/userId leakage)
  const filename = `${Date.now()}-${crypto.randomBytes(12).toString('hex')}${detected.ext}`;

  const proofsDir = path.join(UPLOADS_DIR, 'proofs');
  await fs.mkdir(proofsDir, { recursive: true });
  await fs.writeFile(path.join(proofsDir, filename), buffer);

  const imageUrl = `/uploads/proofs/${filename}`;
  const proofId = crypto.randomUUID();

  await db.transaction(async (tx) => {
    await tx.run(
      'INSERT INTO payment_proofs (id, bill_id, user_id, image_url, note) VALUES (?, ?, ?, ?, ?)',
      proofId,
      billId,
      user.id,
      imageUrl,
      ''
    );
    await syncBillSettledFlag(billId, tx);
  });

  return c.json(
    {
      success: true,
      id: proofId,
      image_url: imageUrl,
      url: imageUrl,
      user: { id: user.id, name: user.name, emoji: user.emoji },
    },
    201
  );
});

// DELETE /api/payments/proofs/:proofId - Withdraw (by uploader) or reject (by bill payer / super admin) a proof
paymentsRoute.delete('/proofs/:proofId', async (c) => {
  const user = c.get('user');
  const proofId = c.req.param('proofId');

  const proof = await db.queryOne<{ id: string; bill_id: string; user_id: string; image_url: string }>(
    'SELECT id, bill_id, user_id, image_url FROM payment_proofs WHERE id = ?',
    proofId
  );
  if (!proof) {
    return c.json({ error: '凭证不存在' }, 404);
  }

  const bill = await db.queryOne<{ payer_id: string }>('SELECT payer_id FROM bills WHERE id = ?', proof.bill_id);
  const canDelete =
    proof.user_id === user.id ||
    (bill && bill.payer_id === user.id) ||
    isSuperAdminSession(c);

  if (!canDelete) {
    return c.json({ error: '只有凭证上传者本人或账单垫付人可以撤回/驳回该凭证' }, 403);
  }

  await db.transaction(async (tx) => {
    await tx.run('DELETE FROM payment_proofs WHERE id = ?', proofId);
    // Reset bill.settled to false before recomputing in case this proof had triggered auto-settle
    if (bill) {
      await tx.run('UPDATE bills SET settled = false WHERE id = ?', proof.bill_id);
      await syncBillSettledFlag(proof.bill_id, tx);
    }
  });

  // Only remove disk file if not referenced by any settlement_cycles or other proof row
  const otherRef = await db.queryOne(
    `SELECT 1 FROM payment_proofs WHERE image_url = ?
     UNION ALL
     SELECT 1 FROM settlement_cycles WHERE proof_image_url = ?
     LIMIT 1`,
    proof.image_url,
    proof.image_url
  );
  if (!otherRef) {
    void safeDeleteUploadFile(proof.image_url);
  }

  return c.json({ success: true, message: '付款凭证已撤回' });
});

// GET /api/payments/manual/:billId - Get list of users manually marked as settled (participant protected)
paymentsRoute.get('/manual/:billId', async (c) => {
  const user = c.get('user');
  const billId = c.req.param('billId');

  const access = await checkBillParticipant(billId, user.id, isSuperAdminReadAllowed(c));
  if (!access.exists) {
    return c.json({ error: 'Bill not found' }, 404);
  }
  if (!access.allowed) {
    return c.json({ error: 'Forbidden: 您无权查看该账单结算记录' }, 403);
  }

  const rows = await db.query<any>(
    'SELECT member_id as user_id FROM manual_payments WHERE bill_id = ? AND settled = true',
    billId
  );

  const userIds = rows.map((r) => r.user_id);
  return c.json({ user_ids: userIds, data: userIds });
});

// POST /api/payments/manual/toggle - Toggle manual payment status for a member
paymentsRoute.post('/manual/toggle', async (c) => {
  const user = c.get('user');
  const body: any = await c.req.json().catch(() => ({}));
  const billId = String(body.bill_id || '').trim();
  const targetUserId = String(body.user_id || '').trim();

  if (!billId || !targetUserId) {
    return c.json({ error: 'bill_id and user_id are required' }, 400);
  }

  const bill = await db.queryOne<{ payer_id: string }>('SELECT payer_id FROM bills WHERE id = ?', billId);
  if (!bill) {
    return c.json({ error: 'Bill not found' }, 404);
  }
  if (bill.payer_id !== user.id && !isSuperAdminSession(c)) {
    return c.json({ error: '只有账单创建付款人可以手动修改结算状态' }, 403);
  }
  if (targetUserId === bill.payer_id) {
    return c.json({ error: '无需对垫付人本人标记付款状态' }, 400);
  }

  const cycleMap = await buildConfirmedMemberSettlementsMap(new Map([[billId, bill.payer_id]]));
  if (cycleMap.get(billId)?.has(targetUserId)) {
    return c.json({ error: '该成员已通过每周清账归档结清，不可单边取消已付状态' }, 400);
  }

  let nextSettled = false;
  await db.transaction(async (tx) => {
    const existing = await tx.queryOne<any>(
      'SELECT id FROM manual_payments WHERE bill_id = ? AND member_id = ?',
      billId,
      targetUserId
    );

    if (existing) {
      await tx.run('DELETE FROM manual_payments WHERE id = ?', existing.id);
      await tx.run('UPDATE bills SET settled = false WHERE id = ?', billId);
      nextSettled = false;
    } else {
      const paymentId = crypto.randomUUID();
      await tx.run(
        `INSERT INTO manual_payments (id, bill_id, payer_id, member_id, amount, settled)
         VALUES (?, ?, ?, ?, ?, true)`,
        paymentId,
        billId,
        bill.payer_id,
        targetUserId,
        0.0
      );
      nextSettled = true;
    }

    await syncBillSettledFlag(billId, tx);
  });

  return c.json({
    settled: nextSettled,
    message: nextSettled ? '已标记为已付款' : '已取消已付款标记',
  });
});
