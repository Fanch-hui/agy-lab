'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Inventory } = require('../lab/cloud-inventory.cjs');
const { apiHistory, createUsageHistory } = require('../lab/subscription-diagnostics.cjs');
const { createWireCacheObserver, wireBody } = require('../lab/wire-cache-observer.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { variantsFor } = require('../lab/native-models.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { PromptStability } = require('../lab/prompt-stability.cjs');
const { generate } = require('../lab/provider.cjs');
const { mockUpstream } = require('./helpers/upstream-http.cjs');

const endpoint = '/agy-lab-external/v1internal:streamGenerateContent';
const shape = { system: '0123456789abcdef', tools: 'fedcba9876543210', toolList: ['private-tool'] };

function tempDir(t, prefix = 'agy-api-diagnostics-') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function rowsOf(folder) {
  if (!fs.existsSync(folder)) return [];
  return fs.readdirSync(folder).filter(file => file.endsWith('.jsonl')).sort()
    .flatMap(file => fs.readFileSync(path.join(folder, file), 'utf8').trim().split('\n')
      .filter(Boolean).map(JSON.parse));
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

test('desktop API history persists across restarts while the detailed run trace resets', t => {
  const directory = tempDir(t);
  const callsFile = path.join(directory, 'external-calls.jsonl');
  const apiFolder = path.join(directory, 'api-usage');
  const providerModel = 'private-org/deepseek-v4.1-flash';

  let inventory = new Inventory(path.join(directory, 'inventory.json'));
  inventory.externalCall(endpoint, {
    model: 'agy-ext-first', providerModel, shape,
    usage: { promptTokenCount: 11, cachedContentTokenCount: 2, outputTokenCount: 3, thoughtsTokenCount: 1 },
  });
  inventory.close();

  inventory = new Inventory(path.join(directory, 'inventory.json'));
  inventory.externalCall(endpoint, {
    model: 'agy-ext-second', providerModel, session: '0123abcd', shape,
    usage: { promptTokenCount: 22, cachedContentTokenCount: 5, outputTokenCount: 9, thoughtsTokenCount: 4 },
    cacheWriteTokens: 0, generations: 2, postAttempts: 3, usageReports: 1,
    contentsCount: 3, matchedPrefixCount: 2, systemUpdateBytes: 0, durationMs: 0,
    hostOutputLimit: 8192, providerOutputLimit: 16384, effectiveOutputLimit: 4096, thinkingBudget: 1024,
    toolValidationFailures: 0, toolCorrectionAttempts: 0,
    failed: false, cancelled: false, sessionSingleTool: true, recoveredTerminal: true, hostRetryHint: true,
    visibleOutput: true, reasoningOutput: false, recoveryApplied: false,
    finishCategory: 'completed', recoveryReason: 'no_continuation_signal',
    requestType: 'agent', reasoningEffort: 'minimal', requestedServiceTier: 'priority',
    stabilityResetReason: 'checkpoint_partial',
    wire: [
      {
        attempt: 1, generation: 1, protocol: 'chat', maxOutputTokens: 4096, thinkingBudget: 1024,
        outputTokens: 5, reasoningTokens: 2, finishCategory: 'output_truncated',
        visibleOutput: false, reasoningOutput: true, id: 99, body: 'private-wire', requestId: 'private-id',
      },
      {
        attempt: 2, generation: 2, protocol: 'chat', maxOutputTokens: 4096, thinkingBudget: 1024,
        outputTokens: 9, reasoningTokens: 4, finishCategory: 'completed', recoveryReason: 'no_continuation_signal',
        visibleOutput: true, reasoningOutput: false, recoveryApplied: false, body: 'private-wire-body',
      },
    ],
    transportFailures: [
      { attempt: 1, stage: 'awaiting_headers', retry: 'read_reset', code: 'ECONNRESET', elapsedMs: 0,
        httpStatus: 0, syscall: 'private-syscall', address: 'private-address', message: 'private-message' },
      { attempt: 2, stage: 'private-stage', retry: 'private-retry', code: 'ECONNABORTED', elapsedMs: 5,
        httpStatus: 0, message: 'private-message' },
    ],
  });
  assert.equal(inventory.snapshot()[0].recentCalls.length, 1);
  assert.equal(inventory.snapshot()[0].recentCalls[0].model, 'agy-ext-second');
  inventory.close();

  const trace = fs.readFileSync(callsFile, 'utf8');
  assert.doesNotMatch(trace, /agy-ext-first/);
  assert.match(trace, /agy-ext-second/);

  const rows = rowsOf(apiFolder);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].promptTokens, 11);
  assert.equal(rows[0].modelHash, digest(providerModel));
  assert.equal(rows[0].modelName, 'deepseek-v4.1-flash');
  assert.equal(rows[0].modelFamily, 'deepseek');
  assert.equal(rows[0].protocol, undefined);

  const row = rows[1];
  assert.equal(row.modelHash, digest(providerModel));
  assert.equal(row.modelName, 'deepseek-v4.1-flash');
  assert.equal(row.modelFamily, 'deepseek');
  assert.equal(row.protocol, 'chat');
  assert.equal(row.session, '0123abcd');
  assert.equal(row.system, shape.system);
  assert.equal(row.tools, shape.tools);
  assert.equal(row.promptTokens, 22);
  assert.equal(row.cachedTokens, 5);
  assert.equal(row.outputTokens, 9);
  assert.equal(row.reasoningTokens, 4);
  assert.equal(row.cacheWriteTokens, 0);
  assert.equal(row.generations, 2);
  assert.equal(row.postAttempts, 3);
  assert.equal(row.usageReports, 1);
  assert.equal(row.durationMs, 0);
  assert.equal(row.systemUpdateBytes, 0);
  assert.equal(row.contentsCount, 3);
  assert.equal(row.matchedPrefixCount, 2);
  assert.equal(row.hostOutputLimit, 8192);
  assert.equal(row.providerOutputLimit, 16384);
  assert.equal(row.effectiveOutputLimit, 4096);
  assert.equal(row.thinkingBudget, 1024);
  assert.equal(row.toolValidationFailures, 0);
  assert.equal(row.toolCorrectionAttempts, 0);
  assert.equal(row.failed, false);
  assert.equal(row.cancelled, false);
  assert.equal(row.recoveredTerminal, true);
  assert.equal(row.hostRetryHint, true);
  assert.equal(row.visibleOutput, true);
  assert.equal(row.reasoningOutput, false);
  assert.equal(row.recoveryApplied, false);
  assert.equal(row.finishCategory, 'completed');
  assert.equal(row.recoveryReason, 'no_continuation_signal');
  assert.equal(row.requestType, 'agent');
  assert.equal(row.effort, 'minimal');
  assert.equal(row.requestedServiceTier, 'priority');
  assert.equal(row.stabilityResetReason, 'checkpoint_partial');
  assert.deepEqual(row.attempts, [
    {
      attempt: 1, generation: 1, maxOutputTokens: 4096, thinkingBudget: 1024,
      outputTokens: 5, reasoningTokens: 2, protocol: 'chat', finishCategory: 'output_truncated',
      visibleOutput: false, reasoningOutput: true,
    },
    {
      attempt: 2, generation: 2, maxOutputTokens: 4096, thinkingBudget: 1024,
      outputTokens: 9, reasoningTokens: 4, protocol: 'chat', finishCategory: 'completed',
      recoveryReason: 'no_continuation_signal', visibleOutput: true, reasoningOutput: false, recoveryApplied: false,
    },
  ]);
  assert.deepEqual(row.failures, [
    { attempt: 1, httpStatus: 0, elapsedMs: 0, stage: 'awaiting_headers', retry: 'read_reset', code: 'ECONNRESET' },
    { attempt: 2, httpStatus: 0, elapsedMs: 5 },
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /private-|agy-ext-|private-tool/);

  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(apiFolder).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(apiFolder, new Date().toISOString().slice(0, 10) + '.jsonl')).mode & 0o777, 0o600);
  }
});

test('API records keep only allowlisted fields and public model identities', t => {
  const directory = tempDir(t);
  const history = apiHistory(directory);
  const now = new Date().toISOString();
  history.append({
    at: now,
    providerModel: 'private-model',
    model: 'agy-ext-private',
    protocol: 'private-protocol',
    wire: [
      { protocol: 'private-wire', attempt: 1, maxOutputTokens: 100, body: 'private-body' },
      { protocol: 'responses', attempt: 2, generation: 1, maxOutputTokens: 200, body: 'private-body', count: 99 },
    ],
    generations: 0, postAttempts: 1, promptTokens: 0, cacheWriteTokens: 0,
    toolValidationFailures: 0, toolCorrectionAttempts: 0,
    session: 'private-session', system: 'private-system', tools: 'private-tools',
    requestType: 'private-request', reasoningEffort: 'private-effort', requestedServiceTier: 'private-tier',
    stabilityResetReason: 'private-reset', finishCategory: 'private-finish', recoveryReason: 'private-recovery',
    failed: 'private-failed', cancelled: false, sessionSingleTool: true, recoveredTerminal: true, hostRetryHint: 'private-hint',
    account: 'private-account', headers: { authorization: 'private-auth' }, apiKey: 'private-key',
    url: 'https://private.example', requestId: 'private-request-id', error: 'private-message',
    transportFailures: [
      { attempt: 1, stage: 'private-stage', retry: 'private-retry', code: 'private-code',
        httpStatus: 0, elapsedMs: 0, message: 'private-message', address: 'private-address' },
    ],
  });
  history.append({
    at: now,
    providerModel: 'google/gemini-4-helium',
    generations: 1,
    wire: Array.from({ length: 65 }, (_, index) => ({
      protocol: 'gemini', attempt: index + 1, body: 'private-body',
    })),
  });
  const models = [
    ['deepseek/deepseek-v4.1-flash', 'deepseek-v4.1-flash', 'deepseek'],
    ['openai/gpt-6.2-sol', 'gpt-6.2-sol', 'openai'],
    ['openai/gpt-5.3-codex', 'gpt-5.3-codex', 'openai'],
    ['anthropic/claude-sonnet-4-6', 'claude-sonnet-4-6', 'anthropic'],
    ['google/gemini-4-helium', 'gemini-4-helium', 'google'],
    ['zai/glm-5.3:free', 'glm-5.3', 'zhipu'],
    ['private-org/my-secret-model', undefined, 'other'],
  ];
  for (const [index, [providerModel]] of models.entries()) {
    history.append({ at: now, providerModel, generations: index + 2 });
  }

  const rows = rowsOf(path.join(directory, 'api-usage'));
  assert.equal(rows.length, 2 + models.length);
  const [privateRow, truncatedRow] = rows;
  assert.equal(privateRow.modelHash, digest('private-model'));
  assert.equal(privateRow.modelName, undefined);
  assert.equal(privateRow.modelFamily, 'other');
  assert.equal(privateRow.protocol, 'responses');
  assert.equal(privateRow.generations, 0);
  assert.equal(privateRow.promptTokens, 0);
  assert.equal(privateRow.cacheWriteTokens, 0);
  assert.equal(privateRow.toolValidationFailures, 0);
  assert.equal(privateRow.toolCorrectionAttempts, 0);
  assert.equal(privateRow.cancelled, false);
  assert.equal(privateRow.sessionSingleTool, true);
  assert.equal(privateRow.recoveredTerminal, true);
  assert.equal(privateRow.failed, undefined);
  assert.equal(privateRow.hostRetryHint, undefined);
  assert.equal(privateRow.requestType, undefined);
  assert.equal(privateRow.effort, undefined);
  assert.equal(privateRow.requestedServiceTier, undefined);
  assert.equal(privateRow.stabilityResetReason, undefined);
  assert.equal(privateRow.finishCategory, undefined);
  assert.equal(privateRow.recoveryReason, undefined);
  assert.equal(privateRow.session, undefined);
  assert.equal(privateRow.system, undefined);
  assert.equal(privateRow.tools, undefined);
  assert.deepEqual(privateRow.attempts, [
    { attempt: 1, maxOutputTokens: 100 },
    { attempt: 2, generation: 1, maxOutputTokens: 200, protocol: 'responses' },
  ]);
  assert.deepEqual(privateRow.failures, [{ attempt: 1, httpStatus: 0, elapsedMs: 0 }]);
  assert.doesNotMatch(JSON.stringify(privateRow), /private-|agy-ext-|authorization/);

  assert.equal(truncatedRow.protocol, 'gemini');
  assert.equal(truncatedRow.modelName, 'gemini-4-helium');
  assert.equal(truncatedRow.modelFamily, 'google');
  assert.equal(truncatedRow.attempts.length, 64);
  assert.equal(truncatedRow.attempts.at(-1).attempt, 64);
  assert.equal(truncatedRow.attemptsTruncated, true);

  for (const [index, [, expectedName, expectedFamily]] of models.entries()) {
    const row = rows[index + 2];
    assert.equal(row.modelName, expectedName, expectedName ?? 'private');
    assert.equal(row.modelFamily, expectedFamily);
    assert.equal(row.modelHash, digest(models[index][0]));
  }
});

test('subscription and API histories share retention rules but stay in separate folders', t => {
  const directory = tempDir(t);
  const inventory = new Inventory(path.join(directory, 'inventory.json'));
  inventory.externalCall(endpoint, {
    subscription: true, providerModel: 'gpt-6.2-sol', model: 'agy-ext-subscription', shape,
    usage: { promptTokenCount: 7 }, generations: 1,
  });
  inventory.externalCall(endpoint, {
    providerModel: 'deepseek-v4.1-flash', model: 'agy-ext-api', shape,
    usage: { promptTokenCount: 9 }, generations: 1,
  });
  inventory.close();

  const subscription = rowsOf(path.join(directory, 'subscription-usage'));
  const api = rowsOf(path.join(directory, 'api-usage'));
  assert.equal(subscription.length, 1);
  assert.equal(api.length, 1);
  assert.equal(subscription[0].model, 'gpt-6.2-sol');
  assert.equal(subscription[0].modelHash, undefined);
  assert.equal(subscription[0].protocol, undefined);
  assert.equal(api[0].modelHash, digest('deepseek-v4.1-flash'));
  assert.equal(api[0].model, undefined);
  assert.equal(api[0].promptTokens, 9);
});

test('usage histories keep seven UTC dates and prune both folders on day rollover', t => {
  const directory = tempDir(t);
  const today = Date.parse(new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z');
  const day = offset => new Date(today + offset * 86_400_000).toISOString().slice(0, 10);
  const subscriptionFolder = path.join(directory, 'subscription-usage');
  const apiFolder = path.join(directory, 'api-usage');
  for (const folder of [subscriptionFolder, apiFolder]) {
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, day(-7) + '.jsonl'), 'expired');
    fs.writeFileSync(path.join(folder, day(-7) + '.1.jsonl'), 'expired');
    fs.writeFileSync(path.join(folder, day(-6) + '.jsonl'), 'kept');
    fs.writeFileSync(path.join(folder, day(-6) + '.1.jsonl'), 'kept');
    fs.writeFileSync(path.join(folder, 'keep.txt'), 'unrelated');
  }
  const history = createUsageHistory(directory);
  for (const folder of [subscriptionFolder, apiFolder]) {
    assert.equal(fs.existsSync(path.join(folder, day(-7) + '.jsonl')), false);
    assert.equal(fs.existsSync(path.join(folder, day(-7) + '.1.jsonl')), false);
    assert.equal(fs.readFileSync(path.join(folder, day(-6) + '.jsonl'), 'utf8'), 'kept');
    assert.equal(fs.readFileSync(path.join(folder, day(-6) + '.1.jsonl'), 'utf8'), 'kept');
    assert.equal(fs.readFileSync(path.join(folder, 'keep.txt'), 'utf8'), 'unrelated');
  }
  history.appendSubscription({ at: day(0) + 'T12:00:00.000Z', providerModel: 'gpt-6.2-sol' });
  history.appendApi({ at: day(0) + 'T12:00:00.000Z', providerModel: 'deepseek-v4.1-flash' });
  assert.equal(fs.existsSync(path.join(subscriptionFolder, day(0) + '.jsonl')), true);
  assert.equal(fs.existsSync(path.join(apiFolder, day(0) + '.jsonl')), true);

  history.appendApi({ at: day(1) + 'T00:05:00.000Z', providerModel: 'deepseek-v4.1-flash' });
  for (const folder of [subscriptionFolder, apiFolder]) {
    assert.equal(fs.existsSync(path.join(folder, day(-6) + '.jsonl')), false);
    assert.equal(fs.existsSync(path.join(folder, day(-6) + '.1.jsonl')), false);
    assert.equal(fs.existsSync(path.join(folder, 'keep.txt')), true);
  }
  assert.equal(fs.existsSync(path.join(apiFolder, day(1) + '.jsonl')), true);
  assert.equal(fs.existsSync(path.join(subscriptionFolder, day(1) + '.jsonl')), false);
});

test('API history rotates at two MiB and leaves unrelated files untouched', t => {
  const directory = tempDir(t);
  const folder = path.join(directory, 'api-usage');
  fs.mkdirSync(folder);
  const today = new Date().toISOString().slice(0, 10);
  const file = path.join(folder, today + '.jsonl');
  const previous = path.join(folder, today + '.1.jsonl');
  fs.writeFileSync(file, Buffer.alloc(2 * 1024 * 1024));
  fs.writeFileSync(previous, 'older-file');
  fs.writeFileSync(path.join(folder, 'keep.txt'), 'unrelated');
  apiHistory(directory).append({ at: new Date().toISOString(), postAttempts: 1, providerModel: 'deepseek-v4.1-flash' });
  assert.equal(fs.statSync(previous).size, 2 * 1024 * 1024);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].postAttempts, 1);
  assert.equal(fs.readFileSync(path.join(folder, 'keep.txt'), 'utf8'), 'unrelated');
});

test('unsafe usage folders or files report only safe codes and never follow symlinks', t => {
  const original = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args.join(' '));
  t.after(() => { console.error = original; });
  const directory = tempDir(t);
  const target = path.join(directory, 'target');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep.txt'), 'sentinel');
  fs.writeFileSync(path.join(directory, 'subscription-usage'), 'private-blocking-file');
  if (process.platform === 'win32') fs.writeFileSync(path.join(directory, 'api-usage'), 'private-blocking-file');
  else fs.symlinkSync(target, path.join(directory, 'api-usage'), 'dir');

  const inventory = new Inventory(path.join(directory, 'inventory.json'));
  inventory.externalCall(endpoint, {
    providerModel: 'deepseek-v4.1-flash', shape, generations: 1, usage: { promptTokenCount: 1 },
  });
  inventory.close();
  assert.ok(errors.length >= 2);
  assert.ok(errors.every(message => message.includes('INTERNAL_ERROR') && !/private-|sentinel|keep\.txt/.test(message)));
  assert.deepEqual(fs.readdirSync(target), ['keep.txt']);

  if (process.platform !== 'win32') {
    const second = tempDir(t);
    const apiFolder = path.join(second, 'api-usage');
    fs.mkdirSync(apiFolder);
    const linked = path.join(second, 'linked.jsonl');
    fs.writeFileSync(linked, 'untouched');
    const today = new Date().toISOString().slice(0, 10);
    fs.symlinkSync(linked, path.join(apiFolder, today + '.jsonl'), 'file');
    const before = errors.length;
    const linkedInventory = new Inventory(path.join(second, 'inventory.json'));
    linkedInventory.externalCall(endpoint, {
      providerModel: 'deepseek-v4.1-flash', shape, generations: 1, usage: { promptTokenCount: 1 },
    });
    linkedInventory.close();
    assert.ok(errors.length > before);
    assert.match(errors.at(-1), /INTERNAL_ERROR/);
    assert.doesNotMatch(errors.at(-1), /untouched|linked\.jsonl/);
    assert.equal(fs.readFileSync(linked, 'utf8'), 'untouched');
    assert.equal(fs.existsSync(path.join(apiFolder, today + '.1.jsonl')), false);
  }
});

test('CLI factory inventories and in-memory inventories never create usage history folders', t => {
  const directory = tempDir(t);
  const inventory = new Inventory(() => path.join(directory, 'cli-inventory.json'));
  assert.equal(inventory.usageHistory, undefined);
  assert.deepEqual(fs.readdirSync(directory), []);
  inventory.externalCall(endpoint, {
    subscription: true, providerModel: 'gpt-6.2-sol', shape, generations: 1, usage: { promptTokenCount: 1 },
  });
  inventory.externalCall(endpoint, {
    providerModel: 'deepseek-v4.1-flash', shape, generations: 1, usage: { promptTokenCount: 1 },
  });
  inventory.close();
  assert.equal(inventory.usageHistory, undefined);
  assert.equal(fs.existsSync(path.join(directory, 'subscription-usage')), false);
  assert.equal(fs.existsSync(path.join(directory, 'api-usage')), false);

  const memory = new Inventory();
  memory.externalCall(endpoint, {
    providerModel: 'deepseek-v4.1-flash', shape, generations: 1, usage: { promptTokenCount: 1 },
  });
  assert.equal(memory.usageHistory, undefined);
  assert.equal(memory.snapshot().length, 1);
  memory.close();
});

test('wire snapshots label all four outbound protocols without retaining private fields', () => {
  const cases = [
    [{ input: [] }, 'responses'],
    [{ contents: [] }, 'gemini'],
    [{ messages: [], stream_options: { include_usage: true } }, 'chat'],
    [{ messages: [] }, 'anthropic'],
  ];
  for (const [payload, expected] of cases) {
    const result = { generations: 1, postAttempts: 1 };
    const wire = createWireCacheObserver()(result, 'scope');
    wireBody({ ...payload, model: 'private-model' }, {}, wire);
    wire.post();
    assert.equal(result.wire[0].protocol, expected);
    assert.doesNotMatch(JSON.stringify(result), /private-model/);
  }
});

test('real Chat route stores sanitized API history with per-generation correction attempts', async t => {
  const directory = tempDir(t);
  const connection = {
    id: 'upstream-fixture', model: 'glm-5.3', baseUrl: 'https://model.example.test/v1',
    apiKey: 'private-key', providerOutputTokens: 4096, contextTokens: 512000,
  };
  const schema = {
    type: 'object', additionalProperties: false, required: ['CommandLine'],
    properties: { CommandLine: { type: 'string', minLength: 1 }, WaitMsBeforeAsync: { type: 'integer' } },
  };
  const tools = [{ functionDeclarations: [{ name: 'run_command', parametersJsonSchema: schema }] }];
  const sse = events => new Response(events.map(event =>
    `data: ${event === '[DONE]' ? event : JSON.stringify(event)}\n\n`).join(''),
  { headers: { 'content-type': 'text/event-stream' } });
  let posts = 0;
  mockUpstream(t, () => {
    posts++;
    if (posts === 1) {
      return sse([
        { choices: [{ delta: { content: 'Checking.' } }] },
        { choices: [{ delta: { tool_calls: [{
          index: 0, id: 'call_bad_upstream',
          function: { name: 'run_command', arguments: JSON.stringify({ CommandLine2: 'echo SECRET', WaitMsBeforeAsync: 'later' }) },
        }] }, finish_reason: 'tool_calls' }] },
        { choices: [], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } },
        '[DONE]',
      ]);
    }
    return sse([
      { choices: [{ delta: { tool_calls: [{
        index: 0, id: 'call_ok_upstream',
        function: { name: 'run_command', arguments: JSON.stringify({ CommandLine: 'echo ok', WaitMsBeforeAsync: 1 }) },
      }] }, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 30, completion_tokens: 7, total_tokens: 37 } },
      '[DONE]',
    ]);
  });
  const route = createNativeRoute({
    listConnections: () => [connection], getConnection: () => connection, generate,
    signatures: new SignatureStore(), stability: new PromptStability(),
  });
  const response = {
    writes: [], on() {}, writeHead(status) { this.statusCode = status; this.headersSent = true; },
    write(chunk) { this.writes.push(String(chunk)); return true; }, end(chunk) { if (chunk) this.writes.push(String(chunk)); },
  };
  const model = variantsFor(connection).find(variant => variant.effort === 'high').id;
  const result = await route.handle({
    model, requestType: 'agent',
    request: {
      sessionId: 'upstream-session', tools,
      contents: [{ role: 'user', parts: [{ text: 'run tests' }] }],
    },
  }, response);
  assert.equal(posts, 2);
  const inventory = new Inventory(path.join(directory, 'inventory.json'));
  inventory.externalCall('/agy-lab-external/generate', { ...result, model });
  inventory.close();

  const [row] = rowsOf(path.join(directory, 'api-usage'));
  assert.equal(row.protocol, 'chat');
  assert.equal(row.modelName, 'glm-5.3');
  assert.equal(row.modelFamily, 'zhipu');
  assert.equal(row.modelHash, digest('glm-5.3'));
  assert.equal(row.generations, 2);
  assert.equal(row.postAttempts, 2);
  assert.equal(row.usageReports, 2);
  assert.equal(row.toolCorrectionAttempts, 1);
  assert.equal(row.toolValidationFailures, 1);
  assert.equal(row.finishCategory, 'tool_call');
  assert.equal(row.promptTokens, 50);
  assert.equal(row.outputTokens, 12);
  assert.equal(row.effectiveOutputLimit, 4096);
  assert.equal(row.visibleOutput, false);
  assert.equal(row.reasoningOutput, false);
  assert.equal(row.attempts.length, 2);
  assert.deepEqual(row.attempts.map(attempt => [attempt.attempt, attempt.generation, attempt.protocol, attempt.maxOutputTokens]),
    [[1, 1, 'chat', 4096], [2, 2, 'chat', 4096]]);
  assert.doesNotMatch(JSON.stringify(row),
    /SECRET|call_bad_upstream|call_ok_upstream|echo ok|private-key|model\.example\.test|run_command|upstream-session|Checking/);
});
