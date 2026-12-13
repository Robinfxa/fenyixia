import { Hono } from 'hono';
import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { authMiddleware } from '../middleware/auth.js';
import { safeDeleteUploadFile } from './upload.js';
import {
  roundCents,
  roundQty,
  getBusinessDateStr,
  isSuperAdminSession,
  isSuperAdminReadAllowed,
  buildConfirmedMemberSettlementsMap,
  syncBillSettledFlag,
} from './ledgerHelpers.js';
import { AppEnv } from '../types.js';

export const billsRoute = new Hono<AppEnv>();
billsRoute.use('*', authMiddleware);

export interface RawBillItem {
  id: string;
  name: string;
  price: number;
  qty: number;
  sort_order: number;
  members: { user: { id: string; name: string; emoji: string } }[];
}

export interface RawBill {
  id: string;
  icon: string;
  title: string;
  description: string;
  total_amount: number;
  date: string;
  payer_id: string;
  settled: boolean;
  color: string;
  payer: { id: string; name: string; emoji: string; email: string } | null;
  items: RawBillItem[];
}

interface NormalizedInputItem {
  name: string;
  price: number;
  qty: number;
  memberIds: string[];
}

async function validateAndNormalizeBillItems(
  rawItems: any[],
  effectiveTitle: string,
  defaultPayerId: string
): Promise<{
  ok: true;
  items: NormalizedInputItem[];
  totalAmount: number;
  memberShares: Map<string, number>;
} | { ok: false; error: string }> {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return { ok: false, error: '账单至少需要包含 1 个消费项目' };
  }
  if (rawItems.length > 200) {
    return { ok: false, error: '单张账单明细项目不能超过 200 条' };
  }

  // Check if ALL items omitted member_ids entirely (e.g. simple AI Assistant POST /api/bills payload)
  const allOmittedMembers = rawItems.every(
    (it) => it.member_ids === undefined && it.members === undefined
  );

  const normalized: NormalizedInputItem[] = [];
  const allReferencedUserIds = new Set<string>();

  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i] || {};
    const rawPrice = Number(item.price);
    if (!Number.isFinite(rawPrice)) {
      return { ok: false, error: `第 ${i + 1} 项商品价格无效` };
    }
    const price = roundCents(rawPrice);
    if (Math.abs(price) > 1_000_000) {
      return { ok: false, error: `第 ${i + 1} 项商品价格超出允许范围` };
    }

    const rawQty = item.qty !== undefined && item.qty !== null && item.qty !== '' ? Number(item.qty) : 1;
    if (!Number.isFinite(rawQty) || rawQty <= 0 || rawQty > 10_000) {
      return { ok: false, error: `第 ${i + 1} 项商品数量必须为大于 0 的有效数字` };
    }
    const qty = roundQty(rawQty);

    const itemName =
      String(item.name || '').trim().slice(0, 120) ||
      (rawItems.length === 1 ? effectiveTitle : `项目 ${i + 1}`);

    const rawMemberList = allOmittedMembers
      ? [defaultPayerId]
      : item.member_ids || item.members?.map((m: any) => m?.id || m?.user?.id || m) || [];

    const memberIds = Array.from(
      new Set(
        (Array.isArray(rawMemberList) ? rawMemberList : [])
          .map((id: any) => (typeof id === 'string' ? id.trim() : ''))
          .filter(Boolean)
      )
    );

    if (memberIds.length === 0) {
      return { ok: false, error: `请为「${itemName}」分配至少 1 名分摊成员` };
    }

    for (const uid of memberIds) allReferencedUserIds.add(uid);
    normalized.push({ name: itemName, price, qty, memberIds });
  }

  // Verify all referenced member UUIDs exist in users table
  const uidList = Array.from(allReferencedUserIds);
  const ph = uidList.map(() => '?').join(',');
  const validUsers = await db.query<{ id: string }>(
    `SELECT id FROM users WHERE id IN (${ph})`,
    ...uidList
  );
  if (validUsers.length !== uidList.length) {
    return { ok: false, error: '分摊成员中包含不存在的无效用户 ID' };
  }

  let totalAmount = 0;
  const rawShares = new Map<string, number>();

  for (const it of normalized) {
    const lineTotal = roundCents(it.price * it.qty);
    totalAmount = roundCents(totalAmount + lineTotal);
    const perMember = (it.price * it.qty) / it.memberIds.length;
    for (const uid of it.memberIds) {
      rawShares.set(uid, (rawShares.get(uid) || 0) + perMember);
    }
  }

  if (totalAmount <= 0) {
    return { ok: false, error: '账单总金额必须大于 CA$ 0.00' };
  }

  const memberShares = new Map<string, number>();
  for (const [uid, val] of rawShares.entries()) {
    const rounded = roundCents(val);
    if (rounded < 0) {
      return { ok: false, error: '优惠折扣抵扣后，单个成员的净分摊金额不能为负数' };
    }
    memberShares.set(uid, rounded);
  }

  return { ok: true, items: normalized, totalAmount, memberShares };
}

async function assembleBillsBatch(billRows: any[], currentUserId: string): Promise<RawBill[]> {
  if (!billRows || billRows.length === 0) return [];

  const billIds = billRows.map((b) => b.id);
  const payerIds = [...new Set(billRows.map((b) => b.payer_id).filter(Boolean))];

  const payerPlaceholders = payerIds.map(() => '?').join(',');
  const payers =
    payerIds.length > 0
      ? await db.query<{ id: string; name: string; emoji: string; email: string }>(
          `SELECT id, name, emoji, email FROM users WHERE id IN (${payerPlaceholders})`,
          ...payerIds
        )
      : [];
  const payerMap = new Map(payers.map((p) => [p.id, p]));

  const billPlaceholders = billIds.map(() => '?').join(',');
  const itemMemberRows = await db.query<any>(
    `SELECT bi.id as item_id, bi.bill_id, bi.name as item_name, CAST(bi.price AS DOUBLE) as price,
            CAST(bi.qty AS DOUBLE) as qty, bi.sort_order, bim.user_id as member_id, u.name as member_name, u.emoji as member_emoji
     FROM bill_items bi
     LEFT JOIN bill_item_members bim ON bim.item_id = bi.id
     LEFT JOIN users u ON u.id = bim.user_id
     WHERE bi.bill_id IN (${billPlaceholders})
     ORDER BY bi.sort_order ASC`,
    ...billIds
  );

  const billItemsMap = new Map<string, Map<string, RawBillItem>>();
  for (const row of itemMemberRows) {
    let itemsForBill = billItemsMap.get(row.bill_id);
    if (!itemsForBill) {
      itemsForBill = new Map();
      billItemsMap.set(row.bill_id, itemsForBill);
    }

    let item = itemsForBill.get(row.item_id);
    if (!item) {
      item = {
        id: row.item_id,
        name: row.item_name,
        price: roundCents(Number(row.price)),
        qty: roundQty(Number(row.qty) || 1),
        sort_order: Number(row.sort_order) || 0,
        members: [],
      };
      itemsForBill.set(row.item_id, item);
    }

    if (row.member_id) {
      item.members.push({
        user: { id: row.member_id, name: row.member_name || '', emoji: row.member_emoji || '👤' },
      });
    }
  }

  const proofRows = await db.query<any>(
    `SELECT bill_id, user_id FROM payment_proofs WHERE bill_id IN (${billPlaceholders})`,
    ...billIds
  );
  const proofsMap = new Map<string, Set<string>>();
  for (const r of proofRows) {
    if (!proofsMap.has(r.bill_id)) proofsMap.set(r.bill_id, new Set());
    proofsMap.get(r.bill_id)!.add(r.user_id);
  }

  const manualRows = await db.query<any>(
    `SELECT bill_id, member_id FROM manual_payments WHERE bill_id IN (${billPlaceholders}) AND settled = true`,
    ...billIds
  );
  const manualMap = new Map<string, string[]>();
  for (const r of manualRows) {
    if (!manualMap.has(r.bill_id)) manualMap.set(r.bill_id, []);
    manualMap.get(r.bill_id)!.push(r.member_id);
  }

  const disputeRows = await db.query<any>(
    `SELECT bd.*, u.name as challenger_name, u.emoji as challenger_emoji
     FROM bill_disputes bd
     LEFT JOIN users u ON u.id = bd.user_id
     WHERE bd.bill_id IN (${billPlaceholders}) AND bd.status = 'pending'`,
    ...billIds
  );
  const disputeMap = new Map<string, any>();
  for (const d of disputeRows) {
    let suggested = [];
    try {
      suggested = d.suggested_items ? JSON.parse(d.suggested_items) : [];
    } catch {
      suggested = [];
    }
    disputeMap.set(d.bill_id, {
      id: d.id,
      bill_id: d.bill_id,
      challenger_id: d.user_id,
      challenger: d.challenger_name
        ? { id: d.user_id, name: d.challenger_name, emoji: d.challenger_emoji }
        : undefined,
      reason: d.reason,
      suggested_items: suggested,
      status: d.status,
      created_at: d.created_at,
    });
  }

  const billPayerMap = new Map<string, string>();
  for (const b of billRows) {
    billPayerMap.set(b.id, b.payer_id);
  }
  const memberSettlementMap = await buildConfirmedMemberSettlementsMap(billPayerMap);

  return billRows.map((billRow) => {
    const payer = payerMap.get(billRow.payer_id) || null;
    const itemsMap = billItemsMap.get(billRow.id);
    const items = itemsMap ? Array.from(itemsMap.values()) : [];
    const proofSet = proofsMap.get(billRow.id) || new Set<string>();
    const manualList = manualMap.get(billRow.id) || [];
    const dispute = disputeMap.get(billRow.id) || null;
    const perMemberCycleMap = memberSettlementMap.get(billRow.id);

    let currentUserSettlement: any = null;
    if (perMemberCycleMap) {
      if (billRow.payer_id === currentUserId) {
        const firstEntry = perMemberCycleMap.values().next().value;
        if (firstEntry) currentUserSettlement = firstEntry;
      } else if (perMemberCycleMap.has(currentUserId)) {
        currentUserSettlement = perMemberCycleMap.get(currentUserId);
      }
    }

    const isPayer = billRow.payer_id === currentUserId;
    let myShare = 0;
    const memberShareMap = new Map<string, { id: string; name: string; emoji: string; share: number }>();
    for (const item of items) {
      const itemMembers = item.members || [];
      const per = itemMembers.length > 0 ? (item.price * item.qty) / itemMembers.length : 0;
      for (const m of itemMembers) {
        if (!memberShareMap.has(m.user.id)) {
          memberShareMap.set(m.user.id, { id: m.user.id, name: m.user.name, emoji: m.user.emoji, share: 0 });
        }
        memberShareMap.get(m.user.id)!.share += per;
        if (m.user.id === currentUserId) {
          myShare += per;
        }
      }
    }
    myShare = roundCents(myShare);

    const nonPayers = Array.from(memberShareMap.values()).filter((m) => m.id !== billRow.payer_id);
    const paidMembers: Array<{ id: string; name: string; emoji: string; share: number }> = [];
    const unsettledMembers: Array<{ id: string; name: string; emoji: string; share: number }> = [];

    for (const m of nonPayers) {
      const roundedShare = roundCents(m.share);
      const isMemberSettledInCycle = perMemberCycleMap?.has(m.id) || false;
      const isMemberPaid =
        roundedShare <= 0 ||
        proofSet.has(m.id) ||
        manualList.includes(m.id) ||
        Boolean(billRow.settled) ||
        isMemberSettledInCycle;
      if (isMemberPaid) {
        paidMembers.push({ id: m.id, name: m.name, emoji: m.emoji, share: roundedShare });
      } else {
        unsettledMembers.push({ id: m.id, name: m.name, emoji: m.emoji, share: roundedShare });
      }
    }

    let status: 'settled' | 'all_collected' | 'pending_collection' | 'paid' | 'pending_payment';
    let pendingAmount = 0;
    if (billRow.settled) {
      status = 'settled';
      pendingAmount = 0;
    } else if (isPayer) {
      if (unsettledMembers.length === 0) {
        status = 'all_collected';
        pendingAmount = 0;
      } else {
        status = 'pending_collection';
        pendingAmount = roundCents(unsettledMembers.reduce((sum, m) => sum + m.share, 0));
      }
    } else {
      const isMeSettledInCycle = perMemberCycleMap?.has(currentUserId) || false;
      const iPaid =
        myShare <= 0 || proofSet.has(currentUserId) || manualList.includes(currentUserId) || isMeSettledInCycle;
      if (iPaid) {
        status = 'paid';
        pendingAmount = 0;
      } else {
        status = 'pending_payment';
        pendingAmount = myShare;
      }
    }

    return {
      id: billRow.id,
      icon: billRow.icon || '🧾',
      title: billRow.title,
      description: billRow.description || '',
      total_amount: roundCents(Number(billRow.total_amount)),
      date: billRow.date,
      payer_id: billRow.payer_id,
      settled: Boolean(billRow.settled),
      color: billRow.color || '#4F46E5',
      payer: payer ? { id: payer.id, name: payer.name, emoji: payer.emoji, email: payer.email } : null,
      items,
      my_share: myShare,
      pending_amount: pendingAmount,
      status,
      unsettled_members: unsettledMembers,
      paid_members: paidMembers,
      _hasMeProof: proofSet.has(currentUserId),
      _proofUserIds: Array.from(proofSet),
      _manualPaidUserIds: manualList,
      _dispute: dispute,
      _settlement: currentUserSettlement,
      _memberSettlements: perMemberCycleMap ? Object.fromEntries(perMemberCycleMap) : {},
    } as any;
  });
}

async function assembleBill(billRow: any, currentUserId: string): Promise<RawBill> {
  const [assembled] = await assembleBillsBatch([billRow], currentUserId);
  return assembled;
}

// GET /api/bills
billsRoute.get('/', async (c) => {
  const user = c.get('user');
  const filter = c.req.query('filter') || 'all';
  const queryAll = c.req.query('all') === 'true' || c.req.query('admin') === 'true';
  const targetUserId = c.req.query('target_user_id') || c.req.query('user_id');

  const isAdmin = isSuperAdminReadAllowed(c);

  let billRows: any[];
  if (isAdmin && queryAll) {
    billRows = await db.query<any>(`SELECT DISTINCT b.* FROM bills b ORDER BY b.created_at DESC`);
  } else if (isAdmin && targetUserId) {
    billRows = await db.query<any>(
      `SELECT DISTINCT b.*
       FROM bills b
       LEFT JOIN bill_items bi ON bi.bill_id = b.id
       LEFT JOIN bill_item_members bim ON bim.item_id = bi.id
       WHERE b.payer_id = ? OR bim.user_id = ?
       ORDER BY b.created_at DESC`,
      targetUserId,
      targetUserId
    );
  } else {
    billRows = await db.query<any>(
      `SELECT DISTINCT b.*
       FROM bills b
       LEFT JOIN bill_items bi ON bi.bill_id = b.id
       LEFT JOIN bill_item_members bim ON bim.item_id = bi.id
       WHERE b.payer_id = ? OR bim.user_id = ?
       ORDER BY b.created_at DESC`,
      user.id,
      user.id
    );
  }

  const effectiveUserId = isAdmin && targetUserId ? targetUserId : user.id;
  const assembled = await assembleBillsBatch(billRows, effectiveUserId);

  let filtered = assembled;
  if (filter === 'pending') {
    filtered = assembled.filter((b: any) => b.status === 'pending_payment');
  } else if (filter === 'collect') {
    filtered = assembled.filter((b: any) => b.status === 'pending_collection');
  }

  return c.json({ bills: filtered, data: filtered, total: filtered.length });
});

// POST /api/bills/:id/mark-paid - AI and Payer helper to mark payments
billsRoute.post('/:id/mark-paid', async (c) => {
  const user = c.get('user');
  const billId = c.req.param('id');
  const body: any = await c.req.json().catch(() => ({}));
  const { member_id, settled = true } = body;

  const bill = await db.queryOne<{ id: string; payer_id: string; settled: boolean }>(
    'SELECT id, payer_id, settled FROM bills WHERE id = ?',
    billId
  );
  if (!bill) {
    return c.json({ error: 'Bill not found' }, 404);
  }

  const isAdmin = isSuperAdminSession(c);
  if (bill.payer_id !== user.id && !isAdmin) {
    return c.json({ error: 'Forbidden: 只有付款人可标记该账单结算状态' }, 403);
  }

  const cycleMap = await buildConfirmedMemberSettlementsMap(new Map([[billId, bill.payer_id]]));
  const cycleSettledMembers = cycleMap.get(billId) || new Map();

  if (member_id) {
    if (!settled && cycleSettledMembers.has(member_id)) {
      return c.json({ error: '该成员已通过每周清账归档结清，不可单边取消已付状态' }, 400);
    }

    await db.transaction(async (tx) => {
      const existing = await tx.queryOne(
        'SELECT id FROM manual_payments WHERE bill_id = ? AND member_id = ?',
        billId,
        member_id
      );
      if (settled) {
        if (!existing) {
          await tx.run(
            `INSERT INTO manual_payments (id, bill_id, payer_id, member_id, settled)
             VALUES (?, ?, ?, ?, true)`,
            crypto.randomUUID(),
            billId,
            bill.payer_id,
            member_id
          );
        }
      } else if (existing) {
        await tx.run('DELETE FROM manual_payments WHERE bill_id = ? AND member_id = ?', billId, member_id);
      }
      await syncBillSettledFlag(billId, tx);
    });

    return c.json({ success: true, bill_id: billId, member_id, settled: Boolean(settled) });
  }

  if (!settled && cycleSettledMembers.size > 0) {
    // Only clear non-cycle manual payments and recompute
    await db.transaction(async (tx) => {
      const cycleMemberIds = Array.from(cycleSettledMembers.keys());
      const ph = cycleMemberIds.map(() => '?').join(',');
      await tx.run(
        `DELETE FROM manual_payments WHERE bill_id = ? AND member_id NOT IN (${ph})`,
        billId,
        ...cycleMemberIds
      );
      await tx.run('UPDATE bills SET settled = false WHERE id = ?', billId);
      await syncBillSettledFlag(billId, tx);
    });
    const refreshed = await db.queryOne<{ settled: boolean }>('SELECT settled FROM bills WHERE id = ?', billId);
    return c.json({ success: true, bill_id: billId, settled: Boolean(refreshed?.settled) });
  }

  await db.transaction(async (tx) => {
    if (!settled) {
      await tx.run('DELETE FROM manual_payments WHERE bill_id = ?', billId);
    }
    await tx.run('UPDATE bills SET settled = ? WHERE id = ?', Boolean(settled), billId);
  });
  return c.json({ success: true, bill_id: billId, settled: Boolean(settled) });
});

// GET /api/bills/:id
billsRoute.get('/:id', async (c) => {
  const user = c.get('user');
  const billId = c.req.param('id');

  const billRow = await db.queryOne('SELECT * FROM bills WHERE id = ?', billId);
  if (!billRow) {
    return c.json({ error: 'Bill not found' }, 404);
  }

  const isAdmin = isSuperAdminReadAllowed(c);
  if (!isAdmin && billRow.payer_id !== user.id) {
    const isMember = await db.queryOne(
      `SELECT bim.user_id
       FROM bill_items bi
       JOIN bill_item_members bim ON bim.item_id = bi.id
       WHERE bi.bill_id = ? AND bim.user_id = ?
       LIMIT 1`,
      billId,
      user.id
    );
    if (!isMember) {
      return c.json({ error: 'Forbidden: 您不是该账单的付款人或参与成员' }, 403);
    }
  }

  const assembled = await assembleBill(billRow, user.id);
  return c.json({ bill: assembled, data: assembled });
});

// POST /api/bills - Create bill atomically with strict conservation invariants
billsRoute.post('/', async (c) => {
  const user = c.get('user');
  const body: any = await c.req.json().catch(() => ({}));

  const { title, icon = '🧾', description = '', color, items = [] } = body;
  const rawDate = typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date.trim())
    ? body.date.trim()
    : getBusinessDateStr();

  let effectiveTitle = String(title || '').trim().slice(0, 100);
  if (Array.isArray(items) && items.length === 1 && items[0]) {
    if (!effectiveTitle && items[0].name) {
      effectiveTitle = String(items[0].name).trim().slice(0, 100);
    } else if (effectiveTitle && (!items[0].name || String(items[0].name).trim() === '')) {
      items[0].name = effectiveTitle;
    }
  }

  if (!effectiveTitle) {
    return c.json({ error: '请输入账单名称' }, 400);
  }

  const validation = await validateAndNormalizeBillItems(items, effectiveTitle, user.id);
  if (!validation.ok) {
    return c.json({ error: validation.error }, 400);
  }

  const billId = crypto.randomUUID();
  const safeIcon = String(icon || '🧾').trim().slice(0, 16) || '🧾';
  const safeDesc = String(description || '').trim().slice(0, 500);
  const safeColor = String(color || '#4F46E5').trim().slice(0, 120) || '#4F46E5';

  try {
    await db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO bills (id, icon, title, description, total_amount, date, payer_id, settled, color)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        billId,
        safeIcon,
        effectiveTitle,
        safeDesc,
        validation.totalAmount,
        rawDate,
        user.id,
        false,
        safeColor
      );

      for (let i = 0; i < validation.items.length; i++) {
        const item = validation.items[i];
        const itemId = crypto.randomUUID();

        await tx.run(
          `INSERT INTO bill_items (id, bill_id, name, price, qty, sort_order)
           VALUES (?, ?, ?, ?, ?, ?)`,
          itemId,
          billId,
          item.name,
          item.price,
          item.qty,
          i
        );

        for (const memberId of item.memberIds) {
          await tx.run(
            `INSERT INTO bill_item_members (item_id, user_id) VALUES (?, ?)`,
            itemId,
            memberId
          );
        }
      }
    });

    const created = await assembleBill(await db.queryOne('SELECT * FROM bills WHERE id = ?', billId), user.id);
    return c.json({ id: billId, bill: created, success: true }, 201);
  } catch (err: any) {
    console.error('Failed to create bill:', err);
    return c.json({ error: err.message || 'Failed to create bill' }, 500);
  }
});

// PUT /api/bills/:id - Update bill atomically while protecting settled / archived ledger state
billsRoute.put('/:id', async (c) => {
  const user = c.get('user');
  const billId = c.req.param('id');
  const body: any = await c.req.json().catch(() => ({}));

  const existing = await db.queryOne('SELECT * FROM bills WHERE id = ?', billId);
  if (!existing) {
    return c.json({ error: 'Bill not found' }, 404);
  }

  if (existing.payer_id !== user.id && !isSuperAdminSession(c)) {
    return c.json({ error: '只有账单创建付款人可以修改账单' }, 403);
  }

  if (existing.settled) {
    return c.json({ error: '已结清的账单不可直接修改金额或分摊，请先取消结清状态' }, 400);
  }

  const { title, icon, description, color, date, items = [] } = body;
  const cleanDate =
    typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date.trim()) ? date.trim() : null;

  let effectiveTitle = String(title ?? existing.title ?? '').trim().slice(0, 100);
  if (Array.isArray(items) && items.length === 1 && items[0]) {
    if (!effectiveTitle && items[0].name) {
      effectiveTitle = String(items[0].name).trim().slice(0, 100);
    } else if (effectiveTitle && (!items[0].name || String(items[0].name).trim() === '')) {
      items[0].name = effectiveTitle;
    }
  }

  const validation = await validateAndNormalizeBillItems(items, effectiveTitle || existing.title, existing.payer_id);
  if (!validation.ok) {
    return c.json({ error: validation.error }, 400);
  }

  // Compute previous member shares to guard archived weekly settlement shares & reset increased manual_payments
  const oldRows = await db.query<{ item_id: string; price: number; qty: number; user_id: string | null }>(
    `SELECT bi.id as item_id, CAST(bi.price AS DOUBLE) as price, CAST(bi.qty AS DOUBLE) as qty, bim.user_id
     FROM bill_items bi
     LEFT JOIN bill_item_members bim ON bim.item_id = bi.id
     WHERE bi.bill_id = ?`,
    billId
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
    for (const uid of it.members) {
      oldShares.set(uid, (oldShares.get(uid) || 0) + per);
    }
  }
  for (const [uid, s] of oldShares.entries()) oldShares.set(uid, roundCents(s));

  const cycleMap = await buildConfirmedMemberSettlementsMap(new Map([[billId, existing.payer_id]]));
  const archivedMembers = cycleMap.get(billId) || new Map();

  for (const archivedUid of archivedMembers.keys()) {
    const prevShare = oldShares.get(archivedUid) || 0;
    const nextShare = validation.memberShares.get(archivedUid) || 0;
    if (Math.abs(prevShare - nextShare) > 0.005) {
      return c.json(
        {
          error: '该账单已有成员通过每周清账归档结清，不可修改已归档成员的分摊金额（差额请新建补差账单）',
        },
        400
      );
    }
  }

  try {
    await db.transaction(async (tx) => {
      await tx.run(
        `UPDATE bills
         SET title = COALESCE(?, title),
             icon = COALESCE(?, icon),
             description = COALESCE(?, description),
             color = COALESCE(?, color),
             date = COALESCE(?, date),
             total_amount = ?
         WHERE id = ?`,
        effectiveTitle || null,
        icon !== undefined ? String(icon).trim().slice(0, 16) || null : null,
        description !== undefined ? String(description).trim().slice(0, 500) : null,
        color !== undefined ? String(color).trim().slice(0, 120) || null : null,
        cleanDate,
        validation.totalAmount,
        billId
      );

      await tx.run(
        'DELETE FROM bill_item_members WHERE item_id IN (SELECT id FROM bill_items WHERE bill_id = ?)',
        billId
      );
      await tx.run('DELETE FROM bill_items WHERE bill_id = ?', billId);

      for (let i = 0; i < validation.items.length; i++) {
        const item = validation.items[i];
        const itemId = crypto.randomUUID();

        await tx.run(
          `INSERT INTO bill_items (id, bill_id, name, price, qty, sort_order)
           VALUES (?, ?, ?, ?, ?, ?)`,
          itemId,
          billId,
          item.name,
          item.price,
          item.qty,
          i
        );

        for (const memberId of item.memberIds) {
          await tx.run(
            `INSERT INTO bill_item_members (item_id, user_id) VALUES (?, ?)`,
            itemId,
            memberId
          );
        }
      }

      // Remove manual_payments for members removed from bill or whose share increased
      const manualRows = await tx.query<{ id: string; member_id: string }>(
        'SELECT id, member_id FROM manual_payments WHERE bill_id = ?',
        billId
      );
      for (const mp of manualRows) {
        if (archivedMembers.has(mp.member_id)) continue;
        const prevShare = oldShares.get(mp.member_id) || 0;
        const nextShare = validation.memberShares.get(mp.member_id);
        if (nextShare === undefined || nextShare > prevShare + 0.005) {
          await tx.run('DELETE FROM manual_payments WHERE id = ?', mp.id);
        }
      }

      // Close stale pending disputes so accepting an outdated dispute cannot overwrite this edit
      await tx.run(
        "UPDATE bill_disputes SET status = 'superseded', resolved_at = CURRENT_TIMESTAMP WHERE bill_id = ? AND status = 'pending'",
        billId
      );

      await syncBillSettledFlag(billId, tx);
    });

    const updated = await assembleBill(await db.queryOne('SELECT * FROM bills WHERE id = ?', billId), user.id);
    return c.json({ id: billId, bill: updated, success: true });
  } catch (err: any) {
    console.error('Failed to update bill:', err);
    return c.json({ error: err.message || 'Failed to update bill' }, 500);
  }
});

// DELETE /api/bills/:id - Delete bill atomically & clean up disk proof/receipt files
billsRoute.delete('/:id', async (c) => {
  const user = c.get('user');
  const billId = c.req.param('id');

  const existing = await db.queryOne('SELECT * FROM bills WHERE id = ?', billId);
  if (!existing) {
    return c.json({ error: 'Bill not found' }, 404);
  }

  if (existing.payer_id !== user.id && !isSuperAdminSession(c)) {
    return c.json({ error: '只有账单创建付款人可以删除账单' }, 403);
  }

  const cycleMap = await buildConfirmedMemberSettlementsMap(new Map([[billId, existing.payer_id]]));
  if ((cycleMap.get(billId)?.size || 0) > 0) {
    return c.json({ error: '该账单已纳入历史每周清账归档记录，为保证历史对账准确不可删除' }, 400);
  }

  try {
    const proofFiles = await db.query<{ image_url: string }>(
      'SELECT image_url FROM payment_proofs WHERE bill_id = ?',
      billId
    );
    const scanFiles = await db.query<{ image_path: string }>(
      'SELECT image_path FROM receipt_scans WHERE bill_id = ?',
      billId
    );

    await db.transaction(async (tx) => {
      await tx.run(
        'DELETE FROM bill_item_members WHERE item_id IN (SELECT id FROM bill_items WHERE bill_id = ?)',
        billId
      );
      await tx.run('DELETE FROM bill_items WHERE bill_id = ?', billId);
      await tx.run('DELETE FROM payment_proofs WHERE bill_id = ?', billId);
      await tx.run('DELETE FROM manual_payments WHERE bill_id = ?', billId);
      await tx.run('DELETE FROM bill_disputes WHERE bill_id = ?', billId);
      await tx.run('DELETE FROM bill_reactions WHERE bill_id = ?', billId);
      await tx.run('DELETE FROM receipt_scans WHERE bill_id = ?', billId);
      await tx.run('DELETE FROM bills WHERE id = ?', billId);
    });

    for (const pf of proofFiles) {
      void safeDeleteUploadFile(pf.image_url);
    }
    for (const sf of scanFiles) {
      void safeDeleteUploadFile(sf.image_path);
    }

    return c.json({ success: true, message: 'Bill deleted successfully' });
  } catch (err: any) {
    console.error('Failed to delete bill:', err);
    return c.json({ error: err.message || 'Failed to delete bill' }, 500);
  }
});

// PATCH /api/bills/:id/settled - Toggle settled state consistently
billsRoute.patch('/:id/settled', async (c) => {
  const user = c.get('user');
  const billId = c.req.param('id');
  const body: any = await c.req.json().catch(() => ({}));
  const settled = Boolean(body.settled);

  const existing = await db.queryOne('SELECT * FROM bills WHERE id = ?', billId);
  if (!existing) {
    return c.json({ error: 'Bill not found' }, 404);
  }

  if (existing.payer_id !== user.id && !isSuperAdminSession(c)) {
    return c.json({ error: '只有账单创建付款人可以标记账单结清' }, 403);
  }

  if (!settled) {
    const cycleMap = await buildConfirmedMemberSettlementsMap(new Map([[billId, existing.payer_id]]));
    const archivedMembers = cycleMap.get(billId) || new Map();

    await db.transaction(async (tx) => {
      if (archivedMembers.size > 0) {
        const archivedIds = Array.from(archivedMembers.keys());
        const ph = archivedIds.map(() => '?').join(',');
        await tx.run(
          `DELETE FROM manual_payments WHERE bill_id = ? AND member_id NOT IN (${ph})`,
          billId,
          ...archivedIds
        );
      } else {
        await tx.run('DELETE FROM manual_payments WHERE bill_id = ?', billId);
      }
      await tx.run('UPDATE bills SET settled = false WHERE id = ?', billId);
      await syncBillSettledFlag(billId, tx);
    });

    const refreshed = await db.queryOne<{ settled: boolean }>('SELECT settled FROM bills WHERE id = ?', billId);
    if (refreshed?.settled) {
      return c.json(
        {
          error: '所有分摊成员均已上传凭证或通过每周清账归档结清；如需恢复待收，请先在详情中驳回错误凭证',
        },
        400
      );
    }
    return c.json({ success: true, settled: false });
  }

  await db.run('UPDATE bills SET settled = true WHERE id = ?', billId);
  return c.json({ success: true, settled: true });
});
