import { api } from '../apiClient';
import type { DisputeSuggestedItem } from '../types';

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  model: string;
}

export interface ScanResultItem {
  name: string;
  qty: number;
  price: number | string;
}

export interface ScanResult {
  icon?: string;
  title?: string;
  desc?: string;
  amount?: string;
  per?: string;
  date?: string;
  items?: ScanResultItem[];
  category?: string;
  merchant?: string;
  rawTotal?: number;
  color?: string;
  members?: string[];
}

export async function scanReceiptImages(
  images: { base64: string; mediaType: string }[],
  options: {
    receiptType: 'physical' | 'digital';
    members: string[];
    userHint?: string;
  }
): Promise<{ result: ScanResult; usage: TokenUsage | null }> {
  const res = await api.post<{ result: ScanResult; usage: TokenUsage | null }>('/api/scan-receipt', {
    images: images.map((img) => ({ base64: img.base64, media_type: img.mediaType })),
    receipt_type: options.receiptType,
    members: options.members,
    user_hint: options.userHint || '',
  });
  return {
    result: res.result,
    usage: res.usage,
  };
}

export async function generateQuickBill(
  text: string,
  currentDate: string,
  members: string[]
): Promise<{ result: ScanResult; usage: TokenUsage | null }> {
  const res = await api.post<{ result: ScanResult; usage: TokenUsage | null }>('/api/quick-bill', {
    text,
    current_date: currentDate,
    members,
  });
  return {
    result: res.result,
    usage: res.usage,
  };
}

export async function arbitrateDisputeByAI(
  billId: string,
  reason: string
): Promise<{
  suggested_items: DisputeSuggestedItem[];
  reason_analysis: string;
}> {
  const res = await api.post<{
    success: boolean;
    reason_analysis: string;
    suggested_items: DisputeSuggestedItem[];
  }>('/api/dispute-arbitration', {
    bill_id: billId,
    reason,
  });
  return {
    suggested_items: res.suggested_items || [],
    reason_analysis: res.reason_analysis || '',
  };
}

export async function uploadReceiptImage(_userId: string, blob: Blob, ext: string): Promise<string> {
  const formData = new FormData();
  formData.append('file', blob, `receipt.${ext}`);
  const res = await api.post<{ url: string }>('/api/upload/receipt', formData);
  return res.url;
}
