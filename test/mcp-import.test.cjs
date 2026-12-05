'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspectMcpJson, importMcpJson } = require('../lab/mcp-import.cjs');

const wrap = mcpServers => JSON.stringify({ mcpServers });

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-mcp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'gemini', 'config');
  fs.mkdirSync(directory, { recursive: true });
  return { root, directory, file: path.join(directory, 'mcp_config.json') };
}

test('preview exposes only metadata; selected imports preserve existing settings', t => {
  const { file, directory } = fixture(t);
  const existing = { mcpServers: { existing: { command: 'original' } }, otherSetting: true };
  fs.writeFileSync(file, JSON.stringify(existing));
  const local = { command: 'npx', args: ['mcp-fixture-package'], env: { EMPTY: '', FIXTURE: '${env:MY_VARIABLE}' } };
  const remote = { url: 'https://service.invalid/mcp', headers: { 'X-Example': '${SOME_VARIABLE}' } };
  const text = wrap({ local, remote, existing: { command: 'replacement' } });
  const preview = inspectMcpJson(text, file);
  assert.deepEqual(preview, { servers: [
    { name: 'local', transport: 'npx', existsInLab: false, defaultSelected: true },
    { name: 'remote', transport: 'https://service.invalid', existsInLab: false, defaultSelected: true },
    { name: 'existing', transport: 'replacement', existsInLab: true, defaultSelected: false },
  ] });
  assert.throws(() => importMcpJson(text, ['local', 'existing'], file), /不会覆盖/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), existing);
  assert.deepEqual(importMcpJson(text, ['remote', 'local'], file), { imported: ['remote', 'local'] });
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { ...existing, mcpServers: { ...existing.mcpServers, remote, local } });
  assert.deepEqual(fs.readdirSync(directory), ['mcp_config.json']);
});

test('unsafe values are blocked without echoing the values', t => {
  const { file } = fixture(t);
  const inputs = [
    { command: 'tool', env: { FIXTURE: 'example-literal' } },
    { url: 'https://service.invalid/mcp', headers: { 'X-Example': 'example-literal' } },
    { url: 'https://fixture:example-literal@service.invalid' },
    { url: 'https://service.invalid?example-literal' },
    { url: 'https://service.invalid#example-literal' },
    { command: 'tool', args: ['--api-key', 'example-literal'] },
    { command: 'tool', args: ['--token=example-literal'] },
    { command: 'tool', auth: { example: 'example-literal' } },
    { command: 'tool', alwaysAllow: ['action'] },
  ];
  for (const entry of inputs) {
    const text = wrap({ sample: entry });
    const summary = inspectMcpJson(text, file);
    assert.ok(summary.servers[0].blockedReason);
    assert.doesNotMatch(JSON.stringify(summary), /example-literal/);
    assert.throws(() => importMcpJson(text, ['sample'], file));
    assert.equal(fs.existsSync(file), false);
  }
});

test('does not follow an external MCP file or its linked config directory', { skip: process.platform === 'win32' }, t => {
  const { root, directory, file } = fixture(t);
  const linkedDirectory = path.join(root, 'external');
  fs.mkdirSync(linkedDirectory);
  const linkedFile = path.join(linkedDirectory, 'mcp_config.json');
  fs.writeFileSync(linkedFile, wrap({}));
  const text = wrap({ sample: { command: 'tool' } });
  fs.symlinkSync(linkedFile, file);
  assert.throws(() => inspectMcpJson(text, file), /包含链接/);
  assert.throws(() => importMcpJson(text, ['sample'], file), /包含链接/);
  fs.unlinkSync(file);
  fs.rmdirSync(directory);
  fs.symlinkSync(linkedDirectory, directory);
  assert.throws(() => importMcpJson(text, ['sample'], file), /包含链接/);
  assert.equal(fs.readFileSync(linkedFile, 'utf8'), wrap({}));
});
