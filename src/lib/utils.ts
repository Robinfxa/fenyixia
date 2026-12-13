import type { Bill } from './types'

export const CURRENCY_SYMBOL = 'CA$'

/** Round financial amounts to 2 decimal places precisely (penny conservation) */
export function roundCents(n: number): number {
  if (typeof n !== 'number' || isNaN(n) || !Number.isFinite(n)) return 0
  return Math.round((n + Number.EPSILON) * 100) / 100
}

/** Format money as 'CA$ 123' or 'CA$ 123.45', safe against NaN and -0.00 */
export function fmtMoney(n: number): string {
  if (typeof n !== 'number' || isNaN(n) || !Number.isFinite(n)) return `${CURRENCY_SYMBOL} 0`
  const rounded = roundCents(n)
  const normalized = Math.abs(rounded) < 0.00001 ? 0 : rounded
  return `${CURRENCY_SYMBOL} ` + (Number.isInteger(normalized) ? normalized : normalized.toFixed(2))
}

/**
 * Return local calendar date string 'YYYY-MM-DD' without UTC shift
 * (Fixes North America evening transactions jumping to tomorrow's UTC date).
 */
export function getLocalISODate(d: Date = new Date()): string {
  const year = d.getFullYear()
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * ISO date string → Chinese display without timezone shift: '2026-10-12' → '10月12日'
 * (Never passes 'YYYY-MM-DD' into `new Date()`, which parses as UTC 00:00 and shifts -1 day in Americas).
 */
export function fmtISODate(iso: string): string {
  if (!iso) return ''
  const clean = iso.trim().slice(0, 10)
  const parts = clean.split('-')
  if (parts.length === 3) {
    const m = Number(parts[1])
    const d = Number(parts[2])
    if (!isNaN(m) && !isNaN(d) && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${m}月${d}日`
    }
  }
  return iso
}

/**
 * Exact per-member share calculation on a bill (consistent across HomePage, SummaryCards, BillCard, SplitDetail, and Stats).
 */
export function getMemberBillShare(bill: Bill, memberId: string): number {
  if (!bill || !memberId) return 0
  if (bill.items && bill.items.length > 0) {
    let rawShare = 0
    for (const item of bill.items) {
      const mems = item.members || []
      if (mems.length > 0 && mems.some((m) => m.id === memberId)) {
        rawShare += (Number(item.price) * (Number(item.qty) || 1)) / mems.length
      }
    }
    return roundCents(rawShare)
  }
  if (bill.members && bill.members.length > 0 && bill.members.some((m) => m.id === memberId)) {
    return roundCents(bill.total_amount / bill.members.length)
  }
  return 0
}

/**
 * Canonical check whether a non-payer member has settled their share on a bill
 * (covers full-bill settled, payment proof, manual mark, and confirmed weekly settlement cycle).
 */
export function isMemberPaidOnBill(bill: Bill, memberId: string, currentUserId?: string): boolean {
  if (!bill || !memberId) return false
  if (bill.settled || bill.payer_id === memberId) return true
  if (bill._proofUserIds?.has(memberId)) return true
  if (currentUserId && memberId === currentUserId && bill._hasMeProof) return true
  if (bill._manualPaidUserIds?.has(memberId)) return true
  if (bill._memberSettlements && Boolean(bill._memberSettlements[memberId])) return true
  return false
}

export const ICON_COLORS: Record<string, string> = {
  '🧾': 'linear-gradient(135deg,#8E8E93,#636366)',
  '🛒': 'linear-gradient(135deg,#34C759,#28A745)',
  '🍜': 'linear-gradient(135deg,#FF9500,#FF6B00)',
  '⚡': 'linear-gradient(135deg,#FF3B30,#FF2D55)',
  '☕': 'linear-gradient(135deg,#007AFF,#5AC8FA)',
  '🏸': 'linear-gradient(135deg,#AF52DE,#5E5CE6)',
  '🎮': 'linear-gradient(135deg,#FF2D55,#AF52DE)',
  '🚗': 'linear-gradient(135deg,#FF9500,#FF6B00)',
  '🏥': 'linear-gradient(135deg,#FF453A,#FF3B30)',
  '🛍️': 'linear-gradient(135deg,#5AC8FA,#007AFF)',
}

/**
 * Cross-platform clipboard copy with comprehensive mobile fallback
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false

  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch (err) {
      console.warn('navigator.clipboard.writeText failed, falling back to execCommand:', err)
    }
  }

  try {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.style.position = 'fixed'
    textarea.style.top = '0'
    textarea.style.left = '0'
    textarea.style.width = '2em'
    textarea.style.height = '2em'
    textarea.style.padding = '0'
    textarea.style.border = 'none'
    textarea.style.outline = 'none'
    textarea.style.boxShadow = 'none'
    textarea.style.background = 'transparent'
    textarea.style.fontSize = '16px'
    textarea.setAttribute('readonly', '')
    textarea.style.opacity = '0.01'
    textarea.style.pointerEvents = 'none'
    textarea.style.zIndex = '-9999'

    document.body.appendChild(textarea)

    const range = document.createRange()
    range.selectNodeContents(textarea)
    const selection = window.getSelection()
    if (selection) {
      selection.removeAllRanges()
      selection.addRange(range)
    }
    textarea.focus({ preventScroll: true })
    textarea.setSelectionRange(0, 999999)

    const success = document.execCommand('copy')
    if (selection) {
      selection.removeAllRanges()
    }
    document.body.removeChild(textarea)

    if (success) {
      return true
    }
  } catch (err) {
    console.error('execCommand copy failed:', err)
  }

  try {
    if (typeof window !== 'undefined' && typeof window.prompt === 'function') {
      window.prompt('请长按复制下方内容：', text)
      return true
    }
  } catch {}

  return false
}
