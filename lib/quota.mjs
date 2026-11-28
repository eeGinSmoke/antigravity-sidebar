import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DATA_DIR, loadSettings } from './core.mjs';
import { httpGetBuffer, resolveProxyUrl, resolveProxyWithSource } from './updater.mjs';

export const QUOTA_CACHE_PATH = join(DATA_DIR, 'quota-cache.json');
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

/**
 * Locate the official `agy` CLI executable without spawning interactive prompts.
 */
export function resolveAgyBinary(customPath = '') {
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
  if (process.env.AGY_PATH) candidates.push(process.env.AGY_PATH.trim());

  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    candidates.push(
      'D:\\agy\\bin\\agy.exe',
      'C:\\agy\\bin\\agy.exe',
      join(localApp, 'agy', 'bin', 'agy.exe'),
      join(homedir(), '.local', 'bin', 'agy.exe'),
    );
  } else {
    candidates.push(
      join(homedir(), '.local', 'bin', 'agy'),
      '/usr/local/bin/agy',
      '/opt/homebrew/bin/agy',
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
    const out = execFileSync(cmd, ['agy'], {
      encoding: 'utf-8',
      timeout: 2000,
      windowsHide: true,
    });
    const first = String(out || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find((s) => s && existsSync(s));
    if (first) {
      cachedBinaryProbe = { checkedAt: now, customPath: custom, resolved: first };
      return first;
    }
  } catch {
    // Not on PATH
  }

  cachedBinaryProbe = { checkedAt: now, customPath: custom, resolved: '' };
  return '';
}

function shortGroupLabel(name) {
  const n = String(name || '').trim();
  if (/gemini/i.test(n)) return 'Gemini';
  if (/claude|gpt/i.test(n)) return 'Claude / GPT';
  return n || '模型池';
}

function normalizeBucket(raw) {
  const win = String(raw?.window || '').trim() || (String(raw?.id || '').includes('5h') ? '5h' : 'weekly');
  const disabled = Boolean(raw?.disabled);
  const fracRaw = Number(raw?.remaining_fraction);
  const remainingFraction = Number.isFinite(fracRaw) ? Math.min(1, Math.max(0, fracRaw)) : 0;
  const remainingPct = disabled ? null : Math.round(remainingFraction * 1000) / 10;
  const resetTime = typeof raw?.reset_time === 'string' && raw.reset_time ? raw.reset_time : null;
  const resetAtMs = resetTime ? Date.parse(resetTime) : null;

  return {
    id: String(raw?.id || win),
    name: String(raw?.name || (win === '5h' ? 'Five Hour Limit Remaining' : 'Weekly Limit Remaining')),
    window: win,
    disabled,
    remainingFraction,
    remainingPct,
    resetTime,
    resetAtMs: Number.isFinite(resetAtMs) ? resetAtMs : null,
    description: String(raw?.description || ''),
  };
}

/**
 * Parse `agy -p /usage --output-format json` stdout into a normalized quota snapshot.
 */
export function parseUsageOutput(stdout, fetchedAt = Date.now()) {
  const text = String(stdout || '').trim();
  if (!text) {
    throw new Error('agy /usage 返回为空');
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`agy /usage 输出非合法 JSON：${text.slice(0, 120)}`);
  }

  if (parsed?.status && parsed.status !== 'SUCCESS') {
    throw new Error(parsed.error || `agy 返回状态 ${parsed.status}`);
  }

  const data = parsed?.command?.data;
  const rawGroups = Array.isArray(data?.groups) ? data.groups : [];
  if (rawGroups.length === 0) {
    throw new Error('未在 /usage 返回中找到模型额度分组');
  }

  const groups = rawGroups.map((g, idx) => {
    const desc = String(g?.description || '');
    const modelsText = desc.replace(/^Models within this group:\s*/i, '').trim();
    const models = modelsText
      ? modelsText
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const buckets = (Array.isArray(g?.buckets) ? g.buckets : []).map(normalizeBucket);
    const fiveHour = buckets.find((b) => b.window === '5h') || null;
    const weekly = buckets.find((b) => b.window === 'weekly') || null;
    return {
      id: `group-${idx}`,
      name: String(g?.name || `模型组 ${idx + 1}`),
      shortName: shortGroupLabel(g?.name),
      description: desc,
      models,
      buckets,
      fiveHour,
      weekly,
    };
  });

  return {
    fetchedAt,
    description: String(data?.description || ''),
    groups,
  };
}

function loadDiskCache() {
  if (memoryCache) return memoryCache;
  try {
    if (existsSync(QUOTA_CACHE_PATH)) {
      const parsed = JSON.parse(readFileSync(QUOTA_CACHE_PATH, 'utf-8'));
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
    writeFileSync(QUOTA_CACHE_PATH, JSON.stringify(snapshot, null, 2), 'utf-8');
  } catch {
    // Non-fatal
  }
}

function buildSnapshotEtag(state) {
  if (!state) return 'quota-none';
  return `${state.enabled ? 1 : 0}:${state.ok ? 1 : 0}:${state.loading ? 1 : 0}:${state.hasAgy ? 1 : 0}:${state.fetchedAt || 0}:${state.error ? state.error.slice(0, 32) : ''}`;
}

export function getCachedQuotaState(settingsInput) {
  const settings = settingsInput || loadSettings();
  const qCfg = settings?.quota || {};
  const enabled = qCfg.enabled !== false;
  const ttlMs = (Number(qCfg.refreshIntervalSec) || 60) * 1000;
  const agyPath = resolveAgyBinary(qCfg.agyPath);
  const disk = loadDiskCache();
  const now = Date.now();
  const fetchedAt = disk?.fetchedAt || 0;
  const hasExpiredBucket = Boolean(
    disk?.groups?.some((g) =>
      (g.buckets || []).some((b) => !b.disabled && b.resetAtMs && now > b.resetAtMs + 2500 && fetchedAt < b.resetAtMs),
    ),
  );
  const stale = !fetchedAt || now - fetchedAt >= ttlMs || hasExpiredBucket;

  const proxyMeta = resolveProxyWithSource('antigravity.google');
  const state = {
    enabled,
    hasAgy: Boolean(agyPath),
    agyPath,
    defaultInstallDir:
      process.platform === 'win32'
        ? existsSync('D:\\')
          ? 'D:\\agy\\bin'
          : join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'agy', 'bin')
        : join(homedir(), '.local', 'bin'),
    proxyUrl: proxyMeta.url || '',
    proxySource: proxyMeta.source || '直连',
    loading: Boolean(inFlightPromise),
    ok: Boolean(disk?.groups?.length),
    stale,
    fetchedAt,
    refreshIntervalSec: Number(qCfg.refreshIntervalSec) || 60,
    groups: disk?.groups || [],
    description: disk?.description || '',
    error: disk?.lastError || (!agyPath && enabled ? '未检测到官方 agy CLI（点击一键安装即可启用额度监控）' : ''),
  };
  state.etag = buildSnapshotEtag(state);
  return state;
}

function buildCliEnv() {
  const env = { ...process.env };
  const proxy = resolveProxyUrl('antigravity.google');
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

function runAgyUsageAsync(agyBin, env) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      agyBin,
      ['-p', '/usage', '--output-format', 'json'],
      {
        encoding: 'utf-8',
        timeout: 20000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        env,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || stdout || err.message || '').trim();
          if (/sign in|authenticate|oauth|login|unauthorized|401/i.test(detail)) {
            reject(new Error('agy 尚未登录，请先在终端运行一次 agy 完成账号授权'));
            return;
          }
          if (/timed out|ETIMEDOUT|ECONNREFUSED|ECONNRESET|proxy/i.test(detail)) {
            reject(new Error(`连接超时或代理异常（${detail.slice(0, 120)}）`));
            return;
          }
          reject(new Error(detail ? detail.slice(0, 160) : err.message));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
    // Prevent CLI from waiting on stdin in non-interactive sidecar processes.
    child.stdin?.end();
  });
}

/**
 * Refresh quota via `agy -p /usage --output-format json` with single-flight deduplication.
 */
export async function refreshQuota({ settings, force = false, reason = 'auto' } = {}) {
  const effectiveSettings = settings || loadSettings();
  const qCfg = effectiveSettings?.quota || {};
  if (qCfg.enabled === false) {
    return getCachedQuotaState(effectiveSettings);
  }

  const agyBin = resolveAgyBinary(qCfg.agyPath);
  if (!agyBin) {
    return getCachedQuotaState(effectiveSettings);
  }

  if (inFlightPromise) {
    return await inFlightPromise;
  }

  const now = Date.now();
  const current = getCachedQuotaState(effectiveSettings);
  if (!force && current.ok && !current.stale && reason !== 'model-call') {
    return current;
  }
  if (!force && now - lastAttemptAt < MIN_AUTO_COOLDOWN_MS) {
    return current;
  }

  lastAttemptAt = now;
  const { env, proxy } = buildCliEnv();

  inFlightPromise = (async () => {
    try {
      const { stdout } = await runAgyUsageAsync(agyBin, env);
      const parsed = parseUsageOutput(stdout, Date.now());
      saveDiskCache({
        ...parsed,
        agyPath: agyBin,
        proxyUsed: proxy || '',
        lastError: '',
      });
    } catch (err) {
      const prev = loadDiskCache() || { fetchedAt: 0, groups: [], description: '' };
      saveDiskCache({
        ...prev,
        agyPath: agyBin,
        proxyUsed: proxy || '',
        lastError: err?.message || '刷新额度失败',
      });
    } finally {
      inFlightPromise = null;
    }
    return getCachedQuotaState(effectiveSettings);
  })();

  return await inFlightPromise;
}

/**
 * Fire-and-forget background refresh so `/api/status` stays <5ms.
 */
export function scheduleQuotaRefresh({ settings, reason = 'auto' } = {}) {
  const effectiveSettings = settings || loadSettings();
  if (effectiveSettings?.quota?.enabled === false) return false;
  if (inFlightPromise) return false;
  if (Date.now() - lastAttemptAt < MIN_AUTO_COOLDOWN_MS) return false;
  const agyBin = resolveAgyBinary(effectiveSettings?.quota?.agyPath);
  if (!agyBin) return false;
  void refreshQuota({ settings: effectiveSettings, force: false, reason });
  return true;
}

/**
 * Install the official Antigravity CLI (`agy`) via antigravity.google installer,
 * automatically inheriting the detected Antigravity/system proxy.
 */
export async function installAgyCli({ targetDir = '', settings } = {}) {
  const effectiveSettings = settings || loadSettings();
  const { env, proxy } = buildCliEnv();
  const isWin = process.platform === 'win32';
  const installerUrl = isWin
    ? 'https://antigravity.google/cli/install.ps1'
    : 'https://antigravity.google/cli/install.sh';

  const resp = await httpGetBuffer(installerUrl, {
    timeoutMs: 20000,
    headers: { 'User-Agent': 'antigravity-context-monitor-installer' },
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`下载安装脚本失败（HTTP ${resp.status}）`);
  }

  ensureDataDir();
  const tmpScript = join(DATA_DIR, isWin ? '.agy-install.ps1' : '.agy-install.sh');
  writeFileSync(tmpScript, resp.body);

  const chosenDir = String(targetDir || '').trim() ||
    (isWin
      ? existsSync('D:\\')
        ? 'D:\\agy\\bin'
        : join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'agy', 'bin')
      : '');

  try {
    await new Promise((resolve, reject) => {
      const cmd = isWin ? 'powershell.exe' : 'bash';
      const args = isWin
        ? [
            '-NoProfile',
            '-WindowStyle',
            'Hidden',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            tmpScript,
            ...(chosenDir ? ['-d', chosenDir] : []),
          ]
        : [tmpScript];
      const child = execFile(
        cmd,
        args,
        {
          encoding: 'utf-8',
          timeout: 180000,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
          env,
        },
        (err, stdout, stderr) => {
          if (err) {
            const msg = String(stderr || stdout || err.message || '').trim();
            reject(new Error(msg ? msg.slice(0, 220) : err.message));
            return;
          }
          resolve({ stdout, stderr });
        },
      );
      child.stdin?.end();
    });
  } finally {
    try {
      if (existsSync(tmpScript)) rmSync(tmpScript, { force: true });
    } catch {
      // Ignore cleanup error
    }
  }

  // Clear probe cache so resolveAgyBinary finds the newly installed binary immediately.
  cachedBinaryProbe = { checkedAt: 0, customPath: '', resolved: '' };
  const resolved = resolveAgyBinary(effectiveSettings?.quota?.agyPath);
  if (!resolved) {
    throw new Error('安装脚本已执行完成，但暂未检测到 agy 可执行文件，请在设置中手动指定路径');
  }

  const quotaInfo = await refreshQuota({ settings: effectiveSettings, force: true, reason: 'post-install' });
  return {
    ok: true,
    agyPath: resolved,
    proxyUsed: proxy || '',
    quotaInfo,
  };
}
