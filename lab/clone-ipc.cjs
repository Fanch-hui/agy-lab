'use strict';

// Extraction of clone, history-sync, Master Bot, and remote IM channel IPC lifetimes.
// Keeps lab/main.cjs lean while giving Master and Clone modes clean handler registration.
function createCloneStack({
  cloneCtx,
  register,
  broadcastUiEvent,
  cloneManager = null,
  cloneRuntime = null,
  googleQuota = null,
  chatgptQuota = null,
  connections = null,
  electronApp,
  onMasterLogin = null,
  botChannelsFactory = null,
  initialFeatureEnabled = false,
  labAdmin = null,
} = {}) {
  if (cloneCtx?.isClone) {
    register('clone-self', () => cloneRuntime.getBadge());
    register('clone-open-master-login', () => cloneRuntime.openMasterLogin());
    register('clone-sync-history', () => cloneRuntime.syncHistoryNow());
    register('clone-history-status', () => cloneRuntime.getHistoryStatus());
    return { dispose: () => cloneRuntime?.dispose() };
  }

  const masterDir = electronApp.getPath('userData');
  const cloneEnv = require('./clone-env.cjs');
  const { writeCloneFeatureEnabled } = require('./clone-feature.cjs');
  const conversationClient = require('./clone-conversation-client.cjs');
  const { proxyFetch } = require('./proxy-transport.cjs');
  const { createWorkspaceGuard } = require('./workspace-guard.cjs');
  const { createBotTools } = require('./bot-tools.cjs');
  const { createBotEngine } = require('./bot-engine.cjs');
  const { createBotChannelManager } = require('./bot-channels.cjs');

  const featureSupported = cloneEnv.supportsCloneCredHome(__dirname);
  let featureEnabled = Boolean(initialFeatureEnabled && featureSupported);

  function validateSubscription(input) {
    const id = input?.preferredChatgptAccountId;
    if (id == null || id === '') return input;
    const account = require('./siwc-desktop.cjs').list().find(row => row.id === id);
    if (!account?.sharing || account.status !== 'connected') {
      throw new Error('该 ChatGPT 账号不可用，请在主体重新授权或选择其他账号。');
    }
    return input;
  }

  const botTools = createBotTools({
    masterDir,
    cloneManager,
    googleQuota,
    chatgptQuota,
    conversationClient,
    workspaceGuard: createWorkspaceGuard(),
    enabled: () => featureEnabled,
    focusClone: cloneId => cloneManager.focusClone(cloneId),
    labAdmin,
    validateSubscription,
    onClonesMutated: () => broadcastUiEvent('agy-lab:clones-changed'),
  });
  const botEngine = createBotEngine({
    masterDir,
    botTools,
    listConnections: () => (connections ? connections.describeConnections() : []),
    resolveConnection: (id, signal) => connections.resolveConnection(id, signal),
    generateFn: require('./provider.cjs').generate,
  });

  cloneManager.setMasterRunningIdsProvider(async () => {
    const ep = cloneManager.getMasterEndpoint();
    if (!ep) throw new Error('主体尚未连接，无法确认会话状态。');
    return conversationClient.runningIds(ep);
  });

  const { safeStorage } = require('electron');
  const encryption = {
    isAvailable: () => safeStorage.isEncryptionAvailable(),
    encrypt: text => safeStorage.encryptString(text),
    decrypt: bytes => safeStorage.decryptString(bytes),
  };
  const botChannels = (botChannelsFactory || createBotChannelManager)({
    masterDir,
    encryption,
    botEngine,
    fetchFn: proxyFetch,
  });

  botEngine.startMonitor(15_000);
  void botChannels.startEnabledChannels().catch(() => {});

  const offBotEvent = botEngine.onEvent(event => broadcastUiEvent('agy-lab:bot-event', event));
  const offChannels = botChannels.onChange?.((state) => broadcastUiEvent('agy-lab:bot-channels-changed', state)) || null;

  function featureState() {
    return { enabled: featureEnabled, supported: featureSupported };
  }

  function registerCloneOnly(name, handler) {
    register(name, (...args) => {
      if (!featureEnabled) throw new Error('请先启用多窗口分身。');
      return handler(...args);
    });
  }

  async function setFeatureEnabled(enabled) {
    const next = Boolean(enabled);
    if (next && !featureSupported) {
      throw new Error('当前语言服务构建尚不支持分身凭据隔离。');
    }
    if (next === featureEnabled) return featureState();
    if (next) {
      await cloneManager.start();
      writeCloneFeatureEnabled(masterDir, true);
      featureEnabled = true;
    } else {
      writeCloneFeatureEnabled(masterDir, false);
      featureEnabled = false;
      await botTools.scheduler.drain();
      await cloneManager.stopAllClones().catch(() => {});
    }
    const state = featureState();
    broadcastUiEvent('agy-lab:clone-feature-changed', state);
    return state;
  }

  register('clone-feature', () => featureState());
  register('set-clone-feature', setFeatureEnabled);
  register('clone-self', () => ({ isClone: false }));
  register('clone-state', () => (featureEnabled
    ? cloneManager.getState()
    : Promise.resolve({ supported: featureSupported, enabled: false, clones: [], accounts: [] })));
  registerCloneOnly('clone-create', input => cloneManager.createClone(validateSubscription(input)));
  registerCloneOnly('clone-update', (id, patch) => cloneManager.updateClone(id, validateSubscription(patch)));
  registerCloneOnly('clone-delete', id => cloneManager.deleteClone(id));
  registerCloneOnly('clone-launch', (id, googleEmail) => cloneManager.launchClone(id, googleEmail ? { googleEmail } : {}));
  registerCloneOnly('clone-stop', id => cloneManager.stopClone(id));
  registerCloneOnly('clone-switch-account', (id, email) => cloneManager.switchCloneAccount(id, email));
  registerCloneOnly('clone-focus', id => cloneManager.focusClone(id));
  registerCloneOnly('clone-open-master-login', async () => {
    onMasterLogin?.();
    return true;
  });
  registerCloneOnly('clone-sync-history', async cloneId => {
    const result = await cloneManager.syncHistory(cloneId ? { cloneId } : {});
    broadcastUiEvent('agy-lab:clone-history-changed');
    return result;
  });
  registerCloneOnly('clone-sync-config', cloneId => (cloneId
    ? cloneManager.syncConfigToClone(cloneId)
    : cloneManager.syncConfigToAllClones()));
  registerCloneOnly('clone-history-status', () => cloneManager.getHistoryStatus());
  register('clone-projects', () => botTools.execute('list_projects', {}, { scope: 'desktop' }));
  register('clone-quota-overview', () => botTools.execute('get_quota_overview', {}, { scope: 'desktop' }));
  register('clone-task-progress', args => botTools.execute('get_task_progress', args || {}, { scope: 'desktop' }));
  register('clone-tasks', opts => botTools.execute('list_tasks', opts || {}, { scope: 'desktop' }));
  registerCloneOnly('clone-dispatch-task', args => botTools.execute('dispatch_task', args || {}, { scope: 'desktop' }));
  registerCloneOnly('clone-job-action', args => botTools.scheduler.act(args));
  registerCloneOnly('clone-handoff-task', args => botTools.execute('handoff_task', args || {}, { scope: 'desktop' }));
  register('bot-state', () => botEngine.getState());
  register('bot-config', patch => botEngine.setConfig(patch || {}));
  register('bot-send', ({ text, contextHint, sessionId, requestId } = {}) => botEngine.sendMessage({
    text, channel: 'desktop', senderId: 'local', contextHint: contextHint || null,
    sessionId: sessionId === undefined ? null : sessionId,
    requestId: requestId || null,
  }));
  register('bot-abort', (...args) => botEngine.abort(args.length ? args[0] : undefined));
  register('bot-clear', sessionId => botEngine.clearHistory(sessionId === undefined ? null : sessionId));
  register('bot-new-session', input => {
    if (input && typeof input === 'object') return botEngine.createSession(input.title || '', input);
    return botEngine.createSession(input || '');
  });
  register('bot-switch-session', sessionId => botEngine.switchSession(sessionId));
  register('bot-delete-session', (sessionId, options) => botEngine.deleteSession(sessionId, options || {}));
  register('bot-dismiss-events', ids => botEngine.dismissEvents(ids || null));
  const structuredMemory = fn => input => {
    try {
      const result = fn(input || {});
      return result && typeof result === 'object' ? { ...result, ok: result.ok !== false } : { ok: true, result };
    } catch (error) {
      return {
        ok: false, code: error?.code || '', error: error?.message || String(error),
        current: error?.details?.current || null,
      };
    }
  };
  register('bot-memory-list', input => {
    try { return { ok: true, ...botEngine.memoryList(input || {}) }; }
    catch (error) { return { ok: false, code: error?.code || '', error: error?.message || String(error) }; }
  });
  register('bot-memory-prepare', structuredMemory(input => botEngine.memoryPrepare(input)));
  register('bot-memory-commit', structuredMemory(input => botEngine.memoryCommit(input)));
  register('bot-memory-forget', structuredMemory(input => botEngine.memoryForget(input)));
  register('bot-history-upgrade', () => botEngine.upgradeHistory());
  register('bot-history-page', (sessionId, beforeSeq, limit) =>
    botEngine.historyPage(sessionId, { beforeSeq, limit }));
  register('bot-history-search', input => botEngine.searchHistory(input || {}));
  register('bot-context-preview', input => botEngine.contextPreview(input || {}));
  register('bot-channels-state', () => ({ channels: botChannels.getState(), audit: botChannels.readAuditLog(20) }));
  register('bot-channel-save', (type, patch) => botChannels.saveChannel(type, patch || {}));
  register('bot-channel-toggle', (type, enabled) => botChannels.toggleChannel(type, enabled));
  register('bot-channel-test', type => botChannels.testChannel(type));
  register('bot-audit-log', (limit = 50) => botChannels.readAuditLog(limit));

  return {
    botEngine,
    botTools,
    botChannels,
    getFeatureState: featureState,
    setFeatureEnabled,
    async dispose() {
      featureEnabled = false;
      offBotEvent?.();
      offChannels?.();
      botEngine.stopMonitor();
      botEngine.close?.();
      await botChannels.dispose?.();
    },
  };
}

module.exports = { createCloneStack };
