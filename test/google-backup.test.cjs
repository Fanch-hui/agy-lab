'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { preview, verifyBackup } = require('../lab/google-backup.cjs');

const email = 'owner@example.test';
const client = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';
const token = { access_token: 'test-access', refresh_token: 'test-refresh' };
const info = { email, sub: 'test-subject', aud: client, email_verified: 'true', expires_in: '3600',
  scope: 'email https://www.googleapis.com/auth/aicode' };
const verified = async () => Response.json(info);

test('simple Cockpit exports and raw RTs are identified without sending them to a verifier', async () => {
  const raw = '1/sample';
  const never = () => assert.fail('incomplete backups must remain local');
  for (const text of [raw, JSON.stringify([{ email, refresh_token: raw }])]) {
    await assert.rejects(verifyBackup(text, 0, { fetchImpl: never }), /只有 Refresh Token/);
  }
  assert.doesNotMatch(preview(JSON.stringify([{ email, refresh_token: raw }]))[0].error, /1\/sample/);
  assert.throws(() => preview('{"test-access"'), { message: '无法解析账号 JSON，请检查复制的内容。' });
});

test('only the selected account is verified; the preview and remote request exclude the refresh token', async () => {
  const partial = { email: 'other@example.test', refresh_token: 'other-test' };
  const id = 'eyJhbGciOiJSUzI1NiJ9.' + Buffer.from(JSON.stringify({
    iss: 'https://accounts.google.com', aud: client, sub: info.sub })).toString('base64url') + '.fixture';
  const text = JSON.stringify({ accounts: [partial, { email, token: { ...token, id_token: id } }] });
  assert.deepEqual(preview(text), [{ error: preview(JSON.stringify(partial))[0].error }, { label: email }]);
  const profile = await verifyBackup(text, 1, { fetchImpl: async (url, init) => {
    assert.equal(url, 'https://oauth2.googleapis.com/tokeninfo');
    assert.equal(init.headers.authorization, 'Bearer test-access');
    assert.equal(init.redirect, 'error');
    assert.doesNotMatch(JSON.stringify(init), /test-refresh|other-test/);
    return verified();
  } });
  assert.equal(profile.id_token_email, email);
  assert.equal(profile.id_token, id);
  assert.equal(profile.token.refresh_token, token.refresh_token);
  assert.ok(Date.parse(profile.token.expiry) > Date.now());
});

test('a backup must identify the same consumer account and have desktop authorization', async () => {
  const text = JSON.stringify({ ...token, email });
  for (const [patch, error] of [
    [{ aud: 'another-client' }, /其他应用/],
    [{ email: 'different@example.test' }, /邮箱.*不一致/],
    [{ email_verified: 'false' }, /已验证/],
    [{ expires_in: 0 }, /期限/],
    [{ scope: 'email' }, /桌面权限/],
  ]) {
    await assert.rejects(verifyBackup(text, 0, { fetchImpl: async () => Response.json({ ...info, ...patch }) }), error);
  }
  await assert.rejects(verifyBackup(JSON.stringify({ ...token, id_token: 'malformed' }), 0, { fetchImpl: verified }), /身份令牌/);
  await assert.rejects(verifyBackup(text, 0, { fetchImpl: async () => new Response('test-access', { status: 401 }) }), /已失效/);
});
