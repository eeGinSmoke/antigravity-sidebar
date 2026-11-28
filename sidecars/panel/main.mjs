import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import {
  DEFAULT_MODEL_CATALOG,
  DEFAULT_SETTINGS,
  ID_RE,
  computeContextReport,
  findTranscriptForConversation,
  loadSettings,
  parseTranscriptFile,
  saveSettings,
} from '../../lib/core.mjs';
import {
  HANDOFF_MODEL_CHOICES,
  MEMO_GENERATION_PROMPT,
  buildHandoffPacket,
  deriveHandoffTitle,
  extractHandoffData,
  launchHandoffConversation,
  recordHandoffLineage,
  writeHandoffArchive,
} from '../../lib/handoff.mjs';
import {
  extractConversationCodexSessions,
  getCodexSessionDetailForConversation,
} from '../../lib/codex.mjs';
import {
  computeHistoricalStats,
  computeSessionSpeedReport,
  loadStepTimings,
  resolveCallDuration,
} from '../../lib/stats.mjs';
import {
  applyUpdate,
  checkForUpdates,
  getCachedUpdateState,
  getLocalPluginMeta,
} from '../../lib/updater.mjs';
import {
  getCachedQuotaState,
  installAgyCli,
  refreshQuota,
  scheduleQuotaRefresh,
} from '../../lib/quota.mjs';
import {
  getCachedCodexQuotaState,
  refreshCodexQuota,
  scheduleCodexQuotaRefresh,
} from '../../lib/codex-quota.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = new SidecarApp();
const lastSeenConvCalls = new Map();
const lastSeenConvCodex = new Map();

function readStatic(filename, contentType) {
  return new Response(readFileSync(join(__dirname, filename), 'utf-8'), {
    contentType,
    headers: { 'Cache-Control': 'no-cache' },
  });
}

function buildImplementationSpec(extracted, targetModel) {
  return [
    {
      step: '1. 读取本地只读日志（0 Token）',
      detail: extracted.transcriptPath
        ? `直接解析当前会话的 ${extracted.transcriptPath}，并扫描同目录 artifact 与 scratch/handoff-memo.md。`
        : '等待当前会话生成 transcript.jsonl。',
    },
    {
      step: '2. 按规则结构化摘取防失忆信息',
      detail:
        '原样提取全部用户 <USER_REQUEST>（防约束蒸发），从 tool_calls 解码 write_file/edit_file 路径与 run_command 轨迹，保留最近 N 轮助手回复并附带旧日志行号索引。',
    },
    {
      step: '3. 落盘无损存档 + 裁剪安全入参',
      detail:
        '完整未裁剪交接单先写入旧会话 scratch/handoff-archive-*.md，内联发给新会话的正文严格控制在上限内（防 Windows 命令行超长，并大幅压低首轮 token）。',
    },
    {
      step: '4. 创建同项目新会话并自动跳转',
      detail: `通过 get-conversation-metadata 继承原 projectId，执行 agentapi new-conversation --model=${targetModel || '<当前模型>'} --title="..."，拿到新 conversationId 后调用 sidecar.ui.toggleConversation 自动切换。`,
    },
  ];
}

app.page('/', () => readStatic('index.html', 'text/html; charset=utf-8'));
app.page('/styles.css', () => readStatic('styles.css', 'text/css; charset=utf-8'));
app.page('/app.js', () => readStatic('app.js', 'application/javascript; charset=utf-8'));

app.api(
  '/api/status',
  (data) => {
    const convId = String(data?.conversationId || app.config.conversationId || '').trim();
    const settings = loadSettings();
    const settingsSig = JSON.stringify(settings);

    if (!convId || !ID_RE.test(convId)) {
      const updateInfo = getCachedUpdateState(settings);
      const quotaInfo = getCachedQuotaState(settings);
      const codexQuotaInfo = getCachedCodexQuotaState(settings);
      if (quotaInfo.enabled && quotaInfo.hasAgy && quotaInfo.stale) {
        scheduleQuotaRefresh({ settings, reason: 'stale' });
      }
      if (codexQuotaInfo.enabled && codexQuotaInfo.hasCodex && codexQuotaInfo.stale) {
        scheduleCodexQuotaRefresh({ settings, reason: 'stale' });
      }
      const etag = `no-conv:${settingsSig}:${updateInfo.latestVersion || ''}:${updateInfo.hasUpdate ? 1 : 0}:${quotaInfo.etag}:${codexQuotaInfo.etag}`;
      if (data?.etag === etag) return { unchanged: true, etag };
      return {
        unchanged: false,
        etag,
        version: getLocalPluginMeta().version,
        conversationId: null,
        report: computeContextReport(null, settings),
        codexSummary: {
          hasCodex: false,
          sessionCount: 0,
          runningCount: 0,
          totalTurns: 0,
        },
        updateInfo,
        quotaInfo,
        codexQuotaInfo,
        settings,
        catalog: DEFAULT_MODEL_CATALOG,
      };
    }

    const transcriptPath = findTranscriptForConversation(convId);
    const parsed = transcriptPath ? parseTranscriptFile(transcriptPath) : null;
    const report = computeContextReport(parsed, settings);
    const timings = loadStepTimings();
    const convTimings = timings.byConv?.[convId] || null;
    report.speed = computeSessionSpeedReport(parsed, convId, settings);
    if (Array.isArray(report.history)) {
      report.history = report.history.map((c) => {
        const t = resolveCallDuration(c, convTimings);
        if (!t) return c;
        const tps = Math.round(((c.outputTokens || 0) / (t.durationMs / 1000)) * 10) / 10;
        return {
          ...c,
          durationMs: t.durationMs,
          speedSource: t.source,
          tps,
        };
      });
    }
    const codexData = extractConversationCodexSessions(transcriptPath);
    const codexSummary = {
      hasCodex: codexData.hasCodex,
      sessionCount: codexData.totals.sessionCount,
      runningCount: codexData.totals.runningCount,
      totalTurns: codexData.totals.totalTurns,
    };
    const updateInfo = getCachedUpdateState(settings);
    const prevCalls = lastSeenConvCalls.get(convId);
    const curCalls = report.callCount || 0;
    lastSeenConvCalls.set(convId, curCalls);
    const quotaInfo = getCachedQuotaState(settings);
    if (quotaInfo.enabled && quotaInfo.hasAgy) {
      if (typeof prevCalls === 'number' && curCalls > prevCalls) {
        scheduleQuotaRefresh({ settings, reason: 'model-call' });
      } else if (quotaInfo.stale) {
        scheduleQuotaRefresh({ settings, reason: 'stale' });
      }
    }

    const prevCodex = lastSeenConvCodex.get(convId);
    const curCodexMcpCalls = codexData.totals.totalMcpCalls || 0;
    const curCodexRunning = codexData.totals.runningCount || 0;
    lastSeenConvCodex.set(convId, { calls: curCodexMcpCalls, running: curCodexRunning });
    const codexQuotaInfo = getCachedCodexQuotaState(settings);
    if (codexQuotaInfo.enabled && codexQuotaInfo.hasCodex) {
      const codexFinishedOrCalled =
        prevCodex &&
        (curCodexMcpCalls > prevCodex.calls ||
          (prevCodex.running > 0 && curCodexRunning < prevCodex.running));
      if (codexFinishedOrCalled) {
        scheduleCodexQuotaRefresh({ settings, reason: 'codex-call' });
      } else if (codexQuotaInfo.stale) {
        scheduleCodexQuotaRefresh({ settings, reason: 'stale' });
      }
    }

    const etag = `${convId}:${report.etag}:${timings.revision || 0}:${codexData.etag}:${settingsSig}:${updateInfo.latestVersion || ''}:${updateInfo.hasUpdate ? 1 : 0}:${quotaInfo.etag}:${codexQuotaInfo.etag}`;

    if (data?.etag && data.etag === etag) {
      return { unchanged: true, etag };
    }

    return {
      unchanged: false,
      etag,
      version: getLocalPluginMeta().version,
      conversationId: convId,
      transcriptFound: Boolean(transcriptPath),
      report,
      codexSummary,
      updateInfo,
      quotaInfo,
      codexQuotaInfo,
      settings,
      catalog: DEFAULT_MODEL_CATALOG,
    };
  },
  'GET',
);

app.api(
  '/api/settings',
  () => ({
    settings: loadSettings(),
    defaults: DEFAULT_SETTINGS,
    catalog: DEFAULT_MODEL_CATALOG,
  }),
  'GET',
);

app.api(
  '/api/settings',
  (data) => {
    const updated = saveSettings(data || {});
    if (updated.quota?.enabled && updated.overview?.showQuota !== false) {
      scheduleQuotaRefresh({ settings: updated, reason: 'settings' });
    }
    if (updated.quota?.codexEnabled !== false) {
      scheduleCodexQuotaRefresh({ settings: updated, reason: 'settings' });
    }
    return { ok: true, settings: updated };
  },
  'POST',
);

app.api(
  '/api/reset-settings',
  (data) => {
    if (data && data.modelKey) {
      const updated = saveSettings({ modelOverrides: { [data.modelKey]: null } });
      return { ok: true, settings: updated };
    }
    const updated = saveSettings({
      ...DEFAULT_SETTINGS,
      modelOverrides: {},
    });
    return { ok: true, settings: updated };
  },
  'POST',
);

app.api(
  '/api/handoff/preview',
  (data) => {
    const convId = String(data?.conversationId || app.config.conversationId || '').trim();
    const nextTask = String(data?.nextTask || '').trim();
    const settings = loadSettings();
    const transcriptPath =
      convId && ID_RE.test(convId) ? findTranscriptForConversation(convId) : null;

    const extracted = extractHandoffData(transcriptPath, convId, settings);
    const packet = buildHandoffPacket(extracted, { nextTask });
    const derivedTitle = deriveHandoffTitle({
      extracted,
      nextTask,
      conversationId: convId,
    });

    return {
      ok: true,
      hasTranscript: Boolean(transcriptPath),
      conversationId: convId || null,
      activeModel: extracted.activeModel || '',
      latestContextTokens: extracted.latestContextTokens,
      defaultTitle: derivedTitle.title,
      titleGeneration: derivedTitle.nextGen,
      modelChoices: HANDOFF_MODEL_CHOICES,
      memoPrompt: MEMO_GENERATION_PROMPT,
      implementationSteps: buildImplementationSpec(extracted, extracted.activeModel),
      handoffConfig: settings.handoff,
      ...packet,
    };
  },
  'GET',
);

app.api(
  '/api/handoff/start',
  (data) => {
    const convId = String(data?.conversationId || app.config.conversationId || '').trim();
    if (!convId || !ID_RE.test(convId)) {
      throw new Error('缺少有效的当前会话 ID，请从具体对话的右侧栏发起接力。');
    }

    const transcriptPath = findTranscriptForConversation(convId);
    if (!transcriptPath) {
      throw new Error('未找到当前会话的 transcript.jsonl，请先发送至少一条消息后再接力。');
    }

    const settings = loadSettings();
    const extracted = extractHandoffData(transcriptPath, convId, settings);
    const nextTask = String(data?.nextTask || '').trim();
    const requestedModel = String(data?.model || '').trim();
    const targetModel = requestedModel || extracted.activeModel || 'gemini-4-neon-xhigh';
    const derivedTitle = deriveHandoffTitle({
      extracted,
      nextTask,
      conversationId: convId,
    });
    const customTitle = String(data?.title || '').trim();
    const targetTitle = customTitle || derivedTitle.title;

    // 1. Build full lossless markdown and persist to scratch archive first
    const draftPacket = buildHandoffPacket(extracted, { nextTask });
    const archivePath = writeHandoffArchive(extracted, draftPacket.fullMarkdown);
    const finalPacket = buildHandoffPacket(extracted, { nextTask, archivePath });

    // 2. Resolve original projectId so the handoff conversation stays in the same project
    let projectId = '';
    try {
      const meta = app.getConversationMetadata(convId);
      const m =
        meta?.response?.conversationMetadata?.metadata ||
        meta?.response?.conversation_metadata?.metadata;
      projectId = m?.projectId || m?.project_id || '';
    } catch {
      projectId = '';
    }

    // 3. Spawn the new conversation via agentapi
    const launched = launchHandoffConversation({
      prompt: finalPacket.inlinePrompt,
      model: targetModel,
      title: targetTitle,
      projectId,
    });

    if (launched.conversationId) {
      recordHandoffLineage({
        newConversationId: launched.conversationId,
        parentConversationId: convId,
        finalTitle: targetTitle,
        derived: derivedTitle,
        customTitleProvided: Boolean(customTitle && customTitle !== derivedTitle.title),
      });
    }

    return {
      ok: true,
      newConversationId: launched.conversationId,
      model: targetModel,
      title: targetTitle,
      projectId,
      archivePath,
      estimatedPromptTokens: finalPacket.estimatedPromptTokens,
      savedPercent: finalPacket.savedPercent,
      autoSwitch: Boolean(settings.handoff?.autoSwitchConversation),
    };
  },
  'POST',
);

app.api(
  '/api/codex/sessions',
  (data) => {
    const convId = String(data?.conversationId || app.config.conversationId || '').trim();
    const transcriptPath =
      convId && ID_RE.test(convId) ? findTranscriptForConversation(convId) : null;
    const result = extractConversationCodexSessions(transcriptPath);
    const etag = `${convId || 'none'}:${result.etag}`;

    if (data?.etag && data.etag === etag) {
      return { unchanged: true, etag };
    }

    return {
      unchanged: false,
      ok: true,
      etag,
      conversationId: convId || null,
      hasCodex: result.hasCodex,
      sessions: result.sessions,
      totals: result.totals,
    };
  },
  'GET',
);

app.api(
  '/api/codex/session',
  (data) => {
    const convId = String(data?.conversationId || app.config.conversationId || '').trim();
    const sessionId = String(data?.sessionId || '').trim();
    const transcriptPath =
      convId && ID_RE.test(convId) ? findTranscriptForConversation(convId) : null;
    const detail = getCodexSessionDetailForConversation(transcriptPath, sessionId);

    if (!detail.found) {
      return {
        unchanged: false,
        ok: true,
        found: false,
        reason: detail.reason || '未找到对应 Codex 会话',
        conversationId: convId || null,
      };
    }

    const etag = `${convId || 'none'}:${detail.etag}`;
    if (data?.etag && data.etag === etag) {
      return { unchanged: true, etag };
    }

    return {
      unchanged: false,
      ok: true,
      found: true,
      etag,
      conversationId: convId || null,
      session: detail.session,
      source: detail.source,
      rolloutPath: detail.rolloutPath,
      timeline: detail.timeline,
    };
  },
  'GET',
);

app.api(
  '/api/stats',
  (data) => {
    const range = String(data?.range || '7d').trim();
    const force = data?.force === '1' || data?.force === true;
    const settings = loadSettings();
    const stats = computeHistoricalStats({ range, force, settings });
    if (!force && data?.etag && data.etag === stats.etag) {
      return { unchanged: true, etag: stats.etag };
    }
    return {
      unchanged: false,
      ok: true,
      ...stats,
    };
  },
  'GET',
);

app.api(
  '/api/quota',
  async (data) => {
    const force = data?.force === '1' || data?.force === true;
    const settings = loadSettings();
    const quotaInfo = await refreshQuota({
      settings,
      force,
      reason: force ? 'manual' : 'api',
    });
    return {
      ok: true,
      quotaInfo,
    };
  },
  'GET',
);

app.api(
  '/api/codex/quota',
  async (data) => {
    const force = data?.force === '1' || data?.force === true;
    const settings = loadSettings();
    const codexQuotaInfo = await refreshCodexQuota({
      settings,
      force,
      reason: force ? 'manual' : 'api',
    });
    return {
      ok: true,
      codexQuotaInfo,
    };
  },
  'GET',
);

app.api(
  '/api/quota/install-agy',
  async (data) => {
    const settings = loadSettings();
    const targetDir = String(data?.targetDir || '').trim();
    return await installAgyCli({ targetDir, settings });
  },
  'POST',
);

app.api(
  '/api/update/check',
  async (data) => {
    const force = data?.force === '1' || data?.force === true;
    const settings = loadSettings();
    return await checkForUpdates({ force, settings });
  },
  'GET',
);

app.api(
  '/api/update/apply',
  async (data) => {
    const settings = loadSettings();
    const downloadUrl = String(data?.downloadUrl || '').trim();
    const res = await applyUpdate({ downloadUrl, settings });
    // Gracefully exit so Antigravity restart_policy="always" reloads updated backend modules.
    setTimeout(() => {
      process.exit(0);
    }, 650);
    return res;
  },
  'POST',
);

await app.run();
scheduleQuotaRefresh({ settings: loadSettings(), reason: 'startup' });
scheduleCodexQuotaRefresh({ settings: loadSettings(), reason: 'startup' });
