import { Hono } from 'hono';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

import { authMiddleware } from '../middleware/auth.js';
import { rateLimit, getTrustedClientIp } from '../middleware/rateLimit.js';
import { AppEnv } from '../types.js';

export const uploadRoute = new Hono<AppEnv>();
uploadRoute.use('*', authMiddleware);
uploadRoute.use(
  '*',
  rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 40,
    message: '上传图片过于频繁，请稍后再试',
    keyGenerator: (c) => `upload:${c.get('userId') || getTrustedClientIp(c)}`,
  })
);

// Resolve uploads root directory reliably
export const UPLOADS_DIR = process.env.UPLOADS_DIR
  ? path.resolve(process.env.UPLOADS_DIR)
  : path.resolve(process.cwd(), 'uploads');

// Ensure upload subdirectories exist
async function ensureDirs() {
  await fs.mkdir(path.join(UPLOADS_DIR, 'receipts'), { recursive: true });
  await fs.mkdir(path.join(UPLOADS_DIR, 'proofs'), { recursive: true });
  await fs.mkdir(path.join(UPLOADS_DIR, 'avatars'), { recursive: true });
}
ensureDirs().catch(console.error);

// Block obviously dangerous non-image extensions; actual safety is enforced by magic-byte detection below.
export const BLOCKED_UPLOAD_EXTS = new Set([
  '.svg', '.svgz', '.html', '.htm', '.xhtml',
  '.js', '.mjs', '.cjs', '.php', '.sh', '.exe', '.bat',
]);
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10MB for standard uploads
const MAX_HEIC_CONVERT_BYTES = 18 * 1024 * 1024; // 18MB raw tolerance for HEIC/HEIF conversion

const HEIC_BRANDS = new Set([
  'heic', 'heix', 'hevc', 'hevx',
  'heim', 'heis', 'hevm', 'hevs',
  'mif1', 'msf1',
]);

export function isHeicBuffer(buffer: Buffer): boolean {
  if (buffer.length < 12) return false;
  const boxType = buffer.toString('ascii', 4, 8);
  if (boxType !== 'ftyp') return false;
  const majorBrand = buffer.toString('ascii', 8, 12).toLowerCase();
  if (HEIC_BRANDS.has(majorBrand)) return true;
  // Also scan compatible brands inside the ftyp box (up to first 64 bytes)
  const ftypSize = Math.min(buffer.length, Math.min(64, buffer.readUInt32BE(0)));
  for (let offset = 16; offset + 4 <= ftypSize; offset += 4) {
    const compat = buffer.toString('ascii', offset, offset + 4).toLowerCase();
    if (HEIC_BRANDS.has(compat)) return true;
  }
  return false;
}

export function detectImageExtension(buffer: Buffer): { ext: string; mime: string } | null {
  if (buffer.length < 12) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: '.jpg', mime: 'image/jpeg' };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { ext: '.png', mime: 'image/png' };
  }
  // GIF: GIF87a or GIF89a (47 49 46 38)
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) {
    return { ext: '.gif', mime: 'image/gif' };
  }
  // WEBP: RIFF....WEBP (52 49 46 46 ... 57 45 42 50)
  if (
    buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
    buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) {
    return { ext: '.webp', mime: 'image/webp' };
  }

  return null;
}

/**
 * Validate image bytes via magic numbers, and transparently transcode Apple/Huawei/Samsung/Xiaomi
 * HEIC/HEIF photos into standard JPEG so downstream viewers and browsers always render cleanly.
 */
export async function normalizeUploadedImageBuffer(
  buffer: Buffer
): Promise<{ buffer: Buffer; ext: string; mime: string } | null> {
  const detected = detectImageExtension(buffer);
  if (detected) {
    return { buffer, ext: detected.ext, mime: detected.mime };
  }

  if (isHeicBuffer(buffer)) {
    try {
      const mod: any = await import('heic-convert');
      const convert = mod.default || mod;
      const output = await convert({
        buffer,
        format: 'JPEG',
        quality: 0.88,
      });
      const jpegBuffer = Buffer.isBuffer(output) ? output : Buffer.from(output);
      if (jpegBuffer.length > 0 && detectImageExtension(jpegBuffer)?.ext === '.jpg') {
        return { buffer: jpegBuffer, ext: '.jpg', mime: 'image/jpeg' };
      }
    } catch (err) {
      console.error('[Upload] HEIC/HEIF conversion failed:', err);
      return null;
    }
  }

  return null;
}

/**
 * Safely delete an uploaded file under /uploads/... when replaced or orphaned.
 */
export async function safeDeleteUploadFile(relativeUrl?: string | null): Promise<void> {
  if (!relativeUrl || typeof relativeUrl !== 'string' || !relativeUrl.startsWith('/uploads/')) {
    return;
  }
  const cleanRel = relativeUrl.split('?')[0].replace(/^\/uploads\//, '');
  if (!cleanRel) return;

  const resolvedRoot = path.resolve(UPLOADS_DIR);
  const fullPath = path.resolve(resolvedRoot, path.normalize(cleanRel));
  if (!fullPath.startsWith(resolvedRoot + path.sep)) {
    return;
  }

  try {
    const stat = await fs.stat(fullPath);
    if (stat.isFile()) {
      await fs.unlink(fullPath);
    }
  } catch {
    // Ignore already removed files
  }
}

async function handleFileUpload(c: any, subDir: 'receipts' | 'proofs' | 'avatars' | '') {
  try {
    const body = await c.req.parseBody();
    const file = body['file'] || body['image'];

    if (!file || !(file instanceof File)) {
      return c.json({ error: 'No file uploaded or invalid file field' }, 400);
    }

    if (file.size > MAX_UPLOAD_BYTES) {
      return c.json({ error: '上传图片大小不能超过 10MB' }, 400);
    }

    const rawExt = path.extname(file.name).toLowerCase();
    if (rawExt && BLOCKED_UPLOAD_EXTS.has(rawExt)) {
      return c.json({ error: '不支持的文件类型，仅支持 JPG、PNG、WEBP、GIF 格式图片' }, 400);
    }

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    if (buffer.length > MAX_UPLOAD_BYTES) {
      return c.json({ error: '上传图片大小不能超过 10MB' }, 400);
    }

    const normalized = await normalizeUploadedImageBuffer(buffer);
    if (!normalized) {
      return c.json({ error: '无效的图片文件：文件内容与图片格式不匹配' }, 400);
    }

    const randomHex = crypto.randomBytes(12).toString('hex');
    const filename = `${Date.now()}-${randomHex}${normalized.ext}`;

    const targetDir = subDir ? path.join(UPLOADS_DIR, subDir) : UPLOADS_DIR;
    await fs.mkdir(targetDir, { recursive: true });

    const filePath = path.join(targetDir, filename);
    await fs.writeFile(filePath, normalized.buffer);

    const relativeUrl = subDir ? `/uploads/${subDir}/${filename}` : `/uploads/${filename}`;

    return c.json({
      success: true,
      url: relativeUrl,
      filename,
      size: normalized.buffer.length,
      mimeType: normalized.mime,
    });
  } catch (err: any) {
    console.error('File upload error:', err);
    return c.json({ error: 'Upload failed', details: err.message }, 500);
  }
}

// Upload receipt image
uploadRoute.post('/receipt', (c) => handleFileUpload(c, 'receipts'));

// Upload payment proof screenshot
uploadRoute.post('/proof', (c) => handleFileUpload(c, 'proofs'));

// Upload avatar image
uploadRoute.post('/avatar', (c) => handleFileUpload(c, 'avatars'));

// On-demand server-side HEIC/HEIF -> JPEG conversion for browsers without native HEIF decoding
// (Huawei HarmonyOS/EMUI, Xiaomi HyperOS/MIUI, Samsung Internet, Android Chrome, WeChat)
uploadRoute.post('/convert-heic', async (c) => {
  try {
    const body = await c.req.parseBody();
    const file = body['file'] || body['image'];

    if (!file || !(file instanceof File)) {
      return c.json({ error: '请先选择需要转换的图片文件' }, 400);
    }
    if (file.size === 0) {
      return c.json({ error: '图片文件为空' }, 400);
    }
    if (file.size > MAX_HEIC_CONVERT_BYTES) {
      return c.json({ error: 'HEIC/HEIF 原图超过 18MB，建议先截屏再上传' }, 400);
    }

    const rawExt = path.extname(file.name).toLowerCase();
    if (rawExt && BLOCKED_UPLOAD_EXTS.has(rawExt)) {
      return c.json({ error: '不支持的文件类型' }, 400);
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    if (buffer.length > MAX_HEIC_CONVERT_BYTES) {
      return c.json({ error: 'HEIC/HEIF 原图超过 18MB，建议先截屏再上传' }, 400);
    }

    const normalized = await normalizeUploadedImageBuffer(buffer);
    if (!normalized) {
      return c.json({ error: '无法解析该 HEIC/HEIF 图片，建议在相册截屏后上传' }, 400);
    }

    return new Response(new Uint8Array(normalized.buffer), {
      status: 200,
      headers: {
        'Content-Type': normalized.mime,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err: any) {
    console.error('[Upload] /convert-heic failed:', err);
    return c.json({ error: 'HEIC/HEIF 图片转码失败，请改用截图重试' }, 500);
  }
});

// Generic upload
uploadRoute.post('/', (c) => handleFileUpload(c, ''));
