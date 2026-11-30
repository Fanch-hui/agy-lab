'use strict';
// Parses Google accounts exported by other Antigravity account managers (Cockpit Tools, Antigravity
// Manager): a bare refresh token, one account object, an array of them, or `{ accounts: [...] }`.
// Messages never quote the input, since it holds long-lived refresh tokens.

const tokenPattern = /^[\x21-\x7e]{10,4096}$/;

function firstString(...values) {
  return values.find(value => typeof value === 'string' && value.trim())?.trim();
}
function itemsOf(text) {
  if (!/^[[{]/.test(text)) return [{ refresh_token: text }];
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('无法解析导入的 JSON。'); }
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.accounts)) return data.accounts;
  return [data];
}
function parseGoogleImport(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('请粘贴 Refresh Token 或导出的 JSON。');
  const items = itemsOf(text.trim());
  if (!items.length) throw new Error('没有可导入的账号。');
  const single = items.length === 1;
  return items.map((item, index) => {
    const where = single ? '' : `第 ${index + 1} 项`;
    const token = firstString(item?.refresh_token, item?.refreshToken, item?.token?.refresh_token, item?.token?.refreshToken);
    if (!token || !tokenPattern.test(token)) throw new Error(`${where}缺少有效的 Refresh Token。`);
    return token;
  });
}
module.exports = { parseGoogleImport };
