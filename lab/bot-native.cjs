'use strict';

const { randomUUID } = require('node:crypto');
const { fileURLToPath, pathToFileURL } = require('node:url');
const path = require('node:path');
const fs = require('node:fs');

function folder(uri) {
  if (!uri) return '';
  return uri.startsWith('file:') ? fileURLToPath(uri) : uri;
}

function projectFolders(project) {
  const resources = project?.projectResources?.resources || [];
  const dirs = resources.map(r => folder(r.folderUri || r.gitFolder?.folderUri)).filter(Boolean);
  const legacy = project?.path || project?.rootPath || project?.workspacePath || project?.folderPath;
  return dirs.length || !legacy ? dirs : [folder(legacy)];
}

function localPath(value) {
  if (!path.isAbsolute(value) || !fs.statSync(value).isDirectory()) throw new Error('请选择本机项目目录。');
  return fs.realpathSync(value);
}

function createNativeTasks(client, resolveEndpoint) {
  async function rpc(id, method, body) {
    const ep = resolveEndpoint(id);
    if (!ep) throw new Error('分身尚未连接');
    return client.language(ep, method, body);
  }

  async function snapshot(id) {
    const res = await rpc(id, 'GetAllCascadeTrajectories', {});
    return res.trajectorySummaries || {};
  }

  async function selectModel(id, requested, images) {
    if (!requested && !images) return;
    const { clientModelConfigs = [] } = await rpc(id, 'GetCascadeModelConfigData', {});
    for (const item of clientModelConfigs) {
      if (item.disabled || (images && !item.supportsImages)) continue;
      const value = item.modelOrAlias?.model || item.modelOrAlias?.alias || item.modelId;
      if (value && (!requested || [value, item.label, item.modelId].includes(requested))) return item.modelId || value;
    }
    throw new Error('当前分身没有匹配的可用模型');
  }

  async function readProject(id, projectId) {
    const { project } = await rpc(id, 'ReadProject', { id: projectId });
    if (!project || project.id !== projectId) throw new Error('目标分身未找到该项目，请先同步。');
    return project;
  }

  async function bindFolder(id, dir) {
    const projectId = randomUUID();
    const project = {
      id: projectId, name: 'Bot · ' + path.basename(dir) + ' ' + projectId.slice(0, 6),
      projectResources: { resources: [{ folderUri: pathToFileURL(dir).href }] },
      isWorkspaceOnly: true,
    };
    await rpc(id, 'CreateProject', { project });
    const dirs = projectFolders(await readProject(id, projectId));
    if (dirs.length !== 1 || localPath(dirs[0]) !== localPath(dir)) throw new Error('工作区绑定核验失败，已停止派发。');
    return projectId;
  }

  async function stop(id, conversationId) {
    await rpc(id, 'CancelCascadeInvocation', { cascadeId: conversationId, killBackgroundTasks: true });
    const res = await rpc(id, 'WaitForConversationFullyIdle', {
      conversationId, inactivityTimeoutSeconds: 10, stabilizationDurationSeconds: 1,
    });
    if (res.timedOut) throw new Error('仍在停止，稍后刷新状态。');
    const result = await client.getConversation(resolveEndpoint(id), conversationId);
    if ((result.conversation || result).state?.runState !== 'RUN_STATE_IDLE') throw new Error('尚未确认原会话停止。');
  }

  async function send(id, conversationId, text) {
    await rpc(id, 'SendUserCascadeMessage', {
      cascadeId: conversationId, items: [{ text }], deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION',
    });
  }

  async function evidence(job, summary) {
    const count = summary.stepCount || 0;
    const offset = Math.max(job.stepStart || 0, summary.lastUserInputStepIndex || 0, count - 80);
    const { steps = [] } = await rpc(job.cloneId, 'GetCascadeTrajectorySteps', {
      cascadeId: job.conversationId, stepOffset: offset, trajectoryVerbosity: 'CLIENT_TRAJECTORY_VERBOSITY_PROD_UI',
    });
    const reply = steps.findLast(step => step.plannerResponse?.response)?.plannerResponse.response;
    const checks = steps.flatMap(step => {
      const command = step.runCommand;
      if (!command?.commandLine || command.userRejected || command.commandLine.trim() !== job.check) return [];
      if (job.workspacePath && (!command.cwd || localPath(folder(command.cwd)) !== job.workspacePath)) return [];
      return Number.isInteger(command.exitCode) ? [command.exitCode] : [];
    });
    return { result: String(reply || summary.summary || '').slice(-3000), exitCode: checks.at(-1) };
  }

  return { snapshot, selectModel, readProject, bindFolder, stop, send, evidence };
}

module.exports = { createNativeTasks, projectFolders, localPath, folder };
