'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  inputBudget, truncateForBudget, estimateTokens, compactOldTurns, fitContents,
  COMPACT_RATIO, COMPACT_TARGET_RATIO, RECENT_TURNS_KEPT,
} = require('../lab/bot-context.cjs');
const { buildRequestContext, createBudgetWire } = require('../lab/bot-context-request.cjs');

test('input budget treats Anthropic provider context as total window; explicit limits and Gemini stay independent', () => {
  const anthropic = inputBudget({
    wireApi: 'anthropic', contextTokens: 120000, providerContextTokens: 128000, providerOutputTokens: 16000,
  });
  assert.equal(anthropic.independentInput, false);
  assert.equal(anthropic.totalWindow, 128000);
  assert.equal(anthropic.availableInput, 106400);
  const explicit = inputBudget({ wireApi: 'anthropic', contextTokens: 120000, providerInputTokens: 50000 });
  assert.equal(explicit.independentInput, true);
  assert.equal(explicit.availableInput, 47500);
  const gemini = inputBudget({ wireApi: 'gemini', contextTokens: 200000, providerContextTokens: 100000 });
  assert.equal(gemini.independentInput, true);
  assert.equal(gemini.availableInput, 95000);
});

test('truncateForBudget slices Unicode code points safely and keeps the complete marker', () => {
  const text = '任务约束😀' + '甲乙丙丁'.repeat(40);
  for (const maxTokens of [20, 40, 80, 160]) {
    const fitted = truncateForBudget(text, maxTokens, '\n…[截断标记]');
    assert.equal(estimateTokens(fitted.text) <= maxTokens, true, `within budget ${maxTokens}`);
    assert.equal(fitted.text.endsWith('\n…[截断标记]'), true, 'marker is complete');
    const loneSurrogate = Array.from(fitted.text).some(ch => ch.length === 1 && ch.charCodeAt(0) >= 0xd800 && ch.charCodeAt(0) <= 0xdfff);
    assert.equal(loneSurrogate, false, 'no broken UTF-16 surrogate');
    assert.equal(fitted.truncated, true);
  }
  assert.equal(truncateForBudget(text, 1, '\n…[截断标记]').text, '', 'marker that cannot fit returns empty');
  const unchanged = truncateForBudget('短内容', 100);
  assert.equal(unchanged.text, '短内容');
  assert.equal(unchanged.truncated, false);
});

test('compaction uses 85%/60% thresholds and folds only the minimal old prefix while preserving recent turns', () => {
  const historyUnits = Array.from({ length: 10 }, (_, i) => [
    { role: 'user', parts: [{ text: `第${i}轮最早约束-${i}: ` + '背景资料'.repeat(30) }] },
    { role: 'model', parts: [{ text: `第${i}轮回答: ` + '详细回复'.repeat(45) }] },
  ]);
  const contents = [...historyUnits.flat(), { role: 'user', parts: [{ text: '当前问题' }] }];
  const total = estimateTokens(contents);
  const belowTrigger = compactOldTurns(contents, Math.ceil(total / (COMPACT_RATIO - 0.05)), { highRatio: COMPACT_RATIO });
  assert.equal(belowTrigger.compactedUnits, 0, 'below 85% no compaction');
  const budget = Math.ceil(total / (COMPACT_RATIO + 0.02));
  const compacted = compactOldTurns(contents, budget, { fixedTokens: 0 });
  assert.equal(compacted.compactedUnits > 0, true);
  assert.equal(compacted.compactedUnits < historyUnits.length - RECENT_TURNS_KEPT, true, 'only minimal prefix compacted');
  const text = JSON.stringify(compacted.contents);
  assert.match(text, /第0轮最早约束-0/, 'earliest constraint survives in local digest');
  assert.match(text, /第9轮回答/, 'most recent turn stays raw');
  assert.match(text, /当前问题/);
  assert.equal(JSON.stringify(compacted.contents).includes(JSON.stringify(contents)), false);
  assert.equal(COMPACT_TARGET_RATIO, 0.6);
  // Fit respects actual measured thresholds on 8K/128K/512K windows.
  for (const budgetTokens of [8000, 128000, 512000]) {
    const scaled = [];
    const repeat = Math.max(1, Math.floor(budgetTokens / 4000));
    for (let i = 0; i < 12; i++) {
      scaled.push(
        { role: 'user', parts: [{ text: `窗口${budgetTokens}约束${i}: ` + '内容'.repeat(repeat) }] },
        { role: 'model', parts: [{ text: `窗口${budgetTokens}回答${i}: ` + '细节'.repeat(repeat) }] },
      );
    }
    scaled.push({ role: 'user', parts: [{ text: '窗口当前问题' }] });
    const result = fitContents(scaled, budgetTokens, { fixedTokens: 0 });
    assert.equal(result.estimate <= budgetTokens, true, `fits ${budgetTokens}`);
    assert.match(JSON.stringify(result.contents), /窗口当前问题/);
  }
});

test('request context computes internal compaction plan without leaking text and only skips checkpoint coverage when fully included', () => {
  const prior = [];
  for (let i = 0; i < 8; i++) {
    prior.push(
      { role: 'user', text: `旧问题${i} marker-${i} ` + '历史原文'.repeat(80), requestId: `rq-${i}`, status: 'complete', seq: i * 2 + 1 },
      { role: 'assistant', text: `旧回答${i} ` + '回答原文'.repeat(100), requestId: `rq-${i}`, status: 'complete', seq: i * 2 + 2 },
    );
  }
  const checkpoint = {
    id: 'cp-1', startSeq: 1, endSeq: 6, sourceVersion: 'src-v1', summary: '结构化摘要：目标 checkpoint-marker；禁止发布 release-tag',
  };
  const full = buildRequestContext({
    priorMessages: prior, currentText: '当前问题', checkpoint, connection: { contextTokens: 8000, providerContextTokens: 8000, providerOutputTokens: 1000 },
    systemInstruction: '系统规则',
  });
  assert.equal(full.stats.checkpointIncluded, true);
  assert.equal(full.stats.summaryKind, 'checkpoint');
  assert.equal(full.plan.overThreshold, true);
  assert.equal(typeof full.plan.prefixEndSeq, 'number');
  assert.equal(JSON.stringify(full.plan).includes('历史原文'), false, 'internal plan contains no raw content');
  const fullText = JSON.stringify(full.contents);
  assert.equal(fullText.includes('旧问题0 marker-0'), false, 'covered prefix is skipped only when summary included');
  assert.match(fullText, /旧问题7 marker-7/);
  assert.match(fullText, /checkpoint-marker/);

  const tooTight = buildRequestContext({
    priorMessages: prior, currentText: '当前问题',
    checkpoint: { ...checkpoint, summary: '超长摘要'.repeat(2000) },
    connection: { contextTokens: 128000, providerContextTokens: 128000, providerOutputTokens: 16000 },
    systemInstruction: '系统规则',
  });
  assert.equal(tooTight.stats.checkpointIncluded, false);
  assert.equal(tooTight.stats.summaryIncluded, false);
  assert.match(JSON.stringify(tooTight.contents), /旧问题0 marker-0/, 'original prefix remains when checkpoint cannot fit completely');
});

test('budget wire exposes only prepare, responseUsage and terminal observation', () => {
  const wire = createBudgetWire({ budget: 100 });
  assert.deepEqual(Object.keys(wire).sort(), ['getTerminal', 'prepare', 'responseUsage', 'terminal']);
  assert.doesNotThrow(() => wire.prepare({ short: 'ok' }));
  assert.throws(() => wire.prepare({ big: '内容'.repeat(100) }), error => error.code === 'BOT_CONTEXT_TOO_LARGE');
  wire.responseUsage({ input: 10 });
  wire.terminal('STOP', { toolStarted: false });
  const observed = wire.getTerminal();
  assert.equal(observed.terminal.reason, 'STOP');
  assert.equal(observed.terminal.evidence.toolStarted, false);
  assert.deepEqual(observed.usage, { input: 10 });
});
