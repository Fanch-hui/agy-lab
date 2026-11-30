'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { labSlot } = require('./google-credential-slot.cjs');
const restarter = require('./ls-restart.cjs');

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

function createGoogleAccounts({ storageFile, encryption, slot, restartWith }) {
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
  function saveCredential(data, value) {
    const { email, refreshToken } = credentialOf(slot, value);
    const matching = data.accounts.filter(row => credentialOf(slot, row.value).refreshToken === refreshToken);
    const saved = data.accounts.find(row => row.email === email)
      ?? data.accounts.find(row => row.email.toLowerCase() === email.toLowerCase()) ?? matching[0];
    const duplicates = new Set(matching.filter(row => row !== saved));
    if (!saved || saved.value !== value || saved.email !== email || duplicates.size) {
      if (saved) Object.assign(saved, { email, value });
      else data.accounts.push({ email, value });
      if (duplicates.size) data.accounts = data.accounts.filter(row => !duplicates.has(row));
      writeStore(data);
    }
  }
  async function sync() {
    const data = readStore();
    const value = await slot.read();
    if (value === undefined) return { data, current: undefined };
    const { email: current, hasAccess } = credentialOf(slot, value);
    // An incomplete credential cannot sign in or replace a usable backup.
    if (!hasAccess) return { data, slotEmail: current };
    saveCredential(data, value);
    return { data, current, slotEmail: current };
  }
  async function listNow() {
    if (slot.isAvailable && !await slot.isAvailable()) return { supported: false, accounts: [] };
    const { data, current } = await sync();
    return { supported: true, accounts: data.accounts.map(row => ({
      email: row.email, current: row.email === current,
      ...(!credentialOf(slot, row.value).hasAccess && { needsSignIn: true }),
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
      if (!credentialOf(slot, target.value).hasAccess) throw new Error('该账号需要重新登录，请选择「添加 Google 账号」。');
      await restartWith(() => slot.write(target.value));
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
  async function restore(profile) {
    return mutation(async () => {
      const value = slot.valueFromPayload(JSON.stringify(profile));
      const { email, refreshToken, hasAccess } = credentialOf(slot, value);
      if (!hasAccess) throw new Error('该账号缺少访问令牌，请重新登录。');
      const { data, current } = await sync();
      // Google verifies the access token. A backup cannot reassign a known refresh token.
      if (data.accounts.some(row => {
        const saved = credentialOf(slot, row.value);
        return saved.hasAccess && row.email.toLowerCase() !== email.toLowerCase() && saved.refreshToken === refreshToken;
      })) throw new Error('备份中的刷新令牌属于另一个已保存的账号。');
      if (current?.toLowerCase() === email.toLowerCase()) return { email: current, current: true };
      saveCredential(data, value);
      return { email, current: false };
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
  return { list, switchTo, prepareAdd, restore, remove };
}

let singleton;
function defaults() {
  if (!singleton) {
    const slot = labSlot();
    if (!slot) {
      const unsupported = async () => { throw new Error('此平台暂不支持切换 Google 账号。'); };
      singleton = { list: async () => ({ supported: false, accounts: [] }),
        switchTo: unsupported, prepareAdd: unsupported, restore: unsupported, remove: unsupported };
    } else {
      const { app, safeStorage } = require('electron');
      singleton = createGoogleAccounts({ storageFile: path.join(app.getPath('userData'), 'google-accounts.json'), slot,
        encryption: { isAvailable: () => safeStorage.isEncryptionAvailable(), encrypt: s => safeStorage.encryptString(s),
          decrypt: b => safeStorage.decryptString(b) }, restartWith: restarter.restartWith });
    }
  }
  return singleton;
}
module.exports = { createGoogleAccounts,
  ...Object.fromEntries(['list', 'switchTo', 'prepareAdd', 'restore', 'remove'].map(key => [key, (...args) => {
    if (process.platform === 'win32' && require('./wsl.cjs').isActive()) {
      if (key === 'list') return Promise.resolve({ supported: false, accounts: [] });
      return Promise.reject(new Error('WSL 工作区暂不支持切换 Google 账号。'));
    }
    return defaults()[key](...args);
  }])) };
