'use strict';

// Unified tool executor for Master Bot: clone lifecycle, quota selection, task dispatch,
// workspace conflict/worktree isolation, progress inspection, and task handoff.
// Pure Node module: no Electron or CLI imports.
const fs = require('node:fs');
const path = require('node:path');
const convClient = require('./clone-conversation-client.cjs');
const { createWorkspaceGuard } = require('./workspace-guard.cjs');
const {
  REMOTE_ALLOWED_TOOLS,
  CLONE_ONLY_TOOLS,
  TOOL_DECLARATIONS,
  minRemainingFraction,
  chatgptRemainingFraction,
} = require('./bot-tool-schemas.cjs');

function createBotTools({
  masterDir,
  cloneManager,
  googleQuota = null,
  chatgptQuota = null,
  conversationClient = convClient,
  workspaceGuard = createWorkspaceGuard(),
  focusClone = null,
  labAdmin = null,
  validateSubscription = input => input,
  onClonesMutated = null,
  enabled,
} = {}) {
  function requireLabAdmin(method) {
    const fn = labAdmin?.[method];
    if (typeof fn !== 'function') throw new Error('当前环境不支持此 AGY Lab 管理操作。');
    return fn;
  }
  const clonesActive = () => !enabled || Boolean(enabled());

  function getDeclarations(scope = 'desktop') {
    return TOOL_DECLARATIONS.filter(item => {
      if (!clonesActive() && CLONE_ONLY_TOOLS.has(item.name)) return false;
      if (scope === 'remote' && !REMOTE_ALLOWED_TOOLS.has(item.name)) return false;
      return true;
    });
  }

  function resolveEndpoint(cloneId) {
    if (!cloneId || cloneId === 'master') return cloneManager.getMasterEndpoint?.() || null;
    return cloneManager.getCloneEndpoint?.(cloneId) || null;
  }

  function appDirOf(cloneId) {
    if (!masterDir) return null;
    return cloneId === 'master'
      ? path.join(masterDir, 'gemini', 'agy-lab')
      : path.join(masterDir, 'clones', cloneId, 'gemini', 'agy-lab');
  }

  async function getQuotaOverview() {
    let googleAccounts = [];
    try {
      const gSnap = await googleQuota?.getSnapshot?.();
      googleAccounts = (gSnap?.accounts || []).map(acct => {
        const remainingFraction = minRemainingFraction(acct);
        return {
          email: acct.email,
          current: Boolean(acct.current),
          leasedBy: acct.leasedBy || null,
          remainingFraction,
          remainingPercent: remainingFraction === null ? null : Math.round(remainingFraction * 100),
        };
      });
    } catch { /* unavailable */ }
    let chatgptAccounts = [];
    try {
      const cSnap = await chatgptQuota?.getSnapshot?.({ force: false });
      chatgptAccounts = (cSnap?.accounts || []).map(acct => {
        const remainingFraction = chatgptRemainingFraction(acct);
        return {
          id: acct.id,
          email: acct.email || acct.planType || acct.id,
          active: Boolean(acct.active),
          remainingFraction,
          remainingPercent: remainingFraction === null ? null : Math.round(remainingFraction * 100),
        };
      });
    } catch { /* unavailable */ }
    return { google: googleAccounts, chatgpt: chatgptAccounts };
  }

  async function listTasks({ cloneId = null, includeArchived = false } = {}) {
    const targets = [];
    if (!clonesActive()) {
      if ((!cloneId || cloneId === 'master') && cloneManager?.getMasterEndpoint?.()) {
        targets.push({ cloneId: 'master', name: '主体' });
      }
    } else {
      const state = await cloneManager.getState();
      if (cloneId) {
        const clone = state.clones.find(c => c.id === cloneId);
        targets.push({ cloneId, name: clone?.name || cloneId });
      } else {
        for (const clone of state.clones) {
          if (clone.running && clone.connected) targets.push({ cloneId: clone.id, name: clone.name });
        }
        if (cloneManager.getMasterEndpoint?.()) targets.push({ cloneId: 'master', name: '主体' });
      }
    }
    const results = [];
    for (const target of targets) {
      const endpoint = resolveEndpoint(target.cloneId);
      if (!endpoint) continue;
      try {
        const res = await conversationClient.listConversations(endpoint, {
          pageSize: 20,
          includeArchived: Boolean(includeArchived),
        });
        const conversations = (res?.conversations || []).map(conv => ({
          id: conv.id,
          title: conv.annotations?.title || conv.state?.summary || '未命名会话',
          summary: conv.state?.summary || '',
          runState: conv.state?.runState || 'UNKNOWN',
          updateTime: conv.state?.updateTime || '',
        }));
        results.push({ cloneId: target.cloneId, name: target.name, conversations });
      } catch (error) {
        results.push({ cloneId: target.cloneId, name: target.name, error: error.message, conversations: [] });
      }
    }
    return { targets: results, jobs: clonesActive() ? scheduler.list() : [] };
  }

  const { createNativeTasks, projectFolders } = require('./bot-native.cjs');
  const scheduler = require('./bot-scheduler.cjs').createScheduler({
    masterDir, manager: cloneManager, guard: workspaceGuard, enabled,
    native: createNativeTasks(conversationClient, resolveEndpoint),
    quota: getQuotaOverview, progress: getTaskProgress,
    create: (id, options) => conversationClient.createConversation(resolveEndpoint(id), options),
  });
  const dispatchTask = scheduler.submit;
  const handoffTask = scheduler.handoff;

  async function getTaskProgress({ cloneId, conversationId } = {}) {
    const endpoint = resolveEndpoint(cloneId);
    if (!endpoint) return { ok: false, error: `分身 ${cloneId} 未连接语言服务。` };
    const res = await conversationClient.getConversation(endpoint, conversationId);
    const conv = res?.conversation || res;
    const appDir = appDirOf(cloneId);
    const transcriptTail = appDir ? conversationClient.readTranscriptTail(appDir, conversationId, 12) : [];
    return {
      ok: true,
      cloneId,
      conversationId,
      projectId: conv.metadata?.projectId, environmentId: conv.metadata?.environmentId,
      title: conv?.annotations?.title || conv?.state?.summary || '',
      summary: conv?.state?.summary || '',
      runState: conv?.state?.runState || 'UNKNOWN',
      updateTime: conv?.state?.updateTime || '',
      transcriptTail,
    };
  }

  function listProjects() {
    if (!masterDir) return { projects: [] };
    const projectsDir = path.join(masterDir, 'gemini', 'config', 'projects');
    let entries = [];
    try {
      entries = fs.readdirSync(projectsDir).filter(name => name.endsWith('.json')).slice(0, 100);
    } catch {
      return { projects: [] };
    }
    const projects = [];
    for (const name of entries) {
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(projectsDir, name), 'utf8'));
        const id = String(parsed?.id || name.replace(/\.json$/i, ''));
        const projectName = String(parsed?.name || parsed?.displayName || id);
        const projectPath = projectFolders(parsed)[0] || '';
        projects.push({ id, name: projectName, ...(projectPath ? { path: projectPath } : {}) });
      } catch { /* skip malformed */ }
    }
    projects.sort((a, b) => a.name.localeCompare(b.name));
    return { projects };
  }

  async function listCloneTargets() {
    if (!clonesActive() || !cloneManager) return [];
    const state = await cloneManager.getState();
    return (state?.clones || []).map(clone => ({ id: clone.id, name: clone.name }));
  }

  const handlers = {
    list_clones: async () => {
      const state = await cloneManager.getState();
      return {
        supported: state.supported,
        clones: state.clones.map(c => ({
          id: c.id, name: c.name, running: c.running, connected: c.connected,
          leasedEmail: c.leasedEmail || c.preferredGoogleEmail || null,
        })),
      };
    },
    list_projects: async () => listProjects(),
    get_quota_overview: getQuotaOverview,
    launch_clone: async ({ cloneId, googleEmail }) => cloneManager.launchClone(cloneId, googleEmail ? { googleEmail } : {}),
    stop_clone: async ({ cloneId }) => cloneManager.stopClone(cloneId),
    switch_clone_account: async ({ cloneId, googleEmail }) => cloneManager.switchCloneAccount(cloneId, googleEmail),
    focus_clone: async ({ cloneId }) => {
      if (typeof focusClone === 'function') return focusClone(cloneId);
      return { ok: false, error: '当前环境不支持聚焦分身窗口。' };
    },
    dispatch_task: dispatchTask,
    manage_task: args => {
      if (!['pause', 'resume', 'cancel', 'retry', 'append'].includes(args.action)) throw new Error('该操作需要在桌面确认。');
      return scheduler.act(args);
    },
    job_report: () => ({ jobs: scheduler.list().map(({ id, title, status, reason, result, workspacePath, branch, dependsOn, exitCode }) =>
      ({ id, title, status, reason, result, workspacePath, branch, dependsOn, exitCode })) }),
    list_tasks: listTasks,
    get_task_progress: getTaskProgress,
    handoff_task: handoffTask,
    sync_history: async ({ cloneId } = {}) => cloneManager.syncHistory(cloneId ? { cloneId } : {}),
    create_clone: async ({ name, googleEmail, chatgptAccountId } = {}) => {
      const trimmed = typeof name === 'string' ? name.trim() : '';
      if (!trimmed) throw new Error('分身名称不能为空。');
      const input = validateSubscription({
        name: trimmed,
        ...(googleEmail ? { preferredGoogleEmail: String(googleEmail).trim() } : {}),
        preferredChatgptAccountId: chatgptAccountId || null,
      });
      const created = await cloneManager.createClone(input);
      onClonesMutated?.();
      return created;
    },
    update_clone: async ({ cloneId, name, googleEmail, chatgptAccountId } = {}) => {
      if (!cloneId) throw new Error('缺少分身 ID。');
      const patch = {};
      if (typeof name === 'string' && name.trim()) patch.name = name.trim();
      if (typeof googleEmail === 'string') patch.preferredGoogleEmail = googleEmail.trim() || undefined;
      if (chatgptAccountId !== undefined) patch.preferredChatgptAccountId = chatgptAccountId || null;
      if (!Object.keys(patch).length) throw new Error('未指定要修改的分身字段。');
      const updated = await cloneManager.updateClone(cloneId, validateSubscription(patch));
      onClonesMutated?.();
      return updated;
    },
    delete_clone: async ({ cloneId } = {}) => {
      if (!cloneId) throw new Error('缺少分身 ID。');
      await cloneManager.deleteClone(cloneId);
      onClonesMutated?.();
      return { ok: true, cloneId };
    },
    sync_clone_config: async ({ cloneId } = {}) => {
      const result = cloneId
        ? await cloneManager.syncConfigToClone?.(cloneId)
        : await cloneManager.syncConfigToAllClones?.();
      return { ok: true, scope: cloneId || 'all', result };
    },
    get_lab_settings: async () => requireLabAdmin('getSettings')(),
    update_lab_settings: async args => requireLabAdmin('updateSettings')(args),
    list_models: async () => requireLabAdmin('listModels')(),
    configure_model: async args => requireLabAdmin('configureModel')(args),
    switch_master_account: async args => requireLabAdmin('switchMasterAccount')(args),
    get_powertools_settings: async () => requireLabAdmin('getPowertoolsSettings')(),
    update_powertools_settings: async ({ settings } = {}) => requireLabAdmin('updatePowertoolsSettings')(settings),
    get_recent_errors: async (args = {}) => requireLabAdmin('getRecentErrors')(args),
    run_lab_action: async (args = {}) => requireLabAdmin('runLabAction')(args),
  };

  async function execute(name, args = {}, { scope = 'desktop', operationId = null } = {}) {
    if (CLONE_ONLY_TOOLS.has(name) && !clonesActive()) {
      throw new Error('多窗口分身已关闭，请先在设置中开启分身功能。');
    }
    if (scope === 'remote' && !REMOTE_ALLOWED_TOOLS.has(name)) {
      throw new Error(`远程通道不允许调用工具：${name}`);
    }
    const handler = Object.hasOwn(handlers, name) && handlers[name];
    if (!handler) throw new Error(`未知工具：${name}`);
    if (name === 'dispatch_task') {
      return scheduler.submit(args || {}, { operationId: typeof operationId === 'string' ? operationId : null });
    }
    return handler(args || {});
  }

  return {
    getDeclarations, execute, getQuotaOverview, listTasks, listProjects, listCloneTargets,
    dispatchTask, getTaskProgress, handoffTask, workspaceGuard, scheduler,
  };
}

module.exports = {
  createBotTools,
  TOOL_DECLARATIONS,
  REMOTE_ALLOWED_TOOLS,
  CLONE_ONLY_TOOLS,
  minRemainingFraction,
};
