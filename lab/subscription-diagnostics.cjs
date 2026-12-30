'use strict';

// Desktop retains compact, sanitized histories across restarts. Detailed per-run
// inventories and CLI run folders remain separate. Every persisted field is allowlisted.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { FINISH_CATEGORIES, RECOVERY_REASONS } = require('./generation-finish.cjs');

const DAY_MS = 86_400_000;
const FILE_BYTES = 2 * 1024 * 1024;
const LOG_NAME = /^(\d{4}-\d{2}-\d{2})(?:\.1)?\.jsonl$/;
const MAX_ITEMS = 64;
const TOKEN_FIELDS = ['promptTokens', 'cachedTokens', 'outputTokens', 'reasoningTokens'];
const SUBSCRIPTION_COUNTS = [
  'generations', 'postAttempts', 'usageReports', 'unofferedCalls', 'recoveredToolCalls', 'hostKeepalives', 'durationMs',
  'contentsCount', 'matchedPrefixCount', 'systemUpdateBytes', 'unreportedPromptTokens', ...TOKEN_FIELDS,
  'hostOutputLimit', 'providerOutputLimit', 'effectiveOutputLimit', 'thinkingBudget',
  'toolValidationFailures', 'toolCorrectionAttempts',
];
const API_COUNTS = [...SUBSCRIPTION_COUNTS, 'cacheWriteTokens'];
const SUBSCRIPTION_FLAGS = ['cancelled', 'failed', 'sessionSingleTool', 'recoveredTerminal', 'hostRetryHint'];
const STATE_FLAGS = ['visibleOutput', 'reasoningOutput', 'recoveryApplied'];
const API_FLAGS = [...SUBSCRIPTION_FLAGS, ...STATE_FLAGS];
const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const SERVICE_TIERS = new Set(['priority', 'ultrafast']);
const RESETS = new Set(['checkpoint_partial', 'checkpoint_reset', 'rewind_failed', 'large_system_change']);
const STAGES = new Set(['connect', 'awaiting_headers', 'http_response', 'response_stream', 'host_write']);
const RETRIES = new Set(['connect', 'before_response', 'read_reset', 'stream_reset', 'empty_output', 'invalid_tool_args']);
const FAILURE_CODES = new Set(['ECONNRESET']);
const PROTOCOLS = new Set(['chat', 'responses', 'anthropic', 'gemini']);
const PUBLIC_MODEL_PATTERNS = [
  /^deepseek-(?:chat|reasoner|r1|v\d+(?:\.\d+)?(?:-(?:flash|chat|reasoner))?)$/,
  /^(?:gpt-\d{1,2}(?:\.\d{1,2})?(?:-(?:sol|terra|astra|luna|mini|nano|pro|codex(?:-(?:max|mini))?))?|o[1-4](?:-mini|-pro)?|codex-mini-latest)$/,
  /^claude-(?:(?:opus|sonnet|haiku)-\d+(?:[.-]\d+)?(?:-\d{8})?|\d+(?:[.-]\d+)?-(?:opus|sonnet|haiku)(?:-\d{8})?)$/,
  /^gemini-(?:(?:helium|\d+(?:\.\d+)?)(?:-(?:pro|flash(?:-lite)?|ultra|neon|hydrogen|carbon|argon|helium))?)(?:-(?:minimal|low|medium|high|xhigh))?$/,
  /^glm-\d+(?:\.\d+)?$/,
  /^qwen\d+(?:\.\d+)?(?:-(?:max|plus|flash|turbo))?$/,
  /^kimi-k\d+(?:\.\d+)?$/,
  /^minimax-m\d+(?:\.\d+)?$/,
  /^grok-\d+(?:\.\d+)?(?:-(?:mini|fast))?$/,
  /^doubao-seed-\d+(?:\.\d+)?$/,
];
const MODEL_FAMILIES = [
  [/^deepseek(?:-|$)/, 'deepseek'],
  [/^(?:gpt-|o[1-4](?:-|$)|codex-|chatgpt-)/, 'openai'],
  [/^claude(?:-|$)/, 'anthropic'],
  [/^gemini(?:-|$)/, 'google'],
  [/^glm(?:-|$)/, 'zhipu'],
  [/^qwen(?:-|$)/, 'qwen'],
  [/^kimi(?:-|$)/, 'moonshot'],
  [/^minimax(?:-|$)/, 'minimax'],
  [/^grok(?:-|$)/, 'xai'],
  [/^doubao(?:-|$)/, 'doubao'],
];

function safeTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function counts(row, keys) {
  return Object.fromEntries(keys.filter(key => Number.isSafeInteger(row[key]) && row[key] >= 0)
    .map(key => [key, row[key]]));
}

function copyHashes(row, call) {
  if (typeof call.session === 'string' && /^[0-9a-f]{8}$/.test(call.session)) row.session = call.session;
  for (const key of ['system', 'tools']) {
    if (typeof call[key] === 'string' && /^[0-9a-f]{16}$/.test(call[key])) row[key] = call[key];
  }
}

function failureRecords(call) {
  if (!Array.isArray(call.transportFailures)) return undefined;
  return call.transportFailures.slice(0, MAX_ITEMS).map(item => ({
    ...counts(item || {}, ['attempt', 'httpStatus', 'elapsedMs']),
    ...(STAGES.has(item?.stage) && { stage: item.stage }),
    ...(RETRIES.has(item?.retry) && { retry: item.retry }),
    ...(FAILURE_CODES.has(item?.code) && { code: item.code }),
  }));
}

function subscriptionRecord(call) {
  const row = { ...counts(call, SUBSCRIPTION_COUNTS) };
  const at = safeTimestamp(call.at);
  if (at) row.at = at;
  for (const flag of SUBSCRIPTION_FLAGS) if (call[flag] === true) row[flag] = true;
  for (const flag of STATE_FLAGS) if (typeof call[flag] === 'boolean') row[flag] = call[flag];
  if (FINISH_CATEGORIES.has(call.finishCategory)) row.finishCategory = call.finishCategory;
  if (RECOVERY_REASONS.has(call.recoveryReason)) row.recoveryReason = call.recoveryReason;
  copyHashes(row, call);
  if (typeof call.providerModel === 'string' &&
      /^(?:gpt-\d{1,2}(?:\.\d{1,2})?|o\d)(?:-(?:sol|terra|astra|luna|mini|nano|pro))?$/.test(call.providerModel)) {
    row.model = call.providerModel;
  }
  if (['agent', 'checkpoint'].includes(call.requestType)) row.requestType = call.requestType;
  if (EFFORTS.has(call.reasoningEffort)) row.effort = call.reasoningEffort;
  if (SERVICE_TIERS.has(call.requestedServiceTier)) row.requestedServiceTier = call.requestedServiceTier;
  if (RESETS.has(call.stabilityResetReason)) row.stabilityResetReason = call.stabilityResetReason;
  if (Array.isArray(call.attemptUsage)) {
    row.attemptUsage = call.attemptUsage.slice(0, MAX_ITEMS)
      .map(item => counts(item || {}, ['attempt', 'generation', ...TOKEN_FIELDS]));
  }
  const failures = failureRecords(call);
  if (failures?.length) row.failures = failures;
  return row;
}

function modelLeaf(raw) {
  return String(raw || '').trim().toLowerCase().split('/').pop()
    .replace(/^models\//, '').replace(/:[^:]*$/, '').replace(/@.*$/, '');
}

function publicModelName(raw) {
  const leaf = modelLeaf(raw);
  return PUBLIC_MODEL_PATTERNS.some(pattern => pattern.test(leaf)) ? leaf : undefined;
}

function modelFamily(raw) {
  const leaf = modelLeaf(raw);
  return MODEL_FAMILIES.find(([pattern]) => pattern.test(leaf))?.[1] ?? 'other';
}

function modelDigest(raw) {
  if (typeof raw !== 'string' || !raw) return undefined;
  return createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

function protocolOf(call) {
  if (PROTOCOLS.has(call.protocol)) return call.protocol;
  if (!Array.isArray(call.wire)) return undefined;
  for (let index = call.wire.length - 1; index >= 0; index--) {
    const protocol = call.wire[index]?.protocol;
    if (PROTOCOLS.has(protocol)) return protocol;
  }
  return undefined;
}

function attemptRecords(call) {
  if (!Array.isArray(call.wire) || call.wire.length <= 1) return undefined;
  return call.wire.slice(0, MAX_ITEMS).map(attempt => {
    const row = counts(attempt || {}, ['attempt', 'generation', 'maxOutputTokens', 'thinkingBudget', 'outputTokens', 'reasoningTokens']);
    if (PROTOCOLS.has(attempt?.protocol)) row.protocol = attempt.protocol;
    if (FINISH_CATEGORIES.has(attempt?.finishCategory)) row.finishCategory = attempt.finishCategory;
    if (RECOVERY_REASONS.has(attempt?.recoveryReason)) row.recoveryReason = attempt.recoveryReason;
    for (const flag of STATE_FLAGS) if (typeof attempt?.[flag] === 'boolean') row[flag] = attempt[flag];
    return row;
  });
}

function apiRecord(call) {
  const row = { ...counts(call, API_COUNTS) };
  const at = safeTimestamp(call.at);
  if (at) row.at = at;
  if (typeof call.providerModel === 'string' && call.providerModel) {
    row.modelHash = modelDigest(call.providerModel);
    const publicName = publicModelName(call.providerModel);
    if (publicName) row.modelName = publicName;
    row.modelFamily = modelFamily(call.providerModel);
  }
  const protocol = protocolOf(call);
  if (protocol) row.protocol = protocol;
  for (const flag of API_FLAGS) if (typeof call[flag] === 'boolean') row[flag] = call[flag];
  if (FINISH_CATEGORIES.has(call.finishCategory)) row.finishCategory = call.finishCategory;
  if (RECOVERY_REASONS.has(call.recoveryReason)) row.recoveryReason = call.recoveryReason;
  copyHashes(row, call);
  if (['agent', 'checkpoint'].includes(call.requestType)) row.requestType = call.requestType;
  if (EFFORTS.has(call.reasoningEffort)) row.effort = call.reasoningEffort;
  if (SERVICE_TIERS.has(call.requestedServiceTier)) row.requestedServiceTier = call.requestedServiceTier;
  if (RESETS.has(call.stabilityResetReason)) row.stabilityResetReason = call.stabilityResetReason;
  const attempts = attemptRecords(call);
  if (attempts?.length) row.attempts = attempts;
  if (Array.isArray(call.wire) && call.wire.length > MAX_ITEMS) row.attemptsTruncated = true;
  const failures = failureRecords(call);
  if (failures?.length) row.failures = failures;
  return row;
}

function createUsageHistory(directory) {
  const states = [
    { folder: path.join(directory, 'subscription-usage'), format: subscriptionRecord, day: undefined },
    { folder: path.join(directory, 'api-usage'), format: apiRecord, day: undefined },
  ];

  function report(error) {
    console.error('无法写入或清理用量诊断：', error.code || 'INTERNAL_ERROR');
  }

  function prune(state, today) {
    if (!fs.existsSync(state.folder)) return false;
    if (!fs.lstatSync(state.folder).isDirectory()) throw new Error('Invalid usage diagnostics directory');
    const cutoff = new Date(Date.parse(today) - 6 * DAY_MS).toISOString().slice(0, 10);
    for (const entry of fs.readdirSync(state.folder, { withFileTypes: true })) {
      const date = LOG_NAME.exec(entry.name)?.[1];
      if (entry.isFile() && date && date < cutoff) fs.unlinkSync(path.join(state.folder, entry.name));
    }
    state.day = today;
    return true;
  }

  function append(state, call) {
    try {
      const row = state.format(call);
      if (!row.at) throw new Error('Invalid usage diagnostics timestamp');
      const today = row.at.slice(0, 10);
      if (state.day !== today) {
        for (const each of states) {
          try {
            prune(each, today);
          } catch (error) {
            if (each === state) throw error;
            report(error);
          }
        }
        if (!fs.existsSync(state.folder)) fs.mkdirSync(state.folder, { recursive: true, mode: 0o700 });
        if (!fs.lstatSync(state.folder).isDirectory()) throw new Error('Invalid usage diagnostics directory');
        state.day = today;
      }
      const file = path.join(state.folder, today + '.jsonl');
      const line = JSON.stringify(row) + '\n';
      const current = fs.lstatSync(file, { throwIfNoEntry: false });
      if (current && !current.isFile()) throw new Error('Invalid usage diagnostics file');
      if (current && current.size + Buffer.byteLength(line) > FILE_BYTES) {
        fs.renameSync(file, path.join(state.folder, today + '.1.jsonl'));
      }
      fs.appendFileSync(file, line, { mode: 0o600 });
    } catch (error) {
      report(error);
    }
  }

  const today = new Date().toISOString().slice(0, 10);
  for (const state of states) {
    try {
      prune(state, today);
    } catch (error) {
      report(error);
    }
  }
  return {
    appendSubscription: call => append(states[0], call),
    appendApi: call => append(states[1], call),
  };
}

function subscriptionHistory(directory) {
  const history = createUsageHistory(directory);
  return { append: call => history.appendSubscription(call) };
}

function apiHistory(directory) {
  const history = createUsageHistory(directory);
  return { append: call => history.appendApi(call) };
}

module.exports = { subscriptionHistory, apiHistory, createUsageHistory };
