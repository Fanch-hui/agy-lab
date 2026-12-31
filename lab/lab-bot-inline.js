'use strict';

// Shared compact inline controls for Bot authorization, window-only command receipts, memory drafts,
// temporary-chat notice, and delete confirmation. Used by both the native React host and fallback panel.
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { el, btn } = ui;

  function buildBotInlinePanel({
    authorization = null, receipts = [], temporary = false, deleteConfirm = null, txt = (zh) => zh,
    onAuth = null, onMemoryResolve = null, onDismissReceipt = null,
    onDeleteConfirm = null, onDeleteCancel = null, onEndTemporary = null,
  } = {}) {
    const children = [];

    if (temporary) {
      children.push(el('div', { className: 'agy-lab-bot-inline-row', 'data-testid': 'agy-lab-bot-temp-notice' },
        el('span', { className: 'agy-lab-bot-inline-text' },
          txt('临时对话：仅保存在本窗口内存，不写入历史或长期记忆，不执行工具；关闭窗口后清除。',
            'Temporary chat: kept in this window only; no history, memory, or tools. Cleared when closed.')),
        btn(txt('结束临时对话', 'End temporary chat'), () => onEndTemporary?.(), 'ghost', {
          'data-testid': 'agy-lab-bot-temp-end',
        })));
    }

    if (authorization) {
      const recipient = authorization.recipient?.name || txt('新模型连接', 'New model connection');
      const scope = authorization.scope || {};
      const scopeBits = [];
      if (scope.mode === 'projectOnly') scopeBits.push(txt('项目专属', 'Project only'));
      else if (scope.projectId) scopeBits.push(`${txt('项目', 'Project')} ${scope.projectName || scope.projectId}`);
      else scopeBits.push(txt('全局对话', 'Global chat'));
      if (scope.historyMessages) scopeBits.push(`${txt('历史', 'History')} ${scope.historyMessages} ${txt('条', 'messages')}`);
      if (scope.memoryEntries) scopeBits.push(`${txt('长期记忆', 'Memory')} ${scope.memoryEntries} ${txt('条', 'entries')}`);
      if (scope.taskCount) scopeBits.push(`${txt('任务', 'Tasks')} ${scope.taskCount}`);
      if (scope.references) scopeBits.push(`${txt('引用原文', 'References')} ${scope.references}`);
      children.push(el('div', { className: 'agy-lab-bot-inline-card', role: 'region', 'data-testid': 'agy-lab-bot-auth-prompt' },
        el('strong', null, txt('确认向该模型连接发送旧资料？', 'Send existing data to this model connection?')),
        el('div', { className: 'agy-lab-bot-inline-text' },
          `${recipient} · ${scope.title || txt('新对话', 'New chat')} · ${scopeBits.join(' · ')}`),
        el('div', { className: 'agy-lab-bot-inline-text' }, authorization.message || txt('仅首次向新连接发送历史或长期记忆时需要确认。', 'Confirmation is required the first time existing history or memory is sent to a new recipient.')),
        el('div', { className: 'agy-lab-bot-inline-actions' },
          btn(txt('仅发送本次问题', 'Send this question only'), () => onAuth?.('once'), 'ghost', { 'data-testid': 'agy-lab-bot-auth-once' }),
          btn(txt('允许本会话使用所列资料', 'Allow for this chat'), () => onAuth?.('session'), 'primary', { 'data-testid': 'agy-lab-bot-auth-session' }),
          btn(txt('取消', 'Cancel'), () => onAuth?.('cancel'), 'ghost', { 'data-testid': 'agy-lab-bot-auth-cancel' }))));
    }

    if (authorization === null && Array.isArray(receipts) && receipts.length) {
      const rows = receipts.map(item => {
        const pendingDraft = item.memoryDraft && item.localState === 'confirm-memory';
        return el('div', { className: `agy-lab-bot-inline-receipt agy-lab-bot-inline-receipt-${item.role || 'assistant'}`, 'data-testid': `agy-lab-bot-receipt-${item.id || item.requestId || 'item'}` },
          el('div', { className: 'agy-lab-bot-inline-receipt-head' },
            el('span', { className: 'agy-lab-bot-inline-role' }, item.role === 'user' ? txt('你', 'You') : 'AGY Bot'),
            item.role !== 'user' && !pendingDraft ? btn('×', () => onDismissReceipt?.(item.requestId || item.id), 'ghost icon', {
              title: txt('清除回执', 'Dismiss receipt'), 'aria-label': txt('清除回执', 'Dismiss receipt'),
              'data-testid': `agy-lab-bot-receipt-dismiss-${item.id || item.requestId || 'item'}`,
            }) : null),
          el('div', { className: 'agy-lab-bot-inline-text' }, item.text || ''),
          item.error ? el('div', { className: 'agy-lab-bot-inline-error', role: 'alert' }, item.error) : null,
          pendingDraft ? el('div', { className: 'agy-lab-bot-inline-draft', 'data-testid': 'agy-lab-bot-memory-confirm' },
            el('div', { className: 'agy-lab-bot-inline-text' },
              `${txt('范围', 'Scope')}：${item.memoryDraft.scopeKind === 'personal' ? txt('个人偏好', 'Personal') : `${txt('项目', 'Project')} ${item.memoryDraft.projectName || item.memoryDraft.projectId || ''}`} · ${item.memoryDraft.topicKey}`),
            el('div', { className: 'agy-lab-bot-inline-text' }, item.memoryDraft.content || ''),
            el('div', { className: 'agy-lab-bot-inline-actions' },
              btn(txt('确认保存记忆', 'Save memory'), () => onMemoryResolve?.(item.memoryDraft.draftId, true), 'primary', {
                'data-testid': 'agy-lab-bot-memory-save',
              }),
              btn(txt('取消', 'Cancel'), () => onMemoryResolve?.(item.memoryDraft.draftId, false), 'ghost', {
                'data-testid': 'agy-lab-bot-memory-cancel',
              }))) : null);
      });
      children.push(el('div', { className: 'agy-lab-bot-inline-receipts', 'data-testid': 'agy-lab-bot-local-receipts' }, ...rows));
    }

    if (deleteConfirm) {
      let removeMemories = Boolean(deleteConfirm.removeMemories);
      children.push(el('div', { className: 'agy-lab-bot-inline-card', role: 'alert', 'data-testid': 'agy-lab-bot-delete-confirm' },
        el('strong', null, txt('删除这个对话？', 'Delete this conversation?')),
        el('div', { className: 'agy-lab-bot-inline-text' },
          `${deleteConfirm.title || txt('新对话', 'New chat')} · ${txt('已派发任务不会取消；独立保存的长期记忆默认保留。', 'Running tasks are not cancelled; independently saved memories stay unless selected.')}`),
        el('label', { className: 'agy-lab-memory-check' },
          el('input', { type: 'checkbox', checked: removeMemories, onChange: event => { removeMemories = Boolean(event.target?.checked); } }),
          txt('同时忘记来源于此对话的记忆', 'Also forget memories sourced from this chat')),
        el('div', { className: 'agy-lab-bot-inline-actions' },
          btn(txt('确认删除', 'Delete'), () => onDeleteConfirm?.(removeMemories), 'primary', { 'data-testid': 'agy-lab-bot-delete-confirm-yes' }),
          btn(txt('取消', 'Cancel'), () => onDeleteCancel?.(), 'ghost', { 'data-testid': 'agy-lab-bot-delete-confirm-cancel' }))));
    }

    if (!children.length) return null;
    return el('div', { className: 'agy-lab-bot-inline', 'data-testid': 'agy-lab-bot-inline' }, ...children);
  }

  Object.assign(ui, { buildBotInlinePanel });
})();
