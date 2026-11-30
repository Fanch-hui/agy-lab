'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { exchangeGoogleRefreshToken } = require('../lab/google-oauth.cjs');

const client = { client_id: 'client-fixture', client_secret: 'client-secret-fixture' };
const refreshToken = 'refresh-token-fixture';
const accessToken = 'access-token-fixture';
const desktopScope = 'https://www.googleapis.com/auth/aicode';
const tokenResponse = { access_token: accessToken, token_type: 'Bearer', expires_in: 3600, scope: 'email ' + desktopScope };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status });

test('exchanges a refresh token and obtains the verified email from Google', async () => {
  const calls = [];
  const started = Date.now();
  const result = await exchangeGoogleRefreshToken(refreshToken, {
    client,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return calls.length === 1 ? json(tokenResponse) : json({ email: ' User@Example.test ', email_verified: true });
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://oauth2.googleapis.com/token');
  assert.equal(calls[0].options.method, 'POST');
  assert.deepEqual(Object.fromEntries(calls[0].options.body), {
    grant_type: 'refresh_token', refresh_token: refreshToken,
    client_id: client.client_id, client_secret: client.client_secret,
  });
  assert.equal(calls[1].url, 'https://openidconnect.googleapis.com/v1/userinfo');
  assert.equal(calls[1].options.headers.authorization, `Bearer ${accessToken}`);
  for (const call of calls) {
    assert.equal(call.options.redirect, 'error');
    assert.ok(call.options.signal instanceof AbortSignal);
  }
  assert.deepEqual({ ...result.token, expiry: undefined }, {
    access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer', expires_in: 3600, expiry: undefined,
  });
  assert.equal(result.auth_method, 'consumer');
  assert.ok(Date.parse(result.token.expiry) >= started + 3600000);
  assert.ok(Date.parse(result.token.expiry) <= Date.now() + 3600000);
  assert.equal(result.id_token_email, 'user@example.test');
});

test('uses a rotated refresh token and supports a public client', async () => {
  let calls = 0;
  const result = await exchangeGoogleRefreshToken(refreshToken, {
    client: { client_id: 'public-client-fixture' },
    fetchImpl: async (url, options) => {
      if (calls++ === 0) {
        assert.equal(options.body.has('client_secret'), false);
        return json({ ...tokenResponse, token_type: 'bearer', refresh_token: 'rotated-fixture', id_token: 'id-fixture' });
      }
      return json({ email: 'user@example.test', email_verified: true });
    },
  });
  assert.equal(result.token.refresh_token, 'rotated-fixture');
  assert.equal(result.token.token_type, 'Bearer');
  assert.equal(result.id_token, 'id-fixture');
});

test('rejects invalid and unverified responses without exposing credentials', async () => {
  const cases = [
    [json({ error: 'invalid_grant', error_description: refreshToken }, 400), /未接受 Refresh Token/],
    [json({ error: 'invalid_client', error_description: client.client_secret }, 401), /客户端配置/],
    [json({ error: accessToken }, 503), /暂时不可用/],
    [json({ ...tokenResponse, access_token: '' }), /访问令牌格式无效/],
    [json({ ...tokenResponse, token_type: 'other' }), /访问令牌格式无效/],
    [json({ ...tokenResponse, expires_in: 0 }), /访问令牌格式无效/],
    [json({ ...tokenResponse, scope: 'openid email' }), /缺少.*aicode/],
  ];
  for (const [response, message] of cases) {
    await assert.rejects(exchangeGoogleRefreshToken(refreshToken, { client, fetchImpl: async () => response }), error => {
      assert.match(error.message, message);
      assert.doesNotMatch(error.message, /token-fixture|client-secret-fixture/);
      return true;
    });
  }
  for (const info of [{ email: 'user@example.test', email_verified: false }, { email_verified: true }]) {
    let calls = 0;
    await assert.rejects(exchangeGoogleRefreshToken(refreshToken, {
      client, fetchImpl: async () => calls++ === 0 ? json(tokenResponse) : json(info),
    }), /未返回已验证的邮箱/);
  }
});

test('checks scopes at Google when the refresh response omits them', async () => {
  for (const scope of [desktopScope, 'email', undefined]) {
    const result = exchangeGoogleRefreshToken(refreshToken, { client, fetchImpl: async (url, options) => {
      if (url === 'https://oauth2.googleapis.com/token') return json({ ...tokenResponse, scope: undefined });
      if (url === 'https://oauth2.googleapis.com/tokeninfo') {
        assert.equal(options.method, 'POST');
        assert.equal(options.headers.authorization, 'Bearer ' + accessToken);
        return json({ scope });
      }
      return json({ email: 'user@example.test', email_verified: true });
    } });
    if (scope === desktopScope) assert.equal((await result).id_token_email, 'user@example.test');
    else await assert.rejects(result, scope === undefined ? /未返回账号授权范围/ : /缺少.*aicode/);
  }
});

test('reports network failures without copying the underlying error', async () => {
  await assert.rejects(exchangeGoogleRefreshToken(refreshToken, {
    client, fetchImpl: async () => { throw new Error(`failed with ${refreshToken}`); },
  }), error => {
    assert.match(error.message, /无法连接 Google/);
    assert.doesNotMatch(error.message, /refresh-token-fixture/);
    return true;
  });
});
