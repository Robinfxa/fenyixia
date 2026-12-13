import dns from 'node:dns/promises';
import net from 'node:net';
import { db } from '../db/index.js';
import { refreshCodexAccessToken } from './codexAuth.js';
import { callCodex } from './codex.js';

/**
 * OpenAI 5.6luna Client with Provider Routing (Codex CLI / HTTP API)
 */

export interface LunaMessageContentPartText {
  type: 'text';
  text: string;
}

export interface LunaMessageContentPartImage {
  type: 'image_url';
  image_url: {
    url: string; // "data:image/jpeg;base64,..." or URL
  };
}

export type LunaContentPart = LunaMessageContentPartText | LunaMessageContentPartImage;

export interface LunaMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | LunaContentPart[];
}

export interface LunaResponse {
  content: string;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  model: string;
}

const OFFICIAL_OPENAI_BASE_URL = 'https://api.openai.com/v1';

function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.toLowerCase().replace(/^::ffff:/, '');
  if (net.isIPv4(clean)) {
    const parts = clean.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // Cloud IMDS link-local
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }
  if (net.isIPv6(ip)) {
    const norm = ip.toLowerCase();
    if (norm === '::1' || norm === '::') return true;
    if (norm.startsWith('fc') || norm.startsWith('fd')) return true; // Unique local
    if (norm.startsWith('fe8') || norm.startsWith('fe9') || norm.startsWith('fea') || norm.startsWith('feb')) {
      return true; // Link-local
    }
    return false;
  }
  return true;
}

/**
 * Validate custom OpenAI-compatible base_url to block SSRF to localhost / private networks / IMDS.
 */
export async function validateSafeBaseUrl(rawUrl: string): Promise<string> {
  const trimmed = (rawUrl || OFFICIAL_OPENAI_BASE_URL).trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('无效的 Base URL 格式');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('安全策略要求自定义 Base URL 必须使用 https:// 协议');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Base URL 不允许包含内嵌账号密码');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new Error('安全策略禁止将 Base URL 指向本地或内网主机');
  }

  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new Error('安全策略禁止将 Base URL 指向环回、内网或保留 IP 地址');
    }
  } else {
    const records = await dns.lookup(hostname, { all: true });
    if (!records.length) {
      throw new Error(`无法解析 Base URL 域名: ${hostname}`);
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        throw new Error('安全策略禁止将 Base URL 指向解析到内网或环回地址的域名');
      }
    }
  }

  return trimmed;
}

export function normalizeModelName(model?: string): string {
  if (!model) return 'gpt-5.6-luna';
  const trimmed = model.trim();
  if (trimmed === '5.6luna' || trimmed === '5.6-luna' || trimmed === 'luna') {
    return 'gpt-5.6-luna';
  }
  if (trimmed === '4o') return 'gpt-4o';
  if (trimmed === '4o-mini') return 'gpt-4o-mini';
  return trimmed;
}

export interface SystemOpenAiConfig {
  token: string;
  model: string;
  baseUrl: string;
  authMode: 'codex_oauth' | 'api_key' | 'env' | 'none';
  accountEmail?: string;
  source: 'db' | 'env' | 'none';
}

export async function getSystemOpenAiConfig(): Promise<SystemOpenAiConfig> {
  const envBaseUrl = (process.env.OPENAI_BASE_URL || OFFICIAL_OPENAI_BASE_URL).trim().replace(/\/+$/, '');
  try {
    const rows = await db.query<{ key: string; value: string }>(
      "SELECT key, value FROM system_settings WHERE key IN ('openai_token', 'openai_model', 'openai_auth_mode', 'openai_account_email', 'openai_base_url')"
    );
    let dbToken = '';
    let dbModel = '';
    let dbBaseUrl = '';
    let dbAuthMode: any = 'api_key';
    let dbEmail = '';
    for (const r of rows) {
      if (r.key === 'openai_token') dbToken = r.value;
      if (r.key === 'openai_model') dbModel = r.value;
      if (r.key === 'openai_base_url') dbBaseUrl = r.value;
      if (r.key === 'openai_auth_mode') dbAuthMode = r.value;
      if (r.key === 'openai_account_email') dbEmail = r.value;
    }
    if (dbToken || dbAuthMode === 'codex_oauth') {
      return {
        token: dbToken,
        model: normalizeModelName(dbModel),
        baseUrl: (dbBaseUrl || envBaseUrl).replace(/\/+$/, ''),
        authMode: dbAuthMode || 'api_key',
        accountEmail: dbEmail || undefined,
        source: 'db',
      };
    }
  } catch {
    // ignore if table not ready
  }

  const envToken =
    process.env.OPENAI_OAUTH_TOKEN || process.env.OPENAI_SESSION_TOKEN || process.env.OPENAI_API_KEY || '';
  const envModel = process.env.OPENAI_MODEL || 'gpt-5.6-luna';
  if (envToken) {
    return {
      token: envToken,
      model: normalizeModelName(envModel),
      baseUrl: envBaseUrl,
      authMode: 'env',
      source: 'env',
    };
  }

  return {
    token: '',
    model: 'gpt-5.6-luna',
    baseUrl: envBaseUrl,
    authMode: 'none',
    source: 'none',
  };
}

export interface CallLunaOptions {
  jsonMode?: boolean;
}

/**
 * Standard HTTP call to OpenAI-compatible API endpoints
 */
export async function callOpenAiApi(
  messages: LunaMessage[],
  token: string,
  model: string,
  baseUrl: string,
  options?: CallLunaOptions
): Promise<LunaResponse> {
  const cleanBaseUrl = await validateSafeBaseUrl(baseUrl || OFFICIAL_OPENAI_BASE_URL);
  const endpoint = `${cleanBaseUrl}/chat/completions`;

  const requestBody: any = {
    model,
    messages,
    max_completion_tokens: 2500,
    max_tokens: 2500,
    temperature: 0.1,
  };
  if (options?.jsonMode) {
    requestBody.response_format = { type: 'json_object' };
  }

  let activeToken = token;
  let res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${activeToken}`,
    },
    body: JSON.stringify(requestBody),
    signal: AbortSignal.timeout(90_000),
  });

  // Only attempt Codex OAuth token refresh when talking to the official OpenAI endpoint
  if (res.status === 401 && cleanBaseUrl === OFFICIAL_OPENAI_BASE_URL) {
    try {
      const modeRow = await db.queryOne<{ value: string }>(
        "SELECT value FROM system_settings WHERE key = 'openai_auth_mode'"
      );
      const refreshRow = await db.queryOne<{ value: string }>(
        "SELECT value FROM system_settings WHERE key = 'openai_refresh_token'"
      );
      if (modeRow?.value === 'codex_oauth' && refreshRow?.value) {
        const refreshed = await refreshCodexAccessToken(refreshRow.value);
        if (refreshed?.access_token) {
          activeToken = refreshed.access_token;
          await db.run(
            `INSERT OR REPLACE INTO system_settings (key, value, updated_at)
             VALUES ('openai_token', ?, CURRENT_TIMESTAMP)`,
            refreshed.access_token
          );
          if (refreshed.refresh_token) {
            await db.run(
              `INSERT OR REPLACE INTO system_settings (key, value, updated_at)
               VALUES ('openai_refresh_token', ?, CURRENT_TIMESTAMP)`,
              refreshed.refresh_token
            );
          }
          res = await fetch(endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${activeToken}`,
            },
            body: JSON.stringify(requestBody),
            signal: AbortSignal.timeout(90_000),
          });
        }
      }
    } catch (refreshErr) {
      console.warn('OAuth token auto-refresh failed:', refreshErr);
    }
  }

  if (!res.ok) {
    const errText = (await res.text()).slice(0, 300);
    if (res.status === 401) {
      throw new Error(`OpenAI 鉴权失败 (401): Token 无效或已过期`);
    }
    throw new Error(`OpenAI 接口请求错误 (${res.status}): ${errText || res.statusText}`);
  }

  const data = await res.json();
  const choice = data.choices?.[0];
  const content = choice?.message?.content || '';

  return {
    content,
    usage: {
      prompt_tokens: data.usage?.prompt_tokens || 0,
      completion_tokens: data.usage?.completion_tokens || 0,
      total_tokens: data.usage?.total_tokens || 0,
    },
    model: data.model || model,
  };
}

/**
 * Main AI dispatcher: automatically routes between Codex CLI (ChatGPT subscription) and OpenAI HTTP API
 */
export async function callLuna(
  messages: LunaMessage[],
  customToken?: string,
  customModel?: string,
  options?: CallLunaOptions
): Promise<LunaResponse> {
  const sysConfig = await getSystemOpenAiConfig();
  const token = customToken || sysConfig.token;
  const model = normalizeModelName(customModel || sysConfig.model);

  if (sysConfig.authMode === 'codex_oauth' && !customToken) {
    return await callCodex(messages, model, options);
  }

  if (!token) {
    throw new Error('未配置 OpenAI 5.6luna 凭证。请管理员在「管理面板 (/admin)」中配置或进行 Codex 授权。');
  }

  return await callOpenAiApi(messages, token, model, sysConfig.baseUrl, options);
}
