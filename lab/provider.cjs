'use strict';

const { randomUUID } = require('node:crypto');
const { usesResponses, isOfficialOpenAI } = require('./reasoning.cjs');
const { RESPONSE_SERVICE_TIERS, requestServiceTier } = require('./subscription-speed.cjs');

const {
  normalizeBaseUrl, messagesFor, toolsFor, sseData, responseChunk, responseMetadataTracker,
  requestProviderStream, clientHeaders, generationSession, latestToolBatchUnpaired, toolCallSignature,
} = require('./provider-wire.cjs');
const { PLACEHOLDER_SIGNATURE } = require('./native-signatures.cjs');
const { emptyModelOutputError, withProviderDetails } = require('./model-provider-error.cjs');
const { isTransientStreamError } = require('./provider-transport.cjs');
const { generateResponses } = require('./responses.cjs');
const { usageTracker } = require('./provider-usage.cjs');

const CHAT_SIGNATURE_PREFIX = 'agy-chat-thought-signature-v1:';
const BASE64_PLACEHOLDER_SIGNATURE = Buffer.from(PLACEHOLDER_SIGNATURE, 'utf8').toString('base64');

function isGeminiThoughtSignatureModel(model) {
  if (typeof model !== 'string') return false;
  const name = model.trim().toLowerCase().split('/').pop();
  return /^gemini-(?:2\.5|[3-9]|\d{2,})(?:[.-]|$)/.test(name);
}

function chatSignatureFor({ thoughtSignature, extraThoughtSignature }) {
  const fields = {};
  if (typeof thoughtSignature === 'string' && thoughtSignature) fields.thought_signature = thoughtSignature;
  if (typeof extraThoughtSignature === 'string' && extraThoughtSignature) {
    fields.extra_content = { google: { thought_signature: extraThoughtSignature } };
  }
  if (!Object.keys(fields).length) return undefined;
  return Buffer.from(CHAT_SIGNATURE_PREFIX + JSON.stringify(fields)).toString('base64');
}

function chatSignatureFrom(signature) {
  if (typeof signature !== 'string' || !signature) return undefined;
  try {
    const decoded = Buffer.from(signature, 'base64').toString('utf8');
    if (!decoded.startsWith(CHAT_SIGNATURE_PREFIX)) return undefined;
    const fields = JSON.parse(decoded.slice(CHAT_SIGNATURE_PREFIX.length));
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return undefined;
    const result = {};
    if (typeof fields.thought_signature === 'string' && fields.thought_signature) {
      result.thought_signature = fields.thought_signature;
    }
    const extra = fields.extra_content?.google?.thought_signature;
    if (typeof extra === 'string' && extra) {
      result.extra_content = { google: { thought_signature: extra } };
    }
    return Object.keys(result).length ? result : undefined;
  } catch {
    return undefined;
  }
}

// Replays provider-captured thought signatures verbatim, and supplies Gemini's bypass
// sentinel on unsigned historical tool batches (e.g. after switching models mid-thread).
function attachToolSignatures(connection, messages) {
  let observedTop = false;
  let observedExtra = false;
  const unsignedTurns = [];
  for (const message of messages) {
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls) || !message.tool_calls.length) continue;
    let hasSignature = false;
    for (const call of message.tool_calls) {
      const captured = chatSignatureFrom(toolCallSignature(call));
      if (!captured) continue;
      hasSignature = true;
      if (captured.thought_signature) {
        call.thought_signature = captured.thought_signature;
        observedTop = true;
      }
      if (captured.extra_content) {
        call.extra_content = structuredClone(captured.extra_content);
        observedExtra = true;
      }
    }
    if (!hasSignature) unsignedTurns.push(message.tool_calls);
  }
  if (!unsignedTurns.length || !isGeminiThoughtSignatureModel(connection.model)) return;
  for (const calls of unsignedTurns) {
    const first = calls[0];
    if (observedTop && !observedExtra) {
      first.thought_signature = BASE64_PLACEHOLDER_SIGNATURE;
    } else {
      first.extra_content = { google: { thought_signature: PLACEHOLDER_SIGNATURE } };
    }
  }
}

// `cache.historyUpdates` inserts prompt and tool availability updates at history boundaries.
function requestFor(connection, request, reasoningEffort, cache = {}, serviceTier) {
  if (!connection?.model || typeof connection.model !== 'string') throw new Error('A model name is required');
  const messages = messagesFor(request, cache.historyUpdates);
  attachToolSignatures(connection, messages);
  // Without `include_usage` most providers stream no token counts at all.
  const payload = {
    model: connection.model, messages, stream: true, stream_options: { include_usage: true },
  };
  const tier = requestServiceTier(connection, serviceTier);
  if (tier) payload.service_tier = tier;
  // Compatible providers may reject parameters they do not know, so only OpenAI gets the key.
  if (cache.key && isOfficialOpenAI(connection)) payload.prompt_cache_key = cache.key;
  const config = request.generationConfig || {};
  if (config.temperature != null) payload.temperature = config.temperature;
  if (config.topP != null) payload.top_p = config.topP;
  if (config.maxOutputTokens != null) {
    // OpenAI's reasoning models reject the older name, which other services still expect.
    payload[isOfficialOpenAI(connection) ? 'max_completion_tokens' : 'max_tokens'] = config.maxOutputTokens;
  }
  if (config.stopSequences?.length) payload.stop = config.stopSequences;
  if (config.responseMimeType && config.responseMimeType !== 'text/plain') {
    throw new Error('The selected provider does not support this response format');
  }

  let tools = toolsFor(request);
  const calling = request.toolConfig?.functionCallingConfig;
  if (calling?.allowedFunctionNames?.length) {
    tools = tools.filter((tool) => calling.allowedFunctionNames.includes(tool.function.name));
    if (!tools.length) throw new Error('No requested tool is available for this model');
  }
  if (reasoningEffort !== undefined) payload.reasoning_effort = reasoningEffort;
  if (tools.length) {
    payload.tools = tools;
    if (calling?.mode !== 'NONE' && connection.baseUrl && isOfficialOpenAI(connection) && latestToolBatchUnpaired(messages)) {
      payload.parallel_tool_calls = false;
    }
    // Luna's Chat Completions API accepts function tools only with reasoning disabled.
    if (connection.model === 'gpt-6-luna' && reasoningEffort === undefined) {
      payload.reasoning_effort = 'none';
    }
  }
  if (calling?.mode === 'ANY') payload.tool_choice = 'required';
  else if (calling?.mode === 'NONE') payload.tool_choice = 'none';
  else if (calling?.mode && calling.mode !== 'AUTO') {
    throw new Error(`Unsupported tool calling mode: ${calling.mode}`);
  }
  return payload;
}

function finishReasonFor(reason) {
  const normalized = typeof reason === 'string' ? reason.trim().toLowerCase() : reason;
  if (normalized === 'stop' || normalized === 'tool_calls') return 'STOP';
  if (normalized === 'length') return 'MAX_TOKENS';
  if (normalized === 'content_filter' || normalized === 'safety') return 'SAFETY';
  if (normalized === 'malformed_response' || normalized === 'malformed_function_call') return 'MALFORMED_FUNCTION_CALL';
  if (normalized === 'unexpected_tool_call') return 'UNEXPECTED_TOOL_CALL';
  if (normalized === 'recitation') return 'RECITATION';
  throw new Error(`Unsupported model finish reason: ${reason}`);
}

function toolParts(calls) {
  return [...calls.entries()].sort(([left], [right]) => left - right).map(([, call]) => {
    if (!call.name) throw new Error('The model returned a tool call without a name');
    let args;
    try {
      args = JSON.parse(call.arguments || '{}');
    } catch {
      throw new Error(`The model returned invalid arguments for tool ${call.name}`);
    }
    if (!args || Array.isArray(args) || typeof args !== 'object') {
      throw new Error(`The model returned non-object arguments for tool ${call.name}`);
    }
    const part = { functionCall: { id: call.id || `call_${randomUUID()}`, name: call.name, args } };
    const thoughtSignature = chatSignatureFor(call);
    if (thoughtSignature) part.thoughtSignature = thoughtSignature;
    return part;
  });
}

async function generate(options) {
  const {
    connection, request, signal, onChunk, onPost, onTransportFailure, onUsage, onPhase, reasoningEffort, cache,
    canRetryStream, streamRetries, streamRetryDelay,
  } = options;
  if (usesResponses(connection, request, reasoningEffort)) {
    return generateResponses(options);
  }
  const url = normalizeBaseUrl(connection?.baseUrl) + '/chat/completions';
  const payload = requestFor(connection, request, reasoningEffort, cache, options.serviceTier);
  const headers = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    ...clientHeaders(connection, generationSession(connection, cache?.session)),
  };
  if (connection.apiKey) headers.authorization = `Bearer ${connection.apiKey}`;
  return requestProviderStream(url, {
    method: 'POST', headers, body: JSON.stringify(payload), signal, redirect: 'error',
  }, { apiKey: connection.apiKey, onPost, onTransportFailure, onChunk, canRetryStream, streamRetries, streamRetryDelay },
  (response, emitChunk, providerIdle) => readCompletions(response, emitChunk, {
    onUsage, apiKey: connection.apiKey, onPhase, fallbackModel: connection.model, signal, providerIdle,
  }));
}

function completeTrailer({ data }) {
  if (data === '[DONE]') return true;
  try {
    const event = JSON.parse(data);
    return Boolean(event?.error || (event?.usage && !event.choices?.length));
  } catch {
    return false;
  }
}

async function readCompletions(response, onChunk, { onUsage, apiKey, onPhase, fallbackModel, signal, providerIdle }) {
  const calls = new Map();
  const pendingBlank = [];
  const observeUsage = usageTracker(onUsage);
  const meta = responseMetadataTracker(fallbackModel);
  const emit = chunk => onChunk(meta.attach(chunk));
  let finished = false;
  let sawDone = false;
  let hasText = false;
  let hasEmitted = false;
  let emptyStop = false;
  let serviceTier;
  const flushPendingBlank = async () => {
    if (!pendingBlank.length) return;
    const queued = pendingBlank.splice(0);
    hasEmitted = true;
    for (const part of queued) await emit(responseChunk([part]));
  };
  // After delivery of a valid finish, only usage and the optional [DONE] remain.
  const awaitingTrailer = () => finished;
  const acceptReadFailure = error => finished && !emptyStop &&
    (isTransientStreamError(error) || error?.code === 'MODEL_STREAM_IDLE_TIMEOUT');
  const recoverTerminalFrame = (frame, error) => acceptReadFailure(error) && completeTrailer(frame);
  const frameOptions = { signal, providerIdle, acceptReadFailure, recoverTerminalFrame, awaitingTrailer };
  for await (const data of sseData(response.body, frameOptions)) {
    if (data === '[DONE]') {
      sawDone = true;
      break;
    }
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      throw new Error('The model provider returned invalid stream data');
    }
    meta.observe(event);
    if (RESPONSE_SERVICE_TIERS.has(event.service_tier)) serviceTier = event.service_tier;
    const usage = observeUsage(event.usage);
    if (event.error) {
      throw withProviderDetails(new Error('The model provider reported a stream error'), response, event, apiKey);
    }
    const choice = event.choices?.find((item) => item.index === 0 || item.index == null);
    const delta = choice?.delta || {};
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    const hasReasoning = typeof reasoning === 'string' && reasoning.length > 0;
    const texts = [delta.content, delta.refusal].filter(text => typeof text === 'string' && text);
    if (usage?.advanced || choice?.finish_reason || texts.length || hasReasoning) providerIdle.progress();
    if (choice) {
      if (hasReasoning) {
        onPhase?.({ phase: 'thinking' });
        await flushPendingBlank();
        hasEmitted = true;
        await emit(responseChunk([{ text: reasoning, thought: true }]));
      }
      if (texts.length) onPhase?.({ phase: 'streaming' });
      for (const text of texts) {
        if (text.trim()) {
          hasText = true;
          await flushPendingBlank();
          hasEmitted = true;
          await emit(responseChunk([{ text }]));
        } else if (hasEmitted) {
          await emit(responseChunk([{ text }]));
        } else {
          // Hold leading whitespace-only deltas until real output arrives so an otherwise empty reply can still retry.
          pendingBlank.push({ text });
        }
      }
      if (onPhase && Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
        const named = delta.tool_calls.find(fragment => typeof fragment?.function?.name === 'string' && fragment.function.name);
        onPhase({ phase: 'tool-args', toolName: named?.function.name });
      }
      for (const fragment of delta.tool_calls || []) {
        if (!Number.isInteger(fragment.index) || fragment.index < 0) {
          throw new Error('The model returned a tool call without an index');
        }
        const call = calls.get(fragment.index) || { id: '', name: '', arguments: '' };
        const topSignature = fragment.thought_signature;
        const extraSignature = fragment.extra_content?.google?.thought_signature;
        const fields = [fragment.id, fragment.function?.name, fragment.function?.arguments, topSignature, extraSignature];
        if (fields.some(value => typeof value === 'string' && value.length > 0)) providerIdle.progress();
        if (fragment.id) call.id += fragment.id;
        if (fragment.function?.name) call.name += fragment.function.name;
        if (fragment.function?.arguments) call.arguments += fragment.function.arguments;
        if (typeof topSignature === 'string' && topSignature) call.thoughtSignature = topSignature;
        if (typeof extraSignature === 'string' && extraSignature) call.extraThoughtSignature = extraSignature;
        calls.set(fragment.index, call);
      }
      if (choice.finish_reason) {
        if (finished) throw new Error('The model returned multiple finish events');
        if (choice.finish_reason === 'tool_calls' && !calls.size) {
          throw new Error('The model reported tool calls without returning any');
        }
        const finishReason = finishReasonFor(choice.finish_reason);
        const parts = finishReason === 'STOP' ? toolParts(calls) : [];
        emptyStop = finishReason === 'STOP' && !hasText && !parts.length;
        if (!emptyStop) {
          await flushPendingBlank();
          hasEmitted = true;
          await emit(responseChunk(parts, finishReason));
        }
        finished = true;
      }
    }
    // Providers can report usage after STOP. Count it without sending a successful empty reply.
    if (usage && !emptyStop) await emit({ usageMetadata: usage.metadata });
  }
  signal?.throwIfAborted();
  if (!finished) {
    const error = new Error('The model stream ended before a finish event');
    if (!sawDone) error.transientStream = true;
    throw error;
  }
  if (emptyStop) throw emptyModelOutputError();
  return serviceTier ? { serviceTier } : {};
}

module.exports = { generate, normalizeBaseUrl, requestFor, chatSignatureFor, chatSignatureFrom };
