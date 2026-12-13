import { Hono } from 'hono';
import crypto from 'node:crypto';
import { db, DbContext, runExclusive } from '../db/index.js';
import { authMiddleware } from '../middleware/auth.js';
import {
  roundCents,
  getBusinessWeekBounds,
  buildConfirmedMemberSettlementsMap,
  syncBillSettledFlag,
} from './ledgerHelpers.js';
import { AppEnv } from '../types.js';

export const settlementsRoute = new Hono<AppEnv>();
settlementsRoute.use('*', authMiddleware);

export function getWeekBounds(targetDate = new Date()) {
  return getBusinessWeekBounds(targetDate);
}

/**
 * Calculates pending pairwise debt between userA (current user) and userB (counterparty)
 * using batched queries, consistent penny rounding, and confirmed cycle awareness.
 */
export async function computePairwiseDebt(
  userAId: string,
  userBId: string,
  ctx: Pick<DbContext, 'query'> = db
) {
  const candidateBills = await ctx.query<any>(
    `SELECT b.id, b.title, b.icon, b.description, b.color, CAST(b.total_amount AS DOUBLE) as total_amount,
            b.date, b.payer_id, b.settled
     FROM bills b
     WHERE b.settled = false
       AND (b.payer_id = ? OR b.payer_id = ?)
     ORDER BY b.date DESC, b.created_at DESC`,
    userAId,
    userBId
  );

  if (candidateBills.length === 0) {
    return { theyOweMe: 0, iOweThem: 0, netAmount: 0, involvedBills: [] };
  }

  const billIds = candidateBills.map((b) => b.id);
  const ph = billIds.map(() => '?').join(',');

  const [itemRows, itemMemberRows, manualRows, proofRows, disputeRows] = await Promise.all([
    ctx.query<any>(
      `SELECT id, bill_id, name, CAST(price AS DOUBLE) as price, CAST(qty AS DOUBLE) as qty
       FROM bill_items
       WHERE bill_id IN (${ph})
       ORDER BY sort_order ASC`,
      ...billIds
    ),
    ctx.query<any>(
      `SELECT bi.bill_id, bim.item_id, bim.user_id
       FROM bill_item_members bim
       JOIN bill_items bi ON bi.id = bim.item_id
       WHERE bi.bill_id IN (${ph})`,
      ...billIds
    ),
    ctx.query<any>(
      `SELECT bill_id, member_id FROM manual_payments WHERE bill_id IN (${ph}) AND settled = true`,
      ...billIds
    ),
    ctx.query<any>(
      `SELECT bill_id, user_id FROM payment_proofs WHERE bill_id IN (${ph})`,
      ...billIds
    ),
    ctx.query<any>(
      `SELECT id, bill_id, user_id, reason, status FROM bill_disputes WHERE bill_id IN (${ph}) AND status = 'pending'`,
      ...billIds
    ),
  ]);

  const billPayerMap = new Map<string, string>();
  for (const b of candidateBills) billPayerMap.set(b.id, b.payer_id);
  const confirmedCycleMap = await buildConfirmedMemberSettlementsMap(billPayerMap, ctx);

  const itemsByBill = new Map<string, any[]>();
  for (const it of itemRows) {
    if (!itemsByBill.has(it.bill_id)) itemsByBill.set(it.bill_id, []);
    itemsByBill.get(it.bill_id)!.push(it);
  }

  const itemMemberMap = new Map<string, string[]>();
  for (const im of itemMemberRows) {
    if (!itemMemberMap.has(im.item_id)) itemMemberMap.set(im.item_id, []);
    itemMemberMap.get(im.item_id)!.push(im.user_id);
  }

  const manualByBill = new Map<string, Set<string>>();
  for (const m of manualRows) {
    if (!manualByBill.has(m.bill_id)) manualByBill.set(m.bill_id, new Set());
    manualByBill.get(m.bill_id)!.add(m.member_id);
  }

  const proofByBill = new Map<string, Set<string>>();
  for (const p of proofRows) {
    if (!proofByBill.has(p.bill_id)) proofByBill.set(p.bill_id, new Set());
    proofByBill.get(p.bill_id)!.add(p.user_id);
  }

  const disputeByBill = new Map<string, any>();
  for (const d of disputeRows) {
    if (!disputeByBill.has(d.bill_id)) disputeByBill.set(d.bill_id, d);
  }

  let theyOweMe = 0;
  let iOweThem = 0;
  const involvedBills: any[] = [];

  for (const bill of candidateBills) {
    const items = itemsByBill.get(bill.id) || [];
    const manualSet = manualByBill.get(bill.id) || new Set<string>();
    const proofSet = proofByBill.get(bill.id) || new Set<string>();
    const cycleSettled = confirmedCycleMap.get(bill.id) || new Map();

    let aShare = 0;
    let bShare = 0;

    for (const item of items) {
      const memberIds = itemMemberMap.get(item.id) || [];
      if (memberIds.length === 0) continue;

      const itemCost = Number(item.price) * (Number(item.qty) || 1);
      const perPerson = itemCost / memberIds.length;

      if (memberIds.includes(userAId)) aShare += perPerson;
      if (memberIds.includes(userBId)) bShare += perPerson;
    }

    aShare = roundCents(aShare);
    bShare = roundCents(bShare);

    const isUserAPayer = bill.payer_id === userAId;
    const isUserBPayer = bill.payer_id === userBId;

    let isBillRelevant = false;
    let pendingFromThisBill = 0;

    if (isUserAPayer && bShare > 0) {
      const bIsSettled =
        manualSet.has(userBId) || proofSet.has(userBId) || cycleSettled.has(userBId);
      if (!bIsSettled) {
        theyOweMe = roundCents(theyOweMe + bShare);
        isBillRelevant = true;
        pendingFromThisBill = bShare;
      }
    } else if (isUserBPayer && aShare > 0) {
      const aIsSettled =
        manualSet.has(userAId) || proofSet.has(userAId) || cycleSettled.has(userAId);
      if (!aIsSettled) {
        iOweThem = roundCents(iOweThem + aShare);
        isBillRelevant = true;
        pendingFromThisBill = aShare;
      }
    }

    if (isBillRelevant) {
      const dispute = disputeByBill.get(bill.id) || null;
      involvedBills.push({
        id: bill.id,
        title: bill.title,
        icon: bill.icon || '🧾',
        color: bill.color || '#4F46E5',
        description: bill.description || '',
        total_amount: roundCents(Number(bill.total_amount)),
        date: bill.date,
        payer_id: bill.payer_id,
        my_share: aShare,
        their_share: bShare,
        pending_amount: pendingFromThisBill,
        i_am_payer: isUserAPayer,
        has_dispute: Boolean(dispute),
        dispute,
      });
    }
  }

  const netAmount = roundCents(theyOweMe - iOweThem);

  return {
    theyOweMe,
    iOweThem,
    netAmount,
    involvedBills,
  };
}

export interface SettlementSlice {
  user_a: { id: string; name: string; emoji: string };
  user_b: { id: string; name: string; emoji: string };
  user_a_paid_for_b: number;
  user_b_paid_for_a: number;
  net_amount: number;
  debtor_id: string | null;
  creditor_id: string | null;
  debtor_name: string;
  creditor_name: string;
  action_summary: string;
  bill_slices: {
    bill_id: string;
    title: string;
    icon: string;
    total_amount: number;
    date: string;
    payer_id: string;
    payer_name: string;
    payer_emoji: string;
    user_a_share: number;
    user_b_share: number;
    advance_payer_id: string | null;
    advance_amount: number;
  }[];
}

export async function computeSettlementSlice(
  billIds: string[],
  userAId: string,
  userBId: string,
  ctx: Pick<DbContext, 'query' | 'queryOne'> = db
): Promise<SettlementSlice> {
  const userA = await ctx.queryOne<any>('SELECT id, name, emoji FROM users WHERE id = ?', userAId);
  const userB = await ctx.queryOne<any>('SELECT id, name, emoji FROM users WHERE id = ?', userBId);

  const uA = {
    id: userAId,
    name: userA?.name || '用户',
    emoji: userA?.emoji || '👤',
  };
  const uB = {
    id: userBId,
    name: userB?.name || '好友',
    emoji: userB?.emoji || '👤',
  };

  if (!billIds || billIds.length === 0) {
    return {
      user_a: uA,
      user_b: uB,
      user_a_paid_for_b: 0,
      user_b_paid_for_a: 0,
      net_amount: 0,
      debtor_id: null,
      creditor_id: null,
      debtor_name: '',
      creditor_name: '',
      action_summary: '无关联账单，结清金额为 CA$ 0.00',
      bill_slices: [],
    };
  }

  const placeholders = billIds.map(() => '?').join(',');
  const bills = await ctx.query<any>(
    `SELECT b.id, b.title, b.icon, CAST(b.total_amount AS DOUBLE) as total_amount, b.date, b.payer_id,
            u.name as payer_name, u.emoji as payer_emoji
     FROM bills b
     JOIN users u ON u.id = b.payer_id
     WHERE b.id IN (${placeholders})
     ORDER BY b.date DESC, b.created_at DESC`,
    ...billIds
  );

  const [allItems, allMembers] = await Promise.all([
    ctx.query<any>(
      `SELECT id, bill_id, CAST(price AS DOUBLE) as price, CAST(qty AS DOUBLE) as qty
       FROM bill_items
       WHERE bill_id IN (${placeholders})
       ORDER BY sort_order ASC`,
      ...billIds
    ),
    ctx.query<any>(
      `SELECT bim.item_id, bim.user_id
       FROM bill_item_members bim
       JOIN bill_items bi ON bi.id = bim.item_id
       WHERE bi.bill_id IN (${placeholders})`,
      ...billIds
    ),
  ]);

  const itemsByBill = new Map<string, any[]>();
  for (const it of allItems) {
    if (!itemsByBill.has(it.bill_id)) itemsByBill.set(it.bill_id, []);
    itemsByBill.get(it.bill_id)!.push(it);
  }
  const itemMemberMap = new Map<string, string[]>();
  for (const im of allMembers) {
    if (!itemMemberMap.has(im.item_id)) itemMemberMap.set(im.item_id, []);
    itemMemberMap.get(im.item_id)!.push(im.user_id);
  }

  let userAPaidForB = 0;
  let userBPaidForA = 0;
  const billSlices: any[] = [];

  for (const bill of bills) {
    const items = itemsByBill.get(bill.id) || [];

    let aShare = 0;
    let bShare = 0;

    for (const item of items) {
      const memberIds = itemMemberMap.get(item.id) || [];
      if (memberIds.length === 0) continue;

      const itemCost = Number(item.price) * (Number(item.qty) || 1);
      const perPerson = itemCost / memberIds.length;

      if (memberIds.includes(userAId)) aShare += perPerson;
      if (memberIds.includes(userBId)) bShare += perPerson;
    }

    aShare = roundCents(aShare);
    bShare = roundCents(bShare);

    let advancePayerId: string | null = null;
    let advanceAmount = 0;

    if (bill.payer_id === userAId && bShare > 0) {
      userAPaidForB = roundCents(userAPaidForB + bShare);
      advancePayerId = userAId;
      advanceAmount = bShare;
    } else if (bill.payer_id === userBId && aShare > 0) {
      userBPaidForA = roundCents(userBPaidForA + aShare);
      advancePayerId = userBId;
      advanceAmount = aShare;
    }

    billSlices.push({
      bill_id: bill.id,
      title: bill.title,
      icon: bill.icon || '🧾',
      total_amount: roundCents(Number(bill.total_amount)),
      date: bill.date,
      payer_id: bill.payer_id,
      payer_name: bill.payer_name,
      payer_emoji: bill.payer_emoji,
      user_a_share: aShare,
      user_b_share: bShare,
      advance_payer_id: advancePayerId,
      advance_amount: roundCents(advanceAmount),
    });
  }

  let netAmount = 0;
  let debtorId: string | null = null;
  let creditorId: string | null = null;
  let debtorName = '';
  let creditorName = '';
  let actionSummary = '';

  if (userAPaidForB > userBPaidForA + 0.004) {
    netAmount = roundCents(userAPaidForB - userBPaidForA);
    debtorId = uB.id;
    creditorId = uA.id;
    debtorName = uB.name;
    creditorName = uA.name;
    actionSummary = `${debtorName} 向 ${creditorName} 支付了 CA$ ${netAmount.toFixed(2)}`;
  } else if (userBPaidForA > userAPaidForB + 0.004) {
    netAmount = roundCents(userBPaidForA - userAPaidForB);
    debtorId = uA.id;
    creditorId = uB.id;
    debtorName = uA.name;
    creditorName = uB.name;
    actionSummary = `${debtorName} 向 ${creditorName} 支付了 CA$ ${netAmount.toFixed(2)}`;
  } else {
    netAmount = 0;
    actionSummary = '双方代付金额刚好相互抵消，实际转账 CA$ 0.00';
  }

  return {
    user_a: uA,
    user_b: uB,
    user_a_paid_for_b: userAPaidForB,
    user_b_paid_for_a: userBPaidForA,
    net_amount: netAmount,
    debtor_id: debtorId,
    creditor_id: creditorId,
    debtor_name: debtorName,
    creditor_name: creditorName,
    action_summary: actionSummary,
    bill_slices: billSlices,
  };
}

// GET /api/settlements - List & atomically synchronize weekly settlement cycles
settlementsRoute.get('/', async (c) => {
  const user = c.get('user');
  const currentWeek = getWeekBounds(new Date());

  await runExclusive(async (ctx) => {
    // Candidate counterparties = accepted friends UNION co-participants on unsettled bills (e.g. group members)
    const friendRows = await ctx.query<{ counterparty_id: string }>(
      `SELECT CASE WHEN f.user_a = ? THEN f.user_b ELSE f.user_a END as counterparty_id
       FROM friendships f
       WHERE (f.user_a = ? OR f.user_b = ?) AND f.status = 'accepted'`,
      user.id,
      user.id,
      user.id
    );

    const billPeerRows = await ctx.query<{ counterparty_id: string }>(
      `SELECT DISTINCT bim.user_id as counterparty_id
       FROM bills b
       JOIN bill_items bi ON bi.bill_id = b.id
       JOIN bill_item_members bim ON bim.item_id = bi.id
       WHERE b.settled = false AND b.payer_id = ? AND bim.user_id != ?
       UNION
       SELECT DISTINCT b.payer_id as counterparty_id
       FROM bills b
       JOIN bill_items bi ON bi.bill_id = b.id
       JOIN bill_item_members bim ON bim.item_id = bi.id
       WHERE b.settled = false AND bim.user_id = ? AND b.payer_id != ?`,
      user.id,
      user.id,
      user.id,
      user.id
    );

    const existingActiveCyclePeers = await ctx.query<{ counterparty_id: string }>(
      `SELECT DISTINCT CASE WHEN user_id = ? THEN friend_id ELSE user_id END as counterparty_id
       FROM settlement_cycles
       WHERE (user_id = ? OR friend_id = ?) AND status IN ('pending', 'overdue', 'skipped')`,
      user.id,
      user.id,
      user.id
    );

    const counterpartySet = new Set<string>();
    for (const r of friendRows) if (r.counterparty_id) counterpartySet.add(r.counterparty_id);
    for (const r of billPeerRows) if (r.counterparty_id) counterpartySet.add(r.counterparty_id);
    for (const r of existingActiveCyclePeers) if (r.counterparty_id) counterpartySet.add(r.counterparty_id);

    for (const friendId of counterpartySet) {
      if (friendId === user.id) continue;

      const debt = await computePairwiseDebt(user.id, friendId, ctx);
      const activeCycles = await ctx.query<any>(
        `SELECT * FROM settlement_cycles
         WHERE ((user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?))
           AND status IN ('pending', 'overdue', 'skipped')
         ORDER BY created_at DESC`,
        user.id,
        friendId,
        friendId,
        user.id
      );

      // Deduplicate any historical concurrent duplicate cycles
      if (activeCycles.length > 1) {
        for (let idx = 1; idx < activeCycles.length; idx++) {
          await ctx.run('DELETE FROM settlement_cycles WHERE id = ?', activeCycles[idx].id);
        }
      }

      const activeCycle = activeCycles[0] || null;

      // If all involved bills have been settled individually or deleted, clean up empty 0-bill ghost cycle!
      if (debt.involvedBills.length === 0) {
        if (activeCycle) {
          await ctx.run('DELETE FROM settlement_cycles WHERE id = ?', activeCycle.id);
        }
        continue;
      }

      const involvedIdsJson = JSON.stringify(debt.involvedBills.map((b) => b.id));

      if (activeCycle) {
        const isPastEnd = activeCycle.cycle_end < currentWeek.cycleStart;
        // A skipped cycle stays skipped for the rest of its week, then automatically wakes up as overdue next week
        const nextStatus = isPastEnd ? 'overdue' : activeCycle.status;
        const nextEnd = isPastEnd ? currentWeek.cycleEnd : activeCycle.cycle_end;

        await ctx.run(
          `UPDATE settlement_cycles
           SET status = ?,
               cycle_end = ?,
               net_amount = ?,
               settled_bill_ids = ?
           WHERE id = ?`,
          nextStatus,
          nextEnd,
          activeCycle.user_id === user.id ? debt.netAmount : -debt.netAmount,
          involvedIdsJson,
          activeCycle.id
        );
      } else {
        // Canonical ordering (userA < userB) for deterministic single cycle record per pair
        const [canonA, canonB] = [user.id, friendId].sort();
        const canonNet = canonA === user.id ? debt.netAmount : -debt.netAmount;
        const cycleId = crypto.randomUUID();
        await ctx.run(
          `INSERT INTO settlement_cycles
           (id, user_id, friend_id, cycle_start, cycle_end, status, net_amount, settled_bill_ids)
           VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
          cycleId,
          canonA,
          canonB,
          currentWeek.cycleStart,
          currentWeek.cycleEnd,
          canonNet,
          involvedIdsJson
        );
      }
    }
  });

  // Query non-skipped cycles relevant to current user
  const allCycles = await db.query<any>(
    `SELECT sc.*,
            u.name as other_name, u.emoji as other_emoji, u.color as other_color
     FROM settlement_cycles sc
     JOIN users u ON u.id = (CASE WHEN sc.user_id = ? THEN sc.friend_id ELSE sc.user_id END)
     WHERE (sc.user_id = ? OR sc.friend_id = ?)
       AND sc.status != 'skipped'
     ORDER BY
       CASE WHEN sc.status = 'overdue' THEN 1 WHEN sc.status = 'pending' THEN 2 ELSE 3 END,
       sc.cycle_start DESC, sc.created_at DESC`,
    user.id,
    user.id,
    user.id
  );

  const formatted = allCycles.map((c) => {
    const isInitiator = c.user_id === user.id;
    const adjustedNetAmount = isInitiator ? Number(c.net_amount) : -Number(c.net_amount);
    let billIds: string[] = [];
    try {
      billIds = JSON.parse(c.settled_bill_ids || '[]');
    } catch {}

    return {
      id: c.id,
      user_id: c.user_id,
      friend_id: c.friend_id,
      other_user: {
        id: isInitiator ? c.friend_id : c.user_id,
        name: c.other_name,
        emoji: c.other_emoji,
        color: c.other_color,
      },
      cycle_start: c.cycle_start,
      cycle_end: c.cycle_end,
      status: c.status,
      net_amount: roundCents(adjustedNetAmount),
      bill_count: billIds.length,
      proof_image_url: c.proof_image_url || null,
      proof_note: c.proof_note || null,
      confirmed_by: c.confirmed_by || null,
      confirmed_at: c.confirmed_at,
      created_at: c.created_at,
    };
  });

  return c.json({
    current_week: currentWeek,
    cycles: formatted,
    data: formatted,
  });
});

// GET /api/settlements/preview/:friendId
settlementsRoute.get('/preview/:friendId', async (c) => {
  const user = c.get('user');
  const friendId = c.req.param('friendId');

  const friend = await db.queryOne<any>(
    'SELECT id, name, emoji, color, email FROM users WHERE id = ?',
    friendId
  );
  if (!friend) {
    return c.json({ error: 'Friend not found' }, 404);
  }

  const debt = await computePairwiseDebt(user.id, friendId);

  return c.json({
    friend: {
      id: friend.id,
      name: friend.name,
      emoji: friend.emoji,
      color: friend.color,
    },
    they_owe_me: debt.theyOweMe,
    i_owe_them: debt.iOweThem,
    net_amount: debt.netAmount,
    bills: debt.involvedBills,
  });
});

// POST /api/settlements/:id/confirm - Confirm settlement atomically inside transaction
settlementsRoute.post('/:id/confirm', async (c) => {
  const user = c.get('user');
  const cycleId = c.req.param('id');
  const body: any = await c.req.json().catch(() => ({}));

  const rawProofUrl = String(body.proof_image_url ?? body.proofImageUrl ?? '').trim();
  const rawProofNote = String(body.proof_note ?? body.proofNote ?? '').trim().slice(0, 300);

  if (rawProofUrl && (!rawProofUrl.startsWith('/uploads/') || rawProofUrl.includes('..'))) {
    return c.json({ error: '无效的付款凭证图片路径' }, 400);
  }

  try {
    const result = await db.transaction(async (tx) => {
      const cycle = await tx.queryOne<any>(
        'SELECT * FROM settlement_cycles WHERE id = ?',
        cycleId
      );
      if (!cycle) {
        return { status: 404 as const, payload: { error: '结算单不存在' } };
      }

      if (cycle.user_id !== user.id && cycle.friend_id !== user.id) {
        return { status: 403 as const, payload: { error: '无权操作此结算单' } };
      }

      if (cycle.status === 'confirmed') {
        return { status: 400 as const, payload: { error: '此结算单已确认结清，请勿重复提交' } };
      }

      const otherUserId = cycle.user_id === user.id ? cycle.friend_id : cycle.user_id;
      const latestDebt = await computePairwiseDebt(user.id, otherUserId, tx);
      const billsToClear = latestDebt.involvedBills;

      if (billsToClear.length === 0) {
        await tx.run('DELETE FROM settlement_cycles WHERE id = ?', cycleId);
        return { status: 400 as const, payload: { error: '当前双方已无未结清的共同账单' } };
      }

      const isZeroNetOffset = Math.abs(latestDebt.netAmount) < 0.01;
      if (!isZeroNetOffset && !rawProofUrl) {
        return { status: 400 as const, payload: { error: '必须上传付款凭证截图方可确认结清' } };
      }

      const effectiveProofUrl = rawProofUrl || null;
      const effectiveNote =
        rawProofNote || (isZeroNetOffset ? '双方代付金额相互抵消结清' : '每周清账付款凭证');

      for (const b of billsToClear) {
        const billId = b.id;
        const bill = await tx.queryOne<{ payer_id: string }>('SELECT payer_id FROM bills WHERE id = ?', billId);
        if (!bill) continue;

        const debtorId = bill.payer_id === user.id ? otherUserId : bill.payer_id === otherUserId ? user.id : null;
        if (debtorId) {
          const exists = await tx.queryOne(
            'SELECT id FROM manual_payments WHERE bill_id = ? AND member_id = ?',
            billId,
            debtorId
          );
          if (!exists) {
            await tx.run(
              `INSERT INTO manual_payments (id, bill_id, payer_id, member_id, amount, settled)
               VALUES (?, ?, ?, ?, ?, true)`,
              crypto.randomUUID(),
              billId,
              bill.payer_id,
              debtorId,
              roundCents(Number(b.pending_amount) || 0)
            );
          }
        }
      }

      const clearedBillIds = billsToClear.map((b) => b.id);
      const slice = await computeSettlementSlice(clearedBillIds, user.id, otherUserId, tx);
      const snapshotJson = JSON.stringify(slice);

      // Update cycle to confirmed BEFORE syncing bill settled flags so buildConfirmedMemberSettlementsMap sees it!
      await tx.run(
        `UPDATE settlement_cycles
         SET status = 'confirmed',
             confirmed_at = CURRENT_TIMESTAMP,
             confirmed_by = ?,
             proof_image_url = ?,
             proof_note = ?,
             net_amount = ?,
             settled_bill_ids = ?,
             snapshot_data = ?
         WHERE id = ?`,
        user.id,
        effectiveProofUrl,
        effectiveNote,
        cycle.user_id === user.id ? latestDebt.netAmount : -latestDebt.netAmount,
        JSON.stringify(clearedBillIds),
        snapshotJson,
        cycleId
      );

      for (const billId of clearedBillIds) {
        await tx.run(
          'UPDATE bills SET settlement_cycle_id = COALESCE(settlement_cycle_id, ?) WHERE id = ?',
          cycleId,
          billId
        );
        await syncBillSettledFlag(billId, tx);
      }

      return {
        status: 200 as const,
        payload: {
          success: true,
          message: isZeroNetOffset
            ? '双向互抵核销成功，关联账单已同步结清'
            : '清账成功，付款凭证已归档，账目已同步更新',
          cleared_bills_count: billsToClear.length,
          proof_image_url: effectiveProofUrl,
        },
      };
    });

    return c.json(result.payload, result.status);
  } catch (err: any) {
    console.error('Failed to confirm settlement cycle:', err);
    return c.json({ error: err.message || '确认清账失败' }, 500);
  }
});

// GET /api/settlements/:id/bills - Detailed breakdown of all bills covered by a settlement cycle
settlementsRoute.get('/:id/bills', async (c) => {
  const user = c.get('user');
  const cycleId = c.req.param('id');

  const cycle = await db.queryOne<any>(
    `SELECT sc.*,
            u.name as other_name, u.emoji as other_emoji, u.color as other_color,
            cb.name as confirmed_by_name, cb.emoji as confirmed_by_emoji
     FROM settlement_cycles sc
     JOIN users u ON u.id = (CASE WHEN sc.user_id = ? THEN sc.friend_id ELSE sc.user_id END)
     LEFT JOIN users cb ON cb.id = sc.confirmed_by
     WHERE sc.id = ? AND (sc.user_id = ? OR sc.friend_id = ?)`,
    user.id,
    cycleId,
    user.id,
    user.id
  );

  if (!cycle) {
    return c.json({ error: '结算单不存在' }, 404);
  }

  const isInitiator = cycle.user_id === user.id;
  const adjustedNetAmount = roundCents(isInitiator ? Number(cycle.net_amount) : -Number(cycle.net_amount));
  const otherUserId = isInitiator ? cycle.friend_id : cycle.user_id;

  let billIds: string[] = [];
  try {
    billIds = JSON.parse(cycle.settled_bill_ids || '[]');
  } catch {}

  if (!Array.isArray(billIds) || billIds.length === 0) {
    const bRows = await db.query<{ id: string }>('SELECT id FROM bills WHERE settlement_cycle_id = ?', cycleId);
    billIds = bRows.map((r) => r.id);
  }

  let snapshot: SettlementSlice | null = null;
  if (cycle.snapshot_data) {
    try {
      const parsed = JSON.parse(cycle.snapshot_data);
      if (parsed && parsed.user_a && parsed.user_b) {
        const normalizedSummary = String(parsed.action_summary || '').replace(/¥\s*/g, 'CA$ ');
        if (parsed.user_a.id === user.id) {
          snapshot = { ...parsed, action_summary: normalizedSummary };
        } else {
          snapshot = {
            user_a: parsed.user_b,
            user_b: parsed.user_a,
            user_a_paid_for_b: parsed.user_b_paid_for_a,
            user_b_paid_for_a: parsed.user_a_paid_for_b,
            net_amount: parsed.net_amount,
            debtor_id: parsed.debtor_id,
            creditor_id: parsed.creditor_id,
            debtor_name: parsed.debtor_name,
            creditor_name: parsed.creditor_name,
            action_summary: normalizedSummary,
            bill_slices: (parsed.bill_slices || []).map((bs: any) => ({
              ...bs,
              user_a_share: bs.user_b_share,
              user_b_share: bs.user_a_share,
            })),
          };
        }
      }
    } catch {}
  }

  if (!snapshot && billIds.length > 0) {
    snapshot = await computeSettlementSlice(billIds, user.id, otherUserId);
    if (cycle.status === 'confirmed') {
      db.run('UPDATE settlement_cycles SET snapshot_data = ? WHERE id = ?', JSON.stringify(snapshot), cycleId).catch(
        () => {}
      );
    }
  }

  const cycleDto = {
    id: cycle.id,
    cycle_start: cycle.cycle_start,
    cycle_end: cycle.cycle_end,
    status: cycle.status,
    net_amount: adjustedNetAmount,
    proof_image_url: cycle.proof_image_url || null,
    proof_note: cycle.proof_note || null,
    confirmed_at: cycle.confirmed_at,
    confirmed_by: {
      id: cycle.confirmed_by,
      name: cycle.confirmed_by_name || '用户',
      emoji: cycle.confirmed_by_emoji || '👤',
    },
    other_user: {
      id: otherUserId,
      name: cycle.other_name,
      emoji: cycle.other_emoji,
      color: cycle.other_color,
    },
  };

  if (billIds.length === 0) {
    return c.json({
      cycle: cycleDto,
      snapshot,
      bills: [],
    });
  }

  const placeholders = billIds.map(() => '?').join(',');
  const billRows = await db.query<any>(
    `SELECT b.id, b.title, b.icon, b.description, CAST(b.total_amount AS DOUBLE) as total_amount,
            b.date, b.payer_id, b.settled, b.color,
            u.name as payer_name, u.emoji as payer_emoji
     FROM bills b
     JOIN users u ON u.id = b.payer_id
     WHERE b.id IN (${placeholders})
     ORDER BY b.date DESC`,
    ...billIds
  );

  return c.json({
    cycle: cycleDto,
    snapshot,
    bills: billRows.map((b) => {
      const bSlice = snapshot?.bill_slices?.find((bs) => bs.bill_id === b.id);
      return {
        id: b.id,
        title: b.title,
        icon: b.icon || '🧾',
        color: b.color || '#4F46E5',
        description: b.description || '',
        total_amount: roundCents(Number(b.total_amount)),
        date: b.date,
        payer_id: b.payer_id,
        payer_name: b.payer_name,
        payer_emoji: b.payer_emoji,
        settled: Boolean(b.settled),
        advance_payer_id: bSlice?.advance_payer_id || null,
        advance_amount: bSlice?.advance_amount || 0,
        my_share: bSlice ? bSlice.user_a_share : undefined,
        their_share: bSlice ? bSlice.user_b_share : undefined,
      };
    }),
  });
});

// DELETE /api/settlements/:id - Snooze/skip a pending or overdue cycle for the remainder of the current week
settlementsRoute.delete('/:id', async (c) => {
  const user = c.get('user');
  const cycleId = c.req.param('id');

  const cycle = await db.queryOne<any>('SELECT * FROM settlement_cycles WHERE id = ?', cycleId);
  if (!cycle) {
    return c.json({ error: '结算单不存在' }, 404);
  }

  if (cycle.user_id !== user.id && cycle.friend_id !== user.id) {
    return c.json({ error: '无权操作此结算单' }, 403);
  }

  if (cycle.status === 'confirmed') {
    return c.json({ error: '已确认归档的历史清账单不可删除' }, 400);
  }

  const currentWeek = getWeekBounds(new Date());
  await db.run(
    `UPDATE settlement_cycles
     SET status = 'skipped',
         cycle_end = ?
     WHERE id = ?`,
    currentWeek.cycleEnd,
    cycleId
  );
  return c.json({ success: true, message: '已跳过本周清账提醒，将于下周自动顺延汇总' });
});
