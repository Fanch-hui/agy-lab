'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { PLACEHOLDER_SIGNATURE, SignatureStore } = require('../lab/native-signatures.cjs');
const { requestFor } = require('../lab/responses.cjs');

const scope = { connectionId: 'fixture-connection', sessionId: 'original-session' };
const connection = { model: 'gpt-6.2-sol', authType: 'siwc' };
const user = { role: 'user', parts: [{ text: 'Summarize the synthetic tool results.' }] };

function signatureFile(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-signatures-'));
  context.after(() => fs.rmSync(directory, { recursive: true }));
  return path.join(directory, 'signatures.json');
}

function toolCall(index) {
  const call = {
    type: 'function_call', name: 'fixture_tool', call_id: `call_${index}`, arguments: JSON.stringify({ index }),
  };
  const prefix = [{ type: 'reasoning', encrypted_content: `fixture-reasoning-${index}` }];
  return {
    functionCall: { id: call.call_id, name: call.name, args: { index } },
    thoughtSignature: Buffer.from('agy-openai-reasoning-v1:' + JSON.stringify({ call, prefix })).toString('base64'),
  };
}

function appendToolResult(store, history, index) {
  const part = toolCall(index);
  const previous = structuredClone(history);
  store.track(scope, previous).conceal([part]);
  delete part.functionCall.id;
  assert.equal(part.thoughtSignature, PLACEHOLDER_SIGNATURE);
  history.push({ role: 'model', parts: [part] }, { role: 'user', parts: [{
    functionResponse: { name: part.functionCall.name, response: { value: `Synthetic result ${index}` } },
  }] });
}

function requestInput(store, history) {
  const contents = structuredClone(history);
  store.track(scope, contents);
  return requestFor(connection, { contents }).input;
}

test('an old desktop conversation replays the same Responses prefix beyond the prior signature limit', context => {
  const file = signatureFile(context);
  const store = new SignatureStore(file);
  const history = [user];
  for (let index = 0; index < 12; index++) appendToolResult(store, history, index);
  const before = requestInput(store, history);
  assert.equal(before.filter(item => item.type === 'reasoning').length, 12);
  const laterCalls = Array.from({ length: 2501 }, (_, index) => toolCall(index + 100));
  store.track({ ...scope, sessionId: 'unrelated-session' }, [user]).conceal(laterCalls);

  const resumed = new SignatureStore(file);
  assert.deepEqual(requestInput(resumed, history), before);
  const following = [...history];
  appendToolResult(resumed, following, 12);
  assert.deepEqual(requestInput(resumed, following).slice(0, before.length), before);
});

test('desktop replays indexed legacy records and preserves interleaved writes from separate stores', context => {
  const file = signatureFile(context);
  // The Google-mode CLI still writes the same scoped JSON format as older desktop builds.
  const legacy = new SignatureStore(file, { withLock: (_path, callback) => callback() });
  const history = [user];
  appendToolResult(legacy, history, 3);
  const before = requestInput(legacy, history);
  const left = new SignatureStore(file);
  const right = new SignatureStore(file);
  assert.deepEqual(requestInput(left, history), before);
  assert.deepEqual(requestInput(right, history), before);

  appendToolResult(left, history, 4);
  appendToolResult(right, history, 5);
  assert.deepEqual(requestInput(new SignatureStore(file), history).filter(item => item.type === 'reasoning')
    .map(item => item.encrypted_content), ['fixture-reasoning-3', 'fixture-reasoning-4', 'fixture-reasoning-5']);

  const unrelated = structuredClone(history);
  left.track({ ...scope, sessionId: 'different-session' }, unrelated);
  assert.equal(requestFor(connection, { contents: unrelated }).input.some(item => item.type === 'reasoning'), false);
  assert.deepEqual(requestInput(legacy, history.slice(0, 3)), before);

  fs.renameSync(file + '.sqlite3', file + '.offline');
  assert.deepEqual(requestInput(left, history.slice(0, 3)), before);
});
