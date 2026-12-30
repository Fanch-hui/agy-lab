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
  '你是 AGY Bot（AGY Lab 主体助手），负责管理 AGY Lab 设置、模型与账号，并在开启多窗口分身时协助调度分身与多任务。',
  '原则：',
  '1. 用简洁中文或英文（跟随用户语言）回复，先给结论与下一步。',
  '2. 不要要求或输出任何账号密码、令牌或密钥。',
  '3. 派发任务前若涉及同一代码目录，优先使用 list_tasks 或通过 dispatch_task 检测冲突；冲突时可建议 useWorktree: true。',
  '并行请求按职责拆为多个 dispatch_task，项目并发修改用独立 worktree。用返回的 jobId 指定 dependsOn，验收通过才启动后续任务。不同工作树不会自动合并，集成测试须先整合成果。',
  '排队不等于执行。使用 job_report 汇总各任务结果、目录、测试证据、风险和待决事项，不能自行确认验收。check 仅填用户明确要求的验收命令。',
  '4. 账号额度紧张或任务卡住时，可建议 handoff_task 接力给其他分身。',
  '5. 管理 AGY Lab 与 Powertools 能力：可用 get_lab_settings / update_lab_settings 读写全局设置（历史同步、MCP 同步、代理、空闲超时、编排复核间隔、子代理模型限制、Codex 额度桥接、clonesEnabled 多窗口分身总开关），用 get_powertools_settings / update_powertools_settings 查询并实时开关 Powertools 界面与增强功能（如 sidebarRunningGroup、composerWorkingBeam、userBubbleTint、compact、autoExpandThinking、autoCollapseMcpTools、responseBranch、messageEdit、officePreview、overviewQuota；不确定键名时先调用 get_powertools_settings 查看当前值），用 list_models / configure_model 查看、修改或测试模型连接，用 create_clone / update_clone / delete_clone / sync_clone_config 管理分身与配置同步，用 switch_master_account 切换主体 Google/ChatGPT 账号，用 get_recent_errors 查看最近脱敏错误记录，用 run_lab_action 执行安全运维动作（check_updates、refresh_proxy、open_config_dir、export_errors，仅桌面可用）。修改历史同步或 MCP 同步模式、模型上下文/推理档位/仅编排显示后，提醒用户需重启生效；空闲超时、代理、接口格式、clonesEnabled 与 Powertools 设置在实时生效。若 switch_master_account 返回 needsConfirmation: true，先向用户说明当前会话上下文偏高，询问是先 /compact 还是确认直接切号（force: true）。',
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

function formatSettingsReply(res) {
  const lines = [];
  if (res?.clonesFeature) {
    lines.push(`- 多窗口分身：${res.clonesFeature.enabled ? '开启' : '关闭'}`);
  }
  if (res?.powertools) {
    lines.push(`- Powertools：${res.powertools.enabled ? '开启' : (res.powertools.available ? '关闭' : '未启用')}`);
  }
  if (res?.historyMode) {
    lines.push(`- 历史同步：${res.historyMode.mode || res.historyMode}（当前：${res.historyMode.active || '未知'}）`);
  }
  if (res?.mcpSyncMode) {
    lines.push(`- MCP 同步：${res.mcpSyncMode.mode || res.mcpSyncMode}`);
  }
  if (res?.proxy) {
    lines.push(`- 网络代理：${res.proxy.mode || 'system'}${res.proxy.activeSummary ? `（${res.proxy.activeSummary}）` : ''}`);
  }
  if (res?.modelIdle) {
    lines.push(`- 空闲超时：${res.modelIdle.minutes ?? res.modelIdle} 分钟`);
  }
  if (res?.orchestratorReview) {
    lines.push(`- 编排复核间隔：${res.orchestratorReview.interval ?? res.orchestratorReview} 秒`);
  }
  if (res?.subagentModels?.policy) {
    const p = res.subagentModels.policy;
    lines.push(`- 子代理模型限制：${p.enabled ? `启用（允许跟随主代理：${p.allowInherit ? '是' : '否'}，已选 ${p.models?.length || 0} 个）` : '关闭'}`);
  }
  if (typeof res?.codexQuotaBridge === 'boolean') {
    lines.push(`- Codex 额度桥接：${res.codexQuotaBridge ? '开启' : '关闭'}`);
  }
  if (res?.googleAccounts?.accounts?.length) {
    const cur = res.googleAccounts.accounts.find(a => a.current)?.email || res.googleAccounts.current || '未登录';
    lines.push(`- Google 账号：当前 ${cur}（共 ${res.googleAccounts.accounts.length} 个）`);
  }
  if (res?.chatgptAccounts?.length) {
    const cur = res.chatgptAccounts.find(a => a.active)?.email || '未启用';
    lines.push(`- ChatGPT 账号：当前 ${cur}（共 ${res.chatgptAccounts.length} 个）`);
  }
  return lines.length ? lines.join('\n') : '暂无可读的 AGY Lab 设置。';
}

function formatModelsReply(res) {
  const models = res?.models || [];
  if (!models.length) return '尚未配置模型连接。';
  return models.map(m => {
    const ctx = m.contextTokens ? `${Math.round(m.contextTokens / 1000)}K` : '-';
    const efforts = Array.isArray(m.efforts) && m.efforts.length ? m.efforts.join('/') : '默认';
    const flags = [m.authType, m.wireApi || 'chat', `上下文 ${ctx}`, `档位 ${efforts}`, m.orchestratorOnly ? '仅编排' : ''].filter(Boolean).join(' · ');
    return `- ${m.name || m.model || m.id} (${m.id}) · ${flags}`;
  }).join('\n');
}

function formatErrorsReply(res) {
  const errors = res?.errors || [];
  if (!errors.length) return '最近暂无脱敏错误记录。';
  return errors.map(e => {
    const time = String(e.observedAt || e.occurredAt || '').replace('T', ' ').slice(0, 16);
    const model = [e.model, e.status ? `HTTP ${e.status}` : '', e.code].filter(Boolean).join(' ');
    const msg = String(e.message || '').slice(0, 140);
    return `- [${time || '未知时间'}] ${model ? `${model}：` : ''}${msg}`;
  }).join('\n');
}

const SET_USAGE = '用法：/set <项> <值>（支持：clones on|off、idle 3-15、review 30-60、history separate|shared、mcp separate|shared、codex on|off、proxy system|direct|<url>、pt <键> <值>）';

function parseOnOff(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (['on', 'true', '1'].includes(v)) return true;
  if (['off', 'false', '0'].includes(v)) return false;
  return null;
}

async function handleSetCommand(rest, botTools, scope) {
  const [rawKey, ...valParts] = rest;
  const key = String(rawKey || '').toLowerCase();
  const value = valParts.join(' ').trim();
  if (!key || !value) return SET_USAGE;
  if (key === 'clones') {
    const flag = parseOnOff(value);
    if (flag === null) return '用法：/set clones on|off';
    const res = await botTools.execute('update_lab_settings', { clonesEnabled: flag }, { scope });
    const enabled = res?.settings?.clonesFeature?.enabled ?? flag;
    return `多窗口分身已${enabled ? '开启' : '关闭'}。`;
  }
  if (key === 'idle') {
    const n = Number(value);
    if (!Number.isFinite(n)) return '用法：/set idle <3-15 分钟>';
    const res = await botTools.execute('update_lab_settings', { modelIdleMinutes: n }, { scope });
    return `空闲超时已设为 ${res?.settings?.modelIdle?.minutes ?? n} 分钟。`;
  }
  if (key === 'review') {
    const n = Number(value);
    if (!Number.isFinite(n)) return '用法：/set review <30-60 秒>';
    const res = await botTools.execute('update_lab_settings', { orchestratorReviewInterval: n }, { scope });
    return `编排复核间隔已设为 ${res?.settings?.orchestratorReview?.interval ?? n} 秒。`;
  }
  if (key === 'history') {
    if (!['separate', 'shared'].includes(value)) return '用法：/set history separate|shared';
    await botTools.execute('update_lab_settings', { historyMode: value }, { scope });
    return `历史同步模式已设为 ${value}（重启后生效）。`;
  }
  if (key === 'mcp') {
    if (!['separate', 'shared'].includes(value)) return '用法：/set mcp separate|shared';
    await botTools.execute('update_lab_settings', { mcpSyncMode: value }, { scope });
    return `MCP 同步模式已设为 ${value}（重启后生效）。`;
  }
  if (key === 'codex') {
    const flag = parseOnOff(value);
    if (flag === null) return '用法：/set codex on|off';
    await botTools.execute('update_lab_settings', { codexQuotaBridge: flag }, { scope });
    return `Codex 额度桥接已${flag ? '开启' : '关闭'}。`;
  }
  if (key === 'proxy') {
    const proxy = ['system', 'direct'].includes(value) ? { mode: value } : { mode: 'custom', url: value };
    await botTools.execute('update_lab_settings', { proxy }, { scope });
    return `网络代理已设为 ${value}。`;
  }
  if (key === 'pt') {
    const [ptKey, ...ptValParts] = valParts;
    const ptRaw = ptValParts.join(' ').trim();
    if (!ptKey || !ptRaw) return '用法：/set pt <Powertools键名> <值>';
    const boolVal = parseOnOff(ptRaw);
    const ptVal = boolVal !== null ? boolVal : (/^-?\d+(\.\d+)?$/.test(ptRaw) ? Number(ptRaw) : ptRaw);
    await botTools.execute('update_powertools_settings', { settings: { [ptKey]: ptVal } }, { scope });
    return `Powertools 设置 ${ptKey} 已更新为 ${String(ptVal)}。`;
  }
  return SET_USAGE;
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
    return '可用命令：/settings（Lab 设置）、/set <项> <值>（直接改设置，如 /set clones on、/set idle 10、/set pt compact off）、/models（模型列表）、/errors（最近脱敏错误）、/projects、/quota、/tasks、/help。开启多窗口分身时还可用：/report、/pause /resume /retry /cancel <任务ID>、/append <任务ID> <指令>、/clones（或 /status）、/sync、/dispatch <分身|auto> <任务>、/handoff <源分身> <会话ID> <目标分身> [说明]。也可以直接用自然语言让 AGY Bot 管理 AGY Lab 设置/模型/账号，或派活、查看进度与接力任务。';
  }
  if (cmd === '/errors') {
    const limit = argText ? Number(argText) : undefined;
    const res = await botTools.execute('get_recent_errors', Number.isFinite(limit) ? { limit } : {}, { scope });
    return formatErrorsReply(res);
  }
  if (cmd === '/set') {
    return handleSetCommand(rest, botTools, scope);
  }
  if (cmd === '/settings') {
    return formatSettingsReply(await botTools.execute('get_lab_settings', {}, { scope }));
  }
  if (cmd === '/models') {
    return formatModelsReply(await botTools.execute('list_models', {}, { scope }));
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
