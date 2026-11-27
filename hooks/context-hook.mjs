import {
  computeContextReport,
  formatTokens,
  formatUsd,
  formatWindowBadge,
  loadAlertState,
  loadSettings,
  parseTranscriptFile,
  preferCompactTranscriptPath,
  saveAlertState,
} from '../lib/core.mjs';
import {
  recordPostInvocationTiming,
  recordPreInvocation,
} from '../lib/stats.mjs';

const SIDECAR_LINK = '[打开监控面板](sidecar://context-monitor/panel/)';

const SEVERITY_RANK = {
  normal: 0,
  warning: 1,
  critical: 2,
};

function readStdin() {
  return new Promise((resolve) => {
    let raw = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (chunk) => {
      raw += chunk;
    });
    process.stdin.on('end', () => resolve(raw));
    process.stdin.on('error', () => resolve(''));
  });
}

function buildUserOnlyStep(markdown, agentMessage = '') {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: agentMessage,
          metadata: {
            user_markdown: markdown,
          },
        },
      },
    ],
  };
}

function makeMiniBar(report) {
  const icon =
    report.level === 'critical' ? '🔴' : report.level === 'warning' ? '🟡' : '🟢';
  const pct = report.modelPercent.toFixed(1);
  const used = formatTokens(report.usedTokens);
  const limit = formatWindowBadge(report.modelLimit);
  const cache = Math.round(report.cacheHitRate);
  const cacheLabel = report.latestCacheMissed ? `${cache}% ❄失效` : `${cache}%`;
  const capPart = report.workingCapActive
    ? ` · 水位 \`${Math.round(report.workingCapPercent)}%\` (${formatWindowBadge(report.workingCapTokens)})`
    : '';
  const modelName = report.model.modelId || report.model.family;
  const costText = formatUsd(report.totalCostUsd);
  return `${icon} **Context** \`${used} / ${limit} (${pct}%)\`${capPart} · Cache \`${cacheLabel}\` · 等效 \`${costText}\` · \`${modelName}\` · ${SIDECAR_LINK}`;
}

function makeAlertCard(report) {
  const isCritical = report.level === 'critical';
  const icon = isCritical ? '🔴' : '🟡';
  const title = isCritical ? '上下文达到压缩阈值' : '上下文水位预警';
  const used = formatTokens(report.usedTokens);
  const limit = formatWindowBadge(report.modelLimit);
  const pct = report.modelPercent.toFixed(1);
  const cache = Math.round(report.cacheHitRate);
  const cacheLabel = report.latestCacheMissed ? `${cache}% ❄失效` : `${cache}%`;
  const costText = formatUsd(report.totalCostUsd);
  const capText = report.workingCapActive
    ? ` · 工作水位 \`${formatWindowBadge(report.workingCapTokens)}\` (${Math.round(report.workingCapPercent)}%)`
    : '';

  return [
    `> ${icon} **${title}**：当前 \`${used} / ${limit} (${pct}%)\`${capText} · Cache \`${cacheLabel}\` · 等效 \`${costText}\``,
    `> ${report.triggerReason}。建议在当前阶段完成后，在输入框敲 \`/compact\` 并从下拉菜单回车压缩 · ${SIDECAR_LINK}`,
  ].join('\n');
}

async function main() {
  const raw = await readStdin();
  let input = {};
  try {
    input = JSON.parse(raw || '{}');
  } catch {
    process.stdout.write('{}');
    return;
  }

  const settings = loadSettings();
  const eventName = input.hookEventName || '';

  if (eventName === 'SessionStart') {
    if (!settings.showSessionStartPill) {
      process.stdout.write('{}');
      return;
    }
    const md = `📊 **Context Monitor** 已启用 · ${SIDECAR_LINK}`;
    process.stdout.write(JSON.stringify(buildUserOnlyStep(md, '')));
    return;
  }

  if (eventName === 'PreInvocation') {
    recordPreInvocation({
      conversationId: input.conversationId || '',
      invocationNum: input.invocationNum ?? null,
      initialNumSteps: input.initialNumSteps ?? null,
      timestampMs: Date.now(),
    });
    process.stdout.write('{}');
    return;
  }

  if (eventName !== 'PostInvocation') {
    process.stdout.write('{}');
    return;
  }

  const postMs = Date.now();
  const transcriptPath = preferCompactTranscriptPath(input.transcriptPath);
  if (!transcriptPath) {
    process.stdout.write('{}');
    return;
  }

  const parsed = parseTranscriptFile(transcriptPath);
  if (!parsed || !parsed.calls || parsed.calls.length === 0) {
    process.stdout.write('{}');
    return;
  }

  const report = computeContextReport(parsed, settings, input.modelName || '');
  const latest = report.latest;
  if (!latest) {
    process.stdout.write('{}');
    return;
  }

  const convId = input.conversationId || 'unknown';
  const allState = loadAlertState();
  const prev = allState[convId] || {
    lastSeenStep: -1,
    lastAlertStep: -1,
    lastAlertLevel: 'normal',
    agentNotifiedAtStep: -1,
  };

  // Deduplicate if the same planner step was already processed.
  if (latest.stepIndex <= prev.lastSeenStep) {
    process.stdout.write('{}');
    return;
  }

  recordPostInvocationTiming({
    conversationId: convId,
    invocationNum: input.invocationNum ?? null,
    transcriptPath,
    parsed,
    postMs,
  });

  // If compaction happened since last check, reset alert level.
  if (latest.compacted || report.level === 'normal') {
    prev.lastAlertLevel = 'normal';
    prev.agentNotifiedAtStep = -1;
  }

  const isTurnEnd = !latest.hasToolCalls;
  const currentRank = SEVERITY_RANK[report.level] || 0;
  const prevAlertRank = SEVERITY_RANK[prev.lastAlertLevel] || 0;
  const cooldownElapsed =
    prev.lastAlertStep < 0 || latest.stepIndex - prev.lastAlertStep >= settings.cooldownSteps;
  const shouldAlert =
    currentRank > 0 &&
    (currentRank > prevAlertRank || (isTurnEnd && cooldownElapsed));

  let output = {};

  if (settings.chatBarMode !== 'off' && shouldAlert) {
    let agentNote = '';
    if (
      settings.notifyAgentOnCritical &&
      report.level === 'critical' &&
      prev.agentNotifiedAtStep < prev.lastAlertStep
    ) {
      agentNote =
        '[Context Monitor] 当前会话上下文已达到用户设定的压缩水位。请在当前阶段自然收尾时简洁汇总关键结论、已改动文件和待办事项，便于用户随后手动执行 /compact。';
      prev.agentNotifiedAtStep = latest.stepIndex;
    }
    output = buildUserOnlyStep(makeAlertCard(report), agentNote);
    prev.lastAlertStep = latest.stepIndex;
    prev.lastAlertLevel = report.level;
  } else if (settings.chatBarMode === 'every-turn' && isTurnEnd) {
    output = buildUserOnlyStep(makeMiniBar(report), '');
  }

  prev.lastSeenStep = latest.stepIndex;
  prev.updatedAt = Date.now();
  allState[convId] = prev;
  saveAlertState(allState);

  process.stdout.write(JSON.stringify(output));
}

main().catch(() => {
  process.stdout.write('{}');
});
