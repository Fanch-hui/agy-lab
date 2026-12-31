'use strict';

// Trusted main-process validation for Bot session mode and scheduling hints.
// Renderer fields are only suggestions until verified against local projects, clones, and jobs.
const path = require('node:path');

const SESSION_MODES = new Set(['normal', 'project', 'projectOnly']);

function invalidHint(message, code = 'BOT_CONTEXT_HINT_INVALID') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizeSessionOptions(options = {}, { hasSqlite = false, listProjects = null } = {}) {
  const input = options && typeof options === 'object' ? options : {};
  if (input.temporary === true) return { temporary: true };
  const rawMode = input.mode;
  if (rawMode !== undefined && rawMode !== null && !SESSION_MODES.has(rawMode)) {
    throw new Error('无效的对话模式。');
  }
  const mode = rawMode || 'normal';
  if (mode === 'normal') return { mode: 'normal' };
  if (!hasSqlite) throw new Error('请先在 Bot 设置中升级本地历史库，再创建绑定项目的对话。');
  if (typeof input.projectId !== 'string' || !input.projectId.trim()) throw new Error('请先选择已核验的项目。');
  const projects = typeof listProjects === 'function' ? (listProjects()?.projects || []) : [];
  const match = projects.find(project => project.id === input.projectId.trim());
  if (!match) throw new Error('该项目不存在或不可用。');
  return { mode, projectId: match.id, projectName: match.name || match.id };
}

function buildContextHintPrefix(contextHint) {
  if (!contextHint || typeof contextHint !== 'object') return '';
  const parts = [];
  if (contextHint.targetCloneId) parts.push(`目标=${contextHint.targetCloneId}`);
  if (contextHint.projectId) parts.push(`项目=${contextHint.projectId}`);
  if (contextHint.workspacePath) parts.push(`路径=${contextHint.workspacePath}`);
  if (contextHint.useWorktree === true) parts.push('useWorktree=true');
  return parts.length ? `[调度偏好: ${parts.join(', ')}]` : '';
}

async function normalizeContextHint({
  rawHint = null, session = null, scope = 'desktop', temporary = false,
  listProjects = null, listClones = null, listJobs = null,
} = {}) {
  if (scope !== 'desktop' || temporary || !session) return null;
  const input = rawHint && typeof rawHint === 'object' && !Array.isArray(rawHint) ? rawHint : {};
  const hasHint = ['targetCloneId', 'projectId', 'workspacePath', 'check', 'autoHandoff', 'dependsOn']
    .some(key => input[key] !== undefined && input[key] !== null && input[key] !== ''
      && !(Array.isArray(input[key]) && !input[key].length))
    || input.useWorktree === true;
  if (!session.projectId && !hasHint) return null;
  const projects = typeof listProjects === 'function' ? (listProjects()?.projects || []) : [];

  let project = null;
  const boundProjectId = typeof session.projectId === 'string' && session.projectId ? session.projectId : '';
  if (boundProjectId) {
    project = projects.find(item => item.id === boundProjectId) || null;
    if (!project) throw invalidHint('当前对话绑定的项目不存在或不可用，请新建对话或重新选择项目。', 'BOT_PROJECT_UNAVAILABLE');
    if (input.projectId !== undefined && input.projectId !== null && input.projectId !== '' && input.projectId !== boundProjectId) {
      throw invalidHint('当前对话已绑定项目，不能指定其他项目。', 'BOT_PROJECT_MISMATCH');
    }
  } else if (input.projectId !== undefined && input.projectId !== null && input.projectId !== '') {
    if (typeof input.projectId !== 'string') throw invalidHint('项目标识格式无效。');
    const requested = input.projectId.trim();
    project = requested ? (projects.find(item => item.id === requested) || null) : null;
    if (requested && !project) throw invalidHint('调度提示中的项目不存在或不可用。', 'BOT_PROJECT_UNAVAILABLE');
  }

  const hint = {};
  if (project) hint.projectId = project.id;

  if (input.targetCloneId !== undefined && input.targetCloneId !== null && input.targetCloneId !== '') {
    if (typeof input.targetCloneId !== 'string') throw invalidHint('调度目标格式无效。');
    const targetId = input.targetCloneId.trim();
    if (targetId) {
      const clones = typeof listClones === 'function' ? await listClones() : [];
      const found = Array.isArray(clones) && clones.some(clone => clone?.id === targetId);
      if (!found) throw invalidHint('调度目标分身不存在或不可用。', 'BOT_TARGET_INVALID');
      hint.targetCloneId = targetId;
    }
  }

  if (input.workspacePath !== undefined && input.workspacePath !== null && input.workspacePath !== '') {
    if (typeof input.workspacePath !== 'string') throw invalidHint('工作目录格式无效。');
    const rawPath = input.workspacePath.trim();
    if (rawPath) {
      if (!project || typeof project.path !== 'string' || !project.path) {
        throw invalidHint('未指定已核验项目时不能设置工作目录。', 'BOT_PATH_INVALID');
      }
      if (path.resolve(rawPath) !== path.resolve(project.path)) {
        throw invalidHint('工作目录不属于已核验项目。', 'BOT_PATH_INVALID');
      }
      hint.workspacePath = project.path;
    }
  }

  if (typeof input.useWorktree === 'boolean') hint.useWorktree = input.useWorktree;

  if (input.check !== undefined && input.check !== null) {
    if (typeof input.check !== 'string' || input.check.length > 500) throw invalidHint('验收命令格式无效或过长。');
    const check = input.check.trim();
    if (check) hint.check = check;
  }

  if (typeof input.autoHandoff === 'boolean') hint.autoHandoff = input.autoHandoff;

  if (input.dependsOn !== undefined && input.dependsOn !== null) {
    if (!Array.isArray(input.dependsOn) || input.dependsOn.length > 12) throw invalidHint('前置任务无效。');
    const jobs = typeof listJobs === 'function' ? (listJobs() || []) : [];
    const known = new Set(jobs.map(job => job.id));
    const dependsOn = [];
    for (const value of input.dependsOn) {
      if (typeof value !== 'string' || !value || !known.has(value)) throw invalidHint('前置任务无效。');
      if (!dependsOn.includes(value)) dependsOn.push(value);
    }
    if (dependsOn.length) hint.dependsOn = dependsOn;
  }

  return Object.keys(hint).length ? hint : null;
}

module.exports = {
  SESSION_MODES, normalizeSessionOptions, normalizeContextHint, buildContextHintPrefix,
};
