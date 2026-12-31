'use strict';

// OpenAI Responses API WebSocket transport with connection pooling, incremental
// previous_response_id continuation, and automatic HTTP+SSE fallback on unsupported endpoints.
// Pure Node module: no Electron or CLI imports.
const { setTimeout: sleep } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');
const {
  createRetryBudget, checkReplayAllowed, createIdleDeadline, reportTransportFailure, isTransientStreamError,
  STREAM_RETRIES, EMPTY_OUTPUT_RETRIES, RETRY_DELAY_MS,
} = require('./provider-transport.cjs');
const { wireBody } = require('./wire-cache-observer.cjs');
const { readResponsesFrames } = require('./responses-output.cjs');
const { withProviderDetails, ModelProviderError } = require('./model-provider-error.cjs');
const { getModelIdleSnapshot } = require('./model-idle.cjs');
const { connectWebSocket } = require('./proxy-websocket.cjs');
const {
  defaultPool, wsUrlFor, wsHeadersFor, poolKeyFor, wsFieldsFromPayload, configDigestFor,
  computeIncrementalInput, createResponsesWsPool, resetIdleResponsesWs, createWsFrameStream,
  isPreviousResponseNotFound,
} = require('./responses-ws-state.cjs');

const UPGRADE_UNSUPPORTED_STATUSES = new Set([400, 403, 404, 405, 426, 501, 502]);

function responseLikeFor(entry, status = 101) {
  return { status, headers: entry?.responseHeaders || new Headers() };
}

async function generateResponsesWebSocket({
  connection, payload, session, formatError, signal, wire, onChunk, onPost, onTransportFailure,
  onResponseHeaders, onUsage, onPhase, canRetryStream, streamRetries = STREAM_RETRIES,
  streamRetryDelay = RETRY_DELAY_MS, idleTimeoutMs, openai, allowPlainReasoning, subscription,
  connectWsFn = connectWebSocket, pool = null, retryBudget = createRetryBudget(),
}) {
  const activePool = pool || defaultPool;
  const resolvedIdleTimeoutMs = idleTimeoutMs ?? getModelIdleSnapshot().timeoutMs;
  const wsUrl = wsUrlFor(connection);
  const wsHeaders = wsHeadersFor(connection, session);
  const poolKey = poolKeyFor(connection, wsUrl, session);
  const wsFields = wsFieldsFromPayload(payload);
  const configDigest = configDigestFor(wsFields);
  const callableTools = payload.tool_choice === 'none' ? undefined : payload.tool_choice?.tools ?? payload.tools;
  let emitted = false;
  let notFoundRetryUsed = false;

  const emitChunk = async chunk => {
    emitted = true;
    try { return await onChunk(chunk); }
    catch (error) {
      if (error && typeof error === 'object') error.downstreamFailure = true;
      throw error;
    }
  };

  for (;;) {
    if (signal?.aborted) throw signal.reason;
    const started = performance.now();
    let entry;
    try {
      entry = await activePool.acquire(poolKey, () => connectWsFn(wsUrl, { headers: wsHeaders, signal }));
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      const upgradeStatus = error?.httpStatus ?? error?.statusCode;
      const isUpgrade = error?.upgradeRejected === true;
      if (isUpgrade && Number.isInteger(upgradeStatus)) {
        reportTransportFailure(onTransportFailure, { stage: 'http_response', started, error, httpStatus: upgradeStatus });
      } else {
        reportTransportFailure(onTransportFailure, { stage: 'connect', started, error });
      }
      if ((isUpgrade && UPGRADE_UNSUPPORTED_STATUSES.has(upgradeStatus)) || error?.code === 'EPROTO') {
        error.wsUnsupported = true;
        error.wsFallbackable = true;
      } else {
        error.wsFallbackable = true;
      }
      throw error;
    }

    let incremental = null;
    if (!notFoundRetryUsed && entry.chain) {
      incremental = computeIncrementalInput(entry.chain, wsFields, configDigest);
    }
    const requestFields = incremental
      ? { ...wsFields, input: incremental.input, previous_response_id: incremental.previous_response_id }
      : wsFields;
    const wsEvent = { type: 'response.create', ...requestFields };
    let bodyText;
    try {
      signal?.throwIfAborted();
      checkReplayAllowed(retryBudget, canRetryStream);
      bodyText = wireBody(wsEvent, wsHeaders, wire);
    } catch (error) {
      activePool.release(entry, { reusable: true, chain: entry.chain });
      throw error;
    }

    onPost?.();
    const requestStarted = performance.now();
    const providerIdle = createIdleDeadline(resolvedIdleTimeoutMs);
    if (!entry.headersReported) {
      entry.headersReported = true;
      onResponseHeaders?.(entry.responseHeaders, 101);
    }

    const frameStream = createWsFrameStream(entry.ws, { signal, providerIdle, idleTimeoutMs: resolvedIdleTimeoutMs });
    let chainToStore = null;
    try {
      if (entry.ws.readyState !== 1) {
        throw Object.assign(new Error('WebSocket is not open'), { code: 'ECONNRESET', transientStream: true });
      }
      entry.ws.sendText(bodyText);
      const outcome = await readResponsesFrames(frameStream, responseLikeFor(entry, 101), emitChunk, {
        openai, allowPlainReasoning, formatError, apiKey: connection.apiKey, signal,
        fallbackModel: connection.model, subscription, providerIdle, wire, callableTools,
        onUsage, onPhase,
        onCompleted: terminal => {
          if (terminal && terminal.status === 'completed' && typeof terminal.id === 'string' && terminal.id) {
            chainToStore = { responseId: terminal.id, configDigest, fullInput: wsFields.input, outputItems: terminal.output };
          }
        },
      });
      activePool.release(entry, { reusable: true, chain: chainToStore });
      return outcome;
    } catch (error) {
      frameStream.dispose();
      if (signal?.aborted) {
        activePool.release(entry, { reusable: false });
        throw signal.reason ?? error;
      }
      if (error?.downstreamFailure === true) {
        activePool.release(entry, { reusable: false });
        throw error;
      }
      const canRetry = retryBudget.postSend < streamRetries && (canRetryStream?.() ?? !emitted);
      if (canRetry && incremental && !emitted && !notFoundRetryUsed && isPreviousResponseNotFound(error)) {
        retryBudget.postSend++;
        notFoundRetryUsed = true;
        activePool.release(entry, { reusable: entry.ws.readyState === 1, chain: null });
        continue;
      }
      const emptyOutput = error?.code === 'MODEL_OUTPUT_EMPTY';
      const invalidToolArgs = error?.code === 'MODEL_INVALID_TOOL_ARGUMENTS';
      const transient = !emptyOutput && !invalidToolArgs && isTransientStreamError(error);
      let retry;
      if (canRetry && transient) retry = 'stream_reset';
      else if (canRetry && emptyOutput && retryBudget.emptyRetries < EMPTY_OUTPUT_RETRIES) retry = 'empty_output';
      else if (canRetry && invalidToolArgs && retryBudget.invalidToolArgRetries < EMPTY_OUTPUT_RETRIES) retry = 'invalid_tool_args';
      const socketHealthy = entry.ws.readyState === 1;
      const providerError = Number.isInteger(error?.httpStatus) && error.httpStatus !== 101;
      activePool.release(entry, { reusable: socketHealthy && !transient && !emptyOutput && !invalidToolArgs && providerError, chain: null });
      if (!transient && !emptyOutput && !invalidToolArgs) {
        reportTransportFailure(onTransportFailure, { stage: 'response_stream', started: requestStarted, error, httpStatus: error?.httpStatus });
        throw error;
      }
      reportTransportFailure(onTransportFailure, { stage: 'response_stream', started: requestStarted, error, httpStatus: error?.httpStatus, retry });
      if (!retry) {
        const failure = error instanceof ModelProviderError
          ? error
          : withProviderDetails(error, responseLikeFor(entry, 101), undefined, connection.apiKey);
        if (transient || invalidToolArgs) failure.transientStreamFailure = true;
        throw failure;
      }
      if (emptyOutput) retryBudget.emptyRetries++;
      if (invalidToolArgs) retryBudget.invalidToolArgRetries++;
      const attempt = ++retryBudget.postSend;
      console.error(`[agy-lab] Model WebSocket stream failed before output; retry=${retry} attempt=${attempt}.`);
      await sleep(streamRetryDelay * 2 ** (attempt - 1), undefined, { signal });
    } finally {
      frameStream.dispose();
    }
  }
}

module.exports = {
  generateResponsesWebSocket, createResponsesWsPool, resetIdleResponsesWs, computeIncrementalInput, wsUrlFor,
};
