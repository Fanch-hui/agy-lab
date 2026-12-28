'use strict';

// Clone-side runtime: verifies isolated credentials, reports token rotations to Master
// over the loopback control bus, and decorates window titles with clone identity.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { applyCloneCredentialEnv } = require('./clone-env.cjs');
const { credentialOf, createCloneCredentialSlot } = require('./google-credential-slot.cjs');

const HEARTBEAT_MS = 5_000;
const MAX_HEARTBEAT_FAILURES = 3;
let activeRuntime = null;

function initCloneRuntime(cloneCtx, { app, fetchFn = globalThis.fetch } = {}) {
  if (!cloneCtx?.isClone) throw new Error('仅在分身模式下可用。');
  if (!cloneCtx.controlUrl || !cloneCtx.controlToken || !Number.isInteger(cloneCtx.epoch) || cloneCtx.epoch <= 0) {
    throw new Error('分身缺少主体控制通道参数。');
  }
  if (!cloneCtx.proxyUrl) throw new Error('分身缺少主体代理参数。');
  if (!cloneCtx.assignedEmail) throw new Error('分身缺少分配的 Google 账号。');

  const slot = createCloneCredentialSlot(cloneCtx.credHomeDir);
  const baseUrl = cloneCtx.controlUrl.replace(/\/+$/, '');
  const cloneUrl = `${baseUrl}/v1/clones/${cloneCtx.cloneId}`;
  const authHeaders = { authorization: `Bearer ${cloneCtx.controlToken}` };
  const label = cloneCtx.label || cloneCtx.cloneId;
  const email = cloneCtx.assignedEmail;
  const titlePrefix = `[${label} · ${email}] `;

  let disposed = false;
  let timer;
  let watcher;
  let watchDebounce;
  let consecutiveFailures = 0;
  let lastReportedHash = '';
  let registered = false;

  function readCloneSlotSync() {
    const credDir = path.join(cloneCtx.credHomeDir, '.agy-lab');
    const unifiedFlag = path.join(credDir, 'agy-lab-001-unified-session');
    const unifiedFile = path.join(credDir, 'jetski-standalone-oauth-token-unified');
    const regularFile = path.join(credDir, 'jetski-standalone-oauth-token');
    const file = fs.existsSync(unifiedFlag) ? unifiedFile : regularFile;
    let raw;
    try { raw = fs.readFileSync(file, 'utf8').trim(); } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }
    if (!raw) return undefined;
    return 'go-keyring-base64:' + Buffer.from(raw, 'utf8').toString('base64');
  }

  function verifyLocalCredentialSlot() {
    const rawValue = readCloneSlotSync();
    if (!rawValue) throw new Error('分身凭据槽为空，已阻止启动以防串号。');
    const login = credentialOf(slot, rawValue);
    if (login.email.toLowerCase() !== email.toLowerCase()) {
      throw new Error(`分身凭据槽账号（${login.email}）与分配账号（${email}）不一致，已阻止启动。`);
    }
    if (login.hasAccess) {
      lastReportedHash = crypto.createHash('sha256').update(rawValue).digest('hex');
    }
    return { ...login, value: rawValue };
  }

  function prepareLanguageServerEnv(env) {
    verifyLocalCredentialSlot();
    applyCloneCredentialEnv(env, cloneCtx.credHomeDir);
    return env;
  }

  async function request(action, { method = 'POST', body = null } = {}) {
    const headers = { ...authHeaders };
    if (body !== null) headers['content-type'] = 'application/json';
    const response = await fetchFn(`${cloneUrl}/${action}`, {
      method,
      headers,
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
    });
    let data = null;
    try { data = await response.json(); } catch { /* non-json */ }
    return { status: response.status, ok: response.ok, data };
  }

  async function sendHeartbeat() {
    if (disposed) return;
    try {
      if (!registered) {
        const reg = await request('register', {
          body: { pid: process.pid, epoch: cloneCtx.epoch, email },
        });
        if (reg.ok) registered = true;
      }
      const res = await request('heartbeat', { body: { epoch: cloneCtx.epoch, status: 'running' } });
      if (res.status === 409) {
        console.warn('[agy-lab] 分身租约已失效，正在退出。');
        gracefulQuit();
        return;
      }
      if (!res.ok) throw new Error(`heartbeat status ${res.status}`);
      consecutiveFailures = 0;
    } catch (error) {
      consecutiveFailures += 1;
      if (consecutiveFailures >= MAX_HEARTBEAT_FAILURES) {
        console.warn('[agy-lab] 无法连接主体控制通道，分身将退出以避免孤立运行。', error?.message || error);
        gracefulQuit();
      }
    }
  }

  async function reportTokenIfChanged() {
    if (disposed) return;
    try {
      const rawValue = readCloneSlotSync();
      if (!rawValue) return;
      const login = credentialOf(slot, rawValue);
      if (!login || !login.hasAccess) return;
      if (login.email.toLowerCase() !== email.toLowerCase()) return;
      const hash = crypto.createHash('sha256').update(rawValue).digest('hex');
      if (hash === lastReportedHash) return;
      lastReportedHash = hash;
      const res = await request('token-report', {
        body: { email, epoch: cloneCtx.epoch, value: rawValue },
      });
      if (!res.ok && res.status !== 409) {
        console.warn(`[agy-lab] 分身令牌回传未成功（HTTP ${res.status}）。`);
      }
    } catch (error) {
      console.warn('[agy-lab] 分身令牌回传失败：', error?.message || error);
    }
  }

  function startTokenWatcher() {
    const credDir = path.join(cloneCtx.credHomeDir, '.agy-lab');
    try {
      fs.mkdirSync(credDir, { recursive: true, mode: 0o700 });
      watcher = fs.watch(credDir, () => {
        clearTimeout(watchDebounce);
        watchDebounce = setTimeout(() => { void reportTokenIfChanged(); }, 500);
        watchDebounce.unref?.();
      });
    } catch (error) {
      console.warn('[agy-lab] 无法监听分身凭据槽变化：', error?.message || error);
    }
  }

  function decorateWindow(win) {
    if (!win || win.isDestroyed?.()) return;
    const current = win.getTitle?.() || '';
    win.setTitle(current.startsWith(titlePrefix) ? current : `${titlePrefix}${current}`);
    win.on('page-title-updated', (event, title) => {
      event.preventDefault();
      const clean = String(title || '').startsWith(titlePrefix) ? String(title) : `${titlePrefix}${title || ''}`;
      win.setTitle(clean);
    });
  }

  function gracefulQuit() {
    dispose();
    try { app?.quit?.(); } catch { /* already quitting */ }
  }

  function start() {
    startTokenWatcher();
    void sendHeartbeat();
    timer = setInterval(() => { void sendHeartbeat(); }, HEARTBEAT_MS);
    timer.unref?.();
    if (app?.on) {
      app.on('browser-window-created', (_event, win) => decorateWindow(win));
      for (const win of (app?.BrowserWindow?.getAllWindows?.() || [])) decorateWindow(win);
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (activeRuntime === api) activeRuntime = null;
    if (timer) clearInterval(timer);
    clearTimeout(watchDebounce);
    try { watcher?.close?.(); } catch { /* closing */ }
  }

  const api = {
    getBadge: () => ({
      isClone: true,
      cloneId: cloneCtx.cloneId,
      name: label,
      email,
      color: cloneCtx.color || '#3b82f6',
      prefix: titlePrefix,
    }),
    prepareLanguageServerEnv,
    verifyLocalCredentialSlot,
    async listAccounts() {
      const res = await request('accounts', { method: 'GET' });
      if (!res.ok) throw new Error(res.data?.error?.message || '无法从主体获取 Google 账号列表。');
      return res.data;
    },
    async requestSwitch(targetEmail) {
      const res = await request('request-switch', { body: { email: targetEmail } });
      if (!res.ok) throw new Error(res.data?.error?.message || '切换账号失败。');
      return res.data;
    },
    async openMasterLogin() {
      const res = await request('open-master-login', { body: {} });
      if (!res.ok) throw new Error(res.data?.error?.message || '无法唤起主体添加账号。');
      return res.data;
    },
    async reportReauthRequired() {
      await request('reauth-required', { body: { email, epoch: cloneCtx.epoch } }).catch(() => {});
    },
    dispose,
  };
  activeRuntime = api;
  start();
  return api;
}

function prepareLanguageServerEnv(env) {
  if (!activeRuntime) throw new Error('分身运行时未初始化，已阻止启动语言服务。');
  return activeRuntime.prepareLanguageServerEnv(env);
}

module.exports = { initCloneRuntime, prepareLanguageServerEnv, HEARTBEAT_MS };
