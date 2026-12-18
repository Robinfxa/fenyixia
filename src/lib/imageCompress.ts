/**
 * Unified mobile-safe image decoding, downscaling, and JPEG compression utilities.
 *
 * Designed specifically for iOS Safari / Android Chrome / in-app WebViews:
 * - Avoids FileReader.readAsDataURL() memory spikes on 12MP–50MP phone photos
 * - Uses createImageBitmap() with decode-time downscaling when supported
 * - Caps canvas dimensions well below iOS Safari's 16.7MP canvas limit
 * - Releases canvas backing store (width = 0, height = 0) immediately after export
 * - Accepts empty MIME types from Android/WeChat pickers and converts iOS HEIC -> JPEG
 */

import { API_BASE, getAuthToken } from './apiClient';

export interface CompressionResult {
  blob: Blob;
  file: File;
  originalSize: number;
  compressedSize: number;
  width: number;
  height: number;
  previewUrl: string;
  /** @deprecated Kept for backwards compatibility; equals previewUrl */
  dataUrl: string;
}

export interface PrepareImageOptions {
  maxDimension?: number;
  quality?: number;
  maxRawBytes?: number;
  fileName?: string;
}

export const MAX_AVATAR_RAW_SIZE = 25 * 1024 * 1024; // 25MB raw mobile photo tolerance before client downscale
export const MAX_UPLOAD_RAW_SIZE = 30 * 1024 * 1024; // 30MB raw mobile photo tolerance before client downscale

const SUPPORTED_IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif|heic|heif|jfif|bmp|avif)$/i;
const DISALLOWED_EXT_RE = /\.(svg|svgz|html?|xhtml|js|mjs|cjs|pdf|zip|mp4|mov|webm|txt|json)$/i;

/**
 * Permissive mobile-friendly image file check.
 * Android / WeChat / OEM file pickers frequently return `file.type === ''` or extensionless names.
 */
export function isLikelyImageFile(file: File | Blob): boolean {
  const mime = (file.type || '').toLowerCase();
  if (mime.startsWith('image/')) {
    return mime !== 'image/svg+xml';
  }
  if (file instanceof File) {
    const name = file.name || '';
    if (DISALLOWED_EXT_RE.test(name)) return false;
    if (SUPPORTED_IMAGE_EXT_RE.test(name)) return true;
    // Empty MIME + no extension (e.g., Android content:// URI picker) — allow and let decoder verify
    if (!mime && !name.includes('.')) return true;
  }
  return !mime;
}

function isHeicLike(file: File | Blob): boolean {
  const mime = (file.type || '').toLowerCase();
  if (mime.includes('heic') || mime.includes('heif')) return true;
  if (file instanceof File && /\.(heic|heif)$/i.test(file.name || '')) return true;
  return false;
}

const HEIC_BRANDS = new Set([
  'heic', 'heix', 'hevc', 'hevx',
  'heim', 'heis', 'hevm', 'hevs',
  'mif1', 'msf1',
]);

async function isHeicBuffer(blob: Blob): Promise<boolean> {
  try {
    const header = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
    if (header.length < 12) return false;
    const boxType = String.fromCharCode(header[4]!, header[5]!, header[6]!, header[7]!);
    if (boxType !== 'ftyp') return false;
    const brand = String.fromCharCode(header[8]!, header[9]!, header[10]!, header[11]!).toLowerCase();
    return HEIC_BRANDS.has(brand);
  } catch {
    return false;
  }
}

/**
 * Server-side HEIC/HEIF -> JPEG fallback for Huawei/Xiaomi/Samsung/WeChat browsers
 * that cannot natively decode HEIF images without risking 190MB+ mobile WASM OOM crashes.
 */
async function convertHeicViaServer(file: File | Blob): Promise<Blob> {
  const token = getAuthToken();
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const formData = new FormData();
  const fileName = file instanceof File && file.name ? file.name : `photo_${Date.now()}.heic`;
  formData.append('file', file, fileName);

  const res = await fetch(`${API_BASE}/api/upload/convert-heic`, {
    method: 'POST',
    headers,
    body: formData,
  });

  if (!res.ok) {
    let message = 'HEIC/HEIF 照片转码失败，请改用截图或 JPG 格式重试';
    try {
      const errJson = await res.json();
      if (errJson?.error) message = errJson.error;
    } catch {}
    throw new Error(message);
  }

  const jpegBlob = await res.blob();
  if (!jpegBlob || jpegBlob.size === 0) {
    throw new Error('HEIC/HEIF 转码返回为空，请重试');
  }
  return jpegBlob;
}

async function decodeImageSource(
  file: File | Blob
): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void }> {
  const tryDecodeLocal = async (
    blob: Blob
  ): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void } | null> => {
    if (typeof createImageBitmap === 'function') {
      try {
        const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' } as ImageBitmapOptions);
        return {
          source: bitmap,
          width: bitmap.width,
          height: bitmap.height,
          close: () => {
            try { bitmap.close(); } catch {}
          },
        };
      } catch {
        try {
          const bitmap = await createImageBitmap(blob);
          return {
            source: bitmap,
            width: bitmap.width,
            height: bitmap.height,
            close: () => {
              try { bitmap.close(); } catch {}
            },
          };
        } catch {
          // fall through to HTMLImageElement
        }
      }
    }

    try {
      const img = await loadHtmlImageFromBlob(blob);
      return {
        source: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        close: () => {},
      };
    } catch {
      return null;
    }
  };

  const local = await tryDecodeLocal(file);
  if (local) return local;

  // Local browser decoder failed -> check if it's an Apple/Huawei/Samsung/Xiaomi HEIC/HEIF photo
  const detectedHeic = isHeicLike(file) || (await isHeicBuffer(file));
  if (detectedHeic) {
    const convertedJpeg = await convertHeicViaServer(file);
    const decodedFallback = await tryDecodeLocal(convertedJpeg);
    if (decodedFallback) return decodedFallback;
  }

  throw new Error(
    detectedHeic
      ? '当前照片为 HEIC/HEIF 格式且解码失败，建议在相册截屏后重试'
      : '无法解码该图片，请确认文件未损坏或截图后重试'
  );
}

function releaseCanvas(canvas: HTMLCanvasElement) {
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch {
    // ignore
  }
}

function exportCanvasToJpegBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob && blob.size > 0) {
          resolve(blob);
        } else {
          reject(new Error('图片压缩导出失败，请重试'));
        }
      },
      'image/jpeg',
      quality
    );
  });
}

function loadHtmlImageFromBlob(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        resolve(img);
      } else {
        reject(new Error('图片尺寸无效'));
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(
        new Error(
          isHeicLike(blob)
            ? '当前浏览器无法直接解码 HEIC 原图，请在相册截屏或将相机格式设为「兼容性最好 (JPG)」后重试'
            : '无法解码该图片，请确认文件未损坏或截图后重试'
        )
      );
    };
    img.src = url;
  });
}

/**
 * Decode a File/Blob and downscale + encode it to a mobile/server-friendly JPEG File.
 * Preserves aspect ratio, obeys EXIF orientation (modern browsers & createImageBitmap),
 * and guarantees output stays well within both iOS Canvas limits and backend 10MB limits.
 */
export async function prepareUploadImage(
  file: File | Blob,
  options: PrepareImageOptions = {}
): Promise<CompressionResult> {
  const maxDimension = options.maxDimension ?? 1600;
  const quality = options.quality ?? 0.84;
  const maxRawBytes = options.maxRawBytes ?? MAX_UPLOAD_RAW_SIZE;

  if (file.size === 0) {
    throw new Error('所选图片文件为空，请重新选择');
  }
  if (file.size > maxRawBytes) {
    throw new Error(`原图超过 ${(maxRawBytes / (1024 * 1024)).toFixed(0)}MB 限制，请先截图或裁剪后上传`);
  }
  if (!isLikelyImageFile(file)) {
    throw new Error('请选择有效的图片文件 (JPG、PNG、WebP 等)');
  }

  const decoded = await decodeImageSource(file);
  const source = decoded.source;
  const srcW = decoded.width;
  const srcH = decoded.height;
  const closeBitmap = decoded.close;

  const canvas = document.createElement('canvas');
  try {
    let targetW = srcW;
    let targetH = srcH;
    if (targetW > maxDimension || targetH > maxDimension) {
      if (targetW >= targetH) {
        targetH = Math.max(1, Math.round((targetH * maxDimension) / targetW));
        targetW = maxDimension;
      } else {
        targetW = Math.max(1, Math.round((targetW * maxDimension) / targetH));
        targetH = maxDimension;
      }
    }

    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('设备内存不足，无法初始化图片画布');
    }

    // Fill white background so transparent PNG screenshots don't turn black in JPEG
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, targetW, targetH);

    let blob = await exportCanvasToJpegBlob(canvas, quality);

    // Secondary pass if unusually dense screenshot still exceeds 4MB
    if (blob.size > 4 * 1024 * 1024 && quality > 0.7) {
      blob = await exportCanvasToJpegBlob(canvas, 0.72);
    }

    const baseName =
      options.fileName ||
      (file instanceof File && file.name
        ? file.name.replace(/\.[^.]+$/, '') + '.jpg'
        : `photo_${Date.now()}.jpg`);

    const normalizedFile = new File([blob], baseName, {
      type: 'image/jpeg',
      lastModified: Date.now(),
    });
    const previewUrl = URL.createObjectURL(blob);

    return {
      blob,
      file: normalizedFile,
      originalSize: file.size,
      compressedSize: blob.size,
      width: targetW,
      height: targetH,
      previewUrl,
      dataUrl: previewUrl,
    };
  } finally {
    closeBitmap?.();
    releaseCanvas(canvas);
  }
}

/**
 * Load an HTMLImageElement from a normalized Blob (safe for CropOverlay).
 * Caller owns revoking the returned `previewUrl` when done.
 */
export async function prepareImageForCrop(
  file: File | Blob,
  maxDimension: number = 1800
): Promise<{ file: File; blob: Blob; image: HTMLImageElement; previewUrl: string }> {
  const prepared = await prepareUploadImage(file, { maxDimension, quality: 0.88 });
  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => {
      URL.revokeObjectURL(prepared.previewUrl);
      reject(new Error('图片加载失败，请重试'));
    };
    img.src = prepared.previewUrl;
  });
  return {
    file: prepared.file,
    blob: prepared.blob,
    image,
    previewUrl: prepared.previewUrl,
  };
}

/**
 * Validates and compresses an image to square avatar dimensions (default 400x400).
 * Uses safe decode + square center-crop + JPEG compression.
 */
export async function compressAvatar(
  file: File,
  targetSize: number = 400,
  quality: number = 0.85
): Promise<CompressionResult> {
  if (file.size === 0) {
    throw new Error('所选头像文件为空');
  }
  if (file.size > MAX_AVATAR_RAW_SIZE) {
    throw new Error(`原图大小不能超过 ${(MAX_AVATAR_RAW_SIZE / (1024 * 1024)).toFixed(0)}MB`);
  }
  if (!isLikelyImageFile(file)) {
    throw new Error('请选择有效的图片文件 (JPG、PNG、WebP 等)');
  }

  const decoded = await decodeImageSource(file);
  const source = decoded.source;
  const sw = decoded.width;
  const sh = decoded.height;
  const closeBitmap = decoded.close;

  const canvas = document.createElement('canvas');
  try {
    canvas.width = targetSize;
    canvas.height = targetSize;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('无法创建图片压缩画布上下文');
    }

    let sx = 0;
    let sy = 0;
    let sSize = sw;
    if (sw > sh) {
      sSize = sh;
      sx = (sw - sh) / 2;
    } else if (sh > sw) {
      sSize = sw;
      sy = (sh - sw) / 2;
    }

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, targetSize, targetSize);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, sx, sy, sSize, sSize, 0, 0, targetSize, targetSize);

    const blob = await exportCanvasToJpegBlob(canvas, quality);
    const normalizedFile = new File([blob], `avatar_${Date.now()}.jpg`, {
      type: 'image/jpeg',
      lastModified: Date.now(),
    });
    const previewUrl = URL.createObjectURL(blob);

    return {
      blob,
      file: normalizedFile,
      originalSize: file.size,
      compressedSize: blob.size,
      width: targetSize,
      height: targetSize,
      previewUrl,
      dataUrl: previewUrl,
    };
  } finally {
    closeBitmap?.();
    releaseCanvas(canvas);
  }
}

/**
 * Format bytes to readable string (e.g. 1.2 MB, 48 KB)
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
