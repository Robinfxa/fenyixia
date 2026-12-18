/**
 * Mobile vendor & browser compatibility utilities targeting:
 * - Apple (iOS Safari / WKWebView / iPhone Pro multi-lens & HEIC)
 * - Samsung (Samsung Internet / One UI / Galaxy Ultra ultra-wide camera & Force Dark Mode)
 * - Xiaomi (Mi Browser / HyperOS / MIUI WebView capture & video freeze quirks)
 * - Huawei (Huawei Browser / HarmonyOS / ArkWeb multi-lens & HEIF)
 */

export interface MobileEnvInfo {
  isIOS: boolean;
  isAndroid: boolean;
  isWeChat: boolean;
  isSamsung: boolean;
  isSamsungInternet: boolean;
  isXiaomi: boolean;
  isMiBrowser: boolean;
  isHuawei: boolean;
  isHuaweiBrowser: boolean;
  isInAppWebView: boolean;
}

let cachedEnv: MobileEnvInfo | null = null;

export function getMobileEnv(): MobileEnvInfo {
  if (cachedEnv) return cachedEnv;
  if (typeof navigator === 'undefined') {
    return {
      isIOS: false,
      isAndroid: false,
      isWeChat: false,
      isSamsung: false,
      isSamsungInternet: false,
      isXiaomi: false,
      isMiBrowser: false,
      isHuawei: false,
      isHuaweiBrowser: false,
      isInAppWebView: false,
    };
  }

  const ua = navigator.userAgent || '';
  const platform = navigator.platform || '';
  const maxTouch = navigator.maxTouchPoints || 0;

  // Detect iPhone / iPad (including iPadOS 13+ reporting MacIntel with touch points)
  const isIOS =
    /iPad|iPhone|iPod/i.test(ua) ||
    (platform === 'MacIntel' && maxTouch > 1);
  const isAndroid = /Android/i.test(ua);
  const isWeChat = /MicroMessenger/i.test(ua);

  const isSamsungInternet = /SamsungBrowser/i.test(ua);
  const isSamsung = isSamsungInternet || /\bSM-[A-Z0-9]+|\bSamsung\b/i.test(ua);

  const isMiBrowser = /MiuiBrowser|XiaoMi\/MiuiBrowser/i.test(ua);
  const isXiaomi =
    isMiBrowser ||
    /\b(MI\s|MIX\s|Redmi|POCO|Xiaomi|M2\d{3}|2\d{4}[A-Z0-9]{3,})\b/i.test(ua);

  const isHuaweiBrowser = /HuaweiBrowser|HBPC|Petal/i.test(ua);
  const isHuawei =
    isHuaweiBrowser ||
    /HarmonyOS|OpenHarmony|HMSCore|HUAWEI|HONOR|\b(ELS|NOH|ABR|DCO|ALN|BRA|PGT|VOG|ELE|ANA|CET|LIO|TAS)-/i.test(ua);

  // Embedded WebViews (WKWebView without Safari token, Android WebView `; wv`, WeChat/QQ/Alipay/DingTalk)
  const isInAppWebView =
    isWeChat ||
    /\bwv\b|WebView|QQ\/|AlipayClient|DingTalk|ArkWeb/i.test(ua) ||
    (isIOS && !/Safari\//i.test(ua));

  cachedEnv = {
    isIOS,
    isAndroid,
    isWeChat,
    isSamsung,
    isSamsungInternet,
    isXiaomi,
    isMiBrowser,
    isHuawei,
    isHuaweiBrowser,
    isInAppWebView,
  };
  return cachedEnv;
}

/**
 * Optimal `accept` attribute for `<input type="file">`:
 * - On iOS Safari/WKWebView: explicit `image/jpeg,image/png,image/webp` triggers iOS Photos'
 *   built-in hardware HEIC -> JPEG transcoding before handing the file to JS.
 * - On Android (Samsung / Xiaomi / Huawei / WeChat): `image/*` prevents OEM pickers and
 *   Android 14+ Photo Picker from greying out valid camera/gallery items.
 */
export function getImageAcceptAttr(): string {
  const { isIOS } = getMobileEnv();
  return isIOS ? 'image/jpeg,image/png,image/webp' : 'image/*';
}

/**
 * Whether `<input type="file" capture="environment">` is safe to attach.
 * Known Xiaomi Mi Browser / older MIUI WebView bug: combining `accept="image/*"` with
 * `capture="environment"` can deadlock or crash the intent chooser; omitting `capture`
 * lets HyperOS/MIUI present its reliable native "Camera / Gallery" picker instead.
 */
export function shouldUseCaptureAttribute(): boolean {
  const { isMiBrowser, isXiaomi, isInAppWebView } = getMobileEnv();
  if (isMiBrowser) return false;
  if (isXiaomi && isInAppWebView) return false;
  return true;
}

/**
 * Keep CSS `--app-height` synced with `window.visualViewport.height`.
 * Bridges iOS Safari (which ignores `interactive-widget=resizes-content`) and
 * Android OEM browsers (Samsung One UI / Xiaomi HyperOS / Huawei HarmonyOS) when
 * virtual keyboards or dynamic address bars resize the visible viewport.
 */
export function initMobileViewportSync(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {};
  }

  let rafId = 0;
  const applyHeight = () => {
    rafId = 0;
    const vv = window.visualViewport;
    const height = vv ? Math.round(vv.height) : window.innerHeight;
    if (height > 100) {
      document.documentElement.style.setProperty('--app-height', `${height}px`);
    }
  };

  const scheduleApply = () => {
    if (rafId) return;
    rafId = window.requestAnimationFrame(applyHeight);
  };

  applyHeight();

  const vv = window.visualViewport;
  vv?.addEventListener('resize', scheduleApply);
  vv?.addEventListener('scroll', scheduleApply);
  window.addEventListener('orientationchange', scheduleApply);
  window.addEventListener('resize', scheduleApply);

  return () => {
    if (rafId) window.cancelAnimationFrame(rafId);
    vv?.removeEventListener('resize', scheduleApply);
    vv?.removeEventListener('scroll', scheduleApply);
    window.removeEventListener('orientationchange', scheduleApply);
    window.removeEventListener('resize', scheduleApply);
  };
}

export interface RearCameraCandidate {
  deviceId: string;
  label: string;
  score: number;
}

const REAR_CAMERA_RE = /back|rear|environment|后置|背面|后摄|trasera|arrière|rück/i;
const FRONT_CAMERA_RE = /front|user|face|selfie|前置|正面|前摄/i;
const AVOID_LENS_RE = /ultra|ultrawide|ultra-wide|\buw\b|0\.5x|0\.6x|macro|微距|tele|telephoto|zoom|长焦|periscope|潜望|depth|tof|infrared|\bir\b|mono|monochrome/i;
const MAIN_LENS_RE = /main|primary|wide|1x|主摄|标准|camera2\s*0|facing\s*back/i;

/**
 * Inspect enumerated videoinput devices and rank rear cameras so multi-lens phones
 * (Samsung Galaxy Ultra, iPhone Pro, Xiaomi Ultra, Huawei Mate/Pura) prefer the
 * 1x main rear lens instead of an ultra-wide (0.5x), macro, or telephoto sensor.
 */
export function rankRearCameras(devices: MediaDeviceInfo[]): RearCameraCandidate[] {
  const videoInputs = devices.filter((d) => d.kind === 'videoinput' && d.deviceId);
  const candidates: RearCameraCandidate[] = [];

  for (let idx = 0; idx < videoInputs.length; idx++) {
    const dev = videoInputs[idx]!;
    const label = (dev.label || '').trim();
    if (!label) continue;
    if (FRONT_CAMERA_RE.test(label) && !REAR_CAMERA_RE.test(label)) continue;
    if (!REAR_CAMERA_RE.test(label) && videoInputs.length > 1) continue;

    let score = 10;
    if (MAIN_LENS_RE.test(label)) score += 20;
    if (/camera2\s*0\b|camera\s*0\b/i.test(label)) score += 15;
    if (AVOID_LENS_RE.test(label)) score -= 40;
    // Slight preference for earlier rear device ID (on Android/Huawei, device 0 is usually the primary wide lens)
    score -= idx * 0.5;

    candidates.push({
      deviceId: dev.deviceId,
      label,
      score,
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}
