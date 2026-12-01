'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const { allowLabRoles } = require('../lab/orchestrator-roles.cjs');
const { startCloudProxy } = require('../lab/cloud-proxy.cjs');

// The flag as Google sent it on 2026-12-01, with other flags left out.
function experiments() {
  return {
    experimentIds: [1],
    flags: [
      { name: 'enable-orchestrator-model-selection', boolValue: true },
      { name: 'orchestrator-model-roles', stringValue: JSON.stringify({
        orchestrators: ['gemini-4-neon', 'claude-opus-5-5'], executors: ['gemini-4-hydrogen'],
      }, null, 6) },
      { name: 'unrelated', stringValue: 'unchanged' },
      { name: 'use-aicode-mendel', boolValue: true },
      { name: 'use-aicode-jetski-endpoint', boolValue: true },
      { name: 'remote-control-setting-enabled', boolValue: true },
    ],
  };
}

const connections = [
  { id: 'openai', model: 'gpt-6.2-luna', baseUrl: 'https://api.openai.com/v1', effortOverride: ['low', 'high'] },
  { id: 'local', model: 'coder', baseUrl: 'http://127.0.0.1:1/v1', effortOverride: [] },
];

test('Lab models join both Orchestrator role lists with and without effort suffixes', () => {
  const document = allowLabRoles(experiments(), connections);
  const roles = JSON.parse(document.flags[1].stringValue);
  const lab = ['agy-ext-openai', 'agy-ext-openai-low', 'agy-ext-openai-high', 'agy-ext-local'];
  assert.deepEqual(roles.orchestrators, ['gemini-4-neon', 'claude-opus-5-5', ...lab]);
  assert.deepEqual(roles.executors, ['gemini-4-hydrogen', ...lab]);
  assert.equal(document.flags[2].stringValue, 'unchanged');
  // Later polls would otherwise go to aicode.googleapis.com and restore Google's lists.
  assert.deepEqual(document.flags.slice(3).map(flag => flag.boolValue), [false, false, true]);
  assert.deepEqual(allowLabRoles({ flags: [] }, connections), { flags: [] });
});

test('the proxy rewrites the experiments response only when the route asks for it', async t => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(experiments()));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  const route = { matches: () => false, rewriteCatalogue: value => value };
  const call = async external => {
    const proxy = await startCloudProxy({ upstream: origin, external });
    try {
      const reply = await fetch(proxy.url + '/v1internal:listExperiments', { method: 'POST', body: '{}' });
      return JSON.parse(JSON.parse(await reply.text()).flags[1].stringValue);
    } finally {
      await proxy.close();
    }
  };
  assert.deepEqual((await call(route)).executors, ['gemini-4-hydrogen']);
  const rewritten = await call({ ...route, rewriteExperiments: document => allowLabRoles(document, connections) });
  assert.ok(rewritten.executors.includes('agy-ext-openai-high'));
});
