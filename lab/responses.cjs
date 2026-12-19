'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { normalizeBaseUrl, messagesFor, toolsFor, requestProviderStream, clientHeaders, generationSession,
  latestToolBatchUnpaired, toolCallSignature, isUnpairedToolHistory, isOpencodeUrl } = require('./provider-wire.cjs');
const { isOpenAIModel } = require('./reasoning.cjs');
const { SIWC_RESOURCE_URL, formatSiwcError } = require('./siwc.cjs');
const { requestServiceTier } = require('./subscription-speed.cjs');
const { readResponses, signatureFrom } = require('./responses-output.cjs');

// Only connections to providers other than OpenAI can choose Responses, so the choice marks them.
function isCompatible(connection) {
  return connection.wireApi === 'responses';
}

// OpenAI models served over a Responses relay (such as New API) share OpenAI's prompt-cache
// routing (`prompt_cache_key`), turn-state affinity (`x-codex-turn-state`), and encrypted
// reasoning replay (`reasoning.encrypted_content`).
function isOpenAIResponses(connection) {
  return !isCompatible(connection) || isOpenAIModel(connection.model);
}

const MAX_RELAY_CAPABILITIES = 256;
const relayUnsupportedFields = new Map();
const MAX_TURN_STATES = 256;
const MAX_TURN_STATE_LENGTH = 8192;
const turnStates = new Map();

function routeIdentity(connection) {
  if (!connection?.model) return undefined;
  if (connection.authType === 'siwc') {
    return `siwc:${connection.id || ''}:${connection.siwcAccountId || ''}:${connection.model}`;
  }
  if (!connection.baseUrl) return undefined;
  const identity = [connection.id || '', normalizeBaseUrl(connection.baseUrl), connection.model, connection.apiKey || ''];
  return `api:${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`;
}

function turnStateKey(connection, cache) {
  const session = cache?.session;
  if (!session || !isOpenAIResponses(connection)) return undefined;
  const route = routeIdentity(connection);
  return route ? `${route}\0${session}` : undefined;
}

function getTurnState(connection, cache) {
  const key = turnStateKey(connection, cache);
  if (!key) return undefined;
  const value = turnStates.get(key);
  if (!value) return undefined;
  turnStates.delete(key);
  turnStates.set(key, value);
  return value;
}

function rememberTurnState(connection, cache, headers, status) {
  if (!Number.isInteger(status) || status < 200 || status >= 300) return;
  const key = turnStateKey(connection, cache);
  if (!key) return;
  const raw = headers?.get?.('x-codex-turn-state');
  if (typeof raw !== 'string') return;
  const value = raw.trim();
  if (!value || value.length > MAX_TURN_STATE_LENGTH || /[\r\n]/.test(value)) return;
  turnStates.delete(key);
  turnStates.set(key, value);
  if (turnStates.size > MAX_TURN_STATES) {
    turnStates.delete(turnStates.keys().next().value);
  }
}

function relayCapabilityKey(connection) {
  if (!isCompatible(connection)) return undefined;
  return routeIdentity(connection);
}

function getUnsupportedRelayFields(connection) {
  const key = relayCapabilityKey(connection);
  if (!key) return undefined;
  const entry = relayUnsupportedFields.get(key);
  if (!entry) return undefined;
  relayUnsupportedFields.delete(key);
  relayUnsupportedFields.set(key, entry);
  return entry;
}

function rememberUnsupportedRelayFields(connection, fields) {
  const key = relayCapabilityKey(connection);
  if (!key || !fields.size) return;
  const existing = relayUnsupportedFields.get(key);
  const merged = new Set([...(existing || []), ...fields]);
  relayUnsupportedFields.delete(key);
  relayUnsupportedFields.set(key, merged);
  if (relayUnsupportedFields.size > MAX_RELAY_CAPABILITIES) {
    relayUnsupportedFields.delete(relayUnsupportedFields.keys().next().value);
  }
}

function rejectedOptionalFields(error, sent) {
  if (error?.httpStatus !== 400 && error?.httpStatus !== 422) return undefined;
  if (!sent.length) return undefined;
  const text = String(error.message || '');
  const matched = [];
  if (sent.includes('include') && /\binclude\b|encrypted_content/i.test(text)) matched.push('include');
  if (sent.includes('prompt_cache_key') && /prompt_cache_key/i.test(text)) matched.push('prompt_cache_key');
  if (sent.includes('developer_role') && /\bdeveloper\b|\brole\b/i.test(text)) matched.push('developer_role');
  return matched.length ? matched : sent;
}

function signatureForCall(call) {
  try {
    const metadata = signatureFrom(toolCallSignature(call));
    if (metadata?.call.name !== call.function.name) return;
    if (isDeepStrictEqual(JSON.parse(metadata.call.arguments || '{}'), JSON.parse(call.function.arguments))) return metadata;
  } catch {
    // Archived provider metadata may no longer describe the call as recorded by AGY.
    // Keep the visible pair and omit private reasoning we cannot verify.
  }
}

function inputContent(content) {
  if (typeof content === 'string') return content;
  return content.map(part => {
    if (part.type === 'text') return { type: 'input_text', text: part.text };
    return { type: 'input_image', image_url: part.image_url.url, detail: 'auto' };
  });
}

function prefixMessageParts(messages) {
  const parts = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) return null;
    for (const part of message.content) {
      let text;
      if (part?.type === 'output_text') text = part.text;
      else if (part?.type === 'refusal') text = part.refusal;
      if (typeof text !== 'string') return null;
      parts.push(text);
    }
  }
  return parts;
}

function collapseWhitespace(text) {
  let normalized = '';
  const starts = [];
  let space = -1;
  for (let index = 0; index < text.length; index++) {
    if (/\s/.test(text[index])) {
      if (normalized && space < 0) space = index;
      continue;
    }
    if (space >= 0) {
      normalized += ' ';
      starts.push(space);
      space = -1;
    }
    normalized += text[index];
    starts.push(index);
  }
  return { normalized, starts };
}

function matchPrefixSuffix(actual, expected, candidates) {
  if (actual.endsWith(expected)) return actual.length - expected.length;
  const { normalized, starts } = collapseWhitespace(actual);
  for (const candidate of candidates) {
    if (normalized.endsWith(candidate)) return starts[normalized.length - candidate.length];
  }
  return -1;
}

function originalTextOffset(input, start, offset) {
  // The match was measured with one extra newline at each host message boundary.
  let originalOffset = offset;
  for (let index = start; index < input.length && offset > input[index].content.length; index++) {
    offset -= input[index].content.length + 1;
    originalOffset--;
  }
  return originalOffset;
}

function consumePrefixText(input, content, messages) {
  if (!messages.length || (content && typeof content !== 'string')) return false;
  const parts = prefixMessageParts(messages);
  if (!parts) return false;
  const expected = parts.join('');
  if (!expected.trim()) return !content?.trim();

  const candidates = [...new Set([expected, parts.join(' ')].map(text => collapseWhitespace(text).normalized))];
  let start = input.length;
  let actual = content || '';
  let spaced = actual;
  let match = matchPrefixSuffix(actual, expected, candidates);
  // A continued reply can contain earlier commentary, and the host may split its text across turns.
  while (match < 0 && input[start - 1]?.role === 'assistant' && typeof input[start - 1].content === 'string' &&
      !isUnpairedToolHistory(input[start - 1])) {
    const previous = input[--start].content;
    actual = previous + actual;
    spaced = spaced ? `${previous}\n${spaced}` : previous;
    match = matchPrefixSuffix(actual, expected, candidates);
    if (match < 0) {
      const spacedMatch = matchPrefixSuffix(spaced, expected, candidates);
      if (spacedMatch >= 0) match = originalTextOffset(input, start, spacedMatch);
    }
  }
  if (match < 0) return false;
  input.length = start;
  const earlier = actual.slice(0, match);
  if (earlier) input.push({ role: 'assistant', content: earlier });
  return true;
}

function replayPrefix(input, content, prefix) {
  if (consumePrefixText(input, content, prefix.filter(item => item.type === 'message'))) {
    input.push(...prefix);
    return;
  }
  if (content) input.push({ role: 'assistant', content: inputContent(content) });
  input.push(...prefix.filter(item => item.type !== 'message'));
}

function consumeMergedPrefix(input, content, signatures) {
  // The host presents the visible text for a generation before its batch of tool calls.
  // Match the entire signed text before replaying commentary at each original call boundary.
  if (signatures.length < 2 || signatures.some(metadata => !metadata)) return false;
  if (!signatures.slice(1).some(({ prefix }) => prefix.some(item => item.type === 'message'))) return false;
  const messages = signatures.flatMap(({ prefix }) => prefix.filter(item => item.type === 'message'));
  return consumePrefixText(input, content, messages);
}

function inputFor(messages) {
  const originalCallIds = new Map();
  const input = [];
  for (const message of messages) {
    if (message.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: originalCallIds.get(message.tool_call_id) || message.tool_call_id,
        output: message.content,
      });
      originalCallIds.delete(message.tool_call_id);
      continue;
    }
    if (message.role !== 'assistant' || isUnpairedToolHistory(message)) {
      // Preserve the identity of tool history notes so replay cannot consume them as commentary.
      message.content = inputContent(message.content);
      input.push(message);
      continue;
    }
    let content = message.content;
    const calls = message.tool_calls || [];
    const metadataByCall = calls.map(signatureForCall);
    const merged = consumeMergedPrefix(input, content, metadataByCall);
    for (const [index, call] of calls.entries()) {
      const metadata = metadataByCall[index];
      if (metadata) {
        if (merged) input.push(...metadata.prefix);
        else replayPrefix(input, content, metadata.prefix);
        input.push(metadata.call);
        originalCallIds.set(call.id, metadata.call.call_id);
      } else {
        if (content) input.push({ role: 'assistant', content: inputContent(content) });
        input.push({
          type: 'function_call', call_id: call.id,
          name: call.function.name, arguments: call.function.arguments,
        });
      }
      content = null;
    }
    if (content) input.push({ role: 'assistant', content: inputContent(content) });
  }
  return input;
}

// Builds the tool fields. With `allowedTools`, `request.tools` is the stable list for the
// prompt cache and only the named tools may be called, as OpenAI recommends for caching.
function toolFields(request, allowedTools) {
  const calling = request.toolConfig?.functionCallingConfig;
  if (calling?.mode && !['AUTO', 'ANY', 'NONE'].includes(calling.mode)) {
    throw new Error(`Unsupported tool calling mode: ${calling.mode}`);
  }
  const tools = toolsFor(request).map(({ function: fn }) => ({ type: 'function', ...fn, strict: false }));
  let callable = allowedTools ?? tools.map(tool => tool.name);
  if (calling?.allowedFunctionNames?.length) {
    callable = callable.filter(name => calling.allowedFunctionNames.includes(name));
    if (!callable.length) throw new Error('No requested tool is available for this model');
  }
  if (!tools.length) return {};
  if (calling?.mode === 'NONE' || !callable.length) {
    if (calling?.mode === 'ANY') throw new Error('No requested tool is available for this model');
    return { tools, tool_choice: 'none' };
  }
  const mode = calling?.mode === 'ANY' ? 'required' : 'auto';
  if (callable.length === tools.length) return mode === 'required' ? { tools, tool_choice: mode } : { tools };
  return {
    tools,
    tool_choice: {
      type: 'allowed_tools', mode, tools: callable.map(name => ({ type: 'function', name })),
    },
  };
}

// `cache` carries the prompt-cache key, callable tools for a stable tool superset,
// and checkpointed instruction updates to insert at history boundaries.
function requestFor(connection, request, effort, cache = {}, serviceTier, omitFields) {
  if (!connection?.model) throw new Error('A model name is required');
  if (request.generationConfig?.responseMimeType &&
      request.generationConfig.responseMimeType !== 'text/plain') {
    throw new Error('The selected provider does not support this response format');
  }
  // Other providers may not accept developer messages after the history.
  const updateRole = isCompatible(connection) ? 'user' : 'developer';
  const isSiwc = connection.authType === 'siwc';
  const messages = messagesFor(request, cache.historyUpdates, updateRole, { ignorePlainThoughts: true });
  const input = inputFor(messages);
  const tools = toolFields(request, cache.allowedTools);
  const singleToolCall = Boolean(tools.tools) && tools.tool_choice !== 'none' && latestToolBatchUnpaired(messages);
  if (isSiwc) return subscriptionRequest(connection, input, effort, tools, cache.key, serviceTier, singleToolCall);
  // Codex/ChatGPT-backed relays hoist `role: 'system'` into top-level `instructions`, which
  // GPT-6.2+ never caches; keeping the leading prompt as `role: 'developer'` keeps it cacheable.
  if (isCompatible(connection) && isOpenAIModel(connection.model) &&
      input[0]?.role === 'system' && !omitFields?.has('developer_role')) {
    input[0] = { ...input[0], role: 'developer' };
  }
  const payload = {
    model: connection.model,
    input,
    store: false,
    stream: true,
  };
  if (singleToolCall && !isCompatible(connection)) payload.parallel_tool_calls = false;
  const tier = requestServiceTier(connection, serviceTier);
  if (tier) payload.service_tier = tier;
  // Non-OpenAI compatible gateways may reject OpenAI's optional request fields. OpenAI/Codex
  // models on third-party Responses relays receive `include` and `prompt_cache_key` for
  // encrypted reasoning replay and sticky caching, with 400/422 stripped-field fallback.
  if (!isCompatible(connection)) {
    payload.include = ['reasoning.encrypted_content'];
    if (cache.key) payload.prompt_cache_key = cache.key;
  } else if (isOpenAIModel(connection.model)) {
    const cacheKey = cache.session || cache.key;
    if (!omitFields?.has('include')) payload.include = ['reasoning.encrypted_content'];
    if (cacheKey && !omitFields?.has('prompt_cache_key')) payload.prompt_cache_key = cacheKey;
  } else if (cache.session && isOpencodeUrl(connection.baseUrl)) {
    payload.prompt_cache_key = cache.session;
  }
  if (effort) payload.reasoning = { effort };
  if (request.generationConfig?.maxOutputTokens != null) {
    payload.max_output_tokens = request.generationConfig.maxOutputTokens;
  }
  return { ...payload, ...tools };
}

// The ChatGPT subscription endpoint rejects system-role items, an output-token limit and
// `prompt_cache_options` (tested 2026-11-26); reasoning replay applies only when tools are
// sent. The system prompt goes in a leading developer message: from GPT-6.2 on, top-level
// `instructions` follow the input and are never cached.
function subscriptionRequest(connection, input, effort, tools, cacheKey, serviceTier, singleToolCall) {
  if (input[0]?.role === 'system') input[0] = { ...input[0], role: 'developer' };
  const payload = { model: connection.model, input, store: false, stream: true };
  const tier = requestServiceTier(connection, serviceTier);
  if (tier) payload.service_tier = tier;
  if (effort) payload.reasoning = { effort };
  if (cacheKey) payload.prompt_cache_key = cacheKey;
  if (tools.tools) {
    if (singleToolCall) payload.parallel_tool_calls = false;
    payload.include = ['reasoning.encrypted_content'];
  }
  return { ...payload, ...tools };
}

// Also returns subscription service-tier and cache-write metadata outside the Gemini stream.
async function generateResponses({
  connection, request, signal, onChunk, onPost, onTransportFailure, onResponseHeaders, onUsage, onPhase, reasoningEffort, serviceTier, cache,
  canRetryStream, streamRetries, streamRetryDelay,
}) {
  const isSiwc = connection?.authType === 'siwc';
  const openai = !isCompatible(connection);
  const url = (isSiwc ? SIWC_RESOURCE_URL : normalizeBaseUrl(connection?.baseUrl)) + '/responses';
  const headers = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    ...clientHeaders(connection, generationSession(connection, cache?.session)),
  };
  const turnState = getTurnState(connection, cache);
  if (turnState) headers['x-codex-turn-state'] = turnState;
  if (connection.apiKey) headers.authorization = `Bearer ${connection.apiKey}`;
  const formatError = isSiwc ? (body, status) => formatSiwcError(body, status, serviceTier) : undefined;
  const remembered = getUnsupportedRelayFields(connection);
  const stripped = new Set();
  for (;;) {
    const omitFields = remembered?.size || stripped.size ? new Set([...(remembered || []), ...stripped]) : undefined;
    const payload = requestFor(connection, request, reasoningEffort, cache, serviceTier, omitFields);
    const sentOptional = isCompatible(connection) && isOpenAIModel(connection.model) ? [
      ...['include', 'prompt_cache_key'].filter(field => Object.hasOwn(payload, field)),
      ...(request.systemInstruction?.parts?.length && payload.input[0]?.role === 'developer' ? ['developer_role'] : []),
    ] : [];
    let emitted = false;
    const bufferedFailures = [];
    try {
      const outcome = await requestProviderStream(url, {
        method: 'POST', headers, body: JSON.stringify(payload), signal, redirect: 'error',
      }, {
        apiKey: connection.apiKey, formatError, avoidReplay: isSiwc, onPost,
        onTransportFailure: sentOptional.length ? failure => bufferedFailures.push(failure) : onTransportFailure,
        onResponseHeaders: (responseHeaders, status) => {
          rememberTurnState(connection, cache, responseHeaders, status);
          onResponseHeaders?.(responseHeaders, status);
        },
        onChunk: async chunk => {
          emitted = true;
          return onChunk(chunk);
        },
        canRetryStream, streamRetries, streamRetryDelay,
      }, (response, emitChunk, providerIdle) => readResponses(response, emitChunk, {
        openai, formatError, apiKey: connection.apiKey, signal, onUsage, onPhase, fallbackModel: connection.model,
        subscription: isSiwc, providerIdle,
        callableTools: payload.tool_choice === 'none' ? undefined : payload.tool_choice?.tools ?? payload.tools,
      }));
      for (const failure of bufferedFailures) onTransportFailure?.(failure);
      if (stripped.size) rememberUnsupportedRelayFields(connection, stripped);
      return isSiwc && payload.parallel_tool_calls === false ? { ...outcome, singleToolCall: true } : outcome;
    } catch (error) {
      const rejected = !emitted && !signal?.aborted ? rejectedOptionalFields(error, sentOptional) : undefined;
      if (!rejected) {
        for (const failure of bufferedFailures) onTransportFailure?.(failure);
        throw error;
      }
      for (const failure of bufferedFailures) {
        if (failure.stage !== 'http_response' || (failure.httpStatus !== 400 && failure.httpStatus !== 422)) {
          onTransportFailure?.(failure);
        }
      }
      for (const field of rejected) stripped.add(field);
    }
  }
}

module.exports = { generateResponses, requestFor };
