'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createBotEngine } = require('../lab/bot-engine.cjs');
const { syncMasterConfigToClone, syncProjectsResilient } = require('../lab/clone-sync-config.cjs');

function scratch(t) {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lab-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('separate Bot histories by channel, sender and chat across restarts', async t => {
  const masterDir = scratch(t);
  const requests = [];
  const make = () => createBotEngine({
    masterDir, botTools: { getDeclarations: () => [] }, resolveConnection: async () => ({}),
    generateFn: async ({ request, onChunk }) => {
      requests.push(request.contents.map(c => c.parts[0].text));
      onChunk({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
    },
  });
  const engine = make();
  engine.setConfig({ connectionId: 'mock' });
  await engine.sendMessage({ text: 'private' });
  const a = { channel: 'telegram', senderId: '1', chatId: 'a' };
  await engine.sendMessage({ ...a, text: 'first' });
  await engine.sendMessage({ ...a, senderId: '2', text: 'second' });
  await engine.sendMessage({ ...a, chatId: 'b', text: 'other' });
  await make().sendMessage({ ...a, text: 'last' });
  assert.deepEqual(requests, [['private'], ['first'], ['second'], ['other'], ['first', 'ok', 'last']]);
});

test('removed MCP files disappear, invalid sources fail visibly', t => {
  const root = scratch(t);
  const clone = path.join(root, 'copy');
  const rel = 'gemini/config/mcp_config.json';
  const src = path.join(root, rel);
  fs.mkdirSync(path.dirname(src), { recursive: true });
  fs.writeFileSync(src, '{}');
  syncMasterConfigToClone(root, clone);
  fs.unlinkSync(src);
  syncMasterConfigToClone(root, clone);
  assert.equal(fs.existsSync(path.join(clone, rel)), false);
  fs.mkdirSync(src);
  assert.throws(() => syncMasterConfigToClone(root, clone, { log: null }), /mcp_config/);
});

test('project edits return, master deletion persists, conflicts preserve both', t => {
  const master = scratch(t);
  const clone = scratch(t);
  const a = path.join(master, 'a.json');
  const b = path.join(clone, 'a.json');
  const sync = () => syncProjectsResilient(master, clone);
  fs.writeFileSync(a, '{}');
  sync();
  fs.writeFileSync(b, '{"name":"edited"}');
  sync();
  assert.equal(fs.readFileSync(a, 'utf8'), fs.readFileSync(b, 'utf8'));
  fs.unlinkSync(a);
  sync();
  sync();
  assert.ok(!fs.existsSync(a) && !fs.existsSync(b));
  fs.writeFileSync(a, '{}');
  sync();
  fs.writeFileSync(a, '{"name":"a"}');
  fs.writeFileSync(b, '{"name":"b"}');
  assert.throws(sync, /两端/);
  assert.equal(JSON.parse(fs.readFileSync(b)).name, 'b');
});
