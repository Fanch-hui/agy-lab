(() => {
  const CHART_WIDTH = 260, CHART_HEIGHT = 52, PAD = 5;
  const missing = '—';
  const percentage = value => value == null ? missing : `${value}%`;
  const rate = value => value == null ? missing : `${value} tok/s`;

  function roleLabel(role, text) {
    if (role === 'planner') return text('规划', 'Plan');
    if (role === 'executor') return text('执行', 'Exec');
    return '';
  }

  function timeLabel(timestamp, language) {
    if (!Number.isFinite(timestamp)) return '';
    try {
      return new Date(timestamp).toLocaleTimeString(language || 'zh-CN', {
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      });
    } catch {
      return '';
    }
  }

  function contextSize(context, tokens) {
    const used = tokens(context.usedTokens);
    return context.maxTokens ? `${used} / ${tokens(context.maxTokens)}` : used;
  }

  function compactionTip(context, text) {
    const count = context.compactions;
    return count > 0 ? text(`已压缩 ${count} 次`, `Compactions: ${count}`) : undefined;
  }

  function ModelSwitcher({ models, selected, select, helpers }) {
    const { h, uiText, tokens } = helpers;
    if (models.length < 2) return null;
    function button(key, name, title, active, role, percent) {
      return h('button', { key: key ?? '__all__', type: 'button', className: 'agy-lab-model-tab',
        'aria-pressed': key === selected, 'aria-label': title || name, 'data-pt-tip': title, onClick: () => select(key) },
        active && h('span', { className: 'agy-lab-model-active', 'aria-hidden': true }),
        role && h('span', { className: 'agy-spark-tag' }, role),
        h('span', { className: 'min-w-0 truncate' }, name),
        percent != null && h('span', { className: 'tabular-nums agy-lab-model-pct' }, percentage(percent)));
    }
    return h('div', { className: 'agy-lab-model-tabs', role: 'group', 'aria-label': uiText('模型', 'Models'), 'data-testid': 'agy-lab-model-switcher' },
      button(null, uiText('全部', 'All')),
      ...models.map(model => {
        const context = model.context;
        const role = roleLabel(model.role, uiText);
        const calls = uiText(`${model.calls} 次调用`, `${model.calls} requests`);
        const title = [model.fullName, role, calls, rate(model.speed.tps), contextSize(context, tokens), compactionTip(context, uiText)].filter(Boolean).join(' · ');
        return button(model.key, model.shortName, title, model.active, role, context.usedPercent);
      }));
  }

  function chartPoints(history, average) {
    const ceiling = Math.max(1, average, ...history.map(point => point.tps)) * 1.08;
    const toY = value => CHART_HEIGHT - PAD - (value / ceiling) * (CHART_HEIGHT - 2 * PAD);
    const points = history.map((call, index) => ({ ...call,
      x: PAD + (CHART_WIDTH - 2 * PAD) * index / Math.max(1, history.length - 1), y: toY(call.tps),
    }));
    return { points, averageY: toY(average) };
  }

  function SpeedPlot({ points, averageY, hovered, setHovered, title, h }) {
    const line = points.map(({ x, y }) => `${x},${y}`).join(' ');
    return h('svg', {
      viewBox: `0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`, preserveAspectRatio: 'none',
      role: 'img', 'aria-label': title, 'data-testid': 'agy-spark-svg',
      style: { width: '100%', height: CHART_HEIGHT, display: 'block', cursor: 'crosshair' },
      onMouseMove: event => {
        const bounds = event.currentTarget.getBoundingClientRect();
        if (!bounds.width) return;
        const x = (event.clientX - bounds.left) / bounds.width * CHART_WIDTH;
        const nearest = points.reduce((best, point) => Math.abs(point.x - x) < Math.abs(best.x - x) ? point : best);
        setHovered(nearest.idx);
      },
      onMouseLeave: () => setHovered(null),
    },
    h('line', { x1: PAD, x2: CHART_WIDTH - PAD, y1: averageY, y2: averageY, stroke: 'var(--muted-foreground)', strokeDasharray: '3 3' }),
    h('polyline', { points: line, fill: 'none', stroke: 'var(--primary)', strokeWidth: 1.6, strokeLinejoin: 'round' }),
    hovered && h('line', { x1: hovered.x, x2: hovered.x, y1: 0, y2: CHART_HEIGHT, stroke: 'var(--muted-foreground)', strokeDasharray: '2 2' }),
    hovered && h('circle', { cx: hovered.x, cy: hovered.y, r: 3, fill: 'var(--background)', stroke: 'var(--primary)' }));
  }

  function SpeedCard({ speed, all, helpers }) {
    const { h, R, uiText, tokens, formatLatency, language } = helpers;
    const [hoveredIndex, setHovered] = R.useState(null);
    const { points, averageY } = chartPoints(speed.history, speed.tps);
    const hovered = points.find(point => point.idx === hoveredIndex);
    const detail = hovered || points.at(-1);
    const estimated = speed.mode === 'effective';
    const detailMode = estimated ? uiText('整包', 'End-to-end') : uiText('流式', 'Stream');
    const headlineRate = rate(hovered?.tps ?? speed.tps);
    const displayRate = estimated && headlineRate !== missing ? `~${headlineRate}` : headlineRate;
    const headline = hovered ? `#${hovered.idx} ${displayRate}` : displayRate;
    const meta = hovered ? [all && hovered.model, timeLabel(hovered.timestampMs, language)].filter(Boolean).join(' · ')
      : speed.sampleCount ? uiText(`近 ${speed.sampleCount} 次`, `Last ${speed.sampleCount}`) : '';
    return h('div', { className: 'agy-spark-card', 'data-testid': 'agy-throughput-sparkline' },
      h('div', { className: 'agy-spark-head', 'data-pt-tip': estimated ? detailMode : uiText('输出 Token ÷ 流式时间，不含首字等待', 'Output tokens ÷ streaming time; excludes first-token wait') },
        h('strong', { className: 'agy-spark-val' }, headline), h('span', { className: 'agy-spark-meta', title: meta }, meta)),
      points.length >= 2 && h(SpeedPlot, { points, averageY, hovered, setHovered, title: uiText('速度历史', 'Speed history'), h }),
      detail && h('div', { className: 'agy-spark-detail' },
        h('span', null, `${uiText('输出', 'Output')} ${tokens(detail.outputTokens)}`),
        detail.ttftMs != null && h('span', null, `TTFT ${formatLatency(detail.ttftMs)}`),
        detail.retries > 0 && h('span', { className: 'agy-spark-tag', 'data-tone': 'warn' }, `${uiText('重试', 'Retries')} ${detail.retries}`),
        h('span', { className: 'agy-spark-tag' }, detailMode)));
  }

  function MetricRow({ label, value, tip, id, helpers }) {
    const { h } = helpers;
    return h('div', { className: 'flex items-center justify-between gap-2 px-2 py-1 text-compact tabular-nums',
      'data-testid': id, 'data-pt-tip': tip, tabIndex: tip ? 0 : undefined },
      h('span', { className: 'text-muted-foreground' }, label), h('span', { className: 'text-foreground whitespace-nowrap' }, value));
  }

  function CacheRows({ calls, percent, all, helpers }) {
    const { h, R, uiText, tokens, ChevronIcon, language } = helpers;
    const [expanded, setExpanded] = R.useState(false);
    return h(R.Fragment, null,
      h('button', { type: 'button', className: 'agy-stats-models-toggle', 'data-testid': 'agy-stats-cache-row',
        'aria-expanded': expanded, disabled: !calls.length, onClick: () => setExpanded(!expanded) },
        h('span', { className: 'inline-flex items-center gap-1' },
          calls.length > 0 && h('span', { className: 'agy-ctx-chevron', 'aria-hidden': true }, ChevronIcon()),
          uiText('缓存命中', 'Cache hit')),
        h('span', { className: 'text-foreground tabular-nums' }, percentage(percent))),
      expanded && calls.length > 0 && h('div', { className: 'agy-lab-call-list', 'data-testid': 'agy-lab-cache-calls' },
        ...calls.slice(0, 20).map(call => h('div', { key: call.idx, className: 'agy-stats-model-row text-compact', tabIndex: 0,
          'data-pt-tip': uiText(`新增 ${tokens(call.inputTokens)} · 缓存 ${tokens(call.cacheReadTokens)} · 输出 ${tokens(call.outputTokens)}`,
            `Fresh ${tokens(call.inputTokens)} · Cached ${tokens(call.cacheReadTokens)} · Output ${tokens(call.outputTokens)}`) },
        h('span', { className: 'truncate text-muted-foreground' }, [timeLabel(call.timestampMs, language) || `#${call.idx}`, all && call.shortName].filter(Boolean).join(' · ')),
        h('span', { className: 'shrink-0' }, percentage(call.cacheHitPercent))))));
  }

  function ModelBreakdown({ models, selectable, select, helpers }) {
    const { h, uiText, tokens, moneyText } = helpers;
    if (!models.length) return null;
    return h('div', { className: 'agy-stats-models-list', 'data-testid': 'agy-lab-model-breakdown' },
      ...models.map(model => {
        const role = roleLabel(model.role, uiText);
        const calls = uiText(`${model.calls} 次`, `${model.calls} reqs`);
        const source = model.source || (model.isExternal ? uiText('外部', 'External') : '');
        const details = [role, source && !model.shortName.endsWith(` · ${source}`) && source, calls].filter(Boolean).join(' · ');
        const tip = [model.fullName, details, rate(model.tps), `${tokens(model.totalTokens)} Token`,
          model.unpricedCalls > 0 && uiText(`${model.unpricedCalls} 次未计价`, `${model.unpricedCalls} unpriced`)].filter(Boolean).join('\n');
        return h(selectable ? 'button' : 'div', { key: model.key, type: selectable ? 'button' : undefined,
          onClick: selectable ? () => select(model.key) : undefined, tabIndex: selectable ? undefined : 0,
          className: `agy-stats-model-row text-compact${selectable ? ' agy-lab-button-row' : ''}`, 'data-pt-tip': tip },
          h('span', { className: 'flex flex-col min-w-0' },
            h('span', { className: 'truncate' }, model.shortName), h('span', { className: 'truncate text-muted-foreground' }, details)),
          h('span', { className: 'flex flex-col text-right whitespace-nowrap shrink-0' },
            h('span', null, model.costUsd == null ? tokens(model.totalTokens) : moneyText(model.costUsd)),
            model.tps != null && h('span', { className: 'text-muted-foreground' }, `${model.mode === 'effective' ? '~' : ''}${rate(model.tps)}`)));
      }));
  }

  function MoreStats({ totals, all, helpers }) {
    const { h, uiText, tokens, duration, row, k0 } = helpers;
    return h(k0, { trigger: uiText('更多统计', 'More statistics'), defaultExpanded: false },
      all && row('轮次 / 步数', `${totals.turnCount ?? 0} / ${totals.stepCount ?? 0}`, 'turns'),
      row('输入', tokens(totals.inputTokens), 'input'), row('缓存读取', tokens(totals.cacheReadTokens), 'cache-tokens'),
      row('思考 Token', tokens(totals.thinkingTokens), 'thinking'),
      row('请求次数', String(totals.requestCount), 'requests'), row('错误次数', String(totals.errorCount), 'errors'),
      totals.retryCount > 0 && row(uiText('自动重试', 'Auto retries'), String(totals.retryCount), 'retries'),
      all && row('工具调用', String(totals.toolCount ?? 0), 'tool-count'),
      all && row('模型用时', duration(totals.modelTimeMs), 'model'),
      all && row('工具用时', duration(totals.toolTimeMs), 'tools'));
  }

  function ScopedMetrics({ view, calls, external, all, helpers }) {
    const { h, R, t, uiText, tokens, moneyText, formatLatency, row } = helpers;
    const { speed, context, totals, cost } = view;
    const costUsd = all ? cost.totalUsd : view.costUsd;
    const unpriced = all ? cost.unpricedCalls : view.unpricedCalls;
    const costTip = [external && uiText('等价 API 费用，不代表实际账单', 'Equivalent API cost, not the actual bill'),
      cost?.cacheSavingsUsd > 0 && uiText(`缓存预估节省 ${moneyText(cost.cacheSavingsUsd)}`, `Est. cache savings ${moneyText(cost.cacheSavingsUsd)}`),
      unpriced > 0 && uiText(`${unpriced} 次未收录费率`, `${unpriced} requests without rates`)].filter(Boolean).join('\n');
    const outputTip = totals.thinkingTokens > 0 ? uiText(`含思考 ${tokens(totals.thinkingTokens)} Token`, `Includes ${tokens(totals.thinkingTokens)} thinking tokens`) : undefined;
    return h(R.Fragment, null,
      speed.peakTps != null && row('峰值速度', `${speed.mode === 'effective' ? '~' : ''}${rate(speed.peakTps)}`, 'peak'),
      speed.lastTps != null && row('最近速度', `${speed.mode === 'effective' ? '~' : ''}${rate(speed.lastTps)}`, 'latest'),
      context?.usedTokens > 0 && h(MetricRow, { label: t('上下文窗口'),
        value: context.usedPercent == null ? contextSize(context, tokens) : `${contextSize(context, tokens)} (${percentage(context.usedPercent)})`,
        tip: all ? undefined : compactionTip(context, uiText), helpers }),
      row('累计 Token', tokens(totals.totalTokens), 'tokens'),
      h(MetricRow, { label: t('输出'), value: tokens(totals.outputTokens), tip: outputTip, helpers }),
      h(CacheRows, { calls, percent: totals.cacheHitPercent, all, helpers }),
      h(MetricRow, { label: t('首 Token 延迟'), value: formatLatency(speed.ttftMs), helpers,
        tip: speed.ttftMedianMs != null ? uiText(`近期中位 ${formatLatency(speed.ttftMedianMs)}`, `Recent median ${formatLatency(speed.ttftMedianMs)}`) : undefined }),
      (costUsd != null || unpriced > 0) && h(MetricRow, { label: t('API 参考费用'), id: 'agy-stats-cost-row',
        value: costUsd == null ? missing : moneyText(costUsd), tip: costTip, helpers }));
  }

  function LabSpeedCard({ liveData, labCompactBadge, subagentSummary, helpers }) {
    const { h, R, t } = helpers;
    const [selected, select] = R.useState(null);
    const { models, overall, recentCalls } = liveData.labSpeed;
    const model = models.length >= 2 ? models.find(item => item.key === selected) : null;
    const view = model || overall;
    const calls = model ? model.recentCalls : recentCalls;
    const external = model ? model.isExternal : models.some(item => item.isExternal);
    return h('div', { className: 'flex flex-col pb-0.5', 'data-testid': 'agy-session-stats' },
      h('div', { className: 'px-2 pt-1.5 pb-1 flex items-center justify-between gap-2 text-compact font-medium text-muted-foreground' },
        t('会话统计'), labCompactBadge),
      h(ModelSwitcher, { models, selected: model?.key ?? null, select, helpers }),
      h(SpeedCard, { key: model?.key ?? '', speed: view.speed, all: !model, helpers }),
      h(ScopedMetrics, { view, calls, external, all: !model, helpers }),
      !model && h(ModelBreakdown, { models: overall.breakdown, selectable: models.length >= 2, select, helpers }),
      h(MoreStats, { totals: view.totals, all: !model, helpers }),
      subagentSummary);
  }

  function resolveComposerSpeed(data) {
    const timed = (data?.labSpeed?.models || []).filter(model => model?.speed?.tps != null);
    const planner = timed.find(model => model.role === 'planner');
    const executor = timed.find(model => model.role === 'executor');
    const pair = planner && executor ? [planner, executor] : timed.slice(0, 2);
    const dual = pair.length === 2 ? pair.map(({ shortName, role, active, speed }) => ({
      shortName, role, active: Boolean(active), tps: speed.tps, mode: speed.mode,
    })) : null;
    const overall = data?.labSpeed?.overall?.speed;
    const tps = overall?.tps ?? data?.telemetry?.tps ?? null;
    const iconTps = (dual?.find(model => model.active) ?? dual?.[0])?.tps ?? tps;
    return { tps, mode: overall?.mode ?? null, iconTps, dual };
  }

  function composerSpeedSignature(data) {
    const { dual, mode, tps } = resolveComposerSpeed(data);
    return dual ? JSON.stringify(dual) : `${mode || ''}:${tps ?? ''}`;
  }

  const modelSpeedText = model => `${model.mode === 'effective' ? '~' : ''}${model.tps}`;

  function composerSpeedTooltip({ dual }, uiText) {
    return dual?.map(model => {
      const name = [roleLabel(model.role, uiText), model.shortName].filter(Boolean).join(' ');
      return `${name}${uiText('：', ': ')}${modelSpeedText(model)} tok/s`;
    }).join(' · ');
  }

  function speedTone(tps, muted) {
    if (muted || tps == null) return undefined;
    if (tps >= 60) return 'var(--success)';
    return tps < 25 ? 'var(--warning)' : undefined;
  }

  function renderComposerSpeedLabel(info, { h, muted, uiText }) {
    const base = 'text-sm tabular-nums agy-composer-label';
    if (!info.dual) {
      const text = rate(info.tps);
      const label = info.mode === 'effective' ? uiText(`约 ${text}`, `~${text}`) : text;
      return h('span', { className: base }, label);
    }
    const [primary, secondary] = info.dual;
    const speed = (model, key) => {
      const color = speedTone(model.tps, muted);
      return h('span', { style: color ? { color } : undefined, 'data-testid': `agy-composer-speed-${key}` }, modelSpeedText(model));
    };
    return h('span', { className: `inline-flex items-center gap-1 ${base}`, 'data-testid': 'agy-composer-speed-dual' },
      speed(primary, 'primary'),
      h('span', { style: { color: 'color-mix(in srgb, var(--muted-foreground) 50%, transparent)', fontSize: '0.85em' }, 'aria-hidden': true }, '/'),
      speed(secondary, 'secondary'),
      h('span', { className: 'text-muted-foreground', style: { fontSize: '0.85em' } }, 'tok/s'));
  }

  globalThis.__agyLabComposerSpeed = {
    resolve: resolveComposerSpeed, signature: composerSpeedSignature, tooltip: composerSpeedTooltip, renderLabel: renderComposerSpeedLabel,
  };
  globalThis.__agyLabSpeedCard = LabSpeedCard;
})();
