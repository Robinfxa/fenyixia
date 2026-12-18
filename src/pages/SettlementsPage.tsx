import { useState, useEffect, useRef, useCallback } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import { useBills } from '../hooks/useBills';
import { useSettlements } from '../hooks/useSettlements';
import {
  fetchSettlementPreview,
  fetchSettlementCycleBills,
  uploadProofImage,
  SettlementPreviewData,
  SettlementPreviewBill,
  SettlementCycle,
  SettlementCycleBillsResponse,
} from '../lib/api/settlements';
import { useToast } from '../contexts/ToastContext';
import { fmtMoney, fmtISODate } from '../lib/utils';
import { resolveUploadUrl } from '../lib/apiClient';
import { prepareUploadImage } from '../lib/imageCompress';
import { getImageAcceptAttr } from '../lib/mobileCompat';
import BottomNav from '../components/Layout/BottomNav';
import BottomSheet from '../components/shared/BottomSheet';
import ImageViewer from '../components/shared/ImageViewer';
import SplitDetail from '../components/SplitDetail/SplitDetail';
import type { Bill } from '../lib/types';

export default function SettlementsPage({ onAddClick }: { onAddClick?: () => void }) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const cycleIdParam = searchParams.get('cycleId');
  const handledCycleIdRef = useRef<string | null>(null);
  const { user } = useAuth();
  const { bills, reload: reloadBills } = useBills();
  const { showToast } = useToast();
  const { cycles, currentWeek, loading, refresh, confirmCycle, skipCycle } = useSettlements();

  // Selected cycle for previewing breakdown
  const [selectedCycle, setSelectedCycle] = useState<SettlementCycle | null>(null);
  const [previewData, setPreviewData] = useState<SettlementPreviewData | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  // Archive detail state for inspecting settled cycle bills
  const [archiveCycle, setArchiveCycle] = useState<SettlementCycle | null>(null);
  const [archiveData, setArchiveData] = useState<SettlementCycleBillsResponse | null>(null);
  const [archiveLoading, setArchiveLoading] = useState(false);

  // Selected bill to view via SplitDetail (reusing original animated card, dispute, etc.)
  const [activeBillDetail, setActiveBillDetail] = useState<Bill | null>(null);

  // Proof submission sheet state
  const [cycleToConfirm, setCycleToConfirm] = useState<SettlementCycle | null>(null);
  const [proofFile, setProofFile] = useState<File | null>(null);
  const [proofPreviewUrl, setProofPreviewUrl] = useState<string | null>(null);
  const [proofNote, setProofNote] = useState<string>('');
  const [isPreparingProof, setIsPreparingProof] = useState<boolean>(false);
  const [isSubmittingProof, setIsSubmittingProof] = useState<boolean>(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Modal to inspect full-size proof image
  const [viewProofUrl, setViewProofUrl] = useState<string | null>(null);

  const pendingCycles = cycles.filter((c) => c.status === 'pending' || c.status === 'overdue');
  const confirmedCycles = cycles.filter((c) => c.status === 'confirmed');

  // Handle opening preview details
  const handleOpenPreview = async (cycle: SettlementCycle) => {
    setSelectedCycle(cycle);
    setPreviewLoading(true);
    setPreviewData(null);
    try {
      const data = await fetchSettlementPreview(cycle.other_user.id);
      setPreviewData(data);
    } catch (e: any) {
      showToast(e.message || '加载明细失败');
    } finally {
      setPreviewLoading(false);
    }
  };

  // Click on a bill in preview to open original SplitDetail
  const handleSelectBillInPreview = (previewBill: SettlementPreviewBill) => {
    const fullBill = bills.find((b) => b.id === previewBill.id);
    if (fullBill) {
      setActiveBillDetail(fullBill);
    } else {
      // Create a compatible fallback Bill object
      const fallback: Bill = {
        id: previewBill.id,
        title: previewBill.title,
        icon: previewBill.icon || '🧾',
        description: previewBill.description || '',
        total_amount: previewBill.total_amount,
        date: previewBill.date,
        payer_id: previewBill.payer_id,
        payer_name: '好友',
        payer_emoji: '👤',
        payer_email: '',
        settled: false,
        color: previewBill.color || '#4F46E5',
        members: [],
        items: [],
        per_amount: previewBill.pending_amount || previewBill.my_share,
        my_share: previewBill.my_share,
      };
      setActiveBillDetail(fallback);
    }
  };

  // Handle opening archive details for confirmed cycle
  const handleOpenArchive = async (cycle: SettlementCycle) => {
    setArchiveCycle(cycle);
    setArchiveLoading(true);
    setArchiveData(null);
    try {
      const data = await fetchSettlementCycleBills(cycle.id);
      setArchiveData(data);
    } catch (e: any) {
      showToast(e.message || '加载已结清账单明细失败');
    } finally {
      setArchiveLoading(false);
    }
  };

  // Handle closing archive details & clean URL param
  const handleCloseArchive = () => {
    setArchiveCycle(null);
    setArchiveData(null);
    if (searchParams.has('cycleId')) {
      searchParams.delete('cycleId');
      setSearchParams(searchParams, { replace: true });
    }
  };

  // Auto-open archive sheet when cycleId is specified in URL query params
  useEffect(() => {
    if (!cycleIdParam || loading || cycles.length === 0) return;
    if (handledCycleIdRef.current === cycleIdParam) return;

    const targetCycle = cycles.find((c) => c.id === cycleIdParam);
    if (targetCycle) {
      handledCycleIdRef.current = cycleIdParam;
      handleOpenArchive(targetCycle);
    }
  }, [cycleIdParam, cycles, loading]);

  // Select a bill from archive bills list to inspect via SplitDetail
  const handleSelectArchiveBill = (archiveBill: any) => {
    const fullBill = bills.find((b) => b.id === archiveBill.id);
    const cycleAudit = archiveData ? {
      cycle_id: archiveData.cycle.id,
      cycle_start: archiveData.cycle.cycle_start,
      cycle_end: archiveData.cycle.cycle_end,
      confirmed_at: archiveData.cycle.confirmed_at || '',
      confirmed_by: archiveData.cycle.confirmed_by || { id: '', name: '好友', emoji: '👤' },
      proof_image_url: archiveData.cycle.proof_image_url || undefined,
      proof_note: archiveData.cycle.proof_note || undefined,
    } : null;

    if (fullBill) {
      setActiveBillDetail({
        ...fullBill,
        _settlement: fullBill._settlement || cycleAudit,
      });
    } else {
      const fallback: Bill = {
        id: archiveBill.id,
        title: archiveBill.title,
        icon: archiveBill.icon || '🧾',
        description: archiveBill.description || '',
        total_amount: archiveBill.total_amount,
        date: archiveBill.date,
        payer_id: archiveBill.payer_id,
        payer_name: archiveBill.payer_name || '好友',
        payer_emoji: archiveBill.payer_emoji || '👤',
        payer_email: '',
        settled: true,
        color: archiveBill.color || '#4F46E5',
        members: [],
        items: [],
        per_amount: archiveBill.total_amount,
        my_share: archiveBill.total_amount,
        _settlement: cycleAudit,
      };
      setActiveBillDetail(fallback);
    }
  };

  // Open Proof Upload Sheet
  const handleOpenConfirmSheet = (cycle: SettlementCycle) => {
    if (proofPreviewUrl && proofPreviewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(proofPreviewUrl);
    }
    setCycleToConfirm(cycle);
    setProofFile(null);
    setProofPreviewUrl(null);
    setProofNote('');
  };

  const processSelectedProof = useCallback(async (rawFile: File, toastMsg?: string) => {
    setIsPreparingProof(true);
    try {
      const prepared = await prepareUploadImage(rawFile, { maxDimension: 1600, quality: 0.84 });
      setProofFile(prepared.file);
      setProofPreviewUrl((prev) => {
        if (prev && prev.startsWith('blob:')) URL.revokeObjectURL(prev);
        return prepared.previewUrl;
      });
      if (toastMsg) showToast(toastMsg);
    } catch (err: any) {
      showToast(err?.message || '处理图片失败，请换一张图片重试');
    } finally {
      setIsPreparingProof(false);
    }
  }, [showToast]);

  // Handle clipboard paste for screenshots (Ctrl+V / Cmd+V)
  useEffect(() => {
    if (!cycleToConfirm) return;

    const handlePaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item && item.type.indexOf('image') !== -1) {
          const file = item.getAsFile();
          if (file) {
            void processSelectedProof(file, '已从剪贴板粘贴截图！');
            break;
          }
        }
      }
    };

    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [cycleToConfirm, processSelectedProof]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) {
      void processSelectedProof(file);
    }
  };

  // Confirm settlement with uploaded proof (or direct mutual-offset when net_amount === 0)
  const handleSubmitConfirmWithProof = async () => {
    if (!cycleToConfirm) return;
    const isZeroNet = Math.abs(cycleToConfirm.net_amount || 0) < 0.01;
    if (!isZeroNet && !proofFile) {
      showToast('请先选择或粘贴付款凭证截图');
      return;
    }

    setIsSubmittingProof(true);
    try {
      let uploadedUrl = '';
      if (proofFile) {
        const uploadRes = await uploadProofImage(proofFile);
        if (!uploadRes.url) {
          throw new Error('凭证图片上传失败');
        }
        uploadedUrl = uploadRes.url;
      }

      const finalNote = proofNote.trim() || (isZeroNet && !uploadedUrl ? '双方代付互抵两清' : '');
      const confirmRes = await confirmCycle(cycleToConfirm.id, uploadedUrl, finalNote);
      showToast(`清账成功！已结清 ${confirmRes.cleared_bills_count} 笔账单`);

      if (proofPreviewUrl && proofPreviewUrl.startsWith('blob:')) {
        URL.revokeObjectURL(proofPreviewUrl);
      }
      setProofPreviewUrl(null);
      setProofFile(null);
      setCycleToConfirm(null);
      setSelectedCycle(null);
      await refresh();
      await reloadBills();
    } catch (e: any) {
      showToast(e.message || '清账失败，请重试');
    } finally {
      setIsSubmittingProof(false);
    }
  };

  const handleSkip = async (cycle: SettlementCycle) => {
    if (!window.confirm(`确定跳过本周与 ${cycle.other_user.name} 的清账吗？账单将保留在各自账户中。`)) {
      return;
    }
    try {
      await skipCycle(cycle.id);
      showToast('已跳过本周清账');
      if (selectedCycle?.id === cycle.id) {
        setSelectedCycle(null);
      }
    } catch (e: any) {
      showToast(e.message || '操作失败');
    }
  };

  return (
    <div className="app" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 16px) + 70px)' }}>
      {/* Header */}
      <div className="header">
        <div className="nav-row">
          <button
            type="button"
            className="nav-back-btn"
            onClick={() => navigate('/')}
          >
            ‹ 我的账单
          </button>
          <div className="h-title" style={{ flex: 1, textAlign: 'center' }}>
            每周清账
          </div>
          <button
            onClick={() => refresh()}
            style={{
              background: 'none',
              border: 'none',
              color: 'var(--blue)',
              fontSize: 14,
              cursor: 'pointer',
              fontFamily: 'inherit',
              padding: '4px 0',
            }}
          >
            刷新
          </button>
        </div>
      </div>

      <div style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 14 }}>
        {/* Banner */}
        <div
          style={{
            background: 'linear-gradient(135deg, rgba(10,132,255,0.12), rgba(99,102,241,0.08))',
            borderRadius: 16,
            padding: '14px 16px',
            border: '1px solid rgba(10,132,255,0.2)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--label)', display: 'flex', alignItems: 'center', gap: 6 }}>
              <span>🗓️</span>
              <span>本周清账周期</span>
            </div>
            {currentWeek && (
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  color: 'var(--blue)',
                  background: 'rgba(10,132,255,0.12)',
                  padding: '2px 8px',
                  borderRadius: 8,
                }}
              >
                {currentWeek.cycleStart} ~ {currentWeek.cycleEnd}
              </span>
            )}
          </div>
          <div style={{ fontSize: 12, color: 'var(--label2)', lineHeight: 1.5 }}>
            双方互见应收与应付款项。结清须上传付款凭证截图，账目两清更放心。
          </div>
        </div>

        {/* Section: Pending & Overdue */}
        <div>
          <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--label2)', marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
            <span>待清账清单</span>
            <span
              style={{
                fontSize: 11,
                background: pendingCycles.length > 0 ? 'var(--orange)' : 'var(--bg3)',
                color: pendingCycles.length > 0 ? '#fff' : 'var(--label3)',
                padding: '1px 7px',
                borderRadius: 10,
                fontWeight: 700,
              }}
            >
              {pendingCycles.length}
            </span>
          </div>

          {loading && cycles.length === 0 ? (
            <div style={{ padding: '30px 0', textAlign: 'center', color: 'var(--label3)', fontSize: 13 }}>
              正在核算往来账目...
            </div>
          ) : pendingCycles.length === 0 ? (
            <div
              style={{
                background: 'var(--bg2)',
                borderRadius: 14,
                padding: '28px 16px',
                textAlign: 'center',
                color: 'var(--label2)',
                border: '1px solid var(--sep)',
              }}
            >
              <div style={{ fontSize: 32, marginBottom: 8 }}>🎉</div>
              <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--label)' }}>本周账目两清</div>
              <div style={{ fontSize: 12, color: 'var(--label3)', marginTop: 4 }}>
                你与所有好友目前均无未清欠款
              </div>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {pendingCycles.map((cycle) => {
                const isOverdue = cycle.status === 'overdue';
                const isOwedToMe = cycle.net_amount > 0;
                const iOweThem = cycle.net_amount < 0;

                return (
                  <div
                    key={cycle.id}
                    style={{
                      background: 'var(--bg2)',
                      borderRadius: 16,
                      padding: '14px 16px',
                      border: isOverdue ? '1px solid rgba(255, 69, 58, 0.35)' : '1px solid var(--sep)',
                      boxShadow: isOverdue ? '0 2px 10px rgba(255, 69, 58, 0.06)' : 'none',
                    }}
                  >
                    {/* Top Row: User + Badge */}
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <div
                          style={{
                            width: 38,
                            height: 38,
                            borderRadius: '50%',
                            background: cycle.other_user.color || 'var(--bg3)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            fontSize: 18,
                          }}
                        >
                          {cycle.other_user.emoji || '👤'}
                        </div>
                        <div>
                          <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--label)' }}>
                            {cycle.other_user.name}
                          </div>
                          <div style={{ fontSize: 11, color: 'var(--label3)', marginTop: 2 }}>
                            {cycle.bill_count} 笔共同账单
                          </div>
                        </div>
                      </div>

                      {/* Status Tag */}
                      {isOverdue ? (
                        <span
                          style={{
                            fontSize: 11,
                            fontWeight: 700,
                            color: '#fff',
                            background: 'linear-gradient(135deg, #FF3B30, #FF9500)',
                            padding: '3px 8px',
                            borderRadius: 8,
                            display: 'flex',
                            alignItems: 'center',
                            gap: 3,
                          }}
                        >
                          <span>⚠️</span>
                          <span>逾期顺延</span>
                        </span>
                      ) : (
                        <span
                          style={{
                            fontSize: 11,
                            fontWeight: 600,
                            color: 'var(--blue)',
                            background: 'rgba(10,132,255,0.12)',
                            padding: '3px 8px',
                            borderRadius: 8,
                          }}
                        >
                          本周待清
                        </span>
                      )}
                    </div>

                    {/* Middle: Net Amount & Direction */}
                    <div
                      style={{
                        margin: '12px 0',
                        padding: '10px 12px',
                        background: 'var(--bg3)',
                        borderRadius: 12,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                      }}
                    >
                      <div>
                        <div style={{ fontSize: 11, color: 'var(--label3)' }}>
                          {isOwedToMe
                            ? `👦 ${cycle.other_user.name} 需付给你`
                            : iOweThem
                            ? `🙋 你需付给 ${cycle.other_user.name}`
                            : '净额已两清'}
                        </div>
                        <div
                          style={{
                            fontSize: 18,
                            fontWeight: 700,
                            fontVariantNumeric: 'tabular-nums',
                            color: isOwedToMe ? 'var(--green)' : iOweThem ? 'var(--orange)' : 'var(--label2)',
                            marginTop: 2,
                          }}
                        >
                          {isOwedToMe
                            ? `+${fmtMoney(cycle.net_amount)}`
                            : iOweThem
                            ? `-${fmtMoney(Math.abs(cycle.net_amount))}`
                            : 'CA$ 0'}
                        </div>
                      </div>

                      <button
                        onClick={() => handleOpenPreview(cycle)}
                        style={{
                          background: 'none',
                          border: 'none',
                          color: 'var(--blue)',
                          fontSize: 13,
                          fontWeight: 600,
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: 2,
                          padding: '6px 8px',
                        }}
                      >
                        <span>明细</span>
                        <span style={{ fontSize: 14 }}>›</span>
                      </button>
                    </div>

                    {/* Action Buttons */}
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button
                        onClick={() => handleOpenConfirmSheet(cycle)}
                        style={{
                          flex: 1,
                          padding: '10px 0',
                          borderRadius: 12,
                          border: 'none',
                          background: 'var(--blue)',
                          color: '#fff',
                          fontSize: 14,
                          fontWeight: 600,
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: 6,
                        }}
                      >
                        <span>{Math.abs(cycle.net_amount) < 0.01 ? '⚖️ 互抵免凭证结清' : '📸 上传凭证结清'}</span>
                      </button>

                      <button
                        onClick={() => handleSkip(cycle)}
                        style={{
                          padding: '10px 14px',
                          borderRadius: 12,
                          border: '1px solid var(--sep)',
                          background: 'none',
                          color: 'var(--label3)',
                          fontSize: 13,
                          cursor: 'pointer',
                        }}
                      >
                        跳过
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Section: Confirmed History */}
        {confirmedCycles.length > 0 && (
          <div style={{ marginTop: 8 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--label2)', marginBottom: 8, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span>已结清记录 (可追溯细分账单与凭证)</span>
              <span style={{ fontSize: 11, color: 'var(--label3)' }}>点击查看细单</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {confirmedCycles.map((c) => (
                <div
                  key={c.id}
                  onClick={() => handleOpenArchive(c)}
                  style={{
                    background: 'var(--bg2)',
                    borderRadius: 14,
                    padding: '12px 14px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    border: '1px solid var(--sep)',
                    cursor: 'pointer',
                    transition: 'all 0.15s ease',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <div
                      style={{
                        width: 36,
                        height: 36,
                        borderRadius: '50%',
                        background: c.other_user.color || 'var(--bg3)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: 18,
                        flexShrink: 0,
                      }}
                    >
                      {c.other_user.emoji || '👤'}
                    </div>
                    <div>
                      <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--label)', display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span>{c.other_user.name}</span>
                        <span
                          style={{
                            fontSize: 10,
                            color: 'var(--green)',
                            background: 'rgba(48, 209, 88, 0.12)',
                            padding: '1px 6px',
                            borderRadius: 6,
                            fontWeight: 700,
                          }}
                        >
                          ✓ 已结清
                        </span>
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--label3)', marginTop: 2 }}>
                        {c.cycle_start} ~ {c.cycle_end}
                        {c.proof_note ? ` · ${c.proof_note}` : ''}
                      </div>
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    {c.proof_image_url && (
                      <div
                        onClick={(e) => {
                          e.stopPropagation();
                          setViewProofUrl(c.proof_image_url || null);
                        }}
                        title="点击跳出小窗口查看凭证"
                        style={{
                          position: 'relative',
                          width: 44,
                          height: 44,
                          borderRadius: 8,
                          overflow: 'hidden',
                          border: '1px solid var(--sep)',
                          background: 'var(--bg3)',
                          cursor: 'pointer',
                          flexShrink: 0,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <img
                          src={resolveUploadUrl(c.proof_image_url)}
                          alt="凭证缩略图"
                          style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                        />
                        <div
                          style={{
                            position: 'absolute',
                            bottom: 1,
                            right: 1,
                            background: 'rgba(0,0,0,0.65)',
                            color: '#fff',
                            borderRadius: 3,
                            padding: '1px 3px',
                            fontSize: 8,
                            lineHeight: 1,
                          }}
                        >
                          🔍
                        </div>
                      </div>
                    )}
                    <span style={{ fontSize: 12, color: 'var(--blue)', fontWeight: 600, display: 'flex', alignItems: 'center' }}>
                      明细 ›
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* ── 1. Settlement Detail Sheet (Lists bills with dispute badge & clickable SplitDetail) ── */}
      {Boolean(selectedCycle) && (
        <BottomSheet
          onClose={() => setSelectedCycle(null)}
          title={selectedCycle ? `与 ${selectedCycle.other_user.name} 的清账明细` : '清账明细'}
        >
          <div style={{ padding: '0 16px 24px', display: 'flex', flexDirection: 'column', gap: 14 }}>
            {previewLoading ? (
              <div style={{ padding: '40px 0', textAlign: 'center', color: 'var(--label3)', fontSize: 13 }}>
                加载明细中...
              </div>
            ) : previewData ? (
              <>
                {/* Summary Pill Bar */}
                <div
                  style={{
                    background: 'var(--bg3)',
                    borderRadius: 14,
                    padding: '12px 14px',
                    display: 'flex',
                    justifyContent: 'space-around',
                    textAlign: 'center',
                  }}
                >
                  <div>
                    <div style={{ fontSize: 11, color: 'var(--label3)' }}>Ta 需付我</div>
                    <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--green)', marginTop: 2 }}>
                      {fmtMoney(previewData.they_owe_me)}
                    </div>
                  </div>
                  <div style={{ width: 1, background: 'var(--sep)' }} />
                  <div>
                    <div style={{ fontSize: 11, color: 'var(--label3)' }}>我需付 Ta</div>
                    <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--orange)', marginTop: 2 }}>
                      {fmtMoney(previewData.i_owe_them)}
                    </div>
                  </div>
                  <div style={{ width: 1, background: 'var(--sep)' }} />
                  <div>
                    <div style={{ fontSize: 11, color: 'var(--label3)' }}>轧差应结</div>
                    <div
                      style={{
                        fontSize: 15,
                        fontWeight: 700,
                        color: previewData.net_amount >= 0 ? 'var(--green)' : 'var(--orange)',
                        marginTop: 2,
                      }}
                    >
                      {previewData.net_amount >= 0
                        ? `+${fmtMoney(previewData.net_amount)}`
                        : `-${fmtMoney(Math.abs(previewData.net_amount))}`}
                    </div>
                  </div>
                </div>

                {/* Bills Header */}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--label2)' }}>
                    包含共同账单 ({previewData.bills.length} 笔 · 点击可直接展开卡片与发起异议/质疑)
                  </div>
                </div>

                {/* Reusable Animated Bills List */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: '42vh', overflowY: 'auto' }}>
                  {previewData.bills.map((b) => (
                    <div
                      key={b.id}
                      onClick={() => handleSelectBillInPreview(b)}
                      style={{
                        background: 'var(--bg2)',
                        borderRadius: 14,
                        padding: '12px 14px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        border: b.has_dispute ? '1px solid #AF52DE' : '1px solid var(--sep)',
                        cursor: 'pointer',
                        transition: 'transform 0.15s ease',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <div
                          style={{
                            width: 36,
                            height: 36,
                            borderRadius: 10,
                            background: b.color ? `${b.color}22` : 'var(--bg3)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            fontSize: 20,
                          }}
                        >
                          {b.icon || '🧾'}
                        </div>
                        <div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--label)' }}>
                              {b.title}
                            </span>
                            {b.has_dispute && (
                              <span
                                style={{
                                  fontSize: 10,
                                  fontWeight: 700,
                                  color: '#fff',
                                  background: '#AF52DE',
                                  padding: '1px 5px',
                                  borderRadius: 4,
                                }}
                              >
                                ⚖️ 质疑中
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: 11, color: 'var(--label3)', marginTop: 2 }}>
                            {fmtISODate(b.date)} · 总额 {fmtMoney(b.total_amount)}
                          </div>
                        </div>
                      </div>

                      <div style={{ textAlign: 'right' }}>
                        <div
                          style={{
                            fontSize: 14,
                            fontWeight: 700,
                            color: b.i_am_payer ? 'var(--green)' : 'var(--orange)',
                            fontVariantNumeric: 'tabular-nums',
                          }}
                        >
                          {b.i_am_payer ? `+${fmtMoney(b.pending_amount)}` : `-${fmtMoney(b.pending_amount)}`}
                        </div>
                        <div style={{ fontSize: 10, color: 'var(--label3)', marginTop: 1 }}>
                          {b.i_am_payer ? '对方待付' : '你待付'} · 详情 ›
                        </div>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Settle Action */}
                {selectedCycle && (
                  <button
                    onClick={() => handleOpenConfirmSheet(selectedCycle)}
                    style={{
                      width: '100%',
                      padding: '12px 0',
                      borderRadius: 14,
                      border: 'none',
                      background: 'var(--blue)',
                      color: '#fff',
                      fontSize: 15,
                      fontWeight: 600,
                      cursor: 'pointer',
                      marginTop: 6,
                    }}
                  >
                    {Math.abs(selectedCycle.net_amount) < 0.01 ? '⚖️ 互抵免凭证结清全部共同账目' : '📸 上传凭证并结清全部共同账目'}
                  </button>
                )}
              </>
            ) : null}
          </div>
        </BottomSheet>
      )}

      {/* ── 2. Proof Upload & Confirmation Sheet ── */}
      {Boolean(cycleToConfirm) && (
        <BottomSheet
          onClose={() => setCycleToConfirm(null)}
          title={`上传与 ${cycleToConfirm?.other_user.name} 的结清凭证`}
        >
          <div style={{ padding: '0 16px 24px', display: 'flex', flexDirection: 'column', gap: 14 }}>
            {/* Amount Hint */}
            <div
              style={{
                background: 'var(--bg3)',
                borderRadius: 14,
                padding: '12px 14px',
                textAlign: 'center',
              }}
            >
              <div style={{ fontSize: 12, color: 'var(--label3)' }}>
                {cycleToConfirm && Math.abs(cycleToConfirm.net_amount) < 0.01
                  ? `与 ${cycleToConfirm.other_user.name} 双向代付完全互抵`
                  : cycleToConfirm && cycleToConfirm.net_amount < 0
                  ? `向 ${cycleToConfirm.other_user.name} 转账金额`
                  : `收到来自 ${cycleToConfirm?.other_user.name} 的转账`}
              </div>
              <div
                style={{
                  fontSize: 22,
                  fontWeight: 800,
                  color: cycleToConfirm && cycleToConfirm.net_amount >= 0 ? 'var(--green)' : 'var(--orange)',
                  marginTop: 4,
                }}
              >
                {fmtMoney(Math.abs(cycleToConfirm?.net_amount || 0))}
              </div>
              <div style={{ fontSize: 11, color: 'var(--label2)', marginTop: 4 }}>
                {cycleToConfirm && Math.abs(cycleToConfirm.net_amount) < 0.01
                  ? '净额为 0，无需上传转账截图即可直接确认结清（也可附可选凭证）'
                  : '结清后双方均可查阅凭证图片，关联账单将同步更新为已结清'}
              </div>
            </div>

            {/* Upload Area */}
            <input
              id="settlement-proof-file-input"
              type="file"
              ref={fileInputRef}
              accept={getImageAcceptAttr()}
              disabled={isPreparingProof || isSubmittingProof}
              className="sr-only-file-input"
              onChange={handleFileChange}
            />

            {proofPreviewUrl ? (
              <div
                style={{ position: 'relative', borderRadius: 14, overflow: 'hidden', border: '1px solid var(--sep)', cursor: 'pointer' }}
                onClick={() => setViewProofUrl(proofPreviewUrl)}
              >
                <img
                  src={proofPreviewUrl}
                  alt="凭证预览"
                  style={{ width: '100%', maxHeight: 220, objectFit: 'contain', background: '#000', display: 'block' }}
                />
                <div
                  style={{
                    position: 'absolute',
                    top: 10,
                    left: 10,
                    background: 'rgba(0,0,0,0.65)',
                    color: '#fff',
                    borderRadius: 6,
                    padding: '4px 8px',
                    fontSize: 11,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 4,
                  }}
                >
                  🔍 点击弹出小窗口
                </div>
                <label
                  htmlFor="settlement-proof-file-input"
                  onClick={(e) => e.stopPropagation()}
                  style={{
                    position: 'absolute',
                    bottom: 10,
                    right: 10,
                    background: 'rgba(0,0,0,0.68)',
                    color: '#fff',
                    border: 'none',
                    borderRadius: 8,
                    padding: '8px 12px',
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: isPreparingProof || isSubmittingProof ? 'not-allowed' : 'pointer',
                    opacity: isPreparingProof || isSubmittingProof ? 0.65 : 1,
                    pointerEvents: isPreparingProof || isSubmittingProof ? 'none' : 'auto',
                  }}
                >
                  {isPreparingProof ? '压缩中...' : '更换图片'}
                </label>
              </div>
            ) : (
              <label
                htmlFor="settlement-proof-file-input"
                style={{
                  display: 'block',
                  border: '2px dashed var(--sep)',
                  borderRadius: 14,
                  padding: '28px 16px',
                  textAlign: 'center',
                  background: 'var(--bg2)',
                  cursor: isPreparingProof || isSubmittingProof ? 'not-allowed' : 'pointer',
                  opacity: isPreparingProof || isSubmittingProof ? 0.7 : 1,
                  pointerEvents: isPreparingProof || isSubmittingProof ? 'none' : 'auto',
                }}
              >
                <div style={{ fontSize: 32, marginBottom: 8 }}>{isPreparingProof ? '⏳' : '📸'}</div>
                <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--label)' }}>
                  {isPreparingProof
                    ? '正在压缩优化图片，请稍候...'
                    : cycleToConfirm && Math.abs(cycleToConfirm.net_amount) < 0.01
                    ? '可选：点击附带对账截图，或直接下方确认互抵结清'
                    : '点击选择付款截图 / 拍照，或按 Ctrl+V 粘贴'}
                </div>
                <div style={{ fontSize: 11, color: 'var(--label3)', marginTop: 4 }}>
                  支持 Interac e-Transfer、微信、支付宝等凭证，自动压缩适配手机高清原图
                </div>
              </label>
            )}

            {/* Optional Note */}
            <div>
              <div style={{ fontSize: 12, color: 'var(--label3)', marginBottom: 6 }}>
                转账备注 / 交易说明 (选填)
              </div>
              <input
                type="text"
                placeholder="例如：e-Transfer / 微信转账 / 现金结清"
                value={proofNote}
                onChange={(e) => setProofNote(e.target.value)}
                style={{
                  width: '100%',
                  height: 40,
                  borderRadius: 10,
                  border: '1px solid var(--sep)',
                  background: 'var(--bg2)',
                  color: 'var(--label)',
                  padding: '0 12px',
                  fontSize: 13,
                  outline: 'none',
                  fontFamily: 'inherit',
                  boxSizing: 'border-box',
                }}
              />
            </div>

            {/* Submit Button */}
            {(() => {
              const canSubmit = !isPreparingProof && Boolean(proofFile || (cycleToConfirm && Math.abs(cycleToConfirm.net_amount) < 0.01));
              return (
                <button
                  disabled={!canSubmit || isSubmittingProof}
                  onClick={handleSubmitConfirmWithProof}
                  style={{
                    width: '100%',
                    padding: '13px 0',
                    borderRadius: 14,
                    border: 'none',
                    background: canSubmit ? 'var(--blue)' : 'var(--bg3)',
                    color: canSubmit ? '#fff' : 'var(--label3)',
                    fontSize: 15,
                    fontWeight: 600,
                    cursor: canSubmit && !isSubmittingProof ? 'pointer' : 'not-allowed',
                    opacity: isSubmittingProof || isPreparingProof ? 0.7 : 1,
                  }}
                >
                  {isPreparingProof
                    ? '正在压缩优化图片...'
                    : isSubmittingProof
                    ? '正在确认结清...'
                    : proofFile
                    ? '确认结清并保存凭证'
                    : canSubmit
                    ? '⚖️ 确认双方互抵结清'
                    : '请先上传付款凭证截图'}
                </button>
              );
            })()}
          </div>
        </BottomSheet>
      )}

      {/* ── 2.5. Settled Archive Bills Sheet (Traceability breakdown) ── */}
      {Boolean(archiveCycle) && (
        <BottomSheet
          onClose={handleCloseArchive}
          title={archiveCycle ? `已结清归档档案 · ${archiveCycle.other_user.name}` : '已结清明细'}
        >
          <div style={{ padding: '0 16px 24px', display: 'flex', flexDirection: 'column', gap: 14 }}>
            {archiveLoading ? (
              <div style={{ padding: '40px 0', textAlign: 'center', color: 'var(--label3)', fontSize: 13 }}>
                正在调取周结清档案与细分账单...
              </div>
            ) : archiveData ? (
              <>
                {/* 1. Historical Settlement Snapshot Card (双方代付与抵消历史切片) */}
                {archiveData.snapshot && (
                  <div
                    style={{
                      background: 'var(--bg2)',
                      border: '1px solid var(--sep)',
                      borderRadius: 16,
                      padding: '14px 16px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 12,
                      boxShadow: '0 4px 16px rgba(0,0,0,0.03)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--label)', display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span>📊</span> 双方代付与抵消明细 (历史切片)
                      </div>
                      <span
                        style={{
                          fontSize: 10,
                          color: 'var(--blue)',
                          background: 'rgba(10, 132, 255, 0.1)',
                          padding: '2px 7px',
                          borderRadius: 6,
                          fontWeight: 700,
                        }}
                      >
                        已抵消对账
                      </span>
                    </div>

                    {/* Both sides advance breakdown */}
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: '1fr 1fr',
                        gap: 10,
                        background: 'var(--bg3)',
                        padding: '12px',
                        borderRadius: 12,
                      }}
                    >
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                        <div style={{ fontSize: 11, color: 'var(--label2)' }}>
                          👤 我代付 (对方应付)
                        </div>
                        <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--label)', fontVariantNumeric: 'tabular-nums' }}>
                          {fmtMoney(archiveData.snapshot.user_a_paid_for_b)}
                        </div>
                      </div>

                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                        <div style={{ fontSize: 11, color: 'var(--label2)' }}>
                          👤 {archiveData.snapshot.user_b.name} 代付 (我应付)
                        </div>
                        <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--label)', fontVariantNumeric: 'tabular-nums' }}>
                          {fmtMoney(archiveData.snapshot.user_b_paid_for_a)}
                        </div>
                      </div>
                    </div>

                    {/* Net result banner */}
                    <div
                      style={{
                        padding: '12px 14px',
                        borderRadius: 12,
                        background:
                          archiveData.snapshot.net_amount === 0
                            ? 'rgba(142, 142, 147, 0.12)'
                            : archiveData.snapshot.debtor_id === user?.id
                            ? 'rgba(255, 149, 0, 0.12)'
                            : 'rgba(48, 209, 88, 0.12)',
                        border: `1px solid ${
                          archiveData.snapshot.net_amount === 0
                            ? 'var(--sep)'
                            : archiveData.snapshot.debtor_id === user?.id
                            ? 'rgba(255, 149, 0, 0.3)'
                            : 'rgba(48, 209, 88, 0.3)'
                        }`,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                      }}
                    >
                      <div>
                        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--label2)', marginBottom: 2 }}>
                          双方互相抵消后最终应付：
                        </div>
                        <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--label)' }}>
                          {archiveData.snapshot.net_amount === 0 ? (
                            '⚖️ 双方代付完全抵消，互不欠款'
                          ) : archiveData.snapshot.debtor_id === user?.id ? (
                            <>
                              我 向 <strong>{archiveData.snapshot.creditor_name}</strong> 支付
                            </>
                          ) : (
                            <>
                              <strong>{archiveData.snapshot.debtor_name}</strong> 向 我 支付
                            </>
                          )}
                        </div>
                      </div>
                      <div
                        style={{
                          fontSize: 18,
                          fontWeight: 800,
                          color:
                            archiveData.snapshot.net_amount === 0
                              ? 'var(--label2)'
                              : archiveData.snapshot.debtor_id === user?.id
                              ? 'var(--orange)'
                              : 'var(--green)',
                          fontVariantNumeric: 'tabular-nums',
                        }}
                      >
                        {fmtMoney(archiveData.snapshot.net_amount)}
                      </div>
                    </div>
                  </div>
                )}

                {/* 2. Audit summary & Proof card */}
                <div
                  style={{
                    background: 'linear-gradient(135deg, rgba(48,209,88,0.08), rgba(10,132,255,0.06))',
                    border: '1px solid rgba(48,209,88,0.22)',
                    borderRadius: 14,
                    padding: '14px 16px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                    <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--label)' }}>
                      🗓️ 周期结算存证记录
                    </div>
                    <span
                      style={{
                        fontSize: 11,
                        color: 'var(--green)',
                        background: 'rgba(48,209,88,0.15)',
                        padding: '2px 8px',
                        borderRadius: 6,
                        fontWeight: 700,
                      }}
                    >
                      ✓ 已结清
                    </span>
                  </div>

                  <div style={{ fontSize: 12, color: 'var(--label2)', display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <div>
                      <strong>结算周期：</strong>
                      {archiveData.cycle.cycle_start} ~ {archiveData.cycle.cycle_end}
                    </div>
                    {archiveData.cycle.confirmed_at && (
                      <div>
                        <strong>结清时间：</strong>
                        {new Date(archiveData.cycle.confirmed_at).toLocaleString('zh-CN')}
                      </div>
                    )}
                    {archiveData.cycle.confirmed_by && (
                      <div>
                        <strong>结清确认人：</strong>
                        {archiveData.cycle.confirmed_by.emoji} {archiveData.cycle.confirmed_by.name}
                      </div>
                    )}
                    {archiveData.cycle.proof_note && (
                      <div>
                        <strong>转账说明：</strong>
                        {archiveData.cycle.proof_note}
                      </div>
                    )}
                  </div>

                  {archiveData.cycle.proof_image_url && (
                    <div style={{ marginTop: 12 }}>
                      <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--label2)', marginBottom: 6 }}>
                        结清付款凭证
                      </div>
                      <div
                        onClick={() => setViewProofUrl(archiveData.cycle.proof_image_url || null)}
                        style={{
                          position: 'relative',
                          width: '100%',
                          height: 140,
                          borderRadius: 12,
                          overflow: 'hidden',
                          border: '1px solid var(--sep)',
                          background: 'var(--bg3)',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <img
                          src={resolveUploadUrl(archiveData.cycle.proof_image_url)}
                          alt="结清付款凭证缩略图"
                          style={{
                            width: '100%',
                            height: '100%',
                            objectFit: 'contain',
                            display: 'block',
                          }}
                        />
                        <div
                          style={{
                            position: 'absolute',
                            bottom: 8,
                            right: 8,
                            background: 'rgba(0,0,0,0.65)',
                            color: '#fff',
                            borderRadius: 6,
                            padding: '3px 8px',
                            fontSize: 11,
                            fontWeight: 500,
                          }}
                        >
                          🔍 点击弹出小窗口
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {/* 3. Bills Header */}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--label2)' }}>
                    包含细分账单 ({archiveData.bills.length} 笔 · 点击单笔可穿透核验详情)
                  </div>
                </div>

                {/* 4. Archive Bills List */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: '38vh', overflowY: 'auto' }}>
                  {archiveData.bills.length === 0 ? (
                    <div style={{ padding: '24px 0', textAlign: 'center', color: 'var(--label3)', fontSize: 12 }}>
                      暂无关联细分账单数据
                    </div>
                  ) : (
                    archiveData.bills.map((b) => (
                      <div
                        key={b.id}
                        onClick={() => handleSelectArchiveBill(b)}
                        style={{
                          background: 'var(--bg2)',
                          borderRadius: 14,
                          padding: '12px 14px',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          border: '1px solid var(--sep)',
                          cursor: 'pointer',
                          transition: 'transform 0.15s ease',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                          <div
                            style={{
                              width: 38,
                              height: 38,
                              borderRadius: 10,
                              background: b.color ? `${b.color}22` : 'var(--bg3)',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              fontSize: 20,
                              flexShrink: 0,
                            }}
                          >
                            {b.icon || '🧾'}
                          </div>
                          <div style={{ minWidth: 0 }}>
                            <div
                              style={{
                                fontSize: 14,
                                fontWeight: 600,
                                color: 'var(--label)',
                                whiteSpace: 'nowrap',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {b.title}
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 3, flexWrap: 'wrap' }}>
                              <span style={{ fontSize: 11, color: 'var(--label3)' }}>
                                {b.date}
                              </span>
                              {b.advance_amount && b.advance_amount > 0 ? (
                                <span
                                  style={{
                                    fontSize: 10,
                                    fontWeight: 700,
                                    borderRadius: 4,
                                    padding: '1px 6px',
                                    background:
                                      b.advance_payer_id === user?.id
                                        ? 'rgba(48, 209, 88, 0.12)'
                                        : 'rgba(255, 149, 0, 0.12)',
                                    color:
                                      b.advance_payer_id === user?.id
                                        ? 'var(--green)'
                                        : 'var(--orange)',
                                  }}
                                >
                                  {b.advance_payer_id === user?.id
                                    ? `我代付 ${fmtMoney(b.advance_amount)}`
                                    : `对方代付 ${fmtMoney(b.advance_amount)}`}
                                </span>
                              ) : (
                                <span style={{ fontSize: 11, color: 'var(--label3)' }}>
                                  {b.payer_name} 垫付
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        <div style={{ textAlign: 'right', flexShrink: 0, marginLeft: 8 }}>
                          <div
                            style={{
                              fontSize: 14,
                              fontWeight: 700,
                              color: 'var(--label)',
                              fontVariantNumeric: 'tabular-nums',
                            }}
                          >
                            {fmtMoney(b.total_amount)}
                          </div>
                          <div style={{ fontSize: 10, color: 'var(--blue)', marginTop: 1 }}>
                            追溯明细 ›
                          </div>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </>
            ) : null}
          </div>
        </BottomSheet>
      )}

      {/* ── 3. SplitDetail Modal (Full animated card, dispute, etc.) ── */}
      {Boolean(activeBillDetail) && (() => {
        const latestBill = bills.find((b) => b.id === activeBillDetail!.id);
        const liveBill = latestBill
          ? { ...latestBill, _settlement: latestBill._settlement || activeBillDetail!._settlement }
          : activeBillDetail!;
        return (
          <SplitDetail
            bill={liveBill}
            currentUserId={user?.id || ''}
            onClose={() => {
              setActiveBillDetail(null);
              if (selectedCycle) {
                handleOpenPreview(selectedCycle);
              }
            }}
            onRefresh={() => {
              reloadBills();
              refresh();
              if (selectedCycle) {
                handleOpenPreview(selectedCycle);
              }
            }}
          />
        );
      })()}

      {/* ── 4. Fullscreen Proof Image Viewer ── */}
      <ImageViewer
        src={viewProofUrl}
        title="付款凭证大图"
        onClose={() => setViewProofUrl(null)}
      />

      <BottomNav onAddClick={onAddClick} />
    </div>
  );
}
