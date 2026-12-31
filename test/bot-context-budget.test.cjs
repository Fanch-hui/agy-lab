'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inputBudget, fitContents, estimateTokens } = require('../lab/bot-context.cjs');
const { buildRequestContext, createBudgetWire } = require('../lab/bot-context-request.cjs');
const { createBotTools } = require('../lab/bot-tools.cjs');
const { createBotEngine } = require('../lab/bot-engine.cjs');
const { createWorkspaceGuard } = require('../lab/workspace-guard.cjs');
const { generate } = require('../lab/provider.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bot-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('input budget distinguishes total windows, independent input limits, unknown estimates and zero space', () => {
  const total = inputBudget({ contextTokens: 120000, providerContextTokens: 128000, providerOutputTokens: 16000 });
  assert.equal(total.outputReserve, 16000);
  assert.equal(total.availableInput, 106400);
  assert.equal(total.estimated, false);
  assert.equal(total.independentInput, false);
  assert.equal(total.totalWindow, 128000);

  const independent = inputBudget({
    contextTokens: 1000000, providerContextTokens: 1000000, providerOutputTokens: 65536, wireApi: 'gemini',
  });
  assert.equal(independent.independentInput, true);
  assert.equal(independent.availableInput, 950000, 'independent input limit does not also subtract output reserve');
  assert.equal(independent.estimated, false);

  const unknown = inputBudget({ contextTokens: 512000 });
  assert.equal(unknown.estimated, true);
  assert.equal(unknown.availableInput, 486400);

  const zero = inputBudget({ contextTokens: 1, providerContextTokens: 1, providerOutputTokens: 1 });
  assert.equal(zero.availableInput, 0, 'known zero available input must not be raised to a fake floor');
});

test('shared request assembly keeps complete turns, early constraints, hard limits, optional caps, and never mutates history', () => {
  const prior = [];
  for (let i = 0; i < 30; i++) {
    prior.push(
      { role: 'user', text: i === 0 ? '第1轮硬约束：仅测试，不发布 alpha-999' : `第${i + 1}轮问题`, requestId: `rq-${i}`, status: 'complete', seq: i * 2 + 1 },
      { role: 'assistant', text: i === 0 ? '已记录禁止发布' : `第${i + 1}轮回答`, requestId: `rq-${i}`, status: 'complete', seq: i * 2 + 2 },
    );
  }
  prior.push(
    { role: 'user', text: '失败请求不重放', requestId: 'rq-failed', status: 'failed' },
    { role: 'assistant', text: '失败回答', requestId: 'rq-failed', status: 'failed' },
    { role: 'assistant', text: '孤立回答不重放', status: 'complete' },
    { role: 'user', text: '已失效消息', replayBlocked: true, status: 'complete' },
  );
  const before = JSON.stringify(prior);
  const connection = { id: 'c', model: 'm', contextTokens: 120000, providerContextTokens: 128000, providerOutputTokens: 16000 };
  const built = buildRequestContext({
    priorMessages: prior,
    currentText: '当前唯一问题',
    connection,
    systemInstruction: '系统规则',
    hardConstraints: ['禁止发布 release-tag'],
    toolDeclarations: [{ name: 'job_report', parametersJsonSchema: { type: 'object', properties: {} } }],
  });
  assert.equal(JSON.stringify(prior), before, 'assembly must not mutate caller history');
  const text = JSON.stringify(built.contents);
  assert.match(text, /alpha-999/);
  assert.match(text, /禁止发布 release-tag/);
  assert.equal(text.includes('失败请求不重放'), false);
  assert.equal(text.includes('孤立回答不重放'), false);
  assert.equal(text.includes('已失效消息'), false);
  assert.equal((text.match(/当前唯一问题/g) || []).length, 1, 'current question appears exactly once');
  assert.equal(built.stats.historyMessages, 60);
  assert.equal(built.stats.blockedHistorySkipped >= 2, true);
  assert.equal(built.stats.systemAndTools > estimateTokens('系统规则'), true, 'tool wrapper and generation config count in fixed budget');
  assert.equal(built.stats.overBudget, false);

  const hugePrior = [
    { role: 'user', text: '早期目标：只跑单测，保持 beta-777', requestId: 'h-1', status: 'complete', seq: 1 },
    { role: 'assistant', text: '好的', requestId: 'h-1', status: 'complete', seq: 2 },
    { role: 'user', text: '最新上一问', requestId: 'h-2', status: 'complete', seq: 3 },
    { role: 'assistant', text: '超长回答'.repeat(12000), requestId: 'h-2', status: 'complete', seq: 4 },
  ];
  const hugeBefore = JSON.stringify(hugePrior);
  const small = buildRequestContext({
    priorMessages: hugePrior, currentText: '当前继续', connection: { contextTokens: 8000, providerContextTokens: 8000, providerOutputTokens: 1024 },
    systemInstruction: '规则',
  });
  const hugeText = JSON.stringify(small.contents);
  assert.match(hugeText, /beta-777/, 'oversized latest answer must not discard earlier constraints');
  assert.match(hugeText, /最新上一问/);
  assert.match(hugeText, /此回答过长已省略/);
  assert.match(hugeText, /消息序号 #4/);
  assert.equal(hugeText.includes('当前继续'), true);
  assert.equal(JSON.stringify(hugePrior), hugeBefore);
});

test('memory, summary and reference caps include headers and remain optional under tight budgets', () => {
  const connection = { contextTokens: 8000, providerContextTokens: 8000, providerOutputTokens: 1024 };
  const budget = inputBudget(connection).availableInput;
  const memories = Array.from({ length: 6 }, (_, i) => ({
    id: `mem-${i}`, version: 1, scopeKind: 'personal', topicKey: `topic.${i}`, content: '偏好内容'.repeat(40),
  }));
  const references = Array.from({ length: 5 }, (_, i) => ({
    messageId: `msg-${i}`, seq: i + 1, sessionId: 's1', text: `引用原文-${i}-` + '内容'.repeat(500),
  }));
  const built = buildRequestContext({
    priorMessages: [],
    currentText: '测试问题',
    memoryEntries: memories,
    summary: '早期摘要-keep-summary ' + '摘要内容'.repeat(2000),
    references,
    hardConstraints: ['不得越权'],
    connection,
    systemInstruction: '规则',
  });
  assert.equal(built.stats.availableInput, budget);
  assert.equal(built.stats.memory <= Math.min(1500, Math.floor(budget * 0.05)), true);
  assert.equal(built.stats.references <= Math.min(2000, Math.floor(budget * 0.05)), true);
  assert.equal(built.stats.summary <= Math.min(2048, Math.floor(budget * 0.10)), true);
  assert.equal(built.stats.referencesIncluded.length <= 3, true, 'at most three selected references');
  assert.equal(built.stats.memoryExcluded.length > 0, true);
  const text = JSON.stringify(built.contents);
  assert.match(text, /已确认的长期记忆/);
  assert.match(text, /用户明确选择的原文引用/);
  assert.match(text, /较早对话摘要/);
  assert.match(text, /不得越权/);
  assert.equal(built.stats.overBudget, false);

  const tooLarge = buildRequestContext({
    priorMessages: [],
    currentText: '字'.repeat(30000),
    connection,
    systemInstruction: '规则',
  });
  assert.equal(tooLarge.stats.overBudget, true);
  const wire = createBudgetWire({ budget: 50 });
  assert.throws(() => wire.prepare({ contents: [{ role: 'user', parts: [{ text: '超过限制'.repeat(30) }] }] }),
    error => error.code === 'BOT_CONTEXT_TOO_LARGE' && /超出模型可用输入上限/.test(error.message));
});

test('fitContents applies whole-request thresholds, shrinks tools first, compacts old turns, and preserves current turn', () => {
  const oldUnits = Array.from({ length: 7 }, (_, i) => ([
    { role: 'user', parts: [{ text: `旧问题${i}：任务约束-${i}-` + '背景'.repeat(80) }] },
    { role: 'model', parts: [{ text: `旧回答${i}：` + '细节'.repeat(100) }] },
  ])).flat();
  const current = { role: 'user', parts: [{ text: '当前问题必须保留' }] };
  const contents = [...oldUnits, current];
  const beforeContents = JSON.stringify(contents);
  const budget = 3000;
  const fixed = 500;
  const compacted = fitContents(contents, budget, { fixedTokens: fixed });
  assert.equal(compacted.compactedUnits > 0, true);
  assert.equal(compacted.estimate <= budget, true);
  assert.match(JSON.stringify(compacted.contents), /较早对话的本地整理摘要/);
  assert.match(JSON.stringify(compacted.contents), /当前问题必须保留/);
  assert.equal(JSON.stringify(contents), beforeContents, 'fitContents must not mutate source messages');

  const toolContents = [
    { role: 'user', parts: [{ text: '查日志' }] },
    { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'list_tasks' } }] },
    { role: 'user', parts: [{ functionResponse: { id: 'c1', name: 'list_tasks', response: { ok: true, cloneId: 'clone-a', logs: 'x'.repeat(8000) } } }] },
    { role: 'model', parts: [{ text: '总结' }] },
    { role: 'user', parts: [{ text: '当前问题' }] },
  ];
  const shrunk = fitContents(toolContents, 1000, { fixedTokens: 500 });
  assert.equal(shrunk.trimmedTools >= 1, true);
  assert.equal(shrunk.estimate <= 1000, true);
  const response = shrunk.contents[2].parts[0].functionResponse.response;
  assert.equal(response.cloneId, 'clone-a');
  assert.equal(response._truncated, true);
  assert.equal(shrunk.contents.at(-1).parts[0].text, '当前问题');
});

test('engine preflight rejects over-budget input before writing or calling the model, and provider wire blocks all four protocols before POST', async t => {
  const dir = tempDir(t);
  const tools = createBotTools({
    masterDir: dir, cloneManager: null, googleQuota: null, chatgptQuota: null,
    conversationClient: null, workspaceGuard: createWorkspaceGuard(), enabled: () => false,
  });
  let modelCalls = 0;
  const engine = createBotEngine({
    masterDir: dir, botTools: tools,
    listConnections: () => [{ id: 'tiny', model: 'small' }],
    resolveConnection: async id => ({ id, model: 'small', baseUrl: 'https://example.test/v1', apiKey: 'test', contextTokens: 1, providerContextTokens: 1, providerOutputTokens: 1 }),
    generateFn: async () => { modelCalls += 1; },
  });
  t.after(() => engine.close());
  engine.setConfig({ connectionId: 'tiny' });
  await assert.rejects(() => engine.sendMessage({ text: '超限问题' }), error => error.code === 'BOT_CONTEXT_TOO_LARGE');
  assert.equal(modelCalls, 0);
  assert.equal(engine.getState().messages.length, 0, 'preflight failure does not persist user message');

  const request = {
    systemInstruction: { parts: [{ text: '系统说明' }] },
    contents: [{ role: 'user', parts: [{ text: '你好'.repeat(40) }] }],
    generationConfig: { maxOutputTokens: 100 },
  };
  const connections = [
    { wireApi: 'chat', model: 'gpt-5-mini', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'test' },
    { wireApi: 'responses', model: 'gpt-5-mini', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'test' },
    { wireApi: 'anthropic', model: 'claude-sonnet-4-5', baseUrl: 'http://127.0.0.1:9', apiKey: 'test' },
    { wireApi: 'gemini', model: 'gemini-2.5-flash', baseUrl: 'http://127.0.0.1:9', apiKey: 'test' },
  ];
  for (const connection of connections) {
    let posts = 0;
    const wire = createBudgetWire({ budget: 1 });
    await assert.rejects(() => generate({
      connection, request, wire, signal: new AbortController().signal,
      onPost: () => { posts += 1; },
    }), error => error.code === 'BOT_CONTEXT_TOO_LARGE' && error.details?.stage === 'wire');
    assert.equal(posts, 0, `${connection.wireApi} must not POST after wire guard rejection`);
  }
});
