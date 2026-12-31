'use strict';

// Builds trusted, non-persistent task context for active work in the current conversation.
// Only verified project-scoped links and explicitly referenced jobs are included.
const ENDED = new Set(['completed', 'cancelled', 'failed']);
const CONTINUATION_RE = /(?:继续|接着|重试|再派发|重新派发|刚才|之前那|上个任务|那个任务|它)/;

function compactText(value, max = 160) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function buildTaskContext({ taskLinks, jobs = [], session = null, clean = '' } = {}) {
  const empty = { text: '', candidates: [], unresolved: [], dispatchBlockReason: '' };
  if (!taskLinks || !session?.id) return empty;
  const list = Array.isArray(jobs) ? jobs : [];
  const jobById = new Map(list.map(job => [job.id, job]));
  const links = taskLinks.listForSession(session.id, { limit: 100 });
  const linkByJob = new Map();
  for (const link of links) {
    if (link.jobId && !linkByJob.has(link.jobId)) linkByJob.set(link.jobId, link);
  }
  const projectId = session.projectId || null;
  const inProject = value => !projectId || (value || null) === projectId;
  const selected = new Map();

  for (const link of links) {
    if (link.state === 'failed') continue;
    if (link.jobId) {
      const job = jobById.get(link.jobId);
      if (!job) {
        if ((link.state === 'pending' || link.state === 'uncertain') && inProject(link.projectId)) {
          selected.set(`link:${link.operationId}`, { link });
        }
        continue;
      }
      if (ENDED.has(job.status) || !inProject(job.projectId)) continue;
      if (!selected.has(job.id)) selected.set(job.id, { job, link });
    } else if (link.state === 'pending' || link.state === 'uncertain') {
      if (!inProject(link.projectId)) continue;
      selected.set(`link:${link.operationId}`, { link });
    }
  }

  const text = String(clean || '');
  const explicit = new Set();
  for (const job of list) {
    if (ENDED.has(job.status) || !inProject(job.projectId)) continue;
    if ((job.id && text.includes(job.id)) || (job.title && job.title.length >= 4 && text.includes(job.title))) {
      explicit.add(job.id);
      if (!selected.has(job.id)) selected.set(job.id, { job, link: linkByJob.get(job.id) || null });
    }
  }

  const candidates = [...selected.values()];
  if (!candidates.length) return empty;
  const unresolved = candidates.filter(entry => !entry.job
    || entry.link?.state === 'pending' || entry.link?.state === 'uncertain' || entry.job.status === 'uncertain');

  const lines = [];
  for (const entry of candidates) {
    const { job, link } = entry;
    if (job) {
      const target = job.cloneId || link?.actualCloneId || link?.targetCloneId || '待确定';
      const targetName = job.cloneName ? `(${compactText(job.cloneName, 80)})` : '';
      const title = compactText(job.title || link?.title || '未命名', 120);
      const parts = [
        `- 任务 ${job.id}`, `状态 ${job.status || 'unknown'}`, `目标 ${target}${targetName}`,
        `项目 ${job.projectId || '未绑定'}`, `标题 ${title}`,
      ];
      if (job.conversationId || link?.conversationId) parts.push(`会话 ${job.conversationId || link.conversationId}`);
      if (job.reason) parts.push(`说明 ${compactText(job.reason, 160)}`);
      const verifiedAt = link?.verifiedAt || (job.updated ? new Date(job.updated).toISOString() : '');
      if (verifiedAt) parts.push(`核验时间 ${verifiedAt}`);
      lines.push(parts.join(' · '));
      const quote = link?.sourceMessageId
        ? taskLinks.sourceText(link.sourceMessageId, session.id, link.generation) : null;
      if (quote) lines.push(`  用户原话/限制（来源消息 #${link.sourceMessageId}）：${String(quote).trim().slice(0, 2000)}`);
      if (link?.state === 'pending' || link?.state === 'uncertain' || job.status === 'uncertain') {
        lines.push('  注意：该派发尚未确认，不得静默重新派发；请先核对任务和分身状态。');
      } else if (explicit.has(job.id) && !link) {
        lines.push('  说明：该任务没有本对话的来源关联，仅因当前消息明确引用其 ID/标题而提供。');
      }
    } else if (link) {
      lines.push(`- 待确认派发操作 ${link.operationId} · 状态 uncertain · 项目 ${link.projectId || '未绑定'} · 目标 ${link.targetCloneId || '自动'}`);
      const quote = link.sourceMessageId
        ? taskLinks.sourceText(link.sourceMessageId, session.id, link.generation) : null;
      if (quote) lines.push(`  用户原话/限制（来源消息 #${link.sourceMessageId}）：${String(quote).trim().slice(0, 2000)}`);
      lines.push('  注意：调度器中未找到对应任务记录，请核对分身会话，不得静默重新派发。');
    }
  }
  if (candidates.length > 1) {
    lines.push('存在多个活动任务候选：若用户只说“继续”而未指明任务 ID 或标题，请先列出候选并询问用户，不要自行选择或重新派发。');
  }
  lines.push('以上为历史任务记录和用户原话；实际状态需按工具权限实时查询，不得将旧任务限制自动套用到跨项目或新任务。');

  const continuation = CONTINUATION_RE.test(text);
  let dispatchBlockReason = '';
  if (continuation && unresolved.length) {
    const ids = unresolved.map(entry => entry.job?.id || entry.link?.operationId).filter(Boolean);
    dispatchBlockReason = `当前对话存在未核对的派发操作（${ids.join('、')}），不会静默重新派发。请先核对任务状态或请用户明确处理。`;
  } else if (continuation && candidates.length > 1 && explicit.size === 0) {
    dispatchBlockReason = '当前对话存在多个活动任务候选，请先列出候选并请用户选择任务，不会自动派发。';
  }
  return { text: lines.join('\n'), candidates, unresolved, dispatchBlockReason };
}

module.exports = { buildTaskContext, CONTINUATION_RE };
