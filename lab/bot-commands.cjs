'use strict';

// Formatting and deterministic slash-command handlers for Master Bot.
// Pure Node module: no Electron or CLI imports.

const DEFAULT_CONFIG = {
  connectionId: null,
  maxToolRounds: 6,
  autoNotifyEvents: true,
  quotaAlertThreshold: 0.1,
};

const SYSTEM_INSTRUCTION = [
  '你是 AGY Lab 主体窗口的主控 Bot，负责调度分身、统筹多任务与管理历史同步。',
  '原则：',
  '1. 用简洁中文或英文（跟随用户语言）回复，先给结论与下一步。',
  '2. 不要要求或输出任何账号密码、令牌或密钥。',
  '3. 派发任务前若涉及同一代码目录，优先使用 list_tasks 或通过 dispatch_task 检测冲突；冲突时可建议 useWorktree: true。',
  '并行请求按职责拆为多个 dispatch_task，项目并发修改用独立 worktree。用返回的 jobId 指定 dependsOn，验收通过才启动后续任务。不同工作树不会自动合并，集成测试须先整合成果。',
  '排队不等于执行。使用 job_report 汇总各任务结果、目录、测试证据、风险和待决事项，不能自行确认验收。check 仅填用户明确要求的验收命令。',
  '4. 账号额度紧张或任务卡住时，可建议 handoff_task 接力给其他分身。',
].join('\n');

function formatClonesReply(res) {
  const clones = res?.clones || [];
  if (!clones.length) return '当前还没有分身。可在「分身」面板新建并绑定 Google 账号。';
  return clones.map(c => {
    const state = c.running ? (c.connected ? '运行中' : '启动中') : '已停止';
    return `- ${c.name} (${c.id}) · ${state} · 账号：${c.leasedEmail || '未绑定'}`;
  }).join('\n');
}

function formatQuotaReply(res) {
  const lines = [];
  if (res?.google?.length) {
    lines.push('Google 账号：');
    for (const g of res.google) {
      const pct = g.remainingPercent == null ? '未知' : `${g.remainingPercent}%`;
      const flags = [g.current ? '主体当前' : '', g.leasedBy ? `${g.leasedBy.label}占用` : ''].filter(Boolean).join('，');
      lines.push(`- ${g.email}：剩余 ${pct}${flags ? `（${flags}）` : ''}`);
    }
  } else {
    lines.push('Google 账号：暂无额度缓存。');
  }
  if (res?.chatgpt?.length) {
    lines.push('ChatGPT 订阅：');
    for (const c of res.chatgpt) {
      const pct = c.remainingPercent == null ? '未知' : `${c.remainingPercent}%`;
      lines.push(`- ${c.email}：剩余 ${pct}${c.active ? '（当前）' : ''}`);
    }
  }
  return lines.join('\n');
}

function formatTasksReply(res) {
  const targets = res?.targets || [];
  if (!targets.length) return '当前没有已连接的分身或主体会话。';
  const lines = [];
  for (const t of targets) {
    lines.push(`【${t.name} (${t.cloneId})】`);
    if (t.error) { lines.push(`  无法读取：${t.error}`); continue; }
    if (!t.conversations.length) { lines.push('  暂无会话'); continue; }
    for (const c of t.conversations.slice(0, 8)) {
      const badge = c.runState === 'RUN_STATE_RUNNING' ? '运行中' : '空闲';
      lines.push(`  - [${badge}] ${c.title} (${c.id})`);
    }
  }
  return lines.join('\n');
}

function formatProjectsReply(res) {
  const projects = res?.projects || [];
  if (!projects.length) return '暂无已配置项目。';
  return projects.map(p => `- ${p.name} (${p.id})${p.path ? ` · ${p.path}` : ''}`).join('\n');
}

async function runSlashCommand(text, botTools, scope = 'desktop') {
  const [rawCmd, ...rest] = text.trim().split(/\s+/);
  const cmd = rawCmd.toLowerCase();
  const argText = rest.join(' ').trim();
  if (cmd === '/report') {
    const { jobs } = await botTools.execute('job_report', {}, { scope });
    return jobs.slice(-20).map(j => [j.title, j.id, j.status, j.reason, j.workspacePath, j.branch, j.result?.slice(-500)].filter(Boolean).join(' · ')).join('\n') || '暂无调度任务。';
  }
  if (['/pause', '/resume', '/retry', '/append', '/cancel'].includes(cmd)) {
    const [jobId, ...parts] = rest;
    const res = await botTools.execute('manage_task', { jobId, action: cmd.slice(1), text: parts.join(' ') }, { scope });
    return [res.title, res.status, res.reason].filter(Boolean).join(' · ');
  }
  if (cmd === '/help') {
    return '可用命令：/report（汇总与任务ID）、/pause /resume /retry /cancel <任务ID>、/append <任务ID> <指令>、/clones（或 /status）、/projects、/quota、/tasks、/sync、/dispatch <分身|auto> <任务>、/handoff <源分身> <会话ID> <目标分身> [说明]、/help。也可以直接用自然语言让 Bot 派活、查看进度或接力任务。';
  }
  if (cmd === '/clones' || cmd === '/status') {
    return formatClonesReply(await botTools.execute('list_clones', {}, { scope }));
  }
  if (cmd === '/projects') {
    return formatProjectsReply(await botTools.execute('list_projects', {}, { scope }));
  }
  if (cmd === '/quota') {
    return formatQuotaReply(await botTools.execute('get_quota_overview', {}, { scope }));
  }
  if (cmd === '/tasks') {
    return formatTasksReply(await botTools.execute('list_tasks', {}, { scope }));
  }
  if (cmd === '/sync') {
    const res = await botTools.execute('sync_history', argText ? { cloneId: argText } : {}, { scope });
    return `历史同步完成：归档 ${res?.committed?.length || 0} 条，分发更新 ${res?.updated?.length || 0} 条，清理 ${res?.removed?.length || 0} 条。`;
  }
  if (cmd === '/dispatch') {
    const [target = 'auto', ...promptParts] = rest;
    const prompt = promptParts.join(' ').trim();
    if (!prompt) return '用法：/dispatch <分身ID|auto> <任务内容>';
    const res = await botTools.execute('dispatch_task', { cloneId: target, prompt }, { scope });
    if (res?.ok === false) return `派发失败：${res.error || '未知错误'}`;
    if (res.queued) return `已排队 ${res.jobId} · ${res.reason}`;
    return `已派发到 ${res.cloneName || res.cloneId}（会话 ${res.conversationId}）：${res.title || ''}`;
  }
  if (cmd === '/handoff') {
    const [fromCloneId, conversationId, toCloneId, ...noteParts] = rest;
    if (!fromCloneId || !conversationId || !toCloneId) {
      return '用法：/handoff <源分身> <会话ID> <目标分身> [说明]';
    }
    const res = await botTools.execute('handoff_task', {
      fromCloneId, conversationId, toCloneId, note: noteParts.join(' ').trim(),
    }, { scope });
    if (res?.ok === false) return `接力失败：${res.error || '未知错误'}`;
    if (res.queued) return `接力已排队 · ${res.reason}`;
    return `已接力至 ${res.toCloneId}（新会话 ${res.newConversationId}）。`;
  }
  return `未知命令：${rawCmd}。输入 /help 查看可用命令。`;
}

module.exports = { DEFAULT_CONFIG, SYSTEM_INSTRUCTION, runSlashCommand };
