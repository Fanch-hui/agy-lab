'use strict';

// Shared ChatGPT subscription quota state and per-account local usage tracking (pure Node).
// Combines forward-compatible SIWC rate-limit headers, optional email-matched local Codex
// bridge snapshots, and local 5h/7d token counters without storing any credentials.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CHATGPT_USAGE_URL = 'https://chatgpt.com/settings/usage';
const FIVE_HOUR_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAY_MS = 7 * 24 * 60 * 60 * 1000;
const BUCKET_MS = 15 * 60 * 1000;
const HEADER_QUOTA_TTL_MS = 15 * 60 * 1000;
const LIMIT_HIT_TTL_MS = FIVE_HOUR_MS;
const LIMIT_EXCEEDED_CODES = new Set([
  'subscription_sharing_usage_limit_exceeded',
  'subscription_sharing_v2_usage_limit_exceeded',
]);
const LIVE_SOURCES = new Set(['wham-oauth', 'codex-bridge']);
const PLAN_TYPE_RE = /^[a-z0-9_-]{1,32}$/i;

function normalizeEmail(value) {
  if (typeof value !== 'string') return '';
  const clean = value.trim().toLowerCase();
  return clean.includes('@') && clean.length <= 254 ? clean : '';
}

function normalizePlanType(value) {
  if (typeof value !== 'string') return null;
  const clean = value.trim().toLowerCase();
  return PLAN_TYPE_RE.test(clean) ? clean : null;
}

function normalizeTimestampSeconds(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.floor(num > 1e11 ? num / 1000 : num);
}

function normalizeWindow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let remainingFraction;
  if (Number.isFinite(raw.remainingFraction)) {
    remainingFraction = Math.max(0, Math.min(1, Number(raw.remainingFraction)));
  } else if (Number.isFinite(raw.usedPercent)) {
    remainingFraction = Math.max(0, Math.min(1, 1 - Number(raw.usedPercent) / 100));
  } else {
    return null;
  }
  const resetsAt = normalizeTimestampSeconds(raw.resetsAt);
  const windowMinutes = Number.isFinite(raw.windowMinutes) && raw.windowMinutes > 0
    ? Math.round(Number(raw.windowMinutes)) : null;
  return { remainingFraction, resetsAt, ...(windowMinutes ? { windowMinutes } : {}) };
}

function isLiveWindow(win, nowMs) {
  if (!win || !Number.isFinite(win.remainingFraction)) return false;
  return !win.resetsAt || win.resetsAt * 1000 > nowMs;
}

function normalizeCachedQuota(entry, fallbackAt) {
  if (!entry || typeof entry !== 'object' || !LIVE_SOURCES.has(entry.source)) return null;
  const fiveHour = normalizeWindow(entry.fiveHour);
  const weekly = normalizeWindow(entry.weekly);
  if (!fiveHour && !weekly) return null;
  const observedAt = Number.isFinite(entry.observedAt) && entry.observedAt > 0
    ? Math.floor(entry.observedAt) : fallbackAt;
  const email = normalizeEmail(entry.email);
  const planType = normalizePlanType(entry.planType);
  return {
    source: entry.source,
    ...(email ? { email } : {}),
    ...(planType ? { planType } : {}),
    ...(fiveHour ? { fiveHour } : {}),
    ...(weekly ? { weekly } : {}),
    ...(entry.limitReached ? { limitReached: true } : {}),
    observedAt,
  };
}

function isLiveCachedWindow(win, observedAt, at) {
  if (!isLiveWindow(win, at)) return false;
  return Boolean(win.resetsAt) || (at - observedAt < FIVE_HOUR_MS);
}

function resolveCachedQuota(cached, { email, whamAuth, codexEnabled, codexMismatch, bridgeStatus, at }) {
  if (!cached || typeof cached !== 'object' || !LIVE_SOURCES.has(cached.source)) return null;
  const observedAt = Number(cached.observedAt) || 0;
  if (observedAt <= 0 || at - observedAt >= SEVEN_DAY_MS) return null;
  const cachedEmail = normalizeEmail(cached.email);
  if (cached.source === 'wham-oauth') {
    if (whamAuth?.status !== 'connected') return null;
    if (cachedEmail && email && cachedEmail !== email) return null;
  } else {
    if (!codexEnabled || codexMismatch) return null;
    if (bridgeStatus !== 'idle' && bridgeStatus !== 'ready') return null;
    if (!email || !cachedEmail || cachedEmail !== email) return null;
  }
  const fiveHour = isLiveCachedWindow(cached.fiveHour, observedAt, at) ? cached.fiveHour : null;
  const weekly = isLiveCachedWindow(cached.weekly, observedAt, at) ? cached.weekly : null;
  if (!fiveHour && !weekly) return null;
  return {
    source: cached.source,
    fiveHour,
    weekly,
    planType: normalizePlanType(cached.planType),
    limitReached: Boolean(cached.limitReached),
    observedAt,
  };
}

function readHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return Array.isArray(value) ? value[0] : value;
  }
  return null;
}

function parseRetryAfterSeconds(raw, nowMs) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Math.ceil(Number(trimmed));
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return null;
  const delta = Math.ceil((parsed - nowMs) / 1000);
  return delta > 0 ? delta : null;
}

// Forward-compatible parser for rate-limit/quota headers on SIWC responses.
function parseSiwcQuotaHeaders(headers, nowMs = Date.now()) {
  if (!headers) return null;
  const planType = normalizePlanType(
    readHeader(headers, 'x-codex-plan-type') ?? readHeader(headers, 'x-chatgpt-plan-type'),
  );
  const retryAfterSec = parseRetryAfterSeconds(readHeader(headers, 'retry-after'), nowMs);
  const result = {};
  for (const slot of ['primary', 'secondary']) {
    const usedRaw = readHeader(headers, `x-codex-${slot}-used-percent`);
    const used = usedRaw === null ? NaN : Number(usedRaw);
    if (!Number.isFinite(used)) continue;
    const windowRaw = readHeader(headers, `x-codex-${slot}-window-minutes`);
    const windowMinutes = windowRaw === null ? NaN : Number(windowRaw);
    const resetAtRaw = readHeader(headers, `x-codex-${slot}-reset-at`);
    const resetAfterRaw = readHeader(headers, `x-codex-${slot}-reset-after-seconds`);
    let resetsAt = normalizeTimestampSeconds(resetAtRaw);
    if (!resetsAt && resetAfterRaw !== null) {
      const after = Number(resetAfterRaw);
      if (Number.isFinite(after) && after > 0) resetsAt = Math.floor(nowMs / 1000 + after);
    }
    const key = windowMinutes === 300 ? 'fiveHour'
      : windowMinutes === 10080 ? 'weekly'
        : (slot === 'primary' && !result.fiveHour ? 'fiveHour' : !result.weekly ? 'weekly' : '');
    if (!key || result[key]) continue;
    result[key] = normalizeWindow({
      usedPercent: used,
      resetsAt,
      windowMinutes: Number.isFinite(windowMinutes) && windowMinutes > 0 ? windowMinutes : undefined,
    });
  }
  if (planType) result.planType = planType;
  if (retryAfterSec) result.retryAfterSec = retryAfterSec;
  return Object.keys(result).length ? result : null;
}

function emptyUsageWindow() {
  return { requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, fastRequests: 0 };
}

function summarizeBuckets(buckets, nowMs) {
  const window5h = emptyUsageWindow();
  const window7d = emptyUsageWindow();
  if (!buckets || typeof buckets !== 'object') return { window5h, window7d };
  const cutoff5h = nowMs - FIVE_HOUR_MS;
  const cutoff7d = nowMs - SEVEN_DAY_MS;
  for (const [key, entry] of Object.entries(buckets)) {
    const start = Number(key);
    if (!Number.isFinite(start) || !entry || typeof entry !== 'object') continue;
    const end = start + BUCKET_MS;
    if (end <= cutoff7d) continue;
    const add = target => {
      target.requests += Number(entry.r) || 0;
      target.inputTokens += Number(entry.in) || 0;
      target.cachedTokens += Number(entry.c) || 0;
      target.outputTokens += Number(entry.out) || 0;
      target.fastRequests += Number(entry.fast) || 0;
    };
    add(window7d);
    if (end > cutoff5h) add(window5h);
  }
  return { window5h, window7d };
}

function pruneBuckets(buckets, nowMs) {
  const cutoff = nowMs - SEVEN_DAY_MS - BUCKET_MS;
  const kept = {};
  for (const [key, entry] of Object.entries(buckets || {})) {
    const start = Number(key);
    if (Number.isFinite(start) && start >= cutoff && entry && typeof entry === 'object') kept[key] = entry;
  }
  return kept;
}

function isFastTier(serviceTier) {
  return ['fast', 'priority', 'ultrafast', 'ultra-fast'].includes(String(serviceTier || '').toLowerCase());
}

function formatPlanLabel(planType) {
  const clean = normalizePlanType(planType);
  if (!clean) return '';
  if (clean === 'prolite') return 'Pro Lite';
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

function formatTokensCompact(tokens) {
  const n = Number(tokens) || 0;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(n));
}

function formatResetCountdown(resetsAtSec, nowMs = Date.now(), lang = 'zh') {
  if (!Number.isFinite(resetsAtSec) || resetsAtSec <= 0) return '';
  const diffMs = resetsAtSec * 1000 - nowMs;
  if (diffMs <= 0) return lang === 'en' ? '<1m' : '<1分钟';
  const totalMins = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMins / 1440);
  const hours = Math.floor((totalMins % 1440) / 60);
  const mins = totalMins % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return mins > 0 ? `${mins}m` : '<1m';
}

function createChatgptQuotaStore({ file, lock, now = Date.now } = {}) {
  const withLock = lock ? fn => lock(file, fn) : fn => fn();

  function emptyState() {
    return { version: 1, codexBridgeEnabled: true, accounts: {} };
  }

  function readState() {
    if (!file) return emptyState();
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed?.version !== 1 || !parsed.accounts || typeof parsed.accounts !== 'object') return emptyState();
      return {
        version: 1,
        codexBridgeEnabled: parsed.codexBridgeEnabled !== false,
        accounts: parsed.accounts,
      };
    } catch {
      return emptyState();
    }
  }

  function writeState(state) {
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(state) + '\n', { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  function mutate(fn) {
    return withLock(() => {
      const state = readState();
      const result = fn(state);
      writeState(state);
      return result;
    });
  }

  function getSettings() {
    return { codexBridgeEnabled: readState().codexBridgeEnabled };
  }

  function setCodexBridgeEnabled(enabled) {
    const value = Boolean(enabled);
    return mutate(state => {
      state.codexBridgeEnabled = value;
      return { codexBridgeEnabled: value };
    });
  }

  function recordGeneration({
    accountId, usage, serviceTier, headers, limitHit = false, at = now(),
  } = {}) {
    if (typeof accountId !== 'string' || !accountId) return null;
    const headerInfo = parseSiwcQuotaHeaders(headers, at);
    const inputTokens = Number(usage?.promptTokenCount) || 0;
    const cachedTokens = Number(usage?.cachedContentTokenCount) || 0;
    // The provider's total output already includes reasoning; use the known subset if no total was reported.
    const outputTokens = Number(usage?.outputTokenCount ?? usage?.thoughtsTokenCount) || 0;
    const hasUsage = inputTokens > 0 || outputTokens > 0 || cachedTokens > 0;
    return mutate(state => {
      const rec = state.accounts[accountId] ??= { buckets: {} };
      rec.buckets = pruneBuckets(rec.buckets, at);
      if (hasUsage || !limitHit) {
        const bucketKey = String(Math.floor(at / BUCKET_MS) * BUCKET_MS);
        const bucket = rec.buckets[bucketKey] ??= { r: 0, in: 0, c: 0, out: 0, fast: 0 };
        bucket.r += 1;
        bucket.in += inputTokens;
        bucket.c += cachedTokens;
        bucket.out += outputTokens;
        if (isFastTier(serviceTier)) bucket.fast += 1;
      }
      if (headerInfo?.planType) rec.planType = headerInfo.planType;
      if (headerInfo?.fiveHour || headerInfo?.weekly) {
        rec.headerQuota = {
          ...(headerInfo.fiveHour ? { fiveHour: headerInfo.fiveHour } : {}),
          ...(headerInfo.weekly ? { weekly: headerInfo.weekly } : {}),
          observedAt: at,
        };
      }
      if (limitHit) {
        rec.limitHitAt = at;
        if (headerInfo?.retryAfterSec) rec.limitRetryAt = at + headerInfo.retryAfterSec * 1000;
        else delete rec.limitRetryAt;
      } else if (hasUsage) {
        delete rec.limitHitAt;
        delete rec.limitRetryAt;
      }
      return rec;
    });
  }

  function removeAccount(accountId) {
    if (typeof accountId !== 'string' || !accountId) return;
    return mutate(state => {
      delete state.accounts[accountId];
    });
  }

  function syncCachedQuotas({ save = [], clearAccountWham = [], clearAllCodex = false } = {}) {
    if (!save.length && !clearAccountWham.length && !clearAllCodex) return false;
    return withLock(() => {
      const state = readState();
      const at = now();
      let changed = false;
      if (clearAllCodex) {
        for (const rec of Object.values(state.accounts)) {
          if (rec?.cachedQuota?.source === 'codex-bridge') {
            delete rec.cachedQuota;
            changed = true;
          }
        }
      }
      for (const id of clearAccountWham) {
        const rec = state.accounts[id];
        if (rec?.cachedQuota?.source === 'wham-oauth') {
          delete rec.cachedQuota;
          changed = true;
        }
      }
      for (const item of save) {
        if (!item?.accountId) continue;
        const normalized = normalizeCachedQuota(item, at);
        if (!normalized) continue;
        const rec = state.accounts[item.accountId] ??= { buckets: {} };
        if (JSON.stringify(rec.cachedQuota ?? null) !== JSON.stringify(normalized)) {
          rec.cachedQuota = normalized;
          if (normalized.planType && rec.planType !== normalized.planType) rec.planType = normalized.planType;
          changed = true;
        }
      }
      if (changed) writeState(state);
      return changed;
    });
  }

  function summarizeAccount(account, codexSnapshot = null, at = now(), state = readState(), oauthData = null, options = {}) {
    const rec = state.accounts?.[account.id] || {};
    const email = normalizeEmail(account.account?.email);
    const localUsage = summarizeBuckets(rec.buckets, at);

    const headerFresh = rec.headerQuota && (at - (rec.headerQuota.observedAt || 0) < HEADER_QUOTA_TTL_MS);
    const headerFive = headerFresh && isLiveWindow(rec.headerQuota.fiveHour, at) ? rec.headerQuota.fiveHour : null;
    const headerWeek = headerFresh && isLiveWindow(rec.headerQuota.weekly, at) ? rec.headerQuota.weekly : null;

    const whamSnap = oauthData?.snapshots?.[account.id] || null;
    const whamAuth = oauthData?.authStates?.[account.id] || null;
    const whamFive = isLiveWindow(whamSnap?.fiveHour, at) ? whamSnap.fiveHour : null;
    const whamWeek = isLiveWindow(whamSnap?.weekly, at) ? whamSnap.weekly : null;

    const codexEmail = normalizeEmail(codexSnapshot?.email);
    const codexMatches = Boolean(email && codexEmail && email === codexEmail);
    const codexMismatch = Boolean(email && codexEmail && email !== codexEmail);
    const codexFive = codexMatches && isLiveWindow(codexSnapshot?.fiveHour, at) ? codexSnapshot.fiveHour : null;
    const codexWeek = codexMatches && isLiveWindow(codexSnapshot?.weekly, at) ? codexSnapshot.weekly : null;

    let source = 'local-only';
    let fiveHour = null;
    let weekly = null;
    let observedAt = null;
    let cachedLive = null;
    if (headerFive || headerWeek) {
      source = 'siwc-header';
      fiveHour = headerFive;
      weekly = headerWeek;
      observedAt = rec.headerQuota.observedAt;
    } else if (whamFive || whamWeek) {
      source = 'wham-oauth';
      fiveHour = whamFive;
      weekly = whamWeek;
      observedAt = whamSnap.observedAt ?? at;
    } else if (codexFive || codexWeek) {
      source = 'codex-bridge';
      fiveHour = codexFive;
      weekly = codexWeek;
      observedAt = codexSnapshot.observedAt ?? at;
    } else {
      cachedLive = resolveCachedQuota(rec.cachedQuota, {
        email,
        whamAuth,
        codexEnabled: state.codexBridgeEnabled !== false,
        codexMismatch,
        bridgeStatus: options?.bridgeStatus,
        at,
      });
      if (cachedLive) {
        source = cachedLive.source;
        fiveHour = cachedLive.fiveHour;
        weekly = cachedLive.weekly;
        observedAt = cachedLive.observedAt;
      }
    }

    const planType = normalizePlanType(whamSnap?.planType)
      || (codexMatches && normalizePlanType(codexSnapshot?.planType))
      || cachedLive?.planType
      || normalizePlanType(rec.planType);
    const limitHitActive = Number.isFinite(rec.limitHitAt) && (at - rec.limitHitAt < LIMIT_HIT_TTL_MS)
      && (!Number.isFinite(rec.limitRetryAt) || rec.limitRetryAt > at);
    const cachedLimitHit = cachedLive?.limitReached && (at - cachedLive.observedAt < LIMIT_HIT_TTL_MS)
      ? cachedLive.observedAt : null;

    return {
      accountId: account.id,
      active: Boolean(account.active),
      email: account.account?.email || null,
      status: account.status,
      sharing: Boolean(account.sharing),
      source,
      planType,
      planLabel: formatPlanLabel(planType),
      fiveHour,
      weekly,
      observedAt,
      limitHitAt: limitHitActive ? rec.limitHitAt : (whamSnap?.limitReached ? (whamSnap.observedAt ?? at) : cachedLimitHit),
      limitRetryAt: limitHitActive && Number.isFinite(rec.limitRetryAt) ? rec.limitRetryAt : null,
      codexAccountMismatch: source === 'local-only' && codexMismatch,
      quotaAuthStatus: whamAuth?.status || 'disconnected',
      quotaAuthError: whamAuth?.error || '',
      localUsage,
    };
  }

  function summarizeAll(accounts, codexSnapshot = null, at = now(), oauthData = null, options = {}) {
    const state = readState();
    return accounts.map(account => summarizeAccount(account, codexSnapshot, at, state, oauthData, options));
  }

  return {
    getSettings,
    setCodexBridgeEnabled,
    recordGeneration,
    removeAccount,
    syncCachedQuotas,
    summarizeAccount,
    summarizeAll,
    readState,
  };
}

module.exports = {
  CHATGPT_USAGE_URL,
  FIVE_HOUR_MS,
  SEVEN_DAY_MS,
  BUCKET_MS,
  LIMIT_EXCEEDED_CODES,
  createChatgptQuotaStore,
  formatPlanLabel,
  formatResetCountdown,
  formatTokensCompact,
  normalizeEmail,
  normalizePlanType,
  normalizeWindow,
  parseSiwcQuotaHeaders,
};
