import { Hono } from 'hono';
import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { authMiddleware } from '../middleware/auth.js';
import {
  roundCents,
  checkBillParticipant,
  isSuperAdminSession,
  isSuperAdminReadAllowed,
  buildConfirmedMemberSettlementsMap,
  syncBillSettledFlag,
} from './ledgerHelpers.js';
import { AppEnv } from '../types.js';

export const disputesRoute = new Hono<AppEnv>();
disputesRoute.use('*', authMiddleware);

async function sanitizeSuggestedItemsAgainstBill(
  billId: string,
  rawSuggested: any[]
): Promise<{ ok: true; items: any[]; participantIds: Set<string>; payerId: string } | { ok: false; error: string }> {
  const bill = await db.queryOne<{ id: string; payer_id: string }>(
    'SELECT id, payer_id FROM bills WHERE id = ?',
    billId
  );
  if (!bill) return { ok: false, error: '账单不存在' };

  const dbItems = await db.query<{ id: string; name: string; price: number; qty: number }>(
    'SELECT id, name, CAST(price AS DOUBLE) as price, CAST(qty AS DOUBLE) as qty FROM bill_items WHERE bill_id = ? ORDER BY sort_order ASC',
    billId
  );
  if (dbItems.length === 0) {
    return { ok: false, error: '该账单无明细项目' };
  }

  if (!Array.isArray(rawSuggested) || rawSuggested.length !== dbItems.length) {
    return { ok: false, error: '争议调整方案的条目数量必须与原账单完全一致' };
  }

  const itemIds = dbItems.map((i) => i.id);
  const ph = itemIds.map(() => '?').join(',');
  const memberRows = await db.query<{ item_id: string; user_id: string }>(
    `SELECT item_id, user_id FROM bill_item_members WHERE item_id IN (${ph})`,
    ...itemIds
  );

  const participantIds = new Set<string>([bill.payer_id]);
  const origItemMembers = new Map<string, string[]>();
  for (const r of memberRows) {
    participantIds.add(r.user_id);
    const arr = origItemMembers.get(r.item_id) || [];
    arr.push(r.user_id);
    origItemMembers.set(r.item_id, arr);
  }

  const sanitized = dbItems.map((orig, idx) => {
    const incoming = rawSuggested[idx] || {};
    const rawIds: unknown[] = Array.isArray(incoming.member_ids) ? incoming.member_ids : [];
    const cleanIds = Array.from(
      new Set(
        rawIds
          .map((id) => String(id || '').trim())
          .filter((id) => participantIds.has(id))
      )
    );
    return {
      id: orig.id,
      name: orig.name,
      price: roundCents(Number(orig.price)),
      qty: Number(orig.qty),
      member_ids: cleanIds.length > 0 ? cleanIds : origItemMembers.get(orig.id) || [bill.payer_id],
    };
  });

  // Ensure no member gets negative net share
  const shareMap = new Map<string, number>();
  for (const it of sanitized) {
    const per = (it.price * it.qty) / it.member_ids.length;
    for (const uid of it.member_ids) {
      shareMap.set(uid, (shareMap.get(uid) || 0) + per);
    }
  }
  for (const [, share] of shareMap.entries()) {
    if (roundCents(share) < 0) {
      return { ok: false, error: '调整方案导致某成员净分摊金额为负数，请检查折扣项分配' };
    }
  }

  return { ok: true, items: sanitized, participantIds, payerId: bill.payer_id };
}

// GET /api/disputes/bill/:billId - Fetch pending dispute for bill (participant protected)
disputesRoute.get('/bill/:billId', async (c) => {
  const user = c.get('user');
  const billId = c.req.param('billId');

  const access = await checkBillParticipant(billId, user.id, isSuperAdminReadAllowed(c));
  if (!access.exists) {
    return c.json({ error: 'Bill not found' }, 404);
  }
  if (!access.allowed) {
    return c.json({ error: 'Forbidden: 您无权查看该账单的争议记录' }, 403);
  }

  const dispute = await db.queryOne<any>(
    "SELECT * FROM bill_disputes WHERE bill_id = ? AND status = 'pending'",
    billId
  );

  if (!dispute) {
    return c.json({ dispute: null, data: null });
  }

  const challenger = await db.queryOne(
    'SELECT id, name, emoji FROM users WHERE id = ?',
    dispute.user_id
  );

  let suggestedItems = [];
  try {
    suggestedItems = dispute.suggested_items ? JSON.parse(dispute.suggested_items) : [];
  } catch {
    suggestedItems = [];
  }

  const formatted = {
    id: dispute.id,
    bill_id: dispute.bill_id,
    challenger_id: dispute.user_id,
    challenger: challenger || undefined,
    reason: dispute.reason,
    suggested_items: suggestedItems,
    status: dispute.status,
    created_at: dispute.created_at,
  };

  return c.json({ dispute: formatted, data: formatted });
});

// POST /api/disputes - Create dispute (authenticated non-payer participant, conserving item prices)
disputesRoute.post('/', async (c) => {
  const user = c.get('user');
  const body: any = await c.req.json().catch(() => ({}));
  const billId = String(body.bill_id || '').trim();
  const reason = String(body.reason || '').trim().slice(0, 500);
  const rawSuggested = Array.isArray(body.suggested_items) ? body.suggested_items : [];

  if (!billId || !reason) {
    return c.json({ error: '请填写质疑理由' }, 400);
  }

  const bill = await db.queryOne<{ id: string; payer_id: string; settled: boolean }>(
    'SELECT id, payer_id, settled FROM bills WHERE id = ?',
    billId
  );
  if (!bill) {
    return c.json({ error: '账单不存在' }, 404);
  }
  if (bill.settled) {
    return c.json({ error: '已结清的账单不可发起分摊争议' }, 400);
  }
  if (bill.payer_id === user.id) {
    return c.json({ error: '您是该账单垫付人，可直接编辑账单分摊，无需发起质疑' }, 400);
  }

  const access = await checkBillParticipant(billId, user.id, false);
  if (!access.allowed) {
    return c.json({ error: 'Forbidden: 只有该账单的参与成员可以发起分摊质疑' }, 403);
  }

  const existingPending = await db.queryOne<{ id: string }>(
    "SELECT id FROM bill_disputes WHERE bill_id = ? AND status = 'pending'",
    billId
  );
  if (existingPending) {
    return c.json({ error: '该账单当前已有一条待裁决的争议，请等待垫付人处理' }, 400);
  }

  let safeItems: any[] = [];
  if (rawSuggested.length > 0) {
    const check = await sanitizeSuggestedItemsAgainstBill(billId, rawSuggested);
    if (!check.ok) {
      return c.json({ error: check.error }, 400);
    }
    safeItems = check.items.map(({ name, price, qty, member_ids }) => ({ name, price, qty, member_ids }));
  }

  const disputeId = crypto.randomUUID();
  await db.run(
    `INSERT INTO bill_disputes (id, bill_id, user_id, reason, status, suggested_items)
     VALUES (?, ?, ?, ?, 'pending', ?)`,
    disputeId,
    billId,
    user.id,
    reason,
    JSON.stringify(safeItems)
  );

  return c.json({ success: true, id: disputeId }, 201);
});

// PUT /api/disputes/:id - Update dispute suggested items (conserving item prices)
disputesRoute.put('/:id', async (c) => {
  const user = c.get('user');
  const disputeId = c.req.param('id');
  const body: any = await c.req.json().catch(() => ({}));
  const rawSuggested = Array.isArray(body.suggested_items) ? body.suggested_items : [];

  const dispute = await db.queryOne<{ user_id: string; bill_id: string; status: string }>(
    'SELECT user_id, bill_id, status FROM bill_disputes WHERE id = ?',
    disputeId
  );
  if (!dispute) {
    return c.json({ error: 'Dispute not found' }, 404);
  }
  if (dispute.status !== 'pending') {
    return c.json({ error: '该争议已处理，不可再修改方案' }, 400);
  }
  if (dispute.user_id !== user.id && !isSuperAdminSession(c)) {
    return c.json({ error: 'Forbidden: 只有争议发起人可以修改调整方案' }, 403);
  }

  const check = await sanitizeSuggestedItemsAgainstBill(dispute.bill_id, rawSuggested);
  if (!check.ok) {
    return c.json({ error: check.error }, 400);
  }
  const safeItems = check.items.map(({ name, price, qty, member_ids }) => ({ name, price, qty, member_ids }));

  await db.run(
    "UPDATE bill_disputes SET suggested_items = ? WHERE id = ? AND status = 'pending'",
    JSON.stringify(safeItems),
    disputeId
  );

  return c.json({ success: true });
});

// POST /api/disputes/:id/resolve - Resolve dispute strictly conserving item prices/qty/total
disputesRoute.post('/:id/resolve', async (c) => {
  const user = c.get('user');
  const disputeId = c.req.param('id');
  const body: any = await c.req.json().catch(() => ({}));
  const { accepted, suggested_items } = body;

  const dispute = await db.queryOne<{ bill_id: string; status: string; suggested_items: string }>(
    'SELECT bill_id, status, suggested_items FROM bill_disputes WHERE id = ?',
    disputeId
  );
  if (!dispute) {
    return c.json({ error: 'Dispute not found' }, 404);
  }
  if (dispute.status !== 'pending') {
    return c.json({ error: '该争议已被处理或已失效，请刷新查看最新状态' }, 400);
  }

  const targetBillId = dispute.bill_id;
  const bill = await db.queryOne<{ payer_id: string; settled: boolean }>(
    'SELECT payer_id, settled FROM bills WHERE id = ?',
    targetBillId
  );
  if (!bill) {
    return c.json({ error: 'Bill not found' }, 404);
  }
  if (bill.payer_id !== user.id && !isSuperAdminSession(c)) {
    return c.json({ error: '只有账单创建付款人可以仲裁处理争议' }, 403);
  }

  let validatedItems: any[] | null = null;
  if (accepted) {
    let candidateItems = suggested_items;
    if (!Array.isArray(candidateItems) || candidateItems.length === 0) {
      try {
        candidateItems = JSON.parse(dispute.suggested_items || '[]');
      } catch {
        candidateItems = [];
      }
    }
    const check = await sanitizeSuggestedItemsAgainstBill(targetBillId, candidateItems);
    if (!check.ok) {
      return c.json({ error: check.error }, 400);
    }
    validatedItems = check.items;

    // Guard archived weekly settlement members against retroactive share modification
    const cycleMap = await buildConfirmedMemberSettlementsMap(new Map([[targetBillId, bill.payer_id]]));
    const archivedMembers = cycleMap.get(targetBillId) || new Map();
    if (archivedMembers.size > 0) {
      const oldRows = await db.query<{ item_id: string; price: number; qty: number; user_id: string | null }>(
        `SELECT bi.id as item_id, CAST(bi.price AS DOUBLE) as price, CAST(bi.qty AS DOUBLE) as qty, bim.user_id
         FROM bill_items bi
         LEFT JOIN bill_item_members bim ON bim.item_id = bi.id
         WHERE bi.bill_id = ?`,
        targetBillId
      );
      const oldItemMap = new Map<string, { price: number; qty: number; members: string[] }>();
      for (const r of oldRows) {
        if (!oldItemMap.has(r.item_id)) {
          oldItemMap.set(r.item_id, { price: Number(r.price), qty: Number(r.qty), members: [] });
        }
        if (r.user_id) oldItemMap.get(r.item_id)!.members.push(r.user_id);
      }
      const oldShares = new Map<string, number>();
      for (const it of oldItemMap.values()) {
        if (!it.members.length) continue;
        const per = (it.price * it.qty) / it.members.length;
        for (const uid of it.members) oldShares.set(uid, (oldShares.get(uid) || 0) + per);
      }
      const newShares = new Map<string, number>();
      for (const it of validatedItems) {
        const per = (it.price * it.qty) / it.member_ids.length;
        for (const uid of it.member_ids) newShares.set(uid, (newShares.get(uid) || 0) + per);
      }
      for (const archivedUid of archivedMembers.keys()) {
        if (Math.abs(roundCents(oldShares.get(archivedUid) || 0) - roundCents(newShares.get(archivedUid) || 0)) > 0.005) {
          return c.json(
            { error: '该调整方案改动了已通过每周清账归档结清成员的分摊金额，不可直接覆盖' },
            400
          );
        }
      }
    }
  }

  await db.transaction(async (tx) => {
    const locked = await tx.queryOne<{ status: string }>(
      'SELECT status FROM bill_disputes WHERE id = ?',
      disputeId
    );
    if (!locked || locked.status !== 'pending') {
      throw new Error('争议状态已变更，请勿重复操作');
    }

    await tx.run(
      'UPDATE bill_disputes SET status = ?, resolved_at = CURRENT_TIMESTAMP WHERE id = ?',
      accepted ? 'accepted' : 'rejected',
      disputeId
    );

    if (accepted && validatedItems && validatedItems.length > 0) {
      // Compute previous shares before updating member assignments
      const oldRows = await tx.query<{ item_id: string; price: number; qty: number; user_id: string | null }>(
        `SELECT bi.id as item_id, CAST(bi.price AS DOUBLE) as price, CAST(bi.qty AS DOUBLE) as qty, bim.user_id
         FROM bill_items bi
         LEFT JOIN bill_item_members bim ON bim.item_id = bi.id
         WHERE bi.bill_id = ?`,
        targetBillId
      );
      const oldItemMap = new Map<string, { price: number; qty: number; members: string[] }>();
      for (const r of oldRows) {
        if (!oldItemMap.has(r.item_id)) {
          oldItemMap.set(r.item_id, { price: Number(r.price), qty: Number(r.qty), members: [] });
        }
        if (r.user_id) oldItemMap.get(r.item_id)!.members.push(r.user_id);
      }
      const oldShares = new Map<string, number>();
      for (const it of oldItemMap.values()) {
        if (!it.members.length) continue;
        const per = (it.price * it.qty) / it.members.length;
        for (const uid of it.members) oldShares.set(uid, (oldShares.get(uid) || 0) + per);
      }

      const newShares = new Map<string, number>();

      // ONLY update bill_item_members on existing canonical items — item names, prices, quantities, and bill total remain 100% untouched!
      for (const item of validatedItems) {
        await tx.run('DELETE FROM bill_item_members WHERE item_id = ?', item.id);
        const per = (item.price * item.qty) / item.member_ids.length;
        for (const mid of item.member_ids) {
          await tx.run(
            'INSERT INTO bill_item_members (item_id, user_id) VALUES (?, ?)',
            item.id,
            mid
          );
          newShares.set(mid, (newShares.get(mid) || 0) + per);
        }
      }

      // Reset manual_payments for any member whose share increased after arbitration
      const manualRows = await tx.query<{ id: string; member_id: string }>(
        'SELECT id, member_id FROM manual_payments WHERE bill_id = ?',
        targetBillId
      );
      for (const mp of manualRows) {
        const prev = roundCents(oldShares.get(mp.member_id) || 0);
        const next = roundCents(newShares.get(mp.member_id) || 0);
        if (next === 0 || next > prev + 0.005) {
          await tx.run('DELETE FROM manual_payments WHERE id = ?', mp.id);
        }
      }

      await syncBillSettledFlag(targetBillId, tx);
    }
  });

  return c.json({ success: true, accepted: Boolean(accepted) });
});
