'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBotEngine } = require('../lab/bot-engine.cjs');
const { createBotHistoryFacade } = require('../lab/bot-history-storage.cjs');
const {
  validateStructuredSummary, validateCheckpoint, sourceVersionFor, generateSummaryCandidate,
  continuousCompletedTurns, SUMMARY_METHOD, SUMMARY_INPUT_CAP, SUMMARY_OUTPUT_CAP,
} = require('../lab/bot-compaction.cjs');
const { createBudgetWire } = require('../lab/bot-context-request.cjs');
const { createUsageStore } = require('../lab/bot-usage.cjs');
const { createBotHistorySqlite } = require('../lab/bot-history-sqlite.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bot-summary-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedDefault(dir, turns = 10, prefix = 'seed') {
  const facade = createBotHistoryFacade({ masterDir: dir });
  const start = facade.getDesktopMessages('default').length / 2;
  for (let index = 0; index < turns; index += 1) {
    const n = start + index;
    const first = n === 0 ? '最早原文 ' : '';
    const recent = n >= start + turns - 4 ? '近期原文 ' : '';
    facade.appendMessage({
      channel: 'desktop', sessionId: 'default', role: 'user', requestId: `${prefix}u${n}`,
      text: `${first}背景资料${'内容'.repeat(350)}`,
    });
    facade.appendMessage({
      channel: 'desktop', sessionId: 'default', role: 'assistant', requestId: `${prefix}u${n}`,
      text: `${recent}阶段回复${'结果'.repeat(300)}`,
    });
  }
  facade.close();
}

function defaultConnection() {
  return {
    id: 'c1', displayName: 'C1', model: 'mock', baseUrl: 'https://example.test/v1',
    contextTokens: 12000, providerContextTokens: 12000, providerOutputTokens: 1024,
  };
}

function makeEngine(dir, t, opts = {}) {
  const connections = opts.connections || [defaultConnection()];
  const calls = [];
  const summaryMode = { value: opts.summaryMode || 'valid' };
  let deferredSummary = opts.deferredSummary || null;
  const account = { value: opts.siwcAccountId || 'acct-a' };
  const mainCalls = () => calls.filter(call => call.streamRetries !== 0);
  const summaryCalls = () => calls.filter(call => call.streamRetries === 0);
  const tools = {
    getDeclarations: () => [{ name: 'safe_query', parametersJsonSchema: { type: 'object', properties: {} } }],
    listProjects: () => ({ projects: [] }),
    scheduler: { list: () => [], findByOperation: () => null },
  };
  const engine = createBotEngine({
    masterDir: dir,
    botTools: tools,
    listConnections: () => connections,
    resolveConnection: async id => ({
      ...(connections.find(item => item.id === id) || connections[0]),
      id, apiKey: 'test-key', siwcAccountId: account.value,
    }),
    generateFn: async call => {
      calls.push(call);
      if (call.streamRetries === 0) {
        if (deferredSummary) await deferredSummary(call);
        if (summaryMode.value === 'invalid-json') {
          call.onPost?.();
          call.onChunk({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'not json' }] } }] });
          call.onUsage?.({ promptTokenCount: 90, outputTokenCount: 15 });
          return;
        }
        call.onPost?.();
        const lines = call.request.contents[0].parts[0].text.split('\n');
        const sources = JSON.parse(lines[1]);
        const goal = summaryMode.value === 'second' ? '二次目标' : '整理目标';
        const body = {
          goal, decisions: ['继续执行'], verified: ['已核对进度'], progress: '已整理',
          unresolved: [], next: ['继续下一步'], inferences: [], constraints: [], identifiers: [], sources,
        };
        if (summaryMode.value === 'constraint') {
          body.constraints = ['不要发布'];
          body.identifiers = ['job-123'];
        }
        call.onChunk({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(body) }] } }] });
        call.onUsage?.({ promptTokenCount: 100, outputTokenCount: 20, cachedContentTokenCount: 5 });
        return;
      }
      call.onPost?.();
      call.onChunk({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '主回答' }] } }] });
      call.onUsage?.({ promptTokenCount: 500, outputTokenCount: 30 });
    },
  });
  if (opts.enableSummary !== false) {
    engine.setConfig({ connectionId: connections[0].id });
    engine.setConfig({ summary: { connectionId: connections[0].id, enabled: true } });
  } else {
    engine.setConfig({ connectionId: connections[0].id });
  }
  t.after(() => { try { engine.close(); } catch { /* already closed */ } });
  return { engine, calls, mainCalls, summaryCalls, tools, connections, summaryMode, account };
}

async function sendAuthorized(engine, text, extra = {}) {
  const requestId = extra.requestId || `req-${Math.random().toString(36).slice(2, 9)}`;
  const args = { text, requestId };
  const first = await engine.sendMessage(args);
  if (!first.needsAuthorization) return first;
  return engine.sendMessage({ ...args, recipientChallenge: first.challenge, recipientChoice: 'session' });
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function summaryBodyFor(request, overrides = {}) {
  const metaIndex = request.contents[0].parts[0].text.split('\n').findIndex(line => line.startsWith('{"startSeq"'));
  const sources = JSON.parse(request.contents[0].parts[0].text.split('\n')[metaIndex]);
  return {
    goal: '整理目标', decisions: [], verified: [], progress: '已整理', unresolved: [],
    next: [], inferences: [], constraints: [], identifiers: [], sources, ...overrides,
  };
}

function syntheticMessages() {
  return [
    { seq: 1, role: 'user', text: '背景资料'.repeat(80), requestId: 'q1', status: 'complete', generation: 1, messageId: 'm1' },
    { seq: 2, role: 'assistant', text: '阶段回复'.repeat(80), requestId: 'q1', status: 'complete', generation: 1, messageId: 'm2' },
    { seq: 3, role: 'user', text: '补充内容'.repeat(80), requestId: 'q2', status: 'complete', generation: 1, messageId: 'm3' },
    { seq: 4, role: 'assistant', text: '完成结果'.repeat(80), requestId: 'q2', status: 'complete', generation: 1, messageId: 'm4' },
  ];
}

test('structured summary validation preserves constraints identifiers paths filenames numbers and negation', () => {
  const turns = [{
    startSeq: 1, endSeq: 2,
    user: { seq: 1, text: '约束：不要发布。请检查 src/app.js 和 job-123，共 42 项。' },
    assistant: { seq: 2, text: '已检查 src/app.js，任务 job-123 共 42 项。' },
  }];
  const valid = {
    goal: '核对任务', decisions: ['保留 src/app.js'], verified: ['job-123 已核对 42 项'],
    progress: '已完成', unresolved: [], next: [], inferences: [],
    constraints: ['约束：不要发布'], identifiers: ['src/app.js', 'job-123', '42'],
    sources: { startSeq: 1, endSeq: 2, prevId: null },
  };
  const check = (structured, previousCheckpoint = null) => validateStructuredSummary({
    structured, turns, previousCheckpoint, startSeq: 1, endSeq: 2,
  });
  assert.equal(check(valid), true, 'valid structured summary passes');
  assert.equal(check({ ...valid, identifiers: ['src/app.js', '42'] }), false, 'missing identifier rejected');
  assert.equal(check({ ...valid, decisions: ['查看 /etc/passwd'] }), false, 'invented path rejected');
  assert.equal(check({ ...valid, identifiers: [...valid.identifiers, 'fake.py'] }), false, 'invented identifier rejected');
  assert.equal(check({ ...valid, identifiers: ['src/app.cjs', 'job-123', '42'] }), false, 'wrong filename rejected');
  assert.equal(check({ ...valid, progress: '完成 43 项' }), false, 'invented number rejected');
  assert.equal(check({ ...valid, identifiers: ['src/app.js', 'job-123'] }), false, 'missing number rejected');
  assert.equal(check({ ...valid, constraints: ['不要发布'] }), false, 'exact negation clause must remain verbatim');
  assert.equal(check({ ...valid, constraints: ['约束：不要发布', '禁止访问网络'] }), false, 'invented negation rejected');
  assert.equal(check({ ...valid, sources: { ...valid.sources, extra: true } }), false, 'extra source key rejected');
  assert.equal(check({ ...valid, sources: { ...valid.sources, startSeq: '1' } }), false, 'string source number rejected');
  assert.equal(check({ ...valid, extraField: 'x' }), false, 'extra structured field rejected');

  const previousStructured = {
    ...valid, goal: '旧目标', sources: { startSeq: 1, endSeq: 2, prevId: null },
  };
  const previousCheckpoint = {
    id: 'cp-prev123', summary: JSON.stringify(previousStructured), structured: previousStructured,
  };
  const currentTurns = [{
    startSeq: 3, endSeq: 4,
    user: { seq: 3, text: '继续核对 src/app.js 的 42 项，不要发布。' },
    assistant: { seq: 4, text: '继续完成。' },
  }];
  const meta = { startSeq: 3, endSeq: 4, prevId: 'cp-prev123' };
  const oldPreserved = {
    goal: '新目标', decisions: [], verified: [], progress: '继续完成', unresolved: [], next: [], inferences: [],
    constraints: ['约束：不要发布', '继续核对 src/app.js 的 42 项，不要发布'],
    identifiers: ['src/app.js', 'job-123', '42'], sources: meta,
  };
  const checkNext = structured => validateStructuredSummary({
    structured, turns: currentTurns, previousCheckpoint, startSeq: 3, endSeq: 4,
  });
  assert.equal(checkNext(oldPreserved), true, 'previous constraints and identifiers retained');
  assert.equal(checkNext({ ...oldPreserved, constraints: oldPreserved.constraints.slice(1) }), false, 'old constraint must remain');
  assert.equal(checkNext({ ...oldPreserved, identifiers: ['src/app.js', '42'] }), false, 'old identifier must remain');
  assert.equal(checkNext({ ...oldPreserved, constraints: ['不要发布'] }), false, 'current exact negation required');
});

test('checkpoint validation enforces covered chain, generation, source bits and mutation invalidation', () => {
  const messages = syntheticMessages();
  const structured = {
    goal: '整理', decisions: [], verified: [], progress: '好', unresolved: [], next: [], inferences: [],
    constraints: [], identifiers: [], sources: { startSeq: 1, endSeq: 4, prevId: null },
  };
  const checkpoint = {
    id: 'cp-valid123', sessionId: 's1', startSeq: 1, endSeq: 4,
    sourceVersion: sourceVersionFor({ sessionId: 's1', generation: 1, startSeq: 1, endSeq: 4, prevId: null, messages }),
    prevId: null, summary: JSON.stringify(structured), method: SUMMARY_METHOD,
  };
  assert.equal(validateCheckpoint({ checkpoint, sessionId: 's1', generation: 1, messages }), true);
  assert.equal(validateCheckpoint({ checkpoint, sessionId: 's1', generation: 2, messages }), false, 'generation mismatch rejected');
  assert.equal(validateCheckpoint({
    checkpoint, sessionId: 's1', generation: 1, messages: messages.map((message, index) => (index === 0 ? { ...message, text: '被修改' } : message)),
  }), false, 'early source mutation invalidates whole chain');
  assert.equal(validateCheckpoint({
    checkpoint, sessionId: 's1', generation: 1, messages: messages.map((message, index) => (index === 1 ? { ...message, replayBlocked: true } : message)),
  }), false, 'blocked earlier source invalidates chain');
  assert.equal(validateCheckpoint({ checkpoint, sessionId: 's1', generation: 1, messages: messages.slice(0, 3) }), false, 'missing tail rejected');
  assert.equal(validateCheckpoint({ checkpoint: { ...checkpoint, sourceVersion: 'cp-bad' }, sessionId: 's1', generation: 1, messages }), false);
  assert.equal(validateCheckpoint({ checkpoint: { ...checkpoint, id: 'bad-id' }, sessionId: 's1', generation: 1, messages }), false);
  assert.equal(validateCheckpoint({
    checkpoint, sessionId: 's1', generation: 1,
    messages: messages.map(message => ({ ...message, generation: message.seq <= 2 ? 0 : 1 })),
  }), false, 'mixed generation prefix rejected');
  assert.equal(continuousCompletedTurns(messages, { afterSeq: 0 }).length, 2);
});

test('summary generator accepts one valid normal POST and rejects missing terminal, extra POST, tools, and oversized output', async () => {
  const messages = syntheticMessages();
  const baseOptions = {
    connection: { id: 'c1', model: 'mock', contextTokens: 4000, providerContextTokens: 4000, providerOutputTokens: 1000 },
    messages, sessionId: 's1', generation: 1, budget: 3600,
    ctx: { requestId: 'r1', modelHash: 'm' },
  };
  async function run(behavior, overrides = {}) {
    const calls = [];
    const result = await generateSummaryCandidate({
      ...baseOptions, ...overrides,
      generateFn: async opts => {
        calls.push(opts);
        await behavior(opts);
      },
    });
    return { result, calls };
  }
  const validBehavior = async opts => {
    opts.onPost();
    opts.onChunk({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(summaryBodyFor(opts.request)) }] } }] });
    opts.onUsage({ promptTokenCount: 200, outputTokenCount: 30, cachedContentTokenCount: 4 });
  };
  const ok = await run(validBehavior);
  assert.equal(ok.result.ok, true);
  assert.equal(ok.calls.length, 1);
  assert.equal(ok.calls[0].request.tools, undefined, 'summary call has no tools');
  assert.equal(ok.calls[0].streamRetries, 0);
  assert.equal(ok.calls[0].wire.getTerminal().terminal, null);
  const meta = JSON.parse(ok.calls[0].request.contents[0].parts[0].text.split('\n')[1]);
  assert.deepEqual(Object.keys(meta).sort(), ['endSeq', 'prevId', 'startSeq']);
  assert.equal(ok.calls[0].request.contents[0].parts[0].text.includes('sessionId'), false, 'no raw session identifier sent');
  assert.equal(ok.result.candidate.structured.sources.endSeq, 4);

  const missing = await run(async opts => {
    opts.onPost();
    opts.onChunk({ candidates: [{ content: { parts: [{ text: JSON.stringify(summaryBodyFor(opts.request)) }] } }] });
  });
  assert.equal(missing.result.ok, false);
  assert.equal(missing.result.reason, 'missing_terminal');

  const extra = await run(async opts => {
    opts.onPost();
    opts.onPost();
  });
  assert.equal(extra.result.ok, false);
  assert.equal(extra.result.reason, 'extra_post');

  const tool = await run(async opts => {
    opts.onPost();
    opts.onChunk({
      candidates: [{
        finishReason: 'STOP',
        content: { parts: [{ functionCall: { name: 'safe_query', args: {} } }, { text: JSON.stringify(summaryBodyFor(opts.request)) }] },
      }],
    });
  });
  assert.equal(tool.result.ok, false);
  assert.equal(tool.result.reason, 'invalid_model_reply');

  const truncated = await run(async opts => {
    opts.onPost();
    opts.onChunk({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{}' }] } }] });
  });
  assert.equal(truncated.result.ok, false);
  assert.equal(truncated.result.reason, 'invalid_model_reply');

  const wireTool = await run(async opts => {
    opts.onPost();
    opts.wire.terminal('stop', { toolStarted: true });
  });
  assert.equal(wireTool.result.ok, false);
  assert.equal(wireTool.result.reason, 'abnormal_terminal');

  const tooLong = await run(async opts => {
    opts.onPost();
    opts.onChunk({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'x'.repeat(900) }] } }] });
  }, { budget: 2000 });
  assert.equal(tooLong.result.ok, false);
  assert.equal(tooLong.result.reason, 'truncated_output');

  const overChars = await run(async opts => {
    opts.onPost();
    opts.onChunk({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'x'.repeat(17000) }] } }] });
  }, { budget: 100000, connection: { id: 'c1', model: 'mock', contextTokens: 100000, providerContextTokens: 100000, providerOutputTokens: 4096 } });
  assert.equal(overChars.result.ok, false);
  assert.equal(overChars.result.reason, 'invalid_model_reply');
  assert.equal(SUMMARY_INPUT_CAP, 16384);
  assert.equal(SUMMARY_OUTPUT_CAP, 2048);
});

test('engine default opt-in, config atomicity, single guarded summary, split usage, read-only preview and restart persistence', async t => {
  const dir = tempDir(t);
  seedDefault(dir, 10);
  const { engine, calls, mainCalls, summaryCalls, connections, summaryMode } = makeEngine(dir, t, { enableSummary: false });
  assert.equal(engine.getState().config.summaryEnabled, false);
  assert.throws(() => engine.setConfig({ summary: { connectionId: 'missing', enabled: true } }), /不存在|不可用/);
  assert.throws(() => engine.setConfig({ connectionId: 'c2', summary: { connectionId: 'missing', enabled: true } }), /不存在|不可用/);
  assert.equal(engine.getState().config.connectionId, 'c1', 'failed config patch must not partially apply');
  const beforePreview = engine.contextPreview({ draft: '继续', connectionId: 'c1' });
  assert.equal(beforePreview.plan.overThreshold, true);
  assert.ok(beforePreview.plan.prefixEndSeq > 0);
  assert.equal(typeof beforePreview.summary, 'number');
  assert.equal(beforePreview.checkpoint, null);

  const first = await sendAuthorized(engine, '先普通发送');
  assert.ok(first.reply);
  assert.equal(summaryCalls().length, 0, 'opt-in defaults off');
  assert.equal(mainCalls().length, 1);

  engine.setConfig({ summary: { connectionId: 'c1', enabled: true } });
  assert.equal(engine.getState().config.summaryEnabled, true);
  const sent = await sendAuthorized(engine, '现在继续', { requestId: 'main-1' });
  assert.ok(sent.reply);
  assert.equal(summaryCalls().length, 1, 'exactly one extra summary POST');
  assert.equal(mainCalls().length, 2, 'one main request for this turn');
  const summaryCall = summaryCalls()[0];
  const mainCall = mainCalls().at(-1);
  assert.equal(summaryCall.request.tools, undefined, 'summary never declares tools');
  assert.ok(mainCall.request.tools?.length, 'main request keeps tools');
  assert.notEqual(summaryCall.cache.key, mainCall.cache.key, 'summary cache namespace independent');
  assert.notEqual(summaryCall.cache.session, mainCall.cache.session);
  const mainContents = JSON.stringify(mainCall.request.contents);
  assert.match(mainContents, /整理目标/);
  assert.match(mainContents, /近期原文/);
  assert.equal(mainContents.includes('最早原文'), false, 'covered prefix replaced by summary');

  const summary = engine.summaryGet();
  assert.ok(summary.summary?.id);
  assert.equal(summary.summary.startSeq, 1);
  assert.ok(summary.summary.endSeq < 20);
  assert.match(summary.summary.text, /整理目标/);

  const usage = engine.usageOf('main-1');
  const summaryUsage = usage.find(row => row.purpose === 'summary');
  const mainUsage = usage.find(row => row.purpose === 'main');
  assert.equal(summaryUsage.inputTokens, 100);
  assert.equal(summaryUsage.outputTokens, 20);
  assert.equal(mainUsage.inputTokens, 500);
  assert.equal(mainUsage.outputTokens, 30);
  const latest = engine.getState().lastUsage;
  assert.equal(latest.main.calls, 1);
  assert.equal(latest.summary.calls, 1);

  const preview = engine.contextPreview({ draft: '再看一眼', connectionId: 'c1' });
  assert.equal(typeof preview.summary, 'number');
  assert.ok(preview.summary > 0);
  assert.equal(preview.checkpoint.id, summary.summary.id);
  assert.equal('text' in preview.checkpoint, false, 'preview checkpoint metadata omits summary text');
  assert.equal(engine.summaryGet().summary.id, summary.summary.id, 'preview is read-only and does not invalidate');
  assert.throws(() => engine.summaryGet('other-session'), error => error.code === 'BOT_SESSION_MISMATCH');

  engine.close();
  const reopened = makeEngine(dir, t, { enableSummary: false });
  assert.equal(reopened.engine.summaryGet().summary.id, summary.summary.id, 'checkpoint survives restart');
  reopened.engine.setConfig({ summary: { connectionId: 'c1', enabled: false } });
  assert.equal(reopened.engine.summaryGet().summary.id, summary.summary.id, 'turning off keeps readable old summary');
  const sentAgain = await sendAuthorized(reopened.engine, '关闭后发送');
  assert.ok(sentAgain.reply);
  assert.equal(reopened.summaryCalls().length, 0, 'disabled summary adds no call');
  assert.match(JSON.stringify(reopened.mainCalls()[0].request.contents), /整理目标/);

  assert.throws(() => reopened.engine.summaryDelete({ expectedId: summary.summary.id }), error => error.code === 'BOT_SESSION_MISMATCH');
  assert.throws(() => reopened.engine.summaryDelete({ sessionId: 'other', expectedId: summary.summary.id }), error => error.code === 'BOT_SESSION_MISMATCH');
  assert.throws(() => reopened.engine.summaryDelete({ sessionId: 'default' }), error => error.code === 'BOT_CHECKPOINT_INVALID');
  assert.throws(() => reopened.engine.summaryDelete({ sessionId: 'default', expectedId: 'cp-wrong' }), error => error.code === 'BOT_CHECKPOINT_MISMATCH');
  const deleted = reopened.engine.summaryDelete({ sessionId: 'default', expectedId: summary.summary.id });
  assert.equal(deleted.deleted, true);
  assert.equal(reopened.engine.summaryGet().summary, null);
  assert.equal(summaryMode.value, 'valid');
  assert.equal(connections.length, 1);
  assert.ok(calls.length >= 3);
});

test('forged challenge is not trusted without old data, once is isolated from history tools summary and cache', async t => {
  const dir = tempDir(t);
  seedDefault(dir, 10);
  const { engine, mainCalls, summaryCalls } = makeEngine(dir, t);
  const fresh = engine.createSession('洁净对话');
  const forged = await engine.sendMessage({
    text: '只问这个问题', requestId: 'forged-1', recipientChoice: 'session', recipientChallenge: 'rc-invalid',
  });
  assert.equal(forged.needsAuthorization, true, 'supplied invalid challenge must not proceed even without old data');
  assert.equal(mainCalls().length, 0);
  assert.equal(engine.getState().messages.length, 0);

  const targetSession = engine.getState().sessions.find(item => item.id === 'default')?.id || 'default';
  engine.switchSession(targetSession);
  const prompt = await engine.sendMessage({ text: '仅本次问题', requestId: 'once-1' });
  assert.equal(prompt.needsAuthorization, true);
  const once = await engine.sendMessage({
    text: '仅本次问题', requestId: 'once-1',
    recipientChallenge: prompt.challenge, recipientChoice: 'once',
  });
  assert.equal(once.isolated, true);
  assert.equal(summaryCalls().length, 0, 'once never triggers summary');
  assert.equal(mainCalls().length, 1);
  const contents = JSON.stringify(mainCalls()[0].request.contents);
  assert.match(contents, /仅本次问题/);
  assert.equal(contents.includes('背景资料'), false, 'once excludes history');
  assert.equal(contents.includes('最早原文'), false);
  assert.equal(mainCalls()[0].request.tools, undefined, 'once declares no tools');
  assert.equal(mainCalls()[0].cache, undefined, 'once has no cache namespace');
  assert.equal(engine.summaryGet().summary, null);
  assert.ok(fresh.activeSessionId && fresh.activeSessionId !== 'default');
});

test('summary failure keeps old checkpoint and main fallback; later success advances version', async t => {
  const dir = tempDir(t);
  seedDefault(dir, 10);
  const firstRun = makeEngine(dir, t);
  await sendAuthorized(firstRun.engine, '建立摘要');
  const oldSummary = firstRun.engine.summaryGet().summary;
  assert.ok(oldSummary?.id);
  firstRun.engine.close();

  // Append more completed turns while engine is closed so the next request needs a newer prefix.
  seedDefault(dir, 8, 'more');
  const second = makeEngine(dir, t, { summaryMode: 'invalid-json' });
  const failed = await sendAuthorized(second.engine, '这次摘要坏掉', { requestId: 'fail-summary' });
  assert.ok(failed.reply, 'main request still runs after summary failure');
  assert.equal(second.summaryCalls().length, 1);
  assert.equal(second.mainCalls().length, 1);
  assert.equal(second.engine.summaryGet().summary.id, oldSummary.id, 'failed summary keeps previous checkpoint');
  assert.match(JSON.stringify(second.mainCalls()[0].request.contents), /整理目标/);

  second.summaryMode.value = 'second';
  const updated = await sendAuthorized(second.engine, '这次摘要成功', { requestId: 'new-summary' });
  assert.ok(updated.reply);
  const newer = second.engine.summaryGet().summary;
  assert.ok(newer?.id && newer.id !== oldSummary.id, 'successful later summary supersedes old one');
  assert.ok(newer.endSeq > oldSummary.endSeq);
  assert.match(newer.text, /二次目标/);
  assert.match(JSON.stringify(second.mainCalls().at(-1).request.contents), /二次目标/);
  assert.match(JSON.stringify(second.mainCalls().at(-1).request.contents), /近期原文/);
  assert.equal(JSON.stringify(second.mainCalls().at(-1).request.contents).includes('最早原文'), false);
});

test('cancel or memory/account change during summary blocks main call and leaves old checkpoint untouched', async t => {
  // Cancellation during summary must not send the main call or commit anything.
  const cancelDir = tempDir(t);
  seedDefault(cancelDir, 10);
  const cancelGate = deferred();
  const cancelStarted = deferred();
  const cancelRun = makeEngine(cancelDir, t, {
    deferredSummary: async call => {
      cancelStarted.resolve();
      await cancelGate.promise;
      const body = summaryBodyFor(call.request);
      call.onChunk({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(body) }] } }] });
    },
  });
  const prompt = await cancelRun.engine.sendMessage({ text: '取消测试', requestId: 'cancel-1' });
  assert.equal(prompt.needsAuthorization, true);
  const controller = new AbortController();
  const pending = cancelRun.engine.sendMessage({
    text: '取消测试', requestId: 'cancel-1', recipientChallenge: prompt.challenge,
    recipientChoice: 'session', signal: controller.signal,
  });
  await cancelStarted.promise;
  controller.abort();
  cancelGate.resolve();
  const result = await pending;
  assert.equal(result.aborted, true);
  assert.equal(cancelRun.mainCalls().length, 0, 'cancel during summary never sends main request');
  assert.equal(cancelRun.summaryCalls().length, 1);
  assert.equal(cancelRun.engine.summaryGet().summary, null);
  cancelRun.engine.close();

  // Memory mutation during summary must block the main request even when the model returned valid JSON.
  const memoryDir = tempDir(t);
  seedDefault(memoryDir, 10);
  const memoryGate = deferred();
  const memoryStarted = deferred();
  const memoryRun = makeEngine(memoryDir, t, {
    deferredSummary: async call => {
      memoryStarted.resolve();
      await memoryGate.promise;
      const body = summaryBodyFor(call.request);
      call.onChunk({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(body) }] } }] });
    },
  });
  const memoryPrompt = await memoryRun.engine.sendMessage({ text: '记忆变更测试', requestId: 'mem-1' });
  assert.equal(memoryPrompt.needsAuthorization, true);
  const memPending = memoryRun.engine.sendMessage({
    text: '记忆变更测试', requestId: 'mem-1', recipientChallenge: memoryPrompt.challenge, recipientChoice: 'session',
  });
  await memoryStarted.promise;
  try {
    const created = memoryRun.engine.memoryPrepare({ scopeKind: 'personal', topicKey: 'rule', content: '保持简单' });
    memoryRun.engine.memoryCommit({ draftId: created.draftId, operationId: 'mk-1' });
    const target = memoryRun.engine.memoryList().memories.find(item => item.topicKey === 'rule');
    const edited = memoryRun.engine.memoryPrepare({
      id: target.id, action: 'update', expectedVersion: target.version,
      topicKey: 'rule', content: '保持更简单',
    });
    memoryRun.engine.memoryCommit({ draftId: edited.draftId, operationId: 'mk-2' });
  } finally {
    memoryGate.resolve();
  }
  await assert.rejects(() => memPending, error => error.code === 'BOT_CONTEXT_STALE');
  assert.equal(memoryRun.mainCalls().length, 0);
  assert.equal(memoryRun.engine.summaryGet().summary, null);
  memoryRun.engine.close();

  // Account swap while summarizing blocks the main call before commit.
  const accountDir = tempDir(t);
  seedDefault(accountDir, 10);
  const accountGate = deferred();
  const accountStarted = deferred();
  const accountRun = makeEngine(accountDir, t, {
    deferredSummary: async call => {
      accountStarted.resolve();
      await accountGate.promise;
      const body = summaryBodyFor(call.request);
      call.onChunk({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(body) }] } }] });
    },
  });
  const accountPrompt = await accountRun.engine.sendMessage({ text: '账号测试', requestId: 'acct-1' });
  assert.equal(accountPrompt.needsAuthorization, true);
  const acctPending = accountRun.engine.sendMessage({
    text: '账号测试', requestId: 'acct-1', recipientChallenge: accountPrompt.challenge, recipientChoice: 'session',
  });
  await accountStarted.promise;
  accountRun.account.value = 'acct-b';
  accountGate.resolve();
  await assert.rejects(() => acctPending, error => ['BOT_RECIPIENT_CHANGED', 'BOT_CONNECTION_CHANGED'].includes(error.code));
  assert.equal(accountRun.mainCalls().length, 0);
  assert.equal(accountRun.engine.summaryGet().summary, null);
  accountRun.engine.close();
});

test('memory scope invalidation, clear and session deletion remove related checkpoints', async t => {
  const dir = tempDir(t);
  seedDefault(dir, 10);
  const { engine } = makeEngine(dir, t);
  await sendAuthorized(engine, '生成摘要用于失效测试');
  const summary = engine.summaryGet().summary;
  assert.ok(summary?.id);
  const created = engine.memoryPrepare({ scopeKind: 'personal', topicKey: 'style', content: '简洁回答' });
  engine.memoryCommit({ draftId: created.draftId, operationKey: 'create-1' });
  assert.equal(engine.summaryGet().summary?.id, summary.id, 'creating memory does not invalidate checkpoint');
  const list = engine.memoryList().memories;
  const target = list.find(item => item.topicKey === 'style');
  const disabled = engine.memoryPrepare({
    id: target.id, action: 'disable', expectedVersion: target.version,
  });
  engine.memoryCommit({ draftId: disabled.draftId, operationId: 'disable-1' });
  assert.equal(engine.summaryGet().summary, null, 'disabling memory invalidates personal-scope checkpoints');

  // Updating and forgetting a memory also invalidates personal-scope checkpoints.
  await sendAuthorized(engine, '更新前摘要');
  assert.ok(engine.summaryGet().summary?.id);
  const beforeUpdate = engine.memoryPrepare({ scopeKind: 'personal', topicKey: 'tone', content: '简短回答' });
  engine.memoryCommit({ draftId: beforeUpdate.draftId, operationId: 'tone-create' });
  const tone = engine.memoryList().memories.find(item => item.topicKey === 'tone');
  const edited = engine.memoryPrepare({
    id: tone.id, action: 'update', expectedVersion: tone.version, topicKey: 'tone', content: '更简短回答',
  });
  engine.memoryCommit({ draftId: edited.draftId, operationId: 'tone-update' });
  assert.equal(engine.summaryGet().summary, null, 'updating memory invalidates personal-scope checkpoints');

  await sendAuthorized(engine, '忘记前摘要');
  assert.ok(engine.summaryGet().summary?.id);
  const updatedTone = engine.memoryList().memories.find(item => item.topicKey === 'tone');
  engine.memoryForget({ id: updatedTone.id, expectedVersion: updatedTone.version, windowKey: 'default-window' });
  assert.equal(engine.summaryGet().summary, null, 'forgetting memory invalidates personal-scope checkpoints');

  // Create a new summary then clear the conversation; clear removes checkpoint rows.
  await sendAuthorized(engine, '再次生成摘要');
  const newer = engine.summaryGet().summary;
  assert.ok(newer?.id);
  engine.deleteSession('default');
  assert.equal(engine.summaryGet().summary, null, 'deleting the session removes its checkpoint');
  await sendAuthorized(engine, '删除原会话后仍可发送');
  engine.clearHistory();
  assert.equal(engine.summaryGet().summary, null, 'clear removes checkpoint');
});

test('deleteSession with removeMemories invalidates memory-scope checkpoints before deleting own rows', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'history.sqlite3');
  const store = createBotHistorySqlite({ file });
  t.after(() => store.close());
  store.createSession('另一个会话');
  const other = store.listSessions().find(item => item.id !== 'default').id;
  const source = store.appendMessage({
    channel: 'desktop', sessionId: 'default', role: 'user', requestId: 'src-1', text: '来源内容',
  });
  const db = store._unsafeDatabaseForTests();
  db.prepare(`INSERT INTO memories(id, owner_scope, scope_kind, scope_id, topic_key, content,
    source_message_id, source_version, state, version, created_at, updated_at)
    VALUES ('mem-1', 'master', 'personal', 'master', 'topic', '内容', ?, 1, 'active', 1, '2026-01-01', '2026-01-01')`)
    .run(source.messageId);
  const insertCheckpoint = (id, sessionId) => db.prepare(`INSERT INTO checkpoints(id, session_id, start_seq, end_seq,
    source_version, prev_id, summary, method, invalidated, created_at)
    VALUES (?, ?, 1, 2, 'cp-src', NULL, '{}', 'model-json-v1', 0, '2026-01-01')`).run(id, sessionId);
  insertCheckpoint('cp-default', 'default');
  insertCheckpoint('cp-other', other);
  assert.equal(store.deleteSession('default', { removeMemories: true }), true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM checkpoints WHERE id = ?').get('cp-default').n, 0);
  assert.equal(Number(db.prepare('SELECT invalidated FROM checkpoints WHERE id = ?').get('cp-other').invalidated), 1,
    'removing memories invalidates checkpoints in other sessions of the memory scope');
  assert.equal(db.prepare('SELECT state FROM memories WHERE id = ?').get('mem-1').state, 'forgotten');
});

test('remote and temporary sessions do not attempt summary; source-only config validation remains atomic', async t => {
  const dir = tempDir(t);
  seedDefault(dir, 10);
  const { engine, summaryCalls } = makeEngine(dir, t);
  const remote = await engine.sendMessage({ text: '远程消息', channel: 'telegram', senderId: 'u1', chatId: 'c1' });
  assert.ok(remote.reply);
  assert.equal(summaryCalls().length, 0, 'remote sessions never summarize');
  const temp = engine.createSession('临时');
  engine.setConfig({ connectionId: 'c1' });
  engine.createSession('临时对话', { temporary: true });
  const tempSession = engine.getState().activeSessionId;
  assert.ok(tempSession);
  const tempRes = await engine.sendMessage({ text: '临时内容', sessionId: tempSession, requestId: 'tmp-1' });
  assert.ok(tempRes.reply);
  assert.equal(summaryCalls().length, 0, 'temporary sessions never summarize');
});
