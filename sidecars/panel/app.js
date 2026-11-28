(function () {
  const $ = (id) => document.getElementById(id);

  let currentData = null;
  let currentHandoff = null;
  let lastEtag = '';
  let settingsDirty = false;
  let toastTimer = null;
  let lastLaunchedConvId = '';
  let activeConvId = '';
  let activeTab = 'overview';
  let handoffTitleEdited = false;
  let chartMode = 'context'; // 'context' | 'cost'

  // Stats tab state
  let statsRange = '7d'; // '24h' | '7d' | '30d' | 'all'
  let statsChartMode = 'tokens'; // 'tokens' | 'cost'
  let currentStatsData = null;
  let statsEtag = '';
  let latestUpdateMeta = null;
  let currentQuotaInfo = null;
  let quotaRefreshing = false;
  let agyInstalling = false;
  let currentCodexQuotaInfo = null;
  let codexQuotaRefreshing = false;

  const DEFAULT_OV_ORDER = ['hero', 'compact', 'quota', 'metrics', 'speed', 'chart'];
  const DEFAULT_OVERVIEW_CFG = {
    order: [...DEFAULT_OV_ORDER],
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
  };
  let draftOverview = { ...DEFAULT_OVERVIEW_CFG, order: [...DEFAULT_OV_ORDER] };
  let overviewLayoutDirty = false;

  // Codex tab state
  let currentCodexList = null;
  let currentCodexDetail = null;
  let codexListEtag = '';
  let codexDetailEtag = '';
  let selectedCodexId = '';
  let codexFilterMode = 'all'; // 'all' | 'qa' | 'tools'
  let codexListCollapsed = false;
  const expandedCodexMsgIds = new Set();

  // Detect light vs dark theme from host CSS --background variable
  function syncThemeScheme() {
    const bg = getComputedStyle(document.documentElement)
      .getPropertyValue('--background')
      .trim();
    if (!bg) return;
    const probe = document.createElement('div');
    probe.style.color = bg;
    document.body.appendChild(probe);
    const rgb = getComputedStyle(probe).color;
    probe.remove();
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(rgb);
    if (!m) return;
    const lum = (0.299 * +m[1] + 0.587 * +m[2] + 0.114 * +m[3]) / 255;
    document.documentElement.setAttribute('data-theme', lum > 0.55 ? 'light' : 'dark');
  }

  window.addEventListener('message', (e) => {
    if (e.data?.type === 'theme-change') {
      requestAnimationFrame(syncThemeScheme);
    }
  });
  syncThemeScheme();

  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  function escapeHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatTokens(n) {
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

  function formatWindowBadge(n) {
    const num = Number(n) || 0;
    if (num === 1048576 || num === 1000000) return '1M';
    if (num === 524288) return '512K';
    if (num === 262144) return '256K';
    if (num === 131072) return '128K';
    return formatTokens(num);
  }

  function formatUsd(amount, detailed = false) {
    const v = Number(amount) || 0;
    if (v <= 0) return '$0.00';
    if (detailed) {
      if (v < 0.1) return `$${v.toFixed(4)}`;
      if (v < 10) return `$${v.toFixed(3)}`;
      return `$${v.toFixed(2)}`;
    }
    if (v < 1) return `$${v.toFixed(3)}`;
    return `$${v.toFixed(2)}`;
  }

  // Geometry for 220-deg arc gauge (160 deg -> 380 deg)
  const CX = 90;
  const CY = 86;
  const R = 68;
  const START_DEG = 160;
  const SWEEP_DEG = 220;

  function polar(deg, radius = R) {
    const rad = (deg * Math.PI) / 180;
    return [CX + radius * Math.cos(rad), CY + radius * Math.sin(rad)];
  }

  function arcPath(startDeg, sweepDeg) {
    const [x1, y1] = polar(startDeg);
    const [x2, y2] = polar(startDeg + sweepDeg);
    const largeArc = sweepDeg > 180 ? 1 : 0;
    return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${R} ${R} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
  }

  const FULL_ARC_PATH = arcPath(START_DEG, SWEEP_DEG);
  const ARC_LEN = (SWEEP_DEG / 360) * 2 * Math.PI * R;
  $('gauge-track').setAttribute('d', FULL_ARC_PATH);
  $('gauge-fill').setAttribute('d', FULL_ARC_PATH);
  $('gauge-fill').setAttribute('stroke-dasharray', ARC_LEN.toFixed(2));

  function switchTab(name, scrollTargetId = null) {
    activeTab = name;
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      const active = btn.dataset.tab === name;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    $('tab-overview').classList.toggle('active', name === 'overview');
    $('tab-stats').classList.toggle('active', name === 'stats');
    $('tab-codex').classList.toggle('active', name === 'codex');
    $('tab-handoff').classList.toggle('active', name === 'handoff');
    $('tab-settings').classList.toggle('active', name === 'settings');

    // Reset & force Chromium/WebView to recalculate scrollbars on the single .content scroller
    const contentEl = document.querySelector('.content');
    if (contentEl && !scrollTargetId) {
      contentEl.scrollTop = 0;
      contentEl.style.overflowY = 'hidden';
      void contentEl.offsetHeight;
      contentEl.style.overflowY = '';
    }
    window.scrollTo(0, 0);

    if (name === 'stats') {
      loadStats(false);
    }
    if (name === 'codex') {
      loadCodexSessions(false);
      if (!currentCodexQuotaInfo || currentCodexQuotaInfo.stale) {
        loadCodexQuota(false);
      }
    }
    if (name === 'handoff' || name === 'settings') {
      loadHandoffPreview();
    }
    if (name === 'settings' && (!latestUpdateMeta || latestUpdateMeta.stale)) {
      checkPluginUpdate(false);
    }
    if (scrollTargetId) {
      requestAnimationFrame(() => {
        const el = $(scrollTargetId);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }
  }

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.querySelectorAll('#overview-chart-tabs .chart-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextMode = btn.dataset.chartMode === 'cost' ? 'cost' : 'context';
      if (nextMode === chartMode) return;
      chartMode = nextMode;
      document.querySelectorAll('#overview-chart-tabs .chart-tab').forEach((b) => {
        const active = b.dataset.chartMode === chartMode;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      if (currentData?.report) {
        renderChart(currentData.report);
      }
    });
  });

  $('btn-open-settings-empty').addEventListener('click', () => switchTab('settings'));
  $('btn-open-layout-settings')?.addEventListener('click', () =>
    switchTab('settings', 'overview-layout-card'),
  );
  $('model-chip').addEventListener('click', () => switchTab('settings'));
  $('btn-go-handoff').addEventListener('click', () => switchTab('handoff'));
  $('btn-go-stats')?.addEventListener('click', () => switchTab('stats'));
  $('btn-open-handoff-rules').addEventListener('click', () =>
    switchTab('settings', 'handoff-settings-card'),
  );

  // Copy helper
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    }
  }

  $('btn-toggle-template').addEventListener('click', () => {
    $('template-box').classList.toggle('hidden');
  });

  $('btn-copy-compact').addEventListener('click', async () => {
    const tpl = $('compact-template-input').value.trim();
    const payload = tpl ? `/compact ${tpl}` : '/compact';
    const ok = await copyText(payload);
    showToast(ok ? '已复制，在输入框先选 /compact 菜单再粘贴要点' : '复制失败');
  });

  $('btn-copy-template-only').addEventListener('click', async () => {
    const tpl = $('compact-template-input').value.trim();
    if (!tpl) {
      showToast('保留要点为空');
      return;
    }
    const ok = await copyText(tpl);
    showToast(ok ? '已复制保留要点' : '复制失败');
  });

  let templateSaveTimer = null;
  $('compact-template-input').addEventListener('input', () => {
    clearTimeout(templateSaveTimer);
    templateSaveTimer = setTimeout(() => {
      persistSettings({ compactPromptTemplate: $('compact-template-input').value });
    }, 600);
  });

  function renderGauge(report) {
    const pct = Math.min(100, Math.max(0, report.modelPercent || 0));
    const fill = $('gauge-fill');
    const offset = ARC_LEN * (1 - pct / 100);
    fill.setAttribute('stroke-dashoffset', offset.toFixed(2));
    fill.setAttribute(
      'stroke',
      report.level === 'critical'
        ? 'url(#gauge-grad-critical)'
        : report.level === 'warning'
          ? 'url(#gauge-grad-warning)'
          : 'url(#gauge-grad-normal)',
    );

    const tick = $('gauge-cap-tick');
    if (report.workingCapActive && report.modelLimit > 0) {
      const capFrac = Math.min(0.98, Math.max(0.02, report.workingCapTokens / report.modelLimit));
      const deg = START_DEG + SWEEP_DEG * capFrac;
      const [ix, iy] = polar(deg, R - 9);
      const [ox, oy] = polar(deg, R + 9);
      tick.setAttribute('x1', ix.toFixed(1));
      tick.setAttribute('y1', iy.toFixed(1));
      tick.setAttribute('x2', ox.toFixed(1));
      tick.setAttribute('y2', oy.toFixed(1));
      tick.classList.remove('hidden');
    } else {
      tick.classList.add('hidden');
    }

    $('gauge-pct').textContent = `${report.modelPercent.toFixed(1)}%`;
    $('gauge-ratio').textContent = `${formatTokens(report.usedTokens)} / ${formatWindowBadge(report.modelLimit)}`;
  }

  function buildCallTooltipHtml(item) {
    const deltaSign = item.delta >= 0 ? '+' : '';
    const timeStr = item.createdAt ? new Date(item.createdAt).toLocaleTimeString() : '';
    const gapStr =
      typeof item.gapMinutes === 'number' && item.gapMinutes >= 1
        ? ` · 间隔 ${item.gapMinutes}m`
        : '';
    const c = item.cost || { total: 0, input: 0, cacheRead: 0, output: 0 };
    const callTotalTok = (item.inputTokens || 0) + (item.cacheReadTokens || 0) + (item.outputTokens || 0);
    return `
      <div><strong>第 ${item.index} 次调用</strong> ${timeStr ? `· ${timeStr}` : ''}${gapStr}</div>
      <div>模型：<code>${escapeHtml(item.model || 'unknown')}</code></div>
      <div>上下文：<strong>${formatTokens(item.contextTokens)}</strong> (${deltaSign}${formatTokens(item.delta)}) · 消耗 <strong>${formatTokens(callTotalTok)}</strong> (出 ${formatTokens(item.outputTokens)})</div>
      <div>费用：<strong>${formatUsd(c.total, true)}</strong> (入 ${formatUsd(c.input, true)} · 缓 ${formatUsd(c.cacheRead, true)} · 出 ${formatUsd(c.output, true)})</div>
      ${typeof item.tps === 'number' ? `<div>速率：<strong>${item.tps} t/s</strong> (${(item.durationMs / 1000).toFixed(1)}s · ${item.speedSource === 'transcript-est' ? '步间估算' : 'Hook计时'})</div>` : ''}
      ${item.cacheMissed ? `<div style="color:var(--cm-cyan)">❄ 缓存失效 (${escapeHtml(item.cacheMissReason || '冷重算')})：重算 ${formatTokens(item.cacheMissedTokens)}</div>` : ''}
      ${item.modelChanged ? `<div style="color:#a855f7">⇄ 切模型：${escapeHtml(item.prevModel)} → ${escapeHtml(item.model)}</div>` : ''}
      ${item.compacted ? `<div style="color:var(--cm-emerald)">✂ 压缩释放 ${formatTokens(item.droppedTokens)}</div>` : ''}
    `;
  }

  function bindChartTooltip(svg, history, selector) {
    const tooltip = $('chart-tooltip');
    const chartBox = $('chart-box');
    const hideTooltip = () => tooltip.classList.add('hidden');
    svg.onmouseleave = hideTooltip;

    svg.querySelectorAll(selector).forEach((el) => {
      el.style.cursor = 'pointer';
      el.addEventListener('mouseenter', (ev) => {
        const idx = Number(el.getAttribute('data-idx'));
        const item = history[idx];
        if (!item) return;

        const boxRect = chartBox.getBoundingClientRect();
        const maxW = Math.max(160, Math.floor(boxRect.width - 8));
        tooltip.style.maxWidth = `${maxW}px`;
        tooltip.style.left = '4px';
        tooltip.style.top = '4px';
        tooltip.innerHTML = buildCallTooltipHtml(item);
        tooltip.classList.remove('hidden');

        const ttRect = tooltip.getBoundingClientRect();
        const ttWidth = Math.min(ttRect.width || 210, maxW);
        const ttHeight = ttRect.height || 84;
        const relX = ev.clientX - boxRect.left;
        const relY = ev.clientY - boxRect.top;

        const maxLeft = Math.max(4, boxRect.width - ttWidth - 4);
        const left = Math.round(Math.min(Math.max(4, relX - ttWidth / 2), maxLeft));

        // Prefer above cursor if enough viewport room above, else clamp safely inside chart box
        const roomAbove = ev.clientY - 12;
        const top =
          roomAbove >= ttHeight
            ? Math.round(relY - ttHeight - 10)
            : Math.round(Math.min(Math.max(4, relY + 12), Math.max(4, boxRect.height - ttHeight - 4)));

        tooltip.style.left = `${left}px`;
        tooltip.style.top = `${top}px`;
      });
      el.addEventListener('mouseleave', hideTooltip);
    });
  }

  function renderCostChart(report) {
    const svg = $('chart-svg');
    const history = report.history || [];
    const peak = Math.max(...history.map((c) => c.cost?.total || 0), 0);
    $('chart-meta').textContent = `总 ${formatUsd(report.totalCostUsd)} · 峰 ${formatUsd(peak)}`;

    if (history.length === 0) {
      svg.innerHTML = '';
      return;
    }

    const W = 340;
    const H = 104;
    const padL = 8;
    const padR = 8;
    const padT = 15;
    const padB = 14;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const baseY = padT + plotH;

    const maxCost = Math.max(peak * 1.18, 0.0005);
    const n = history.length;
    const slotW = plotW / Math.max(1, n);
    const barW = Math.max(2.4, Math.min(18, slotW * 0.72));

    const barsSvg = history
      .map((item, idx) => {
        const c = item.cost || { total: 0, input: 0, cacheRead: 0, output: 0 };
        const totalH = Math.max(1.5, (c.total / maxCost) * plotH);
        const cx = padL + slotW * (idx + 0.5);
        const x = cx - barW / 2;
        const yTop = baseY - totalH;

        const cacheH = c.total > 0 ? (c.cacheRead / c.total) * totalH : 0;
        const inputH = c.total > 0 ? (c.input / c.total) * totalH : 0;
        const outputH = Math.max(0, totalH - cacheH - inputH);

        const yCache = baseY - cacheH;
        const yInput = yCache - inputH;
        const yOut = yInput - outputH;

        const inputColor = item.cacheMissed ? '#f59e0b' : '#10b981';
        const symbols = [];
        if (item.compacted) symbols.push('✂');
        if (item.modelChanged) symbols.push('⇄');
        if (item.cacheMissed) symbols.push('❄');
        const badgeText = symbols.join('');
        const badgeColor = item.cacheMissed ? '#f59e0b' : item.compacted ? '#10b981' : '#a855f7';
        const badge = badgeText
          ? `<text x="${cx.toFixed(1)}" y="${Math.max(10, yTop - 3).toFixed(1)}" text-anchor="middle" fill="${badgeColor}" font-size="9" font-weight="700">${badgeText}</text>`
          : '';

        return `
          <g class="chart-bar" data-idx="${idx}">
            <rect x="${(cx - slotW / 2).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" fill="transparent"/>
            ${cacheH > 0.3 ? `<rect x="${x.toFixed(1)}" y="${yCache.toFixed(1)}" width="${barW.toFixed(1)}" height="${cacheH.toFixed(1)}" fill="#38bdf8" rx="1"/>` : ''}
            ${inputH > 0.3 ? `<rect x="${x.toFixed(1)}" y="${yInput.toFixed(1)}" width="${barW.toFixed(1)}" height="${inputH.toFixed(1)}" fill="${inputColor}" rx="1"/>` : ''}
            ${outputH > 0.3 ? `<rect x="${x.toFixed(1)}" y="${yOut.toFixed(1)}" width="${barW.toFixed(1)}" height="${outputH.toFixed(1)}" fill="#a855f7" rx="1"/>` : ''}
            ${badge}
          </g>
        `;
      })
      .join('');

    const peakY = (baseY - (peak / maxCost) * plotH).toFixed(1);
    const peakLine =
      peak > 0
        ? `
          <line x1="${padL}" y1="${peakY}" x2="${W - padR}" y2="${peakY}" stroke="currentColor" opacity="0.18" stroke-width="1" stroke-dasharray="3 3"/>
          <text x="${W - padR}" y="${Math.max(10, Number(peakY) - 2.5)}" text-anchor="end" fill="currentColor" opacity="0.55" font-size="9">峰值 ${formatUsd(peak)}</text>
        `
        : '';

    svg.innerHTML = `
      <line x1="${padL}" y1="${baseY}" x2="${W - padR}" y2="${baseY}" stroke="currentColor" opacity="0.14" stroke-width="1"/>
      ${peakLine}
      ${barsSvg}
      <text x="${padL}" y="${H - 2}" fill="currentColor" opacity="0.45" font-size="9">#${history[0].index}</text>
      <text x="${W / 2}" y="${H - 2}" text-anchor="middle" fill="currentColor" opacity="0.48" font-size="8.5">蓝缓存 · 绿输入 · 橙失效 · 紫输出</text>
      <text x="${W - padR}" y="${H - 2}" text-anchor="end" fill="currentColor" opacity="0.45" font-size="9">#${history[history.length - 1].index}</text>
    `;

    bindChartTooltip(svg, history, '.chart-bar');
  }

  function renderChart(report) {
    if (chartMode === 'cost') {
      renderCostChart(report);
      return;
    }

    const svg = $('chart-svg');
    const history = report.history || [];
    const metaParts = [`${report.callCount}次`, `总${formatTokens(report.cumulativeTotalTokens || 0)}`];
    if (report.compactions > 0) metaParts.push(`✂${report.compactions}`);
    if (report.modelSwitches > 0) metaParts.push(`⇄${report.modelSwitches}`);
    if (report.cacheMisses > 0) metaParts.push(`❄${report.cacheMisses}`);
    $('chart-meta').textContent = metaParts.join(' · ');

    if (history.length === 0) {
      svg.innerHTML = '';
      return;
    }

    const W = 340;
    const H = 104;
    const padL = 8;
    const padR = 8;
    const padT = 14;
    const padB = 14;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const maxData = Math.max(...history.map((c) => c.contextTokens), 10000);
    const refLineVal = report.workingCapActive
      ? report.workingCapTokens
      : report.effectiveWarnTokens;
    const yMax = Math.max(
      maxData * 1.15,
      refLineVal ? Math.min(refLineVal * 1.15, maxData * 2.4) : 0,
      20000,
    );

    const xOf = (i) =>
      history.length === 1 ? padL + plotW / 2 : padL + (i / (history.length - 1)) * plotW;
    const yOf = (val) => padT + plotH - Math.min(1, val / yMax) * plotH;

    const points = history.map((c, i) => ({
      x: xOf(i),
      y: yOf(c.contextTokens),
      call: c,
    }));

    const lineD = points
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
      .join(' ');
    const areaD = `${lineD} L ${points[points.length - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${points[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`;

    const strokeColor =
      report.level === 'critical'
        ? '#f43f5e'
        : report.level === 'warning'
          ? '#f59e0b'
          : '#38bdf8';

    let refLineSvg = '';
    if (refLineVal && refLineVal <= yMax) {
      const ry = yOf(refLineVal).toFixed(1);
      refLineSvg = `
        <line x1="${padL}" y1="${ry}" x2="${W - padR}" y2="${ry}" stroke="#f59e0b" stroke-width="1" stroke-dasharray="4 3" opacity="0.7"/>
        <text x="${W - padR}" y="${Math.max(10, Number(ry) - 3)}" text-anchor="end" fill="#f59e0b" font-size="9.5" opacity="0.9">${formatWindowBadge(refLineVal)} 水位</text>
      `;
    }

    const dotsSvg = points
      .map((p, idx) => {
        const isLast = idx === points.length - 1;
        const isCompact = Boolean(p.call.compacted);
        const isSwitch = Boolean(p.call.modelChanged);
        const isMiss = Boolean(p.call.cacheMissed);
        const ptStroke = isCompact
          ? '#10b981'
          : isSwitch
            ? '#a855f7'
            : isMiss
              ? '#06b6d4'
              : strokeColor;
        const fill = isCompact
          ? '#10b981'
          : isMiss
            ? '#06b6d4'
            : isSwitch
              ? '#a855f7'
              : isLast
                ? strokeColor
                : 'var(--cm-bg)';
        const r = isCompact || isSwitch || isMiss ? 4.0 : isLast ? 3.6 : 2.4;
        const symbols = [];
        if (isCompact) symbols.push('✂');
        if (isSwitch) symbols.push('⇄');
        if (isMiss) symbols.push('❄');
        const badgeText = symbols.join('');
        const badgeColor = isCompact ? '#10b981' : isMiss && !isSwitch ? '#22d3ee' : '#a855f7';
        const badge = badgeText
          ? `<text x="${p.x.toFixed(1)}" y="${Math.max(10, p.y - 6.5).toFixed(1)}" text-anchor="middle" fill="${badgeColor}" font-size="9.5" font-weight="700">${badgeText}</text>`
          : '';
        return `${badge}<circle class="chart-pt" data-idx="${idx}" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${r}" fill="${fill}" stroke="${ptStroke}" stroke-width="1.6"/>`;
      })
      .join('');

    svg.innerHTML = `
      <defs>
        <linearGradient id="area-grad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${strokeColor}" stop-opacity="0.28"/>
          <stop offset="100%" stop-color="${strokeColor}" stop-opacity="0.01"/>
        </linearGradient>
      </defs>
      <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="currentColor" opacity="0.12" stroke-width="1"/>
      ${refLineSvg}
      <path d="${areaD}" fill="url(#area-grad)"/>
      <path d="${lineD}" fill="none" stroke="${strokeColor}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
      ${dotsSvg}
      <text x="${padL}" y="${H - 2}" fill="currentColor" opacity="0.45" font-size="9">#${history[0].index}</text>
      <text x="${W - padR}" y="${H - 2}" text-anchor="end" fill="currentColor" opacity="0.45" font-size="9">#${history[history.length - 1].index}</text>
    `;

    bindChartTooltip(svg, history, '.chart-pt');
  }

  function formatQuotaCountdown(resetAtMs, nowMs = Date.now(), compact = false) {
    if (!resetAtMs || !Number.isFinite(resetAtMs)) return '--';
    const diff = resetAtMs - nowMs;
    if (diff <= 0) return compact ? '将刷新' : '即将刷新';
    const suffix = compact ? '' : ' 后';
    const totalSec = Math.ceil(diff / 1000);
    if (totalSec < 60) return `${totalSec}s${suffix}`;
    const totalMin = Math.ceil(diff / 60000);
    const days = Math.floor(totalMin / 1440);
    const hours = Math.floor((totalMin % 1440) / 60);
    const mins = totalMin % 60;
    if (days >= 1) {
      return hours > 0 ? `${days}天${hours}h${suffix}` : `${days}天${suffix}`;
    }
    if (hours >= 1) {
      return mins > 0 ? `${hours}h${mins}m${suffix}` : `${hours}h${suffix}`;
    }
    return `${totalMin}m${suffix}`;
  }

  function formatResetClock(resetAtMs) {
    if (!resetAtMs || !Number.isFinite(resetAtMs)) return '';
    const d = new Date(resetAtMs);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const isTomorrow =
      d.getFullYear() === tomorrow.getFullYear() &&
      d.getMonth() === tomorrow.getMonth() &&
      d.getDate() === tomorrow.getDate();
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (sameDay) return `今天 ${hm}`;
    if (isTomorrow) return `明天 ${hm}`;
    return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${hm}`;
  }

  function isQuotaGroupActive(group, activeModelId) {
    const m = String(activeModelId || '').trim().toLowerCase();
    if (!m || !group) return false;
    const gName = String(group.name || '').toLowerCase();
    if (m.startsWith('claude') || m.startsWith('gpt')) {
      return gName.includes('claude') || gName.includes('gpt');
    }
    if (m.startsWith('gemini') || m.startsWith('orchestrator')) {
      return gName.includes('gemini');
    }
    return false;
  }

  function formatBucketPct(pct) {
    const num = Number(pct);
    if (!Number.isFinite(num)) return '--';
    return `${num.toFixed(1).replace(/\.0$/, '')}%`;
  }

  function getBucketLevelClass(bucket) {
    if (!bucket || bucket.disabled) return 'is-disabled';
    const pct = Number(bucket.remainingPct ?? 0);
    if (pct <= 10) return 'is-critical';
    if (pct <= 30) return 'is-warning';
    return 'is-normal';
  }

  function buildQuotaGroupRowsHtml(groups, { activeModelId = '', quotaKind = 'agy' } = {}) {
    const nowMs = Date.now();
    return groups
      .map((g) => {
        const active = quotaKind === 'codex' ? g.limitId === 'codex' || groups.length === 1 : isQuotaGroupActive(g, activeModelId);
        const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
        const sortedBuckets = [...rawBuckets].sort((a, b) => {
          const order = { '5h': 0, weekly: 1 };
          return (order[a.window] ?? 9) - (order[b.window] ?? 9);
        });
        const poolShort =
          quotaKind === 'codex'
            ? g.shortName || 'GPT'
            : /claude|gpt/i.test(g.name)
              ? 'Claude'
              : /gemini/i.test(g.name)
                ? 'Gemini'
                : g.shortName || g.name;
        const slotsHtml = sortedBuckets
          .map((b) => {
            const cls = getBucketLevelClass(b);
            const tag = b.window === '5h' ? '5h' : b.window === 'weekly' ? '周' : b.name;
            const valText = b.disabled ? '锁定' : formatBucketPct(b.remainingPct);
            const barWidth = b.disabled
              ? '0%'
              : `${Math.min(100, Math.max(0, Number(b.remainingPct ?? 0))).toFixed(1)}%`;
            const resetShort = b.disabled
              ? '随周重置'
              : b.resetAtMs
                ? formatQuotaCountdown(b.resetAtMs, nowMs, true)
                : '--';
            const fullClock = b.resetAtMs ? formatResetClock(b.resetAtMs) : '';
            const extraUsed = typeof b.usedPct === 'number' ? `（已用 ${formatBucketPct(b.usedPct)}）` : '';
            const slotTitle = b.disabled
              ? b.description || '周额度耗尽，5小时额度暂停'
              : `${b.window === '5h' ? '5小时额度' : '周额度'}剩余 ${valText}${extraUsed}${fullClock ? ` · 刷新于 ${fullClock}` : ''}${b.description ? `\n${b.description}` : ''}`;
            return `
              <div class="quota-slot ${cls}" title="${escapeHtml(slotTitle.trim())}">
                <div class="quota-slot-line">
                  <span class="quota-slot-main">
                    <span class="quota-slot-tag">${escapeHtml(tag)}</span>
                    <span class="quota-slot-pct">${escapeHtml(valText)}</span>
                  </span>
                  <span class="quota-slot-reset" data-quota-reset="${b.resetAtMs || ''}" data-quota-kind="${escapeHtml(quotaKind)}" data-quota-disabled="${b.disabled ? '1' : '0'}">${escapeHtml(resetShort)}</span>
                </div>
                <div class="quota-bar-track">
                  <div class="quota-bar-fill" style="width:${barWidth}"></div>
                </div>
              </div>
            `;
          })
          .join('');

        return `
          <div class="quota-row ${active ? 'is-active' : ''}" title="${escapeHtml(g.description || g.name)}">
            <span class="quota-row-pool">
              <i class="quota-pool-dot" aria-hidden="true"></i>
              <span>${escapeHtml(poolShort)}</span>
            </span>
            <div class="quota-row-slots">${slotsHtml}</div>
          </div>
        `;
      })
      .join('');
  }

  function renderQuotaCard(quotaInfo, activeModelId) {
    const card = $('quota-card');
    if (!card) return;
    currentQuotaInfo = quotaInfo || currentQuotaInfo;
    const qi = currentQuotaInfo;
    const ov = currentData?.settings?.overview || DEFAULT_OVERVIEW_CFG;

    if (ov.showQuota === false || (qi && qi.enabled === false)) {
      card.classList.add('hidden');
      return;
    }
    card.classList.remove('hidden');

    const pill = $('quota-sync-pill');
    const groupsEl = $('quota-groups');
    if (!pill || !groupsEl) return;

    const isSyncing = quotaRefreshing || Boolean(qi?.loading);
    pill.classList.remove('live', 'warn');
    if (isSyncing) {
      pill.textContent = '同步中…';
    } else if (qi?.ok && qi.fetchedAt) {
      const d = new Date(qi.fetchedAt);
      const pad = (n) => String(n).padStart(2, '0');
      pill.textContent = `${pad(d.getHours())}:${pad(d.getMinutes())} 同步`;
      pill.classList.add('live');
    } else if (qi?.error) {
      pill.textContent = qi.hasAgy ? '待重试' : '缺 CLI';
      pill.classList.add('warn');
    } else {
      pill.textContent = '等待同步';
    }

    const groups = Array.isArray(qi?.groups) ? [...qi.groups] : [];
    if (groups.length === 0) {
      if (qi && !qi.hasAgy) {
        const dirHint = qi.defaultInstallDir ? `（安装至 ${qi.defaultInstallDir}）` : '';
        const proxyHint = qi.proxyUrl ? ` · 自动跟随代理 ${qi.proxyUrl}` : '';
        groupsEl.innerHTML = `
          <div class="quota-empty-msg">未检测到官方 <code>agy</code> CLI，无法读取 5h / 周额度${escapeHtml(proxyHint)}</div>
          <div class="compact-actions" style="margin-top:2px">
            <button type="button" class="btn primary small" id="btn-install-agy-inline">${agyInstalling ? '正在安装 agy CLI…' : `⬇ 一键安装 agy${escapeHtml(dirHint)}`}</button>
          </div>
        `;
        const inlineBtn = $('btn-install-agy-inline');
        if (inlineBtn) {
          inlineBtn.disabled = agyInstalling;
          inlineBtn.addEventListener('click', () => installAgyFromUi(inlineBtn));
        }
        return;
      }
      const msg = qi?.error
        ? qi.error
        : isSyncing
          ? '正在调用官方 agy -p /usage 获取实时额度…'
          : '等待同步官方额度（点击右上角「↻ 刷新」）';
      groupsEl.innerHTML = `<div class="quota-empty-msg">${escapeHtml(msg)}</div>`;
      return;
    }

    // Put the active conversation's model group first.
    groups.sort((a, b) => {
      const aa = isQuotaGroupActive(a, activeModelId) ? 1 : 0;
      const bb = isQuotaGroupActive(b, activeModelId) ? 1 : 0;
      return bb - aa;
    });

    const groupsHtml = buildQuotaGroupRowsHtml(groups, { activeModelId, quotaKind: 'agy' });
    const errHtml = qi?.error ? `<div class="quota-err-note">⚠️ ${escapeHtml(qi.error)}</div>` : '';
    groupsEl.innerHTML = `${groupsHtml}${errHtml}`;
  }

  function renderCodexQuotaCard(codexQuotaInfo) {
    const card = $('codex-quota-card');
    if (!card) return;
    currentCodexQuotaInfo = codexQuotaInfo || currentCodexQuotaInfo;
    const qi = currentCodexQuotaInfo;
    if (qi && qi.enabled === false) {
      card.classList.add('hidden');
      return;
    }
    card.classList.remove('hidden');

    const planPill = $('codex-plan-pill');
    const pill = $('codex-quota-sync-pill');
    const groupsEl = $('codex-quota-groups');
    if (!pill || !groupsEl) return;

    if (planPill) {
      if (qi?.planType) {
        planPill.textContent = String(qi.planType);
        planPill.classList.remove('hidden');
      } else {
        planPill.classList.add('hidden');
      }
    }

    const isSyncing = codexQuotaRefreshing || Boolean(qi?.loading);
    pill.classList.remove('live', 'warn');
    if (isSyncing) {
      pill.textContent = '同步中…';
    } else if (qi?.ok && qi.fetchedAt) {
      const d = new Date(qi.fetchedAt);
      const pad = (n) => String(n).padStart(2, '0');
      const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
      if (qi.source === 'rollout') {
        pill.textContent = `${hm} 会话快照`;
      } else {
        pill.textContent = `${hm} 同步`;
        pill.classList.add('live');
      }
    } else if (qi?.error) {
      pill.textContent = qi.hasCodex ? '待重试' : '缺 CLI';
      pill.classList.add('warn');
    } else {
      pill.textContent = '等待同步';
    }

    const groups = Array.isArray(qi?.groups) ? [...qi.groups] : [];
    if (groups.length === 0) {
      const msg = qi?.error
        ? qi.error
        : isSyncing
          ? '正在调用 codex app-server 读取实时 GPT 额度…'
          : '等待同步 GPT 额度（点击右上角「↻ 刷新」）';
      groupsEl.innerHTML = `<div class="quota-empty-msg">${escapeHtml(msg)}</div>`;
      return;
    }

    const groupsHtml = buildQuotaGroupRowsHtml(groups, { quotaKind: 'codex' });
    const footParts = [];
    if (qi?.resetCreditsCount > 0) {
      footParts.push(`<span class="codex-quota-credit">🎁 含 ${qi.resetCreditsCount} 次重置券</span>`);
    }
    if (qi?.credits?.unlimited) {
      footParts.push(`<span class="codex-quota-credit">∞ 无限积分</span>`);
    } else if (qi?.credits?.hasCredits && Number(qi.credits.balance) > 0) {
      footParts.push(`<span>Credits: $${escapeHtml(qi.credits.balance)}</span>`);
    }
    if (qi?.ordinaryUsageAllowed === false) {
      footParts.push(`<span style="color:var(--cm-rose)">⚠ 当前已触及限流</span>`);
    }
    const footHtml =
      footParts.length > 0 ? `<div class="codex-quota-foot">${footParts.join('')}</div>` : '';
    const errHtml = qi?.error ? `<div class="quota-err-note">⚠️ ${escapeHtml(qi.error)}</div>` : '';
    groupsEl.innerHTML = `${groupsHtml}${footHtml}${errHtml}`;
  }

  function updateQuotaCountdowns() {
    const nowMs = Date.now();
    let shouldTriggerPoll = false;
    const agyFetchedAt = currentQuotaInfo?.fetchedAt || 0;
    const codexFetchedAt = currentCodexQuotaInfo?.fetchedAt || 0;
    document.querySelectorAll('[data-quota-reset]').forEach((el) => {
      if (el.getAttribute('data-quota-disabled') === '1') return;
      const ms = Number(el.getAttribute('data-quota-reset'));
      if (!ms || !Number.isFinite(ms)) return;
      el.textContent = formatQuotaCountdown(ms, nowMs, true);
      const kind = el.getAttribute('data-quota-kind') || 'agy';
      const fetchedAt = kind === 'codex' ? codexFetchedAt : agyFetchedAt;
      if (nowMs > ms + 2500 && fetchedAt && fetchedAt < ms) {
        shouldTriggerPoll = true;
      }
    });
    if (shouldTriggerPoll && !document.hidden) {
      poll(false);
    }
  }

  function normalizeOverviewCfg(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const order = [];
    for (const k of Array.isArray(src.order) ? src.order : []) {
      if (DEFAULT_OV_ORDER.includes(k) && !order.includes(k)) order.push(k);
    }
    for (const k of DEFAULT_OV_ORDER) {
      if (!order.includes(k)) order.push(k);
    }
    return {
      order,
      showHero: typeof src.showHero === 'boolean' ? src.showHero : DEFAULT_OVERVIEW_CFG.showHero,
      showCompact:
        typeof src.showCompact === 'boolean' ? src.showCompact : DEFAULT_OVERVIEW_CFG.showCompact,
      showQuota: typeof src.showQuota === 'boolean' ? src.showQuota : DEFAULT_OVERVIEW_CFG.showQuota,
      showMetrics:
        typeof src.showMetrics === 'boolean' ? src.showMetrics : DEFAULT_OVERVIEW_CFG.showMetrics,
      metricCache:
        typeof src.metricCache === 'boolean' ? src.metricCache : DEFAULT_OVERVIEW_CFG.metricCache,
      metricDelta:
        typeof src.metricDelta === 'boolean' ? src.metricDelta : DEFAULT_OVERVIEW_CFG.metricDelta,
      metricEta: typeof src.metricEta === 'boolean' ? src.metricEta : DEFAULT_OVERVIEW_CFG.metricEta,
      metricCost:
        typeof src.metricCost === 'boolean' ? src.metricCost : DEFAULT_OVERVIEW_CFG.metricCost,
      showSpeed: typeof src.showSpeed === 'boolean' ? src.showSpeed : DEFAULT_OVERVIEW_CFG.showSpeed,
      showChart: typeof src.showChart === 'boolean' ? src.showChart : DEFAULT_OVERVIEW_CFG.showChart,
    };
  }

  function applyOverviewLayout(settings, hasData) {
    const ov = normalizeOverviewCfg(settings?.overview);
    const keyMap = {
      hero: { el: $('hero-card'), show: hasData && ov.showHero },
      compact: { el: $('compact-card'), show: hasData && ov.showCompact },
      quota: { el: $('quota-card'), show: ov.showQuota && settings?.quota?.enabled !== false },
      metrics: { el: $('overview-metrics-grid'), show: hasData && ov.showMetrics },
      speed: { el: $('speed-strip'), show: hasData && ov.showSpeed },
      chart: { el: $('overview-chart-card'), show: hasData && ov.showChart },
    };

    const metricVis = [
      { el: $('tile-cache'), on: ov.metricCache },
      { el: $('tile-delta'), on: ov.metricDelta },
      { el: $('tile-est'), on: ov.metricEta },
      { el: $('tile-cost'), on: ov.metricCost },
    ];
    let visibleMetricsCount = 0;
    for (const m of metricVis) {
      if (m.el) m.el.classList.toggle('hidden', !m.on);
      if (m.on) visibleMetricsCount++;
    }
    if (visibleMetricsCount === 0) {
      keyMap.metrics.show = false;
    }
    if (keyMap.metrics.el) {
      keyMap.metrics.el.setAttribute('data-cols', String(Math.max(1, visibleMetricsCount)));
    }

    let visibleCardsCount = 0;
    ov.order.forEach((k, idx) => {
      const entry = keyMap[k];
      if (!entry || !entry.el) return;
      entry.el.style.order = String(idx + 1);
      entry.el.classList.toggle('hidden', !entry.show);
      if (entry.show) visibleCardsCount++;
    });

    $('ov-all-hidden-hint')?.classList.toggle('hidden', visibleCardsCount > 0 || !hasData);
  }

  function renderOverview(data) {
    const { report, settings } = data;
    const hasData = Boolean(report && report.hasData);
    $('empty-state').classList.toggle('hidden', hasData);
    applyOverviewLayout(settings, hasData);
    renderQuotaCard(data.quotaInfo, report?.model?.modelId || '');
    if (!hasData) return;

    const hero = $('hero-card');
    hero.classList.remove('level-warning', 'level-critical');
    if (report.level === 'warning') hero.classList.add('level-warning');
    if (report.level === 'critical') hero.classList.add('level-critical');

    renderGauge(report);

    const badge = $('status-badge');
    badge.className = `status-badge ${report.level === 'normal' ? '' : report.level}`;
    badge.textContent =
      report.level === 'critical'
        ? '建议压缩或接力'
        : report.level === 'warning'
          ? '接近压缩水位'
          : '状态健康';

    $('model-name').textContent = report.model.modelId || report.model.family;
    $('kv-remaining').textContent = formatTokens(report.remainingModelTokens);
    $('kv-source').textContent = report.model.source;

    if (report.workingCapActive) {
      $('kv-cap-row').classList.remove('hidden');
      $('kv-cap').textContent = `${Math.round(report.workingCapPercent)}% / ${formatWindowBadge(report.workingCapTokens)}`;
    } else {
      $('kv-cap-row').classList.add('hidden');
    }

    const cachedPct =
      report.modelLimit > 0 ? Math.min(100, (report.cachedTokens / report.modelLimit) * 100) : 0;
    const newPct =
      report.modelLimit > 0
        ? Math.min(100 - cachedPct, (report.uncachedTokens / report.modelLimit) * 100)
        : 0;
    $('bar-cached').style.width = `${cachedPct.toFixed(2)}%`;
    $('bar-new').style.width = `${newPct.toFixed(2)}%`;
    $('leg-cached').textContent = formatTokens(report.cachedTokens);
    $('leg-new').textContent = formatTokens(report.uncachedTokens);

    if (report.workingCapActive && report.modelLimit > 0) {
      const markerPct = Math.min(99, (report.workingCapTokens / report.modelLimit) * 100);
      $('bar-cap-marker').style.left = `${markerPct.toFixed(2)}%`;
      $('bar-cap-marker').classList.remove('hidden');
      $('leg-cap-wrap').classList.remove('hidden');
      $('leg-cap').textContent = formatWindowBadge(report.workingCapTokens);
    } else {
      $('bar-cap-marker').classList.add('hidden');
      $('leg-cap-wrap').classList.add('hidden');
    }

    const cc = $('compact-card');
    cc.className = `card compact-card ${report.level === 'normal' ? '' : report.level}`;
    $('compact-title').textContent =
      report.level === 'critical'
        ? '🔴 达到压缩水位，建议接力或 /compact'
        : report.level === 'warning'
          ? '🟡 上下文偏高，可择机接力或 /compact'
          : '压缩与接力助手';
    const descEl = $('compact-desc');
    if (report.triggerReason) {
      descEl.textContent = `${report.triggerReason}，可填下一步指令直接一键接力。`;
      descEl.classList.remove('hidden');
    } else {
      descEl.textContent = '';
      descEl.classList.add('hidden');
    }

    if (document.activeElement !== $('compact-template-input')) {
      $('compact-template-input').value = settings.compactPromptTemplate || '';
    }

    const cacheTile = $('tile-cache');
    const cachePill = $('m-cache-pill');
    const cacheSub = $('m-cache-sub');
    $('m-cache-rate').textContent = `${Math.round(report.cacheHitRate)}%`;
    if (report.latestCacheMissed) {
      cacheTile.classList.add('cache-missed');
      cachePill.textContent = '❄ 刚失效';
      cachePill.classList.remove('hidden');
      const reason = report.latestCacheMissReason || '冷重算';
      cacheSub.textContent = `冷重算 ${formatTokens(report.uncachedTokens)} · ${reason}`;
      cacheTile.title = `本步发生缓存失效（${reason}${typeof report.latestGapMinutes === 'number' ? `，间隔 ${report.latestGapMinutes}m` : ''}），全量重算 ${formatTokens(report.uncachedTokens)} token`;
    } else if (report.cacheMisses > 0) {
      cacheTile.classList.remove('cache-missed');
      cachePill.textContent = `❄×${report.cacheMisses}`;
      cachePill.classList.remove('hidden');
      cacheSub.textContent = `命中 ${formatTokens(report.cachedTokens)}`;
      cacheTile.title = `本会话共发生 ${report.cacheMisses} 次缓存失效，累计冷重算 ${formatTokens(report.coldRecomputeTokens)} token`;
    } else {
      cacheTile.classList.remove('cache-missed');
      cachePill.classList.add('hidden');
      cacheSub.textContent = `命中 ${formatTokens(report.cachedTokens)}`;
      cacheTile.title = '';
    }

    const lastDelta = report.latest ? report.latest.delta : 0;
    $('m-delta').textContent = `${lastDelta >= 0 ? '+' : ''}${formatTokens(lastDelta)}`;
    $('m-delta-sub').textContent =
      report.avgGrowthPerCall > 0
        ? `均+${formatTokens(report.avgGrowthPerCall)}/次`
        : '基线统计中';

    if ($('m-est') && $('m-est-sub')) {
      if (report.estCallsToCritical === 0) {
        $('m-est').textContent = '已触达';
        $('m-est-sub').textContent = `目标 ${formatWindowBadge(report.effectiveCriticalTokens)}`;
      } else if (typeof report.estCallsToCritical === 'number') {
        $('m-est').textContent = `~${report.estCallsToCritical} 次`;
        $('m-est-sub').textContent = `距 ${formatWindowBadge(report.effectiveCriticalTokens)} 水位`;
      } else {
        $('m-est').textContent = '--';
        $('m-est-sub').textContent = `目标 ${formatWindowBadge(report.effectiveCriticalTokens)}`;
      }
    }

    const totalTok = report.cumulativeTotalTokens || 0;
    const newAndOutTok = report.cumulativeNewAndOutputTokens || 0;
    $('m-calls-pill').textContent = `${report.callCount}次`;
    $('m-cost').textContent = formatUsd(report.totalCostUsd);
    $('m-total-tokens').textContent = formatTokens(totalTok);
    const savedUsd = report.cacheSavedUsd || 0;
    $('m-cost-sub').textContent =
      savedUsd >= 0.005
        ? `省 ${formatUsd(savedUsd)}`
        : `净 ${formatTokens(newAndOutTok)}`;
    const bd = report.costBreakdown || { input: 0, cacheRead: 0, output: 0 };
    const ap = report.activePricing || {};
    $('tile-cost').title = [
      `整会话总消耗 Token：${formatTokens(totalTok)}（新输入 ${formatTokens(report.cumulativeInputNew)} · 缓存读 ${formatTokens(report.cumulativeCacheRead)} · 输出 ${formatTokens(report.cumulativeOutput)}）`,
      `其中未走缓存净消耗（新输入+输出）：${formatTokens(newAndOutTok)}`,
      `整会话等效 API 费用：${formatUsd(report.totalCostUsd, true)}（共 ${report.callCount} 次调用）`,
      `费用分项：非缓存输入 ${formatUsd(bd.input, true)} · 缓存读取 ${formatUsd(bd.cacheRead, true)} · 输出 ${formatUsd(bd.output, true)}`,
      savedUsd > 0 ? `缓存累计节省：${formatUsd(savedUsd, true)}` : '',
      report.coldRecomputeCostUsd > 0 ? `其中缓存失效冷重算耗费：${formatUsd(report.coldRecomputeCostUsd, true)}` : '',
      ap.note ? `当前参考单价：${ap.note}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    renderSpeedStrip(report);
    renderChart(report);
  }

  function renderSpeedStrip(report) {
    const sp = report?.speed;
    const badge = $('ov-speed-badge');
    const avgEl = $('ov-speed-avg');
    const subEl = $('ov-speed-sub');
    const longEl = $('ov-speed-long');
    const modelsEl = $('ov-speed-models');
    if (!avgEl) return;

    if (!sp || !sp.hasSpeed) {
      avgEl.textContent = '--';
      subEl.textContent = '暂无可计时输出（待下轮工具/Hook 采集）';
      longEl.textContent = '';
      badge?.classList.add('hidden');
      modelsEl?.classList.add('hidden');
      return;
    }

    avgEl.textContent = `${sp.avgTps} t/s`;
    subEl.textContent = `综合 ${sp.timedCalls}/${report.callCount} 步 (${sp.coveragePct}%)`;
    longEl.textContent =
      typeof sp.longAvgTps === 'number'
        ? `长输出 ${sp.longAvgTps} t/s (${sp.longTimedCalls}步)`
        : '尚无 ≥800 tok 长输出';

    if (badge) {
      badge.classList.remove('hidden', 'est');
      if (sp.hookTimedCalls > 0) {
        badge.textContent = `Hook ${sp.hookTimedCalls}步`;
      } else {
        badge.textContent = '日志估算';
        badge.classList.add('est');
      }
    }

    const validModels = (sp.models || []).filter((m) => typeof m.avgTps === 'number');
    if (modelsEl && validModels.length > 1) {
      modelsEl.classList.remove('hidden');
      modelsEl.innerHTML = validModels
        .map((m) => {
          const best = typeof m.longAvgTps === 'number' ? `长 ${m.longAvgTps}` : `${m.avgTps}`;
          return `<span class="speed-model-chip" title="${escapeHtml(m.modelId)}：综合 ${m.avgTps} t/s${typeof m.longAvgTps === 'number' ? `，长输出 ${m.longAvgTps} t/s` : ''}"><code>${escapeHtml(m.modelId)}</code><strong>${best} t/s</strong></span>`;
        })
        .join('');
    } else if (modelsEl) {
      modelsEl.classList.add('hidden');
      modelsEl.innerHTML = '';
    }
  }

  function renderHandoffView(ho) {
    if (!ho) return;
    currentHandoff = ho;

    $('ho-current-tokens').textContent = formatTokens(ho.latestContextTokens || 0);
    $('ho-est-tokens').textContent = `~${formatTokens(ho.estimatedPromptTokens || 0)}`;
    $('ho-save-pill').textContent =
      ho.latestContextTokens > 0 ? `减负 ${ho.savedPercent.toFixed(1)}%` : '待产生上下文';

    const memoBadge = $('ho-memo-badge');
    if (ho.stats?.memoFound) {
      memoBadge.textContent = '✅ 已检测到 scratch/handoff-memo.md，将自动置顶合并';
      memoBadge.className = 'memo-badge found';
    } else {
      memoBadge.textContent = 'ℹ 未检测到深度备忘录（将自动按规则结构化摘取）';
      memoBadge.className = 'memo-badge';
    }

    if (!handoffTitleEdited || !$('ho-title').value.trim()) {
      $('ho-title').value = ho.defaultTitle || '[接力] 延续上一段会话';
    }
    $('btn-quick-handoff').title = `即将创建标题：${ho.defaultTitle || '[接力] 延续上一段会话'}`;

    // Populate model selector once or keep current selection
    const sel = $('ho-model');
    const prevVal = sel.value;
    if (sel.options.length === 0 && Array.isArray(ho.modelChoices)) {
      for (const ch of ho.modelChoices) {
        const opt = document.createElement('option');
        opt.value = ch.id;
        opt.textContent =
          ch.id === '' && ho.activeModel ? `沿用当前模型 (${ho.activeModel})` : ch.label;
        sel.appendChild(opt);
      }
    } else if (sel.options.length > 0 && ho.activeModel) {
      sel.options[0].textContent = `沿用当前模型 (${ho.activeModel})`;
    }
    if (prevVal) sel.value = prevVal;

    // 6-tile extraction stats
    const s = ho.stats || {};
    const cfg = ho.handoffConfig || {};
    $('ho-chars-meta').textContent = `${s.inlineChars || 0} 字${ho.inlineTruncated ? '（已安全裁剪）' : ''}`;
    const tiles = [
      { label: '用户原话', val: `${s.userMessagesCount}/${s.userMessagesTotal} 条`, on: cfg.includeUserMessages },
      { label: '改动文件', val: `${s.modifiedFilesCount}/${s.modifiedFilesTotal} 个`, on: cfg.includeModifiedFiles },
      { label: '终端命令', val: `${s.commandsCount}/${s.commandsTotal} 条`, on: cfg.includeCommands },
      { label: '助手回复', val: `${s.repliesCount}/${s.repliesTotal} 轮`, on: (cfg.includeRecentReplies || 0) > 0 },
      { label: '产物文件', val: `${s.artifactsCount} 个`, on: cfg.includeArtifacts },
      { label: '深度备忘录', val: s.memoFound ? '已合并' : '无', on: cfg.includeMemoFile && s.memoFound },
    ];
    $('ho-stats-grid').innerHTML = tiles
      .map(
        (t) =>
          `<div class="stat-pill ${t.on ? '' : 'off'}"><span>${t.label}</span><strong>${t.val}</strong></div>`,
      )
      .join('');

    $('ho-prompt-preview').textContent = ho.inlinePrompt || '暂无可摘取内容';
    $('settings-prompt-preview').textContent = ho.inlinePrompt || '暂无可摘取内容';

    // Render Transparent Implementation Steps in Settings tab
    const implEl = $('impl-steps-list');
    implEl.innerHTML = (ho.implementationSteps || [])
      .map(
        (item) => `
          <div class="impl-step">
            <div class="impl-step-title">${escapeHtml(item.step)}</div>
            <div class="impl-step-detail">${escapeHtml(item.detail)}</div>
          </div>
        `,
      )
      .join('');

    // Render Live Extracted Content Inspector in Settings tab
    $('inspector-badge').textContent = `~${formatTokens(ho.estimatedPromptTokens)} tokens`;
    const ep = ho.extractedPreview || {};
    const inspBlocks = [];

    inspBlocks.push(`
      <div class="insp-group">
        <div class="insp-title">数据源路径（只读）</div>
        <ul class="insp-list">
          <li><strong>transcript.jsonl：</strong>${escapeHtml(ho.sources?.transcriptPath || '未找到')}</li>
          <li><strong>transcript_full.jsonl：</strong>${escapeHtml(ho.sources?.fullTranscriptPath || '未找到')}</li>
          <li><strong>handoff-memo.md：</strong>${escapeHtml(ho.sources?.memoPath || '未创建（可选）')}</li>
        </ul>
      </div>
    `);

    if (ep.userMessages?.length) {
      inspBlocks.push(`
        <div class="insp-group">
          <div class="insp-title">摘取到的用户原话（${ep.userMessages.length} 条）</div>
          <ul class="insp-list">
            ${ep.userMessages
              .map((m) => `<li><strong>#${m.index} [行 ${m.lineNum}]</strong> ${escapeHtml(m.preview)}</li>`)
              .join('')}
          </ul>
        </div>
      `);
    }

    if (ep.modifiedFiles?.length) {
      inspBlocks.push(`
        <div class="insp-group">
          <div class="insp-title">摘取到的写入 / 修改文件（${ep.modifiedFiles.length} 个）</div>
          <ul class="insp-list">
            ${ep.modifiedFiles
              .map((f) => `<li><strong>[${escapeHtml(f.actions)}]</strong> ${escapeHtml(f.path)}</li>`)
              .join('')}
          </ul>
        </div>
      `);
    }

    if (ep.commands?.length) {
      inspBlocks.push(`
        <div class="insp-group">
          <div class="insp-title">摘取到的关键命令（最近 ${ep.commands.length} 条）</div>
          <ul class="insp-list">
            ${ep.commands
              .map((c) => `<li><strong>[步 #${c.stepIndex}]</strong> ${escapeHtml(c.summary || c.command)}</li>`)
              .join('')}
          </ul>
        </div>
      `);
    }

    if (ep.artifacts?.length) {
      inspBlocks.push(`
        <div class="insp-group">
          <div class="insp-title">扫描到的产物文件（${ep.artifacts.length} 个）</div>
          <ul class="insp-list">
            ${ep.artifacts
              .map((a) => `<li><strong>${escapeHtml(a.name)}</strong> (${Math.max(1, Math.round(a.size / 1024))} KB)</li>`)
              .join('')}
          </ul>
        </div>
      `);
    }

    $('inspector-body').innerHTML = inspBlocks.join('');
    $('btn-launch-handoff').disabled = !ho.hasTranscript;
    $('btn-quick-handoff').disabled = !ho.hasTranscript;
  }

  async function loadHandoffPreview() {
    try {
      const convId = window.sidecar?.conversationId || '';
      const nextTask = $('ho-next-task')?.value?.trim() || '';
      const qs = new URLSearchParams();
      if (convId) qs.set('conversationId', convId);
      if (nextTask) qs.set('nextTask', nextTask);
      const res = await window.sidecar.fetch(`/api/handoff/preview?${qs.toString()}`, {
        method: 'GET',
      });
      if (!res.ok) return;
      const ho = await res.json();
      renderHandoffView(ho);
    } catch {
      // Ignore transient error
    }
  }

  function renderSettings(data, force = false) {
    if (settingsDirty && !force) return;
    const { report, settings, catalog } = data;
    const model = report?.model || {
      modelId: 'gemini-4-neon-xhigh',
      overrideKey: 'gemini-4-neon',
      contextWindow: 524288,
      source: 'Antigravity 官网标注端内上限 512K',
    };

    $('set-active-model').textContent = model.modelId || model.overrideKey;
    $('set-active-source').textContent = `${model.source} · 当前生效 ${formatWindowBadge(model.contextWindow)}`;
    $('input-model-k').value = Math.round(model.contextWindow / 1000);

    document.querySelectorAll('#model-presets .chip').forEach((chip) => {
      const val = Number(chip.dataset.tokens);
      chip.classList.toggle('active', Math.abs(val - model.contextWindow) <= 4096);
    });

    $('chk-working-cap').checked = Boolean(settings.workingCapEnabled);
    $('working-cap-controls').classList.toggle('hidden', !settings.workingCapEnabled);
    $('input-cap-k').value = Math.round(settings.workingCapTokens / 1000);
    document.querySelectorAll('#cap-presets .chip').forEach((chip) => {
      chip.classList.toggle('active', Number(chip.dataset.cap) === settings.workingCapTokens);
    });

    $('rng-warn-pct').value = settings.warnPercent;
    $('lbl-warn-pct').textContent = `${settings.warnPercent}%`;
    $('rng-crit-pct').value = settings.criticalPercent;
    $('lbl-crit-pct').textContent = `${settings.criticalPercent}%`;
    $('input-cooldown').value = settings.cooldownSteps;

    document.querySelectorAll('#chat-bar-mode .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === settings.chatBarMode);
    });

    $('chk-session-pill').checked = Boolean(settings.showSessionStartPill);
    $('chk-notify-agent').checked = Boolean(settings.notifyAgentOnCritical);

    // Handoff rule settings
    const hc = settings.handoff || {};
    $('chk-ho-users').checked = hc.includeUserMessages !== false;
    $('chk-ho-files').checked = hc.includeModifiedFiles !== false;
    $('chk-ho-cmds').checked = hc.includeCommands !== false;
    $('chk-ho-memo').checked = hc.includeMemoFile !== false;
    $('chk-ho-pointer').checked = hc.includeTranscriptPointer !== false;
    $('chk-ho-autoswitch').checked = hc.autoSwitchConversation !== false;
    $('input-ho-replies').value = hc.includeRecentReplies ?? 3;
    $('input-ho-reply-chars').value = hc.maxReplyChars ?? 2800;
    $('input-ho-inline-chars').value = hc.maxInlineChars ?? 11500;

    const uc = settings.updater || {};
    if (document.activeElement !== $('input-upd-repo')) {
      $('input-upd-repo').value = uc.repo || 'eeGinSmoke/antigravity-sidebar';
    }
    if (document.activeElement !== $('input-upd-mirror')) {
      $('input-upd-mirror').value = uc.mirrorPrefix || '';
    }
    if (data.updateInfo || data.version) {
      renderUpdateState(data.updateInfo, data.version);
    }

    const qc = settings.quota || {};
    if ($('input-quota-interval')) $('input-quota-interval').value = qc.refreshIntervalSec ?? 60;
    if ($('input-quota-agy-path') && document.activeElement !== $('input-quota-agy-path')) {
      $('input-quota-agy-path').value = qc.agyPath || '';
    }
    if ($('input-quota-codex-path') && document.activeElement !== $('input-quota-codex-path')) {
      $('input-quota-codex-path').value = qc.codexPath || '';
    }
    const qi = data.quotaInfo || currentQuotaInfo;
    if ($('set-quota-cli-pill')) {
      $('set-quota-cli-pill').textContent = qi?.hasAgy ? '已就绪' : '未检测到';
    }
    if ($('set-quota-path-hint')) {
      $('set-quota-path-hint').textContent = qi?.agyPath
        ? `当前检测到：${qi.agyPath}`
        : `未检测到 agy CLI，可点下方一键安装（将安装至 ${qi?.defaultInstallDir || 'agy/bin'}）或手动填路径`;
    }
    if ($('set-quota-proxy-hint')) {
      const pText = qi?.proxyUrl ? `${qi.proxySource || '自动'} (${qi.proxyUrl})` : '直连（未检测到代理）';
      $('set-quota-proxy-hint').textContent = `代理跟随：${pText}`;
    }
    const cqi = data.codexQuotaInfo || currentCodexQuotaInfo;
    if ($('set-codex-cli-pill')) {
      $('set-codex-cli-pill').textContent = cqi?.hasCodex ? '已就绪' : '未检测到';
    }
    if ($('set-codex-path-hint')) {
      $('set-codex-path-hint').textContent = cqi?.codexPath
        ? `当前检测到：${cqi.codexPath}`
        : '未检测到 codex CLI，可手动填路径或通过本地会话快照兜底展示';
    }
    if ($('quota-install-row')) {
      $('quota-install-row').classList.toggle('hidden', Boolean(qi?.hasAgy));
    }
    if ($('btn-install-agy')) {
      $('btn-install-agy').disabled = agyInstalling;
      $('btn-install-agy').textContent = agyInstalling
        ? '正在安装 agy CLI（跟随代理）…'
        : `⬇ 一键安装官方 agy CLI${qi?.defaultInstallDir ? ` (${qi.defaultInstallDir})` : ''}`;
    }

    if (!overviewLayoutDirty || force) {
      draftOverview = normalizeOverviewCfg(settings.overview);
      overviewLayoutDirty = false;
      syncOverviewLayoutControlsFromDraft();
    }
    renderOverviewLayoutPreview();

    // Render full model catalog
    const listEl = $('catalog-list');
    listEl.innerHTML = '';
    const uniqueCatalog = (catalog || []).filter((item) => !item.prefix.endsWith('-'));
    for (const item of uniqueCatalog) {
      const overrideVal = settings.modelOverrides?.[item.prefix];
      const effectiveVal = overrideVal || item.contextWindow;
      const row = document.createElement('div');
      row.className = 'catalog-row';
      const priceHint = item.pricing
        ? ` · $${item.pricing.input}/$${item.pricing.cacheRead}/$${item.pricing.output}`
        : '';
      row.innerHTML = `
        <div class="catalog-info">
          <div class="catalog-family">${escapeHtml(item.family)}</div>
          <div class="catalog-prefix">${escapeHtml(item.prefix)}* · ${overrideVal ? '已自定义' : '官方默认'}${escapeHtml(priceHint)}</div>
        </div>
        <div class="catalog-actions">
          <input type="number" min="16" max="4096" step="8" value="${Math.round(effectiveVal / 1000)}" data-prefix="${escapeHtml(item.prefix)}" />
          <span class="unit">K</span>
          <button class="btn ghost small" data-save-prefix="${escapeHtml(item.prefix)}">改</button>
        </div>
      `;
      listEl.appendChild(row);
    }

    listEl.querySelectorAll('[data-save-prefix]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const prefix = btn.getAttribute('data-save-prefix');
        const input = listEl.querySelector(`input[data-prefix="${prefix}"]`);
        const k = Number(input?.value);
        if (!Number.isFinite(k) || k < 16) return;
        const tokens =
          k === 1024 ? 1048576 : k === 512 ? 524288 : k === 256 ? 262144 : k === 128 ? 131072 : Math.round(k * 1000);
        persistSettings({ modelOverrides: { [prefix]: tokens } });
      });
    });
  }

  async function persistSettings(patch) {
    try {
      const res = await window.sidecar.fetch('/api/settings', {
        method: 'POST',
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw new Error(await res.text());
      settingsDirty = false;
      overviewLayoutDirty = false;
      lastEtag = '';
      showToast('已保存，监控面板、接力摘取与对话提示已更新');
      await poll(true);
      await loadHandoffPreview();
    } catch (err) {
      showToast(`保存失败: ${err.message}`);
    }
  }

  // Handoff tab & Overview quick-handoff events
  $('ho-title').addEventListener('input', () => {
    handoffTitleEdited = Boolean($('ho-title').value.trim());
  });

  let nextTaskTimer = null;
  function syncNextTaskInputs(sourceEl, targetEl) {
    if (targetEl && targetEl.value !== sourceEl.value) {
      targetEl.value = sourceEl.value;
    }
    clearTimeout(nextTaskTimer);
    nextTaskTimer = setTimeout(loadHandoffPreview, 400);
  }

  $('ho-next-task').addEventListener('input', () => {
    syncNextTaskInputs($('ho-next-task'), $('quick-next-task'));
  });

  $('quick-next-task').addEventListener('input', () => {
    syncNextTaskInputs($('quick-next-task'), $('ho-next-task'));
  });

  $('quick-next-task').addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
      ev.preventDefault();
      $('btn-quick-handoff').click();
    }
  });

  $('btn-refresh-handoff').addEventListener('click', async () => {
    await loadHandoffPreview();
    showToast('已重新扫描日志与备忘录');
  });

  $('btn-refresh-inspector').addEventListener('click', async () => {
    await loadHandoffPreview();
    showToast('已刷新当前会话摘取检视');
  });

  $('btn-copy-memo-prompt').addEventListener('click', async () => {
    if (!currentHandoff?.memoPrompt) await loadHandoffPreview();
    const ok = await copyText(currentHandoff?.memoPrompt || '');
    showToast(ok ? '已复制提示词，发给当前旧会话生成备忘录即可' : '复制失败');
  });

  $('btn-copy-handoff-prompt').addEventListener('click', async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const text = currentHandoff?.inlinePrompt || '';
    if (!text) return;
    const ok = await copyText(text);
    showToast(ok ? '已复制完整交接 Prompt' : '复制失败');
  });

  function jumpToLastHandoff() {
    if (lastLaunchedConvId && window.sidecar?.ui?.toggleConversation) {
      window.sidecar.ui.toggleConversation(lastLaunchedConvId);
    }
  }

  $('btn-jump-new-conv').addEventListener('click', jumpToLastHandoff);
  $('btn-quick-jump').addEventListener('click', jumpToLastHandoff);

  async function executeHandoffLaunch({ btn, idleLabel, title, model, nextTask, isQuick }) {
    const convId = window.sidecar?.conversationId || '';
    if (!convId) {
      showToast('未检测到当前会话 ID');
      return;
    }
    btn.disabled = true;
    btn.textContent = isQuick ? '正在接力...' : '正在打包交接并创建新会话...';
    try {
      const res = await window.sidecar.fetch('/api/handoff/start', {
        method: 'POST',
        body: JSON.stringify({
          conversationId: convId,
          title,
          model,
          nextTask,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        throw new Error(json.error || '创建新会话失败');
      }

      lastLaunchedConvId = json.newConversationId || '';
      $('ho-result').classList.remove('hidden');
      $('ho-result-title').textContent = `✅ 已创建：${json.title || '接力会话'}（~${formatTokens(json.estimatedPromptTokens)} tokens）`;
      $('ho-result-meta').textContent = `模型：${json.model} · 会话 ID：${lastLaunchedConvId}`;
      if (isQuick) {
        $('quick-result-text').textContent = `✅ ${json.title || '已创建'}（~${formatTokens(json.estimatedPromptTokens)}）`;
        $('quick-handoff-result').classList.remove('hidden');
      }
      showToast('接力新会话已启动！');

      if (json.autoSwitch && lastLaunchedConvId && window.sidecar?.ui?.toggleConversation) {
        window.sidecar.ui.toggleConversation(lastLaunchedConvId);
      }
    } catch (err) {
      showToast(`接力失败: ${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = idleLabel;
    }
  }

  $('btn-quick-handoff').addEventListener('click', () => {
    executeHandoffLaunch({
      btn: $('btn-quick-handoff'),
      idleLabel: '🚀 一键接力',
      title: handoffTitleEdited ? $('ho-title').value.trim() : '',
      model: $('ho-model').value || '',
      nextTask: $('quick-next-task').value.trim(),
      isQuick: true,
    });
  });

  $('btn-launch-handoff').addEventListener('click', () => {
    executeHandoffLaunch({
      btn: $('btn-launch-handoff'),
      idleLabel: '🚀 开启接力新会话',
      title: $('ho-title').value.trim(),
      model: $('ho-model').value,
      nextTask: $('ho-next-task').value.trim(),
      isQuick: false,
    });
  });

  // Bind Settings Controls
  document.querySelectorAll('#model-presets .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const tokens = Number(chip.dataset.tokens);
      const key = currentData?.report?.model?.overrideKey || currentData?.report?.model?.modelId;
      if (!key) return;
      persistSettings({ modelOverrides: { [key]: tokens } });
    });
  });

  $('btn-save-model-k').addEventListener('click', () => {
    const k = Number($('input-model-k').value);
    const key = currentData?.report?.model?.overrideKey || currentData?.report?.model?.modelId;
    if (!key || !Number.isFinite(k) || k < 16) {
      showToast('请输入不小于 16 的数值');
      return;
    }
    const tokens =
      k === 1024 ? 1048576 : k === 512 ? 524288 : k === 256 ? 262144 : k === 128 ? 131072 : Math.round(k * 1000);
    persistSettings({ modelOverrides: { [key]: tokens } });
  });

  $('btn-reset-active-model').addEventListener('click', async () => {
    const key = currentData?.report?.model?.overrideKey || currentData?.report?.model?.modelId;
    if (!key) return;
    try {
      const res = await window.sidecar.fetch('/api/reset-settings', {
        method: 'POST',
        body: JSON.stringify({ modelKey: key }),
      });
      if (!res.ok) throw new Error(await res.text());
      settingsDirty = false;
      overviewLayoutDirty = false;
      lastEtag = '';
      showToast('已恢复官方默认上限');
      await poll(true);
    } catch (err) {
      showToast(`重置失败: ${err.message}`);
    }
  });

  const OV_MODULE_BINDINGS = [
    { key: 'hero', flag: 'showHero', chkId: 'chk-ov-hero', label: '仪表盘', estH: 138 },
    { key: 'compact', flag: 'showCompact', chkId: 'chk-ov-compact', label: '压缩与接力', estH: 94 },
    { key: 'quota', flag: 'showQuota', chkId: 'chk-ov-quota', label: '剩余额度', estH: 74 },
    { key: 'metrics', flag: 'showMetrics', chkId: 'chk-ov-metrics', label: '指标格', estH: 58 },
    { key: 'speed', flag: 'showSpeed', chkId: 'chk-ov-speed', label: '输出速率', estH: 52 },
    { key: 'chart', flag: 'showChart', chkId: 'chk-ov-chart', label: '趋势图表', estH: 118 },
  ];

  const OV_METRIC_BINDINGS = [
    { flag: 'metricCache', chkId: 'chk-ov-m-cache', label: 'Cache 命中' },
    { flag: 'metricDelta', chkId: 'chk-ov-m-delta', label: '单步增量' },
    { flag: 'metricEta', chkId: 'chk-ov-m-eta', label: '距压缩水位' },
    { flag: 'metricCost', chkId: 'chk-ov-m-cost', label: '费用消耗' },
  ];

  function countDraftEnabledMetrics() {
    if (!draftOverview.showMetrics) return 0;
    return OV_METRIC_BINDINGS.reduce((acc, m) => acc + (draftOverview[m.flag] ? 1 : 0), 0);
  }

  function estimateOverviewHeight(ov) {
    const metricCount = ov.showMetrics
      ? OV_METRIC_BINDINGS.reduce((acc, m) => acc + (ov[m.flag] ? 1 : 0), 0)
      : 0;
    let total = 14;
    let visibleBlocks = 0;
    for (const k of ov.order) {
      const mod = OV_MODULE_BINDINGS.find((m) => m.key === k);
      if (!mod || !ov[mod.flag]) continue;
      if (k === 'metrics') {
        if (metricCount === 0) continue;
        total += metricCount === 4 ? 108 : 58;
      } else {
        total += mod.estH;
      }
      visibleBlocks++;
    }
    if (visibleBlocks > 1) total += (visibleBlocks - 1) * 5;
    return { total, visibleBlocks, metricCount };
  }

  function syncOverviewLayoutControlsFromDraft() {
    for (const mod of OV_MODULE_BINDINGS) {
      const el = $(mod.chkId);
      if (el) el.checked = Boolean(draftOverview[mod.flag]);
    }
    const metricsOn = Boolean(draftOverview.showMetrics);
    for (const m of OV_METRIC_BINDINGS) {
      const el = $(m.chkId);
      if (el) {
        el.checked = Boolean(draftOverview[m.flag]);
        el.disabled = !metricsOn;
        el.closest('.ov-check-pill')?.classList.toggle('is-disabled', !metricsOn);
      }
    }
    const isCompactPreset =
      draftOverview.showHero &&
      draftOverview.showCompact &&
      draftOverview.showQuota &&
      draftOverview.showMetrics &&
      draftOverview.metricCache &&
      draftOverview.metricDelta &&
      !draftOverview.metricEta &&
      draftOverview.metricCost &&
      draftOverview.showSpeed &&
      draftOverview.showChart;
    const isAllPreset =
      draftOverview.showHero &&
      draftOverview.showCompact &&
      draftOverview.showQuota &&
      draftOverview.showMetrics &&
      draftOverview.metricCache &&
      draftOverview.metricDelta &&
      draftOverview.metricEta &&
      draftOverview.metricCost &&
      draftOverview.showSpeed &&
      draftOverview.showChart;
    const isMinimalPreset =
      draftOverview.showHero &&
      draftOverview.showCompact &&
      draftOverview.showQuota &&
      !draftOverview.showMetrics &&
      !draftOverview.showSpeed &&
      !draftOverview.showChart;
    document.querySelectorAll('#ov-layout-presets .chip').forEach((c) => {
      const p = c.dataset.ovPreset;
      c.classList.toggle(
        'active',
        (p === 'compact' && isCompactPreset) ||
          (p === 'all' && isAllPreset) ||
          (p === 'minimal' && isMinimalPreset),
      );
    });
  }

  function buildPreviewSnippetHtml(key) {
    const rep = currentData?.report;
    const qi = currentQuotaInfo || currentData?.quotaInfo;
    if (key === 'hero') {
      const pct = rep?.hasData ? `${rep.modelPercent.toFixed(1)}%` : '50.3%';
      const ratio = rep?.hasData
        ? `${formatTokens(rep.usedTokens)}/${formatWindowBadge(rep.modelLimit)}`
        : '264K/512K';
      return `<div class="ov-pv-mini-bars"><span class="ov-pv-pill">占用 ${escapeHtml(pct)}</span><span class="ov-pv-pill">${escapeHtml(ratio)}</span></div>`;
    }
    if (key === 'compact') {
      return `<div class="ov-pv-mini-bars"><span class="ov-pv-pill">🚀 一键接力</span><span class="ov-pv-pill">/compact</span></div>`;
    }
    if (key === 'quota') {
      const g = qi?.groups?.[0];
      const five = g?.fiveHour;
      const wk = g?.weekly;
      const t5 = five ? (five.disabled ? '5h 锁定' : `5h ${formatBucketPct(five.remainingPct)}`) : '5h 86%';
      const tw = wk ? `周 ${formatBucketPct(wk.remainingPct)}` : '周 48%';
      return `<div class="ov-pv-mini-bars"><span class="ov-pv-pill">${escapeHtml(t5)}</span><span class="ov-pv-pill">${escapeHtml(tw)}</span></div>`;
    }
    if (key === 'metrics') {
      const pills = [];
      if (draftOverview.metricCache) {
        pills.push(`命中 ${rep?.hasData ? `${Math.round(rep.cacheHitRate)}%` : '99%'}`);
      }
      if (draftOverview.metricDelta) {
        const d = rep?.latest ? `${rep.latest.delta >= 0 ? '+' : ''}${formatTokens(rep.latest.delta)}` : '+775';
        pills.push(`增量 ${d}`);
      }
      if (draftOverview.metricEta) {
        const eta =
          rep?.estCallsToCritical === 0
            ? '已达'
            : typeof rep?.estCallsToCritical === 'number'
              ? `~${rep.estCallsToCritical}次`
              : '~43次';
        pills.push(`水位 ${eta}`);
      }
      if (draftOverview.metricCost) {
        pills.push(rep?.hasData ? formatUsd(rep.totalCostUsd) : '$2.10');
      }
      if (pills.length === 0) {
        return `<div class="ov-pv-snippet">未勾选任何指标细项</div>`;
      }
      return `<div class="ov-pv-mini-bars">${pills
        .map((p) => `<span class="ov-pv-pill">${escapeHtml(p)}</span>`)
        .join('')}</div>`;
    }
    if (key === 'speed') {
      const sp = rep?.speed?.hasSpeed ? `${rep.speed.avgTps} t/s` : '207 t/s';
      return `<div class="ov-pv-snippet">输出速率 ${escapeHtml(sp)}</div>`;
    }
    if (key === 'chart') {
      const cnt = rep?.callCount ?? 0;
      return `<div class="ov-pv-mini-bars"><span class="ov-pv-pill">📈 上下文 / 费用曲线 (${cnt}次)</span></div>`;
    }
    return '';
  }

  function swapDraftOverviewOrder(keyA, keyB) {
    if (!keyA || !keyB || keyA === keyB) return false;
    const idxA = draftOverview.order.indexOf(keyA);
    const idxB = draftOverview.order.indexOf(keyB);
    if (idxA < 0 || idxB < 0) return false;
    const next = [...draftOverview.order];
    [next[idxA], next[idxB]] = [next[idxB], next[idxA]];
    draftOverview.order = next;
    overviewLayoutDirty = true;
    settingsDirty = true;
    return true;
  }

  function renderOverviewLayoutPreview() {
    const shell = $('ov-layout-preview');
    const metaEl = $('ov-preview-meta');
    if (!shell) return;

    const visibleKeys = draftOverview.order.filter((k) => {
      const mod = OV_MODULE_BINDINGS.find((m) => m.key === k);
      if (!mod || !draftOverview[mod.flag]) return false;
      if (k === 'metrics' && countDraftEnabledMetrics() === 0) return false;
      return true;
    });

    const est = estimateOverviewHeight(draftOverview);
    if (metaEl) {
      metaEl.classList.toggle('warn', est.total > 760);
      const scrollNote = est.total <= 760 ? '一屏免滚' : '偏高可能微滚';
      const dirtyTag = overviewLayoutDirty ? ' · 未保存' : '';
      metaEl.textContent = `${visibleKeys.length} 项 · 预估 ~${est.total}px (${scrollNote})${dirtyTag}`;
    }

    if (visibleKeys.length === 0) {
      shell.innerHTML = `<div class="ov-pv-empty">当前未勾选任何展示模块，请至少勾选一项。</div>`;
      return;
    }

    shell.innerHTML = visibleKeys
      .map((k, idx) => {
        const mod = OV_MODULE_BINDINGS.find((m) => m.key === k);
        const isFirst = idx === 0;
        const isLast = idx === visibleKeys.length - 1;
        return `
          <div class="ov-pv-item" data-preview-key="${escapeHtml(k)}">
            <span class="ov-pv-grip" title="按住上下拖动调整位置">⋮⋮</span>
            <div class="ov-pv-body">
              <div class="ov-pv-top">
                <span class="ov-pv-label">${escapeHtml(mod?.label || k)}</span>
              </div>
              ${buildPreviewSnippetHtml(k)}
            </div>
            <div class="ov-pv-actions">
              <button type="button" class="ov-pv-move" data-move-key="${escapeHtml(k)}" data-move-dir="-1" title="上移" ${isFirst ? 'disabled' : ''}>↑</button>
              <button type="button" class="ov-pv-move" data-move-key="${escapeHtml(k)}" data-move-dir="1" title="下移" ${isLast ? 'disabled' : ''}>↓</button>
            </div>
          </div>
        `;
      })
      .join('');

    shell.querySelectorAll('.ov-pv-move').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const key = btn.getAttribute('data-move-key');
        const dir = Number(btn.getAttribute('data-move-dir'));
        const visIdx = visibleKeys.indexOf(key);
        const targetKey = visibleKeys[visIdx + dir];
        if (swapDraftOverviewOrder(key, targetKey)) {
          renderOverviewLayoutPreview();
        }
      });
    });

    // Pointer-based drag-and-drop reordering inside preview shell
    shell.querySelectorAll('.ov-pv-item').forEach((itemEl) => {
      itemEl.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0 || ev.target.closest('.ov-pv-move')) return;
        const dragKey = itemEl.getAttribute('data-preview-key');
        if (!dragKey) return;
        let active = false;
        const startY = ev.clientY;
        try {
          itemEl.setPointerCapture(ev.pointerId);
        } catch {}

        const onMove = (moveEv) => {
          if (!active) {
            if (Math.abs(moveEv.clientY - startY) < 4) return;
            active = true;
            itemEl.classList.add('is-dragging');
          }
          const siblings = [...shell.querySelectorAll('.ov-pv-item')];
          for (const sib of siblings) {
            const sibKey = sib.getAttribute('data-preview-key');
            if (!sibKey || sibKey === dragKey) continue;
            const rect = sib.getBoundingClientRect();
            const midY = rect.top + rect.height / 2;
            const curIdx = draftOverview.order.indexOf(dragKey);
            const sibIdx = draftOverview.order.indexOf(sibKey);
            const movingUpPast = curIdx > sibIdx && moveEv.clientY < midY;
            const movingDownPast = curIdx < sibIdx && moveEv.clientY > midY;
            if (movingUpPast || movingDownPast) {
              swapDraftOverviewOrder(dragKey, sibKey);
              // Reorder DOM nodes in place to preserve pointer capture during drag
              if (movingUpPast) {
                shell.insertBefore(itemEl, sib);
              } else {
                shell.insertBefore(sib, itemEl);
              }
              break;
            }
          }
        };

        const onEnd = () => {
          itemEl.removeEventListener('pointermove', onMove);
          itemEl.removeEventListener('pointerup', onEnd);
          itemEl.removeEventListener('pointercancel', onEnd);
          if (active) {
            itemEl.classList.remove('is-dragging');
            renderOverviewLayoutPreview();
          }
        };

        itemEl.addEventListener('pointermove', onMove);
        itemEl.addEventListener('pointerup', onEnd);
        itemEl.addEventListener('pointercancel', onEnd);
      });
    });
  }

  for (const mod of OV_MODULE_BINDINGS) {
    $(mod.chkId)?.addEventListener('change', (ev) => {
      draftOverview[mod.flag] = Boolean(ev.target.checked);
      overviewLayoutDirty = true;
      settingsDirty = true;
      syncOverviewLayoutControlsFromDraft();
      renderOverviewLayoutPreview();
    });
  }

  for (const m of OV_METRIC_BINDINGS) {
    $(m.chkId)?.addEventListener('change', (ev) => {
      draftOverview[m.flag] = Boolean(ev.target.checked);
      overviewLayoutDirty = true;
      settingsDirty = true;
      syncOverviewLayoutControlsFromDraft();
      renderOverviewLayoutPreview();
    });
  }

  document.querySelectorAll('#ov-layout-presets .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const p = chip.dataset.ovPreset;
      if (p === 'compact') {
        draftOverview = { ...draftOverview, ...DEFAULT_OVERVIEW_CFG, order: [...draftOverview.order] };
      } else if (p === 'all') {
        draftOverview = {
          ...draftOverview,
          showHero: true,
          showCompact: true,
          showQuota: true,
          showMetrics: true,
          metricCache: true,
          metricDelta: true,
          metricEta: true,
          metricCost: true,
          showSpeed: true,
          showChart: true,
        };
      } else if (p === 'minimal') {
        draftOverview = {
          ...draftOverview,
          showHero: true,
          showCompact: true,
          showQuota: true,
          showMetrics: false,
          showSpeed: false,
          showChart: false,
        };
      }
      overviewLayoutDirty = true;
      settingsDirty = true;
      syncOverviewLayoutControlsFromDraft();
      renderOverviewLayoutPreview();
    });
  });

  $('btn-reset-overview-layout')?.addEventListener('click', () => {
    draftOverview = { ...DEFAULT_OVERVIEW_CFG, order: [...DEFAULT_OV_ORDER] };
    overviewLayoutDirty = true;
    settingsDirty = true;
    syncOverviewLayoutControlsFromDraft();
    renderOverviewLayoutPreview();
    persistSettings({
      overview: draftOverview,
      quota: { enabled: draftOverview.showQuota },
    });
  });

  $('btn-save-overview-layout')?.addEventListener('click', () => {
    persistSettings({
      overview: draftOverview,
      quota: { enabled: draftOverview.showQuota },
    });
  });

  async function installAgyFromUi(btn) {
    if (agyInstalling) return;
    agyInstalling = true;
    const prevText = btn?.textContent || '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = '正在安装 agy CLI（跟随代理）…';
    }
    if ($('btn-install-agy') && $('btn-install-agy') !== btn) {
      $('btn-install-agy').disabled = true;
    }
    showToast('正在通过当前代理下载安装官方 agy CLI…');
    try {
      const res = await window.sidecar.fetch('/api/quota/install-agy', {
        method: 'POST',
        body: JSON.stringify({
          targetDir: currentQuotaInfo?.defaultInstallDir || '',
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      agyInstalling = false;
      currentQuotaInfo = json.quotaInfo || currentQuotaInfo;
      lastEtag = '';
      await poll(true);
      if (json.quotaInfo?.error) {
        showToast(`已装至 ${json.agyPath}；${json.quotaInfo.error}`);
      } else {
        showToast(`agy CLI 已装好 (${json.agyPath}) 并同步额度！`);
      }
    } catch (err) {
      agyInstalling = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = prevText || '⬇ 一键安装官方 agy CLI';
      }
      if ($('btn-install-agy')) {
        $('btn-install-agy').disabled = false;
      }
      showToast(`安装失败: ${err.message}`);
    }
  }

  $('btn-install-agy')?.addEventListener('click', () => installAgyFromUi($('btn-install-agy')));

  const dirtyIds = [
    'chk-working-cap',
    'input-cap-k',
    'input-cooldown',
    'chk-session-pill',
    'chk-notify-agent',
    'input-quota-interval',
    'input-quota-agy-path',
    'input-quota-codex-path',
    'chk-ho-users',
    'chk-ho-files',
    'chk-ho-cmds',
    'chk-ho-memo',
    'chk-ho-pointer',
    'chk-ho-autoswitch',
    'input-ho-replies',
    'input-ho-reply-chars',
    'input-ho-inline-chars',
  ];
  dirtyIds.forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('change', () => {
      settingsDirty = true;
      if (id === 'chk-working-cap') {
        $('working-cap-controls').classList.toggle('hidden', !el.checked);
      }
    });
    el.addEventListener('input', () => {
      settingsDirty = true;
    });
  });

  document.querySelectorAll('#cap-presets .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      settingsDirty = true;
      const val = Number(chip.dataset.cap);
      $('input-cap-k').value = Math.round(val / 1000);
      document
        .querySelectorAll('#cap-presets .chip')
        .forEach((c) => c.classList.toggle('active', c === chip));
    });
  });

  $('rng-warn-pct').addEventListener('input', () => {
    settingsDirty = true;
    const w = Number($('rng-warn-pct').value);
    $('lbl-warn-pct').textContent = `${w}%`;
    if (Number($('rng-crit-pct').value) <= w) {
      const nextC = Math.min(98, w + 5);
      $('rng-crit-pct').value = nextC;
      $('lbl-crit-pct').textContent = `${nextC}%`;
    }
  });

  $('rng-crit-pct').addEventListener('input', () => {
    settingsDirty = true;
    const c = Number($('rng-crit-pct').value);
    $('lbl-crit-pct').textContent = `${c}%`;
    if (Number($('rng-warn-pct').value) >= c) {
      const nextW = Math.max(10, c - 5);
      $('rng-warn-pct').value = nextW;
      $('lbl-warn-pct').textContent = `${nextW}%`;
    }
  });

  document.querySelectorAll('#chat-bar-mode .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      settingsDirty = true;
      document
        .querySelectorAll('#chat-bar-mode .seg-btn')
        .forEach((b) => b.classList.toggle('active', b === btn));
    });
  });

  $('btn-save-settings').addEventListener('click', () => {
    const activeModeBtn = document.querySelector('#chat-bar-mode .seg-btn.active');
    const capK = Number($('input-cap-k').value) || 200;
    persistSettings({
      workingCapEnabled: $('chk-working-cap').checked,
      workingCapTokens: Math.round(capK * 1000),
      warnPercent: Number($('rng-warn-pct').value),
      criticalPercent: Number($('rng-crit-pct').value),
      cooldownSteps: Number($('input-cooldown').value),
      chatBarMode: activeModeBtn ? activeModeBtn.dataset.mode : 'every-turn',
      showSessionStartPill: $('chk-session-pill').checked,
      notifyAgentOnCritical: $('chk-notify-agent').checked,
      quota: {
        enabled: draftOverview.showQuota,
        codexEnabled: true,
        refreshIntervalSec: Number($('input-quota-interval')?.value) || 60,
        agyPath: $('input-quota-agy-path')?.value?.trim() || '',
        codexPath: $('input-quota-codex-path')?.value?.trim() || '',
      },
      overview: draftOverview,
      handoff: {
        includeUserMessages: $('chk-ho-users').checked,
        includeModifiedFiles: $('chk-ho-files').checked,
        includeCommands: $('chk-ho-cmds').checked,
        includeArtifacts: $('chk-ho-memo').checked,
        includeMemoFile: $('chk-ho-memo').checked,
        includeTranscriptPointer: $('chk-ho-pointer').checked,
        autoSwitchConversation: $('chk-ho-autoswitch').checked,
        includeRecentReplies: Number($('input-ho-replies').value),
        maxReplyChars: Number($('input-ho-reply-chars').value),
        maxInlineChars: Number($('input-ho-inline-chars').value),
      },
    });
  });

  // =========================================================================
  // Codex Tab: Sessions & Full Conversation Reader
  // =========================================================================

  function formatCodexStatus(status) {
    const s = String(status || 'unknown').toLowerCase();
    if (s === 'running') return { label: '运行中', cls: 'running' };
    if (s === 'completed') return { label: '已完成', cls: 'completed' };
    if (s === 'failed') return { label: '失败', cls: 'failed' };
    if (s === 'cancelled') return { label: '已取消', cls: 'cancelled' };
    return { label: s || '未知', cls: 'unknown' };
  }

  function formatShortDateTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) {
      return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function isSafeLinkHref(url) {
    const u = String(url || '').trim();
    if (!u) return false;
    if (/^(https?:|file:|mailto:)/i.test(u)) return true;
    if (u.startsWith('#') || u.startsWith('/') || u.startsWith('./') || u.startsWith('../')) {
      return !/^javascript:|^data:|^vbscript:/i.test(u);
    }
    return false;
  }

  function formatInlineStyles(escapedText) {
    let s = escapedText;
    s = s.replace(/\*\*\*([^*\n]+?)\*\*\*/g, '<strong><em>$1</em></strong>');
    s = s.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[\s(（\[「【])__([^_\n]+?)__(?=$|[\s.,!?;:，。！？；：)）\]」】])/g, '$1<strong>$2</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~\n]+?)~~/g, '<del>$1</del>');
    return s;
  }

  function renderInlineMd(rawLine) {
    const tokens = [];
    const stash = (html) => {
      const idx = tokens.length;
      tokens.push(html);
      return `\u0000T${idx}\u0000`;
    };

    // 1. Protect inline code spans first
    let work = String(rawLine ?? '').replace(/`([^`\n]+)`/g, (_m, code) =>
      stash(`<code>${escapeHtml(code)}</code>`),
    );

    // 2. Protect markdown links [label](url)
    work = work.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (full, label, href) => {
      if (!isSafeLinkHref(href)) return full;
      const safeLabel = formatInlineStyles(escapeHtml(label));
      const safeHref = escapeHtml(href);
      return stash(
        `<a class="md-link" href="${safeHref}" target="_blank" rel="noopener noreferrer" title="${safeHref}">${safeLabel}</a>`,
      );
    });

    // 3. Escape remaining text and format bold/italic/strike
    let out = formatInlineStyles(escapeHtml(work));

    // 4. Restore stashed inline tokens
    out = out.replace(/\u0000T(\d+)\u0000/g, (_m, idx) => tokens[Number(idx)] || '');
    return out;
  }

  function splitFencedCodeBlocks(rawText) {
    const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
    const parts = [];
    let mdLines = [];
    let inFence = false;
    let fenceLang = '';
    let codeLines = [];

    const flushMd = () => {
      if (mdLines.length > 0) {
        parts.push({ type: 'md', content: mdLines.join('\n') });
        mdLines = [];
      }
    };

    for (const line of lines) {
      const openMatch = !inFence ? /^\s*```([a-zA-Z0-9_+#.-]*)\s*$/.exec(line) : null;
      if (openMatch) {
        flushMd();
        inFence = true;
        fenceLang = openMatch[1] || '';
        codeLines = [];
        continue;
      }
      if (inFence && /^\s*```\s*$/.test(line)) {
        parts.push({ type: 'code', lang: fenceLang, content: codeLines.join('\n') });
        inFence = false;
        fenceLang = '';
        codeLines = [];
        continue;
      }
      if (inFence) {
        codeLines.push(line);
      } else {
        mdLines.push(line);
      }
    }

    if (inFence) {
      parts.push({ type: 'code', lang: fenceLang, content: codeLines.join('\n') });
    } else {
      flushMd();
    }
    return parts;
  }

  function parseTableRow(line) {
    let trimmed = String(line || '').trim();
    if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
    if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
    return trimmed.split('|').map((cell) => cell.trim());
  }

  function isTableSeparatorLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed.includes('|') && !/^:?-{3,}:?$/.test(trimmed)) return false;
    const cells = parseTableRow(trimmed);
    return cells.length >= 1 && cells.every((c) => /^:?-{2,}:?$/.test(c));
  }

  function renderMarkdown(rawText) {
    const text = String(rawText || '').replace(/\r\n/g, '\n');
    if (!text.trim()) return '';

    const parts = splitFencedCodeBlocks(text);
    const htmlChunks = [];

    for (const part of parts) {
      if (part.type === 'code') {
        const langBadge = part.lang
          ? `<div class="md-code-head"><span>${escapeHtml(part.lang)}</span></div>`
          : '';
        htmlChunks.push(
          `<div class="md-code-block">${langBadge}<pre><code>${escapeHtml(part.content)}</code></pre></div>`,
        );
        continue;
      }

      const lines = part.content.split('\n');
      let listMode = null; // 'ul' | 'ol'
      let paraBuf = [];
      let quoteBuf = [];

      const flushPara = () => {
        if (paraBuf.length === 0) return;
        const body = paraBuf.map((l) => renderInlineMd(l)).join('<br/>');
        htmlChunks.push(`<p>${body}</p>`);
        paraBuf = [];
      };

      const flushQuote = () => {
        if (quoteBuf.length === 0) return;
        const body = quoteBuf
          .map((l) => (l.trim() ? renderInlineMd(l) : ''))
          .join('<br/>');
        htmlChunks.push(`<blockquote>${body}</blockquote>`);
        quoteBuf = [];
      };

      const closeList = () => {
        if (!listMode) return;
        htmlChunks.push(`</${listMode}>`);
        listMode = null;
      };

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();

        if (!trimmed) {
          flushPara();
          flushQuote();
          closeList();
          continue;
        }

        // GFM Table
        if (
          line.includes('|') &&
          i + 1 < lines.length &&
          isTableSeparatorLine(lines[i + 1])
        ) {
          flushPara();
          flushQuote();
          closeList();
          const headers = parseTableRow(line);
          const aligns = parseTableRow(lines[i + 1]).map((cell) => {
            if (cell.startsWith(':') && cell.endsWith(':')) return 'center';
            if (cell.endsWith(':')) return 'right';
            return 'left';
          });
          i += 1;
          const bodyRows = [];
          while (i + 1 < lines.length && lines[i + 1].trim() && lines[i + 1].includes('|')) {
            i += 1;
            bodyRows.push(parseTableRow(lines[i]));
          }
          const thHtml = headers
            .map(
              (h, idx) =>
                `<th style="text-align:${aligns[idx] || 'left'}">${renderInlineMd(h)}</th>`,
            )
            .join('');
          const tbHtml = bodyRows
            .map((row) => {
              const tds = headers
                .map(
                  (_h, idx) =>
                    `<td style="text-align:${aligns[idx] || 'left'}">${renderInlineMd(row[idx] ?? '')}</td>`,
                )
                .join('');
              return `<tr>${tds}</tr>`;
            })
            .join('');
          htmlChunks.push(
            `<div class="md-table-wrap"><table><thead><tr>${thHtml}</tr></thead>${
              tbHtml ? `<tbody>${tbHtml}</tbody>` : ''
            }</table></div>`,
          );
          continue;
        }

        // Horizontal rule
        if (/^(?:---+|\*\*\*+|___+)\s*$/.test(trimmed)) {
          flushPara();
          flushQuote();
          closeList();
          htmlChunks.push('<hr class="md-hr"/>');
          continue;
        }

        // Blockquote
        const quoteMatch = /^>\s?(.*)$/.exec(trimmed);
        if (quoteMatch) {
          flushPara();
          closeList();
          quoteBuf.push(quoteMatch[1]);
          continue;
        }
        flushQuote();

        // Heading
        const hMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
        if (hMatch) {
          flushPara();
          closeList();
          const lvl = Math.min(6, hMatch[1].length);
          htmlChunks.push(`<h${lvl}>${renderInlineMd(hMatch[2])}</h${lvl}>`);
          continue;
        }

        // Task list item
        const taskMatch = /^\s*[-*•]\s+\[([ xX])\]\s+(.+)$/.exec(line);
        if (taskMatch) {
          flushPara();
          if (listMode !== 'ul') {
            closeList();
            listMode = 'ul';
            htmlChunks.push('<ul class="md-task-list">');
          }
          const checked = taskMatch[1].toLowerCase() === 'x';
          htmlChunks.push(
            `<li class="md-task-item"><span class="md-task-box ${checked ? 'checked' : ''}">${
              checked ? '✓' : ''
            }</span><span>${renderInlineMd(taskMatch[2])}</span></li>`,
          );
          continue;
        }

        // Unordered list
        const ulMatch = /^\s*[-*•]\s+(.+)$/.exec(line);
        if (ulMatch) {
          flushPara();
          if (listMode !== 'ul') {
            closeList();
            listMode = 'ul';
            htmlChunks.push('<ul>');
          }
          htmlChunks.push(`<li>${renderInlineMd(ulMatch[1])}</li>`);
          continue;
        }

        // Ordered list
        const olMatch = /^\s*\d+\.\s+(.+)$/.exec(line);
        if (olMatch) {
          flushPara();
          if (listMode !== 'ol') {
            closeList();
            listMode = 'ol';
            htmlChunks.push('<ol>');
          }
          htmlChunks.push(`<li>${renderInlineMd(olMatch[1])}</li>`);
          continue;
        }

        closeList();
        paraBuf.push(line);
      }

      flushPara();
      flushQuote();
      closeList();
    }

    return htmlChunks.join('');
  }

  function renderCodexTabBadge(codexSummary) {
    const badge = $('tab-codex-badge');
    if (!badge) return;
    if (!codexSummary || !codexSummary.hasCodex || !codexSummary.sessionCount) {
      badge.classList.add('hidden');
      badge.classList.remove('running');
      badge.textContent = '0';
      return;
    }
    badge.textContent = String(codexSummary.sessionCount);
    badge.classList.remove('hidden');
    badge.classList.toggle('running', Boolean(codexSummary.runningCount > 0));
  }

  function renderCodexSessionList(data) {
    const emptyEl = $('codex-empty');
    const bodyEl = $('codex-body');
    const listEl = $('codex-session-list');
    const toggleBtn = $('btn-toggle-codex-list');
    const sessions = Array.isArray(data?.sessions) ? data.sessions : [];

    if (!data?.hasCodex || sessions.length === 0) {
      emptyEl.classList.remove('hidden');
      bodyEl.classList.add('hidden');
      $('codex-detail-card').classList.add('hidden');
      currentCodexDetail = null;
      selectedCodexId = '';
      codexDetailEtag = '';
      return;
    }

    emptyEl.classList.add('hidden');
    bodyEl.classList.remove('hidden');

    const totals = data.totals || {};
    const metaParts = [`${sessions.length} 个会话`, `${totals.totalTurns || 0} 轮指令`];
    if (totals.runningCount > 0) metaParts.push(`${totals.runningCount} 运行中`);
    $('codex-summary-meta').textContent = metaParts.join(' · ');

    // Keep valid selection or default to most recent session
    if (!selectedCodexId || !sessions.some((s) => s.id === selectedCodexId)) {
      selectedCodexId = sessions[0].id;
      codexDetailEtag = '';
    }

    if (sessions.length > 1) {
      toggleBtn.classList.remove('hidden');
      toggleBtn.textContent = codexListCollapsed ? `展开列表 (${sessions.length})` : '收起列表';
    } else {
      toggleBtn.classList.add('hidden');
      codexListCollapsed = false;
    }

    listEl.classList.toggle('hidden', codexListCollapsed && sessions.length > 1);

    listEl.innerHTML = sessions
      .map((s) => {
        const st = formatCodexStatus(s.status);
        const active = s.id === selectedCodexId;
        const footParts = [];
        if (s.cwdName) footParts.push(`📁 ${escapeHtml(s.cwdName)}`);
        footParts.push(`${s.turns || 1} 轮`);
        if (s.stats?.commands) footParts.push(`⚙ ${s.stats.commands} 命令`);
        if (s.stats?.fileChanges) footParts.push(`✎ ${s.stats.fileChanges} 改动`);
        if (s.tokenUsage?.totalTokens) footParts.push(`${formatTokens(s.tokenUsage.totalTokens)} tok`);

        return `
          <button type="button" class="codex-session-item ${active ? 'active' : ''}" data-codex-id="${escapeHtml(s.id)}">
            <div class="codex-item-top">
              <div class="codex-item-badges">
                <span class="codex-status-pill ${st.cls}">${st.label}</span>
                ${s.model ? `<span class="codex-model-pill">${escapeHtml(s.model)}</span>` : ''}
                <span class="card-sub">#${escapeHtml(s.shortId)}</span>
              </div>
              <span class="codex-item-time">${escapeHtml(formatShortDateTime(s.updatedAt || s.createdAt))}</span>
            </div>
            <div class="codex-item-prompt">${escapeHtml(s.firstPromptPreview || '（无指令预览）')}</div>
            <div class="codex-item-foot">${footParts.map((p) => `<span>${p}</span>`).join('')}</div>
          </button>
        `;
      })
      .join('');

    listEl.querySelectorAll('.codex-session-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-codex-id');
        if (!id || id === selectedCodexId) return;
        selectedCodexId = id;
        codexDetailEtag = '';
        renderCodexSessionList(currentCodexList);
        loadCodexDetail(selectedCodexId, true);
      });
    });
  }

  function groupTimelineEntries(timeline, filterMode) {
    const blocks = [];
    let toolBuf = [];

    const flushTools = () => {
      if (toolBuf.length === 0) return;
      blocks.push({ type: 'tools', items: toolBuf });
      toolBuf = [];
    };

    for (const item of timeline || []) {
      if (item.kind === 'tool') {
        if (filterMode === 'qa') continue;
        toolBuf.push(item);
        continue;
      }
      if (item.kind === 'message') {
        if (filterMode === 'qa' && item.role === 'assistant' && item.phase === 'commentary') {
          continue;
        }
        flushTools();
        blocks.push({ type: 'message', item });
      }
    }
    flushTools();
    return blocks;
  }

  function renderToolGroupHtml(items, openByDefault) {
    const cmdCount = items.filter((i) => i.toolType === 'command').length;
    const fcCount = items.filter((i) => i.toolType === 'file_change').length;
    const mcpCount = items.filter((i) => i.toolType === 'mcp').length;
    const imgCount = items.filter((i) => i.toolType === 'image_view').length;
    const parts = [];
    if (cmdCount) parts.push(`${cmdCount} 条命令`);
    if (fcCount) parts.push(`${fcCount} 次文件变更`);
    if (mcpCount) parts.push(`${mcpCount} 次 MCP`);
    if (imgCount) parts.push(`${imgCount} 次看图`);

    const rowsHtml = items
      .map((it) => {
        if (it.toolType === 'command') {
          const isErr = it.status === 'failed' || (typeof it.exitCode === 'number' && it.exitCode !== 0);
          const stLabel =
            typeof it.exitCode === 'number'
              ? `exit ${it.exitCode}`
              : it.status === 'in_progress'
                ? '运行中'
                : it.status || 'done';
          return `
            <div class="codex-tool-entry">
              <div class="codex-tool-line">
                <span class="codex-tool-cmd">$ ${escapeHtml(it.command)}</span>
                <span class="codex-tool-status ${isErr ? 'err' : ''}">${escapeHtml(stLabel)}</span>
              </div>
              ${it.outputPreview ? `<pre class="codex-tool-out">${escapeHtml(it.outputPreview)}</pre>` : ''}
            </div>
          `;
        }
        if (it.toolType === 'file_change') {
          const files = Array.isArray(it.files) ? it.files : [];
          const fileSummary = files
            .map((f) => `[${f.action || 'edit'}] ${f.path}`)
            .join('\n');
          return `
            <div class="codex-tool-entry">
              <div class="codex-tool-line">
                <span class="codex-tool-cmd">✎ 文件变更（${files.length}）</span>
                <span class="codex-tool-status">${escapeHtml(it.status || 'completed')}</span>
              </div>
              ${fileSummary ? `<pre class="codex-tool-out">${escapeHtml(fileSummary)}</pre>` : ''}
            </div>
          `;
        }
        if (it.toolType === 'mcp') {
          return `
            <div class="codex-tool-entry">
              <div class="codex-tool-line">
                <span class="codex-tool-cmd">🔌 MCP ${escapeHtml(it.server)}/${escapeHtml(it.tool)}</span>
                <span class="codex-tool-status">${escapeHtml(it.status || 'completed')}</span>
              </div>
            </div>
          `;
        }
        if (it.toolType === 'image_view') {
          return `
            <div class="codex-tool-entry">
              <div class="codex-tool-line">
                <span class="codex-tool-cmd">🖼 查看图片 ${escapeHtml(it.path)}</span>
              </div>
            </div>
          `;
        }
        return '';
      })
      .join('');

    return `
      <details class="codex-tool-group" ${openByDefault ? 'open' : ''}>
        <summary class="codex-tool-summary">
          <span>⚙ <strong>工具活动</strong>：${escapeHtml(parts.join(' · ') || `${items.length} 项`)}</span>
          <span>点击${openByDefault ? '收起' : '展开'}</span>
        </summary>
        <div class="codex-tool-items">${rowsHtml}</div>
      </details>
    `;
  }

  function splitCodexCallerHeader(rawText) {
    const text = String(rawText || '');
    const trimmed = text.trimStart();
    if (!trimmed.startsWith('[Antigravity Bridge | Caller:')) {
      return { callerBadge: '', body: text };
    }
    const splitIdx = trimmed.indexOf('\n\n');
    if (splitIdx >= 0 && trimmed.slice(splitIdx + 2).trim()) {
      return {
        callerBadge: '🤖 哈基米 (Gemini) 发起',
        body: trimmed.slice(splitIdx + 2).trimStart(),
      };
    }
    const lines = trimmed.split(/\r?\n/);
    if (lines.length > 2) {
      return {
        callerBadge: '🤖 哈基米 (Gemini) 发起',
        body: lines.slice(2).join('\n').trimStart(),
      };
    }
    return { callerBadge: '🤖 哈基米 (Gemini) 发起', body: text };
  }

  function isLongCodexMessage(text, role, phase) {
    const s = String(text || '').trim();
    if (!s) return false;
    const lineCount = s.split(/\r?\n/).length;
    if (role === 'user') {
      return s.length > 420 || lineCount > 10;
    }
    if (phase === 'commentary') {
      return s.length > 320 || lineCount > 8;
    }
    return s.length > 600 || lineCount > 14;
  }

  function renderCodexDetail(detail) {
    const card = $('codex-detail-card');
    if (!detail || !detail.found || !detail.session) {
      card.classList.add('hidden');
      return;
    }

    currentCodexDetail = detail;
    card.classList.remove('hidden');

    const s = detail.session;
    const st = formatCodexStatus(s.status);
    const statusEl = $('codex-detail-status');
    statusEl.textContent = st.label;
    statusEl.className = `codex-status-pill ${st.cls}`;

    $('codex-detail-id').textContent = s.sessionId || s.id;
    $('codex-detail-id').title = detail.rolloutPath
      ? `数据源：${detail.rolloutPath}`
      : '数据源：codex-bridge jobs 日志';

    const modelEl = $('codex-detail-model');
    if (s.model) {
      modelEl.textContent = s.model;
      modelEl.classList.remove('hidden');
    } else {
      modelEl.classList.add('hidden');
    }

    const metaItems = [];
    if (s.cwd) metaItems.push(`<span>工作区：${escapeHtml(s.cwd)}</span>`);
    if (s.turns) metaItems.push(`<span>${s.turns} 轮对话</span>`);
    if (s.tokenUsage?.totalTokens) {
      const tu = s.tokenUsage;
      const cachePct =
        tu.inputTokens > 0 ? Math.round((tu.cachedInputTokens / tu.inputTokens) * 100) : 0;
      metaItems.push(
        `<span>Token：${formatTokens(tu.totalTokens)}（缓存 ${cachePct}% · 出 ${formatTokens(tu.outputTokens)}）</span>`,
      );
    }
    metaItems.push(
      `<span>来源：${detail.source === 'rollout' ? 'Codex Rollout 完整日志' : 'Bridge Jobs 日志'}</span>`,
    );
    $('codex-detail-meta').innerHTML = metaItems.join('');

    const blocks = groupTimelineEntries(detail.timeline, codexFilterMode);
    const tlEl = $('codex-timeline');

    if (blocks.length === 0) {
      tlEl.innerHTML = `<div class="codex-empty-timeline">当前筛选模式下暂无可显示的对话记录</div>`;
      return;
    }

    tlEl.innerHTML = blocks
      .map((blk) => {
        if (blk.type === 'tools') {
          return renderToolGroupHtml(blk.items, codexFilterMode === 'tools');
        }
        const m = blk.item;
        const timeStr = formatShortDateTime(m.timestamp);
        if (m.role === 'user') {
          const { callerBadge, body } = splitCodexCallerHeader(m.text);
          const isLong = isLongCodexMessage(body, 'user', 'prompt');
          const isExpanded = expandedCodexMsgIds.has(m.id);
          const lineCount = body ? body.split(/\r?\n/).length : 0;
          const renderedMd = renderMarkdown(body);
          const imagesHtml =
            Array.isArray(m.images) && m.images.length > 0
              ? `<div class="codex-attach-row">${m.images
                  .map((p) => {
                    const name = String(p).split(/[\\/]/).pop() || p;
                    return `<span class="codex-attach-chip">🖼 ${escapeHtml(name)}</span>`;
                  })
                  .join('')}</div>`
              : '';
          const headToggleBtn =
            isLong && isExpanded
              ? `<button type="button" class="link-btn codex-head-collapse-btn" data-expand-msg="${escapeHtml(m.id)}">收起 ▲</button>`
              : '';
          const expandBtn = isLong
            ? `<button type="button" class="link-btn codex-expand-btn" data-expand-msg="${escapeHtml(m.id)}">${
                isExpanded
                  ? '收起指令 ▲'
                  : `展开完整指令（${body.length} 字 / ${lineCount} 行）▼`
              }</button>`
            : '';
          return `
            <article class="codex-msg role-user">
              <div class="codex-msg-head">
                <div class="codex-msg-head-left">
                  <span class="codex-role-tag">指令 #${m.turn || 1}</span>
                  ${callerBadge ? `<span class="codex-caller-chip">${escapeHtml(callerBadge)}</span>` : ''}
                </div>
                <div class="codex-msg-head-right">
                  ${headToggleBtn}
                  <span class="codex-msg-time">${escapeHtml(timeStr)}</span>
                </div>
              </div>
              <div class="codex-msg-body ${isLong && !isExpanded ? 'is-collapsed' : ''}">${renderedMd}</div>
              ${imagesHtml}
              ${expandBtn}
            </article>
          `;
        }

        const phase = m.phase === 'final_answer' ? 'final_answer' : 'commentary';
        const roleLabel = phase === 'final_answer' ? 'Codex · 回复' : 'Codex · 进度';
        const fullText = String(m.text || '');
        const isLong = isLongCodexMessage(fullText, 'assistant', phase);
        const isExpanded = expandedCodexMsgIds.has(m.id);
        const lineCount = fullText ? fullText.split(/\r?\n/).length : 0;
        const headToggleBtn =
          isLong && isExpanded
            ? `<button type="button" class="link-btn codex-head-collapse-btn" data-expand-msg="${escapeHtml(m.id)}">收起 ▲</button>`
            : '';
        const expandBtn = isLong
          ? `<button type="button" class="link-btn codex-expand-btn" data-expand-msg="${escapeHtml(m.id)}">${
              isExpanded
                ? `收起${phase === 'final_answer' ? '回复' : '进度'} ▲`
                : `展开完整${phase === 'final_answer' ? '回复' : '进度'}（${fullText.length} 字 / ${lineCount} 行）▼`
            }</button>`
          : '';
        return `
          <article class="codex-msg role-assistant phase-${phase}">
            <div class="codex-msg-head">
              <div class="codex-msg-head-left">
                <span class="codex-role-tag">${roleLabel}</span>
              </div>
              <div class="codex-msg-head-right">
                ${headToggleBtn}
                <span class="codex-msg-time">${escapeHtml(timeStr)}</span>
              </div>
            </div>
            <div class="codex-msg-body ${isLong && !isExpanded ? 'is-collapsed' : ''}">${renderMarkdown(fullText)}</div>
            ${expandBtn}
          </article>
        `;
      })
      .join('');

    tlEl.querySelectorAll('[data-expand-msg]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mid = btn.getAttribute('data-expand-msg');
        if (!mid) return;
        if (expandedCodexMsgIds.has(mid)) {
          expandedCodexMsgIds.delete(mid);
        } else {
          expandedCodexMsgIds.add(mid);
        }
        renderCodexDetail(currentCodexDetail);
      });
    });
  }

  function buildCodexMarkdownExport(detail) {
    if (!detail?.session) return '';
    const s = detail.session;
    const lines = [
      `# Codex 会话记录 (${s.sessionId || s.id})`,
      '',
      `- 状态：${formatCodexStatus(s.status).label}`,
      s.model ? `- 模型：${s.model}` : '',
      s.cwd ? `- 工作目录：${s.cwd}` : '',
      s.updatedAt ? `- 更新时间：${s.updatedAt}` : '',
      '',
      '---',
      '',
    ].filter((l) => l !== '');

    for (const item of detail.timeline || []) {
      if (item.kind !== 'message') continue;
      const t = formatShortDateTime(item.timestamp);
      if (item.role === 'user') {
        const { callerBadge, body } = splitCodexCallerHeader(item.text);
        const sender = callerBadge ? '（哈基米 / Gemini 发起）' : '';
        lines.push(`## 指令 #${item.turn || 1}${sender}${t ? ` (${t})` : ''}`, '', body, '');
      } else {
        const tag = item.phase === 'final_answer' ? 'Codex 回复' : 'Codex 进度';
        lines.push(`### ${tag}${t ? ` (${t})` : ''}`, '', item.text, '');
      }
    }
    return lines.join('\n');
  }

  async function loadCodexDetail(sessionId, force = false) {
    if (!sessionId) return;
    try {
      const convId = window.sidecar?.conversationId || '';
      const qs = new URLSearchParams();
      if (convId) qs.set('conversationId', convId);
      qs.set('sessionId', sessionId);
      if (codexDetailEtag && !force) qs.set('etag', codexDetailEtag);
      const res = await window.sidecar.fetch(`/api/codex/session?${qs.toString()}`, {
        method: 'GET',
      });
      if (!res.ok) return;
      const data = await res.json();
      if (data.unchanged) return;
      codexDetailEtag = data.etag || '';
      renderCodexDetail(data);
    } catch {
      // Quiet retry on transient error
    }
  }

  async function loadCodexSessions(force = false) {
    try {
      const convId = window.sidecar?.conversationId || '';
      const qs = new URLSearchParams();
      if (convId) qs.set('conversationId', convId);
      if (codexListEtag && !force) qs.set('etag', codexListEtag);
      const res = await window.sidecar.fetch(`/api/codex/sessions?${qs.toString()}`, {
        method: 'GET',
      });
      if (!res.ok) return;
      const data = await res.json();
      if (!data.unchanged) {
        codexListEtag = data.etag || '';
        currentCodexList = data;
        renderCodexTabBadge({
          hasCodex: data.hasCodex,
          sessionCount: data.totals?.sessionCount || 0,
          runningCount: data.totals?.runningCount || 0,
          totalTurns: data.totals?.totalTurns || 0,
        });
        renderCodexSessionList(data);
      }
      if (selectedCodexId && currentCodexList?.hasCodex) {
        await loadCodexDetail(selectedCodexId, force);
      }
    } catch {
      // Quiet retry on transient error
    }
  }

  $('btn-refresh-codex-empty')?.addEventListener('click', async () => {
    await loadCodexSessions(true);
    showToast(currentCodexList?.hasCodex ? '已加载本会话 Codex 记录' : '本会话暂未调用过 Codex MCP');
  });

  $('btn-refresh-codex')?.addEventListener('click', async () => {
    await loadCodexSessions(true);
    showToast('已同步最新 Codex 对话记录');
  });

  $('btn-toggle-codex-list')?.addEventListener('click', () => {
    codexListCollapsed = !codexListCollapsed;
    renderCodexSessionList(currentCodexList);
  });

  document.querySelectorAll('#codex-filter-tabs .chart-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.codexFilter || 'all';
      if (next === codexFilterMode) return;
      codexFilterMode = next;
      document.querySelectorAll('#codex-filter-tabs .chart-tab').forEach((b) => {
        const active = b.dataset.codexFilter === codexFilterMode;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      if (currentCodexDetail) {
        renderCodexDetail(currentCodexDetail);
      }
    });
  });

  $('btn-copy-codex-id')?.addEventListener('click', async () => {
    const sid = currentCodexDetail?.session?.sessionId || currentCodexDetail?.session?.id || '';
    if (!sid) return;
    const ok = await copyText(sid);
    showToast(ok ? `已复制 Session ID: ${sid.slice(0, 12)}…` : '复制失败');
  });

  $('btn-copy-codex-md')?.addEventListener('click', async () => {
    const md = buildCodexMarkdownExport(currentCodexDetail);
    if (!md) return;
    const ok = await copyText(md);
    showToast(ok ? '已复制完整 Codex 对话（Markdown）' : '复制失败');
  });

  function renderStatsChart(stats) {
    const svg = $('stats-chart-svg');
    const box = $('stats-chart-box');
    const tooltip = $('stats-chart-tooltip');
    if (!svg || !box) return;

    const buckets = stats?.buckets || [];
    const metaEl = $('stats-chart-meta');
    if (buckets.length === 0) {
      svg.innerHTML = '';
      if (metaEl) metaEl.textContent = '0 条';
      return;
    }

    const isCost = statsChartMode === 'cost';
    const values = buckets.map((b) => (isCost ? b.costUsd || 0 : b.totalTokens || 0));
    const peak = Math.max(...values, 0);
    if (metaEl) {
      metaEl.textContent = isCost
        ? `${buckets.length} 栏 · 峰 ${formatUsd(peak)}`
        : `${buckets.length} 栏 · 峰 ${formatTokens(peak)}`;
    }

    const W = 340;
    const H = 94;
    const padL = 8;
    const padR = 8;
    const padT = 14;
    const padB = 14;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const baseY = padT + plotH;
    const maxVal = Math.max(peak * 1.15, isCost ? 0.001 : 1000);
    const slotW = plotW / Math.max(1, buckets.length);
    const barW = Math.max(3, Math.min(20, slotW * 0.7));

    const barsSvg = buckets
      .map((b, idx) => {
        const val = isCost ? b.costUsd || 0 : b.totalTokens || 0;
        const h = val > 0 ? Math.max(2, (val / maxVal) * plotH) : 1;
        const cx = padL + slotW * (idx + 0.5);
        const x = cx - barW / 2;
        const y = baseY - h;
        const fill = isCost ? '#10b981' : '#38bdf8';
        return `
          <g class="stats-bar" data-idx="${idx}">
            <rect x="${(cx - slotW / 2).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" fill="transparent"/>
            <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" fill="${fill}" rx="1.5" opacity="0.9"/>
          </g>
        `;
      })
      .join('');

    const firstLbl = buckets[0]?.key || '';
    const lastLbl = buckets[buckets.length - 1]?.key || '';
    const shortLbl = (s) => (s.length > 10 ? s.slice(5) : s);

    svg.innerHTML = `
      <line x1="${padL}" y1="${baseY}" x2="${W - padR}" y2="${baseY}" stroke="currentColor" opacity="0.14" stroke-width="1"/>
      ${barsSvg}
      <text x="${padL}" y="${H - 2}" fill="currentColor" opacity="0.5" font-size="8.5">${escapeHtml(shortLbl(firstLbl))}</text>
      <text x="${W - padR}" y="${H - 2}" text-anchor="end" fill="currentColor" opacity="0.5" font-size="8.5">${escapeHtml(shortLbl(lastLbl))}</text>
    `;

    const hideTooltip = () => tooltip?.classList.add('hidden');
    svg.onmouseleave = hideTooltip;
    svg.querySelectorAll('.stats-bar').forEach((el) => {
      el.style.cursor = 'pointer';
      el.addEventListener('mouseenter', (ev) => {
        const b = buckets[Number(el.getAttribute('data-idx'))];
        if (!b || !tooltip) return;
        const boxRect = box.getBoundingClientRect();
        const maxW = Math.max(150, Math.floor(boxRect.width - 8));
        tooltip.style.maxWidth = `${maxW}px`;
        tooltip.innerHTML = `
          <div><strong>${escapeHtml(b.key)}</strong> · ${b.calls} 次</div>
          <div>总 Token：<strong>${formatTokens(b.totalTokens)}</strong> (入 ${formatTokens(b.inputNew)} · 缓 ${formatTokens(b.cacheRead)} · 出 ${formatTokens(b.output)})</div>
          <div>等效费用：<strong>${formatUsd(b.costUsd, true)}</strong></div>
        `;
        tooltip.classList.remove('hidden');
        const ttRect = tooltip.getBoundingClientRect();
        const ttW = Math.min(ttRect.width || 190, maxW);
        const ttH = ttRect.height || 68;
        const relX = ev.clientX - boxRect.left;
        const relY = ev.clientY - boxRect.top;
        const left = Math.round(Math.min(Math.max(4, relX - ttW / 2), Math.max(4, boxRect.width - ttW - 4)));
        const top =
          ev.clientY - 12 >= ttH
            ? Math.round(relY - ttH - 10)
            : Math.round(Math.min(Math.max(4, relY + 12), Math.max(4, boxRect.height - ttH - 4)));
        tooltip.style.left = `${left}px`;
        tooltip.style.top = `${top}px`;
      });
      el.addEventListener('mouseleave', hideTooltip);
    });
  }

  function renderStats(stats) {
    if (!stats || !stats.totals) return;
    currentStatsData = stats;
    const t = stats.totals;
    const hasData = t.calls > 0;

    $('stats-empty')?.classList.toggle('hidden', hasData);
    $('stats-body')?.classList.toggle('hidden', !hasData);
    $('stats-scope-line').textContent = `${stats.rangeLabel} · ${t.sessions} 个活跃会话（本机共 ${t.totalSessionsOnDisk} 份日志）· ${t.calls} 次调用`;

    if (!hasData) return;

    $('st-total-tokens').textContent = formatTokens(t.totalTokens);
    $('st-tokens-sub').textContent = `入 ${formatTokens(t.inputNew)} · 缓 ${formatTokens(t.cacheRead)} · 出 ${formatTokens(t.output)}`;

    $('st-total-cost').textContent = formatUsd(t.costUsd);
    $('st-cost-sub').textContent =
      t.cacheSavedUsd >= 0.01
        ? `Cache 省 ${formatUsd(t.cacheSavedUsd)}`
        : `净耗 ${formatTokens(t.netTokens)} tok`;

    $('st-avg-speed').textContent = typeof t.avgTps === 'number' ? `${t.avgTps} t/s` : '--';
    $('st-speed-sub').textContent =
      typeof t.longAvgTps === 'number'
        ? `长输出 ${t.longAvgTps} t/s · 覆盖 ${t.coveragePct}%`
        : t.timedCalls > 0
          ? `覆盖 ${t.timedCalls}/${t.calls} 步 (${t.coveragePct}%)`
          : '暂无可计时样本';

    const hookPill = $('st-hook-pill');
    if (hookPill) {
      if (t.hookTimedCalls > 0) {
        hookPill.textContent = `Hook ${t.hookTimedCalls}`;
        hookPill.classList.remove('hidden');
      } else {
        hookPill.classList.add('hidden');
      }
    }

    $('st-sessions').textContent = `${t.sessions} 会话`;
    $('st-sessions-sub').textContent = `${t.calls} 次 · Cache ${Math.round(t.cacheHitRate)}%`;

    renderStatsChart(stats);

    const models = stats.models || [];
    $('st-model-count').textContent = `${models.length} 个模型`;
    $('st-model-list').innerHTML = models
      .map((m) => {
        const shareW = Math.max(2, Math.min(100, Math.round(m.costSharePct || m.sharePct || 0)));
        const speedStr = typeof m.avgTps === 'number' ? `${m.avgTps} t/s` : '--';
        const longStr = typeof m.longAvgTps === 'number' ? ` · 长 ${m.longAvgTps}` : '';
        const hookTag = m.hookTimedCalls > 0 ? ` · Hook${m.hookTimedCalls}` : '';
        return `
          <div class="stats-model-item">
            <div class="stats-model-top">
              <div class="stats-model-name-wrap">
                <span class="stats-model-name" title="${escapeHtml(m.modelId)}">${escapeHtml(m.modelId)}</span>
                <span class="calls-pill">${m.calls}次</span>
              </div>
              <span class="stats-model-cost">${formatUsd(m.costUsd)}</span>
            </div>
            <div class="stats-share-track"><div class="stats-share-fill" style="width:${shareW}%"></div></div>
            <div class="stats-model-kv">
              <span class="stats-kv-chip">总 <strong>${formatTokens(m.totalTokens)}</strong></span>
              <span class="stats-kv-chip">入${formatTokens(m.inputNew)} / 缓${formatTokens(m.cacheRead)} / 出${formatTokens(m.output)}</span>
              <span class="stats-kv-chip">Cache <strong>${Math.round(m.cacheHitRate)}%</strong></span>
              <span class="stats-kv-chip speed">⚡ <strong>${speedStr}</strong>${longStr}${hookTag}</span>
            </div>
          </div>
        `;
      })
      .join('');
  }

  async function loadStats(force = false) {
    const scopeEl = $('stats-scope-line');
    try {
      const qs = new URLSearchParams();
      qs.set('range', statsRange);
      if (force) qs.set('force', '1');
      if (statsEtag && !force) qs.set('etag', statsEtag);
      const res = await window.sidecar.fetch(`/api/stats?${qs.toString()}`, { method: 'GET' });
      if (!res.ok) {
        if (scopeEl) {
          scopeEl.textContent =
            res.status === 404
              ? '⚠️ 后台 Sidecar 进程仍是旧版（缺少 /api/stats），请关闭重开面板或重启 Antigravity 后刷新。'
              : `⚠️ 统计加载失败（HTTP ${res.status}）`;
        }
        return;
      }
      const data = await res.json();
      if (data.unchanged) return;
      statsEtag = data.etag || '';
      renderStats(data);
    } catch (err) {
      if (scopeEl) {
        scopeEl.textContent = `⚠️ 统计请求异常：${err?.message || '连接失败'}`;
      }
    }
  }

  document.querySelectorAll('#stats-range-tabs .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.range || '7d';
      if (next === statsRange) return;
      statsRange = next;
      statsEtag = '';
      document.querySelectorAll('#stats-range-tabs .seg-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.range === statsRange);
      });
      loadStats(false);
    });
  });

  document.querySelectorAll('#stats-chart-tabs .chart-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.statsChart === 'cost' ? 'cost' : 'tokens';
      if (next === statsChartMode) return;
      statsChartMode = next;
      document.querySelectorAll('#stats-chart-tabs .chart-tab').forEach((b) => {
        const active = b.dataset.statsChart === statsChartMode;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      if (currentStatsData) {
        renderStatsChart(currentStatsData);
      }
    });
  });

  $('btn-refresh-stats')?.addEventListener('click', async () => {
    await loadStats(true);
    showToast('已重新扫描本地历史会话日志');
  });

  function renderUpdateState(info, fallbackVer) {
    if (info) latestUpdateMeta = info;
    const curVer = info?.currentVersion || fallbackVer || '1.7.0';
    const pillEl = $('upd-version-pill');
    const dotEl = $('tab-settings-dot');
    const statusEl = $('upd-status-text');
    const applyBtn = $('btn-apply-update');
    const linkEl = $('upd-release-link');
    const notesDetails = $('upd-notes-details');
    const notesTitle = $('upd-notes-title');
    const notesBody = $('upd-notes-body');

    let justUpdatedVer = '';
    try {
      justUpdatedVer = sessionStorage.getItem('cm_just_updated') || '';
    } catch {}

    if (pillEl) pillEl.textContent = `v${curVer}`;
    const hasUpdate = Boolean(info?.hasUpdate && info?.latestVersion);
    const isJustUpdated = Boolean(!hasUpdate && justUpdatedVer && justUpdatedVer === curVer);
    if (dotEl) dotEl.classList.toggle('hidden', !hasUpdate);

    if (statusEl && info) {
      statusEl.classList.toggle('has-update', hasUpdate || isJustUpdated);
      if (hasUpdate) {
        statusEl.textContent = `🆕 发现新版本 v${info.latestVersion}（当前 v${curVer}），升级自动保留 data/ 个人配置`;
      } else if (isJustUpdated) {
        statusEl.textContent = `🎉 已升级到最新版 v${curVer}（个人配置已完整保留）`;
      } else if (info.latestVersion) {
        const checkedTime = info.checkedAt ? formatShortDateTime(new Date(info.checkedAt).toISOString()) : '';
        statusEl.textContent = `✅ 已是最新版本 v${curVer}${checkedTime ? ` · 检查于 ${checkedTime}` : ''}`;
      } else {
        statusEl.textContent = `当前 v${curVer} · 仓库 ${info.repo || 'eeGinSmoke/antigravity-sidebar'}`;
      }
    }

    if (applyBtn) {
      applyBtn.classList.toggle('hidden', !hasUpdate);
      if (hasUpdate) applyBtn.textContent = `⬇ 一键升级到 v${info.latestVersion}`;
    }

    if (linkEl) {
      if (info?.releaseUrl) {
        linkEl.href = info.releaseUrl;
        linkEl.classList.remove('hidden');
      } else {
        linkEl.classList.add('hidden');
      }
    }

    if (notesDetails && notesBody) {
      const notes = String(info?.releaseNotes || '').trim();
      if (notes) {
        notesBody.textContent = notes;
        notesDetails.classList.remove('hidden');
        if (notesTitle) {
          notesTitle.textContent = hasUpdate
            ? `🆕 v${info.latestVersion} 更新日志`
            : isJustUpdated
              ? `🎉 已更新至 v${curVer} · 更新日志`
              : `更新日志（v${info?.latestVersion || curVer}）`;
        }
        if (hasUpdate || isJustUpdated) {
          notesDetails.open = true;
        }
        if (isJustUpdated) {
          try {
            sessionStorage.removeItem('cm_just_updated');
          } catch {}
        }
      } else {
        notesDetails.classList.add('hidden');
      }
    }
  }

  async function checkPluginUpdate(manual = false) {
    const btn = $('btn-check-update');
    const statusEl = $('upd-status-text');
    if (manual && btn) {
      btn.disabled = true;
      btn.textContent = '检查中...';
    }
    try {
      const qs = manual ? '?force=1' : '';
      const res = await window.sidecar.fetch(`/api/update/check${qs}`, { method: 'GET' });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      renderUpdateState(data, data.currentVersion);
      if (manual) {
        showToast(
          data.hasUpdate
            ? `发现新版本 v${data.latestVersion}！`
            : `当前 v${data.currentVersion} 已是最新版`,
        );
      }
    } catch (err) {
      if (manual) {
        if (statusEl) {
          statusEl.classList.remove('has-update');
          statusEl.textContent = `⚠️ ${err.message}`;
        }
        showToast(`检查更新失败: ${err.message}`);
      }
    } finally {
      if (manual && btn) {
        btn.disabled = false;
        btn.textContent = '🔍 检查更新';
      }
    }
  }

  $('btn-check-update')?.addEventListener('click', () => checkPluginUpdate(true));

  $('btn-save-updater')?.addEventListener('click', async () => {
    const repo = $('input-upd-repo')?.value?.trim() || 'eeGinSmoke/antigravity-sidebar';
    const mirrorPrefix = $('input-upd-mirror')?.value?.trim() || '';
    await persistSettings({ updater: { repo, mirrorPrefix } });
    await checkPluginUpdate(true);
  });

  $('btn-apply-update')?.addEventListener('click', async () => {
    const btn = $('btn-apply-update');
    const statusEl = $('upd-status-text');
    if (!btn) return;
    btn.disabled = true;
    btn.textContent = '正在下载并覆盖更新...';
    try {
      const res = await window.sidecar.fetch('/api/update/apply', {
        method: 'POST',
        body: JSON.stringify({
          downloadUrl: latestUpdateMeta?.downloadUrl || '',
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      const reloadHint =
        data.hooksChanged || data.manifestChanged
          ? '（含 Hook/清单更新，建议新开会话或重启 Antigravity 生效）'
          : '';
      try {
        sessionStorage.setItem('cm_just_updated', data.updatedVersion || '');
      } catch {}
      if (statusEl) {
        statusEl.classList.add('has-update');
        statusEl.textContent = `✅ 已更新到 v${data.updatedVersion}${reloadHint}，正在重启面板...`;
      }
      if (data.releaseNotes && $('upd-notes-details') && $('upd-notes-body')) {
        $('upd-notes-body').textContent = data.releaseNotes;
        if ($('upd-notes-title')) {
          $('upd-notes-title').textContent = `🎉 已更新至 v${data.updatedVersion} · 更新日志`;
        }
        $('upd-notes-details').classList.remove('hidden');
        $('upd-notes-details').open = true;
      }
      showToast(`已升级至 v${data.updatedVersion}，即将刷新面板`);
      setTimeout(() => window.location.reload(), 1600);
    } catch (err) {
      showToast(`升级失败: ${err.message}`);
      btn.disabled = false;
      btn.textContent = latestUpdateMeta?.latestVersion
        ? `⬇ 一键升级到 v${latestUpdateMeta.latestVersion}`
        : '⬇ 一键升级';
    }
  });

  async function poll(force = false) {
    try {
      const convId = window.sidecar?.conversationId || '';
      if (convId && convId !== activeConvId) {
        activeConvId = convId;
        handoffTitleEdited = false;
        lastLaunchedConvId = '';
        currentCodexList = null;
        currentCodexDetail = null;
        codexListEtag = '';
        codexDetailEtag = '';
        selectedCodexId = '';
        codexListCollapsed = false;
        expandedCodexMsgIds.clear();
        $('ho-result')?.classList.add('hidden');
        $('quick-handoff-result')?.classList.add('hidden');
        loadHandoffPreview();
        if (activeTab === 'codex') {
          loadCodexSessions(true);
        }
      }
      const qs = new URLSearchParams();
      if (convId) qs.set('conversationId', convId);
      if (lastEtag && !force) qs.set('etag', lastEtag);
      const res = await window.sidecar.fetch(`/api/status?${qs.toString()}`, { method: 'GET' });
      if (!res.ok) return;
      const data = await res.json();
      if (data.unchanged) {
        if (activeTab === 'codex' && currentCodexList?.totals?.runningCount > 0) {
          loadCodexSessions(false);
        }
        return;
      }
      lastEtag = data.etag || '';
      currentData = data;
      renderOverview(data);
      renderCodexTabBadge(data.codexSummary);
      renderCodexQuotaCard(data.codexQuotaInfo);
      renderSettings(data, force);
      if (activeTab === 'codex') {
        loadCodexSessions(false);
      }
      if (activeTab === 'stats') {
        loadStats(false);
      }
    } catch {
      // Quiet retry on transient error
    }
  }

  async function loadCodexQuota(force = false) {
    const btn = $('btn-refresh-codex-quota');
    if (codexQuotaRefreshing) return;
    codexQuotaRefreshing = true;
    if (force && btn) {
      btn.disabled = true;
      btn.textContent = '刷新中…';
    }
    renderCodexQuotaCard(currentCodexQuotaInfo);
    try {
      const qs = force ? '?force=1' : '';
      const res = await window.sidecar.fetch(`/api/codex/quota${qs}`, { method: 'GET' });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      codexQuotaRefreshing = false;
      renderCodexQuotaCard(json.codexQuotaInfo);
      lastEtag = '';
      if (force) {
        if (json.codexQuotaInfo?.error) {
          showToast(`刷新失败: ${json.codexQuotaInfo.error}`);
        } else {
          showToast('已同步最新 GPT / Codex 额度');
        }
      }
      poll(false);
    } catch (err) {
      codexQuotaRefreshing = false;
      renderCodexQuotaCard(currentCodexQuotaInfo);
      if (force) {
        showToast(`刷新 GPT 额度失败: ${err.message}`);
      }
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '↻ 刷新';
      }
    }
  }

  $('btn-refresh-codex-quota')?.addEventListener('click', () => loadCodexQuota(true));

  $('btn-refresh-quota')?.addEventListener('click', async () => {
    const btn = $('btn-refresh-quota');
    if (quotaRefreshing) return;
    quotaRefreshing = true;
    if (btn) {
      btn.disabled = true;
      btn.textContent = '刷新中…';
    }
    renderQuotaCard(currentQuotaInfo, currentData?.report?.model?.modelId || '');
    try {
      const res = await window.sidecar.fetch('/api/quota?force=1', { method: 'GET' });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      quotaRefreshing = false;
      renderQuotaCard(json.quotaInfo, currentData?.report?.model?.modelId || '');
      lastEtag = '';
      if (json.quotaInfo?.error) {
        showToast(`刷新失败: ${json.quotaInfo.error}`);
      } else {
        showToast('已同步最新 5 小时与周额度');
      }
      poll(false);
    } catch (err) {
      quotaRefreshing = false;
      renderQuotaCard(currentQuotaInfo, currentData?.report?.model?.modelId || '');
      showToast(`刷新额度失败: ${err.message}`);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '↻ 刷新';
      }
    }
  });

  poll(true);
  loadHandoffPreview();
  setInterval(() => {
    if (!document.hidden) poll(false);
  }, 1500);
  setInterval(() => {
    if (!document.hidden) updateQuotaCountdowns();
  }, 10000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      updateQuotaCountdowns();
      poll(false);
    }
  });
})();
