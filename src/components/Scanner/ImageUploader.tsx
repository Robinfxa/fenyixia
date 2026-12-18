import { useRef, useState, useEffect, useCallback } from 'react'
import { useToast } from '../../contexts/ToastContext'
import {
  isLikelyImageFile,
  prepareImageForCrop,
  prepareUploadImage,
} from '../../lib/imageCompress'
import {
  getImageAcceptAttr,
  getMobileEnv,
  rankRearCameras,
  shouldUseCaptureAttribute,
  type RearCameraCandidate,
} from '../../lib/mobileCompat'

interface ImageUploaderProps {
  type: 'physical' | 'digital'
  onImageLoaded: (file: File, img: HTMLImageElement, previewUrl: string) => void
  onMultiLoaded: (entries: { src: string; blob: Blob }[]) => void
}

const NATIVE_CAMERA_INPUT_ID = 'scanner-native-camera-input'
const ALBUM_INPUT_ID = 'scanner-album-input'

export default function ImageUploader({ type, onImageLoaded, onMultiLoaded }: ImageUploaderProps) {
  const { showToast } = useToast()
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const mountedRef = useRef<boolean>(true)
  const requestIdRef = useRef<number>(0)

  const [stream, setStream] = useState<MediaStream | null>(null)
  const [cameraActive, setCameraActive] = useState<boolean>(false)
  const [cameraRequesting, setCameraRequesting] = useState<boolean>(false)
  const [isVideoPlaying, setIsVideoPlaying] = useState<boolean>(false)
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment')
  const [rearCameras, setRearCameras] = useState<RearCameraCandidate[]>([])
  const [activeRearIndex, setActiveRearIndex] = useState<number>(0)
  const [torchOn, setTorchOn] = useState(false)
  const [torchSupported, setTorchSupported] = useState(false)
  const [capturing, setCapturing] = useState(false)
  const [processing, setProcessing] = useState(false)
  const [flash, setFlash] = useState(false)

  const mobileEnv = getMobileEnv()
  const acceptAttr = getImageAcceptAttr()
  const allowNativeCapture = shouldUseCaptureAttribute()

  const stopCameraTracks = useCallback((s: MediaStream | null) => {
    if (!s) return
    s.getTracks().forEach(t => {
      try {
        t.stop()
      } catch {
        // ignore
      }
    })
  }, [])

  const releaseActiveCamera = useCallback(() => {
    requestIdRef.current += 1
    if (streamRef.current) {
      stopCameraTracks(streamRef.current)
      streamRef.current = null
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null
    }
    setStream(null)
    setCameraActive(false)
    setIsVideoPlaying(false)
    setTorchOn(false)
    setTorchSupported(false)
  }, [stopCameraTracks])

  const handleFiles = useCallback(async (files: File[]) => {
    if (!files.length || processing) return
    const valid = files.filter(isLikelyImageFile)
    if (valid.length === 0) {
      showToast('未检测到有效图片，请选择 JPG / PNG / WebP 等图片文件')
      return
    }

    // Release camera hardware immediately so mobile OS has full memory for decoding large photos
    releaseActiveCamera()
    setProcessing(true)

    try {
      if (valid.length === 1) {
        const prepared = await prepareImageForCrop(valid[0]!, 1800)
        if (!mountedRef.current) {
          URL.revokeObjectURL(prepared.previewUrl)
          return
        }
        onImageLoaded(prepared.file, prepared.image, prepared.previewUrl)
      } else {
        // Process multiple photos serially to avoid peak RAM spikes / iOS Jetsam reloads
        const entries: { src: string; blob: Blob }[] = []
        let failedCount = 0
        for (const f of valid) {
          try {
            const prepared = await prepareUploadImage(f, { maxDimension: 1600, quality: 0.85 })
            entries.push({ src: prepared.previewUrl, blob: prepared.blob })
          } catch {
            failedCount += 1
          }
        }
        if (!mountedRef.current) {
          entries.forEach(e => {
            if (e.src.startsWith('blob:')) URL.revokeObjectURL(e.src)
          })
          return
        }
        if (entries.length === 0) {
          showToast('所选图片无法解码，建议截图或改用 JPG 格式重试')
          return
        }
        if (failedCount > 0) {
          showToast(`已加载 ${entries.length} 张图片，${failedCount} 张格式暂不支持已跳过`)
        }
        onMultiLoaded(entries)
      }
    } catch (err: any) {
      showToast(err?.message || '读取或压缩图片失败，请重试')
    } finally {
      if (mountedRef.current) {
        setProcessing(false)
      }
    }
  }, [onImageLoaded, onMultiLoaded, processing, releaseActiveCamera, showToast])

  // 监听剪贴板粘贴截图
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = Array.from(e.clipboardData?.items || [])
      const imgItem = items.find(it => it.type.startsWith('image/'))
      if (imgItem) {
        const file = imgItem.getAsFile()
        if (file) void handleFiles([file])
      }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [handleFiles])

  // 核心函数：申请/启动低功耗摄像头流（720p@24fps 优先，适配苹果/三星/小米/华为多摄主摄优选与连续对焦）
  const startCamera = useCallback(async (
    fromUserGesture: boolean = false,
    overrideFacingMode?: 'environment' | 'user',
    preferredDeviceId?: string
  ) => {
    const targetMode = overrideFacingMode || facingMode
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setCameraActive(false)
      if (fromUserGesture) {
        showToast('当前浏览器不支持网页实时取景，请点击下方「系统相机」直接拍摄')
      }
      return
    }

    const reqId = ++requestIdRef.current
    setCameraRequesting(true)

    const buildVideoConstraints = (deviceId?: string): MediaTrackConstraints => {
      const base: MediaTrackConstraints = {
        width: { ideal: 1280, max: 1920 },
        height: { ideal: 720, max: 1080 },
        frameRate: { ideal: 24, max: 30 },
      }
      if (deviceId) {
        base.deviceId = { exact: deviceId }
      } else {
        base.facingMode = { ideal: targetMode }
      }
      return base
    }

    const attachTrackLifecycleAndFocus = (liveStream: MediaStream) => {
      const track = liveStream.getVideoTracks()[0]
      if (!track) return
      const caps = track.getCapabilities?.() as any
      setTorchSupported(Boolean(caps && 'torch' in caps))

      // Request continuous autofocus when supported (crucial for Samsung / Xiaomi / Huawei receipt text)
      if (caps?.focusMode && Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
        track.applyConstraints({ advanced: [{ focusMode: 'continuous' } as any] }).catch(() => {})
      }

      // iOS WKWebView & HyperOS can silently kill backgrounded tracks -> reset cleanly instead of black freeze
      track.onended = () => {
        if (!mountedRef.current || streamRef.current !== liveStream) return
        streamRef.current = null
        if (videoRef.current) videoRef.current.srcObject = null
        setStream(null)
        setCameraActive(false)
        setIsVideoPlaying(false)
      }
    }

    try {
      if (streamRef.current) {
        stopCameraTracks(streamRef.current)
        streamRef.current = null
      }

      let newStream: MediaStream | null = null

      // 第 1 阶梯：720p~1080p 自适应 + 24fps 上限，大幅降低移动端解码与合成卡顿
      try {
        newStream = await navigator.mediaDevices.getUserMedia({
          video: buildVideoConstraints(preferredDeviceId),
          audio: false,
        })
      } catch {
        // 第 2 阶梯：仅指定镜头朝向 + 保守分辨率
        try {
          newStream = await navigator.mediaDevices.getUserMedia({
            video: {
              facingMode: { ideal: targetMode },
              width: { ideal: 960 },
              height: { ideal: 720 },
            },
            audio: false,
          })
        } catch {
          // 第 3 阶梯：任何可用视频流兜底
          newStream = await navigator.mediaDevices.getUserMedia({
            video: true,
            audio: false,
          })
        }
      }

      if (!newStream) throw new Error('No video stream obtained')

      if (!mountedRef.current || reqId !== requestIdRef.current) {
        stopCameraTracks(newStream)
        return
      }

      // Enumerate rear cameras once permission is active; on Samsung/Xiaomi multi-lens phones,
      // avoid accidental ultra-wide/macro/telephoto selection and expose a lens switcher when >1 exist.
      if (targetMode === 'environment' && navigator.mediaDevices?.enumerateDevices) {
        try {
          const allDevices = await navigator.mediaDevices.enumerateDevices()
          if (!mountedRef.current || reqId !== requestIdRef.current) {
            stopCameraTracks(newStream)
            return
          }
          const ranked = rankRearCameras(allDevices)
          setRearCameras(ranked)

          const currentTrack = newStream.getVideoTracks()[0]
          const currentLabel = (currentTrack?.label || '').toLowerCase()
          const currentDeviceId = currentTrack?.getSettings?.().deviceId
          const matchedIdx = ranked.findIndex(r => r.deviceId === currentDeviceId)
          if (matchedIdx >= 0) {
            setActiveRearIndex(matchedIdx)
          }

          const isBadAutoLens =
            /ultra|ultrawide|0\.5x|0\.6x|macro|微距|tele|zoom|长焦|depth|tof/i.test(currentLabel)
          const bestLens = ranked[0]
          if (
            !preferredDeviceId &&
            bestLens &&
            bestLens.score > 0 &&
            bestLens.deviceId !== currentDeviceId &&
            isBadAutoLens &&
            (mobileEnv.isSamsung || mobileEnv.isXiaomi)
          ) {
            try {
              stopCameraTracks(newStream)
              const mainStream = await navigator.mediaDevices.getUserMedia({
                video: buildVideoConstraints(bestLens.deviceId),
                audio: false,
              })
              if (!mountedRef.current || reqId !== requestIdRef.current) {
                stopCameraTracks(mainStream)
                return
              }
              newStream = mainStream
              setActiveRearIndex(0)
            } catch {
              // Fallback: re-acquire default environment stream if exact deviceId failed on OEM ROM
              newStream = await navigator.mediaDevices.getUserMedia({
                video: buildVideoConstraints(),
                audio: false,
              })
            }
          }
        } catch {
          // ignore enumerateDevices restrictions on privacy-hardened browsers
        }
      }

      if (!mountedRef.current || reqId !== requestIdRef.current) {
        stopCameraTracks(newStream)
        return
      }

      streamRef.current = newStream

      const video = videoRef.current
      if (video) {
        video.srcObject = newStream
        video.play().catch(() => {})
      }

      setStream(newStream)
      setCameraActive(true)
      attachTrackLifecycleAndFocus(newStream)
    } catch {
      if (mountedRef.current && reqId === requestIdRef.current) {
        setCameraActive(false)
        if (fromUserGesture) {
          showToast('未能开启网页取景器，请点击下方「系统相机」或「从相册选择」')
        }
      }
    } finally {
      if (mountedRef.current && reqId === requestIdRef.current) {
        setCameraRequesting(false)
      }
    }
  }, [facingMode, mobileEnv.isSamsung, mobileEnv.isXiaomi, showToast, stopCameraTracks])

  // 保证 stream 变动时 video 元素绑定并播放
  useEffect(() => {
    const video = videoRef.current
    if (!video) return

    if (stream) {
      if (video.srcObject !== stream) {
        video.srcObject = stream
      }
      video.play().then(() => {
        setIsVideoPlaying(true)
      }).catch(() => {})
    } else {
      video.srcObject = null
      setIsVideoPlaying(false)
    }
  }, [stream])

  // 页面切到后台、页面恢复或拉起原生相机/相册时清理摄像头硬件锁，避免 iOS/小米返回后永久黑屏
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.hidden && streamRef.current) {
        releaseActiveCamera()
      } else if (!document.hidden && streamRef.current) {
        const track = streamRef.current.getVideoTracks()[0]
        if (!track || track.readyState === 'ended') {
          releaseActiveCamera()
        }
      }
    }
    const onPageHide = () => {
      if (streamRef.current) releaseActiveCamera()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('pagehide', onPageHide)
    }
  }, [releaseActiveCamera])

  // 页面挂载时：实体小票尝试开启低功耗取景；数字订单不抢占摄像头；卸载彻底释放硬件
  useEffect(() => {
    mountedRef.current = true
    if (type === 'physical') {
      startCamera(false).catch(() => {})
    } else {
      releaseActiveCamera()
    }

    return () => {
      mountedRef.current = false
      if (streamRef.current) {
        stopCameraTracks(streamRef.current)
        streamRef.current = null
      }
    }
  }, [type])

  const handleToggleTorch = async () => {
    if (!stream) return
    const track = stream.getVideoTracks()[0]
    if (!track) return
    try {
      const next = !torchOn
      await (track as any).applyConstraints({ advanced: [{ torch: next }] })
      setTorchOn(next)
    } catch {
      showToast('当前设备不支持切换闪光灯')
    }
  }

  const handleToggleFacingMode = () => {
    releaseActiveCamera()
    const nextMode = facingMode === 'environment' ? 'user' : 'environment'
    setFacingMode(nextMode)
    startCamera(true, nextMode).catch(() => {})
  }

  const handleCycleRearLens = () => {
    if (rearCameras.length <= 1) return
    const nextIdx = (activeRearIndex + 1) % rearCameras.length
    const nextLens = rearCameras[nextIdx]
    if (!nextLens) return
    setActiveRearIndex(nextIdx)
    setFacingMode('environment')
    releaseActiveCamera()
    startCamera(true, 'environment', nextLens.deviceId).catch(() => {})
    showToast(`已切换后置镜头 (${nextIdx + 1}/${rearCameras.length})`)
  }

  // 点击快门/拍照主动作（单次 toBlob 异步导出 + 释放 Canvas，消除同步 toDataURL 主线程卡顿）
  const handleShutter = async () => {
    if (capturing || processing) return

    try {
      if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
        navigator.vibrate?.(30)
      }
    } catch {}
    setFlash(true)
    setTimeout(() => setFlash(false), 180)

    const video = videoRef.current
    if (cameraActive && video) {
      if (video.videoWidth === 0 && !video.paused) {
        await new Promise(r => setTimeout(r, 80))
      }

      if (video.videoWidth > 0 && video.videoHeight > 0) {
        setCapturing(true)
        const canvas = document.createElement('canvas')
        try {
          const maxDim = 1800
          const scale = Math.min(1, maxDim / Math.max(video.videoWidth, video.videoHeight))
          canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
          canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
          const ctx = canvas.getContext('2d')
          if (ctx) {
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
            const blob = await new Promise<Blob | null>(resolve =>
              canvas.toBlob(resolve, 'image/jpeg', 0.88)
            )
            canvas.width = 0
            canvas.height = 0

            if (blob && blob.size > 0) {
              const previewUrl = URL.createObjectURL(blob)
              const file = new File([blob], `receipt_${Date.now()}.jpg`, { type: 'image/jpeg' })
              const img = await new Promise<HTMLImageElement>((resolve, reject) => {
                const el = new Image()
                el.onload = () => resolve(el)
                el.onerror = () => reject(new Error('拍照帧解析失败'))
                el.src = previewUrl
              })
              releaseActiveCamera()
              onImageLoaded(file, img, previewUrl)
              return
            }
          }
        } catch (e: any) {
          console.error('[Camera] Video capture frame failed:', e)
          showToast(e?.message || '网页抓拍失败，请尝试下方「系统相机」拍摄')
        } finally {
          canvas.width = 0
          canvas.height = 0
          if (mountedRef.current) setCapturing(false)
        }
      }
    }

    if (!cameraActive) {
      await startCamera(true)
    } else {
      showToast('画面加载中，也可点击下方「系统相机」直接清晰拍摄')
    }
  }

  // 从剪贴板直接读取小票截图
  const handlePasteClipboard = async () => {
    try {
      if (!navigator.clipboard?.read) {
        showToast('可直接按 Ctrl+V / 长按粘贴截图，或使用「相册选择」')
        return
      }
      const items = await navigator.clipboard.read()
      for (const item of items) {
        const imageType = item.types.find(t => t.startsWith('image/'))
        if (imageType) {
          const blob = await item.getType(imageType)
          const file = new File([blob], `clipboard_${Date.now()}.png`, { type: imageType })
          await handleFiles([file])
          return
        }
      }
      showToast('剪贴板中未找到图片，请先截屏或复制小票')
    } catch {
      showToast('浏览器未授予剪贴板权限，请使用下方「从相册选择」')
    }
  }

  return (
    <div
      className="scanner-camera-container"
      onDragOver={e => e.preventDefault()}
      onDrop={e => {
        e.preventDefault()
        void handleFiles(Array.from(e.dataTransfer.files))
      }}
    >
      {/* 原生系统相机输入：iOS 自动 HEIC→JPEG；小米浏览器/MIUI WebView 省略强制 capture 防死锁 */}
      <input
        id={NATIVE_CAMERA_INPUT_ID}
        className="sr-only-file-input"
        type="file"
        accept={acceptAttr}
        {...(allowNativeCapture ? { capture: 'environment' as const } : {})}
        onChange={e => {
          const files = Array.from(e.target.files || [])
          e.target.value = ''
          if (files.length) void handleFiles(files)
        }}
      />

      {/* 原生相册输入：iOS 触发自动 HEIC 转码，Android 保持 image/* 避免三星/小米/华为相册灰显 */}
      <input
        id={ALBUM_INPUT_ID}
        className="sr-only-file-input"
        type="file"
        accept={acceptAttr}
        multiple
        onChange={e => {
          const files = Array.from(e.target.files || [])
          e.target.value = ''
          if (files.length) void handleFiles(files)
        }}
      />

      {/* 取景器主体 */}
      <div className="scanner-viewfinder">
        {flash && <div className="scanner-flash-overlay" />}

        {processing && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              zIndex: 20,
              background: 'rgba(0,0,0,0.75)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 12,
              color: '#fff',
              fontSize: 14,
              fontWeight: 600,
            }}
          >
            <div className="scanner-spinner" />
            <span>正在优化处理照片...</span>
          </div>
        )}

        <video
          ref={videoRef}
          className="scanner-video-feed"
          autoPlay
          playsInline
          muted
          disablePictureInPicture
          onLoadedMetadata={() => {
            videoRef.current?.play().then(() => setIsVideoPlaying(true)).catch(() => {})
          }}
          onPlaying={() => setIsVideoPlaying(true)}
          style={{
            display: cameraActive ? 'block' : 'none',
          }}
        />

        {cameraActive && (
          <>
            <div className="scanner-top-tools">
              {facingMode === 'environment' && rearCameras.length > 1 && (
                <button
                  type="button"
                  className="scanner-tool-btn"
                  onClick={handleCycleRearLens}
                  title="切换后置镜头（遇到广角/微距模糊时可切主摄）"
                  style={{ width: 'auto', borderRadius: 22, padding: '0 12px', fontSize: 12, fontWeight: 600 }}
                >
                  镜头 {activeRearIndex + 1}/{rearCameras.length}
                </button>
              )}
              {torchSupported && (
                <button
                  type="button"
                  className="scanner-tool-btn"
                  onClick={handleToggleTorch}
                  title={torchOn ? '关闭手电筒' : '开启手电筒'}
                >
                  {torchOn ? '⚡' : '💡'}
                </button>
              )}
              <button
                type="button"
                className="scanner-tool-btn"
                onClick={handleToggleFacingMode}
                title="切换前后镜头"
              >
                🔄
              </button>
            </div>

            <div className="scanner-overlay-guide">
              <div className="scanner-guide-text">
                {isVideoPlaying ? '📄 对准小票 平整拍摄' : '⏳ 正在启动相机画面...'}
              </div>
              <div className="scanner-frame-box">
                <div className="scanner-corner tl" />
                <div className="scanner-corner tr" />
                <div className="scanner-corner bl" />
                <div className="scanner-corner br" />
              </div>
              <div style={{ fontSize: 12, color: '#ffffff', textShadow: '0 1px 4px rgba(0,0,0,0.85)' }}>
                若预览卡顿或对焦模糊，推荐点下方「📱 系统相机」拍摄
              </div>
            </div>
          </>
        )}

        {!cameraActive && (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 14,
              padding: '26px 20px',
              color: '#fff',
              textAlign: 'center',
              width: '100%',
              height: '100%',
              background: 'linear-gradient(180deg, #1c1c1e 0%, #121214 100%)',
            }}
          >
            <div style={{
              width: 72,
              height: 72,
              borderRadius: '50%',
              background: 'rgba(255,255,255,0.12)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: 34,
            }}>
              {type === 'digital' ? '📱' : '📷'}
            </div>
            <div>
              <div style={{ fontSize: 16, fontWeight: 700, color: '#fff', marginBottom: 4 }}>
                {cameraRequesting
                  ? '正在连接取景器...'
                  : type === 'digital'
                  ? '上传外卖 / 网购 / 打车订单截图'
                  : '选择拍照方式或从相册上传'}
              </div>
              <div style={{ fontSize: 12, color: 'rgba(255,255,255,0.65)', lineHeight: 1.5 }}>
                {type === 'digital'
                  ? '支持一次选择多张长截图，自动压缩适配手机上传'
                  : '推荐调用「系统相机」清晰自动对焦，零卡顿'}
              </div>
            </div>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', justifyContent: 'center', marginTop: 2 }}>
              {type === 'physical' ? (
                <>
                  <label
                    htmlFor={NATIVE_CAMERA_INPUT_ID}
                    style={{
                      padding: '10px 18px',
                      borderRadius: 20,
                      background: 'var(--blue)',
                      color: '#fff',
                      fontSize: 14,
                      fontWeight: 600,
                      cursor: 'pointer',
                      boxShadow: '0 2px 10px rgba(10,132,255,0.35)',
                    }}
                  >
                    📱 系统相机拍照
                  </label>
                  <button
                    type="button"
                    onClick={() => startCamera(true)}
                    disabled={cameraRequesting}
                    style={{
                      padding: '10px 16px',
                      borderRadius: 20,
                      background: 'rgba(255,255,255,0.12)',
                      color: '#fff',
                      border: '1px solid rgba(255,255,255,0.18)',
                      fontSize: 13,
                      fontWeight: 600,
                      cursor: 'pointer',
                      fontFamily: 'inherit',
                    }}
                  >
                    开启网页取景
                  </button>
                </>
              ) : (
                <label
                  htmlFor={ALBUM_INPUT_ID}
                  style={{
                    padding: '10px 22px',
                    borderRadius: 20,
                    background: 'var(--blue)',
                    color: '#fff',
                    fontSize: 14,
                    fontWeight: 600,
                    cursor: 'pointer',
                    boxShadow: '0 2px 10px rgba(10,132,255,0.35)',
                  }}
                >
                  🖼️ 从相册选择截图
                </label>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 控制区域：网页快门 + 系统原生相机 + 相册 + 剪贴板 */}
      <div className="scanner-shutter-wrap">
        {cameraActive && (
          <button
            type="button"
            className="scanner-shutter-outer"
            onClick={handleShutter}
            disabled={capturing || processing}
            aria-label="网页快门拍照"
            style={{
              border: '4px solid #ffffff',
              background: 'rgba(255, 255, 255, 0.25)',
              opacity: capturing || processing ? 0.6 : 1,
              boxShadow: '0 4px 20px rgba(0, 0, 0, 0.45)',
            }}
          >
            <div
              className="scanner-shutter-inner"
              style={{ background: '#ffffff' }}
            />
          </button>
        )}

        <div style={{ width: '100%', maxWidth: 360, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
          <div style={{ display: 'flex', gap: 8, width: '100%' }}>
            <label
              htmlFor={NATIVE_CAMERA_INPUT_ID}
              className="scanner-album-btn"
              style={{
                flex: 1,
                background: 'rgba(10, 132, 255, 0.16)',
                borderColor: 'rgba(10, 132, 255, 0.35)',
                color: '#5AC8FA',
                cursor: processing ? 'not-allowed' : 'pointer',
              }}
              onClick={() => {
                if (streamRef.current) releaseActiveCamera()
              }}
            >
              <span style={{ fontSize: 16 }}>📱</span>
              <span>系统相机</span>
            </label>

            <label
              htmlFor={ALBUM_INPUT_ID}
              className="scanner-album-btn"
              style={{
                flex: 1,
                cursor: processing ? 'not-allowed' : 'pointer',
              }}
              onClick={() => {
                if (streamRef.current) releaseActiveCamera()
              }}
            >
              <span style={{ fontSize: 16 }}>🖼️</span>
              <span>相册选择</span>
            </label>

            <button
              type="button"
              className="scanner-album-btn"
              onClick={handlePasteClipboard}
              disabled={processing}
              style={{ width: 'auto', padding: '12px 12px', flexShrink: 0 }}
              title="读取剪贴板中刚截的小票图"
            >
              <span>📋 粘贴</span>
            </button>
          </div>

          <div style={{
            fontSize: 11,
            color: 'var(--label2)',
            lineHeight: 1.45,
            textAlign: 'center',
            background: 'rgba(255,255,255,0.06)',
            padding: '6px 12px',
            borderRadius: 8,
            width: '100%',
          }}>
            💡 手机拍长小票推荐用<b>「系统相机」</b>自动对焦不卡顿；大图与 iPhone 照片会自动压缩上传
          </div>
        </div>
      </div>
    </div>
  )
}
