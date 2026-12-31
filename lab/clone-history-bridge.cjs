'use strict';

// Coordinates endpoint tracking and Phase 2 history synchronization between Master and Clones.
// Pure Node module: no Electron or CLI imports.
const fs = require('node:fs');
const path = require('node:path');
const { createCloneHistorySync } = require('./clone-history-sync.cjs');
const { syncMasterConfigToClone, clearCloneSummaryCaches } = require('./clone-sync-config.cjs');

function parseLsAddress(lsAddress) {
  if (typeof lsAddress !== 'string' || !lsAddress.trim()) return null;
  const cleaned = lsAddress.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf(':');
  if (idx <= 0) return null;
  const port = Number(cleaned.slice(idx + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host: cleaned.slice(0, idx), port };
}

function createCloneHistoryBridge({
  masterDir,
  historySync = createCloneHistorySync(masterDir),
  errorBackends = null,
} = {}) {
  const lsEndpoints = new Map();
  let getMasterRunningIds = null;

  const masterAppDir = () => path.join(masterDir, 'gemini', 'agy-lab');
  const cloneAppDir = cloneId => path.join(masterDir, 'clones', cloneId, 'gemini', 'agy-lab');
  const masterProjectsDir = () => path.join(masterDir, 'gemini', 'config', 'projects');
  const cloneProjectsDir = cloneId => path.join(masterDir, 'clones', cloneId, 'gemini', 'config', 'projects');

  function recordEndpoint(cloneId, body = {}) {
    const parsed = parseLsAddress(body.lsAddress);
    const port = parsed ? parsed.port : Number(body.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
    const rawOrigin = typeof body.lsOrigin === 'string' ? body.lsOrigin.trim().replace(/\/+$/, '') : '';
    const origin = /^https?:\/\/[^/]+$/i.test(rawOrigin)
      ? rawOrigin
      : `http://${parsed?.host || '127.0.0.1'}`;
    lsEndpoints.set(cloneId, {
      origin,
      port,
      csrfToken: typeof body.csrfToken === 'string' ? body.csrfToken : '',
    });
    return true;
  }

  function getCloneEndpoint(cloneId) {
    const ep = lsEndpoints.get(cloneId);
    return ep ? { ...ep } : null;
  }

  function getMasterEndpoint() {
    return typeof errorBackends?.getLocalEndpoint === 'function' ? errorBackends.getLocalEndpoint() : null;
  }

  async function masterRunningIds() {
    if (typeof getMasterRunningIds !== 'function') return [];
    return getMasterRunningIds();
  }

  function syncConfigToClone(cloneId) {
    return syncMasterConfigToClone(masterDir, path.join(masterDir, 'clones', cloneId));
  }

  function distributeToClone(cloneId, runningIds, beforeLaunch = false) {
    const appDir = cloneAppDir(cloneId);
    const dist = historySync.syncVaultToInstance({ instanceId: cloneId, appDir, runningIds });
    const changed = dist.updated.length || dist.removed.length;
    // Never unlink a live language server's SQLite database or its WAL.
    const pending = path.join(appDir, '.lab-refresh-summaries');
    if (beforeLaunch && (changed || fs.existsSync(pending))) {
      clearCloneSummaryCaches(appDir);
      if (fs.existsSync(pending)) fs.rmdirSync(pending);
    } else if (changed) {
      fs.mkdirSync(pending, { recursive: true, mode: 0o700 });
    }
    return dist;
  }

  async function prepareForLaunch(cloneId) {
    syncConfigToClone(cloneId);
    try { historySync.syncProjects(masterProjectsDir(), cloneProjectsDir(cloneId)); } catch (error) { console.warn('[agy-lab] pre-launch projects sync failed:', error?.message || error); }
    try {
      const masterRunning = await masterRunningIds();
      historySync.commitIdleFromInstance({ instanceId: 'master', appDir: masterAppDir(), runningIds: masterRunning });
    } catch (error) { console.warn('[agy-lab] pre-launch history commit failed:', error?.message || error); }
    try {
      distributeToClone(cloneId, [], true);
    } catch (error) { console.warn('[agy-lab] pre-launch history sync failed:', error?.message || error); }
  }

  function onRegister(cloneId, body) {
    recordEndpoint(cloneId, body);
  }

  function onHeartbeat(cloneId, body) {
    recordEndpoint(cloneId, body);
  }

  async function onHistoryCommit(cloneId, { runningIds = [] } = {}) {
    runningIds = [...runningIds, ...await masterRunningIds()];
    return historySync.commitIdleFromInstance({
      instanceId: cloneId,
      appDir: cloneAppDir(cloneId),
      runningIds,
    });
  }

  function onHistoryStatus(cloneId) {
    return historySync.getStatusForInstance(cloneAppDir(cloneId));
  }

  async function onHistorySync(cloneId, { runningIds = [] } = {}) {
    runningIds = [...runningIds, ...await masterRunningIds()];
    const committed = historySync.commitIdleFromInstance({
      instanceId: cloneId,
      appDir: cloneAppDir(cloneId),
      runningIds,
    });
    const distributed = distributeToClone(cloneId, runningIds);
    syncConfigToClone(cloneId);
    historySync.syncProjects(masterProjectsDir(), cloneProjectsDir(cloneId));
    return {
      committed: committed.committed,
      updated: distributed.updated,
      removed: distributed.removed,
    };
  }

  function acquireConversationLock(cloneId, conversationId, label, epoch = 0) {
    if (!conversationId) return null;
    return historySync.acquireLock({ conversationId, holderId: cloneId, label: label || cloneId, epoch });
  }

  function releaseConversationLock(cloneId, conversationId) {
    if (!conversationId) return false;
    return historySync.releaseLock({ conversationId, holderId: cloneId });
  }

  async function finalizeCloneExit(cloneId) {
    try {
      historySync.commitIdleFromInstance({ instanceId: cloneId, appDir: cloneAppDir(cloneId), runningIds: [] });
      const masterRunning = await masterRunningIds();
      historySync.syncVaultToInstance({ instanceId: 'master', appDir: masterAppDir(), runningIds: masterRunning });
      historySync.syncProjects(masterProjectsDir(), cloneProjectsDir(cloneId));
    } catch (error) { console.warn('[agy-lab] exit sync:', error.message); }
    historySync.releaseLocksForHolder(cloneId);
    lsEndpoints.delete(cloneId);
  }

  async function syncHistory({ cloneId = null, activeCloneIds = [] } = {}) {
    const committedAll = [];
    const masterRunning = await masterRunningIds();
    const targets = cloneId ? [cloneId] : [...new Set(activeCloneIds)];
    const busy = new Set(masterRunning);
    for (const id of activeCloneIds) {
      const ep = getCloneEndpoint(id);
      if (!ep) throw new Error('分身尚未连接，无法安全同步。');
      for (const key of await require('./clone-conversation-client.cjs').runningIds(ep)) busy.add(key);
    }
    const masterCommit = historySync.commitIdleFromInstance({
      instanceId: 'master',
      appDir: masterAppDir(),
      runningIds: busy,
    });
    committedAll.push(...masterCommit.committed);
    for (const id of targets) {
      const c = historySync.commitIdleFromInstance({ instanceId: id, appDir: cloneAppDir(id), runningIds: busy });
      committedAll.push(...c.committed);
    }
    const updatedAll = [];
    const removedAll = [];
    const masterDist = historySync.syncVaultToInstance({
      instanceId: 'master',
      appDir: masterAppDir(),
      runningIds: busy,
    });
    updatedAll.push(...masterDist.updated);
    removedAll.push(...masterDist.removed);
    for (const id of targets) {
      const dist = distributeToClone(id, busy);
      syncConfigToClone(id);
      updatedAll.push(...dist.updated);
      removedAll.push(...dist.removed);
      historySync.syncProjects(masterProjectsDir(), cloneProjectsDir(id));
    }
    return { committed: committedAll, updated: updatedAll, removed: removedAll };
  }

  async function getHistoryStatus({ activeCloneIds = [] } = {}) {
    const masterRunning = await masterRunningIds();
    const masterStatus = historySync.getStatusForInstance(masterAppDir(), { runningIds: masterRunning });
    const clones = {};
    for (const id of activeCloneIds) {
      const st = historySync.getStatusForInstance(cloneAppDir(id), { runningIds: [] });
      clones[id] = { pendingUpdates: st.pendingUpdates };
    }
    return {
      vaultCount: masterStatus.vaultCount,
      pendingUpdates: masterStatus.pendingUpdates,
      activeLocks: masterStatus.activeLocks,
      clones,
    };
  }

  return {
    historySync,
    setMasterRunningIdsProvider: fn => { getMasterRunningIds = typeof fn === 'function' ? fn : null; },
    recordEndpoint,
    getCloneEndpoint,
    getMasterEndpoint,
    syncConfigToClone,
    prepareForLaunch,
    onRegister,
    onHeartbeat,
    onHistoryCommit,
    onHistoryStatus,
    onHistorySync,
    acquireConversationLock,
    releaseConversationLock,
    finalizeCloneExit,
    syncHistory,
    getHistoryStatus,
    masterAppDir,
    cloneAppDir,
  };
}

module.exports = { createCloneHistoryBridge, parseLsAddress };
