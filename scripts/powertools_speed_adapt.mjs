import { cp } from 'node:fs/promises';
import path from 'node:path';

const STATS_START = '    function SessionStatsDetails({ data }) {';
const STATS_ROOT = "      return h('div', { className: 'flex flex-col pb-0.5', 'data-testid': 'agy-session-stats' },";
const SUBAGENT_START = '      const subItems = options.subagentTelemetry && liveData?.conversationId === currentId()';
const COMPACTION_START = '      const statsCw = liveData?.contextWindow || {};';
const SUBAGENT_RENDER = '        subItems.length > 0 && h(R.Fragment, null,\n          separator(\'subagent-stats-separator\'),';
const STATS_END = '\n    }\n\n    function SpeedIcon({ tps }) {';

function between(src, start, end) {
  const from = src.indexOf(start);
  const to = src.indexOf(end, from + start.length);
  if (from < 0 || to < 0 || src.indexOf(start, from + start.length) >= 0) {
    throw new Error(`Agy Powertools adaptation anchor mismatch (${start.trim()})`);
  }
  return src.slice(from, to);
}

function patchStatsCard(src, replaceOnce) {
  const body = between(src, STATS_START, STATS_END);
  const subagentStats = between(body, SUBAGENT_START, COMPACTION_START);
  const badge = between(body, COMPACTION_START, STATS_ROOT);
  const subagentMarkup = body.slice(body.indexOf(SUBAGENT_RENDER));
  if (!subagentMarkup.startsWith(SUBAGENT_RENDER) || !subagentMarkup.endsWith(');')) {
    throw new Error('Agy Powertools adaptation anchor mismatch (subagent summary)');
  }
  const components = `    function SubagentStatsSummary({ liveData }) {
      const stats = liveData?.telemetry || {};
${subagentStats}      return ${subagentMarkup.trimStart().slice(0, -2)};
    }

    function renderLabCompactBadge(liveData) {
${badge}      return labCompactBadge;
    }

`;
  let next = replaceOnce(body, subagentStats + badge, '      const labCompactBadge = renderLabCompactBadge(liveData);\n', 'old stats summary');
  next = replaceOnce(next, subagentMarkup, '        h(SubagentStatsSummary, { liveData }));', 'old stats subagent markup');
  const live = '      const liveData = (data?.conversationId ? stateForConversation(data.conversationId) : null) || data;';
  next = replaceOnce(next, live, `${live}
      if (globalThis.__agyLabManaged && typeof globalThis.__agyLabSpeedCard === 'function' && liveData?.labSpeed) {
        return h(globalThis.__agyLabSpeedCard, {
          key: liveData.conversationId,
          liveData,
          labCompactBadge: renderLabCompactBadge(liveData),
          subagentSummary: h(SubagentStatsSummary, { liveData }),
          helpers: { h, R, t, uiText, tokens, moneyText, formatLatency, duration, row, k0, ChevronIcon, language: options.language }
        });
      }`, 'Lab stats card');
  return replaceOnce(src, body, components + next, 'SessionStatsDetails');
}

const SPEED_CARD_CSS = `      .agy-lab-model-tabs{display:flex;flex-wrap:wrap;align-items:center;gap:3px;margin:2px 8px 6px;padding:3px;border-radius:7px;background:color-mix(in srgb,var(--secondary) 65%,transparent);border:1px solid color-mix(in srgb,var(--border) 65%,transparent)}
      .agy-lab-model-tab{display:inline-flex;align-items:center;gap:3px;min-width:0;max-width:100%;padding:2px 6px;border:0;border-radius:5px;background:transparent;color:var(--muted-foreground);font-size:11px;line-height:1.35;cursor:pointer;white-space:nowrap}
      .agy-lab-model-tab:hover{color:var(--foreground);background:color-mix(in srgb,var(--foreground) 6%,transparent)}
      .agy-lab-model-tab[aria-pressed=true]{background:var(--card,var(--background));color:var(--foreground);font-weight:500;box-shadow:0 1px 2px rgba(0,0,0,.14)}
      .agy-lab-model-tab .agy-spark-tag,.agy-lab-model-pct{flex:none}
      .agy-lab-model-pct{opacity:.75}
      .agy-lab-model-active{width:5px;height:5px;flex:none;border-radius:50%;background:var(--success)}
      .agy-lab-button-row{width:100%;text-align:left;border-radius:5px}
      .agy-lab-button-row:hover{background:var(--secondary)}
      .agy-lab-model-tabs button:focus-visible,.agy-lab-button-row:focus-visible{outline:1px solid var(--primary);outline-offset:-1px}
      .agy-lab-call-list{max-height:10rem;overflow-y:auto;padding-bottom:3px}
`;

function patchAnalytics(src, replaceOnce) {
  src = replaceOnce(src, '...(generationOwners && { turnStepIndexStart: generationOwners.get(g) ?? null })',
    '...(generationOwners && { turnStepIndexStart: generationOwners.get(g) ?? null, modelEnum: g.modelEnum ?? null })',
    'session request model enum');
  return replaceOnce(src, '  const knownExecutionEnum = generations.find(g => g.executionModelEnum)?.executionModelEnum || null;',
    `  const roleEvidence = generationOwners ? (database?.generations || []) : generations;
  const knownExecutionEnum = roleEvidence.find(g => g.executionModelEnum)?.executionModelEnum || null;`, 'session model role evidence');
}

function patchContext(src, replaceOnce) {
  const first = 'const hasProviderUsage = ';
  src = replaceOnce(src, first, "import { modelIdentity } from './dashboard.mjs';\nimport { labSpeedModelKey } from './lab-speed-session.mjs';\n\n" + first, 'context identity imports');
  // A failed generation without provider usage can still record the execution role mapping.
  src = replaceOnce(src, 'roleEvidence.find(g => g.executionModelEnum)', '(generations || []).find(g => g.executionModelEnum)', 'context model role evidence');
  const oldKey = between(src, '    const modelIdentityKey = ', '\n    const prev = map.get(key);');
  return replaceOnce(src, oldKey,
    '    const key = labSpeedModelKey({ model: g.modelName, modelEnum: g.modelEnum, role: inferredRole }, modelIdentity);', 'context model identity');
}

function patchParser(src, replaceOnce) {
  const dashboardImport = "import { isBufferedTailFlush, modelIdentity, resolveRequestSpeed, robustPeakTps, summarizeTtftValues } from './dashboard.mjs';";
  src = replaceOnce(src, dashboardImport, `import { modelIdentity, summarizeTtftValues } from './dashboard.mjs';
import { analyzePureStreamSpeed, isAuxRequest, isBufferedTailFlush } from './lab-speed-core.mjs';
import { labSpeedModelKey } from './lab-speed-session.mjs';`, 'parser speed imports');
  const turnTps = between(src, '    let sumOut = 0, sumDur = 0;', '\n    if (compact) {');
  src = replaceOnce(src, turnTps, '    t.tps = analyzePureStreamSpeed(turnGens).tps;', 'turn speed');
  const sessionTps = between(src, '  const isAuxRequest = ', '\n  return {\n    conversationId, sessions, modelName:');
  src = replaceOnce(src, sessionTps, `  const labSpeedSummary = analyzePureStreamSpeed(requests.filter(r => !isAuxRequest(r)), {
    peakGroup: request => labSpeedModelKey(request, modelIdentity)
  });`, 'session speed');
  return replaceOnce(src, `      tps: generationTimeMs > 0 ? Number((timedOutputTokens * 1000 / generationTimeMs).toFixed(1)) : null,
      peakTps,
      latestTps: speeds.at(-1) ?? null, requestCount: requests.length,`, `      tps: labSpeedSummary.tps, peakTps: labSpeedSummary.peakTps,
      latestTps: labSpeedSummary.lastTps ?? labSpeedSummary.tps, tpsMode: labSpeedSummary.mode,
      requestCount: requests.length,`, 'parser telemetry speed');
}

function patchHost(src, replaceOnce) {
  const entry = "import { walFileStamp } from './database.mjs';";
  src = replaceOnce(src, entry, `${entry}\nimport { buildLabSpeedSession } from './lab-speed-session.mjs';`, 'host speed imports');
  const oldBreakdown = between(src, 'function buildSessionModelBreakdown(', '\n\nexport function pricedSession(');
  src = replaceOnce(src, oldBreakdown, `function buildSessionModelBreakdown(rows) {
  if (rows.length <= 1) return [];
  return rows.map(({ key, fullName, shortName, calls, totalTokens, tps, costUsd }) => ({
    id: key, modelName: fullName, shortName, requestCount: calls, totalTokens, avgTps: tps, costUsd
  })).sort((a, b) => b.totalTokens - a.totalTokens || b.requestCount - a.requestCount || a.shortName.localeCompare(b.shortName));
}`, 'session model breakdown');
  src = replaceOnce(src, `  const modelBreakdown = buildSessionModelBreakdown(requests, rates, pricingOptions);
  return { ...parsed, turns, costUsd: cost(requests), cacheSavingsUsd, modelBreakdown, settings };`,
    `  const labSpeed = buildLabSpeedSession(parsed, { estimateCost, shortModelName, modelIdentity, rates, pricingOptions, cacheSavingsUsd });
  const modelBreakdown = buildSessionModelBreakdown(labSpeed.overall.breakdown);
  return { ...parsed, turns, costUsd: labSpeed.overall.cost.totalUsd ?? (requests.length ? null : 0), cacheSavingsUsd, modelBreakdown, labSpeed, settings };`, 'priced session speed');
  src = replaceOnce(src, "import { isBufferedTailFlush, modelIdentity } from './dashboard.mjs';", "import { modelIdentity } from './dashboard.mjs';", 'host model speed imports');
  return replaceOnce(src, "'native-sidebar-monitor.js', 'native-ui.js'", "'native-sidebar-monitor.js', 'lab-speed-ui.js', 'native-ui.js'", 'renderer bundle');
}

function patchComposerSpeed(src, replaceOnce) {
  src = replaceOnce(src, '      const liveSpeed = stats?.latestTps ?? stats?.tps ?? null;', `      const labComposer = globalThis.__agyLabManaged ? globalThis.__agyLabComposerSpeed : null;
      const labSpeed = labComposer?.resolve(data);
      const liveSpeed = labSpeed ? labSpeed.iconTps : (globalThis.__agyLabManaged ? (data?.labSpeed?.overall?.speed?.tps ?? stats?.tps ?? null) : (stats?.latestTps ?? stats?.tps ?? null));
      const isDualSpeed = Boolean(labSpeed?.dual);
      const speedTip = isDualSpeed ? labComposer.tooltip(labSpeed, uiText) : undefined;`, 'composer speed dial');
  src = replaceOnce(src, "'aria-label': t('会话统计'), 'data-testid': 'agy-speed-stats-trigger',",
    "'aria-label': speedTip || t('会话统计'), 'data-pt-tip': speedTip, 'data-testid': 'agy-speed-stats-trigger',", 'composer speed tooltip');
  src = replaceOnce(src, `            style: { color: speedColor }
          }, h(SpeedIcon, { tps: liveSpeed }), showSpeedLabel ? h('span', { className: 'text-sm tabular-nums agy-composer-label' }, \`\${liveSpeed} tok/s\`) : null)),`,
    `            style: isDualSpeed ? undefined : { color: speedColor }
          }, isDualSpeed ? h('span', { className: 'inline-flex shrink-0', style: { color: speedColor } }, h(SpeedIcon, { tps: liveSpeed })) : h(SpeedIcon, { tps: liveSpeed }),
            showSpeedLabel && (labSpeed ? labComposer.renderLabel(labSpeed, { h, muted: mutedIndicators, uiText }) : h('span', { className: 'text-sm tabular-nums agy-composer-label' }, \`\${liveSpeed} tok/s\`)))),`, 'composer speed labels');
  src = replaceOnce(src, "options.speedStats ? (tel.latestTps ?? tel.tps ?? '') : ''",
    "options.speedStats ? (globalThis.__agyLabManaged ? (globalThis.__agyLabComposerSpeed?.signature(d) ?? `${d.labSpeed?.overall?.speed?.mode || ''}:${d.labSpeed?.overall?.speed?.tps ?? tel.tps ?? ''}`) : (tel.latestTps ?? tel.tps ?? '')) : ''",
    'composer speed render signature');
  // A per-model value can change without changing the rounded session TPS.
  return replaceOnce(src, "        tel.tps ?? '', tel.peakTps ?? '', tel.latestTps ?? '', tel.cacheHitPercent ?? '',",
    "        tel.tps ?? '', tel.peakTps ?? '', tel.latestTps ?? '', tel.cacheHitPercent ?? '',\n        globalThis.__agyLabManaged && options.speedStats ? globalThis.__agyLabComposerSpeed?.signature(r) : '',",
    'composer speed state signature');
}

export async function adaptSpeedCore(libDir, { patchFile, replaceOnce }) {
  await cp(new URL('./lab_speed_core.mjs', import.meta.url), path.join(libDir, 'lab-speed-core.mjs'));
  await cp(new URL('./powertools_speed_ui.js', import.meta.url), path.join(libDir, 'lab-speed-ui.js'));
  const sessionFile = path.join(libDir, 'lab-speed-session.mjs');
  await cp(new URL('./powertools_speed_session.mjs', import.meta.url), sessionFile);
  await patchFile(sessionFile, src => replaceOnce(src, "'./lab_speed_core.mjs'", "'./lab-speed-core.mjs'", 'session adapter core import'));
  await patchFile(path.join(libDir, 'analytics.mjs'), src => patchAnalytics(src, replaceOnce));
  await patchFile(path.join(libDir, 'context.mjs'), src => patchContext(src, replaceOnce));
  await patchFile(path.join(libDir, 'session-parser.mjs'), src => patchParser(src, replaceOnce));
  await patchFile(path.join(libDir, 'native-host.mjs'), src => patchHost(src, replaceOnce));
  await patchFile(path.join(libDir, 'native-ui.js'), src => {
    src = patchStatsCard(src, replaceOnce);
    src = replaceOnce(src,
      'const showOrchestrator = Boolean(cw.hasOrchestrator) && multiModels.length > 1;',
      'const showOrchestrator = Boolean(!(extrasOnly && globalThis.__agyLabManaged && liveData?.labSpeed) && cw.hasOrchestrator) && multiModels.length > 1;',
      'hide duplicate Orchestrator context in Lab speed card');
    const css = '      .agy-stats-model-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:3px 8px 3px 16px;font-variant-numeric:tabular-nums;min-width:0}\n';
    src = replaceOnce(src, css, css + SPEED_CARD_CSS, 'speed card CSS');
    return patchComposerSpeed(src, replaceOnce);
  });
}
