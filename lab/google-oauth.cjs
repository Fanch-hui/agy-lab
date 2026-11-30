'use strict';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo';
const AICODE_SCOPE = 'https://www.googleapis.com/auth/aicode';

async function googleJson(url, options, fetchImpl, signal) {
  let response;
  let body;
  try {
    response = await fetchImpl(url, { ...options, signal, redirect: 'error' });
    body = await response.json().catch(() => null);
    signal.throwIfAborted();
  } catch {
    if (signal.aborted) throw new Error('连接 Google 超时，请检查网络后重试。');
    throw new Error('无法连接 Google 或读取响应，请检查网络后重试。');
  }
  return { response, body };
}

function tokenError(response, body) {
  if (body?.error === 'invalid_grant') {
    return new Error('Google 未接受 Refresh Token，令牌可能已失效或不属于当前客户端。');
  }
  if (body?.error === 'invalid_client') {
    return new Error('Google 未接受 OAuth 客户端配置，请检查发行版配置。');
  }
  if (response.status === 429 || response.status >= 500) {
    return new Error('Google 服务暂时不可用，请稍后重试。');
  }
  return new Error(`Google 拒绝了令牌请求（HTTP ${response.status}）。`);
}

async function requireDesktopScope(token, fetchImpl, signal) {
  let scopes = token.scope;
  if (scopes === undefined) {
    const { response, body } = await googleJson(TOKENINFO_URL, {
      method: 'POST', headers: {
        authorization: `Bearer ${token.access_token}`, 'content-type': 'application/x-www-form-urlencoded',
      },
    }, fetchImpl, signal);
    if (!response.ok) throw new Error(`无法向 Google 核实账号授权范围（HTTP ${response.status}），请稍后重试。`);
    scopes = body?.scope;
  }
  if (typeof scopes !== 'string') throw new Error('Google 未返回账号授权范围，请稍后重试。');
  if (!scopes.split(/\s+/).includes(AICODE_SCOPE)) {
    throw new Error('该账号缺少 Antigravity 桌面版所需的 aicode 授权。请通过「添加 Google 账号」重新授权。');
  }
}

async function exchangeGoogleRefreshToken(refreshToken, { client, fetchImpl = fetch } = {}) {
  if (typeof refreshToken !== 'string' || !refreshToken) throw new Error('缺少 Refresh Token。');
  if (typeof client?.client_id !== 'string' || !client.client_id) {
    throw new Error('未配置 Google OAuth 客户端，无法导入 Refresh Token。');
  }
  const signal = AbortSignal.timeout(30000);
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: client.client_id,
  });
  if (client.client_secret) form.set('client_secret', client.client_secret);
  const { response, body } = await googleJson(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form,
  }, fetchImpl, signal);
  if (!response.ok) throw tokenError(response, body);
  if (typeof body?.access_token !== 'string' || !body.access_token ||
      typeof body.token_type !== 'string' || body.token_type.toLowerCase() !== 'bearer' ||
      !Number.isSafeInteger(body.expires_in) || body.expires_in <= 0 ||
      (body.refresh_token !== undefined && (typeof body.refresh_token !== 'string' || !body.refresh_token))) {
    throw new Error('Google 返回的访问令牌格式无效。');
  }
  const expiresAt = Date.now() + body.expires_in * 1000;
  if (!Number.isFinite(expiresAt) || expiresAt > 8640000000000000) {
    throw new Error('Google 返回的访问令牌有效期无效。');
  }
  await requireDesktopScope(body, fetchImpl, signal);
  const info = await googleJson(USERINFO_URL, {
    method: 'GET',
    headers: { authorization: `Bearer ${body.access_token}` },
  }, fetchImpl, signal);
  if (!info.response.ok) {
    if (info.response.status === 429 || info.response.status >= 500) {
      throw new Error('Google 服务暂时不可用，请稍后重试。');
    }
    throw new Error('无法读取 Google 账号信息，请检查邮箱授权后重试。');
  }
  const email = typeof info.body?.email === 'string' ? info.body.email.trim().toLowerCase() : '';
  if (info.body?.email_verified !== true || !/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw new Error('Google 未返回已验证的邮箱，请检查账号授权。');
  }
  return {
    token: {
      access_token: body.access_token,
      refresh_token: body.refresh_token || refreshToken,
      token_type: 'Bearer',
      expires_in: body.expires_in,
      expiry: new Date(expiresAt).toISOString(),
    },
    auth_method: 'consumer',
    id_token_email: email,
    ...(typeof body.id_token === 'string' && body.id_token && { id_token: body.id_token }),
  };
}

module.exports = { exchangeGoogleRefreshToken };
