'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseGoogleImport } = require('../lab/google-import.cjs');

const token = n => `1//0g-fixture_${n}`;

test('accepts standalone tokens and account manager exports regardless of their email labels', () => {
  assert.deepEqual(parseGoogleImport('  ' + token(1) + '\n'), [token(1)]);
  assert.deepEqual(parseGoogleImport(JSON.stringify({ refresh_token: token(1) })), [token(1)]);
  const exported = [
    { email: 'typed@example.test', refresh_token: token(1) },
    { id_token_email: 'incorrect', token: { refresh_token: token(2) } },
    { refreshToken: token(3) },
    { email: 'typed@example.test', refresh_token: token(4) },
  ];
  const expected = [1, 2, 3, 4].map(token);
  assert.deepEqual(parseGoogleImport(JSON.stringify(exported)), expected);
  assert.deepEqual(parseGoogleImport(JSON.stringify({ accounts: exported }, null, 2)), expected);
});

test('rejects unusable input without echoing it', () => {
  const cases = [
    [[''], /请粘贴/],
    [['{"refresh_token":'], /无法解析/],
    [['[]'], /没有可导入/],
    [[JSON.stringify({ refresh_token: 'short' })], /有效的 Refresh Token/],
    [[JSON.stringify([{ email: 'a@example.test' }, { refresh_token: token(2) }])], /第 1 项缺少有效的 Refresh Token/],
  ];
  for (const [args, message] of cases) {
    assert.throws(() => parseGoogleImport(...args), error => message.test(error.message) && !error.message.includes('1//'));
  }
});
