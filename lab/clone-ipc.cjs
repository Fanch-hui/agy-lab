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

  if (featureEnabled) {
    botEngine.startMonitor(15_000);
    void botChannels.startEnabledChannels().catch(() => {});
  }

  const offBotEvent = botEngine.onEvent(event => broadcastUiEvent('agy-lab:bot-event', event));
  const offChannels = botChannels.onChange?.((state) => broadcastUiEvent('agy-lab:bot-channels-changed', state)) || null;

  function featureState() {
    return { enabled: featureEnabled, supported: featureSupported };
  }

  register('clone-feature', () => featureState());
  register('set-clone-feature', async enabled => {
    const next = Boolean(enabled);
    if (next && !featureSupported) {
      throw new Error('当前语言服务构建尚不支持分身凭据隔离。');
    }
    if (next === featureEnabled) return featureState();
    if (next) {
      await cloneManager.start();
      writeCloneFeatureEnabled(masterDir, true);
      featureEnabled = true;
      botEngine.startMonitor(15_000);
      void botChannels.startEnabledChannels().catch(() => {});
    } else {
      writeCloneFeatureEnabled(masterDir, false);
      featureEnabled = false;
      botEngine.stopMonitor();
      await botTools.scheduler.drain();
      await botChannels.stopAll?.().catch(() => {});
      await cloneManager.stopAllClones().catch(() => {});
    }
    featureEnabled = next;
    const state = featureState();
    broadcastUiEvent('agy-lab:clone-feature-changed', state);
    return state;
  });
  const registerCommand = register;
  register = (name, handler) => registerCommand(name, (...args) => {
    if (!featureEnabled && name !== 'clone-self') throw new Error('请先启用分身与 Bot。');
    return handler(...args);
  });
  register('clone-self', () => ({ isClone: false }));
  register('clone-state', () => cloneManager.getState());
  register('clone-create', input => cloneManager.createClone(validateSubscription(input)));
  register('clone-update', (id, patch) => cloneManager.updateClone(id, validateSubscription(patch)));
  register('clone-delete', id => cloneManager.deleteClone(id));
  register('clone-launch', (id, googleEmail) => cloneManager.launchClone(id, googleEmail ? { googleEmail } : {}));
  register('clone-stop', id => cloneManager.stopClone(id));
  register('clone-switch-account', (id, email) => cloneManager.switchCloneAccount(id, email));
  register('clone-focus', id => cloneManager.focusClone(id));
  register('clone-open-master-login', async () => {
    onMasterLogin?.();
    return true;
  });
  register('clone-sync-history', async cloneId => {
    const result = await cloneManager.syncHistory(cloneId ? { cloneId } : {});
    broadcastUiEvent('agy-lab:clone-history-changed');
    return result;
  });
  register('clone-sync-config', cloneId => (cloneId
    ? cloneManager.syncConfigToClone(cloneId)
    : cloneManager.syncConfigToAllClones()));
  register('clone-history-status', () => cloneManager.getHistoryStatus());
  register('clone-projects', () => botTools.execute('list_projects', {}, { scope: 'desktop' }));
  register('clone-quota-overview', () => botTools.execute('get_quota_overview', {}, { scope: 'desktop' }));
  register('clone-task-progress', args => botTools.execute('get_task_progress', args || {}, { scope: 'desktop' }));
  register('clone-tasks', opts => botTools.execute('list_tasks', opts || {}, { scope: 'desktop' }));
  register('clone-dispatch-task', args => botTools.execute('dispatch_task', args || {}, { scope: 'desktop' }));
  register('clone-job-action', args => botTools.scheduler.act(args));
  register('clone-handoff-task', args => botTools.execute('handoff_task', args || {}, { scope: 'desktop' }));
  register('bot-state', () => botEngine.getState());
  register('bot-config', patch => botEngine.setConfig(patch || {}));
  register('bot-send', ({ text, contextHint } = {}) => botEngine.sendMessage({
    text, channel: 'desktop', senderId: 'local', contextHint: contextHint || null,
  }));
  register('bot-clear', () => botEngine.clearHistory());
  register('bot-channels-state', () => ({ channels: botChannels.getState(), audit: botChannels.readAuditLog(20) }));
  register('bot-channel-save', (type, patch) => botChannels.saveChannel(type, patch || {}));
  register('bot-channel-toggle', (type, enabled) => botChannels.toggleChannel(type, enabled));
  register('bot-channel-test', type => botChannels.testChannel(type));
  register('bot-audit-log', (limit = 50) => botChannels.readAuditLog(limit));

  return {
    botEngine,
    botTools,
    botChannels,
    async dispose() {
      featureEnabled = false;
      offBotEvent?.();
      offChannels?.();
      botEngine.stopMonitor();
      await botChannels.dispose?.();
    },
  };
}

module.exports = { createCloneStack };
