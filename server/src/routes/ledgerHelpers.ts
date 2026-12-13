import { db, DbContext } from '../db/index.js';
import { ADMIN_EMAIL } from './admin.js';

export function roundCents(n: number): number {
  const num = Number(n);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

export function roundQty(n: number): number {
  const num = Number(n);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 1000) / 1000;
}

export function getBusinessTimeZone(): string {
  return process.env.BACKUP_TZ || 'America/Toronto';
}

/**
 * Returns YYYY-MM-DD in business timezone (defaults to America/Toronto)
 * so evening transactions in North America never jump to tomorrow's UTC date.
 */
export function getBusinessDateStr(date = new Date(), timeZone = getBusinessTimeZone()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  return `${map.year}-${map.month}-${map.day}`;
}

/**
 * Compute Monday..Sunday week bounds in business timezone (YYYY-MM-DD).
 */
export function getBusinessWeekBounds(targetDate = new Date(), timeZone = getBusinessTimeZone()) {
  const todayStr = getBusinessDateStr(targetDate, timeZone);
  const [y, m, d] = todayStr.split('-').map(Number);
  const utcNoon = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const dow = utcNoon.getUTCDay(); // 0 = Sun, 1 = Mon ... 6 = Sat
  const diffToMonday = dow === 0 ? -6 : 1 - dow;

  const monday = new Date(utcNoon);
  monday.setUTCDate(utcNoon.getUTCDate() + diffToMonday);

  const sunday = new Date(monday);
  sunday.setUTCDate(monday.getUTCDate() + 6);

  const fmtUtc = (dt: Date) => {
    const yy = dt.getUTCFullYear();
    const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(dt.getUTCDate()).padStart(2, '0');
    return `${yy}-${mm}-${dd}`;
  };

  return {
    cycleStart: fmtUtc(monday),
    cycleEnd: fmtUtc(sunday),
  };
}

export function isSuperAdminSession(c: any): boolean {
  const user = c.get('user');
  return Boolean(
    user &&
      c.get('authKind') === 'session' &&
      String(user.email || '').toLowerCase() === ADMIN_EMAIL.toLowerCase()
  );
}

export function isSuperAdminReadAllowed(c: any): boolean {
  const user = c.get('user');
  return Boolean(user && String(user.email || '').toLowerCase() === ADMIN_EMAIL.toLowerCase());
}

export async function checkBillParticipant(
  billId: string,
  userId: string,
  allowAdminOverride = false,
  ctx: Pick<DbContext, 'queryOne'> = db
): Promise<{ exists: boolean; allowed: boolean; payerId: string | null }> {
  const bill = await ctx.queryOne<{ payer_id: string }>('SELECT payer_id FROM bills WHERE id = ?', billId);
  if (!bill) {
    return { exists: false, allowed: false, payerId: null };
  }
  if (allowAdminOverride || bill.payer_id === userId) {
    return { exists: true, allowed: true, payerId: bill.payer_id };
  }
  const memberRow = await ctx.queryOne<{ user_id: string }>(
    `SELECT bim.user_id
     FROM bill_items bi
     JOIN bill_item_members bim ON bim.item_id = bi.id
     WHERE bi.bill_id = ? AND bim.user_id = ?
     LIMIT 1`,
    billId,
    userId
  );
  return { exists: true, allowed: Boolean(memberRow), payerId: bill.payer_id };
}

export interface MemberSettlementAuditInfo {
  cycle_id: string;
  cycle_start: string;
  cycle_end: string;
  confirmed_at: string;
  confirmed_by: {
    id: string;
    name: string;
    emoji: string;
  };
  proof_image_url: string;
  proof_note: string;
  settled_member_id: string;
}

/**
 * Build map of billId -> Map<settledMemberId, MemberSettlementAuditInfo>
 * from confirmed weekly settlement cycles.
 */
export async function buildConfirmedMemberSettlementsMap(
  billPayerMap: Map<string, string>,
  ctx: Pick<DbContext, 'query'> = db
): Promise<Map<string, Map<string, MemberSettlementAuditInfo>>> {
  const result = new Map<string, Map<string, MemberSettlementAuditInfo>>();
  if (billPayerMap.size === 0) return result;

  const involvedPayers = Array.from(new Set(billPayerMap.values())).filter(Boolean);
  if (involvedPayers.length === 0) return result;

  const ph = involvedPayers.map(() => '?').join(',');
  const confirmedCycles = await ctx.query<any>(
    `SELECT sc.id as cycle_id, sc.user_id, sc.friend_id, sc.cycle_start, sc.cycle_end,
            sc.confirmed_at, sc.confirmed_by, sc.proof_image_url, sc.proof_note, sc.settled_bill_ids,
            u.name as confirmed_by_name, u.emoji as confirmed_by_emoji
     FROM settlement_cycles sc
     LEFT JOIN users u ON u.id = sc.confirmed_by
     WHERE sc.status = 'confirmed'
       AND (sc.user_id IN (${ph}) OR sc.friend_id IN (${ph}))`,
    ...involvedPayers,
    ...involvedPayers
  );

  for (const sc of confirmedCycles) {
    let ids: string[] = [];
    try {
      ids = JSON.parse(sc.settled_bill_ids || '[]');
    } catch {}
    if (!Array.isArray(ids)) continue;

    for (const bid of ids) {
      const payerId = billPayerMap.get(bid);
      if (!payerId) continue;

      let settledMemberId: string | null = null;
      if (payerId === sc.user_id) {
        settledMemberId = sc.friend_id;
      } else if (payerId === sc.friend_id) {
        settledMemberId = sc.user_id;
      }
      if (!settledMemberId) continue;

      const auditInfo: MemberSettlementAuditInfo = {
        cycle_id: sc.cycle_id,
        cycle_start: sc.cycle_start,
        cycle_end: sc.cycle_end,
        confirmed_at: sc.confirmed_at,
        confirmed_by: {
          id: sc.confirmed_by,
          name: sc.confirmed_by_name || '好友',
          emoji: sc.confirmed_by_emoji || '👤',
        },
        proof_image_url: sc.proof_image_url || '',
        proof_note: sc.proof_note || '',
        settled_member_id: settledMemberId,
      };

      if (!result.has(bid)) {
        result.set(bid, new Map());
      }
      result.get(bid)!.set(settledMemberId, auditInfo);
    }
  }

  return result;
}

/**
 * Recompute whether all non-payer members with positive share on a bill have paid
 * (via proof, manual mark, or confirmed weekly settlement), and synchronize bills.settled.
 */
export async function syncBillSettledFlag(
  billId: string,
  ctx: Pick<DbContext, 'query' | 'queryOne' | 'run'> = db
): Promise<boolean> {
  const bill = await ctx.queryOne<{ id: string; payer_id: string; settled: boolean }>(
    'SELECT id, payer_id, settled FROM bills WHERE id = ?',
    billId
  );
  if (!bill) return false;

  const itemRows = await ctx.query<{ item_id: string; price: number; qty: number; user_id: string | null }>(
    `SELECT bi.id as item_id, CAST(bi.price AS DOUBLE) as price, CAST(bi.qty AS DOUBLE) as qty, bim.user_id
     FROM bill_items bi
     LEFT JOIN bill_item_members bim ON bim.item_id = bi.id
     WHERE bi.bill_id = ?`,
    billId
  );

  const itemsMap = new Map<string, { price: number; qty: number; members: string[] }>();
  for (const r of itemRows) {
    if (!itemsMap.has(r.item_id)) {
      itemsMap.set(r.item_id, { price: Number(r.price), qty: Number(r.qty), members: [] });
    }
    if (r.user_id) {
      itemsMap.get(r.item_id)!.members.push(r.user_id);
    }
  }

  const shareMap = new Map<string, number>();
  for (const it of itemsMap.values()) {
    if (it.members.length === 0) continue;
    const per = (it.price * it.qty) / it.members.length;
    for (const uid of it.members) {
      shareMap.set(uid, (shareMap.get(uid) || 0) + per);
    }
  }

  const owingNonPayers = Array.from(shareMap.entries())
    .filter(([uid, share]) => uid !== bill.payer_id && roundCents(share) > 0)
    .map(([uid]) => uid);

  if (owingNonPayers.length === 0) {
    // Pure personal bill (only payer owes) -> keep existing settled flag
    return Boolean(bill.settled);
  }

  const manualRows = await ctx.query<{ member_id: string }>(
    'SELECT member_id FROM manual_payments WHERE bill_id = ? AND settled = true',
    billId
  );
  const proofRows = await ctx.query<{ user_id: string }>(
    'SELECT user_id FROM payment_proofs WHERE bill_id = ?',
    billId
  );
  const cycleMap = await buildConfirmedMemberSettlementsMap(new Map([[billId, bill.payer_id]]), ctx);
  const cycleSettledUsers = cycleMap.get(billId) || new Map();

  const paidSet = new Set<string>([
    ...manualRows.map((r) => r.member_id),
    ...proofRows.map((r) => r.user_id),
    ...Array.from(cycleSettledUsers.keys()),
  ]);

  const allSettled = owingNonPayers.every((uid) => paidSet.has(uid));
  if (Boolean(bill.settled) !== allSettled) {
    await ctx.run('UPDATE bills SET settled = ? WHERE id = ?', allSettled, billId);
  }
  return allSettled;
}
