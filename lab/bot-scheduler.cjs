'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { writeJsonAtomic } = require('./clone-history-files.cjs');
const { folder, localPath, projectFolders } = require('./bot-native.cjs');

const ACTIVE = new Set(['starting', 'running', 'waiting', 'stalled', 'stopping', 'uncertain']);
const idle = s => s.status === 'CASCADE_RUN_STATUS_IDLE' || s.status === 1;

function createScheduler({ masterDir, manager, native, guard, quota, create, progress, enabled = () => true }) {
  const file = path.join(masterDir, 'bot-jobs.json');
  let jobs = [];
  let readError;
  try {
    if (fs.existsSync(file)) {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(data.jobs) || data.jobs.some(j => !j?.id || !Array.isArray(j.dependsOn))) throw new Error('无效任务记录');
      jobs = data.jobs;
    }
  } catch (error) {
    readError = new Error('任务文件读取失败，已保留原文件：' + error.message, { cause: error });
  }
  let chain = Promise.resolve();
  let polling;
  const save = () => writeJsonAtomic(file, { jobs });
  const find = id => jobs.find(j => j.id === id);
  function attachOperation(job, operationId) {
    if (typeof operationId !== 'string' || !operationId) return false;
    if (!job.operationId) { job.operationId = operationId; return true; }
    if (job.operationId === operationId) return false;
    const list = Array.isArray(job.operationIds) ? job.operationIds : [];
    if (list.includes(operationId)) return false;
    job.operationIds = [...list, operationId];
    return true;
  }
  function findByOperation(operationId) {
    if (typeof operationId !== 'string' || !operationId) return null;
    const job = jobs.find(item => item?.operationId === operationId || item?.operationIds?.includes(operationId));
    return job ? { ...response(job), id: job.id } : null;
  }
  function serial(fn) {
    const result = chain.then(() => {
      if (readError) throw readError;
      if (!enabled()) throw new Error('请先开启多窗口分身。');
      return fn();
    });
    chain = result.catch(() => {});
    return result;
  }

  function change(job, status, reason = '') {
    if (status === job.status && reason === job.reason) return;
    Object.assign(job, { status, reason, updated: Date.now() });
    save();
    if (!ACTIVE.has(status)) guard.unregisterTask(job.id);
  }

  function reserve(j) {
    guard.registerTask({ conversationId: j.id, workspacePath: j.workspacePath, holderId: j.cloneId, label: j.cloneName });
  }
  for (const job of jobs) {
    if (job.status === 'starting') change(job, 'uncertain', '上次派发中断，请先核对分身会话。');
    if (ACTIVE.has(job.status)) reserve(job);
  }

  async function inventory() {
    const state = await manager.getState();
    const { google } = await quota();
    const live = state.clones.filter(c => c.running && c.connected);
    if (manager.getMasterEndpoint?.()) live.push({ id: 'master' });
    return Promise.all(live.map(async c => {
      const remaining = google.find(g => g.email?.toLowerCase() === c.leasedEmail?.toLowerCase())?.remainingFraction;
      try {
        const summaries = await native.snapshot(c.id);
        return { ...c, remaining, summaries, busy: Object.values(summaries).some(s => !idle(s) || s.waitingSteps?.length) };
      } catch (error) { return { ...c, error: error.message }; }
    }));
  }

  async function choose(j, fleet) {
    const options = fleet.filter(c => c.id !== 'master' && !c.error && c.remaining !== 0 &&
      (!j.target || j.target === 'auto' || c.id === j.target) && c.id !== j.exclude &&
      !c.busy && !jobs.some(x => x !== j && ACTIVE.has(x.status) && x.cloneId === c.id));
    options.sort((a, b) => (b.remaining ?? 0.25) - (a.remaining ?? 0.25));
    for (const c of options) {
      try {
        const model = await native.selectModel(c.id, j.model, j.requiresImages);
        return { ...c, model };
      } catch (error) { if (options.at(-1) === c) return { unavailable: error.message }; }
    }
    return null;
  }

  async function launch(j, fleet) {
    const deps = j.dependsOn.map(find);
    const pending = deps.filter(d => d.status !== 'completed');
    if (pending.length) return change(j, 'queued', '等待验收 · ' + pending.map(d => d.title).join('、'));
    const target = await choose(j, fleet);
    if (target?.unavailable) return change(j, 'queued', target.unavailable);
    if (!target) {
      const err = fleet.find(c => c.error && (c.id === j.target || j.target === 'auto'));
      return change(j, 'queued', err?.error || '等待有额度且空闲的匹配分身和模型');
    }
    const binding = await prepareBinding(j, target, fleet);
    if (binding.conflict) {
      change(j, 'queued', '等待工作目录释放');
      return binding;
    }
    if (!enabled()) return;
    const context = deps.map(d => [d.title, d.workspacePath, d.result].filter(Boolean).join('\n')).join('\n');
    const prompt = [j.prompt, context && '前置任务结果（仅供参考）\n' + context,
      j.check && '完成后按项目权限运行验收命令：' + j.check].filter(Boolean).join('\n');
    Object.assign(j, binding, { cloneId: target.id, cloneName: target.name, selectedModel: target.model,
      started: Date.now(), account: target.leasedEmail, conversationId: null, stepStart: 0 });
    change(j, 'starting');
    reserve(j);
    try {
      const conv = await create(target.id, {
        projectId: j.projectId, environmentId: j.environmentId, model: target.model, title: j.title,
        tags: ['agy-lab-bot', j.id], prompt: [{ text: prompt }],
      });
      if (!conv?.id) throw new Error('未收到会话标识');
      j.conversationId = conv.id;
      change(j, 'running');
    } catch (error) {
      change(j, 'uncertain', error.message);
    }
  }

  async function prepareBinding(j, target, fleet) {
    let { projectId, workspacePath, environmentId } = j;
    if (projectId) {
      const project = await native.readProject(target.id, projectId);
      const dirs = projectFolders(project);
      if (dirs.length !== 1) throw new Error('请为并行调度选择单目录本机项目。');
      const actual = localPath(dirs[0]);
      if (workspacePath && localPath(workspacePath) !== actual) throw new Error('项目目录不匹配，已停止派发。');
      workspacePath = actual;
    }
    if (!workspacePath && j.useWorktree) throw new Error('独立工作区需要选择项目。');
    if (!workspacePath) return {};
    workspacePath = localPath(workspacePath);
    const occupied = fleet.some(c => c.error || Object.values(c.summaries).some(s =>
      (!idle(s) || s.waitingSteps?.length) && s.workspaces?.some(w =>
        [w.workspaceFolderAbsoluteUri, w.gitRootAbsoluteUri].some(uri => uri && path.resolve(folder(uri)) === workspacePath))));
    if (j.useWorktree && !j.worktreePath) {
      const wt = await guard.createWorktree({ repoDir: workspacePath, branchName: 'bot/' + j.id,
        worktreeRoot: path.join(masterDir, 'bot-worktrees') });
      workspacePath = j.worktreePath = wt.worktreePath;
      j.branch = wt.branchName;
      j.projectId = projectId = undefined;
      j.environmentId = environmentId = undefined;
      j.workspacePath = workspacePath;
      save();
    } else if (occupied || guard.checkConflict(workspacePath).conflict) return { conflict: true };
    if (!projectId) projectId = await native.bindFolder(target.id, workspacePath);
    return { workspacePath, projectId, environmentId };
  }

  async function attempt(job, fleet) {
    try { return await launch(job, fleet); }
    catch (error) { change(job, 'failed', error.message); }
  }

  function submit(args, meta = {}) {
    return serial(async () => {
      const operationId = typeof meta?.operationId === 'string' ? meta.operationId : null;
      const existingOperation = operationId ? findByOperation(operationId) : null;
      if (existingOperation) return existingOperation;
      const { prompt, cloneId = 'auto', projectId, workspacePath, model, useWorktree, title,
        dependsOn = [], check, requiresImages, autoHandoff } = args;
      if (!prompt?.trim() || prompt.length > 32000) throw new Error('任务描述须为 1–32000 字符。');
      if (!Array.isArray(dependsOn) || dependsOn.length > 12 || dependsOn.some(id => !find(id))) throw new Error('前置任务无效。');
      if (check && (typeof check !== 'string' || check.length > 500)) throw new Error('验收命令过长');
      if (cloneId !== 'auto' && !(await manager.getState()).clones.some(c => c.id === cloneId)) throw new Error('未找到分身。');
      if (workspacePath && typeof workspacePath !== 'string') throw new Error('无效工作区');
      if (title && typeof title !== 'string') throw new Error('无效任务标题');
      const same = jobs.find(j => ['queued', ...ACTIVE].includes(j.status) && j.prompt === prompt && j.target === cloneId &&
        j.source === (projectId || workspacePath) && j.model === model && j.check === check && !!j.useWorktree === !!useWorktree &&
        JSON.stringify(j.dependsOn) === JSON.stringify(dependsOn));
      if (same) {
        if (attachOperation(same, operationId)) save();
        return response(same);
      }
      if (jobs.length >= 200) {
        const i = jobs.findIndex(j => !dependsOn.includes(j.id) && ['completed', 'cancelled'].includes(j.status) && !jobs.some(x => x.dependsOn.includes(j.id)));
        if (i < 0) throw new Error('任务已达上限，请处理积压任务。');
        jobs.splice(i, 1);
      }
      const j = { id: randomUUID(), prompt, original: prompt, title: (title || prompt).slice(0, 80), target: cloneId,
        source: projectId || workspacePath, projectId, workspacePath, model, useWorktree, requiresImages, autoHandoff,
        check: check?.trim(), dependsOn, status: 'queued', updated: Date.now() };
      attachOperation(j, operationId);
      jobs.push(j);
      save();
      await attempt(j, await inventory());
      return response(j);
    });
  }

  function response(j) {
    return { ok: !['failed', 'uncertain'].includes(j.status), jobId: j.id, status: j.status, queued: j.status === 'queued',
      cloneId: j.cloneId, cloneName: j.cloneName, conversationId: j.conversationId, title: j.title,
      worktreePath: j.worktreePath, reason: j.reason, error: j.reason || undefined };
  }

  const lifecycle = require('./bot-job-actions.cjs').createActions({
    jobs, find, native, progress, change, reserve, save, inventory, attempt, response, enabled,
  });
  async function tick() {
    if (!jobs.some(j => ACTIVE.has(j.status) || j.status === 'queued')) return [];
    const fleet = await inventory();
    const events = [];
    for (const j of jobs.filter(j => ACTIVE.has(j.status))) {
      const before = j.status;
      try { await lifecycle.observe(j, fleet); }
      catch (error) { change(j, j.status, error.message); }
      if (before !== j.status) events.push({ type: 'task_' + j.status, jobId: j.id, title: j.title,
        conversationId: j.conversationId, cloneId: j.cloneId, cloneName: j.cloneName, reason: j.reason });
    }
    for (const j of jobs.filter(j => j.status === 'queued')) {
      if (!enabled()) break;
      await attempt(j, fleet);
      if (j.status !== 'queued') events.push({ type: 'task_' + j.status, jobId: j.id, title: j.title,
        conversationId: j.conversationId, cloneId: j.cloneId, cloneName: j.cloneName, reason: j.reason });
    }
    return events;
  }

  return {
    submit,
    findByOperation,
    list: () => jobs.map(({ prompt, original, account, operationId, operationIds, ...j }) => ({ ...j })),
    poll: () => (enabled() ? (polling ??= serial(tick).finally(() => { polling = null; })) : Promise.resolve([])),
    act: args => serial(() => lifecycle.act(args)),
    handoff: args => serial(() => lifecycle.handoff(args)),
    drain: () => chain,
  };
}

module.exports = { createScheduler };
