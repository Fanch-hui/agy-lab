import { analyzePureStreamSpeed, isAuxRequest } from './lab_speed_core.mjs';

const RECENT_CALLS = 50;
const ROLE_ORDER = { planner: 0, executor: 1 };
const roleOf = ({ role }) => role === 'execution' ? 'executor' : role === 'planner' ? role : null;
const tokenCount = value => Number.isFinite(value) && value > 0 ? value : 0;
const cachePercent = (input, cached) => input + cached > 0 ? Number((100 * cached / (input + cached)).toFixed(1)) : null;

export function isExternalModelLabel(label) {
  return /^(?:agy-ext-|MODEL_PLACEHOLDER_)|·/i.test(label || '');
}

export function extractExternalSource(label) {
  const separator = label.indexOf('·');
  if (separator < 0) return '';
  return label.slice(separator + 1).trim().replace(/\s+\([^)]*\)$/, '')
    .replace(/^(ChatGPT 订阅) (?:Ultra Fast|Fast)$/i, '$1');
}

function speedView(requests) {
  // The sample may carry caller-owned data; only send the public history and summary.
  const { sample, ...summary } = analyzePureStreamSpeed(requests);
  return summary;
}

function countRequestTokens(requests) {
  let inputTokens = 0, cacheReadTokens = 0, outputTokens = 0, thinkingTokens = 0;
  let errorCount = 0, retryCount = 0;
  for (const call of requests) {
    inputTokens += tokenCount(call.inputTokens);
    cacheReadTokens += tokenCount(call.cacheReadTokens);
    outputTokens += tokenCount(call.outputTokens);
    thinkingTokens += tokenCount(call.thinkingTokens);
    errorCount += Number(Boolean(call.error || call.status === 'error'));
    retryCount += tokenCount(call.retries);
  }
  return {
    inputTokens, cacheReadTokens, outputTokens, thinkingTokens, errorCount, retryCount,
    requestCount: requests.length, totalTokens: inputTokens + cacheReadTokens + outputTokens,
    cacheHitPercent: cachePercent(inputTokens, cacheReadTokens),
  };
}

function summarizeCost(requests, price) {
  let totalUsd = null, nativeUsd = null, externalUsd = null, pricedCalls = 0;
  for (const call of requests) {
    const cost = price(call);
    if (cost == null) continue;
    if (isExternalModelLabel(call.model)) externalUsd = (externalUsd ?? 0) + cost;
    else nativeUsd = (nativeUsd ?? 0) + cost;
    totalUsd = (totalUsd ?? 0) + cost;
    pricedCalls++;
  }
  return { totalUsd, nativeUsd, externalUsd, pricedCalls, unpricedCalls: requests.length - pricedCalls };
}

function modelGroups(requests, keyOf) {
  const groups = new Map();
  for (const call of requests) {
    const key = keyOf(call.model);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(call);
  }
  return groups;
}

function modelViews(groups, contexts, activeModelKey, helpers) {
  const { shortModelName, price } = helpers;
  const views = Array.from(groups, ([key, calls]) => {
    const last = calls.at(-1);
    const fullName = last.model;
    const cost = summarizeCost(calls, price);
    return {
      key, fullName, shortName: shortModelName(fullName), active: key === activeModelKey,
      role: roleOf(calls.findLast(call => roleOf(call)) ?? last), isExternal: isExternalModelLabel(fullName),
      source: extractExternalSource(fullName), calls: calls.length, speed: speedView(calls),
      totals: countRequestTokens(calls), costUsd: cost.totalUsd, pricedCalls: cost.pricedCalls, unpricedCalls: cost.unpricedCalls,
      context: contexts.get(key) ?? { usedTokens: tokenCount(last.inputTokens) + tokenCount(last.cacheReadTokens) },
    };
  });
  const counts = new Map();
  for (const model of views) counts.set(model.shortName, (counts.get(model.shortName) ?? 0) + 1);
  for (const model of views) if (counts.get(model.shortName) > 1) model.shortName = model.key;
  return views.sort((a, b) => (ROLE_ORDER[a.role] ?? 2) - (ROLE_ORDER[b.role] ?? 2));
}

function listRecentCalls(requests, models, keyOf) {
  const shortNames = new Map(models.map(model => [model.key, model.shortName]));
  const offset = Math.max(requests.length - RECENT_CALLS, 0);
  return requests.slice(offset).map((call, index) => {
    const modelKey = keyOf(call.model);
    const { timestampMs, inputTokens, cacheReadTokens, outputTokens, tps, tpsMode, ttftMs } = call;
    return {
      idx: index + offset + 1, timestampMs, modelKey, shortName: shortNames.get(modelKey) ?? call.model,
      isExternal: isExternalModelLabel(call.model), inputTokens, cacheReadTokens, outputTokens,
      cacheHitPercent: cachePercent(tokenCount(inputTokens), tokenCount(cacheReadTokens)), tps, mode: tpsMode, ttftMs,
    };
  }).reverse();
}

function breakdownRow(model) {
  const { key, shortName, fullName, source, isExternal, role, calls, costUsd, unpricedCalls } = model;
  return { key, shortName, fullName, source, isExternal, role, calls, costUsd, unpricedCalls,
    totalTokens: model.totals.totalTokens, tps: model.speed.tps, mode: model.speed.mode };
}

export function buildLabSpeedSession(parsed, { estimateCost, shortModelName, modelIdentity, rates, pricingOptions, cacheSavingsUsd }) {
  const allRequests = parsed.requests || [];
  const requests = allRequests.filter(call => !isAuxRequest(call));
  const keyOf = label => label?.trim() ? modelIdentity(label).id || label.trim().toLowerCase() : '';
  const activeModelKey = keyOf(requests.findLast(call => keyOf(call.model))?.model) || null;
  const contexts = new Map((parsed.contextWindow?.models || []).map(entry => [keyOf(entry.fullName), entry]));
  const costs = new Map(allRequests.map(call => [call, estimateCost(call, rates, pricingOptions)]));
  const price = call => costs.get(call);
  const models = modelViews(modelGroups(requests, keyOf), contexts, activeModelKey, { shortModelName, price });
  return {
    activeModelKey, models, recentCalls: listRecentCalls(requests, models, keyOf),
    overall: {
      speed: speedView(requests), context: parsed.contextWindow,
      totals: { ...countRequestTokens(allRequests), ...parsed.telemetry },
      cost: { ...summarizeCost(allRequests, price), cacheSavingsUsd },
      breakdown: models.map(breakdownRow),
    },
  };
}
