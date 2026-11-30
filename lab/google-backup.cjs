'use strict';

const RT_ONLY = '这份资料只有 Refresh Token。请提供同时含 access_token 和 refresh_token 的完整账号 JSON，或使用「添加 Google 账号」授权。';
const MAX_BYTES = 1024 * 1024;
// Public OAuth audience displayed on the Antigravity consumer consent screen.
const DESKTOP_CLIENT_ID = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';

function readBackup(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BYTES) throw new Error('请使用 1 MB 以内的账号 JSON。');
  const input = text.trim();
  if (/^1\//.test(input)) throw new Error(RT_ONLY);
  let data;
  try { data = JSON.parse(input); } catch { throw new Error('无法解析账号 JSON，请检查复制的内容。'); }
  const rows = Array.isArray(data) ? data : Array.isArray(data?.accounts) ? data.accounts : [data];
  if (!rows.length) throw new Error('这份 JSON 中没有账号。');
  return rows;
}

function fields(row) {
  if (typeof row === 'string' && row.startsWith('1/')) throw new Error(RT_ONLY);
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('无法识别这条账号记录。');
  if (row.pending_oauth || row.pendingOAuth) throw new Error('这是待授权账号，请通过 Google 登录。');
  if (row.auth_method && row.auth_method !== 'consumer') throw new Error('仅支持个人 Google 账号登录备份。');
  const token = row.token ?? row;
  const refresh = token.refresh_token ?? token.refreshToken;
  const access = token.access_token ?? token.accessToken;
  if (typeof refresh !== 'string' || !refresh.trim()) throw new Error('这条记录缺少 refresh_token。');
  if (typeof access !== 'string' || !access.trim()) throw new Error(RT_ONLY);
  if (/\s/.test(access.trim()) || /\s/.test(refresh.trim())) throw new Error('登录凭据中含有空白字符。');
  return { access: access.trim(), refresh: refresh.trim(), email: row.id_token_email ?? row.email ?? token.email,
    idToken: row.id_token ?? token.id_token };
}

function preview(text) {
  return readBackup(text).map((row, index) => {
    try {
      const { email } = fields(row);
      return { label: typeof email === 'string' && /^[^\s@]+@[^\s@]+$/.test(email) ? email : `账号 ${index + 1}` };
    } catch (error) { return { error: error.message }; }
  });
}

async function verifyBackup(text, index, { fetchImpl = fetch, signal } = {}) {
  const rows = readBackup(text);
  if (!Number.isInteger(index) || index < 0 || index >= rows.length) throw new Error('请选择要导入的账号。');
  const { access, refresh, email, idToken } = fields(rows[index]);
  let info;
  try {
    const response = await fetchImpl('https://oauth2.googleapis.com/tokeninfo', {
      method: 'POST', redirect: 'error', signal,
      headers: { authorization: `Bearer ${access}`, 'content-type': 'application/x-www-form-urlencoded' },
    });
    if (response.status === 400 || response.status === 401) throw new Error('这份备份的访问令牌已失效，请重新导出或使用 Google 登录。');
    if (!response.ok) throw new Error(`Google 验证服务返回 HTTP ${response.status}，请稍后重试。`);
    info = await response.json();
  } catch (error) {
    if (error instanceof TypeError || error instanceof SyntaxError) throw new Error('未能从 Google 取得验证结果，请检查网络后重试。');
    throw error;
  }
  if (typeof info?.email !== 'string' || !info.email || ![true, 'true'].includes(info.email_verified)) {
    throw new Error('Google 未返回已验证的账号邮箱。');
  }
  if ((info.azp ?? info.aud) !== DESKTOP_CLIENT_ID) throw new Error('这份授权属于其他应用，请使用 Antigravity 个人账号备份。');
  if (email != null && (typeof email !== 'string' || email.trim().toLowerCase() !== info.email.toLowerCase())) {
    throw new Error('备份中的邮箱与 Google 确认的账号不一致。');
  }
  if (!String(info.scope ?? '').split(/\s+/).includes('https://www.googleapis.com/auth/aicode')) {
    throw new Error('这个账号的授权缺少 Antigravity 桌面权限，请通过 Google 重新授权。');
  }
  const expiresIn = Number(info.expires_in);
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) throw new Error('Google 未返回有效的凭据期限，请重新导出账号。');
  if (idToken != null && idToken !== '') {
    let identity;
    try { identity = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8')); } catch {}
    if (!identity?.sub || identity.sub !== info.sub || identity.aud !== DESKTOP_CLIENT_ID ||
        !['accounts.google.com', 'https://accounts.google.com'].includes(identity.iss)) {
      throw new Error('备份中的身份令牌与 Google 确认的账号不一致。');
    }
  }
  return { auth_method: 'consumer', id_token_email: info.email,
    ...(typeof idToken === 'string' && idToken && { id_token: idToken }),
    token: { access_token: access, refresh_token: refresh, token_type: 'Bearer',
      expiry: new Date(Date.now() + expiresIn * 1000).toISOString() } };
}

module.exports = { preview, verifyBackup };
