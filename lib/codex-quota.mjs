import { execFileSync, spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DATA_DIR, loadSettings } from './core.mjs';
import { httpGetBuffer, resolveProxyUrl, resolveProxyWithSource } from './updater.mjs';

export const CODEX_QUOTA_CACHE_PATH = join(DATA_DIR, 'codex-quota-cache.json');
const CODEX_HOME_DIR = process.env.CODEX_HOME
  ? process.env.CODEX_HOME.trim()
  : join(homedir(), '.codex');
const CODEX_AUTH_PATH = join(CODEX_HOME_DIR, 'auth.json');
const CODEX_SESSIONS_DIR = join(CODEX_HOME_DIR, 'sessions');
const WHAM_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const MIN_AUTO_COOLDOWN_MS = 12000;

let cachedBinaryProbe = { checkedAt: 0, customPath: '', resolved: '' };
let memoryCache = null;
let inFlightPromise = null;
let lastAttemptAt = 0;

function ensureDataDir() {
  if (!existsSync(DATA_DIR)) {
    mkdirSync(DATA_DIR, { recursive: true });
  }
}

function readCodexAuthTokens() {
  try {
    if (!existsSync(CODEX_AUTH_PATH)) return null;
    const raw = JSON.parse(readFileSync(CODEX_AUTH_PATH, 'utf-8'));
    const accessToken = String(raw?.tokens?.access_token || '').trim();
    const accountId = String(raw?.tokens?.account_id || '').trim();
    if (!accessToken) return null;
    return { accessToken, accountId };
  } catch {
    return null;
  }
}

/**
 * Locate the official Codex CLI executable (`codex` / `codex.cmd` / `codex.exe`).
 */
export function resolveCodexBinary(customPath = '') {
  const custom = String(customPath || '').trim();
  if (custom && existsSync(custom)) {
    return custom;
  }

  const now = Date.now();
  if (
    cachedBinaryProbe.resolved &&
    cachedBinaryProbe.customPath === custom &&
    now - cachedBinaryProbe.checkedAt < 120000 &&
    existsSync(cachedBinaryProbe.resolved)
  ) {
    return cachedBinaryProbe.resolved;
  }

  const candidates = [];
  if (process.env.CODEX_PATH) candidates.push(process.env.CODEX_PATH.trim());

  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    const localApp = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    candidates.push(
      'D:\\nodejs\\node_global\\codex.cmd',
      'C:\\nodejs\\node_global\\codex.cmd',
      join(appData, 'npm', 'codex.cmd'),
      join(localApp, 'Programs', 'codex', 'codex.exe'),
      join(homedir(), '.npm-global', 'codex.cmd'),
      join(homedir(), '.local', 'bin', 'codex.exe'),
    );
  } else {
    candidates.push(
      '/usr/local/bin/codex',
      '/opt/homebrew/bin/codex',
      join(homedir(), '.npm-global', 'bin', 'codex'),
      join(homedir(), '.local', 'bin', 'codex'),
    );
  }

  for (const cand of candidates) {
    if (cand && existsSync(cand)) {
      cachedBinaryProbe = { checkedAt: now, customPath: custom, resolved: cand };
      return cand;
    }
  }

  try {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(cmd, ['codex'], {
      encoding: 'utf-8',
      timeout: 2000,
      windowsHide: true,
    });
    const list = String(out || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && existsSync(s));
    const preferred =
      process.platform === 'win32'
        ? list.find((s) => /\.(exe|cmd|bat)$/i.test(s)) || list[0]
        : list[0];
    if (preferred) {
      cachedBinaryProbe = { checkedAt: now, customPath: custom, resolved: preferred };
      return preferred;
    }
  } catch {
    // Not on PATH
  }

  cachedBinaryProbe = { checkedAt: now, customPath: custom, resolved: '' };
  return '';
}

/**
 * Resolve native `codex.exe` directly so we never spawn `codex.js` (which calls
 * `spawn(..., { stdio: 'inherit' })` without `windowsHide: true` and flashes a console).
 */
function resolveNativeCodexExe(codexBin) {
  if (!codexBin) return '';
  if (process.platform === 'win32' && /\.exe$/i.test(codexBin) && existsSync(codexBin)) {
    return codexBin;
  }

  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const triple = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  const dir = dirname(codexBin);
  const pkgRoots = [
    join(dir, 'node_modules', '@openai', 'codex'),
    join(dirname(dir), 'lib', 'node_modules', '@openai', 'codex'),
  ];

  for (const root of pkgRoots) {
    const nativeCandidates = [
      join(root, 'node_modules', `@openai`, `codex-win32-${arch}`, 'vendor', triple, 'bin', 'codex.exe'),
      join(dirname(root), `codex-win32-${arch}`, 'vendor', triple, 'bin', 'codex.exe'),
      join(root, 'vendor', triple, 'bin', 'codex.exe'),
    ];
    for (const exe of nativeCandidates) {
      if (existsSync(exe)) return exe;
    }
  }
  return '';
}

function resolveCodexSpawnSpec(codexBin) {
  if (process.platform === 'win32') {
    const nativeExe = resolveNativeCodexExe(codexBin);
    if (nativeExe) {
      return {
        command: nativeExe,
        args: ['-c', 'mcp_servers={}', 'app-server', '--stdio'],
      };
    }
    if (/\.(cmd|bat)$/i.test(codexBin)) {
      return {
        command: 'cmd.exe',
        args: ['/d', '/s', '/c', codexBin, '-c', 'mcp_servers={}', 'app-server', '--stdio'],
      };
    }
  }

  return {
    command: codexBin,
    args: ['-c', 'mcp_servers={}', 'app-server', '--stdio'],
  };
}

function buildCliEnv() {
  const env = { ...process.env };
  const proxy = resolveProxyUrl('chatgpt.com');
  if (proxy) {
    if (!env.HTTP_PROXY && !env.http_proxy) {
      env.HTTP_PROXY = proxy;
      env.http_proxy = proxy;
    }
    if (!env.HTTPS_PROXY && !env.https_proxy) {
      env.HTTPS_PROXY = proxy;
      env.https_proxy = proxy;
    }
  }
  return { env, proxy };
}

function normalizeWindowBucket(raw, fallbackWindow) {
  if (!raw || typeof raw !== 'object') return null;
  let minsRaw = Number(raw.windowDurationMins ?? raw.window_minutes);
  if (!Number.isFinite(minsRaw) && Number.isFinite(Number(raw.limit_window_seconds))) {
    minsRaw = Math.round(Number(raw.limit_window_seconds) / 60);
  }
  const win =
    fallbackWindow ||
    (Number.isFinite(minsRaw) && minsRaw >= 1440 ? 'weekly' : '5h');
  const usedRaw = Number(raw.usedPercent ?? raw.used_percent);
  const usedPct = Number.isFinite(usedRaw) ? Math.min(100, Math.max(0, usedRaw)) : 0;
  const remainingPct = Math.round((100 - usedPct) * 10) / 10;
  const remainingFraction = Math.min(1, Math.max(0, remainingPct / 100));

  const resetsRaw = Number(raw.resetsAt ?? raw.resets_at ?? raw.reset_at);
  let resetAtMs = null;
  let resetTime = null;
  if (Number.isFinite(resetsRaw) && resetsRaw > 0) {
    resetAtMs = resetsRaw < 1e12 ? Math.round(resetsRaw * 1000) : Math.round(resetsRaw);
    resetTime = new Date(resetAtMs).toISOString();
  }

  return {
    id: win,
    name: win === '5h' ? 'Five Hour Limit Remaining' : 'Weekly Limit Remaining',
    window: win,
    windowMinutes: Number.isFinite(minsRaw) ? minsRaw : win === '5h' ? 300 : 10080,
    disabled: false,
    usedPct,
    remainingFraction,
    remainingPct,
    resetTime,
    resetAtMs,
    description: '',
  };
}

function formatPoolShortName(limitId, limitName) {
  const id = String(limitId || '').toLowerCase();
  const name = String(limitName || '').trim();
  if (!id || id === 'codex') return 'GPT';
  if (name) return name.slice(0, 14);
  return id.slice(0, 14);
}

function normalizeSingleRateLimitEntry(entry, idx = 0) {
  if (!entry || typeof entry !== 'object') return null;
  const primaryRaw = entry.primary ?? entry.primary_window;
  const secondaryRaw = entry.secondary ?? entry.secondary_window;
  const fiveHour = normalizeWindowBucket(primaryRaw, '5h');
  const weekly = normalizeWindowBucket(secondaryRaw, 'weekly');
  const buckets = [fiveHour, weekly].filter(Boolean);
  if (buckets.length === 0) return null;

  const limitId = String(entry.limitId ?? entry.limit_id ?? 'codex').trim() || 'codex';
  const limitName = entry.limitName ?? entry.limit_name ?? null;
  const displayName = limitName
    ? String(limitName)
    : limitId === 'codex'
      ? 'GPT / Codex'
      : limitId;

  return {
    id: `codex-${limitId}-${idx}`,
    limitId,
    name: displayName,
    shortName: formatPoolShortName(limitId, limitName),
    description: `${displayName} 配额池`,
    buckets,
    fiveHour,
    weekly,
    planType: entry.planType ?? entry.plan_type ?? null,
    credits: entry.credits || null,
    spendControlReached: Boolean(entry.spendControlReached ?? entry.spend_control_reached),
    rateLimitReachedType: entry.rateLimitReachedType ?? entry.rate_limit_reached_type ?? null,
  };
}

/**
 * Normalize direct ChatGPT `/backend-api/wham/usage` JSON response (0 subprocesses).
 */
export function normalizeWhamUsageResponse(data, fetchedAt = Date.now()) {
  if (!data || typeof data !== 'object') {
    throw new Error('wham/usage 返回为空');
  }

  const candidates = [];
  if (data.rate_limit && typeof data.rate_limit === 'object') {
    candidates.push({
      limit_id: 'codex',
      limit_name: null,
      primary_window: data.rate_limit.primary_window,
      secondary_window: data.rate_limit.secondary_window,
      plan_type: data.plan_type ?? null,
      credits: data.credits || null,
      spend_control_reached: Boolean(data.spend_control?.reached),
      rate_limit_reached_type: data.rate_limit_reached_type?.type ?? null,
    });
  }

  if (Array.isArray(data.additional_rate_limits)) {
    for (const extra of data.additional_rate_limits) {
      if (extra && typeof extra === 'object') {
        candidates.push({
          ...extra,
          primary_window: extra.rate_limit?.primary_window ?? extra.primary_window,
          secondary_window: extra.rate_limit?.secondary_window ?? extra.secondary_window,
        });
      }
    }
  }

  const groups = candidates
    .map((entry, idx) => normalizeSingleRateLimitEntry(entry, idx))
    .filter(Boolean);

  if (groups.length === 0) {
    throw new Error('未在 wham/usage 返回中找到 5h / 周额度窗口');
  }

  const resetCredits = data.rate_limit_reset_credits || {};
  const availableResetCredits =
    Number(resetCredits.applicable_available_count ?? resetCredits.available_count) || 0;

  return {
    fetchedAt,
    source: 'wham-api',
    planType: data.plan_type || groups[0]?.planType || null,
    ordinaryUsageAllowed:
      typeof data.rate_limit?.allowed === 'boolean' ? data.rate_limit.allowed : true,
    credits: data.credits || null,
    resetCreditsCount: availableResetCredits,
    groups,
  };
}

/**
 * Normalize `codex app-server` `account/rateLimits/read` JSON-RPC result.
 */
export function normalizeCodexRateLimitsResponse(result, fetchedAt = Date.now()) {
  if (!result || typeof result !== 'object') {
    throw new Error('Codex rateLimits 返回为空');
  }

  const byId =
    result.rateLimitsByLimitId && typeof result.rateLimitsByLimitId === 'object'
      ? Object.values(result.rateLimitsByLimitId)
      : [];
  const candidates = byId.length > 0 ? byId : result.rateLimits ? [result.rateLimits] : [];

  const groups = candidates
    .map((entry, idx) => normalizeSingleRateLimitEntry(entry, idx))
    .filter(Boolean)
    .sort((a, b) => {
      if (a.limitId === 'codex' && b.limitId !== 'codex') return -1;
      if (b.limitId === 'codex' && a.limitId !== 'codex') return 1;
      return 0;
    });

  if (groups.length === 0) {
    throw new Error('未在 Codex 返回中找到 5h / 周额度窗口');
  }

  const primaryEntry = result.rateLimits || candidates[0] || {};
  const resetCredits = result.rateLimitResetCredits || {};
  const availableResetCredits = Number(resetCredits.availableCount) || 0;

  return {
    fetchedAt,
    source: 'app-server',
    planType: primaryEntry.planType ?? groups[0]?.planType ?? null,
    ordinaryUsageAllowed:
      typeof result.ordinaryUsageAllowed === 'boolean' ? result.ordinaryUsageAllowed : true,
    credits: primaryEntry.credits || groups[0]?.credits || null,
    resetCreditsCount: availableResetCredits,
    groups,
  };
}

function readTailText(filePath, maxBytes = 98304) {
  const st = statSync(filePath);
  if (st.size <= maxBytes) {
    return readFileSync(filePath, 'utf-8');
  }
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
    return buf.toString('utf-8', 0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

/**
 * Fast local fallback: scan recent ~/.codex/sessions rollout JSONLs for the newest `rate_limits`.
 */
export function readLatestRolloutRateLimits() {
  if (!existsSync(CODEX_SESSIONS_DIR)) return null;
  const files = [];
  const walk = (dir, depth = 0) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        try {
          const st = statSync(full);
          files.push({ full, mtimeMs: st.mtimeMs });
        } catch {
          // Ignore stat error
        }
      }
    }
  };
  walk(CODEX_SESSIONS_DIR, 0);
  if (files.length === 0) return null;

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const f of files.slice(0, 8)) {
    try {
      const text = readTailText(f.full);
      const lines = text.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line || !line.startsWith('{')) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        if (
          obj?.type === 'event_msg' &&
          obj?.payload?.type === 'token_count' &&
          obj?.payload?.rate_limits
        ) {
          const group = normalizeSingleRateLimitEntry(obj.payload.rate_limits, 0);
          if (!group) continue;
          const tsMs = obj.timestamp ? Date.parse(obj.timestamp) : f.mtimeMs;
          const fetchedAt = Number.isFinite(tsMs) ? tsMs : f.mtimeMs;
          return {
            fetchedAt,
            source: 'rollout',
            planType: group.planType || null,
            ordinaryUsageAllowed: true,
            credits: group.credits || null,
            resetCreditsCount: 0,
            groups: [group],
          };
        }
      }
    } catch {
      // Ignore unreadable rollout
    }
  }
  return null;
}

function loadDiskCache() {
  if (memoryCache) return memoryCache;
  try {
    if (existsSync(CODEX_QUOTA_CACHE_PATH)) {
      const parsed = JSON.parse(readFileSync(CODEX_QUOTA_CACHE_PATH, 'utf-8'));
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.groups)) {
        memoryCache = parsed;
        return memoryCache;
      }
    }
  } catch {
    // Ignore corrupted cache
  }
  return null;
}

function saveDiskCache(snapshot) {
  memoryCache = snapshot;
  try {
    ensureDataDir();
    writeFileSync(CODEX_QUOTA_CACHE_PATH, JSON.stringify(snapshot, null, 2), 'utf-8');
  } catch {
    // Non-fatal
  }
}

function buildSnapshotEtag(state) {
  if (!state) return 'codex-quota-none';
  return `${state.enabled ? 1 : 0}:${state.ok ? 1 : 0}:${state.loading ? 1 : 0}:${state.hasCodex ? 1 : 0}:${state.fetchedAt || 0}:${state.source || ''}:${state.error ? state.error.slice(0, 32) : ''}`;
}

export function getCachedCodexQuotaState(settingsInput) {
  const settings = settingsInput || loadSettings();
  const qCfg = settings?.quota || {};
  const enabled = qCfg.codexEnabled !== false;
  const ttlMs = (Number(qCfg.refreshIntervalSec) || 60) * 1000;
  const codexPath = resolveCodexBinary(qCfg.codexPath);
  const hasAuthToken = Boolean(readCodexAuthTokens());

  let disk = loadDiskCache();
  if (!disk || !Array.isArray(disk.groups) || disk.groups.length === 0) {
    const rolloutFallback = readLatestRolloutRateLimits();
    if (rolloutFallback) {
      disk = {
        ...rolloutFallback,
        lastError: disk?.lastError || '',
      };
    }
  }

  const now = Date.now();
  const fetchedAt = disk?.fetchedAt || 0;
  const hasExpiredBucket = Boolean(
    disk?.groups?.some((g) =>
      (g.buckets || []).some((b) => !b.disabled && b.resetAtMs && now > b.resetAtMs + 2500 && fetchedAt < b.resetAtMs),
    ),
  );
  const stale =
    !fetchedAt ||
    now - fetchedAt >= ttlMs ||
    hasExpiredBucket ||
    disk?.source === 'rollout';

  const proxyMeta = resolveProxyWithSource('chatgpt.com');
  const hasAnySource = Boolean(codexPath || hasAuthToken);
  const state = {
    enabled,
    hasCodex: hasAnySource,
    codexPath,
    proxyUrl: proxyMeta.url || '',
    proxySource: proxyMeta.source || '直连',
    loading: Boolean(inFlightPromise),
    ok: Boolean(disk?.groups?.length),
    stale,
    fetchedAt,
    refreshIntervalSec: Number(qCfg.refreshIntervalSec) || 60,
    source: disk?.source || '',
    planType: disk?.planType || null,
    ordinaryUsageAllowed:
      typeof disk?.ordinaryUsageAllowed === 'boolean' ? disk.ordinaryUsageAllowed : true,
    credits: disk?.credits || null,
    resetCreditsCount: Number(disk?.resetCreditsCount) || 0,
    groups: disk?.groups || [],
    error:
      disk?.lastError ||
      (!hasAnySource && !disk?.groups?.length && enabled
        ? '未检测到 Codex CLI 或本地登录凭据，且无近期会话额度记录'
        : ''),
  };
  state.etag = buildSnapshotEtag(state);
  return state;
}

async function fetchCodexWhamUsageDirect() {
  const auth = readCodexAuthTokens();
  if (!auth) return { ok: false, status: 0, reason: 'no-auth' };

  const headers = {
    Authorization: `Bearer ${auth.accessToken}`,
    'User-Agent': 'codex_cli_rs/0.0.0',
    Accept: 'application/json',
  };
  if (auth.accountId) {
    headers['ChatGPT-Account-Id'] = auth.accountId;
  }

  const resp = await httpGetBuffer(WHAM_USAGE_URL, {
    timeoutMs: 10000,
    headers,
  });

  if (resp.status === 401 || resp.status === 403) {
    return { ok: false, status: resp.status, reason: 'auth-expired' };
  }
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`Codex 额度接口返回 HTTP ${resp.status}`);
  }

  const parsed = JSON.parse(resp.body.toString('utf-8'));
  return {
    ok: true,
    snapshot: normalizeWhamUsageResponse(parsed, Date.now()),
  };
}

function runCodexRateLimitsRpc(codexBin, env) {
  return new Promise((resolve, reject) => {
    const spec = resolveCodexSpawnSpec(codexBin);
    let settled = false;
    let stdoutBuf = '';
    let stderrBuf = '';

    const child = spawn(spec.command, spec.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env,
    });

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin?.end();
      } catch {}
      try {
        if (!child.killed) child.kill();
      } catch {}
      if (err) reject(err);
      else resolve(val);
    };

    const timer = setTimeout(() => {
      finish(new Error('Codex CLI 查询超时，请检查代理或稍后重试'));
    }, 15000);

    child.on('error', (err) => {
      finish(new Error(err?.message || '无法启动 codex app-server'));
    });

    child.stderr.on('data', (chunk) => {
      if (stderrBuf.length < 2000) {
        stderrBuf += chunk.toString('utf-8');
      }
    });

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf-8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('{')) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            finish(new Error(msg.error.message || 'codex app-server 初始化失败'));
            return;
          }
          try {
            child.stdin.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'account/rateLimits/read',
                params: null,
              }) + '\n',
            );
          } catch (writeErr) {
            finish(new Error(writeErr?.message || '发送 rateLimits 请求失败'));
          }
        } else if (msg.id === 2) {
          if (msg.error) {
            const detail = String(msg.error.message || '读取 Codex 额度失败');
            if (/sign in|auth|login|unauthorized|401|token/i.test(detail)) {
              finish(new Error('Codex 尚未登录，请先运行 codex login 完成账号授权'));
              return;
            }
            if (/timed out|ETIMEDOUT|ECONNREFUSED|ECONNRESET|proxy/i.test(detail)) {
              finish(new Error(`连接超时或代理异常（${detail.slice(0, 120)}）`));
              return;
            }
            finish(new Error(detail.slice(0, 160)));
            return;
          }
          finish(null, msg.result);
          return;
        }
      }
    });

    child.on('exit', (code) => {
      if (!settled) {
        const detail = String(stderrBuf || '').trim();
        if (/sign in|auth|login|unauthorized|401/i.test(detail)) {
          finish(new Error('Codex 尚未登录，请先运行 codex login 完成账号授权'));
        } else if (/timed out|ETIMEDOUT|ECONNREFUSED|ECONNRESET|proxy/i.test(detail)) {
          finish(new Error(`连接超时或代理异常（${detail.slice(0, 120)}）`));
        } else {
          finish(
            new Error(
              detail
                ? detail.slice(0, 160)
                : `codex app-server 提前退出（code ${code ?? 'unknown'}）`,
            ),
          );
        }
      }
    });

    try {
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            clientInfo: { name: 'context-monitor', version: '1.7.0' },
            capabilities: null,
          },
        }) + '\n',
      );
    } catch (err) {
      finish(new Error(err?.message || '写入 codex initialize 失败'));
    }
  });
}

/**
 * Refresh GPT/Codex quota with zero subprocesses via direct wham/usage API,
 * falling back to native `codex.exe` (no `codex.js`/`cmd.exe`, MCP disabled) only if token needs refresh.
 */
export async function refreshCodexQuota({ settings, force = false, reason = 'auto' } = {}) {
  const effectiveSettings = settings || loadSettings();
  const qCfg = effectiveSettings?.quota || {};
  if (qCfg.codexEnabled === false) {
    return getCachedCodexQuotaState(effectiveSettings);
  }

  const codexBin = resolveCodexBinary(qCfg.codexPath);
  const hasAuth = Boolean(readCodexAuthTokens());
  if (!codexBin && !hasAuth) {
    return getCachedCodexQuotaState(effectiveSettings);
  }

  if (inFlightPromise) {
    return await inFlightPromise;
  }

  const now = Date.now();
  const current = getCachedCodexQuotaState(effectiveSettings);
  if (!force && current.ok && !current.stale && reason !== 'codex-call') {
    return current;
  }
  if (!force && now - lastAttemptAt < MIN_AUTO_COOLDOWN_MS) {
    return current;
  }

  lastAttemptAt = now;

  inFlightPromise = (async () => {
    let proxyUsed = resolveProxyUrl('chatgpt.com') || '';
    try {
      // 1. Primary: pure Node.js HTTPS call to chatgpt.com/backend-api/wham/usage (0 child processes!)
      let directError = null;
      try {
        const direct = await fetchCodexWhamUsageDirect();
        if (direct.ok && direct.snapshot) {
          saveDiskCache({
            ...direct.snapshot,
            codexPath: codexBin,
            proxyUsed,
            lastError: '',
          });
          return getCachedCodexQuotaState(effectiveSettings);
        }
      } catch (err) {
        directError = err;
      }

      // 2. Fallback: native codex.exe app-server (refreshes expired auth tokens cleanly)
      if (!codexBin) {
        throw directError || new Error('Codex 凭据已过期且未找到 codex CLI');
      }
      const { env, proxy } = buildCliEnv();
      proxyUsed = proxy || proxyUsed;
      const rpcResult = await runCodexRateLimitsRpc(codexBin, env);
      const normalized = normalizeCodexRateLimitsResponse(rpcResult, Date.now());
      saveDiskCache({
        ...normalized,
        codexPath: codexBin,
        proxyUsed,
        lastError: '',
      });
    } catch (err) {
      const prev = loadDiskCache() || readLatestRolloutRateLimits() || { fetchedAt: 0, groups: [] };
      saveDiskCache({
        ...prev,
        codexPath: codexBin,
        proxyUsed,
        lastError: err?.message || '刷新 Codex 额度失败',
      });
    } finally {
      inFlightPromise = null;
    }
    return getCachedCodexQuotaState(effectiveSettings);
  })();

  return await inFlightPromise;
}

/**
 * Fire-and-forget background refresh so `/api/status` stays <5ms.
 */
export function scheduleCodexQuotaRefresh({ settings, reason = 'auto' } = {}) {
  const effectiveSettings = settings || loadSettings();
  if (effectiveSettings?.quota?.codexEnabled === false) return false;
  if (inFlightPromise) return false;
  if (Date.now() - lastAttemptAt < MIN_AUTO_COOLDOWN_MS) return false;
  const codexBin = resolveCodexBinary(effectiveSettings?.quota?.codexPath);
  if (!codexBin && !readCodexAuthTokens()) return false;
  void refreshCodexQuota({ settings: effectiveSettings, force: false, reason });
  return true;
}
