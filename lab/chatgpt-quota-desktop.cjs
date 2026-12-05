'use strict';

// Desktop coordinator for ChatGPT subscription quota: merges local SIWC stats with an
// optional read-only local Codex CLI bridge and notifies Connections UI & Powertools.
const path = require('node:path');
const { CHATGPT_USAGE_URL, createChatgptQuotaStore } = require('./chatgpt-quota.cjs');
const { createCodexQuotaBridge } = require('./codex-quota-bridge.cjs');
const siwcAccounts = require('./siwc-desktop.cjs');
const { childProxyEnvFor } = require('./proxy-desktop.cjs');

const CODEX_ORIGINS = ['https://chatgpt.com', 'https://auth.openai.com'];

let singleton;

function createDesktopChatgptQuota({
  store,
  bridge,
  listAccounts = () => siwcAccounts.list(),
} = {}) {
  const listeners = new Set();

  function emit(detail) {
    for (const listener of [...listeners]) {
      try { listener(detail); } catch { /* Listener errors stay isolated. */ }
    }
  }

  function safeAccounts() {
    try { return listAccounts(); } catch { return []; }
  }

  function buildSnapshot(accounts, { snapshot, status }, bridgeEnabled) {
    return {
      bridgeEnabled,
      bridgeStatus: bridgeEnabled ? status : 'disabled',
      usageUrl: CHATGPT_USAGE_URL,
      accounts: store.summarizeAll(accounts, bridgeEnabled ? snapshot : null),
    };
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
      localUsage: active.localUsage,
      bridgeEnabled: snapshotData.bridgeEnabled,
      bridgeStatus: snapshotData.bridgeStatus,
      usageUrl: CHATGPT_USAGE_URL,
    };
  }

  async function readBridge(accounts, force) {
    const { codexBridgeEnabled } = store.getSettings();
    const hasConnected = accounts.some(item => item.status === 'connected' && item.sharing);
    if (!codexBridgeEnabled || !hasConnected) {
      return { bridgeEnabled: codexBridgeEnabled, result: { snapshot: null, status: hasConnected ? 'disabled' : 'idle' } };
    }
    const result = await bridge.read({ force });
    return { bridgeEnabled: true, result };
  }

  function peekSnapshot() {
    const accounts = safeAccounts();
    const { codexBridgeEnabled } = store.getSettings();
    const peeked = codexBridgeEnabled ? bridge.peek() : { snapshot: null, status: 'disabled' };
    return buildSnapshot(accounts, peeked, codexBridgeEnabled);
  }

  async function getSnapshot({ force = false } = {}) {
    const accounts = safeAccounts();
    const { bridgeEnabled, result } = await readBridge(accounts, force);
    return buildSnapshot(accounts, result, bridgeEnabled);
  }

  async function getOverviewQuota({ force = false } = {}) {
    return buildOverviewQuota(await getSnapshot({ force }));
  }

  async function setCodexBridgeEnabled(enabled) {
    store.setCodexBridgeEnabled(enabled);
    const snapshot = await getSnapshot({ force: Boolean(enabled) });
    emit({ overview: buildOverviewQuota(snapshot), snapshot });
    return snapshot;
  }

  function refreshInBackground(previous) {
    if (!store.getSettings().codexBridgeEnabled) return;
    const prevKey = JSON.stringify([previous.bridgeStatus, previous.accounts.map(a => [a.accountId, a.observedAt, a.source])]);
    void getSnapshot({ force: false }).then(fresh => {
      const nextKey = JSON.stringify([fresh.bridgeStatus, fresh.accounts.map(a => [a.accountId, a.observedAt, a.source])]);
      if (nextKey !== prevKey) emit({ overview: buildOverviewQuota(fresh), snapshot: fresh });
    }).catch(() => {});
  }

  function recordGeneration(event) {
    const accountId = event?.accountId || safeAccounts().find(item => item.active)?.id;
    if (!accountId) return;
    store.recordGeneration({ ...event, accountId });
    const immediate = peekSnapshot();
    emit({ overview: buildOverviewQuota(immediate), snapshot: immediate });
    // After a request finishes, opportunistically refresh the Codex bridge (subject to 3-min cooldown).
    refreshInBackground(immediate);
  }

  function removeAccount(accountId) {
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
    setCodexBridgeEnabled,
    recordGeneration,
    removeAccount,
    notifyChanged,
    subscribe,
  };
}

function defaults() {
  if (!singleton) {
    const { app } = require('electron');
    singleton = createDesktopChatgptQuota({
      store: createChatgptQuotaStore({ file: path.join(app.getPath('userData'), 'chatgpt-quota.json') }),
      bridge: createCodexQuotaBridge({ getProxyEnv: () => childProxyEnvFor(CODEX_ORIGINS) }),
    });
  }
  return singleton;
}

const METHODS = [
  'getSnapshot', 'getOverviewQuota', 'peekSnapshot', 'setCodexBridgeEnabled',
  'recordGeneration', 'removeAccount', 'notifyChanged', 'subscribe',
];

module.exports = {
  createDesktopChatgptQuota,
  ...Object.fromEntries(METHODS.map(key => [key, (...args) => defaults()[key](...args)])),
};
