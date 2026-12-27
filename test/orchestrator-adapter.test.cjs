'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mockUpstream } = require('./helpers/upstream-http.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { variantsFor, MODEL_PREFIX, ORCHESTRATOR_EXEC_PREFIX } = require('../lab/native-models.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { generate } = require('../lab/provider.cjs');
const { chatReasoningSignatureFor, messagesFor } = require('../lab/provider-wire.cjs');
const { createDeepSeekToolHistory } = require('../lab/deepseek-tool-history.cjs');

const connection = {
  id: '0f1e2d3c-4b5a-4968-8776-655443322110', model: 'deepseek-v4.1-flash',
  baseUrl: 'https://fixture.test/v1', apiKey: 'fixture', wireApi: 'responses',
};
const user = { role: 'user', parts: [{ text: 'fixture' }] };

test('executor Responses sends its catalogue budget and respects smaller request limits', async t => {
  const posts = [];
  mockUpstream(t, (_, options) => {
    posts.push(JSON.parse(options.body));
    return Response.json({ status: 'completed', output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
    ] });
  });
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection,
    signatures: new SignatureStore(), generate, includeOrchestratorExec: true,
  });
  const exec = variantsFor(connection)[0].id.replace(MODEL_PREFIX, ORCHESTRATOR_EXEC_PREFIX);
  for (const [model, limit, requestType] of [
    [exec], [exec, 1024], [exec + '--ctx32000', 128000], [exec, undefined, 'checkpoint'],
  ]) {
    const request = { contents: [user], generationConfig: { maxOutputTokens: limit } };
    await route.handle({ model, requestType: requestType ?? 'agent', request },
      { on() {}, end() {}, writeHead() {}, write() { return true; } });
    assert.equal(request.generationConfig.maxOutputTokens, limit);
  }
  assert.deepEqual(posts.map(p => p.max_output_tokens), [65536, 1024, 16000, undefined]);
});

test('restored parallel calls split across model messages need no artificial user turn', () => {
  const call = id => ({ functionCall: { name: 'read_file', id, args: {} } });
  const result = id => ({ functionResponse: { name: 'read_file', id, response: 'ok' } });
  const first = { ...call('a'), thoughtSignature: chatReasoningSignatureFor('thinking') };
  const request = { contents: [user, { role: 'model', parts: [first] }, { role: 'model', parts: [call('b')] },
    { role: 'model', parts: [result('b')] }, { role: 'model', parts: [result('a')] }] };
  const adapter = createDeepSeekToolHistory();
  const resume = r => adapter({ ...connection, wireApi: 'chat' }, r, 'high', ['session']).request;
  assert.equal(messagesFor(request)[1].tool_calls.length, 2);
  assert.equal(resume(request).contents.length, request.contents.length);
  const interrupted = structuredClone(request);
  interrupted.contents.splice(2, 0, user);
  assert.equal(resume(interrupted).contents.length, interrupted.contents.length + 1);
});

test('Responses after a learned refusal keeps signed parallel results without a duplicate continuation', () => {
  const { signatureFor } = require('../lab/responses-output.cjs');
  const { requestFor } = require('../lab/responses.cjs');
  const adapter = createDeepSeekToolHistory();
  const scope = ['executor'];
  const batch = ['a', 'b'].map(id => ({
    role: 'model', parts: [{ functionCall: { name: 'read_file', id, args: {} } }],
  }));
  const results = { role: 'model', parts: ['b', 'a'].map(id => ({
    functionResponse: { id, name: 'read_file', response: 'ok' },
  })) };
  const foreign = { contents: [user, ...batch, results] };
  adapter(connection, foreign, 'high', scope).recover(foreign, new Error('reasoning_text is missing'), 400);
  assert.equal(adapter(connection, foreign, 'high', scope).request.contents.length, 5);
  const own = structuredClone(foreign);
  for (const index of [1, 2]) {
    const part = own.contents[index].parts[0];
    const call = { type: 'function_call', call_id: part.functionCall.id, name: 'read_file', arguments: '{}' };
    part.thoughtSignature = signatureFor(call, index === 1 ? [{ type: 'reasoning', encrypted_content: 'opaque' }] : []);
  }
  const { request } = adapter(connection, own, 'high', scope);
  const { input } = requestFor(connection, request, 'high');
  assert.deepEqual(input.map(item => item.type || item.role),
    ['user', 'reasoning', 'function_call', 'function_call', 'function_call_output', 'function_call_output']);
  assert.deepEqual(input.slice(-2).map(item => item.call_id), ['b', 'a']);
});
