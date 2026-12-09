'use strict';

// Desktop coordinator for ChatGPT subscription quota: merges local SIWC stats with an
// optional read-only local Codex CLI bridge and notifies Connections UI & Powertools.
const path = require('node:path');
const { CHATGPT_USAGE_URL, createChatgptQuotaStore, normalizeEmail } = require('./chatgpt-quota.cjs');
const { createChatgptQuotaOAuth } = require('./chatgpt-quota-oauth.cjs');
const { createCodexQuotaBridge } = require('./codex-quota-bridge.cjs');
const siwcAccounts = require('./siwc-desktop.cjs');
const { childProxyEnvFor } = require('./proxy-desktop.cjs');

const CODEX_ORIGINS = ['https://chatgpt.com', 'https://auth.openai.com'];
const BRIDGE_CLEAR_STATUSES = new Set([
  'not_found', 'unauthenticated', 'no_limits', 'store_blocked', 'proxy_conflict', 'error',
]);

let singleton;

function snapshotKey(snapshot) {
  if (!snapshot) return '';
  return JSON.stringify([
    snapshot.bridgeEnabled,
    snapshot.bridgeStatus,
    snapshot.accounts.map(a => [
      a.accountId,
      a.active,
      a.status,
      a.sharing,
      a.source,
      a.planType,
      a.observedAt,
      a.fiveHour?.remainingFraction ?? null,
      a.fiveHour?.resetsAt ?? null,
      a.weekly?.remainingFraction ?? null,
      a.weekly?.resetsAt ?? null,
      a.limitHitAt ?? null,
      a.quotaAuthStatus,
      a.quotaAuthError,
      a.codexAccountMismatch,
    ]),
  ]);
}

function createDesktopChatgptQuota({
  store,
  bridge,
  quotaOAuth = null,
  listAccounts = () => siwcAccounts.list(),
} = {}) {
  const listeners = new Set();
  let lastEmittedKey = '';

  function emit(detail) {
    lastEmittedKey = snapshotKey(detail?.snapshot);
    for (const listener of [...listeners]) {
      try { listener(detail); } catch { /* Listener errors stay isolated. */ }
    }
  }

  function safeAccounts() {
    try { return listAccounts(); } catch { return []; }
  }

  function buildSnapshot(accounts, { snapshot, status }, bridgeEnabled, oauthData = null) {
    const bridgeStatus = bridgeEnabled ? status : 'disabled';
    return {
      bridgeEnabled,
      bridgeStatus,
      usageUrl: CHATGPT_USAGE_URL,
      accounts: store.summarizeAll(accounts, bridgeEnabled ? snapshot : null, undefined, oauthData, { bridgeStatus }),
    };
  }

  function persistSnapshots(accounts, oauthData, result, bridgeEnabled) {
    if (typeof store.syncCachedQuotas !== 'function') return;
    const save = [];
    const clearAccountWham = [];
    const codexEmail = normalizeEmail(result?.snapshot?.email);
    for (const account of accounts) {
      const whamSnap = oauthData?.snapshots?.[account.id];
      const whamStatus = oauthData?.authStates?.[account.id]?.status;
      let savedWham = false;
      if (whamSnap && (whamSnap.fiveHour || whamSnap.weekly)) {
        save.push({ accountId: account.id, source: 'wham-oauth', ...whamSnap });
        savedWham = true;
      } else if (whamStatus === 'reauth_required' || whamStatus === 'disconnected') {
        clearAccountWham.push(account.id);
      }
      if (!savedWham && bridgeEnabled && result?.snapshot && (result.snapshot.fiveHour || result.snapshot.weekly)) {
        const acctEmail = normalizeEmail(account.account?.email);
        if (acctEmail && codexEmail && acctEmail === codexEmail) {
          save.push({ accountId: account.id, source: 'codex-bridge', ...result.snapshot });
        }
      }
    }
    const clearAllCodex = bridgeEnabled && BRIDGE_CLEAR_STATUSES.has(result?.status);
    try {
      store.syncCachedQuotas({ save, clearAccountWham, clearAllCodex });
    } catch { /* Cache persistence is best-effort. */ }
  }

  function buildOverviewQuota(snapshotData) {
    const active = snapshotData.accounts.find(item => item.active && item.status === 'connected' && item.sharing);
    if (!active) return null;
    return {
      accountId: active.accountId,
      email: active.email,
      source: active.source,
      planType: active.planType,
      planLabel: active.planLabel,
      fiveHour: active.fiveHour,
      weekly: active.weekly,
      observedAt: active.observedAt,
      limitHitAt: active.limitHitAt,
      limitRetryAt: active.limitRetryAt,
      codexAccountMismatch: active.codexAccountMismatch,
      quotaAuthStatus: active.quotaAuthStatus,
      localUsage: active.localUsage,
      bridgeEnabled: snapshotData.bridgeEnabled,
      bridgeStatus: snapshotData.bridgeStatus,
      usageUrl: CHATGPT_USAGE_URL,
    };
  }

  async function readBridge(accounts, force, oauthData) {
    const { codexBridgeEnabled } = store.getSettings();
    const connected = accounts.filter(item => item.status === 'connected' && item.sharing);
    const needsBridge = connected.some(item => !oauthData?.snapshots?.[item.id]);
    if (!codexBridgeEnabled || !connected.length) {
      return { bridgeEnabled: codexBridgeEnabled, result: { snapshot: null, status: connected.length ? 'disabled' : 'idle' } };
    }
    if (!needsBridge) {
      return { bridgeEnabled: true, result: { snapshot: null, status: 'idle' } };
    }
    const result = await bridge.read({ force });
    return { bridgeEnabled: true, result };
  }

  function peekSnapshot() {
    const accounts = safeAccounts();
    const { codexBridgeEnabled } = store.getSettings();
    const peeked = codexBridgeEnabled ? bridge.peek() : { snapshot: null, status: 'disabled' };
    const oauthData = quotaOAuth ? quotaOAuth.peekAll(accounts.map(item => item.id)) : null;
    return buildSnapshot(accounts, peeked, codexBridgeEnabled, oauthData);
  }

  async function fetchSnapshot({ force = false } = {}) {
    const accounts = safeAccounts();
    const connectedIds = accounts.filter(item => item.status === 'connected' && item.sharing).map(item => item.id);
    const oauthData = quotaOAuth ? await quotaOAuth.fetchAll(connectedIds, { force }) : null;
    const { bridgeEnabled, result } = await readBridge(accounts, force, oauthData);
    persistSnapshots(accounts, oauthData, result, bridgeEnabled);
    return buildSnapshot(accounts, result, bridgeEnabled, oauthData);
  }

  async function getSnapshot({ force = false } = {}) {
    const snapshot = await fetchSnapshot({ force });
    if (snapshotKey(snapshot) !== lastEmittedKey) {
      emit({ overview: buildOverviewQuota(snapshot), snapshot });
    }
    return snapshot;
  }

  async function getOverviewQuota({ force = false } = {}) {
    return buildOverviewQuota(await getSnapshot({ force }));
  }

  async function setCodexBridgeEnabled(enabled) {
    store.setCodexBridgeEnabled(enabled);
    const snapshot = await fetchSnapshot({ force: Boolean(enabled) });
    emit({ overview: buildOverviewQuota(snapshot), snapshot });
    return snapshot;
  }

  async function authorizeQuota(accountId, options = {}) {
    if (!quotaOAuth) throw new Error('额度授权模块不可用。');
    const target = safeAccounts().find(item => item.id === accountId);
    if (!target) throw new Error('该 ChatGPT 账号已移除。');
    await quotaOAuth.authorize(accountId, {
      ...options,
      expectedEmail: target.account?.email || '',
    });
    const snapshot = await fetchSnapshot({ force: false });
    emit({ overview: buildOverviewQuota(snapshot), snapshot });
    return snapshot;
  }

  async function disconnectQuota(accountId) {
    quotaOAuth?.disconnect(accountId);
    try { store.syncCachedQuotas?.({ clearAccountWham: [accountId] }); } catch { /* best-effort */ }
    const snapshot = await fetchSnapshot({ force: false });
    emit({ overview: buildOverviewQuota(snapshot), snapshot });
    return snapshot;
  }

  function refreshInBackground(previous) {
    const hasConnected = previous.accounts.some(account => account.status === 'connected' && account.sharing);
    if (!hasConnected) return;
    const hasOauth = previous.accounts.some(account => account.quotaAuthStatus === 'connected');
    if (!store.getSettings().codexBridgeEnabled && !hasOauth) return;
    const prevKey = snapshotKey(previous);
    void fetchSnapshot({ force: false }).then(fresh => {
      const nextKey = snapshotKey(fresh);
      if (nextKey !== prevKey || nextKey !== lastEmittedKey) {
        emit({ overview: buildOverviewQuota(fresh), snapshot: fresh });
      }
    }).catch(() => {});
  }

  function warmUp() {
    refreshInBackground(peekSnapshot());
  }

  function recordGeneration(event) {
    const accountId = event?.accountId || safeAccounts().find(item => item.active)?.id;
    if (!accountId) return;
    store.recordGeneration({ ...event, accountId });
    const immediate = peekSnapshot();
    emit({ overview: buildOverviewQuota(immediate), snapshot: immediate });
    // After a request finishes, opportunistically refresh wham/usage or Codex bridge (subject to cooldown).
    refreshInBackground(immediate);
  }

  function removeAccount(accountId) {
    quotaOAuth?.disconnect(accountId);
    store.removeAccount(accountId);
    notifyChanged();
  }

  function notifyChanged() {
    const immediate = peekSnapshot();
    emit({ overview: buildOverviewQuota(immediate), snapshot: immediate });
    refreshInBackground(immediate);
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return {
    getSnapshot,
    getOverviewQuota,
    peekSnapshot,
    warmUp,
    setCodexBridgeEnabled,
    authorizeQuota,
    disconnectQuota,
    recordGeneration,
    removeAccount,
    notifyChanged,
    subscribe,
  };
}

function defaults() {
  if (!singleton) {
    const { app, safeStorage } = require('electron');
    const userData = app.getPath('userData');
    singleton = createDesktopChatgptQuota({
      store: createChatgptQuotaStore({ file: path.join(userData, 'chatgpt-quota.json') }),
      quotaOAuth: createChatgptQuotaOAuth({
        storageFile: path.join(userData, 'chatgpt-quota-auth.json'),
        encryption: {
          isAvailable: () => safeStorage.isEncryptionAvailable(),
          encrypt: s => safeStorage.encryptString(s),
          decrypt: b => safeStorage.decryptString(b),
        },
      }),
      bridge: createCodexQuotaBridge({ getProxyEnv: () => childProxyEnvFor(CODEX_ORIGINS) }),
    });
  }
  return singleton;
}

const METHODS = [
  'getSnapshot', 'getOverviewQuota', 'peekSnapshot', 'warmUp', 'setCodexBridgeEnabled',
  'authorizeQuota', 'disconnectQuota', 'recordGeneration', 'removeAccount', 'notifyChanged', 'subscribe',
];

module.exports = {
  createDesktopChatgptQuota,
  ...Object.fromEntries(METHODS.map(key => [key, (...args) => defaults()[key](...args)])),
};
