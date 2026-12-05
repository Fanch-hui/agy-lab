'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const { runInNewContext } = require('node:vm');

const source = fs.readFileSync(require.resolve('../scripts/powertools_speed_ui.js'), 'utf8');

function child(node, type) {
  return node.children.find(item => typeof item?.type === 'function' && item.type.name === type);
}

test('the model card uses its own cache history and formats it in the UI language', () => {
  const contexts = [];
  class FixtureDate extends Date {
    toLocaleTimeString(language, options) {
      contexts.push({ language, hour12: options.hour12 });
      return super.toLocaleTimeString(language, options);
    }
  }
  const sandbox = { Date: FixtureDate };
  runInNewContext(source, sandbox);

  const planner = { key: 'planner', recentCalls: [{ idx: 1, timestampMs: +new Date(2026, 0, 15, 13, 5), cacheHitPercent: 25 }],
    totals: { cacheHitPercent: 25 }, speed: {} };
  const executor = { key: 'executor', recentCalls: [{ idx: 51 }] };
  const state = ['planner', true];
  const helpers = {
    h: (type, props, ...children) => ({ type, props, children }),
    R: { useState: () => [state.shift(), () => {}] }, language: 'zh-CN',
    t: text => text, uiText: text => text, row() {}, tokens: String, formatLatency: String,
    ChevronIcon() {},
  };
  const card = sandbox.__agyLabSpeedCard({ liveData: { labSpeed: {
    models: [planner, executor], overall: {}, recentCalls: executor.recentCalls,
  } }, helpers });
  const metrics = child(card, 'ScopedMetrics');
  const cacheRows = child(metrics.type(metrics.props), 'CacheRows');
  const cache = cacheRows.type(cacheRows.props);
  assert.equal(cache.children[0].props.disabled, false);
  assert.equal(cache.children[1].children[0].props.key, 1);
  assert.equal(cache.children[1].children[0].children[0].children[0], '13:05:00');
  assert.deepEqual(contexts, [{ language: 'zh-CN', hour12: false }]);
});
