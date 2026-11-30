'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { labSlot } = require('./google-credential-slot.cjs');
const restarter = require('./ls-restart.cjs');
const { exchangeGoogleRefreshToken } = require('./google-oauth.cjs');

const clientFile = path.join(__dirname, 'google-oauth-client.json');
function exchangeWithGoogle(token) {
  if (!fs.existsSync(clientFile)) throw new Error('此发行版未配置 RT 导入。请使用「添加 Google 账号」登录。');
  let client;
  try { client = JSON.parse(fs.readFileSync(clientFile, 'utf8')); }
  catch { throw new Error('发行版的 Google OAuth 客户端配置无法读取。'); }
  return exchangeGoogleRefreshToken(token, { client });
}

function credentialOf(slot, value) {
  try {
    const data = JSON.parse(slot.payloadOf(value));
    if (typeof data?.token?.refresh_token !== 'string' || !data.token.refresh_token ||
        typeof data.id_token_email !== 'string' || !data.id_token_email) throw new Error();
    return { email: data.id_token_email, refreshToken: data.token.refresh_token,
      hasAccess: typeof data.token.access_token === 'string' && data.token.access_token.length > 0 };
  } catch {
    throw new Error('无法识别 Lab 的 Google 登录格式。');
  }
}
const emailOf = (slot, value) => credentialOf(slot, value).email;

function createGoogleAccounts({ storageFile, encryption, slot, restartWith, exchange = exchangeWithGoogle }) {
  let mutating = false;
  let queue = Promise.resolve();
  function serialize(action) {
    const task = queue.then(action);
    queue = task.then(() => undefined, () => undefined);
    return task;
  }
  function storageReady() {
    if (!encryption.isAvailable()) throw new Error('系统密钥存储不可用。');
  }
  function readStore() {
    storageReady();
    try {
      const envelope = JSON.parse(fs.readFileSync(storageFile, 'utf8'));
      if (envelope.version !== 1 || typeof envelope.encrypted !== 'string') throw new Error();
      const data = JSON.parse(encryption.decrypt(Buffer.from(envelope.encrypted, 'base64')));
      if (!Array.isArray(data.accounts) || data.accounts.some(row => !row || emailOf(slot, row.value) !== row.email) ||
          new Set(data.accounts.map(row => row.email)).size !== data.accounts.length) throw new Error();
      return data;
    } catch (error) {
      if (error.code === 'ENOENT') return { accounts: [] };
      throw new Error('无法读取已保存的 Google 账号，原文件未更改。');
    }
  }
  function writeStore(data) {
    storageReady();
    fs.mkdirSync(path.dirname(storageFile), { recursive: true, mode: 0o700 });
    const temp = `${storageFile}.${crypto.randomUUID()}.tmp`;
    try {
      const encrypted = Buffer.from(encryption.encrypt(JSON.stringify(data))).toString('base64');
      fs.writeFileSync(temp, JSON.stringify({ version: 1, encrypted }), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, storageFile);
    } finally { fs.rmSync(temp, { force: true }); }
  }
  async function sync() {
    const data = readStore();
    const value = await slot.read();
    if (value === undefined) return { data, current: undefined };
    const { email: current, refreshToken, hasAccess } = credentialOf(slot, value);
    // A slot left by the old importer cannot sign in. Never copy it over a repaired backup.
    if (!hasAccess) return { data, slotEmail: current };
    const matching = data.accounts.filter(row => credentialOf(slot, row.value).refreshToken === refreshToken);
    const saved = data.accounts.find(row => row.email === current) ?? matching[0];
    const duplicates = new Set(matching.filter(row => row !== saved));
    if (!saved || saved.value !== value || saved.email !== current || duplicates.size) {
      if (saved) Object.assign(saved, { email: current, value });
      else data.accounts.push({ email: current, value });
      if (duplicates.size) data.accounts = data.accounts.filter(row => !duplicates.has(row));
      writeStore(data);
    }
    return { data, current, slotEmail: current };
  }
  async function listNow() {
    if (slot.isAvailable && !await slot.isAvailable()) return { supported: false, accounts: [] };
    const { data, current } = await sync();
    return { supported: true, accounts: data.accounts.map(row => ({
      email: row.email, current: row.email === current,
      ...(!credentialOf(slot, row.value).hasAccess && { needsVerification: true }),
    })) };
  }
  function list() {
    return serialize(listNow);
  }
  async function mutation(action) {
    if (mutating) throw new Error('正在切换 Google 账号。');
    mutating = true;
    try {
      return await serialize(async () => {
        if (slot.isAvailable && !await slot.isAvailable()) {
          throw new Error('系统密钥环（Secret Service）或 Python 的 libsecret 绑定不可用，暂不支持切换 Google 账号。');
        }
        return action();
      });
    } finally { mutating = false; }
  }
  async function switchTo(email) {
    return mutation(async () => {
      const { data, current } = await sync();
      const target = data.accounts.find(row => row.email === email);
      if (!target) throw new Error('该 Google 账号已移除。');
      if (current === email) return listNow();
      const credential = credentialOf(slot, target.value);
      if (target.imported || !credential.hasAccess) {
        const verified = await verify(credential.refreshToken);
        await restartWith(async () => {
          // The outgoing account may have renewed its credentials during the Google request.
          const latest = (await sync()).data;
          saveVerified(latest, verified, latest.accounts.find(row => row.email === email));
          writeStore(latest);
          await slot.write(verified.value);
        });
      } else {
        await restartWith(() => slot.write(target.value));
      }
      return listNow();
    });
  }
  async function prepareAdd() {
    return mutation(async () => {
      const { slotEmail } = await sync();
      if (slotEmail !== undefined) await restartWith(() => slot.remove());
      return listNow();
    });
  }
  async function verify(refreshToken) {
    const payload = await exchange(refreshToken);
    return { email: payload.id_token_email, value: slot.valueOf(JSON.stringify(payload)), imported: true };
  }
  function saveVerified(data, verified, previous, keepExisting) {
    const named = data.accounts.find(row => row.email.toLowerCase() === verified.email);
    if (named && named !== previous && !credentialOf(slot, named.value).hasAccess) {
      throw new Error('此邮箱已有另一条未验证的旧记录，请先验证或移除那条记录。');
    }
    if (named && named !== previous) {
      if (previous) data.accounts = data.accounts.filter(row => row !== previous);
      if (keepExisting?.(named)) return previous ? 'merged' : 'skipped';
    }
    const row = named ?? previous;
    if (row) Object.assign(row, verified);
    else data.accounts.push(verified);
    return 'saved';
  }
  async function importAccounts(tokens) {
    return mutation(async () => {
      const { data, current } = await sync();
      let imported = 0, changed = false;
      const seenTokens = new Set(), verifiedEmails = new Set();
      const keepExisting = row => row.email === current || !row.imported || verifiedEmails.has(row.email);
      for (const [index, token] of tokens.entries()) {
        if (seenTokens.has(token)) continue;
        seenTokens.add(token);
        const previous = data.accounts.find(row => credentialOf(slot, row.value).refreshToken === token);
        if (previous && credentialOf(slot, previous.value).hasAccess) continue;
        try {
          const verified = await verify(token);
          const outcome = saveVerified(data, verified, previous, keepExisting);
          if (outcome === 'saved') imported++;
          if (outcome !== 'skipped') changed = true;
          verifiedEmails.add(verified.email);
        } catch (error) {
          if (tokens.length === 1) throw error;
          throw new Error(`第 ${index + 1} 项：${error.message} 本次导入未保存。`);
        }
      }
      if (changed) writeStore(data);
      return { ...await listNow(), imported, skipped: tokens.length - imported };
    });
  }
  async function remove(email) {
    return mutation(async () => {
      const { data, slotEmail } = await sync();
      if (!data.accounts.some(row => row.email === email)) throw new Error('该 Google 账号已移除。');
      if (slotEmail === email) await restartWith(() => slot.remove());
      data.accounts = data.accounts.filter(row => row.email !== email);
      writeStore(data);
      return listNow();
    });
  }
  return { list, switchTo, prepareAdd, importAccounts, remove };
}

let singleton;
function defaults() {
  if (!singleton) {
    const slot = labSlot();
    if (!slot) {
      const unsupported = async () => { throw new Error('此平台暂不支持切换 Google 账号。'); };
      singleton = { list: async () => ({ supported: false, accounts: [] }),
        switchTo: unsupported, prepareAdd: unsupported, importAccounts: unsupported, remove: unsupported };
    } else {
      const { app, safeStorage } = require('electron');
      singleton = createGoogleAccounts({ storageFile: path.join(app.getPath('userData'), 'google-accounts.json'), slot,
        encryption: { isAvailable: () => safeStorage.isEncryptionAvailable(), encrypt: s => safeStorage.encryptString(s),
          decrypt: b => safeStorage.decryptString(b) }, restartWith: restarter.restartWith });
    }
  }
  return singleton;
}
module.exports = { createGoogleAccounts, canImport: () => fs.existsSync(clientFile),
  ...Object.fromEntries(['list', 'switchTo', 'prepareAdd', 'importAccounts', 'remove'].map(key => [key, (...args) => {
    if (process.platform === 'win32' && require('./wsl.cjs').isActive()) {
      if (key === 'list') return Promise.resolve({ supported: false, accounts: [] });
      return Promise.reject(new Error('WSL 工作区暂不支持切换 Google 账号。'));
    }
    return defaults()[key](...args);
  }])) };
