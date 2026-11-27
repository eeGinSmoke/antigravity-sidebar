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
      version: raw.version || '1.5.1',
      repoSlug: parseRepoSlug(repoUrl),
    };
  } catch {
    return {
      name: 'context-monitor',
      displayName: 'Context Monitor',
      version: '1.5.1',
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

async function fetchJsonWithTimeout(url, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'antigravity-context-monitor-updater',
      },
    });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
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
      result = {
        repo,
        currentVersion: meta.version,
        latestVersion,
        hasUpdate: Boolean(latestVersion && compareSemver(latestVersion, meta.version) > 0),
        releaseName: `main (${latestVersion || 'unknown'})`,
        releaseNotes: '直接同步自 GitHub main 分支最新源码。',
        releaseUrl: `https://github.com/${repo}`,
        publishedAt: '',
        assetName: 'main.zip',
        downloadUrl: `https://github.com/${repo}/archive/refs/heads/main.zip`,
        source: 'github-main',
        checkedAt: Date.now(),
      };
    } catch (fallbackErr) {
      throw new Error(
        `检查更新失败（${releaseErr?.message || fallbackErr?.message || '网络不可达'}）`,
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
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    let buf;
    try {
      const res = await fetch(finalUrl, {
        signal: controller.signal,
        redirect: 'follow',
        headers: { 'User-Agent': 'antigravity-context-monitor-updater' },
      });
      if (!res.ok) {
        throw new Error(`下载更新包失败（HTTP ${res.status}）`);
      }
      buf = Buffer.from(await res.arrayBuffer());
    } finally {
      clearTimeout(timer);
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
    const updatedState = {
      ...(latestMeta || getCachedUpdateState(effectiveSettings)),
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
