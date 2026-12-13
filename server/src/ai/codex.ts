import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { LunaMessage, LunaResponse, CallLunaOptions } from './openai.js';

const SAFE_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'CODEX_HOME',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
];

export function getCodexDir(): string {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  if (!fs.existsSync(codexHome)) {
    fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  }
  return codexHome;
}

function getIsolatedSandboxWorkdir(): string {
  const workdir = path.join(os.tmpdir(), 'fenyixia_codex_sandbox');
  if (!fs.existsSync(workdir)) {
    fs.mkdirSync(workdir, { recursive: true, mode: 0o700 });
  }
  return workdir;
}

function buildMinimalChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV_KEYS) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  return env;
}

function writeAuthJsonAtomic(authPath: string, authData: any): void {
  const tmpPath = `${authPath}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  fs.writeFileSync(tmpPath, JSON.stringify(authData, null, 2), { mode: 0o600 });
  fs.renameSync(tmpPath, authPath);
}

export async function isCodexCliAvailable(): Promise<boolean> {
  try {
    const whichCmd = process.platform === 'win32' ? 'where' : 'which';
    const result = spawn(whichCmd, ['codex'], { stdio: 'pipe' });
    return await new Promise<boolean>((resolve) => {
      result.on('close', (code) => resolve(code === 0));
      result.on('error', () => resolve(false));
    });
  } catch {
    return false;
  }
}

/**
 * Sync ~/.codex/auth.json tokens back into DuckDB system_settings
 * whenever Codex CLI refreshes or updates its session tokens.
 */
export async function syncDbFromCodexAuth(authData?: any): Promise<boolean> {
  try {
    const codexDir = getCodexDir();
    const authPath = path.join(codexDir, 'auth.json');
    if (!authData) {
      if (!fs.existsSync(authPath)) return false;
      const raw = fs.readFileSync(authPath, 'utf8');
      authData = JSON.parse(raw);
    }
    const tokens = authData?.tokens;
    if (!tokens?.access_token) return false;

    await db.run(
      `INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES ('openai_token', ?, CURRENT_TIMESTAMP)`,
      tokens.access_token
    );
    if (tokens.refresh_token) {
      await db.run(
        `INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES ('openai_refresh_token', ?, CURRENT_TIMESTAMP)`,
        tokens.refresh_token
      );
    }
    if (tokens.id_token) {
      await db.run(
        `INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES ('openai_id_token', ?, CURRENT_TIMESTAMP)`,
        tokens.id_token
      );
    }
    return true;
  } catch (err) {
    console.warn('[Codex] Failed to sync auth from auth.json to DB:', err);
    return false;
  }
}

/**
 * Sync ChatGPT Codex OAuth token from DuckDB into ~/.codex/auth.json
 */
export async function syncCodexAuthFromDb(force = false): Promise<boolean> {
  try {
    const codexDir = getCodexDir();
    const authPath = path.join(codexDir, 'auth.json');

    if (!force && fs.existsSync(authPath)) {
      try {
        const raw = fs.readFileSync(authPath, 'utf8');
        const currentAuth = JSON.parse(raw);
        if (currentAuth?.tokens?.access_token) {
          await syncDbFromCodexAuth(currentAuth);
          return true;
        }
      } catch {
        // Re-create from DB if corrupted
      }
    }

    const rows = await db.query<{ key: string; value: string }>(
      "SELECT key, value FROM system_settings WHERE key IN ('openai_token', 'openai_refresh_token', 'openai_id_token', 'openai_account_email', 'openai_auth_mode')"
    );
    let token = '';
    let refreshToken = '';
    let idToken = '';
    let authMode = '';
    for (const r of rows) {
      if (r.key === 'openai_token') token = r.value;
      if (r.key === 'openai_refresh_token') refreshToken = r.value;
      if (r.key === 'openai_id_token') idToken = r.value;
      if (r.key === 'openai_auth_mode') authMode = r.value;
    }

    if (!token || authMode !== 'codex_oauth') {
      return false;
    }

    let accountId = '';
    try {
      const parts = token.split('.');
      if (parts[1]) {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString());
        accountId = payload['https://api.openai.com/auth']?.chatgpt_account_id || '';
      }
    } catch {}

    const authData = {
      OPENAI_API_KEY: null,
      auth_mode: 'chatgpt',
      last_refresh: new Date().toISOString(),
      tokens: {
        access_token: token,
        account_id: accountId || undefined,
        id_token: idToken || undefined,
        refresh_token: refreshToken || undefined,
      },
    };

    writeAuthJsonAtomic(authPath, authData);
    return true;
  } catch (err) {
    console.warn('[Codex] Failed to sync auth from DB:', err);
    return false;
  }
}

/**
 * Execute prompt via official OpenAI Codex CLI runtime inside a strict read-only sandbox
 * with isolated working directory and stripped environment secrets.
 */
export async function callCodex(
  messages: LunaMessage[],
  model?: string,
  options?: CallLunaOptions
): Promise<LunaResponse> {
  await syncCodexAuthFromDb();

  const tempFiles: string[] = [];
  const imageFiles: string[] = [];
  let promptText = '【系统安全约束】：本次任务为纯文本/图像结构化解析任务，严禁调用任何本地 shell 命令、文件读取或外部工具，仅根据下方输入直接回答。\n';

  for (const m of messages) {
    if (typeof m.content === 'string') {
      promptText += `\n[${m.role.toUpperCase()}]:\n${m.content}\n`;
    } else if (Array.isArray(m.content)) {
      promptText += `\n[${m.role.toUpperCase()}]:\n`;
      for (const part of m.content) {
        if (part.type === 'text') {
          promptText += `${part.text}\n`;
        } else if (part.type === 'image_url' && part.image_url?.url) {
          const rawUrl = part.image_url.url;
          if (rawUrl.startsWith('data:image/')) {
            const matches = rawUrl.match(/^data:image\/([a-zA-Z0-9]+);base64,(.+)$/);
            if (matches) {
              const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
              const base64Data = matches[2];
              const tempImg = path.join(os.tmpdir(), `codex_img_${crypto.randomUUID()}.${ext}`);
              fs.writeFileSync(tempImg, Buffer.from(base64Data, 'base64'), { mode: 0o600 });
              tempFiles.push(tempImg);
              imageFiles.push(tempImg);
            }
          }
        }
      }
    }
  }

  if (options?.jsonMode) {
    promptText += '\n\n【重要要求】：请严格直接输出纯 JSON 数据，禁止包含任何 markdown 标记、代码块 ```json 或额外说明文字。';
  }

  const outputFile = path.join(os.tmpdir(), `codex_out_${crypto.randomUUID()}.txt`);
  tempFiles.push(outputFile);

  const sandboxWorkdir = getIsolatedSandboxWorkdir();
  const targetModel = model || 'gpt-5.6-luna';
  const args = [
    'exec',
    '--ephemeral',
    '--skip-git-repo-check',
    '--ignore-user-config',
    '--ignore-rules',
    '-s',
    'read-only',
    '-C',
    sandboxWorkdir,
    '-c',
    'shell_environment_policy.inherit="none"',
    '-c',
    'model_reasoning_effort="none"',
    '-m',
    targetModel,
    '-o',
    outputFile,
  ];

  for (const img of imageFiles) {
    args.push('-i', img);
  }
  args.push('-');

  const startTime = Date.now();

  return new Promise<LunaResponse>((resolve, reject) => {
    console.log(`[Codex] Spawning sandboxed codex exec for model=${targetModel}, images=${imageFiles.length}, promptLen=${promptText.length}`);

    const proc = spawn('codex', args, {
      cwd: sandboxWorkdir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildMinimalChildEnv(),
    });

    let stdoutData = '';
    let stderrData = '';
    let forceKillTimer: NodeJS.Timeout | null = null;

    const timeout = setTimeout(() => {
      proc.kill('SIGTERM');
      forceKillTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {}
      }, 5_000);
      forceKillTimer.unref();
      cleanupTempFiles(tempFiles);
      reject(new Error('Codex 模型识别响应超时（超过 180 秒）'));
    }, 180_000);

    proc.stdout.on('data', (chunk) => {
      stdoutData += chunk.toString();
    });

    proc.stderr.on('data', (chunk) => {
      stderrData += chunk.toString();
    });

    proc.on('error', (err: any) => {
      clearTimeout(timeout);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      cleanupTempFiles(tempFiles);
      if (err.code === 'ENOENT') {
        reject(new Error('服务器未找到 codex 命令，请先运行: npm install -g @openai/codex'));
      } else {
        reject(new Error(`启动 Codex 进程失败: ${err.message}`));
      }
    });

    proc.on('close', async (code) => {
      clearTimeout(timeout);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      let content = '';

      if (fs.existsSync(outputFile)) {
        try {
          content = fs.readFileSync(outputFile, 'utf8').trim();
        } catch {}
      }

      cleanupTempFiles(tempFiles);
      await syncDbFromCodexAuth();

      const duration = Date.now() - startTime;
      console.log(`[Codex] Process exited code=${code}, elapsed=${duration}ms, outputChars=${content.length}`);

      if (content) {
        resolve({
          content,
          usage: {
            prompt_tokens: Math.ceil(promptText.length / 4),
            completion_tokens: Math.ceil(content.length / 4),
            total_tokens: Math.ceil((promptText.length + content.length) / 4),
          },
          model: targetModel,
        });
        return;
      }

      const combinedErr = (stderrData + '\n' + stdoutData).trim();

      const isRevokedToken =
        stderrData.includes('refresh_token_reused') ||
        stderrData.includes('Your refresh token has already been used');

      const isAuthError =
        isRevokedToken ||
        stderrData.includes('Provided authentication token is expired') ||
        stderrData.includes('Please log out and sign in again');

      if (isAuthError) {
        if (isRevokedToken) {
          try {
            const codexDir = getCodexDir();
            const authPath = path.join(codexDir, 'auth.json');
            if (fs.existsSync(authPath)) fs.unlinkSync(authPath);
          } catch {}
        }

        reject(
          new Error(
            'OpenAI Codex 授权已过期（或已被刷新）。请管理员前往「管理后台 (/admin)」的 OpenAI/Codex 设置中，点击重新获取设备码并完成一次授权绑定。'
          )
        );
        return;
      }

      if (combinedErr.includes("You've hit your usage limit") || combinedErr.includes('usage limit')) {
        reject(new Error('当前 ChatGPT Codex 配额已达上限，请稍后再试或在 ChatGPT 检查订阅状态'));
      } else if (combinedErr.includes('not supported when using Codex with a ChatGPT account')) {
        reject(new Error(`模型 ${targetModel} 在 ChatGPT 账户模式下不支持，建议使用 gpt-5.6-luna`));
      } else {
        reject(new Error(`Codex 执行失败 (退出码 ${code}): ${(combinedErr || '未获取到模型输出').slice(0, 400)}`));
      }
    });

    proc.stdin.write(promptText);
    proc.stdin.end();
  });
}

function cleanupTempFiles(files: string[]) {
  for (const f of files) {
    try {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    } catch {}
  }
}
