'use strict';

// Serves language-server generation requests for external models. The request is rebuilt
// from the inner Gemini-format body only: the Cloud Code wrapper (project, labels, user agent)
// and every incoming header are dropped, and the provider is called with its own credential.
const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { createNativeStream, writeError } = require('./native-stream.cjs');
const { MODEL_PREFIX, injectCatalogue, resolveVariant } = require('./native-models.cjs');
const { createWireCacheObserver } = require('./wire-cache-observer.cjs');
const { prefixShape, digest } = require('./prefix-shape.cjs');
const { usesResponses, usesAnthropic, usesGemini, isOfficialOpenAI, providerOutputTokensOf } = require('./reasoning.cjs');
const { screenReply, turnPhase, restrictPlanningTools } = require('./unoffered-tools.cjs');
const { createToolValidator } = require('./tool-arguments.cjs');
const { modelFailureMessage } = require('./model-provider-error.cjs');
const { requestServiceTier } = require('./subscription-speed.cjs');
const { LIMIT_EXCEEDED_CODES } = require('./chatgpt-quota.cjs');
const { generateWithOfferedTools } = require('./native-generation.cjs');
const { extractConversationId, declaredToolNames } = require('./external-activity.cjs');
const { normalizeBaseUrl } = require('./provider-wire.cjs');
const { createDeepSeekToolHistory } = require('./deepseek-tool-history.cjs');
const { adaptHistoryAttachments } = require('./history-attachments.cjs');
const { getModelIdleSnapshot } = require('./model-idle.cjs');
const { createHostStreamRetryLedger } = require('./host-retry.cjs');
const { outputTokensWithin, parseOutputTokens } = require('./output-tokens.cjs');

const SUBSCRIPTION_REPLAY_LIMIT_MS = 5 * 60_000;

// Public slots can outlive an account or endpoint change. Scope private state to
// the resolved provider while keeping subscription state stable across token refreshes.
function connectionScope(connection) {
  if (connection.authType === 'siwc') {
    return connection.siwcAccountId ? `siwc:${connection.id}:${connection.siwcAccountId}` : connection.id;
  }
  const identity = [connection.id, normalizeBaseUrl(connection.baseUrl), connection.model, connection.apiKey || ''];
  if (usesAnthropic(connection) || usesGemini(connection)) identity.push(connection.wireApi);
  return `api:${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`;
}

function callableToolNames(request) {
  const calling = request.toolConfig?.functionCallingConfig;
  if (calling?.mode === 'NONE') return new Set();
  if (request.tools == null && !calling?.allowedFunctionNames?.length) return undefined;
  const names = declaredToolNames(request);
  if (!calling?.allowedFunctionNames?.length) return names;
  const requested = new Set(calling.allowedFunctionNames);
  return new Set([...names].filter(name => requested.has(name)));
}

// Sends a stable per-session tool list and system prompt, stating changes after the history.
// Official OpenAI Responses limits callable tools with `allowed_tools`; other providers are
// told which tools are unavailable, and `offered` lets the route screen calls to them.
async function cacheFor(connection, request, effort, stability, scope, requestType, { preserveWarmTools = false } = {}) {
  const { connectionId, stabilityId, sessionId } = scope;
  // Some providers route a conversation's calls to one cache only by a session header
  // (`provider-wire.clientHeaders`); scoping `prompt_cache_key` to the session as well avoids
  // single-key spillover on OpenAI and single-account pinning on relay pools.
  const session = sessionId ? `agy-lab-${digest(connectionId, connection.model, sessionId)}` : undefined;
  const key = session ?? `agy-lab-${digest(connectionId, connection.model)}`;
  const plain = { request, cache: { key, session } };
  if (!stability) return plain;
  const subscription = connection.authType === 'siwc';
  const responses = usesResponses(connection, request, effort);
  const ignorePlainThoughts = responses || usesAnthropic(connection) || usesGemini(connection);
  const serverLimitsTools = !subscription && isOfficialOpenAI(connection) && responses;
  // A request without tools would be handed the whole list with nothing to restrict it,
  // unless a warm checkpoint reuses the active session's tool table with mode NONE.
  if (!serverLimitsTools && !request.tools?.length && requestType !== 'checkpoint') return plain;
  const stable = await stability.apply(stabilityId, request, {
    sessionId, requestType, describeUnavailable: !serverLimitsTools, ignorePlainThoughts, preserveWarmTools,
  });
  if (!stable.allowedTools) return plain;
  return {
    request: stable.request,
    cache: { key, session, allowedTools: serverLimitsTools ? stable.allowedTools : undefined,
      historyUpdates: stable.historyUpdates },
    offered: stable.offered,
    diagnostics: stable.diagnostics,
  };
}

function createNativeRoute({
  listConnections, getConnection, generate, slotTable, signatures, stability,
  onCatalogueSkipped, activity, onSiwcGeneration, onContextUsage, includeOrchestratorExec = false,
}) {
  const observeWire = createWireCacheObserver();
  const hostStreamRetries = createHostStreamRetryLedger();
  const deepSeekHistory = createDeepSeekToolHistory();

  function matches(model) {
    // The host keeps its catalogue until restart. Removed Lab IDs still belong to this route.
    return typeof model === 'string' && model.startsWith(MODEL_PREFIX);
  }

  // Resolves with the provider's token usage and the shape of the cacheable prefix, for diagnosis.
  async function handle(envelope, response, { geminiRest = false, cacheSessionId, cliReferences = geminiRest } = {}) {
    if (response.destroyed || response.writableEnded || response.socket?.destroyed) return;
    const idleTimeoutMs = getModelIdleSnapshot().timeoutMs;
    const controller = new AbortController();
    response.on('close', () => {
      if (!response.writableFinished) controller.abort();
    });
    let variant, connection, connectionId;
    try {
      variant = resolveVariant(envelope.model, listConnections());
      if (!variant) throw new Error('该模型选项已不可用，请重新选择模型。');
      connection = await getConnection(variant.connectionId, controller.signal);
      if (variant.orchestratorExec && connection.wireApi === 'anthropic') {
        connection = { ...connection, contextTokens: variant.contextTokens };
      }
      connectionId = connectionScope(connection);
    } catch (error) {
      if (controller.signal.aborted) return;
      const reason = modelFailureMessage(error, connection?.apiKey);
      writeError(response, 400, variant ? `外部模型 ${variant.label} 无法连接：${reason}` : reason);
      return;
    }
    if (controller.signal.aborted) return;
    const provider = `${connection.model}（${connection.authType === 'siwc' ? 'ChatGPT 订阅' : new URL(connection.baseUrl).host}）`;
    const hostRequest = structuredClone(envelope.request || {});
    const hostOutputLimit = parseOutputTokens(hostRequest.generationConfig?.maxOutputTokens);
    const reportedOutputLimit = providerOutputTokensOf(connection.providerOutputTokens);
    const hostTools = callableToolNames(hostRequest);
    const phase = turnPhase(hostRequest, hostTools);
    const planning = phase === 'planning';
    // Normal agent steps share the catalogue budget, including native handoffs
    // that omit generationConfig or carry the planner's larger limit. Keep
    // smaller explicit limits and leave auxiliary or subscription requests alone.
    if (connection.authType !== 'siwc' &&
        (!envelope.requestType || envelope.requestType === 'agent')) {
      const ceiling = Math.min(variant.outputTokens, reportedOutputLimit ?? variant.outputTokens);
      const config = hostRequest.generationConfig ??= {};
      config.maxOutputTokens = outputTokensWithin(config.maxOutputTokens, ceiling);
    }
    const original = planning ? restrictPlanningTools(hostRequest, hostTools) : hostRequest;
    const hostHasAllowedNames = Boolean(hostRequest.toolConfig?.functionCallingConfig?.allowedFunctionNames?.length);
    const toolValidator = (!envelope.requestType || envelope.requestType === 'agent')
      ? createToolValidator(original, callableToolNames(original)) : undefined;
    const sessionId = geminiRest ? cacheSessionId : original.sessionId;
    // CLI and desktop expose different tool sets even when they use the same connection.
    const cacheScope = variant.orchestratorExec && includeOrchestratorExec ? `executor:${connectionId}` : connectionId;
    const stabilityId = cliReferences ? `cli:${connectionId}` : cacheScope;
    const retryFingerprint = () => digest(stabilityId, connection.model, variant.effort || '',
      variant.serviceTier || '', sessionId || '', original.contents || []);
    let signatureContext, prepared;
    try {
      signatureContext = await signatures.track({
        connectionId, sessionId: cliReferences ? original.sessionId : sessionId, cliReferences,
      }, original.contents);
      adaptHistoryAttachments(original.contents, variant.supportsImages === true);
      prepared = await cacheFor(connection, original, variant.effort, stability,
        { connectionId: cacheScope, stabilityId, sessionId }, envelope.requestType,
        { preserveWarmTools: planning && !hostHasAllowedNames });
    } catch (error) {
      if (controller.signal.aborted) return;
      const reason = error instanceof SyntaxError ? '状态文件不是有效的 JSON' : modelFailureMessage(error, connection.apiKey);
      writeError(response, 500, `无法读取本机模型状态：${reason}`);
      return;
    }
    if (controller.signal.aborted) return;
    const { request, offered, diagnostics, cache } = prepared;
    const lastUpdate = cache.historyUpdates?.at(-1);
    const systemUpdate = lastUpdate?.after === (request.contents?.length ?? 0);
    const result = {
      subscription: connection.authType === 'siwc',
      sessionSingleTool: false,
      // A hashed session marker shows whether Orchestrator sub-calls share one conversation key.
      session: sessionId ? digest(sessionId).slice(0, 8) : null,
      providerModel: connection.model,
      ...(hostOutputLimit !== undefined && { hostOutputLimit }),
      ...(reportedOutputLimit !== undefined && { providerOutputLimit: reportedOutputLimit }),
      reasoningEffort: variant.effort,
      requestType: envelope.requestType,
      // User messages that carry text, which maps each call to the user turn it serves.
      userTurns: (request.contents || []).filter(content => content.role === 'user' &&
        (content.parts || []).some(part => typeof part.text === 'string')).length,
      contentsCount: diagnostics?.contentsCount ?? (original.contents?.length ?? 0),
      ...(diagnostics?.matchedPrefixCount !== undefined ? { matchedPrefixCount: diagnostics.matchedPrefixCount } : {}),
      ...(diagnostics?.stabilityResetReason ? { stabilityResetReason: diagnostics.stabilityResetReason } : {}),
      shape: prefixShape(request),
      systemUpdate,
      ...(systemUpdate ? { systemUpdateBytes: Buffer.byteLength(lastUpdate.text) } : {}),
      requestedServiceTier: requestServiceTier(connection, variant.serviceTier),
      generations: 0, postAttempts: 0, usageReports: 0,
      cacheUsage: { promptTokens: 0, cachedTokens: 0 },
    };
    const startedAt = performance.now();
    const localReplayDeadlineAt = connection.authType === 'siwc'
      ? startedAt + Math.min(SUBSCRIPTION_REPLAY_LIMIT_MS, idleTimeoutMs)
      : undefined;
    let subscriptionReplayDeadlineAt = localReplayDeadlineAt;
    const canStartRetry = () => subscriptionReplayDeadlineAt === undefined || performance.now() < subscriptionReplayDeadlineAt;
    const conversationId = (activity || onContextUsage) && extractConversationId(envelope);
    const allowed = offered ?? (planning ? callableToolNames(original) : hostTools);
    const phaseTools = {};
    const createReply = () => screenReply(allowed, {
      mayCorrect: Boolean(offered), phaseTools, planning, validator: toolValidator,
    });
    const liveActivity = conversationId && activity ? activity.begin({ conversationId, allowedToolNames: allowed }) : undefined;
    const stream = createNativeStream(response, { geminiRest, signatureContext, controller });
    const wire = observeWire(result, sessionId ? digest(stabilityId, sessionId, connection.model) : undefined);
    let cachedFingerprint;
    const getRetryFingerprint = () => (cachedFingerprint ??= retryFingerprint());
    let attachedRetry;
    let responseHeaders;
    let limitHit = false;
    try {
      attachedRetry = hostStreamRetries.size ? hostStreamRetries.attach(getRetryFingerprint()) : undefined;
      if (connection.authType === 'siwc' && attachedRetry?.record?.replayDeadlineAt !== undefined) {
        subscriptionReplayDeadlineAt = Math.min(subscriptionReplayDeadlineAt, attachedRetry.record.replayDeadlineAt);
      }
      await generateWithOfferedTools(generate, {
        connection, request, reasoningEffort: variant.effort, serviceTier: variant.serviceTier,
        idleTimeoutMs, signal: controller.signal, cache, wire, onPhase: liveActivity?.update,
        onResponseHeaders: headers => {
          responseHeaders = headers;
          wire.headers(headers);
        },
      }, createReply, stream, result, deepSeekHistory(connection, request, variant.effort,
        [stabilityId, cacheScope, sessionId || original.sessionId || extractConversationId(envelope), variant.effort]), canStartRetry);
      if (stream.draining) await stream.draining;
      controller.signal.throwIfAborted();
      response.end();
      if (hostStreamRetries.size) hostStreamRetries.clear(getRetryFingerprint());
    } catch (error) {
      if (LIMIT_EXCEEDED_CODES.has(error?.code)) limitHit = true;
      if (stream.draining) await stream.draining;
      if (controller.signal.aborted) {
        const { code, elapsedMs } = controller.signal.reason;
        if (code === 'HOST_WRITE_TIMEOUT' || code === 'HOST_WRITE_ERROR') {
          result.failed = true;
          (result.transportFailures ??= []).push({ attempt: result.postAttempts, stage: 'host_write', code, elapsedMs });
        } else result.cancelled = true;
        return result;
      }
      result.failed = true;
      const transientFailure = error?.transientStreamFailure === true;
      const replayBlocked = connection.authType === 'siwc' && transientFailure
        && subscriptionReplayDeadlineAt !== undefined && performance.now() >= subscriptionReplayDeadlineAt;
      let message = `外部模型 ${provider} 调用失败：${modelFailureMessage(error, connection.apiKey)}`;
      if (replayBlocked) message += '本次等待较长，已停止自动重试，可手动重试。';
      const retryable = stream.canSuggestHostRetry() && transientFailure && !replayBlocked
        && hostStreamRetries.allow(getRetryFingerprint(), subscriptionReplayDeadlineAt);
      if (retryable) result.hostRetryHint = true;
      writeError(response, retryable ? 503 : 400, message, geminiRest);
    } finally {
      hostStreamRetries.release(attachedRetry, { terminal: (result.failed || result.cancelled) && !result.hostRetryHint });
      const lastAttempt = result.wire?.at(-1);
      if (lastAttempt) {
        for (const key of ['maxOutputTokens', 'thinkingBudget', 'finishCategory', 'visibleOutput',
          'reasoningOutput', 'recoveryApplied', 'recoveryReason']) {
          if (lastAttempt[key] !== undefined) result[key] = lastAttempt[key];
        }
        if (lastAttempt.maxOutputTokens !== undefined) result.effectiveOutputLimit = lastAttempt.maxOutputTokens;
      } else if (connection.authType !== 'siwc' && (!envelope.requestType || envelope.requestType === 'agent')) {
        const effective = parseOutputTokens(hostRequest.generationConfig?.maxOutputTokens);
        if (effective !== undefined) result.effectiveOutputLimit = effective;
      }
      const keepalives = stream.close();
      if (Object.keys(phaseTools).length) result.phaseTools = phaseTools;
      if (keepalives) result.hostKeepalives = keepalives;
      if (keepalives || result.cancelled || result.transportFailures) {
        result.durationMs = Math.round(performance.now() - startedAt);
      }
      liveActivity?.end();
      const connectFailures = result.transportFailures?.filter(failure => failure.stage === 'connect').length ?? 0;
      const mightHaveSent = result.postAttempts > connectFailures;
      if (connection.authType === 'siwc' && onSiwcGeneration && (mightHaveSent || result.usage || responseHeaders || limitHit)) {
        try {
          await onSiwcGeneration({
            accountId: connection.siwcAccountId,
            email: connection.siwcAccountEmail,
            usage: result.usage,
            serviceTier: variant.serviceTier,
            headers: responseHeaders,
            limitHit,
          });
        } catch { /* Quota recording must never disrupt model traffic. */ }
      }
      if (onContextUsage && conversationId && !result.cancelled) {
        try {
          const isSiwc = connection.authType === 'siwc';
          if (isSiwc || !variant.orchestratorExec) {
            onContextUsage({
              conversationId,
              channel: isSiwc ? 'chatgpt' : 'other',
              accountId: isSiwc ? (connection.siwcAccountId || null) : null,
              model: connection.model,
              requestType: envelope.requestType,
              promptTokens: Number.isSafeInteger(result.usage?.promptTokenCount) ? result.usage.promptTokenCount : undefined,
              completed: !result.failed,
            });
          }
        } catch { /* Advisory must never disrupt model traffic. */ }
      }
    }
    return result;
  }

  const sessionWindows = new Map();

  function rewriteCatalogue(catalogue) {
    const result = injectCatalogue(catalogue, listConnections(), slotTable, { includeOrchestratorExec, sessionWindows });
    onCatalogueSkipped?.(result.skipped);
    return result.catalogue;
  }

  return { matches, handle, rewriteCatalogue, modelPrefix: MODEL_PREFIX };
}

module.exports = { createNativeRoute };
