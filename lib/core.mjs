import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = dirname(__dirname);
export const DATA_DIR = join(PLUGIN_ROOT, 'data');
export const SETTINGS_PATH = join(DATA_DIR, 'settings.json');
export const ALERT_STATE_PATH = join(DATA_DIR, 'alert-state.json');

export const ID_RE = /^[0-9a-f-]{8,}$/i;

/**
 * Official published model context window catalog.
 * Ordered from most specific prefix to least specific fallback.
 */
export const DEFAULT_MODEL_CATALOG = [
  {
    prefix: 'gemini-4-neon',
    family: 'Gemini 4 Neon',
    contextWindow: 524288,
    source: 'Antigravity 官网标注端内上限 512K',
    pricing: { input: 3.0, cacheRead: 0.15, output: 15.0, note: '公开 API 参考价 ($3/$0.15/$15)' },
  },
  {
    prefix: 'gemini-pro-orchestrator-neon',
    family: 'Orchestrator (Neon)',
    contextWindow: 524288,
    source: 'Antigravity 官网标注端内上限 512K',
    pricing: { input: 3.0, cacheRead: 0.15, output: 15.0, note: '参考 Neon API 价 ($3/$0.15/$15)' },
  },
  {
    prefix: 'gemini-4-argon',
    family: 'Gemini 4 Argon',
    contextWindow: 1048576,
    source: 'Google 官方统一上下文窗口 1M',
    pricing: {
      input: 2.0,
      cacheRead: 0.1,
      output: 10.0,
      afterDate: '2026-12-01T00:00:00Z',
      afterPricing: { input: 4.0, cacheRead: 0.2, output: 20.0 },
      note: '11/30前 $2/$0.1/$10，12/1起 $4/$0.2/$20',
    },
  },
  {
    prefix: 'gemini-pro-orchestrator-g1-pro',
    family: 'Orchestrator (Argon)',
    contextWindow: 1048576,
    source: 'Google 官方统一上下文窗口 1M',
    pricing: {
      input: 2.0,
      cacheRead: 0.1,
      output: 10.0,
      afterDate: '2026-12-01T00:00:00Z',
      afterPricing: { input: 4.0, cacheRead: 0.2, output: 20.0 },
      note: '参考 Argon API 价',
    },
  },
  {
    prefix: 'gemini-4-hydrogen',
    family: 'Gemini 4 Hydrogen',
    contextWindow: 1048576,
    source: 'Google 官方统一上下文窗口 1M',
    pricing: { input: 1.5, cacheRead: 0.15, output: 7.5, note: '公开 API $1.5/$7.5（隐式缓存按 0.1x 估算）' },
  },
  {
    prefix: 'gemini-4-carbon',
    family: 'Gemini 4 Carbon',
    contextWindow: 1048576,
    source: 'Google 官方统一上下文窗口 1M',
    pricing: {
      input: 2.0,
      cacheRead: 0.1,
      output: 10.0,
      afterDate: '2026-12-01T00:00:00Z',
      afterPricing: { input: 4.0, cacheRead: 0.2, output: 20.0 },
      note: '11/30前 $2/$0.1/$10，12/1起 $4/$0.2/$20',
    },
  },
  {
    prefix: 'gemini-3.8-flash',
    family: 'Gemini 3.8 Flash',
    contextWindow: 1048576,
    source: 'Google 官方输入上下文窗口 1M',
    pricing: {
      input: 0.75,
      cacheRead: 0.075,
      output: 3.75,
      afterDate: '2027-01-01T00:00:00Z',
      afterPricing: { input: 1.5, cacheRead: 0.15, output: 7.5 },
      note: '12/31前 $0.75/$0.075/$3.75，1/1起翻倍',
    },
  },
  {
    prefix: 'gemini-3.5-flash',
    family: 'Gemini 3.5 Flash',
    contextWindow: 1048576,
    source: 'Google 官方输入上下文窗口 1M',
    pricing: { input: 0.3, cacheRead: 0.03, output: 2.5, note: '公开 API 参考价 ($0.30/$0.03/$2.50)' },
  },
  {
    prefix: 'claude-opus-5-5',
    family: 'Claude Opus 5.5',
    contextWindow: 1000000,
    source: 'Anthropic 5.5 官方 1M（可一键切换 200K）',
    pricing: { input: 4.0, cacheRead: 0.2, output: 20.0, note: 'Anthropic 5.5 API ($4/$0.20/$20)' },
  },
  {
    prefix: 'claude-sonnet-5-5',
    family: 'Claude Sonnet 5.5',
    contextWindow: 1000000,
    source: 'Anthropic 5.5 官方 1M（可一键切换 200K）',
    pricing: { input: 2.0, cacheRead: 0.1, output: 10.0, note: 'Anthropic 5.5 API ($2/$0.10/$10)' },
  },
  {
    prefix: 'claude-haiku-5-5',
    family: 'Claude Haiku 5.5',
    contextWindow: 200000,
    source: 'Anthropic Haiku 默认 200K',
    pricing: {
      input: 0.1,
      cacheRead: 0.01,
      output: 0.5,
      longContextThreshold: 100000,
      longContext: { input: 0.5, cacheRead: 0.05, output: 2.5 },
      note: '≤100K $0.1/$0.01/$0.5，>100K $0.5/$0.05/$2.5',
    },
  },
  {
    prefix: 'gpt-oss-120b',
    family: 'GPT-OSS 120B',
    contextWindow: 131072,
    source: 'OpenAI GPT-OSS 官方 128K',
    pricing: { input: 0.15, cacheRead: 0.075, output: 0.6, note: '第三方托管参考价 ($0.15/$0.075/$0.60)' },
  },
  {
    prefix: 'gpt-oss-20b',
    family: 'GPT-OSS 20B',
    contextWindow: 131072,
    source: 'OpenAI GPT-OSS 官方 128K',
    pricing: { input: 0.075, cacheRead: 0.0375, output: 0.3, note: '第三方托管参考价 ($0.075/$0.0375/$0.30)' },
  },
  {
    prefix: 'gemini-',
    family: 'Gemini (通用兜底)',
    contextWindow: 1048576,
    source: 'Gemini 系列通用默认 1M',
    pricing: { input: 2.0, cacheRead: 0.2, output: 10.0, note: 'Gemini 通用参考价 ($2/$0.20/$10)' },
  },
  {
    prefix: 'claude-',
    family: 'Claude (通用兜底)',
    contextWindow: 200000,
    source: 'Claude 系列通用默认 200K',
    pricing: { input: 3.0, cacheRead: 0.3, output: 15.0, note: 'Claude 通用参考价 ($3/$0.30/$15)' },
  },
  {
    prefix: 'gpt-oss-',
    family: 'GPT-OSS (通用兜底)',
    contextWindow: 131072,
    source: 'GPT-OSS 通用默认 128K',
    pricing: { input: 0.15, cacheRead: 0.075, output: 0.6, note: 'GPT-OSS 通用参考价' },
  },
];

export const DEFAULT_OVERVIEW_ORDER = ['hero', 'compact', 'quota', 'metrics', 'speed', 'chart'];

export const DEFAULT_SETTINGS = {
  warnPercent: 60,
  criticalPercent: 80,
  workingCapEnabled: true,
  workingCapTokens: 200000,
  chatBarMode: 'every-turn', // 'every-turn' | 'threshold-only' | 'off'
  showSessionStartPill: true,
  notifyAgentOnCritical: false,
  cooldownSteps: 6,
  modelOverrides: {},
  compactPromptTemplate: '保留当前目标、关键决策、已改文件路径和待办清单',
  updater: {
    repo: 'eeGinSmoke/antigravity-sidebar',
    mirrorPrefix: '',
  },
  quota: {
    enabled: true,
    codexEnabled: true,
    refreshIntervalSec: 60,
    agyPath: '',
    codexPath: '',
  },
  overview: {
    order: [...DEFAULT_OVERVIEW_ORDER],
    showHero: true,
    showCompact: true,
    showQuota: true,
    showMetrics: true,
    metricCache: true,
    metricDelta: true,
    metricEta: false,
    metricCost: true,
    showSpeed: true,
    showChart: true,
  },
  handoff: {
    includeUserMessages: true,
    includeModifiedFiles: true,
    includeCommands: true,
    includeRecentReplies: 3,
    includeArtifacts: true,
    includeMemoFile: true,
    includeTranscriptPointer: true,
    maxReplyChars: 2800,
    maxInlineChars: 11500,
    autoSwitchConversation: true,
  },
};

function ensureDataDir() {
  if (!existsSync(DATA_DIR)) {
    mkdirSync(DATA_DIR, { recursive: true });
  }
}

function clampNumber(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function sanitizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const warnPercent = clampNumber(src.warnPercent, 10, 95, DEFAULT_SETTINGS.warnPercent);
  const criticalPercent = clampNumber(
    src.criticalPercent,
    Math.min(99, warnPercent + 5),
    99,
    Math.max(DEFAULT_SETTINGS.criticalPercent, warnPercent + 5),
  );
  const workingCapTokens = clampNumber(
    src.workingCapTokens,
    16000,
    2097152,
    DEFAULT_SETTINGS.workingCapTokens,
  );
  const cooldownSteps = clampNumber(src.cooldownSteps, 1, 50, DEFAULT_SETTINGS.cooldownSteps);
  const chatBarMode = ['every-turn', 'threshold-only', 'off'].includes(src.chatBarMode)
    ? src.chatBarMode
    : DEFAULT_SETTINGS.chatBarMode;

  const modelOverrides = {};
  if (src.modelOverrides && typeof src.modelOverrides === 'object') {
    for (const [k, v] of Object.entries(src.modelOverrides)) {
      const key = String(k).trim().toLowerCase();
      const num = clampNumber(v, 16000, 4194304, 0);
      if (key && num >= 16000) {
        modelOverrides[key] = num;
      }
    }
  }

  const hSrc = src.handoff && typeof src.handoff === 'object' ? src.handoff : {};
  const hDef = DEFAULT_SETTINGS.handoff;
  const handoff = {
    includeUserMessages:
      typeof hSrc.includeUserMessages === 'boolean'
        ? hSrc.includeUserMessages
        : hDef.includeUserMessages,
    includeModifiedFiles:
      typeof hSrc.includeModifiedFiles === 'boolean'
        ? hSrc.includeModifiedFiles
        : hDef.includeModifiedFiles,
    includeCommands:
      typeof hSrc.includeCommands === 'boolean' ? hSrc.includeCommands : hDef.includeCommands,
    includeRecentReplies: clampNumber(hSrc.includeRecentReplies, 0, 8, hDef.includeRecentReplies),
    includeArtifacts:
      typeof hSrc.includeArtifacts === 'boolean' ? hSrc.includeArtifacts : hDef.includeArtifacts,
    includeMemoFile:
      typeof hSrc.includeMemoFile === 'boolean' ? hSrc.includeMemoFile : hDef.includeMemoFile,
    includeTranscriptPointer:
      typeof hSrc.includeTranscriptPointer === 'boolean'
        ? hSrc.includeTranscriptPointer
        : hDef.includeTranscriptPointer,
    maxReplyChars: clampNumber(hSrc.maxReplyChars, 400, 8000, hDef.maxReplyChars),
    maxInlineChars: clampNumber(hSrc.maxInlineChars, 3000, 18000, hDef.maxInlineChars),
    autoSwitchConversation:
      typeof hSrc.autoSwitchConversation === 'boolean'
        ? hSrc.autoSwitchConversation
        : hDef.autoSwitchConversation,
  };

  const uSrc = src.updater && typeof src.updater === 'object' ? src.updater : {};
  const uDef = DEFAULT_SETTINGS.updater;
  const rawRepo = typeof uSrc.repo === 'string' ? uSrc.repo.trim() : '';
  const rawMirror = typeof uSrc.mirrorPrefix === 'string' ? uSrc.mirrorPrefix.trim() : '';
  const updater = {
    repo: rawRepo ? rawRepo.slice(0, 160) : uDef.repo,
    mirrorPrefix: /^https?:\/\//i.test(rawMirror) ? rawMirror.slice(0, 160) : '',
  };

  const qSrc = src.quota && typeof src.quota === 'object' ? src.quota : {};
  const qDef = DEFAULT_SETTINGS.quota;
  const oSrc = src.overview && typeof src.overview === 'object' ? src.overview : {};
  const oDef = DEFAULT_SETTINGS.overview;
  const showQuota =
    typeof oSrc.showQuota === 'boolean'
      ? oSrc.showQuota
      : typeof qSrc.enabled === 'boolean'
        ? qSrc.enabled
        : oDef.showQuota;
  const quota = {
    enabled: showQuota,
    codexEnabled: typeof qSrc.codexEnabled === 'boolean' ? qSrc.codexEnabled : qDef.codexEnabled,
    refreshIntervalSec: clampNumber(qSrc.refreshIntervalSec, 20, 600, qDef.refreshIntervalSec),
    agyPath: typeof qSrc.agyPath === 'string' ? qSrc.agyPath.trim().slice(0, 260) : '',
    codexPath: typeof qSrc.codexPath === 'string' ? qSrc.codexPath.trim().slice(0, 260) : '',
  };
  const rawOrder = Array.isArray(oSrc.order) ? oSrc.order : [];
  const cleanOrder = [];
  for (const key of rawOrder) {
    const k = String(key || '').trim();
    if (DEFAULT_OVERVIEW_ORDER.includes(k) && !cleanOrder.includes(k)) {
      cleanOrder.push(k);
    }
  }
  for (const key of DEFAULT_OVERVIEW_ORDER) {
    if (!cleanOrder.includes(key)) {
      cleanOrder.push(key);
    }
  }

  const overview = {
    order: cleanOrder,
    showHero: typeof oSrc.showHero === 'boolean' ? oSrc.showHero : oDef.showHero,
    showCompact: typeof oSrc.showCompact === 'boolean' ? oSrc.showCompact : oDef.showCompact,
    showQuota,
    showMetrics: typeof oSrc.showMetrics === 'boolean' ? oSrc.showMetrics : oDef.showMetrics,
    metricCache: typeof oSrc.metricCache === 'boolean' ? oSrc.metricCache : oDef.metricCache,
    metricDelta: typeof oSrc.metricDelta === 'boolean' ? oSrc.metricDelta : oDef.metricDelta,
    metricEta: typeof oSrc.metricEta === 'boolean' ? oSrc.metricEta : oDef.metricEta,
    metricCost: typeof oSrc.metricCost === 'boolean' ? oSrc.metricCost : oDef.metricCost,
    showSpeed: typeof oSrc.showSpeed === 'boolean' ? oSrc.showSpeed : oDef.showSpeed,
    showChart: typeof oSrc.showChart === 'boolean' ? oSrc.showChart : oDef.showChart,
  };

  return {
    warnPercent,
    criticalPercent,
    workingCapEnabled:
      typeof src.workingCapEnabled === 'boolean'
        ? src.workingCapEnabled
        : DEFAULT_SETTINGS.workingCapEnabled,
    workingCapTokens,
    chatBarMode,
    showSessionStartPill:
      typeof src.showSessionStartPill === 'boolean'
        ? src.showSessionStartPill
        : DEFAULT_SETTINGS.showSessionStartPill,
    notifyAgentOnCritical:
      typeof src.notifyAgentOnCritical === 'boolean'
        ? src.notifyAgentOnCritical
        : DEFAULT_SETTINGS.notifyAgentOnCritical,
    cooldownSteps,
    modelOverrides,
    compactPromptTemplate:
      typeof src.compactPromptTemplate === 'string'
        ? src.compactPromptTemplate.slice(0, 300)
        : DEFAULT_SETTINGS.compactPromptTemplate,
    updater,
    quota,
    overview,
    handoff,
  };
}

export function loadSettings() {
  try {
    if (existsSync(SETTINGS_PATH)) {
      const parsed = JSON.parse(readFileSync(SETTINGS_PATH, 'utf-8'));
      return sanitizeSettings(parsed);
    }
  } catch {
    // Fall back to defaults on corrupted file.
  }
  return sanitizeSettings(DEFAULT_SETTINGS);
}

export function saveSettings(patch) {
  ensureDataDir();
  const current = loadSettings();
  const merged = {
    ...current,
    ...(patch && typeof patch === 'object' ? patch : {}),
    updater: {
      ...(current.updater || DEFAULT_SETTINGS.updater),
      ...(patch && patch.updater && typeof patch.updater === 'object' ? patch.updater : {}),
    },
    quota: {
      ...(current.quota || DEFAULT_SETTINGS.quota),
      ...(patch && patch.quota && typeof patch.quota === 'object' ? patch.quota : {}),
    },
    overview: {
      ...(current.overview || DEFAULT_SETTINGS.overview),
      ...(patch && patch.overview && typeof patch.overview === 'object' ? patch.overview : {}),
    },
    handoff: {
      ...(current.handoff || DEFAULT_SETTINGS.handoff),
      ...(patch && patch.handoff && typeof patch.handoff === 'object' ? patch.handoff : {}),
    },
  };
  if (patch && patch.modelOverrides && typeof patch.modelOverrides === 'object') {
    const nextOverrides = { ...current.modelOverrides };
    for (const [k, v] of Object.entries(patch.modelOverrides)) {
      const key = String(k).trim().toLowerCase();
      if (!key) continue;
      if (v === null || v === undefined || v === '' || Number(v) <= 0) {
        delete nextOverrides[key];
      } else {
        nextOverrides[key] = v;
      }
    }
    merged.modelOverrides = nextOverrides;
  }
  const clean = sanitizeSettings(merged);
  writeFileSync(SETTINGS_PATH, JSON.stringify(clean, null, 2), 'utf-8');
  return clean;
}

export function loadAlertState() {
  try {
    if (existsSync(ALERT_STATE_PATH)) {
      const parsed = JSON.parse(readFileSync(ALERT_STATE_PATH, 'utf-8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {
    // Ignore corrupted state.
  }
  return {};
}

export function saveAlertState(state) {
  ensureDataDir();
  const entries = Object.entries(state || {});
  // Keep only the 60 most recently updated conversations.
  entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
  const trimmed = Object.fromEntries(entries.slice(0, 60));
  writeFileSync(ALERT_STATE_PATH, JSON.stringify(trimmed, null, 2), 'utf-8');
}

export function resolveModelSpec(modelId, settings) {
  const normalized = String(modelId || '').trim().toLowerCase();
  const overrides = settings?.modelOverrides || {};

  // 1. Exact override on full model ID
  if (normalized && overrides[normalized]) {
    const base = matchCatalogEntry(normalized);
    return {
      modelId: modelId || 'unknown',
      overrideKey: normalized,
      family: base?.family || modelId || '未知模型',
      contextWindow: overrides[normalized],
      defaultContextWindow: base?.contextWindow || 200000,
      source: '自定义上限',
      isOverridden: true,
    };
  }

  // 2. Prefix override (e.g. "gemini-4-neon" matches "gemini-4-neon-xhigh")
  if (normalized) {
    const overrideKeys = Object.keys(overrides).sort((a, b) => b.length - a.length);
    for (const key of overrideKeys) {
      if (normalized.startsWith(key)) {
        const base = matchCatalogEntry(normalized);
        return {
          modelId: modelId || 'unknown',
          overrideKey: key,
          family: base?.family || key,
          contextWindow: overrides[key],
          defaultContextWindow: base?.contextWindow || 200000,
          source: '自定义上限',
          isOverridden: true,
        };
      }
    }
  }

  // 3. Built-in official catalog
  const entry = matchCatalogEntry(normalized);
  if (entry) {
    return {
      modelId: modelId || 'unknown',
      overrideKey: entry.prefix,
      family: entry.family,
      contextWindow: entry.contextWindow,
      defaultContextWindow: entry.contextWindow,
      source: entry.source,
      isOverridden: false,
    };
  }

  return {
    modelId: modelId || 'unknown',
    overrideKey: normalized || 'unknown',
    family: modelId || '未知模型',
    contextWindow: 200000,
    defaultContextWindow: 200000,
    source: '未知模型默认 200K（可在设置中调整）',
    isOverridden: false,
  };
}

function matchCatalogEntry(normalized) {
  if (!normalized) return null;
  for (const item of DEFAULT_MODEL_CATALOG) {
    if (normalized.startsWith(item.prefix)) {
      return item;
    }
  }
  return null;
}

export function resolveModelPricing(modelId, contextTokens = 0, timestampMs = null) {
  const normalized = String(modelId || '').trim().toLowerCase();
  const entry = matchCatalogEntry(normalized);
  const raw = entry?.pricing || {
    input: 2.0,
    cacheRead: 0.2,
    output: 10.0,
    note: '未知模型默认参考价 ($2/$0.20/$10)',
  };

  let rates = { input: raw.input, cacheRead: raw.cacheRead, output: raw.output };
  const refTime = Number.isFinite(timestampMs) ? timestampMs : Date.now();
  if (raw.afterDate && raw.afterPricing && refTime >= Date.parse(raw.afterDate)) {
    rates = { ...raw.afterPricing };
  }
  if (raw.longContextThreshold && raw.longContext && contextTokens > raw.longContextThreshold) {
    rates = { ...raw.longContext };
  }

  return {
    ...rates,
    family: entry?.family || modelId || '未知模型',
    note: raw.note || '',
  };
}

export function computeCallCost({ inputTokens, cacheReadTokens, outputTokens, contextTokens, model, timestampMs }) {
  const pricing = resolveModelPricing(model, contextTokens, timestampMs);
  const inputCost = (Math.max(0, inputTokens) / 1e6) * pricing.input;
  const cacheReadCost = (Math.max(0, cacheReadTokens) / 1e6) * pricing.cacheRead;
  const outputCost = (Math.max(0, outputTokens) / 1e6) * pricing.output;
  const totalCost = inputCost + cacheReadCost + outputCost;
  const savedByCache =
    (Math.max(0, cacheReadTokens) / 1e6) * Math.max(0, pricing.input - pricing.cacheRead);
  return {
    input: inputCost,
    cacheRead: cacheReadCost,
    output: outputCost,
    total: totalCost,
    savedByCache,
    rates: { input: pricing.input, cacheRead: pricing.cacheRead, output: pricing.output },
    note: pricing.note,
  };
}

export function findAppDataDirs() {
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      return existsSync(join(appData, 'brain')) ? [appData] : [];
    }
  }
  const root = join(homedir(), '.gemini');
  try {
    return readdirSync(root)
      .sort()
      .map((name) => join(root, name))
      .filter((dir) => existsSync(join(dir, 'brain')));
  } catch {
    return [];
  }
}

export function findTranscriptForConversation(conversationId) {
  if (!conversationId || !ID_RE.test(conversationId)) return null;
  const appDirs = findAppDataDirs();
  for (const appDir of appDirs) {
    const compactPath = join(
      appDir,
      'brain',
      conversationId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    if (existsSync(compactPath)) return compactPath;
    const fullPath = join(
      appDir,
      'brain',
      conversationId,
      '.system_generated',
      'logs',
      'transcript_full.jsonl',
    );
    if (existsSync(fullPath)) return fullPath;
  }
  return null;
}

export function preferCompactTranscriptPath(transcriptPath) {
  if (!transcriptPath) return null;
  if (transcriptPath.endsWith('transcript_full.jsonl')) {
    const sibling = join(dirname(transcriptPath), 'transcript.jsonl');
    if (existsSync(sibling)) return sibling;
  }
  return existsSync(transcriptPath) ? transcriptPath : null;
}

const parseCache = new Map(); // path -> { key, parsed }

export function parseTranscriptFile(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  let st;
  try {
    st = statSync(filePath);
  } catch {
    return null;
  }
  const cacheKey = `${st.mtimeMs}:${st.size}`;
  const cached = parseCache.get(filePath);
  if (cached && cached.key === cacheKey) {
    return cached.parsed;
  }

  let text;
  try {
    text = readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }

  const lines = text.split(/\r?\n/);
  const calls = [];
  let userTurns = 0;
  let totalSteps = 0;
  let cumulativeInputNew = 0;
  let cumulativeCacheRead = 0;
  let cumulativeOutput = 0;
  let cumulativeCostUsd = 0;
  let cumulativeInputCostUsd = 0;
  let cumulativeCacheCostUsd = 0;
  let cumulativeOutputCostUsd = 0;
  let cumulativeCacheSavedUsd = 0;

  const rawObjs = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      rawObjs.push(JSON.parse(line));
    } catch {
      continue;
    }
  }

  for (let i = 0; i < rawObjs.length; i++) {
    const obj = rawObjs[i];
    totalSteps += 1;
    if (obj.type === 'USER_INPUT' && obj.source === 'USER_EXPLICIT') {
      userTurns += 1;
    }
    if (obj.type === 'PLANNER_RESPONSE' && typeof obj.input_tokens === 'number') {
      const next = rawObjs[i + 1];
      let nextSameTurnTs = null;
      if (next) {
        const isSameTurnNext =
          next.type === 'GENERIC' ||
          (next.type === 'SYSTEM_MESSAGE' &&
            next.source === 'SYSTEM' &&
            String(next.content || '').includes('Context Monitor'));
        if (isSameTurnNext && next.created_at) {
          const nt = Date.parse(next.created_at);
          if (Number.isFinite(nt)) nextSameTurnTs = nt;
        }
      }
      const inputTokens = Math.max(0, Number(obj.input_tokens) || 0);
      const cacheReadTokens = Math.max(0, Number(obj.cache_read_tokens) || 0);
      const outputTokens = Math.max(0, Number(obj.output_tokens) || 0);
      const contextTokens = inputTokens + cacheReadTokens;
      const prev = calls.length > 0 ? calls[calls.length - 1] : null;
      const delta = prev ? contextTokens - prev.contextTokens : contextTokens;
      const compacted = Boolean(
        prev && prev.contextTokens >= 30000 && contextTokens < prev.contextTokens * 0.65,
      );
      const currModel = obj.model || '';
      const prevModel = prev?.model || '';
      const modelChanged = Boolean(prevModel && currModel && prevModel !== currModel);
      const currTs = obj.created_at ? Date.parse(obj.created_at) : NaN;
      const prevTs = prev?.createdAt ? Date.parse(prev.createdAt) : NaN;
      const gapMinutes =
        Number.isFinite(currTs) && Number.isFinite(prevTs) && currTs >= prevTs
          ? Math.round(((currTs - prevTs) / 60000) * 10) / 10
          : null;

      const cacheMissed = Boolean(
        prev &&
          prev.cacheReadTokens >= 5000 &&
          !compacted &&
          (cacheReadTokens === 0 ||
            (cacheReadTokens < prev.cacheReadTokens * 0.25 &&
              contextTokens >= prev.contextTokens * 0.7)),
      );

      let cacheMissReason = '';
      if (cacheMissed) {
        if (modelChanged) {
          cacheMissReason = '切换模型';
        } else if (gapMinutes !== null && gapMinutes >= 25) {
          cacheMissReason = '闲置超时';
        } else if (
          gapMinutes !== null &&
          gapMinutes >= 4.5 &&
          currModel.toLowerCase().startsWith('claude')
        ) {
          cacheMissReason = '5m TTL 过期';
        } else {
          cacheMissReason = '前缀变更/后端淘汰';
        }
      }

      const cost = computeCallCost({
        inputTokens,
        cacheReadTokens,
        outputTokens,
        contextTokens,
        model: currModel,
        timestampMs: Number.isFinite(currTs) ? currTs : null,
      });

      cumulativeInputNew += inputTokens;
      cumulativeCacheRead += cacheReadTokens;
      cumulativeOutput += outputTokens;
      cumulativeCostUsd += cost.total;
      cumulativeInputCostUsd += cost.input;
      cumulativeCacheCostUsd += cost.cacheRead;
      cumulativeOutputCostUsd += cost.output;
      cumulativeCacheSavedUsd += cost.savedByCache;

      calls.push({
        index: calls.length + 1,
        stepIndex: typeof obj.step_index === 'number' ? obj.step_index : totalSteps - 1,
        createdAt: obj.created_at || null,
        createdAtMs: Number.isFinite(currTs) ? currTs : null,
        nextSameTurnTs,
        gapMinutes,
        model: currModel,
        prevModel: modelChanged ? prevModel : '',
        modelChanged,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        contextTokens,
        cacheHitRate: contextTokens > 0 ? (cacheReadTokens / contextTokens) * 100 : 0,
        cacheMissed,
        cacheMissedTokens: cacheMissed ? inputTokens : 0,
        cacheMissReason,
        cost,
        delta,
        compacted,
        droppedTokens: compacted ? prev.contextTokens - contextTokens : 0,
        hasToolCalls: Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0,
      });
    }
  }

  const parsed = {
    etag: cacheKey,
    mtimeMs: st.mtimeMs,
    filePath,
    totalSteps,
    userTurns,
    calls,
    cumulativeInputNew,
    cumulativeCacheRead,
    cumulativeOutput,
    cumulativeCostUsd,
    cumulativeInputCostUsd,
    cumulativeCacheCostUsd,
    cumulativeOutputCostUsd,
    cumulativeCacheSavedUsd,
  };
  parseCache.set(filePath, { key: cacheKey, parsed });
  return parsed;
}

export function computeContextReport(parsed, settings, fallbackModel = '') {
  const effectiveSettings = sanitizeSettings(settings);
  const calls = parsed?.calls || [];
  const latest = calls.length > 0 ? calls[calls.length - 1] : null;
  const activeModel = latest?.model || fallbackModel || '';
  const modelSpec = resolveModelSpec(activeModel, effectiveSettings);

  const usedTokens = latest ? latest.contextTokens : 0;
  const cachedTokens = latest ? latest.cacheReadTokens : 0;
  const uncachedTokens = latest ? latest.inputTokens : 0;
  const lastOutputTokens = latest ? latest.outputTokens : 0;
  const modelLimit = modelSpec.contextWindow;
  const modelPercent = modelLimit > 0 ? (usedTokens / modelLimit) * 100 : 0;
  const remainingModelTokens = Math.max(0, modelLimit - usedTokens);

  const workingCapActive = Boolean(
    effectiveSettings.workingCapEnabled && effectiveSettings.workingCapTokens < modelLimit,
  );
  const workingCapTokens = workingCapActive ? effectiveSettings.workingCapTokens : null;
  const workingCapPercent = workingCapActive ? (usedTokens / workingCapTokens) * 100 : null;
  const workingCapWarnTokens = workingCapActive ? Math.round(workingCapTokens * 0.8) : null;

  const modelWarnTokens = Math.round((modelLimit * effectiveSettings.warnPercent) / 100);
  const modelCriticalTokens = Math.round((modelLimit * effectiveSettings.criticalPercent) / 100);

  const effectiveCriticalTokens = workingCapActive
    ? Math.min(modelCriticalTokens, workingCapTokens)
    : modelCriticalTokens;
  const effectiveWarnTokens = workingCapActive
    ? Math.min(modelWarnTokens, workingCapWarnTokens)
    : modelWarnTokens;

  let level = 'normal';
  let triggerReason = '';

  if (usedTokens >= modelCriticalTokens) {
    level = 'critical';
    triggerReason = `已达到模型窗口 ${effectiveSettings.criticalPercent}% 强提醒阈值`;
  } else if (workingCapActive && usedTokens >= workingCapTokens) {
    level = 'critical';
    triggerReason = `已达到 ${formatTokens(workingCapTokens)} 工作水位上限`;
  } else if (usedTokens >= modelWarnTokens) {
    level = 'warning';
    triggerReason = `已达到模型窗口 ${effectiveSettings.warnPercent}% 预警阈值`;
  } else if (workingCapActive && usedTokens >= workingCapWarnTokens) {
    level = 'warning';
    triggerReason = `已接近 ${formatTokens(workingCapTokens)} 工作水位（80%）`;
  }

  // Average positive delta over recent non-compacted calls
  const recentPositiveDeltas = calls
    .slice(-6)
    .filter((c, i) => !(i === 0 && calls.length <= 6) && !c.compacted && c.delta > 0)
    .map((c) => c.delta);
  const avgGrowthPerCall =
    recentPositiveDeltas.length > 0
      ? Math.round(
          recentPositiveDeltas.reduce((acc, n) => acc + n, 0) / recentPositiveDeltas.length,
        )
      : 0;

  const remainingToCritical = Math.max(0, effectiveCriticalTokens - usedTokens);
  const estCallsToCritical =
    avgGrowthPerCall > 0 && remainingToCritical > 0
      ? Math.max(1, Math.floor(remainingToCritical / avgGrowthPerCall))
      : remainingToCritical === 0 && usedTokens > 0
        ? 0
        : null;

  const compactions = calls.filter((c) => c.compacted).length;
  const modelSwitches = calls.filter((c) => c.modelChanged).length;
  const cacheMissCalls = calls.filter((c) => c.cacheMissed);
  const cacheMisses = cacheMissCalls.length;
  const coldRecomputeTokens = cacheMissCalls.reduce((acc, c) => acc + c.cacheMissedTokens, 0);
  const coldRecomputeCostUsd = cacheMissCalls.reduce((acc, c) => acc + (c.cost?.input || 0), 0);
  const maxCallCostUsd = calls.reduce((m, c) => Math.max(m, c.cost?.total || 0), 0);
  const activePricing = resolveModelPricing(activeModel, usedTokens);

  const cumulativeOutput = parsed?.cumulativeOutput || 0;
  const cumulativeInputNew = parsed?.cumulativeInputNew || 0;
  const cumulativeCacheRead = parsed?.cumulativeCacheRead || 0;
  const cumulativeTotalTokens = cumulativeInputNew + cumulativeCacheRead + cumulativeOutput;
  const cumulativeNewAndOutputTokens = cumulativeInputNew + cumulativeOutput;

  return {
    hasData: Boolean(latest),
    etag: parsed?.etag || 'empty',
    model: modelSpec,
    activePricing,
    latest,
    usedTokens,
    cachedTokens,
    uncachedTokens,
    lastOutputTokens,
    cacheHitRate: latest ? latest.cacheHitRate : 0,
    latestCacheMissed: Boolean(latest?.cacheMissed),
    latestCacheMissReason: latest?.cacheMissReason || '',
    latestGapMinutes: latest?.gapMinutes ?? null,
    cacheMisses,
    coldRecomputeTokens,
    coldRecomputeCostUsd,
    totalCostUsd: parsed?.cumulativeCostUsd || 0,
    lastCallCostUsd: latest?.cost?.total || 0,
    maxCallCostUsd,
    cacheSavedUsd: parsed?.cumulativeCacheSavedUsd || 0,
    costBreakdown: {
      input: parsed?.cumulativeInputCostUsd || 0,
      cacheRead: parsed?.cumulativeCacheCostUsd || 0,
      output: parsed?.cumulativeOutputCostUsd || 0,
    },
    modelLimit,
    modelPercent,
    remainingModelTokens,
    workingCapActive,
    workingCapTokens,
    workingCapPercent,
    effectiveWarnTokens,
    effectiveCriticalTokens,
    level,
    triggerReason,
    avgGrowthPerCall,
    estCallsToCritical,
    compactions,
    modelSwitches,
    userTurns: parsed?.userTurns || 0,
    callCount: calls.length,
    cumulativeOutput,
    cumulativeInputNew,
    cumulativeCacheRead,
    cumulativeTotalTokens,
    cumulativeNewAndOutputTokens,
    history: calls.slice(-80),
  };
}

export function formatTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1000000) {
    const m = num / 1000000;
    return `${m >= 10 ? m.toFixed(1) : m.toFixed(2)}M`;
  }
  if (num >= 1000) {
    const k = num / 1000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1)}K`;
  }
  return String(Math.round(num));
}

export function formatWindowBadge(n) {
  const num = Number(n) || 0;
  if (num === 1048576 || num === 1000000) return '1M';
  if (num === 524288) return '512K';
  if (num === 262144) return '256K';
  if (num === 131072) return '128K';
  return formatTokens(num);
}

export function formatUsd(amount, detailed = false) {
  const v = Number(amount) || 0;
  if (v <= 0) return '$0.00';
  if (detailed) {
    if (v < 0.001) return `$${v.toFixed(4)}`;
    if (v < 0.1) return `$${v.toFixed(4)}`;
    if (v < 10) return `$${v.toFixed(3)}`;
    return `$${v.toFixed(2)}`;
  }
  if (v < 0.01) return `$${v.toFixed(3)}`;
  if (v < 1) return `$${v.toFixed(3)}`;
  return `$${v.toFixed(2)}`;
}
