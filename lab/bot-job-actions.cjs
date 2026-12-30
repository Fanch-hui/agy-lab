'use strict';

const { randomUUID } = require('node:crypto');
const ACTIVE = ['running', 'waiting', 'stalled', 'stopping'];
const IDLE = 'RUN_STATE_IDLE';

function createActions({ jobs, find, native, progress, change, reserve, save, inventory, attempt, response, enabled }) {
  async function observe(j, fleet) {
    const clone = fleet.find(c => c.id === j.cloneId);
    if (!clone || clone.error || (j.account && clone.leasedEmail !== j.account)) {
      return change(j, j.status, clone?.error || '等待原分身及账号重新连接');
    }
    if (!j.conversationId) {
      const matches = Object.entries(clone.summaries).filter(([, s]) => s.annotations?.tags?.includes(j.id));
      if (matches.length !== 1) return;
      j.conversationId = matches[0][0];
      save();
    }
    const s = clone.summaries[j.conversationId];
    if (!s) return change(j, j.status, '等待同步会话状态');
    if (j.status !== 'stopping' && s.waitingSteps?.length) return change(j, 'waiting', '请在分身中处理审批或输入请求');
    const idle = s.status === 'CASCADE_RUN_STATUS_IDLE' || s.status === 1;
    const modified = Date.parse(s.lastModifiedTime);
    if (!s.status || s.status === 'CASCADE_RUN_STATUS_UNSPECIFIED') return change(j, j.status, '等待有效的原生运行状态');
    if (!idle) {
      if (j.status === 'stopping') return;
      if (s.status === 'CASCADE_RUN_STATUS_CANCELING') return change(j, 'stopping');
      if (Date.now() - (modified || j.started) > 15 * 60000) return change(j, 'stalled', '超过 15 分钟未观察到更新');
      return change(j, 'running');
    }
    if (j.status === 'stopping') return change(j, j.stopAs || 'cancelled');
    if ((s.stepCount || 0) <= (j.stepStart || 0) && (j.stepStart || !s.latestExecutorTerminationReason)) {
      if (Date.now() - j.started > 90000) change(j, 'uncertain', '未观察到执行步骤，请检查会话');
      return;
    }
    const reason = s.latestExecutorTerminationReason;
    if (reason === 'EXECUTOR_TERMINATION_REASON_USER_CANCELED' || reason === 2) return change(j, 'cancelled');
    if (reason === 'EXECUTOR_TERMINATION_REASON_ERROR' || reason === 1) {
      change(j, 'failed', s.summary || '原生执行失败');
      if (j.autoHandoff && !j.transfers && clone.remaining === 0 && enabled()) {
        await handoff({ fromCloneId: j.cloneId, conversationId: j.conversationId, toCloneId: 'auto', note: '原账号额度耗尽' });
      }
      return;
    }
    let proof;
    try { proof = await native.evidence(j, s); }
    catch (error) {
      j.result = s.summary;
      return change(j, 'review', '无法读取验收证据：' + error.message);
    }
    Object.assign(j, proof);
    if (Number.isInteger(proof.exitCode) && proof.exitCode !== 0) return change(j, 'failed', '验收命令退出码 ' + proof.exitCode);
    if (j.check && proof.exitCode === 0 && reason === 'EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL') {
      return change(j, 'completed', '验收命令通过');
    }
    change(j, 'review', j.check ? '缺少本轮通过证据，请人工验收' : '执行已结束，请确认结果');
  }

  async function stop(j, outcome) {
    if (!j.conversationId) throw new Error('请先核对分身会话。');
    j.stopAs = outcome;
    change(j, 'stopping', '等待原生服务确认停止');
    try {
      await native.stop(j.cloneId, j.conversationId);
      change(j, outcome);
    } catch (error) {
      change(j, 'stopping', error.message);
      throw error;
    }
  }

  async function handoff({ fromCloneId, conversationId, toCloneId, note = '' }) {
    const fleet = await inventory();
    if (!toCloneId || fromCloneId === toCloneId || toCloneId === 'master' ||
        (toCloneId !== 'auto' && !fleet.some(c => c.id === toCloneId && !c.error))) throw new Error('请选择其他已连接分身。');
    let j = jobs.find(x => x.cloneId === fromCloneId && x.conversationId === conversationId);
    let p = await progress({ cloneId: fromCloneId, conversationId });
    if (!p.ok) throw new Error(p.error);
    if (j && ['completed', 'queued'].includes(j.status)) throw new Error('已验收或已排队的任务不能再次接力。');
    if (!['RUN_STATE_RUNNING', 'RUN_STATE_CANCELLING', IDLE].includes(p.runState)) throw new Error('原会话状态未知。');
    if (p.runState !== IDLE) {
      if (j) await stop(j, 'paused');
      else await native.stop(fromCloneId, conversationId);
      p = await progress({ cloneId: fromCloneId, conversationId });
      if (!p.ok || p.runState !== IDLE) throw new Error('原任务尚未停止。');
    }
    if (!j) {
      if (jobs.length >= 200) throw new Error('任务数量已达上限。');
      j = { id: randomUUID(), title: p.title || conversationId, original: p.summary || p.title, dependsOn: [],
        projectId: p.projectId, environmentId: p.environmentId, cloneId: fromCloneId, conversationId };
      jobs.push(j);
    }
    if (!j.workspacePath && j.projectId) {
      const source = await native.readProject(fromCloneId, j.projectId);
      const dirs = require('./bot-native.cjs').projectFolders(source);
      if (dirs.length === 1) j.workspacePath = dirs[0];
    }
    const tail = p.transcriptTail.map(item => '[' + item.role + '] ' + item.text).join('\n').slice(-14000);
    j.prompt = ['接续原任务：' + j.original, '原会话：' + conversationId, p.summary, tail, note].filter(Boolean).join('\n');
    j.transfers = (j.transfers || 0) + 1;
    j.previous = { cloneId: fromCloneId, conversationId };
    j.target = toCloneId;
    j.exclude = fromCloneId;
    if (j.workspacePath) {
      delete j.projectId;
      delete j.environmentId;
    }
    j.conversationId = null;
    j.cloneId = null;
    j.cloneName = null;
    delete j.stopAs;
    change(j, 'queued', '等待接力');
    await attempt(j, fleet);
    return { ...response(j), toCloneId: j.cloneId || toCloneId, newConversationId: j.conversationId };
  }

  async function act({ jobId, action, text = '' }) {
    const j = find(jobId);
    if (!j) throw new Error('未找到任务。');
    const active = ACTIVE.includes(j.status);
    if (action === 'accept' && j.status === 'review') change(j, 'completed', '人工验收通过');
    else if (action === 'cancel' && j.status !== 'completed') {
      if (active || (j.status === 'uncertain' && j.conversationId)) await stop(j, 'cancelled');
      else if (j.status === 'uncertain') throw new Error('请先在分身中确认原任务已停止。');
      else change(j, 'cancelled');
    } else if (action === 'pause' && (active || j.status === 'queued')) {
      if (active) await stop(j, 'paused');
      else change(j, 'paused');
    } else if (action === 'append' && text.trim() && active && j.status !== 'stopping') {
      await native.send(j.cloneId, j.conversationId, text.trim());
    } else if (action === 'resolve' && j.status === 'uncertain' && !j.conversationId) {
      change(j, 'cancelled', '已手动核实原任务停止');
    } else if (['resume', 'retry', 'append'].includes(action) && ['paused', 'failed', 'review', 'cancelled'].includes(j.status)) {
      const fleet = await inventory();
      if (action === 'append' && !text.trim()) throw new Error('请输入补充指令。');
      if (!j.conversationId) {
        if (text.trim()) j.prompt += '\n' + text.trim();
        change(j, 'queued');
        await attempt(j, fleet);
      } else {
        const clone = fleet.find(c => c.id === j.cloneId);
        const s = clone?.summaries?.[j.conversationId];
        if (!s || clone.busy || (j.account && clone.leasedEmail !== j.account)) throw new Error('请先连接原分身及账号，并等待其空闲。');
        if (jobs.some(x => x !== j && ACTIVE.includes(x.status) && (x.cloneId === j.cloneId ||
          (j.workspacePath && x.workspacePath === j.workspacePath)))) throw new Error('分身或工作区正忙。');
        j.stepStart = s.stepCount || 0;
        j.started = Date.now();
        delete j.exitCode;
        delete j.result;
        delete j.stopAs;
        change(j, 'starting');
        reserve(j);
        try {
          await native.send(j.cloneId, j.conversationId, text.trim() || '请从上次进度继续，先检查已有成果，避免重复操作。');
          change(j, 'running');
        } catch (error) {
          change(j, 'uncertain', error.message);
        }
      }
    } else throw new Error('当前任务状态不支持此操作。');
    return response(j);
  }

  return { observe, act, handoff };
}

module.exports = { createActions };
