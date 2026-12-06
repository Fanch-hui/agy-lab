'use strict';

// Independent per-account ChatGPT quota query via OpenAI Codex OAuth PKCE + wham/usage.
// Credentials are stored encrypted in a dedicated file separate from SIWC tokens so
// model inference tokens are never touched. Pure Node (no electron require).
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { proxyFetch } = require('./proxy-transport.cjs');
const { normalizeEmail, normalizePlanType, normalizeWindow } = require('./chatgpt-quota.cjs');

const CODEX_ISSUER = 'https://auth.openai.com';
const CODEX_AUTHORIZE_URL = `${CODEX_ISSUER}/oauth/authorize`;
const CODEX_TOKEN_URL = `${CODEX_ISSUER}/oauth/token`;
const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const CODEX_CALLBACK_PORT = 1455;
const WHAM_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const FETCH_COOLDOWN_MS = 2 * 60_000;
const REFRESH_MARGIN_MS = 5 * 60_000;
const DEFAULT_TOKEN_TTL_SEC = 3600;
const REAUTH_CODES = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
]);

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function wait(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason || new Error('已取消授权。'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function decodeJwtPayload(token) {
  if (typeof token !== 'string' || token.length > 65536) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(p => !/^[\w-]+$/.test(p))) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function extractJwtMeta(idToken, accessToken) {
  const idClaims = decodeJwtPayload(idToken) || {};
  const accessClaims = decodeJwtPayload(accessToken) || {};
  const authClaims = idClaims['https://api.openai.com/auth']
    || accessClaims['https://api.openai.com/auth']
    || {};
  const profileClaims = idClaims['https://api.openai.com/profile']
    || accessClaims['https://api.openai.com/profile']
    || {};
  const email = normalizeEmail(idClaims.email || profileClaims.email || accessClaims.email);
  const chatgptAccountId = typeof authClaims.chatgpt_account_id === 'string' && authClaims.chatgpt_account_id.trim()
    ? authClaims.chatgpt_account_id.trim() : '';
  const planType = normalizePlanType(authClaims.chatgpt_plan_type);
  const expSec = Number(accessClaims.exp);
  return {
    email,
    chatgptAccountId,
    planType,
    expMs: Number.isFinite(expSec) && expSec > 0 ? expSec * 1000 : null,
  };
}

function parseWhamWindow(raw, nowMs) {
  if (!raw || typeof raw !== 'object') return null;
  const used = Number(raw.used_percent ?? raw.usedPercent);
  if (!Number.isFinite(used)) return null;
  const limitSec = Number(raw.limit_window_seconds ?? raw.limitWindowSeconds);
  const windowMinutes = Number.isFinite(limitSec) && limitSec > 0 ? Math.round(limitSec / 60) : null;
  let resetsAt = raw.reset_at ?? raw.resetAt;
  if (!Number.isFinite(Number(resetsAt)) || Number(resetsAt) <= 0) {
    const afterSec = Number(raw.reset_after_seconds ?? raw.resetAfterSeconds);
    if (Number.isFinite(afterSec) && afterSec > 0) resetsAt = Math.floor(nowMs / 1000 + afterSec);
  }
  return {
    windowMinutes,
    window: normalizeWindow({
      usedPercent: used,
      resetsAt,
      windowMinutes: windowMinutes || undefined,
    }),
  };
}

function parseWhamUsage(body, nowMs = Date.now()) {
  if (!body || typeof body !== 'object') return null;
  const rl = body.rate_limit || body.rateLimit || null;
  const planType = normalizePlanType(body.plan_type ?? body.planType);
  let fiveHour = null;
  let weekly = null;
  const candidates = [rl?.primary_window ?? rl?.primaryWindow, rl?.secondary_window ?? rl?.secondaryWindow];
  for (const raw of candidates) {
    const parsed = parseWhamWindow(raw, nowMs);
    if (!parsed?.window) continue;
    const mins = parsed.windowMinutes;
    if (mins === 300 || (Number.isFinite(mins) && mins > 0 && mins <= 1440)) {
      if (!fiveHour) fiveHour = parsed.window;
    } else if (mins === 10080 || (Number.isFinite(mins) && mins > 1440)) {
      if (!weekly) weekly = parsed.window;
    } else if (!fiveHour) {
      fiveHour = parsed.window;
    } else if (!weekly) {
      weekly = parsed.window;
    }
  }
  if (!fiveHour && !weekly && !planType) return null;
  return {
    planType,
    fiveHour,
    weekly,
    limitReached: Boolean(rl?.limit_reached ?? rl?.limitReached),
    observedAt: nowMs,
  };
}

function extractErrorCode(body) {
  if (!body || typeof body !== 'object') return '';
  if (typeof body.error === 'string') return body.error;
  if (typeof body.error?.code === 'string') return body.error.code;
  if (typeof body.code === 'string') return body.code;
  return '';
}

function createChatgptQuotaOAuth({
  storageFile,
  encryption,
  issuer = CODEX_ISSUER,
  authorizeUrl = CODEX_AUTHORIZE_URL,
  tokenUrl = CODEX_TOKEN_URL,
  usageUrl = WHAM_USAGE_URL,
  clientId = CODEX_CLIENT_ID,
  callbackPort = CODEX_CALLBACK_PORT,
  fetch: remote = proxyFetch,
  now = Date.now,
} = {}) {
  const cache = new Map(); // accountId -> { snapshot, fetchedAt, error }
  const inFlight = new Map(); // accountId -> Promise
  const refreshInFlight = new Map(); // accountId -> Promise

  function ensureEncryption() {
    if (!encryption?.isAvailable?.()) throw fail('storage_unavailable', '系统密钥存储不可用。');
  }

  function readStore() {
    if (!storageFile) return { version: 1, accounts: {} };
    ensureEncryption();
    try {
      const raw = JSON.parse(fs.readFileSync(storageFile, 'utf8'));
      if (raw?.version !== 1 || typeof raw.encrypted !== 'string') return { version: 1, accounts: {} };
      const parsed = JSON.parse(encryption.decrypt(Buffer.from(raw.encrypted, 'base64')));
      if (parsed?.version !== 1 || !parsed.accounts || typeof parsed.accounts !== 'object') {
        return { version: 1, accounts: {} };
      }
      return parsed;
    } catch (error) {
      if (error?.code === 'ENOENT') return { version: 1, accounts: {} };
      return { version: 1, accounts: {} };
    }
  }

  function writeStore(data) {
    if (!storageFile) return;
    ensureEncryption();
    fs.mkdirSync(path.dirname(storageFile), { recursive: true, mode: 0o700 });
    const temp = `${storageFile}.${crypto.randomUUID()}.tmp`;
    const encoded = Buffer.from(encryption.encrypt(JSON.stringify(data))).toString('base64');
    try {
      fs.writeFileSync(temp, JSON.stringify({ version: 1, encrypted: encoded }), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, storageFile);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  function getRecord(accountId) {
    try {
      return readStore().accounts?.[accountId] || null;
    } catch {
      return null;
    }
  }

  function saveRecord(accountId, record) {
    const store = readStore();
    store.accounts[accountId] = record;
    writeStore(store);
  }

  function deleteRecord(accountId) {
    if (!accountId) return;
    cache.delete(accountId);
    try {
      const store = readStore();
      if (!Object.hasOwn(store.accounts, accountId)) return;
      delete store.accounts[accountId];
      writeStore(store);
    } catch { /* ignore if unavailable */ }
  }

  function safeAuthMap() {
    const out = {};
    let accounts = {};
    try { accounts = readStore().accounts || {}; } catch { accounts = {}; }
    for (const [id, rec] of Object.entries(accounts)) {
      if (!rec || typeof rec !== 'object') continue;
      out[id] = {
        status: rec.status === 'connected' && rec.accessToken ? 'connected'
          : (rec.status === 'reauth_required' ? 'reauth_required' : 'disconnected'),
        email: rec.email || '',
        error: cache.get(id)?.error || '',
      };
    }
    return out;
  }

  async function postToken(params, signal) {
    const deadline = AbortSignal.timeout(30_000);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const response = await remote(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(params),
      signal: combined,
      redirect: 'error',
    });
    const body = await response.json().catch(() => null);
    combined.throwIfAborted();
    if (!response.ok) {
      const code = extractErrorCode(body);
      if (REAUTH_CODES.has(code) || response.status === 401) {
        throw fail(code || 'reauth_required', '额度授权已失效，请重新授权。');
      }
      throw fail('token_exchange_failed', `换取额度授权令牌失败 (HTTP ${response.status}${code ? `, ${code}` : ''})。`);
    }
    if (typeof body?.access_token !== 'string' || !body.access_token) {
      throw fail('invalid_token_response', 'OpenAI 返回的授权令牌不完整。');
    }
    return body;
  }

  async function authorize(accountId, { expectedEmail = '', openBrowser, signal } = {}) {
    if (typeof accountId !== 'string' || !accountId) throw fail('invalid_account', '无效的账号标识。');
    if (typeof openBrowser !== 'function') throw fail('no_browser', '无法打开系统浏览器完成授权。');
    ensureEncryption();
    const expected = normalizeEmail(expectedEmail);
    const state = crypto.randomBytes(24).toString('base64url');
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const timeoutSignal = AbortSignal.timeout(600_000);
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    let server;
    try {
      let resolveCb;
      let rejectCb;
      let settled = false;
      const callbackPromise = new Promise((res, rej) => { resolveCb = res; rejectCb = rej; });
      callbackPromise.catch(() => {});
      const scrubScript = 'history.replaceState(null,"","/auth/complete")';
      const scriptHash = crypto.createHash('sha256').update(scrubScript).digest('base64');

      server = http.createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'sha256-${scriptHash}'; frame-ancestors 'none'; base-uri 'none'`);
        const port = server.address()?.port;
        const allowedHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
        if (!allowedHosts.has(req.headers.host)) return res.writeHead(400).end();
        let parsed;
        try { parsed = new URL(req.url, `http://${req.headers.host}`); } catch { return res.writeHead(400).end(); }
        if (settled || req.method !== 'GET' || parsed.pathname !== '/auth/callback') return res.writeHead(404).end();
        const states = parsed.searchParams.getAll('state');
        const received = Buffer.from(states[0] || '');
        if (states.length !== 1 || received.length !== state.length || !crypto.timingSafeEqual(received, Buffer.from(state))) {
          return res.writeHead(400).end('Invalid state');
        }
        settled = true;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(`<!doctype html><meta charset="utf-8"><title>AGY Lab</title><p>额度查询授权已完成，请返回 AGY Lab。</p><script>${scrubScript}</script>`);
        if (parsed.searchParams.has('error')) {
          const errCode = parsed.searchParams.get('error') || 'access_denied';
          return rejectCb(fail(errCode, errCode === 'access_denied' ? '未完成额度查询授权。' : `额度查询授权失败 (${errCode})。`));
        }
        const code = parsed.searchParams.get('code');
        if (!code || parsed.searchParams.getAll('code').length !== 1) {
          return rejectCb(fail('missing_code', '未收到授权码，请重试。'));
        }
        resolveCb(code);
      });

      try {
        server.listen(callbackPort, '127.0.0.1');
        await once(server, 'listening');
      } catch (error) {
        if (error?.code === 'EADDRINUSE') {
          throw fail('port_in_use', `本地 ${callbackPort} 端口正被占用，请先关闭其他 Codex 登录窗口后重试。`);
        }
        throw fail('callback_unavailable', '本机授权回调端口不可用。');
      }
      server.on('error', () => rejectCb(fail('callback_error', '本机授权回调中断。')));

      const actualPort = server.address().port;
      const redirectUri = `http://localhost:${actualPort}/auth/callback`;
      const authUrl = new URL(authorizeUrl);
      if (authUrl.origin !== issuer) throw fail('invalid_issuer', '无效的授权服务器地址。');
      authUrl.search = new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: 'openid profile email offline_access',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        id_token_add_organizations: 'true',
        codex_cli_simplified_flow: 'true',
        originator: 'codex_cli_rs',
        state,
        ...(expected ? { login_hint: expected } : {}),
      });

      await wait(Promise.resolve(openBrowser(authUrl.href)), combined);
      const code = await wait(callbackPromise, combined);
      const tokenData = await postToken({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      }, combined);

      const meta = extractJwtMeta(tokenData.id_token, tokenData.access_token);
      if (expected && meta.email && meta.email !== expected) {
        throw fail('account_mismatch', `浏览器登录的是 ${meta.email}，与当前目标账号 ${expected} 不一致，请在浏览器切换账号后重试。`);
      }
      const ttlSec = Number.isFinite(tokenData.expires_in) && tokenData.expires_in > 0
        ? tokenData.expires_in : DEFAULT_TOKEN_TTL_SEC;
      const expiresAt = meta.expMs || (now() + ttlSec * 1000);
      saveRecord(accountId, {
        status: 'connected',
        email: meta.email || expected,
        chatgptAccountId: meta.chatgptAccountId,
        planType: meta.planType,
        accessToken: tokenData.access_token,
        refreshToken: typeof tokenData.refresh_token === 'string' ? tokenData.refresh_token : '',
        expiresAt,
      });
      cache.delete(accountId);
      const fetched = await fetchUsage(accountId, { force: true });
      return { email: meta.email || expected, snapshot: fetched };
    } finally {
      server?.close();
      server?.closeAllConnections?.();
    }
  }

  async function refreshToken(accountId) {
    if (refreshInFlight.has(accountId)) return refreshInFlight.get(accountId);
    const task = (async () => {
      const rec = getRecord(accountId);
      if (!rec || !rec.refreshToken) {
        if (rec) saveRecord(accountId, { ...rec, status: 'reauth_required', accessToken: '' });
        throw fail('reauth_required', '额度授权已过期，请重新授权。');
      }
      try {
        const tokenData = await postToken({
          grant_type: 'refresh_token',
          refresh_token: rec.refreshToken,
          client_id: clientId,
        });
        const meta = extractJwtMeta(tokenData.id_token, tokenData.access_token);
        const ttlSec = Number.isFinite(tokenData.expires_in) && tokenData.expires_in > 0
          ? tokenData.expires_in : DEFAULT_TOKEN_TTL_SEC;
        const nextRec = {
          ...rec,
          status: 'connected',
          email: meta.email || rec.email,
          chatgptAccountId: meta.chatgptAccountId || rec.chatgptAccountId,
          planType: meta.planType || rec.planType,
          accessToken: tokenData.access_token,
          refreshToken: typeof tokenData.refresh_token === 'string' && tokenData.refresh_token
            ? tokenData.refresh_token : rec.refreshToken,
          expiresAt: meta.expMs || (now() + ttlSec * 1000),
        };
        saveRecord(accountId, nextRec);
        return nextRec;
      } catch (error) {
        if (REAUTH_CODES.has(error?.code) || error?.code === 'reauth_required') {
          saveRecord(accountId, { ...rec, status: 'reauth_required', accessToken: '' });
        }
        throw error;
      }
    })().finally(() => refreshInFlight.delete(accountId));
    refreshInFlight.set(accountId, task);
    return task;
  }

  async function requestWhamUsage(rec) {
    const headers = {
      Authorization: `Bearer ${rec.accessToken}`,
      Accept: 'application/json',
      'User-Agent': 'codex_cli_rs/0.1.0',
      ...(rec.chatgptAccountId ? { 'ChatGPT-Account-Id': rec.chatgptAccountId } : {}),
    };
    const response = await remote(usageUrl, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    });
    const body = await response.json().catch(() => null);
    return { ok: response.ok, status: response.status, body };
  }

  function hasExpiredWindow(snap, at) {
    if (!snap) return false;
    return [snap.fiveHour, snap.weekly].some(w => w?.resetsAt && w.resetsAt * 1000 <= at);
  }

  async function fetchUsage(accountId, { force = false } = {}) {
    const rec = getRecord(accountId);
    if (!rec || rec.status !== 'connected' || !rec.accessToken) return null;
    const at = now();
    const cached = cache.get(accountId);
    if (!force && cached?.snapshot && !hasExpiredWindow(cached.snapshot, at) && at - cached.fetchedAt < FETCH_COOLDOWN_MS) {
      return cached.snapshot;
    }
    if (inFlight.has(accountId)) return inFlight.get(accountId);

    const task = (async () => {
      try {
        let active = rec;
        if (Number.isFinite(active.expiresAt) && active.expiresAt - now() < REFRESH_MARGIN_MS && active.refreshToken) {
          active = await refreshToken(accountId);
        }
        let res = await requestWhamUsage(active);
        if (res.status === 401 && active.refreshToken) {
          active = await refreshToken(accountId);
          res = await requestWhamUsage(active);
        }
        if (res.status === 401) {
          saveRecord(accountId, { ...active, status: 'reauth_required', accessToken: '' });
          cache.set(accountId, { snapshot: null, fetchedAt: now(), error: '额度授权已失效，请重新授权。' });
          return null;
        }
        if (!res.ok) {
          const prev = cache.get(accountId)?.snapshot || null;
          cache.set(accountId, { snapshot: prev, fetchedAt: now(), error: `查询额度失败 (HTTP ${res.status})` });
          return prev;
        }
        const parsed = parseWhamUsage(res.body, now());
        if (!parsed) {
          const prev = cache.get(accountId)?.snapshot || null;
          cache.set(accountId, { snapshot: prev, fetchedAt: now(), error: '接口未返回有效额度窗口' });
          return prev;
        }
        const snapshot = {
          email: active.email,
          planType: parsed.planType || active.planType || null,
          fiveHour: parsed.fiveHour,
          weekly: parsed.weekly,
          limitReached: parsed.limitReached,
          observedAt: parsed.observedAt,
        };
        cache.set(accountId, { snapshot, fetchedAt: now(), error: '' });
        return snapshot;
      } catch (error) {
        const prev = cache.get(accountId)?.snapshot || null;
        cache.set(accountId, { snapshot: prev, fetchedAt: now(), error: error?.message || '查询额度失败' });
        return prev;
      }
    })().finally(() => inFlight.delete(accountId));
    inFlight.set(accountId, task);
    return task;
  }

  async function fetchAll(accountIds, { force = false } = {}) {
    const ids = [...new Set((Array.isArray(accountIds) ? accountIds : []).filter(Boolean))];
    const snapshots = {};
    await Promise.all(ids.map(async id => {
      const snap = await fetchUsage(id, { force });
      if (snap) snapshots[id] = snap;
    }));
    return { snapshots, authStates: safeAuthMap() };
  }

  function peekAll() {
    const snapshots = {};
    for (const [id, entry] of cache.entries()) {
      if (entry?.snapshot) snapshots[id] = entry.snapshot;
    }
    return { snapshots, authStates: safeAuthMap() };
  }

  return {
    authorize,
    disconnect: deleteRecord,
    fetchUsage,
    fetchAll,
    peekAll,
    getAuthStates: safeAuthMap,
  };
}

module.exports = {
  CODEX_AUTHORIZE_URL,
  CODEX_CALLBACK_PORT,
  CODEX_CLIENT_ID,
  CODEX_ISSUER,
  CODEX_TOKEN_URL,
  WHAM_USAGE_URL,
  createChatgptQuotaOAuth,
  extractJwtMeta,
  parseWhamUsage,
};
