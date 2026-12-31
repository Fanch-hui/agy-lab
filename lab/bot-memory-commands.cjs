'use strict';

// Deterministic memory administration commands. They never invoke a model or tools.
const MAX_REPLY_ITEMS = 20;
const MIXED_ACTION_RE = /(?:派发|运行|执行|删除|清空|更新设置|切换|发送|同步|安装|发布|取消任务|重启|停止)/;

function makeDerivedTopic(content) {
  const plain = String(content || '').replace(/[^\p{L}\p{N} ._:/#-]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return `记忆-${(plain || '偏好').slice(0, 36)}`.slice(0, 80);
}

function memoryScopeLabel(scopeKind, projectId, projectName) {
  return scopeKind === 'project' ? `项目 ${projectName || projectId || ''}`.trim() : '个人偏好';
}

function parseRemember(args, text) {
  const natural = !text.startsWith('/');
  let rest = natural
    ? text.replace(/^记住(?:[：:，,\s]+|$)/, '').trim()
    : String(args || '').trim();
  let confirmReplace = false;
  let expectedVersion = null;
  for (const flag of ['--replace', '-r']) {
    if (rest === flag || rest.startsWith(`${flag} `)) {
      confirmReplace = true;
      rest = rest.slice(flag.length).trim();
      break;
    }
  }
  const versionMatch = rest.match(/^--version(?:=|\s+)(\d+)(?:\s+|$)/);
  if (versionMatch) {
    expectedVersion = Number(versionMatch[1]);
    rest = rest.slice(versionMatch[0].length).trim();
  }
  let explicitScope = null;
  const scopeMatch = rest.match(/^(personal|个人|project|项目)\s+/i);
  if (scopeMatch && !natural) {
    explicitScope = /^(personal|个人)$/i.test(scopeMatch[1]) ? 'personal' : 'project';
    rest = rest.slice(scopeMatch[0].length).trim();
  }
  let topicKey = '';
  let content = rest;
  const split = rest.match(/^(.{1,80}?)(?:\s*[=＝]\s*|\s*[:：]\s*)(.+)$/s);
  if (split) {
    topicKey = split[1].trim();
    content = split[2].trim();
  } else {
    topicKey = makeDerivedTopic(rest);
  }
  return { natural, confirmReplace, expectedVersion, explicitScope, topicKey, content };
}

function parseForget(args) {
  let rest = String(args || '').trim();
  let removeSource = false;
  if (/--remove-source(?:\s+|$)/.test(rest)) {
    removeSource = true;
    rest = rest.replace(/--remove-source\s*/g, '').trim();
  }
  return { target: rest, removeSource };
}

function isMemoryCommand(text) {
  const clean = String(text || '').trim();
  return /^\/(?:memory|remember|forget)(?:\s|$)/.test(clean) || /^记住(?:[：:，,\s]|$)/.test(clean);
}

function runMemoryCommand({
  text, memoryService, session = null, sessionId = null,
  windowKey = 'default', requestId = 'cmd', scopeKind = 'desktop', temporary = false,
} = {}) {
  if (!isMemoryCommand(text)) return null;
  if (temporary || scopeKind !== 'desktop' || !session) {
    return { reply: '长期记忆仅在桌面持久对话中可用；临时对话不会读取或写入长期记忆，远程通道也不会读取桌面偏好。' };
  }
  const clean = String(text || '').trim();
  const [rawCmd, ...restParts] = clean.split(/\s+/);
  const cmd = rawCmd.toLowerCase();
  const args = restParts.join(' ');
  const currentKind = session.mode === 'projectOnly' || session.projectId ? 'project' : 'personal';
  const projectOnly = session.mode === 'projectOnly';
  const projectLabel = session.projectName || session.projectId || '';
  const defaultScope = currentKind === 'project' && session.projectId
    ? { scopeKind: 'project', projectId: session.projectId }
    : { scopeKind: 'personal' };
  try {
    if (cmd === '/memory') {
      const listed = memoryService.list({ projectId: session.projectId || null });
      const active = listed.memories.filter(item => item.state !== 'forgotten'
        && (!projectOnly || item.scopeKind === 'project')).sort((a, b) => {
        const ap = a.scopeKind === 'project' && a.scopeId === session.projectId ? 0 : 1;
        const bp = b.scopeKind === 'project' && b.scopeId === session.projectId ? 0 : 1;
        return ap - bp || b.updatedAt.localeCompare(a.updatedAt);
      });
      if (!active.length) return { reply: '还没有长期记忆。可用 `/remember <主题> = <内容>` 或到 Bot 设置中确认保存。' };
      const lines = active.slice(0, MAX_REPLY_ITEMS).map(item => {
        const scope = memoryScopeLabel(item.scopeKind, item.scopeId, item.scopeId === session.projectId ? projectLabel : '');
        const state = item.state === 'active' ? '' : `（${item.state}）`;
        return `- ${item.id} · ${item.topicKey} · ${scope} · v${item.version}${state}\n  ${String(item.content).slice(0, 120)}`;
      });
      if (active.length > MAX_REPLY_ITEMS) lines.push(`…另有 ${active.length - MAX_REPLY_ITEMS} 条，请在 Bot 设置中查看。`);
      return { reply: lines.join('\n') };
    }
    if (cmd === '/remember' || /^记住(?:[：:，,\s]|$)/.test(clean)) {
      const parsed = parseRemember(args, clean);
      if (parsed.natural && MIXED_ACTION_RE.test(clean)) {
        return { reply: '这句话同时包含记忆和操作指令。为避免误操作，请分开说明；记忆可单独发送“记住：…”或 `/remember <主题> = <内容>`。' };
      }
      if (!parsed.content) return { reply: '用法：`/remember [personal|project] [--replace --version <版本>] <主题> = <内容>`，或直接说“记住：内容”（会先要求确认）。' };
      if (projectOnly && parsed.explicitScope === 'personal') {
        return { reply: '项目专属对话不读取个人偏好，也不能在此保存个人记忆；请新建普通项目对话或全局对话。' };
      }
      const scope = parsed.explicitScope === 'personal'
        ? { scopeKind: 'personal' }
        : parsed.explicitScope === 'project'
          ? (session.projectId ? { scopeKind: 'project', projectId: session.projectId } : null)
          : defaultScope;
      if (!scope) return { reply: '当前对话未绑定项目，无法保存项目记忆。请先新建项目对话，或使用 `personal` 保存为个人偏好。' };
      const prepared = memoryService.prepare({
        windowKey, ...scope, topicKey: parsed.topicKey, content: parsed.content,
        confirmReplace: parsed.confirmReplace, expectedVersion: parsed.expectedVersion,
      });
      if (prepared.status === 'unchanged') {
        return { reply: `这个范围已有相同记忆：${prepared.memory.id} · ${prepared.memory.topicKey}（v${prepared.memory.version}），无需重复保存。` };
      }
      const scopeText = memoryScopeLabel(prepared.scopeKind, prepared.projectId, projectLabel);
      if (parsed.natural) {
        return {
          reply: `请确认是否保存为${scopeText}记忆：\n- 主题：${prepared.topicKey}\n- 内容：${prepared.content}\n确认后下一轮生效；取消不写入。`,
          memoryDraft: {
            draftId: prepared.draftId, scopeKind: prepared.scopeKind,
            projectId: prepared.projectId || '', projectName: prepared.projectId === session.projectId ? projectLabel : '',
            topicKey: prepared.topicKey, content: prepared.content, expiresAt: prepared.expiresAt,
          },
        };
      }
      const committed = memoryService.commit({ draftId: prepared.draftId, windowKey, operationId: `memcmd-${requestId}` });
      const memory = committed.memory;
      return {
        reply: `已保存为${memoryScopeLabel(memory.scopeKind, memory.scopeId, projectLabel)}记忆：\n- 标识：${memory.id}\n- 主题：${memory.topicKey}\n- 版本：v${memory.version}\n- 内容：${memory.content}\n- 来源：手动指令（未写入聊天历史）\n下一轮对话起生效。可用 \`/forget ${memory.id}\` 忘记。`,
      };
    }
    if (cmd === '/forget') {
      const parsed = parseForget(args);
      if (!parsed.target) return { reply: '用法：`/forget <记忆ID|主题>`（可选 `--remove-source` 同时删除来源消息）。' };
      const listed = memoryService.list({ projectId: session.projectId || null });
      const target = parsed.target.toLowerCase();
      const matches = listed.memories.filter(item => item.state !== 'forgotten'
        && (!projectOnly || item.scopeKind === 'project')
        && (item.id.toLowerCase() === target || item.topicKey.toLowerCase() === target));
      if (!matches.length) return { reply: `未在当前范围找到记忆：${parsed.target}。可用 /memory 查看。` };
      if (matches.length > 1) {
        return { reply: `匹配到多条记忆，请用 ID 指定：\n${matches.map(item => `- ${item.id} · ${item.topicKey} · ${memoryScopeLabel(item.scopeKind, item.scopeId)}`).join('\n')}` };
      }
      const memory = matches[0];
      const forgotten = memoryService.forgetFromUser({
        windowKey, id: memory.id, expectedVersion: memory.version,
        operationId: `memcmd-forget-${requestId}`, removeSource: parsed.removeSource,
      });
      return {
        reply: `已忘记记忆 ${memory.id}（${memory.topicKey}，v${forgotten.memory.version}）。相关来源不会再自动带入请求。${parsed.removeSource ? '来源轮次已从当前对话删除。' : '当前聊天原文仍保留，可在 Bot 设置中一并删除来源消息。'}`,
      };
    }
    return null;
  } catch (error) {
    if (error?.code === 'MEMORY_CONFLICT' && error?.details?.current) {
      const current = error.details.current;
      return { reply: `相同范围已有同一主题的不同记忆：\n- 现有（${current.id} v${current.version}）：${current.content}\n如确认替换，请发送 \`/remember --replace --version ${current.version} ${current.topicKey} = <新内容>\`，或到 Bot 设置中查看差异后确认。` };
    }
    if (error?.code === 'MEMORY_STORE_UNAVAILABLE') {
      return { reply: '本地记忆库尚未启用。请先在 Bot 设置中确认并升级历史库，再使用长期记忆。' };
    }
    return { reply: `记忆操作失败：${error?.message || String(error)}` };
  }
}

module.exports = { isMemoryCommand, runMemoryCommand, parseRemember, parseForget, makeDerivedTopic };
