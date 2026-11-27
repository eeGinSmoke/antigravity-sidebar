import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DATA_DIR,
  ID_RE,
  computeCallCost,
  findAppDataDirs,
  resolveModelSpec,
} from './core.mjs';

export const TIMING_STATE_PATH = join(DATA_DIR, 'timing-state.json');
export const STEP_TIMINGS_PATH = join(DATA_DIR, 'step-timings.json');
export const STATS_INDEX_PATH = join(DATA_DIR, 'stats-index.json');

const MIN_VALID_MS = 120;
const MAX_VALID_MS = 600000;
const MAX_SANITY_TPS = 2500;
const LONG_OUTPUT_THRESHOLD = 800;

function ensureDataDir() {
  if (!existsSync(DATA_DIR)) {
    mkdirSync(DATA_DIR, { recursive: true });
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    if (existsSync(filePath)) {
      const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {
    // Ignore corrupted cache/state files.
  }
  return fallback;
}

function writeJsonSafe(filePath, obj) {
  ensureDataDir();
  writeFileSync(filePath, JSON.stringify(obj), 'utf-8');
}

function parseIsoMs(val) {
  if (!val) return NaN;
  const ms = Date.parse(val);
  return Number.isFinite(ms) ? ms : NaN;
}

function extractFirstToolStepTs(transcriptPath, afterStepIndex) {
  if (!transcriptPath || !existsSync(transcriptPath)) return NaN;
  let text;
  try {
    text = readFileSync(transcriptPath, 'utf-8');
  } catch {
    return NaN;
  }
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof obj.step_index === 'number' && obj.step_index <= afterStepIndex) {
      continue;
    }
    if (obj.type === 'GENERIC') {
      const createdInBody = String(obj.content || '').match(/Created At:\s*([^\s\r\n]+)/i);
      const bodyMs = createdInBody ? parseIsoMs(createdInBody[1]) : NaN;
      const stepMs = parseIsoMs(obj.created_at);
      return Number.isFinite(bodyMs) ? bodyMs : stepMs;
    }
    if (obj.type === 'PLANNER_RESPONSE') {
      break;
    }
  }
  return NaN;
}

export function recordPreInvocation({
  conversationId,
  invocationNum = null,
  initialNumSteps = null,
  timestampMs = Date.now(),
}) {
  if (!conversationId) return;
  const state = readJsonSafe(TIMING_STATE_PATH, { pending: {} });
  if (!state.pending || typeof state.pending !== 'object') {
    state.pending = {};
  }
  state.pending[conversationId] = {
    startedAtMs: timestampMs,
    invocationNum: Number.isFinite(Number(invocationNum)) ? Number(invocationNum) : null,
    initialNumSteps: Number.isFinite(Number(initialNumSteps)) ? Number(initialNumSteps) : null,
    updatedAt: timestampMs,
  };

  const entries = Object.entries(state.pending)
    .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0))
    .slice(0, 50);
  state.pending = Object.fromEntries(entries);
  writeJsonSafe(TIMING_STATE_PATH, state);
}

export function loadStepTimings() {
  return readJsonSafe(STEP_TIMINGS_PATH, { version: 1, revision: 0, byConv: {} });
}

export function recordPostInvocationTiming({
  conversationId,
  invocationNum = null,
  transcriptPath,
  parsed,
  postMs = Date.now(),
}) {
  if (!conversationId || !parsed || !Array.isArray(parsed.calls) || parsed.calls.length === 0) {
    return null;
  }
  const latest = parsed.calls[parsed.calls.length - 1];
  if (!latest || typeof latest.stepIndex !== 'number') return null;

  const state = readJsonSafe(TIMING_STATE_PATH, { pending: {} });
  const pending = state.pending?.[conversationId];
  if (!pending || !Number.isFinite(pending.startedAtMs)) return null;

  const elapsed = postMs - pending.startedAtMs;
  // Stale pending entry (> 15 min) or mismatched future invocation
  if (elapsed < 0 || elapsed > 900000) return null;
  if (
    pending.invocationNum !== null &&
    invocationNum !== null &&
    Number(invocationNum) !== Number(pending.invocationNum)
  ) {
    return null;
  }

  let durationMs = null;
  let source = null;

  if (!latest.hasToolCalls) {
    durationMs = Math.max(MIN_VALID_MS, Math.round(elapsed));
    source = 'hook-ms';
  } else {
    const firstToolTs = extractFirstToolStepTs(transcriptPath, latest.stepIndex);
    if (
      Number.isFinite(firstToolTs) &&
      firstToolTs >= pending.startedAtMs - 1000 &&
      firstToolTs <= postMs + 1000
    ) {
      // Tool step created_at has 1s truncation; floor slightly to avoid 0ms collapse.
      durationMs = Math.max(250, Math.round(firstToolTs - pending.startedAtMs));
      source = 'hook+step';
    }
  }

  // Consume pending entry once handled for this invocation.
  delete state.pending[conversationId];
  writeJsonSafe(TIMING_STATE_PATH, state);

  if (!durationMs || durationMs > MAX_VALID_MS) return null;

  const store = loadStepTimings();
  if (!store.byConv || typeof store.byConv !== 'object') store.byConv = {};
  const convMap = store.byConv[conversationId] && typeof store.byConv[conversationId] === 'object'
    ? store.byConv[conversationId]
    : {};

  convMap[String(latest.stepIndex)] = {
    durationMs,
    source,
    model: latest.model || '',
    outputTokens: latest.outputTokens || 0,
    measuredAt: postMs,
  };

  store.byConv[conversationId] = {
    ...convMap,
    _updatedAt: postMs,
  };
  store.revision = (Number(store.revision) || 0) + 1;

  // Keep up to 160 most recent conversations in timing store.
  const convEntries = Object.entries(store.byConv)
    .sort((a, b) => (b[1]?._updatedAt || 0) - (a[1]?._updatedAt || 0))
    .slice(0, 160);
  store.byConv = Object.fromEntries(convEntries);
  writeJsonSafe(STEP_TIMINGS_PATH, store);

  return { stepIndex: latest.stepIndex, durationMs, source };
}

export function resolveCallDuration(call, convTimingMap) {
  const out = Number(call?.outputTokens) || 0;
  if (out <= 0) return null;

  const hookRec = convTimingMap?.[String(call.stepIndex)];
  if (hookRec && Number.isFinite(hookRec.durationMs) && hookRec.durationMs >= MIN_VALID_MS) {
    const tps = out / (hookRec.durationMs / 1000);
    if (tps > 0 && tps <= MAX_SANITY_TPS) {
      return {
        durationMs: hookRec.durationMs,
        source: hookRec.source || 'hook-ms',
        isHook: true,
      };
    }
  }

  const nextTs = Number(call?.nextSameTurnTs);
  const currTs = Number.isFinite(call?.createdAtMs) ? call.createdAtMs : parseIsoMs(call?.createdAt);
  if (Number.isFinite(nextTs) && Number.isFinite(currTs)) {
    const dtMs = nextTs - currTs;
    if (dtMs >= 1000 && dtMs <= MAX_VALID_MS) {
      const tps = out / (dtMs / 1000);
      if (tps > 0 && tps <= MAX_SANITY_TPS) {
        return {
          durationMs: dtMs,
          source: 'transcript-est',
          isHook: false,
        };
      }
    }
  }

  return null;
}

function createSpeedAccumulator() {
  return {
    calls: 0,
    timedCalls: 0,
    hookTimedCalls: 0,
    timedOutput: 0,
    timedDurationMs: 0,
    longTimedCalls: 0,
    longOutput: 0,
    longDurationMs: 0,
  };
}

function addSpeedSample(acc, outTokens, timing) {
  acc.calls += 1;
  if (!timing) return;
  acc.timedCalls += 1;
  if (timing.isHook) acc.hookTimedCalls += 1;
  acc.timedOutput += outTokens;
  acc.timedDurationMs += timing.durationMs;
  if (outTokens >= LONG_OUTPUT_THRESHOLD) {
    acc.longTimedCalls += 1;
    acc.longOutput += outTokens;
    acc.longDurationMs += timing.durationMs;
  }
}

function finalizeSpeed(acc) {
  const avgTps =
    acc.timedDurationMs > 0
      ? Math.round((acc.timedOutput / (acc.timedDurationMs / 1000)) * 10) / 10
      : null;
  const longAvgTps =
    acc.longDurationMs > 0
      ? Math.round((acc.longOutput / (acc.longDurationMs / 1000)) * 10) / 10
      : null;
  const coveragePct = acc.calls > 0 ? Math.round((acc.timedCalls / acc.calls) * 100) : 0;
  return {
    calls: acc.calls,
    timedCalls: acc.timedCalls,
    hookTimedCalls: acc.hookTimedCalls,
    longTimedCalls: acc.longTimedCalls,
    avgTps,
    longAvgTps,
    coveragePct,
  };
}

export function computeSessionSpeedReport(parsed, conversationId, settings) {
  const calls = parsed?.calls || [];
  if (calls.length === 0) {
    return {
      hasSpeed: false,
      avgTps: null,
      longAvgTps: null,
      timedCalls: 0,
      hookTimedCalls: 0,
      longTimedCalls: 0,
      coveragePct: 0,
      models: [],
    };
  }

  const timings = loadStepTimings();
  const convMap = conversationId ? timings.byConv?.[conversationId] : null;
  const overall = createSpeedAccumulator();
  const byModel = new Map();

  for (const call of calls) {
    const modelKey = String(call.model || 'unknown').trim() || 'unknown';
    if (!byModel.has(modelKey)) {
      byModel.set(modelKey, createSpeedAccumulator());
    }
    const timing = resolveCallDuration(call, convMap);
    addSpeedSample(overall, call.outputTokens || 0, timing);
    addSpeedSample(byModel.get(modelKey), call.outputTokens || 0, timing);
  }

  const summary = finalizeSpeed(overall);
  const models = Array.from(byModel.entries())
    .map(([modelId, acc]) => {
      const spec = resolveModelSpec(modelId, settings);
      return {
        modelId,
        family: spec.family,
        ...finalizeSpeed(acc),
      };
    })
    .sort((a, b) => b.calls - a.calls);

  return {
    hasSpeed: summary.timedCalls > 0,
    ...summary,
    models,
  };
}

function summarizeTranscriptForIndex(filePath) {
  const calls = [];
  let text;
  try {
    text = readFileSync(filePath, 'utf-8');
  } catch {
    return calls;
  }
  const lines = text.split(/\r?\n/);
  const objs = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      objs.push(JSON.parse(line));
    } catch {
      // Skip malformed line.
    }
  }

  for (let i = 0; i < objs.length; i++) {
    const obj = objs[i];
    if (obj.type !== 'PLANNER_RESPONSE' || typeof obj.input_tokens !== 'number') continue;
    const inputTokens = Math.max(0, Number(obj.input_tokens) || 0);
    const cacheReadTokens = Math.max(0, Number(obj.cache_read_tokens) || 0);
    const outputTokens = Math.max(0, Number(obj.output_tokens) || 0);
    const contextTokens = inputTokens + cacheReadTokens;
    const model = String(obj.model || '').trim() || 'unknown';
    const ts = parseIsoMs(obj.created_at);

    const next = objs[i + 1];
    let nextSameTurnTs = null;
    if (next) {
      const isSameTurnNext =
        next.type === 'GENERIC' ||
        (next.type === 'SYSTEM_MESSAGE' &&
          next.source === 'SYSTEM' &&
          String(next.content || '').includes('Context Monitor'));
      if (isSameTurnNext) {
        const nt = parseIsoMs(next.created_at);
        if (Number.isFinite(nt)) nextSameTurnTs = nt;
      }
    }

    const cost = computeCallCost({
      inputTokens,
      cacheReadTokens,
      outputTokens,
      contextTokens,
      model,
      timestampMs: Number.isFinite(ts) ? ts : null,
    });

    calls.push({
      stepIndex: typeof obj.step_index === 'number' ? obj.step_index : i,
      ts: Number.isFinite(ts) ? ts : null,
      model,
      in: inputTokens,
      cache: cacheReadTokens,
      out: outputTokens,
      costTotal: cost.total,
      costIn: cost.input,
      costCache: cost.cacheRead,
      costOut: cost.output,
      savedUsd: cost.savedByCache,
      nextTs: nextSameTurnTs,
    });
  }
  return calls;
}

function listAllTranscriptFiles() {
  const results = [];
  const seenConv = new Set();
  for (const appDir of findAppDataDirs()) {
    const brainDir = join(appDir, 'brain');
    let entries;
    try {
      entries = readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || !ID_RE.test(ent.name) || seenConv.has(ent.name)) continue;
      const logsDir = join(brainDir, ent.name, '.system_generated', 'logs');
      const compact = join(logsDir, 'transcript.jsonl');
      const full = join(logsDir, 'transcript_full.jsonl');
      const target = existsSync(compact) ? compact : existsSync(full) ? full : null;
      if (target) {
        seenConv.add(ent.name);
        results.push({ conversationId: ent.name, filePath: target });
      }
    }
  }
  return results;
}

function getBucketKey(tsMs, range, tzOffsetMinutes = 480) {
  // Shift to Asia/Shanghai (UTC+8) by default for clean local day/hour grouping.
  const d = new Date(tsMs + tzOffsetMinutes * 60000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hour = String(d.getUTCHours()).padStart(2, '0');
  if (range === '24h') {
    return `${m}-${day} ${hour}:00`;
  }
  return `${y}-${m}-${day}`;
}

export function computeHistoricalStats({ range = '7d', force = false, settings = null } = {}) {
  const validRange = ['24h', '7d', '30d', 'all'].includes(range) ? range : '7d';
  const nowMs = Date.now();
  const cutoffMs =
    validRange === '24h'
      ? nowMs - 24 * 3600 * 1000
      : validRange === '7d'
        ? nowMs - 7 * 24 * 3600 * 1000
        : validRange === '30d'
          ? nowMs - 30 * 24 * 3600 * 1000
          : 0;

  const files = listAllTranscriptFiles();
  const cachedIndex = force ? { files: {} } : readJsonSafe(STATS_INDEX_PATH, { files: {} });
  if (!cachedIndex.files || typeof cachedIndex.files !== 'object') {
    cachedIndex.files = {};
  }

  let indexDirty = false;
  const activePaths = new Set();
  const timings = loadStepTimings();

  const totalSpeed = createSpeedAccumulator();
  const sessionSet = new Set();
  const byModel = new Map();
  const byBucket = new Map();

  let totalCalls = 0;
  let totalInputNew = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let totalCostUsd = 0;
  let totalCostIn = 0;
  let totalCostCache = 0;
  let totalCostOut = 0;
  let totalSavedUsd = 0;
  let sigParts = [];

  for (const item of files) {
    activePaths.add(item.filePath);
    let st;
    try {
      st = statSync(item.filePath);
    } catch {
      continue;
    }
    const fileKey = `${st.mtimeMs}:${st.size}`;
    sigParts.push(`${item.conversationId}:${fileKey}`);

    let entry = cachedIndex.files[item.filePath];
    if (!entry || entry.key !== fileKey || !Array.isArray(entry.calls)) {
      const calls = summarizeTranscriptForIndex(item.filePath);
      entry = {
        key: fileKey,
        conversationId: item.conversationId,
        mtimeMs: st.mtimeMs,
        calls,
      };
      cachedIndex.files[item.filePath] = entry;
      indexDirty = true;
    }

    const convTimings = timings.byConv?.[item.conversationId] || null;

    for (const c of entry.calls) {
      const ts = Number(c.ts);
      if (cutoffMs > 0 && (!Number.isFinite(ts) || ts < cutoffMs)) {
        continue;
      }

      sessionSet.add(item.conversationId);
      totalCalls += 1;
      totalInputNew += c.in;
      totalCacheRead += c.cache;
      totalOutput += c.out;
      totalCostUsd += c.costTotal;
      totalCostIn += c.costIn;
      totalCostCache += c.costCache;
      totalCostOut += c.costOut;
      totalSavedUsd += c.savedUsd;

      const timing = resolveCallDuration(
        {
          stepIndex: c.stepIndex,
          outputTokens: c.out,
          createdAtMs: ts,
          nextSameTurnTs: c.nextTs,
        },
        convTimings,
      );
      addSpeedSample(totalSpeed, c.out, timing);

      const modelId = c.model || 'unknown';
      if (!byModel.has(modelId)) {
        const spec = resolveModelSpec(modelId, settings);
        byModel.set(modelId, {
          modelId,
          family: spec.family,
          sessions: new Set(),
          inputNew: 0,
          cacheRead: 0,
          output: 0,
          costUsd: 0,
          cacheSavedUsd: 0,
          speed: createSpeedAccumulator(),
        });
      }
      const mRec = byModel.get(modelId);
      mRec.sessions.add(item.conversationId);
      mRec.inputNew += c.in;
      mRec.cacheRead += c.cache;
      mRec.output += c.out;
      mRec.costUsd += c.costTotal;
      mRec.cacheSavedUsd += c.savedUsd;
      addSpeedSample(mRec.speed, c.out, timing);

      if (Number.isFinite(ts)) {
        const bKey = getBucketKey(ts, validRange);
        if (!byBucket.has(bKey)) {
          byBucket.set(bKey, {
            key: bKey,
            calls: 0,
            inputNew: 0,
            cacheRead: 0,
            output: 0,
            totalTokens: 0,
            costUsd: 0,
            sortTs: ts,
          });
        }
        const b = byBucket.get(bKey);
        b.calls += 1;
        b.inputNew += c.in;
        b.cacheRead += c.cache;
        b.output += c.out;
        b.totalTokens += c.in + c.cache + c.out;
        b.costUsd += c.costTotal;
        if (ts < b.sortTs) b.sortTs = ts;
      }
    }
  }

  for (const p of Object.keys(cachedIndex.files)) {
    if (!activePaths.has(p)) {
      delete cachedIndex.files[p];
      indexDirty = true;
    }
  }
  if (indexDirty) {
    writeJsonSafe(STATS_INDEX_PATH, cachedIndex);
  }

  const totalTokens = totalInputNew + totalCacheRead + totalOutput;
  const netTokens = totalInputNew + totalOutput;
  const totalCtxTokens = totalInputNew + totalCacheRead;
  const cacheHitRate = totalCtxTokens > 0 ? (totalCacheRead / totalCtxTokens) * 100 : 0;
  const speedSummary = finalizeSpeed(totalSpeed);

  const models = Array.from(byModel.values())
    .map((m) => {
      const mTotal = m.inputNew + m.cacheRead + m.output;
      const mCtx = m.inputNew + m.cacheRead;
      const mSpeed = finalizeSpeed(m.speed);
      return {
        modelId: m.modelId,
        family: m.family,
        sessions: m.sessions.size,
        calls: mSpeed.calls,
        inputNew: m.inputNew,
        cacheRead: m.cacheRead,
        output: m.output,
        totalTokens: mTotal,
        netTokens: m.inputNew + m.output,
        cacheHitRate: mCtx > 0 ? (m.cacheRead / mCtx) * 100 : 0,
        costUsd: m.costUsd,
        cacheSavedUsd: m.cacheSavedUsd,
        sharePct: totalTokens > 0 ? (mTotal / totalTokens) * 100 : 0,
        costSharePct: totalCostUsd > 0 ? (m.costUsd / totalCostUsd) * 100 : 0,
        ...mSpeed,
      };
    })
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

  let buckets = Array.from(byBucket.values()).sort((a, b) => a.sortTs - b.sortTs);
  if (buckets.length > 30) {
    buckets = buckets.slice(-30);
  }

  const rangeLabels = {
    '24h': '最近 24 小时',
    '7d': '最近 7 天',
    '30d': '最近 30 天',
    all: '全部历史',
  };

  return {
    range: validRange,
    rangeLabel: rangeLabels[validRange],
    generatedAt: nowMs,
    etag: `${validRange}:${timings.revision || 0}:${files.length}:${totalCalls}:${Math.round(totalCostUsd * 1000)}`,
    totals: {
      sessions: sessionSet.size,
      totalSessionsOnDisk: files.length,
      calls: totalCalls,
      inputNew: totalInputNew,
      cacheRead: totalCacheRead,
      output: totalOutput,
      totalTokens,
      netTokens,
      cacheHitRate,
      costUsd: totalCostUsd,
      cacheSavedUsd: totalSavedUsd,
      costBreakdown: {
        input: totalCostIn,
        cacheRead: totalCostCache,
        output: totalCostOut,
      },
      ...speedSummary,
    },
    models,
    buckets,
  };
}
