import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../hooks/useAuth'
import { useFriends } from '../hooks/useFriends'
import { useGroups } from '../hooks/useGroups'
import { useTags } from '../hooks/useTags'
import { mutateBills } from '../hooks/useBills'
import { scanReceiptImages } from '../lib/api/scan'
import { ICON_COLORS, getLocalISODate } from '../lib/utils'
import type { Member, Bill, BillItem } from '../lib/types'
import ImageUploader from '../components/Scanner/ImageUploader'
import CropOverlay from '../components/Scanner/CropOverlay'
import ScanTypeSelector from '../components/Scanner/ScanTypeSelector'
import MemberPickerSheet from '../components/MemberPicker/MemberPickerSheet'
import BillSheet from '../components/SplitDetail/BillSheet'

type Step = 'upload' | 'crop' | 'preview' | 'member-select' | 'scanning' | 'result' | 'saving'

// One uploaded (possibly cropped) image ready for scanning
interface ImageEntry {
  src: string   // object URL or data URL for display
  blob: Blob
}

export default function ScanPage() {
  const navigate = useNavigate()
  const { user } = useAuth()

  const [step, setStep] = useState<Step>('upload')
  const [receiptType, setReceiptType] = useState<'physical' | 'digital'>('physical')

  // Accumulated images (multi-upload)
  const [images, setImages] = useState<ImageEntry[]>([])

  // Temporary state for the image currently being uploaded/cropped
  const [pendingOriginal, setPendingOriginal] = useState<HTMLImageElement | null>(null)
  const [pendingFile, setPendingFile] = useState<File | null>(null)
  const [pendingSrc, setPendingSrc] = useState('')
  const pendingSrcRef = useRef('')
  const imagesRef = useRef<ImageEntry[]>([])
  const savedNavigatedRef = useRef(false)

  useEffect(() => {
    imagesRef.current = images
  }, [images])

  useEffect(() => {
    pendingSrcRef.current = pendingSrc
  }, [pendingSrc])

  useEffect(() => {
    return () => {
      imagesRef.current.forEach(entry => {
        if (entry.src.startsWith('blob:')) URL.revokeObjectURL(entry.src)
      })
      if (pendingSrcRef.current.startsWith('blob:')) {
        URL.revokeObjectURL(pendingSrcRef.current)
      }
    }
  }, [])

  // Members & Groups & Tags
  const { friends } = useFriends()
  const { groups } = useGroups()
  const { tags } = useTags()

  const selfMember: Member | null = useMemo(() => {
    if (!user) return null
    return {
      id: user.id,
      name: user.user_metadata?.name || '我',
      emoji: user.user_metadata?.emoji || '😀',
      color: user.user_metadata?.color,
    }
  }, [user])

  const allMembersById = useMemo(() => {
    const m = new Map<string, Member>()
    if (selfMember) m.set(selfMember.id, selfMember)
    groups.forEach(g => g.members.forEach(mem => { if (!m.has(mem.id)) m.set(mem.id, mem) }))
    friends.forEach(f => m.set(f.id, { id: f.id, name: f.alias || f.name, emoji: f.emoji, color: f.color }))
    return m
  }, [friends, groups, selfMember])

  const [selectedIds, setSelectedIds] = useState<string[]>([])

  useEffect(() => {
    if (user && selectedIds.length === 0) {
      setSelectedIds([user.id])
    }
  }, [user, selectedIds.length])

  const selectedMembers = useMemo(() => {
    return selectedIds.map(id => allMembersById.get(id)).filter((m): m is Member => !!m)
  }, [selectedIds, allMembersById])

  // Result
  const [prefillBill, setPrefillBill] = useState<Bill | null>(null)
  const [error, setError] = useState('')
  const [userHint, setUserHint] = useState('')

  // ── Image upload/crop handlers ──

  const handleImageLoaded = useCallback((file: File, img: HTMLImageElement, previewUrl: string) => {
    if (receiptType === 'physical') {
      setPendingOriginal(img)
      setPendingFile(file)
      setPendingSrc(previewUrl)
      setStep('crop')
    } else {
      // For digital: add normalized blob directly without Base64/atob duplication
      setImages(prev => [...prev, { src: previewUrl, blob: file }])
      setStep('preview')
    }
  }, [receiptType])

  const handleCropped = useCallback((blob: Blob) => {
    const src = URL.createObjectURL(blob)
    if (pendingSrc.startsWith('blob:')) {
      URL.revokeObjectURL(pendingSrc)
    }
    setPendingOriginal(null)
    setPendingFile(null)
    setPendingSrc('')
    setImages(prev => [...prev, { src, blob }])
    setStep('preview')
  }, [pendingSrc])

  const handleSkipCrop = useCallback(() => {
    if (!pendingFile || !pendingSrc) {
      setStep(images.length > 0 ? 'preview' : 'upload')
      return
    }
    const keptSrc = pendingSrc
    const keptBlob = pendingFile
    setPendingOriginal(null)
    setPendingFile(null)
    setPendingSrc('')
    setImages(prev => [...prev, { src: keptSrc, blob: keptBlob }])
    setStep('preview')
  }, [pendingFile, pendingSrc, images.length])

  const handleCancelCrop = useCallback(() => {
    if (pendingSrc.startsWith('blob:')) {
      URL.revokeObjectURL(pendingSrc)
    }
    setPendingOriginal(null)
    setPendingFile(null)
    setPendingSrc('')
    setStep(images.length > 0 ? 'preview' : 'upload')
  }, [pendingSrc, images.length])

  const handleAddMore = useCallback(() => {
    setPendingOriginal(null)
    setPendingFile(null)
    setPendingSrc('')
    setStep('upload')
  }, [])

  const removeImage = useCallback((idx: number) => {
    setImages(prev => {
      const target = prev[idx]
      if (target && target.src.startsWith('blob:')) {
        URL.revokeObjectURL(target.src)
      }
      const next = prev.filter((_, i) => i !== idx)
      if (next.length === 0) {
        setStep('upload')
      }
      return next
    })
  }, [])

  // ── Scan ──

  const startScan = useCallback(async () => {
    if (images.length === 0) return
    setStep('scanning')
    setError('')
    savedNavigatedRef.current = false

    try {
      const memberNames = selectedMembers.map(m => m.name || m.emoji || '?')

      // Process images serially so multi-page receipts never peak mobile RAM
      const imagePayloads: { base64: string; mediaType: string }[] = []
      for (const img of images) {
        imagePayloads.push(await optimizeImageForOcr(img.blob))
      }

      const { result } = await scanReceiptImages(imagePayloads, {
        receiptType,
        members: memberNames,
        userHint: userHint.trim() || undefined,
      })

      const resultItems = result.items || []
      const localToday = getLocalISODate()
      const localYear = localToday.slice(0, 4)

      // Parse YYYY-MM-DD or M月D日 safely without UTC shift
      const dateStr = (result.date || '').trim()
      let isoDate = localToday
      if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        isoDate = dateStr
      } else {
        const dateMatch = dateStr.match(/(\d{1,2})月(\d{1,2})日?/)
        if (dateMatch) {
          isoDate = `${localYear}-${String(dateMatch[1]).padStart(2, '0')}-${String(dateMatch[2]).padStart(2, '0')}`
        }
      }

      const billItems: BillItem[] = resultItems
        .map(item => {
          const rawPrice = typeof item.price === 'number'
            ? item.price
            : Number(String(item.price ?? '').replace(/[^0-9.-]/g, ''))
          const rawQty = Number(item.qty)
          return {
            name: (item.name || '').trim() || '商品',
            price: rawPrice,
            qty: rawQty > 0 && Number.isFinite(rawQty) ? rawQty : 1,
            members: [...selectedMembers],
          }
        })
        .filter(item => !isNaN(item.price) && Number.isFinite(item.price))

      if (billItems.length === 0) {
        throw new Error('未识别到有效商品明细，请确认小票清晰完整后重试')
      }

      const totalAmount = billItems.reduce((s, i) => s + i.price * i.qty, 0)

      setPrefillBill({
        id: '',
        icon: result.icon || '🧾',
        title: result.title || '扫描账单',
        description: result.desc || result.merchant || '',
        total_amount: totalAmount,
        date: isoDate,
        payer_id: user?.id || '',
        payer_name: user?.user_metadata?.name || user?.name || '',
        payer_emoji: user?.user_metadata?.emoji || user?.emoji || '😀',
        payer_email: user?.email || '',
        settled: false,
        color: ICON_COLORS[result.icon || '🧾'] || 'linear-gradient(135deg,#8E8E93,#636366)',
        items: billItems,
        members: selectedMembers,
        per_amount: totalAmount / (selectedMembers.length || 1),
        my_share: totalAmount / (selectedMembers.length || 1),
      })

      setStep('result')
    } catch (err) {
      setError((err as Error).message)
      setStep('member-select')
    }
  }, [images, receiptType, selectedMembers, userHint, user])

  const handleBillSaved = useCallback(async () => {
    savedNavigatedRef.current = true
    await mutateBills()
    navigate('/', { replace: true })
  }, [navigate])

  const handleBack = () => {
    if (step === 'crop') {
      handleCancelCrop()
    } else if (step === 'member-select') {
      setStep('preview')
    } else if (step === 'upload' && images.length > 0) {
      setStep('preview')
    } else {
      navigate(-1)
    }
  }

  return (
    <div className="scanner-page">
      <div className="scanner-header">
        <button type="button" className="nav-back-btn" onClick={handleBack}>‹ 返回</button>
        <span className="scanner-title">小票扫描</span>
      </div>

      {error && (
        <div className="scanner-error" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>{error}</span>
            <button onClick={() => setError('')} style={{ background: 'none', border: 'none', color: '#fff', cursor: 'pointer', fontSize: 14 }}>✕</button>
          </div>
          {(error.includes('OpenAI') || error.includes('Codex') || error.includes('凭证') || error.includes('API error') || error.includes('额度') || error.includes('quota') || error.includes('429') || error.includes('401')) && (
            <div style={{ fontSize: 12, color: 'rgba(255,255,255,0.85)', marginTop: 4 }}>
              请联系管理员在「设置 → 管理面板」检查或刷新 AI 凭证配置
            </div>
          )}
        </div>
      )}

      {step === 'upload' && (
        <>
          <ScanTypeSelector value={receiptType} onChange={setReceiptType} />
          <ImageUploader
            type={receiptType}
            onImageLoaded={handleImageLoaded}
            onMultiLoaded={entries => {
              setImages(prev => [...prev, ...entries])
              setStep('preview')
            }}
          />
        </>
      )}

      {step === 'crop' && pendingOriginal && (
        <CropOverlay
          image={pendingOriginal}
          onCropped={handleCropped}
          onSkip={handleSkipCrop}
          onCancel={handleCancelCrop}
        />
      )}

      {/* ── Multi-image preview ── */}
      {step === 'preview' && (
        <div className="scanner-multi-preview">
          <div className="scanner-multi-title">
            已添加 {images.length} 张图片
          </div>
          <div className="scanner-img-grid">
            {images.map((img, idx) => (
              <div key={idx} className="scanner-img-thumb">
                <img src={img.src} alt={`图片 ${idx + 1}`} />
                <button
                  className="scanner-img-thumb-del"
                  onClick={() => removeImage(idx)}
                >×</button>
                <div className="scanner-img-thumb-num">{idx + 1}</div>
              </div>
            ))}
            <button className="scanner-img-add" onClick={handleAddMore}>
              <span>＋</span>
              <span className="scanner-img-add-label">添加</span>
            </button>
          </div>
          <button
            className="scanner-btn-primary"
            onClick={() => setStep('member-select')}
            disabled={images.length === 0}
            style={{ margin: '8px 20px 0' }}
          >
            继续 →
          </button>
        </div>
      )}

      {step === 'member-select' && (
        <>
          <div style={{ padding: '0 20px 8px' }}>
            <div className="scanner-section-title" style={{ marginBottom: 0 }}>选择参与成员</div>
          </div>
          <div style={{ margin: '0 16px 12px', borderRadius: 16, overflow: 'hidden', border: '1px solid var(--sep)', background: 'var(--bg2)' }}>
            <MemberPickerSheet
              friends={friends}
              groups={groups}
              tags={tags}
              selfMember={selfMember}
              selectedIds={selectedIds}
              onChange={setSelectedIds}
              scrollMaxHeight="340px"
            />
          </div>
          <div className="scanner-hint-section">
            <div className="scanner-section-title">识别备注（可选）</div>
            <input
              className="scanner-hint-input"
              type="text"
              placeholder="如：这是Costco的小票、忽略最后一项退款..."
              value={userHint}
              onChange={e => setUserHint(e.target.value)}
            />
          </div>
          <button
            className="scanner-btn-primary"
            onClick={startScan}
            disabled={selectedIds.length === 0}
            style={{ margin: '16px 20px' }}
          >
            ✨ 开始识别 {selectedIds.length > 0 ? `(${selectedIds.length} 人)` : ''}
          </button>
        </>
      )}

      {step === 'scanning' && (
        <div className="scanner-loading">
          <div className="scanner-spinner" />
          <div>AI 正在识别 {images.length} 张图片...</div>
        </div>
      )}

      {/* Result: open BillSheet with pre-filled data for full member assignment */}
      {step === 'result' && prefillBill && (
        <BillSheet
          bill={prefillBill}
          friends={friends}
          groups={groups}
          tags={tags}
          onClose={() => {
            if (savedNavigatedRef.current) return
            setPrefillBill(null)
            setStep('member-select')
          }}
          onSaved={handleBillSaved}
        />
      )}
    </div>
  )
}

// ── Helpers ──

async function optimizeImageForOcr(
  blob: Blob,
  maxDim: number = 1536,
  quality: number = 0.82
): Promise<{ base64: string; mediaType: string }> {
  return new Promise((resolve) => {
    const img = new Image()
    const url = URL.createObjectURL(blob)
    img.onload = () => {
      URL.revokeObjectURL(url)
      let { width, height } = img
      if (width > maxDim || height > maxDim) {
        if (width > height) {
          height = Math.round((height * maxDim) / width)
          width = maxDim
        } else {
          width = Math.round((width * maxDim) / height)
          height = maxDim
        }
      }

      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        blobToBase64(blob).then(b64 => resolve({ base64: b64, mediaType: blob.type || 'image/jpeg' }))
        return
      }

      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(img, 0, 0, width, height)

      canvas.toBlob(
        (optBlob) => {
          canvas.width = 0
          canvas.height = 0
          if (!optBlob) {
            blobToBase64(blob).then(b64 => resolve({ base64: b64, mediaType: blob.type || 'image/jpeg' }))
            return
          }
          const reader = new FileReader()
          reader.onloadend = () => {
            const dataUrl = reader.result as string
            const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1]! : dataUrl
            resolve({
              base64,
              mediaType: 'image/jpeg',
            })
          }
          reader.readAsDataURL(optBlob)
        },
        'image/jpeg',
        quality
      )
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      blobToBase64(blob).then(b64 => resolve({ base64: b64, mediaType: blob.type || 'image/jpeg' }))
    }
    img.src = url
  })
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result as string
      resolve(result.includes(',') ? result.split(',')[1]! : result)
    }
    reader.onerror = reject
    reader.readAsDataURL(blob)
  })
}
