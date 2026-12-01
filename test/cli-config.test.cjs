'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { configDirectory, initializeCliConfig, openCliConnections } = require('../lab/cli-config.cjs');
const { variantsFor } = require('../lab/native-models.cjs');

function directory(context) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lab-cli-config-'));
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeConnections(directory, rows) {
  fs.writeFileSync(path.join(directory, 'connections.json'), JSON.stringify(rows));
}

test('initializes an independent editable example without overwriting it', context => {
  const dir = path.join(directory(context), 'settings');
  assert.equal(configDirectory({ AGY_LAB_CLI_HOME: dir }), dir);
  const file = initializeCliConfig(dir);
  assert.equal(file, path.join(dir, 'connections.json'));
  const original = fs.readFileSync(file, 'utf8');
  const connections = openCliConnections(dir, {});
  assert.equal(connections.listConnections()[0].id, 'example');
  assert.throws(() => connections.getConnection('example'), /AGY_LAB_MODEL_API_KEY/);
  assert.throws(() => initializeCliConfig(dir), /配置文件已存在/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0);
});

test('resolves only the selected provider credential and preserves independent models', context => {
  const dir = directory(context);
  const env = { WORK_KEY: 'local-test-key' };
  writeConnections(dir, [
    {
      id: 'work', label: 'Work model', model: 'vendor/example', baseUrl: 'https://example.test/v1/',
      apiKeyEnv: 'WORK_KEY', wireApi: 'responses', contextTokens: 128000,
      effortOverride: ['low', 'high'],
    },
    { id: 'local', model: 'local-model', baseUrl: 'http://127.0.0.1:1234/v1', effortOverride: [] },
    { id: 'other', model: 'missing-key', baseUrl: 'https://example.test/v1', apiKeyEnv: 'OTHER_KEY' },
  ]);
  const connections = openCliConnections(dir, env);
  const rows = connections.listConnections();
  assert.deepEqual(rows[0], {
    id: 'work', label: 'Work model', model: 'vendor/example', baseUrl: 'https://example.test/v1',
    wireApi: 'responses', contextTokens: 128000, effortOverride: ['low', 'high'],
  });
  assert.deepEqual(connections.credentialEnvNames(), ['WORK_KEY', 'OTHER_KEY']);
  assert.equal(connections.getConnection('work').apiKey, 'local-test-key');
  assert.equal(connections.getConnection('local').apiKey, '');
  assert.throws(() => connections.getConnection('other'), /OTHER_KEY/);
  assert.doesNotMatch(JSON.stringify(rows), /local-test-key/);
  assert.equal(variantsFor(rows[0]).variants[0].id, 'agy-ext-work-low');
  assert.equal(variantsFor(rows[1]).variants[0].id, 'agy-ext-local');
});

test('reports invalid connection data and preserves a missing configuration', context => {
  const dir = directory(context);
  assert.deepEqual(openCliConnections(dir, {}).listConnections(), []);
  const row = { id: 'model', model: 'example', baseUrl: 'https://example.test/v1' };
  const invalid = [
    [[row, row], /id 不能重复/],
    [[{ ...row, id: 'too-long-model-name' }], /小写字母或数字/],
    [[{ ...row, baseUrl: 'http://example.test/v1' }], /仅限本机和内网地址/],
    [[{ ...row, apiKey: 'test' }], /不支持的字段 apiKey/],
    [[{ ...row, apiKeyEnv: 'BAD-ENV' }], /环境变量名/],
    [[{ ...row, wireApi: 'messages' }], /只支持 chat 或 responses/],
    [[{ ...row, contextTokens: 100 }], /8000 至 10000000/],
    [[{ ...row, effortOverride: ['high', 'high'] }], /推理档位/],
  ];
  for (const [rows, message] of invalid) {
    writeConnections(dir, rows);
    assert.throws(() => openCliConnections(dir, {}), message);
  }
  fs.writeFileSync(path.join(dir, 'connections.json'), '{ broken json');
  assert.throws(() => openCliConnections(dir, {}), /不是有效的 JSON/);
});
