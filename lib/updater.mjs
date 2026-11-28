import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DATA_DIR, PLUGIN_ROOT, loadSettings } from './core.mjs';

export const DEFAULT_GITHUB_REPO = 'eeGinSmoke/antigravity-sidebar';
export const UPDATE_CACHE_PATH = join(DATA_DIR, 'update-cache.json');
const UPDATE_TMP_DIR = join(DATA_DIR, '.update-tmp');
const CACHE_TTL_MS = 12 * 3600 * 1000;

function ensureDir(dir) {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

export function parseRepoSlug(raw) {
  const s = String(raw || '').trim();
  if (!s) return DEFAULT_GITHUB_REPO;
  const ghMatch = /github\.com[/:]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git|\/.*)?$/i.exec(s);
  if (ghMatch) return ghMatch[1];
  const slugMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(s.replace(/^\/+|\/+$/g, ''));
  if (slugMatch) return slugMatch[1];
  return DEFAULT_GITHUB_REPO;
}

export function compareSemver(a, b) {
  const pa = String(a || '')
    .trim()
    .replace(/^v/i, '')
    .split('-')[0]
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '')
    .trim()
    .replace(/^v/i, '')
    .split('-')[0]
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

export function getLocalPluginMeta() {
  const manifestPath = join(PLUGIN_ROOT, 'plugin.json');
  try {
    const raw = JSON.parse(readFileSync(manifestPath, 'utf-8'));
    const repoUrl =
      typeof raw.repository === 'string' ? raw.repository : raw.repository?.url || '';
    return {
      name: raw.name || 'context-monitor',
      displayName: raw.displayName || 'Context Monitor',
      version: raw.version || '1.7.0',
      repoSlug: parseRepoSlug(repoUrl),
    };
  } catch {
    return {
      name: 'context-monitor',
      displayName: 'Context Monitor',
      version: '1.7.0',
      repoSlug: DEFAULT_GITHUB_REPO,
    };
  }
}

function applyMirrorPrefix(url, mirrorPrefix) {
  const prefix = String(mirrorPrefix || '').trim();
  if (!prefix || !url) return url;
  if (!/^https:\/\/(github\.com|raw\.githubusercontent\.com|codeload\.github\.com|api\.github\.com)\//i.test(url)) {
    return url;
  }
  const cleanPrefix = prefix.endsWith('/') ? prefix : `${prefix}/`;
  return `${cleanPrefix}${url}`;
}

let cachedWinProxy = { checkedAt: 0, url: '' };
let cachedAgyProxy = { checkedAt: 0, url: '', source: '' };

function normalizeProxyCandidate(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (s.includes('=')) {
    const parts = s.split(';').map((p) => p.trim());
    const httpsPart = parts.find((p) => /^https=/i.test(p));
    const httpPart = parts.find((p) => /^http=/i.test(p));
    s = (httpsPart || httpPart || parts[0] || '').replace(/^[a-z]+=/i, '');
  }
  s = s.replace(/^["']|["']$/g, '').trim();
  if (!s || /^(direct:\/\/|none)$/i.test(s)) return '';
  return /^https?:\/\//i.test(s) ? s : `http://${s}`;
}

function resolveAntigravityProcessAndCliProxy({ skipProcessProbe = false } = {}) {
  if (Date.now() - cachedAgyProxy.checkedAt < 600000) {
    return cachedAgyProxy;
  }
  let url = '';
  let source = '';

  // 1. Check ~/.gemini/antigravity-cli/settings.json sandboxProxy if configured
  try {
    const cliSettingsPath = join(homedir(), '.gemini', 'antigravity-cli', 'settings.json');
    if (existsSync(cliSettingsPath)) {
      const cliCfg = JSON.parse(readFileSync(cliSettingsPath, 'utf-8'));
      const sp = cliCfg?.sandboxProxy;
      const cand = normalizeProxyCandidate(sp?.httpsProxy || sp?.httpProxy || sp?.proxy || '');
      if (cand) {
        url = cand;
        source = 'agy CLI 配置';
      }
    }
  } catch {
    // Ignore malformed CLI settings
  }

  // 2. Follow running Antigravity Desktop --proxy-server=... launch flag (only if requested)
  if (!url && !skipProcessProbe) {
    try {
      if (process.platform === 'win32') {
        const out = execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-WindowStyle',
            'Hidden',
            '-Command',
            "(Get-CimInstance Win32_Process -Filter \"Name='Antigravity.exe'\" | Select-Object -ExpandProperty CommandLine) -join \"`n\"",
          ],
          { encoding: 'utf-8', timeout: 2500, windowsHide: true },
        );
        const m = /--proxy-server=(?:"([^"]+)"|([^\s]+))/i.exec(out || '');
        const cand = normalizeProxyCandidate(m?.[1] || m?.[2] || '');
        if (cand) {
          url = cand;
          source = 'Antigravity 进程代理';
        }
      } else {
        const out = execFileSync('ps', ['-eo', 'args'], { encoding: 'utf-8', timeout: 2000 });
        const line = String(out || '')
          .split(/\r?\n/)
          .find((l) => /antigravity/i.test(l) && /--proxy-server=/i.test(l));
        const m = /--proxy-server=(?:"([^"]+)"|([^\s]+))/i.exec(line || '');
        const cand = normalizeProxyCandidate(m?.[1] || m?.[2] || '');
        if (cand) {
          url = cand;
          source = 'Antigravity 进程代理';
        }
      }
    } catch {
      // Ignore process probe error
    }
  }

  if (url || !skipProcessProbe) {
    cachedAgyProxy = { checkedAt: Date.now(), url, source };
  }
  return { url, source };
}

function resolveWindowsRegistryProxy() {
  if (process.platform !== 'win32') return '';
  if (Date.now() - cachedWinProxy.checkedAt < 60000) {
    return cachedWinProxy.url;
  }
  let url = '';
  try {
    const out = execFileSync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf-8', timeout: 2000, windowsHide: true },
    );
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(out);
    const srvMatch = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(out);
    if (enabled && srvMatch && srvMatch[1]) {
      url = normalizeProxyCandidate(srvMatch[1]);
    }
  } catch {
    url = '';
  }
  cachedWinProxy = { checkedAt: Date.now(), url };
  return url;
}

export function resolveProxyWithSource(targetHostname) {
  const noProxy = String(process.env.NO_PROXY || process.env.no_proxy || '').trim();
  if (noProxy && targetHostname) {
    const hostLower = targetHostname.toLowerCase();
    for (const entry of noProxy.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
      if (entry === '*' || hostLower === entry || hostLower.endsWith(`.${entry.replace(/^\./, '')}`)) {
        return { url: '', source: 'NO_PROXY 直连' };
      }
    }
  }
  const envProxy =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy ||
    '';
  if (envProxy.trim()) {
    const p = normalizeProxyCandidate(envProxy);
    if (p) return { url: p, source: '环境变量代理' };
  }
  const cliCfgProxy = resolveAntigravityProcessAndCliProxy({ skipProcessProbe: true });
  if (cliCfgProxy.url) {
    return { url: cliCfgProxy.url, source: cliCfgProxy.source };
  }
  const winProxy = resolveWindowsRegistryProxy();
  if (winProxy) {
    return { url: winProxy, source: 'Windows 系统代理' };
  }
  const agyProxy = resolveAntigravityProcessAndCliProxy({ skipProcessProbe: false });
  if (agyProxy.url) {
    return { url: agyProxy.url, source: agyProxy.source };
  }
  return { url: '', source: '直连' };
}

export function resolveProxyUrl(targetHostname) {
  return resolveProxyWithSource(targetHostname).url;
}

function formatNetworkErr(err) {
  if (!err) return '未知网络错误';
  const cause = err.cause;
  if (cause && (cause.code || cause.message)) {
    return `${cause.code ? `${cause.code}: ` : ''}${cause.message || err.message}`;
  }
  return err.code ? `${err.code}: ${err.message}` : err.message || String(err);
}

function requestViaTunnel(targetUrl, proxyUrl, headers, timeoutMs) {
  return new Promise((resolvePromise, reject) => {
    const u = new URL(targetUrl);
    const p = new URL(proxyUrl);
    const targetPort = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
    const proxyPort = Number(p.port) || (p.protocol === 'https:' ? 443 : 80);

    const timer = setTimeout(() => {
      reject(new Error(`请求超时 (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

    const finishErr = (e) => {
      clearTimeout(timer);
      reject(e);
    };

    const connectReq = http.request({
      host: p.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${u.hostname}:${targetPort}`,
    });

    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return finishErr(new Error(`代理 CONNECT 失败 (HTTP ${res.statusCode})`));
      }
      const mod = u.protocol === 'https:' ? https : http;
      const req = mod.request(
        {
          hostname: u.hostname,
          port: targetPort,
          path: `${u.pathname}${u.search}`,
          method: 'GET',
          socket,
          agent: false,
          headers: {
            Host: u.host,
            ...headers,
          },
        },
        (resp) => {
          const chunks = [];
          resp.on('data', (c) => chunks.push(c));
          resp.on('end', () => {
            clearTimeout(timer);
            resolvePromise({
              status: resp.statusCode || 0,
              headers: resp.headers || {},
              body: Buffer.concat(chunks),
            });
          });
          resp.on('error', finishErr);
        },
      );
      req.on('error', finishErr);
      req.end();
    });
    connectReq.on('error', finishErr);
    connectReq.end();
  });
}

function requestDirect(targetUrl, headers, timeoutMs) {
  return new Promise((resolvePromise, reject) => {
    const u = new URL(targetUrl);
    const mod = u.protocol === 'https:' ? https : http;
    const timer = setTimeout(() => {
      req.destroy(new Error(`请求超时 (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);
    const req = mod.request(
      {
        hostname: u.hostname,
        port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        method: 'GET',
        headers,
      },
      (resp) => {
        const chunks = [];
        resp.on('data', (c) => chunks.push(c));
        resp.on('end', () => {
          clearTimeout(timer);
          resolvePromise({
            status: resp.statusCode || 0,
            headers: resp.headers || {},
            body: Buffer.concat(chunks),
          });
        });
        resp.on('error', (e) => {
          clearTimeout(timer);
          reject(e);
        });
      },
    );
    req.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    req.end();
  });
}

export async function httpGetBuffer(url, { headers = {}, timeoutMs = 15000, maxRedirects = 6 } = {}) {
  let currentUrl = url;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const u = new URL(currentUrl);
    const proxyUrl = resolveProxyUrl(u.hostname);
    let resp;
    try {
      resp = proxyUrl
        ? await requestViaTunnel(currentUrl, proxyUrl, headers, timeoutMs)
        : await requestDirect(currentUrl, headers, timeoutMs);
    } catch (err) {
      // If proxy connect failed, fallback once to direct; if direct failed, bubble real error
      if (proxyUrl) {
        resp = await requestDirect(currentUrl, headers, timeoutMs);
      } else {
        throw err;
      }
    }

    if ([301, 302, 303, 307, 308].includes(resp.status) && resp.headers?.location) {
      currentUrl = new URL(resp.headers.location, currentUrl).href;
      continue;
    }
    return resp;
  }
  throw new Error('重定向次数过多');
}

async function fetchJsonWithTimeout(url, timeoutMs = 12000) {
  const resp = await httpGetBuffer(url, {
    timeoutMs,
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'antigravity-context-monitor-updater',
    },
  });
  if (resp.status < 200 || resp.status >= 300) {
    const err = new Error(`HTTP ${resp.status}`);
    err.status = resp.status;
    throw err;
  }
  return JSON.parse(resp.body.toString('utf-8'));
}

export function getCachedUpdateState(settings = null) {
  const meta = getLocalPluginMeta();
  const effectiveSettings = settings || loadSettings();
  const repo = parseRepoSlug(effectiveSettings?.updater?.repo || meta.repoSlug);
  try {
    if (existsSync(UPDATE_CACHE_PATH)) {
      const cached = JSON.parse(readFileSync(UPDATE_CACHE_PATH, 'utf-8'));
      if (cached && typeof cached === 'object' && cached.repo === repo) {
        const hasUpdate = Boolean(
          cached.latestVersion && compareSemver(cached.latestVersion, meta.version) > 0,
        );
        return {
          ...cached,
          currentVersion: meta.version,
          hasUpdate,
          stale: !cached.checkedAt || Date.now() - cached.checkedAt > CACHE_TTL_MS,
        };
      }
    }
  } catch {
    // Ignore corrupted update cache.
  }
  return {
    repo,
    currentVersion: meta.version,
    latestVersion: '',
    hasUpdate: false,
    checkedAt: 0,
    stale: true,
  };
}

function saveUpdateCache(payload) {
  try {
    ensureDir(DATA_DIR);
    writeFileSync(UPDATE_CACHE_PATH, JSON.stringify(payload, null, 2), 'utf-8');
  } catch {
    // Non-fatal
  }
}

export async function checkForUpdates({ force = false, settings = null } = {}) {
  const effectiveSettings = settings || loadSettings();
  const meta = getLocalPluginMeta();
  const repo = parseRepoSlug(effectiveSettings?.updater?.repo || meta.repoSlug);
  const mirrorPrefix = String(effectiveSettings?.updater?.mirrorPrefix || '').trim();

  if (!force) {
    const cached = getCachedUpdateState(effectiveSettings);
    if (cached.latestVersion && !cached.stale) {
      return { ok: true, fromCache: true, ...cached };
    }
  }

  let result = null;
  let releaseErr = null;

  try {
    const relApi = `https://api.github.com/repos/${repo}/releases/latest`;
    const release = await fetchJsonWithTimeout(relApi, 10000);
    const latestVersion = String(release.tag_name || release.name || '').replace(/^v/i, '').trim();
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const preferredAsset =
      assets.find((a) => /^context-monitor-v[\d.]+\.zip$/i.test(a.name || '')) ||
      assets.find((a) => /^antigravity-sidebar.*\.zip$/i.test(a.name || '')) ||
      assets.find((a) => /\.zip$/i.test(a.name || ''));

    const rawDownloadUrl = preferredAsset?.browser_download_url || release.zipball_url || '';
    result = {
      repo,
      currentVersion: meta.version,
      latestVersion,
      hasUpdate: Boolean(latestVersion && compareSemver(latestVersion, meta.version) > 0),
      releaseName: release.name || release.tag_name || `v${latestVersion}`,
      releaseNotes: String(release.body || '').trim(),
      releaseUrl: release.html_url || `https://github.com/${repo}/releases`,
      publishedAt: release.published_at || '',
      assetName: preferredAsset?.name || 'source-zipball.zip',
      downloadUrl: rawDownloadUrl,
      source: 'github-release',
      checkedAt: Date.now(),
    };
  } catch (err) {
    releaseErr = err;
  }

  // Fallback to raw plugin.json on main branch (e.g., if no Releases published yet or API rate-limited)
  if (!result) {
    try {
      const rawManifestUrl = applyMirrorPrefix(
        `https://raw.githubusercontent.com/${repo}/main/plugin.json`,
        mirrorPrefix,
      );
      const remoteManifest = await fetchJsonWithTimeout(rawManifestUrl, 10000);
      const latestVersion = String(remoteManifest.version || '').replace(/^v/i, '').trim();
      let commitNote = '直接同步自 GitHub main 分支最新源码。';
      try {
        const commitInfo = await fetchJsonWithTimeout(
          `https://api.github.com/repos/${repo}/commits/main`,
          8000,
        );
        const msg = String(commitInfo?.commit?.message || '').trim();
        if (msg) commitNote = `最新提交（main 分支）：\n${msg}`;
      } catch {
        // Ignore optional commit fetch failure.
      }
      result = {
        repo,
        currentVersion: meta.version,
        latestVersion,
        hasUpdate: Boolean(latestVersion && compareSemver(latestVersion, meta.version) > 0),
        releaseName: `main 分支 (${latestVersion || '未知'})`,
        releaseNotes: commitNote,
        releaseUrl: `https://github.com/${repo}`,
        publishedAt: '',
        assetName: 'main.zip',
        downloadUrl: `https://github.com/${repo}/archive/refs/heads/main.zip`,
        source: 'github-main',
        checkedAt: Date.now(),
      };
    } catch (fallbackErr) {
      throw new Error(
        `检查更新失败（${formatNetworkErr(releaseErr || fallbackErr)}）`,
      );
    }
  }

  saveUpdateCache(result);
  return { ok: true, fromCache: false, ...result };
}

function findPluginRootInExtracted(extractDir) {
  const direct = join(extractDir, 'plugin.json');
  if (existsSync(direct)) return extractDir;

  // Prefer explicit `context-monitor/plugin.json` if downloading a combined bundle archive
  const bundleSub = join(extractDir, 'context-monitor', 'plugin.json');
  if (existsSync(bundleSub)) return join(extractDir, 'context-monitor');

  const stack = [{ dir: extractDir, depth: 0 }];
  const candidates = [];
  while (stack.length > 0) {
    const { dir, depth } = stack.shift();
    if (depth > 3) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name === 'data' || ent.name === '.git') continue;
      const sub = join(dir, ent.name);
      if (existsSync(join(sub, 'plugin.json'))) {
        candidates.push(sub);
      } else {
        stack.push({ dir: sub, depth: depth + 1 });
      }
    }
  }
  const preferred = candidates.find((p) => p.toLowerCase().endsWith('context-monitor'));
  return preferred || candidates[0] || null;
}

function detectLocalNodeCmdFromHooks(hooksPath) {
  try {
    if (!existsSync(hooksPath)) return '';
    const text = readFileSync(hooksPath, 'utf-8');
    const parsed = JSON.parse(text);
    const cmds = [];
    for (const hookObj of Object.values(parsed || {})) {
      if (!hookObj || typeof hookObj !== 'object') continue;
      for (const list of Object.values(hookObj)) {
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          if (typeof item?.command === 'string') cmds.push(item.command);
          if (Array.isArray(item?.hooks)) {
            for (const sub of item.hooks) {
              if (typeof sub?.command === 'string') cmds.push(sub.command);
            }
          }
        }
      }
    }
    for (const cmd of cmds) {
      const m = /^"?([^"]+?node(?:\.exe)?)"?\s+/i.exec(cmd.trim());
      if (m && m[1] && m[1].toLowerCase() !== 'node' && existsSync(m[1])) {
        return m[1];
      }
    }
  } catch {
    // Ignore parse failures.
  }
  return '';
}

function adaptIncomingHooksJson(rawHooksText, existingNodeExe) {
  if (!existingNodeExe) return rawHooksText;
  try {
    const parsed = JSON.parse(rawHooksText);
    const rewriteCmd = (cmd) => {
      if (typeof cmd !== 'string') return cmd;
      return cmd.replace(/^node(?:\.exe)?\s+(hooks\/)/i, () => {
        const quoted = existingNodeExe.includes(' ') ? `"${existingNodeExe}"` : existingNodeExe;
        return `${quoted} hooks/`;
      });
    };
    for (const hookObj of Object.values(parsed || {})) {
      if (!hookObj || typeof hookObj !== 'object') continue;
      for (const list of Object.values(hookObj)) {
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          if (typeof item?.command === 'string') item.command = rewriteCmd(item.command);
          if (Array.isArray(item?.hooks)) {
            for (const sub of item.hooks) {
              if (typeof sub?.command === 'string') sub.command = rewriteCmd(sub.command);
            }
          }
        }
      }
    }
    return JSON.stringify(parsed, null, 2) + '\n';
  } catch {
    return rawHooksText;
  }
}

function copyTreePreservingData(srcDir, dstDir) {
  ensureDir(dstDir);
  for (const ent of readdirSync(srcDir, { withFileTypes: true })) {
    if (
      ent.name === 'data' ||
      ent.name === '.git' ||
      ent.name === '.gitignore' ||
      ent.name === 'node_modules' ||
      ent.name === '.DS_Store' ||
      ent.name === 'Thumbs.db'
    ) {
      continue;
    }
    const srcPath = join(srcDir, ent.name);
    const dstPath = join(dstDir, ent.name);
    if (ent.isDirectory()) {
      copyTreePreservingData(srcPath, dstPath);
    } else if (ent.isFile()) {
      if (ent.name === 'hooks.json' && resolve(dstDir) === resolve(PLUGIN_ROOT)) {
        continue; // Handled separately with local node path preservation
      }
      ensureDir(dirname(dstPath));
      copyFileSync(srcPath, dstPath);
    }
  }
}

export async function applyUpdate({ downloadUrl = '', settings = null } = {}) {
  const effectiveSettings = settings || loadSettings();
  const prevMeta = getLocalPluginMeta();
  const mirrorPrefix = String(effectiveSettings?.updater?.mirrorPrefix || '').trim();

  let targetUrl = String(downloadUrl || '').trim();
  let latestMeta = null;
  if (!targetUrl) {
    latestMeta = await checkForUpdates({ force: true, settings: effectiveSettings });
    targetUrl = latestMeta.downloadUrl;
  }
  if (!targetUrl || !/^https:\/\//i.test(targetUrl)) {
    throw new Error('未找到有效的 HTTPS 更新包下载地址');
  }

  const finalUrl = applyMirrorPrefix(targetUrl, mirrorPrefix);
  if (existsSync(UPDATE_TMP_DIR)) {
    rmSync(UPDATE_TMP_DIR, { recursive: true, force: true });
  }
  ensureDir(UPDATE_TMP_DIR);
  const zipPath = join(UPDATE_TMP_DIR, 'update.zip');
  const extractDir = join(UPDATE_TMP_DIR, 'extracted');
  ensureDir(extractDir);

  try {
    let buf;
    try {
      const resp = await httpGetBuffer(finalUrl, {
        timeoutMs: 45000,
        headers: { 'User-Agent': 'antigravity-context-monitor-updater' },
      });
      if (resp.status < 200 || resp.status >= 300) {
        throw new Error(`下载更新包失败（HTTP ${resp.status}）`);
      }
      buf = resp.body;
    } catch (dlErr) {
      throw new Error(`下载更新包失败（${formatNetworkErr(dlErr)}）`);
    }

    if (buf.length < 200) {
      throw new Error('下载到的更新包体积异常');
    }
    writeFileSync(zipPath, buf);

    if (process.platform === 'win32') {
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
        ],
        { encoding: 'utf-8', timeout: 30000 },
      );
    } else {
      execFileSync('unzip', ['-o', '-q', zipPath, '-d', extractDir], {
        encoding: 'utf-8',
        timeout: 30000,
      });
    }

    const srcRoot = findPluginRootInExtracted(extractDir);
    if (!srcRoot) {
      throw new Error('压缩包内未找到有效的 plugin.json');
    }

    const incomingManifest = JSON.parse(readFileSync(join(srcRoot, 'plugin.json'), 'utf-8'));
    const nextVersion = String(incomingManifest.version || '').trim();
    if (!nextVersion) {
      throw new Error('更新包 plugin.json 缺少 version 字段');
    }

    const existingHooksPath = join(PLUGIN_ROOT, 'hooks.json');
    const prevHooksRaw = existsSync(existingHooksPath)
      ? readFileSync(existingHooksPath, 'utf-8')
      : '';
    const existingNodeExe = detectLocalNodeCmdFromHooks(existingHooksPath);

    copyTreePreservingData(srcRoot, PLUGIN_ROOT);

    let hooksChanged = false;
    const incomingHooksPath = join(srcRoot, 'hooks.json');
    if (existsSync(incomingHooksPath)) {
      const adaptedHooks = adaptIncomingHooksJson(
        readFileSync(incomingHooksPath, 'utf-8'),
        existingNodeExe,
      );
      if (adaptedHooks !== prevHooksRaw) {
        writeFileSync(existingHooksPath, adaptedHooks, 'utf-8');
        hooksChanged = true;
      }
    }

    const manifestChanged = prevMeta.version !== nextVersion;
    const prevCache = latestMeta || getCachedUpdateState(effectiveSettings);
    const updatedState = {
      ...prevCache,
      currentVersion: nextVersion,
      latestVersion: nextVersion,
      hasUpdate: false,
      checkedAt: Date.now(),
    };
    saveUpdateCache(updatedState);

    return {
      ok: true,
      previousVersion: prevMeta.version,
      updatedVersion: nextVersion,
      releaseNotes: updatedState.releaseNotes || '',
      hooksChanged,
      manifestChanged,
      restarted: true,
    };
  } finally {
    try {
      if (existsSync(UPDATE_TMP_DIR)) {
        rmSync(UPDATE_TMP_DIR, { recursive: true, force: true });
      }
    } catch {
      // Ignore cleanup failure
    }
  }
}
