'use strict';

// Master Bot workspace panel (Standalone / fallback):
// Simplified pure-chat experience matching AGY's native conversation layout, with
// custom popover model picker (zero <select>), collapsible tool traces, Tasks view,
// and Bot Settings (automation rules + Telegram/Feishu channels).
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { el, btn, cleanError, makeText, svgIcon, menuSelect } = ui;

  const SEND_ICON = ['M12 19V5', 'M5 12l7-7 7 7'];
  const STOP_ICON = ['M6 6h12v12H6z'];
  const PLUS_ICON = ['M12 5v14', 'M5 12h14'];
  const CLOSE_ICON = ['M18 6L6 18', 'M6 6l12 12'];
  const TRASH_ICON = ['M3 6h18', 'M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2', 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6'];
  const BOT_ICON = ['M12 3v3', 'M7 8h10a3 3 0 0 1 3 3v5a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3v-5a3 3 0 0 1 3-3z', 'M9 13h.01', 'M15 13h.01'];
  const BACK_ICON = ['M19 12H5', 'M12 19l-7-7 7-7'];

  function icon(paths, size = 14) {
    if (typeof svgIcon === 'function') return svgIcon(paths, size);
    return el('span', { 'aria-hidden': 'true' });
  }

  function normalizeView(v) {
    if (v === 'tasks') return 'tasks';
    if (v === 'settings' || v === 'channels') return 'settings';
    return 'chat';
  }

  function mountBotPanel(container, {
    api = ui.createLabApi(),
    lang = 'zh-CN',
    activeView = 'chat',
    clonesEnabled = false,
    onViewChange = null,
    getClones = () => [],
  } = {}) {
    if (!api || typeof api.botState !== 'function') {
      return { destroy() {}, refresh() {} };
    }
    const txt = makeText(lang);
    let destroyed = false;
    let sending = false;
    let pendingUserText = '';
    let streamingText = '';
    let activeRequestId = '';
    let view = normalizeView(activeView);
    let state = { config: { connectionId: '' }, connections: [], messages: [], events: [], sessions: [], activeSessionId: '' };
    let channels = { channels: { telegram: {}, feishu: {} }, audit: [] };
    let tasksMount = null;
    let memoryMount = null;
    let pendingAuth = null;
    let deleteConfirm = null;
    const localReceipts = new Map();
    let lastChatMessageSig = '';
    let syncingHistory = false;
    let usageMount = null;
    const usageController = typeof ui.createBotUsageController === 'function'
      ? ui.createBotUsageController({
          api,
          onStateChanged: next => {
            if (!next || destroyed) return;
            state = next;
            syncUsage();
            renderModelMenu();
          },
        })
      : null;
    const historyUi = typeof ui.createBotHistoryUi === 'function'
      ? ui.createBotHistoryUi({
          api,
          onChange: () => {
            if (destroyed || syncingHistory) return;
            syncUsage();
            renderHistory();
            const sid = state.activeSessionId || '';
            const merged = historyUi ? historyUi.getMessages(sid) : (state.messages || []);
            const sig = `${sid}:${merged.length}:${merged[0]?.messageId || ''}:${merged.at(-1)?.messageId || ''}`;
            if (sig !== lastChatMessageSig && view === 'chat') renderChat();
          },
        })
      : null;

    const root = el('div', { className: 'agy-lab-ui agy-lab-stack agy-lab-bot-root', dataset: { testid: 'agy-lab-bot-section' } });
    const statusEl = el('div', { className: 'agy-lab-status', role: 'status' });

    // Chat view
    async function updateModel(patch) {
      if (sending) { renderModelMenu(); return; }
      try {
        state = { ...state, ...(await api.botConfig(patch)) };
        syncUsage();
      } catch (error) { statusEl.textContent = cleanError(error); }
      renderModelMenu();
    }
    const effortMenu = menuSelect({
      placement: 'top', ariaLabel: txt('推理强度', 'Reasoning effort'), title: txt('推理强度', 'Reasoning effort'),
      onChange: value => void updateModel({ connectionId: state.config.connectionId, reasoningEffort: value || null }),
    });
    effortMenu.element.hidden = true;
    const modelMenu = menuSelect({
      value: '',
      options: [{ value: '', label: txt('仅命令模式', 'Commands only') }],
      placeholder: txt('仅命令模式', 'Commands only'),
      ariaLabel: txt('Bot 模型', 'Bot model'),
      title: txt('选择主控 Bot 使用的模型', 'Select model for Master Bot'),
      placement: 'top',
      onChange: value => void updateModel({ connectionId: value || null }),
    });
    modelMenu.element.dataset.testid = 'agy-lab-bot-model-menu';

    const clearBtn = btn(icon(TRASH_ICON, 14), () => {
      const sid = state.activeSessionId || '';
      void api.botClear(sid).then(next => {
        historyUi?.invalidateSession(sid);
        if (next) state = next; else state.messages = [];
        localReceipts.delete(sid);
        if (pendingAuth?.sessionId === sid) pendingAuth = null;
        if (deleteConfirm?.sessionId === sid) deleteConfirm = null;
        renderChat();
        renderInline();
        syncUsage();
      }).catch(error => { statusEl.textContent = cleanError(error); });
    }, 'ghost icon', {
      title: txt('清空对话', 'Clear conversation'),
      'aria-label': txt('清空对话', 'Clear conversation'),
      dataset: { testid: 'agy-lab-bot-clear' },
    });

    const sessionMenu = menuSelect({
      value: '',
      options: [{ value: 'default', label: txt('新对话', 'New chat') }],
      ariaLabel: txt('切换对话', 'Switch conversation'),
      placement: 'bottom',
      onChange: value => {
        if (!value || sending) return;
        void Promise.resolve(api.botSwitchSession?.(value))
          .then(next => { if (next) { state = next; renderViews(); } })
          .catch(error => { statusEl.textContent = cleanError(error); });
      },
      getActions: () => {
        if (!historyUi) return [];
        const sessions = Array.isArray(state.sessions) ? state.sessions : [];
        const active = sessions.find(item => item.id === (state.activeSessionId || ''));
        if (!active) return [];
        const actions = [{
          label: txt('搜索本会话', 'Search this chat'), testid: 'agy-lab-bot-search-session',
          onClick: () => { historyUi?.openSearch('session'); },
        }];
        if (active.projectId) actions.push({
          label: txt('搜索本项目', 'Search this project'), testid: 'agy-lab-bot-search-project',
          onClick: () => { historyUi?.openSearch('project'); },
        });
        return actions;
      },
    });
    sessionMenu.element.dataset.testid = 'agy-lab-bot-session-menu';
    const newSessionBtn = btn(icon(PLUS_ICON, 14), () => {
      if (sending) return;
      void Promise.resolve(api.botNewSession?.())
        .then(next => { if (next) { state = next; renderViews(); } })
        .catch(error => { statusEl.textContent = cleanError(error); });
    }, 'ghost icon', {
      title: txt('新建对话', 'New chat'),
      'aria-label': txt('新建对话', 'New chat'),
      dataset: { testid: 'agy-lab-bot-new-session' },
    });
    const deleteSessionBtn = btn(icon(TRASH_ICON, 14), () => {
      if (sending) return;
      const target = state.activeSessionId || 'default';
      const session = (state.sessions || []).find(item => item.id === target);
      deleteConfirm = { sessionId: target, title: session?.title || txt('新对话', 'New chat') };
      renderInline();
    }, 'ghost icon', {
      title: txt('删除对话', 'Delete conversation'),
      'aria-label': txt('删除对话', 'Delete conversation'),
      hidden: true,
      dataset: { testid: 'agy-lab-bot-session-delete' },
    });
    const newTempBtn = btn(txt('临时', 'Temp'), () => {
      if (sending) return;
      void Promise.resolve(api.botNewSession?.({ temporary: true }))
        .then(next => { if (next) { state = next; renderViews(); } })
        .catch(error => { statusEl.textContent = cleanError(error); });
    }, 'ghost', {
      title: txt('临时对话（不保存到历史）', 'Temporary chat (not saved)'),
      'aria-label': txt('临时对话', 'Temporary chat'),
      dataset: { testid: 'agy-lab-bot-new-temp' },
    });
    const sessionBar = el('div', { className: 'agy-lab-bot-session-bar' },
      sessionMenu.element, newSessionBtn, newTempBtn, deleteSessionBtn);

    const alertEl = el('div', { className: 'agy-lab-bot-alerts', hidden: true, role: 'status', dataset: { testid: 'agy-lab-bot-alerts' } });
    const feedEl = el('div', { className: 'agy-lab-bot-feed', dataset: { testid: 'agy-lab-bot-feed' } });
    const feedScroll = el('div', { className: 'agy-lab-bot-scroll-stage' }, feedEl);
    const progressEl = el('div', { className: 'agy-lab-bot-progress', hidden: true, dataset: { testid: 'agy-lab-bot-progress' } });
    const inlineHost = el('div', { className: 'agy-lab-bot-inline-host', dataset: { testid: 'agy-lab-bot-inline-host' } });
    const historyEarlierHost = el('div', { className: 'agy-lab-bot-history-earlier-host', dataset: { testid: 'agy-lab-bot-history-earlier-host' } });
    const historyRefsHost = el('div', { className: 'agy-lab-bot-history-refs-host', dataset: { testid: 'agy-lab-bot-history-refs-host' } });
    const historyOverlayHost = el('div', { className: 'agy-lab-bot-history-overlay-host', dataset: { testid: 'agy-lab-bot-history-overlay-host' } });
    const historyHosts = typeof ui.createBotHistoryHost === 'function' ? {
      earlier: ui.createBotHistoryHost(historyEarlierHost, 'earlier'),
      references: ui.createBotHistoryHost(historyRefsHost, 'references'),
      overlay: ui.createBotHistoryHost(historyOverlayHost, 'overlay'),
    } : null;

    const inputEl = el('textarea', {
      rows: 1,
      className: 'pt-subws-input agy-lab-bot-input',
      placeholder: txt('跟 AGY Bot 说要做什么…', 'Ask AGY Bot anything…'),
      'aria-label': txt('跟 AGY Bot 对话', 'Message AGY Bot'),
      onInput: () => { resizeInput(); syncUsage(); },
      onKeydown: event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          void handleSend();
        }
      },
    });
    function resizeInput() {
      if (!inputEl.style) return;
      inputEl.style.height = 'auto';
      if (typeof inputEl.scrollHeight === 'number' && inputEl.scrollHeight > 0) {
        inputEl.style.height = `${Math.min(160, Math.max(24, inputEl.scrollHeight))}px`;
      }
    }

    const sendBtn = btn(icon(SEND_ICON, 15), () => {
      if (sending) void handleStop();
      else void handleSend();
    }, 'primary agy-lab-send-btn pt-subws-send-btn', {
      title: txt('发送', 'Send'),
      'aria-label': txt('发送', 'Send'),
      dataset: { testid: 'agy-lab-bot-send' },
    });
    function syncSendButton() {
      sendBtn.replaceChildren(icon(sending ? STOP_ICON : SEND_ICON, 15));
      sendBtn.className = sending
        ? 'secondary agy-lab-send-btn agy-lab-stop-btn pt-subws-send-btn'
        : 'primary agy-lab-send-btn pt-subws-send-btn';
      sendBtn.dataset.testid = sending ? 'agy-lab-bot-stop' : 'agy-lab-bot-send';
      sendBtn.dataset.stop = String(sending);
      const label = sending ? txt('停止生成', 'Stop generating') : txt('发送', 'Send');
      sendBtn.title = label;
      sendBtn.setAttribute('aria-label', label);
      sendBtn.disabled = false;
    }

    const usageSlot = el('span', { className: 'agy-lab-bot-usage-slot' });
    const composerCard = el('div', { className: 'pt-subws-composer' },
      inputEl,
      el('div', { className: 'pt-subws-composer-bar' },
        el('div', { className: 'pt-subws-composer-meta' }, modelMenu.element, effortMenu.element, usageSlot),
        el('div', { className: 'pt-subws-composer-actions' }, clearBtn, sendBtn)));

    function syncUsage() {
      if (!usageController || destroyed || typeof ui.botUsageContext !== 'function') return;
      usageController.setContext(ui.botUsageContext(
        state, inputEl?.value || '', historyUi ? historyUi.getReferenceIds() : [],
      ));
    }

    const heroPrompts = clonesEnabled
      ? [
          [txt('查看分身与额度', 'Clones & quota'), '/quota'],
          [txt('汇总当前进度', 'Status report'), '/report'],
          [txt('同步历史会话', 'Sync history'), '/sync'],
        ]
      : [
          [txt('查看当前设置', 'Lab settings'), '/settings'],
          [txt('查看模型列表', 'Models'), '/models'],
          [txt('查看账号额度', 'Quota'), '/quota'],
        ];
    const emptyHeroEl = el('div', { className: 'agy-lab-bot-hero' },
      el('div', { className: 'agy-lab-bot-hero-icon' }, icon(BOT_ICON, 20)),
      el('h2', { className: 'agy-lab-bot-hero-title' }, 'AGY Bot'),
      el('div', { className: 'agy-lab-bot-hero-chips' },
        ...heroPrompts.map(([label, cmd]) => el('button', {
          type: 'button',
          className: 'agy-lab-prompt-chip',
          onClick: () => { inputEl.value = cmd; resizeInput(); void handleSend(); },
        }, label))));

    const composerDock = el('div', { className: 'agy-lab-bot-dock' },
      el('div', { className: 'agy-lab-bot-dock-inner' }, historyRefsHost, progressEl, inlineHost, composerCard));
    const chatView = el('div', { className: 'agy-lab-bot-view agy-lab-bot-console' },
      sessionBar, alertEl, historyEarlierHost, feedScroll, composerDock, historyOverlayHost);

    // Settings view (Automation + collapsible Telegram/Feishu channels)
    const autoBox = el('input', {
      type: 'checkbox',
      onChange: () => void saveBotConfig({ autoNotifyEvents: autoBox.checked }),
    });
    const thresholdMenu = menuSelect({
      value: '0.1',
      options: [{ value: '0.1', label: '10%' }, { value: '0.2', label: '20%' }, { value: '0.3', label: '30%' }],
      onChange: value => void saveBotConfig({ quotaAlertThreshold: Number(value) }),
    });
    const autoCard = el('div', { className: 'agy-lab-card' },
      el('div', { className: 'agy-lab-setting-row' }, el('span', null, txt('任务完成通知', 'Task completed alerts')), autoBox),
      el('div', { className: 'agy-lab-setting-row' }, el('span', null, txt('低额度预警阈值', 'Low quota alert')), thresholdMenu.element));
    const channelsWrap = el('div', { className: 'agy-lab-channels-card', dataset: { testid: 'agy-lab-bot-channels-wrap' } });
    const memoryHost = el('div', { dataset: { testid: 'agy-lab-bot-memory-host' } });
    const settingsStatus = el('div', { className: 'agy-lab-status', role: 'status' });
    const settingsView = el('div', { className: 'agy-lab-main-view agy-lab-bot-view agy-lab-bot-scroll', hidden: true },
      el('div', { className: 'agy-lab-view-head' },
        el('h2', { className: 'agy-lab-view-title' }, txt('Bot 设置', 'Bot settings')),
        btn([icon(BACK_ICON, 14), el('span', null, txt('返回对话', 'Back to chat'))], () => switchView('chat'), 'ghost')),
      settingsStatus,
      el('div', { className: 'agy-lab-settings-stack' }, memoryHost, autoCard, channelsWrap));

    // Tasks view
    const tasksHost = el('div', { className: 'agy-lab-tasks-host' });
    const tasksView = el('div', { className: 'agy-lab-main-view agy-lab-bot-view agy-lab-bot-scroll', hidden: true },
      el('div', { className: 'agy-lab-view-head' },
        el('h2', { className: 'agy-lab-view-title' }, txt('任务', 'Tasks')),
        btn([icon(BACK_ICON, 14), el('span', null, txt('返回对话', 'Back to chat'))], () => switchView('chat'), 'ghost')),
      tasksHost);

    root.append(statusEl, chatView, tasksView, settingsView);
    container.replaceChildren(root);
    if (typeof ui.mountBotUsage === 'function' && usageController) {
      usageMount = ui.mountBotUsage(usageSlot, { controller: usageController, txt });
    }
    syncUsage();

    function setProgress(step) {
      if (!step) {
        progressEl.hidden = true;
        progressEl.dataset.kind = '';
        progressEl.dataset.status = '';
        progressEl.replaceChildren();
        return;
      }
      progressEl.hidden = false;
      progressEl.dataset.kind = step.kind || '';
      progressEl.dataset.status = step.status || '';
      let label;
      if (step.kind === 'summary') {
        label = typeof ui.botSummaryProgressLabel === 'function'
          ? ui.botSummaryProgressLabel(step, txt)
          : txt('正在整理较早对话…', 'Summarizing earlier context…');
      } else if (step.kind === 'tool_call') {
        label = `${txt('正在调用', 'Running')} ${step.name}…`;
      } else {
        label = `${step.ok ? '✓' : '✗'} ${step.name}`;
      }
      progressEl.replaceChildren(el('span', {
        className: 'agy-lab-bot-step',
        dataset: {
          tone: (step.kind === 'tool_result' && !step.ok) || (step.kind === 'summary' && step.status === 'failed')
            ? 'error' : 'active',
        },
      }, label));
    }

    async function saveBotConfig(patch) {
      try {
        state = { ...state, ...(await api.botConfig(patch)) };
        settingsStatus.textContent = txt('已保存', 'Saved');
      } catch (error) {
        settingsStatus.textContent = cleanError(error);
      }
    }

    function renderModelMenu() {
      const levels = ui.botEffortOptions(state, txt);
      effortMenu.element.hidden = !levels.length;
      effortMenu.setOptions(levels);
      effortMenu.setValue(state.config?.reasoningEffort || '');
      modelMenu.setValue(state.config?.connectionId || '');
      modelMenu.setOptions([
        { value: '', label: txt('仅命令模式', 'Commands only') },
        ...(state.connections || []).map(conn => ({
          value: conn.id,
          label: conn.name || conn.model || conn.id,
        })),
      ]);
    }

    function renderToolDetails(trace) {
      const rows = trace.map(t => {
        const actions = [];
        if (t.cloneId && typeof api.cloneFocus === 'function') {
          actions.push(btn(txt('打开', 'Open'), () => { void Promise.resolve(api.cloneFocus(t.cloneId)).catch(() => {}); }, 'ghost'));
        }
        const detail = t.summary && (!t.ok || t.summary !== 'ok') ? String(t.summary) : '';
        return el('div', { className: 'agy-lab-tool-row', dataset: { ok: String(Boolean(t.ok)) } },
          el('div', { className: 'agy-lab-tool-row-main' },
            el('span', { className: 'agy-lab-tool-row-ico' }, t.ok ? '✓' : '✗'),
            el('span', { className: 'agy-lab-tool-row-name' }, t.name),
            t.argsSummary ? el('span', { className: 'agy-lab-tool-row-args', title: t.argsSummary }, t.argsSummary) : null,
            t.cloneId ? el('span', { className: 'agy-lab-tool-row-clone' }, t.cloneId) : null,
            actions.length ? el('div', { className: 'agy-lab-toolbar' }, actions) : null),
          detail ? el('div', { className: 'agy-lab-tool-row-summary', title: detail }, detail) : null);
      });
      return el('details', { className: 'agy-lab-tool-details' },
        el('summary', { className: 'pt-subws-k0-think' }, txt(`已执行 ${trace.length} 个操作`, `${trace.length} actions`)),
        el('div', { className: 'agy-lab-tool-list' }, ...rows));
    }

    function renderSessionMenu() {
      const sessions = Array.isArray(state.sessions) && state.sessions.length
        ? state.sessions
        : [{ id: state.activeSessionId || 'default', title: txt('新对话', 'New chat') }];
      const activeId = state.activeSessionId || sessions[0].id;
      sessionMenu.setValue(activeId);
      sessionMenu.setOptions(sessions.map(s => ({
        value: s.id,
        label: s.title || txt('新对话', 'New chat'),
      })));
      deleteSessionBtn.hidden = sessions.length <= 1;
    }

    function renderInline() {
      if (destroyed) return;
      const sid = state.activeSessionId || '';
      const auth = pendingAuth && pendingAuth.sessionId === sid ? pendingAuth : null;
      const panel = typeof ui.buildBotInlinePanel === 'function' && (auth || deleteConfirm || state.temporary || (localReceipts.get(sid) || []).length)
        ? ui.buildBotInlinePanel({
            authorization: auth,
            receipts: auth ? [] : (localReceipts.get(sid) || []),
            temporary: Boolean(state.temporary),
            deleteConfirm: deleteConfirm && deleteConfirm.sessionId === sid ? deleteConfirm : null,
            txt,
            onAuth: choice => {
              const current = pendingAuth;
              if (!current) return;
              const currentRefs = historyUi ? historyUi.getReferenceIds() : [];
              const authRefs = Array.isArray(current.referenceIds) ? current.referenceIds : [];
              if (JSON.stringify(currentRefs) !== JSON.stringify(authRefs)) {
                pendingAuth = null;
                statusEl.textContent = txt('引用内容已变更，请重新发送并确认。', 'References changed; send again to confirm.');
                renderInline();
                return;
              }
              pendingAuth = null;
              renderInline();
              if (choice === 'once' || choice === 'session') {
                void submitSend(current.text, {
                  requestId: current.requestId, recipientChallenge: current.challenge,
                  recipientChoice: choice, fromAuth: true,
                  referenceIds: Array.isArray(current.referenceIds) ? current.referenceIds : undefined,
                });
              }
            },
            onMemoryResolve: (draftId, accept) => {
              const list = localReceipts.get(sid) || [];
              const item = list.find(entry => entry.memoryDraft?.draftId === draftId);
              if (!item) return;
              item.localState = 'busy';
              renderInline();
              const restore = message => {
                item.localState = 'confirm-memory';
                item.error = cleanError(message);
                renderInline();
              };
              if (!accept) {
                item.memoryDraft = null; item.localState = 'done'; item.error = '';
                item.text = `${item.text}\n${txt('已取消保存，未写入长期记忆。', 'Cancelled; not saved.')}`;
                renderInline();
                return;
              }
              void Promise.resolve(api.botMemoryCommit?.({ draftId, operationId: `ui-memory-${draftId}-${Date.now()}` }))
                .then(result => {
                  if (!result?.ok) throw new Error(result?.error || '保存记忆失败。');
                  item.memoryDraft = null; item.localState = 'done'; item.error = '';
                  item.text = `${item.text}\n${txt('已确认保存到长期记忆，下一轮生效。', 'Memory saved; active next turn.')}`;
                  renderInline();
                })
                .catch(restore);
            },
            onDismissReceipt: requestId => {
              const list = localReceipts.get(sid) || [];
              localReceipts.set(sid, list.filter(entry => entry.requestId !== requestId && entry.id !== requestId));
              renderInline();
            },
            onDeleteConfirm: removeMemories => {
              const target = deleteConfirm?.sessionId;
              deleteConfirm = null;
              if (!target) { renderInline(); return; }
              void Promise.resolve(api.botDeleteSession?.(target, { removeMemories: Boolean(removeMemories) }))
                .then(next => {
                  historyUi?.invalidateSession(target);
                  localReceipts.delete(target);
                  if (pendingAuth?.sessionId === target) pendingAuth = null;
                  if (next) state = next;
                  renderViews();
                })
                .catch(error => { statusEl.textContent = cleanError(error); renderInline(); });
            },
            onDeleteCancel: () => { deleteConfirm = null; renderInline(); },
            onEndTemporary: () => {
              const target = state.activeSessionId || '';
              if (!target) return;
              void Promise.resolve(api.botDeleteSession?.(target))
                .then(next => {
                  historyUi?.invalidateSession(target);
                  localReceipts.delete(target);
                  if (pendingAuth?.sessionId === target) pendingAuth = null;
                  if (next && next.activeSessionId) { state = next; renderViews(); return null; }
                  return api.botNewSession?.().then(created => { if (created) { state = created; renderViews(); } });
                })
                .catch(error => { statusEl.textContent = cleanError(error); });
            },
          })
        : null;
      inlineHost.replaceChildren(...(panel ? [panel] : []));
    }

    function renderAlerts() {
      const proactive = (state.events || []).filter(ev => ev && (ev.type === 'quota_alert' || String(ev.type || '').startsWith('task_')));
      if (!proactive.length) {
        alertEl.hidden = true;
        alertEl.replaceChildren();
        return;
      }
      const latest = proactive[proactive.length - 1];
      const extra = proactive.length - 1;
      const tone = latest.type === 'quota_alert' ? 'warning' : (latest.type === 'task_failed' ? 'error' : 'info');
      const owner = latest.cloneLabel || latest.cloneId || latest.email || '';
      const msg = latest.type === 'quota_alert'
        ? txt(`额度预警：${owner} 剩余 ${latest.remainingPercent ?? ''}%`, `Quota alert: ${owner} ${latest.remainingPercent ?? ''}%`)
        : txt(`任务${latest.type === 'task_failed' ? '失败' : (latest.type === 'task_cancelled' ? '已取消' : '结束')}：${latest.cloneName || latest.cloneId || ''}${latest.title ? ` · ${latest.title}` : ''}`,
              `Task ${latest.type === 'task_failed' ? 'failed' : (latest.type === 'task_cancelled' ? 'cancelled' : 'ended')}: ${latest.cloneName || latest.cloneId || ''}${latest.title ? ` · ${latest.title}` : ''}`);
      const openBtn = latest.cloneId && typeof api.cloneFocus === 'function'
        ? btn(txt('打开', 'Open'), () => { void Promise.resolve(api.cloneFocus(latest.cloneId)).catch(() => {}); }, 'ghost')
        : null;
      const dismissBtn = btn(icon(CLOSE_ICON, 13), () => {
        state.events = (state.events || []).filter(ev => !(ev && (ev.type === 'quota_alert' || String(ev.type || '').startsWith('task_'))));
        renderAlerts();
        void Promise.resolve(api.botDismissEvents?.()).catch(() => {});
      }, 'ghost icon', {
        title: txt('忽略通知', 'Dismiss'),
        'aria-label': txt('忽略通知', 'Dismiss'),
        dataset: { testid: 'agy-lab-bot-alerts-dismiss' },
      });
      alertEl.hidden = false;
      alertEl.dataset.tone = tone;
      const nodes = [
        el('span', { className: 'agy-lab-bot-alerts-ico', 'aria-hidden': 'true' }, tone === 'info' ? '•' : '!'),
        el('span', { className: 'agy-lab-bot-alerts-msg', title: msg }, msg),
        extra > 0 ? el('span', { className: 'agy-lab-bot-alerts-count' }, `+${extra}`) : null,
        openBtn,
        dismissBtn,
      ].filter(Boolean);
      alertEl.replaceChildren(...nodes);
    }

    function currentProjectName() {
      const sid = state.activeSessionId || '';
      const session = (state.sessions || []).find(item => item.id === sid);
      return session?.projectName || session?.projectId || '';
    }

    function syncHistoryFromState() {
      if (!historyUi) return;
      const sid = state.activeSessionId || '';
      const info = (state.sessions || []).find(item => item.id === sid);
      const generation = Number(state.history?.generation ?? info?.generation ?? 0);
      syncingHistory = true;
      try {
        historyUi.syncSession({
          sessionId: sid, generation,
          messages: Array.isArray(state.messages) ? state.messages : [],
          history: state.history || null,
          sessions: Array.isArray(state.sessions) ? state.sessions : [],
          memoryRevision: state.memoryRevision === undefined ? null : state.memoryRevision,
        });
      } finally { syncingHistory = false; }
    }

    function renderHistory() {
      if (destroyed || !historyUi || !historyHosts) return;
      historyHosts.earlier.update({ history: historyUi, txt });
      historyHosts.references.update({ history: historyUi, txt });
      historyHosts.overlay.update({ history: historyUi, txt, projectName: currentProjectName() });
    }

    function renderChat() {
      syncHistoryFromState();
      renderSessionMenu();
      renderAlerts();
      renderHistory();
      const sid = state.activeSessionId || '';
      const messages = historyUi ? historyUi.getMessages(sid) : (state.messages || []);
      lastChatMessageSig = `${sid}:${messages.length}:${messages[0]?.messageId || ''}:${messages.at(-1)?.messageId || ''}`;
      const hasMessages = messages.length > 0 || Boolean(pendingUserText) || Boolean(streamingText);
      clearBtn.disabled = !hasMessages || sending;
      syncSendButton();
      if (!hasMessages) {
        feedEl.dataset.empty = 'true';
        feedEl.replaceChildren(emptyHeroEl);
        feedEl.dataset.rendercount = '0';
        feedEl.dataset.firstid = '';
        feedScroll.scrollTop = 0;
        feedEl.scrollTop = 0;
        return;
      }
      const previousCount = Number(feedEl.dataset.rendercount || 0);
      const previousFirst = feedEl.dataset.firstid || '';
      const previousHeight = feedScroll.scrollHeight || 0;
      const previousTop = feedScroll.scrollTop || 0;
      const previousClient = feedScroll.clientHeight || 0;
      const wasNearBottom = previousCount === 0 || (previousHeight - previousTop - previousClient < 60);
      feedEl.dataset.empty = 'false';
      const nodes = messages.map(msg => {
        if (msg.role === 'user') {
          return el('div', { className: 'pt-ext-user-bubble-row' },
            el('div', { className: 'pt-ext-user-bubble-frame' },
              el('div', { className: 'pt-ext-user-bubble-inner' }, msg.text)));
        }
        const traceNodes = Array.isArray(msg.toolTrace) && msg.toolTrace.length
          ? renderToolDetails(msg.toolTrace)
          : null;
        return el('div', { className: 'agy-lab-bot-assistant' }, traceNodes, el('div', { className: 'agy-lab-md-fallback' }, msg.text));
      });
      if (pendingUserText) {
        nodes.push(el('div', { className: 'pt-ext-user-bubble-row', dataset: { testid: 'agy-lab-bot-pending-user' } },
          el('div', { className: 'pt-ext-user-bubble-frame' },
            el('div', { className: 'pt-ext-user-bubble-inner' }, pendingUserText))));
      }
      if (streamingText) {
        nodes.push(el('div', { className: 'agy-lab-bot-assistant', dataset: { testid: 'agy-lab-bot-streaming' } },
          el('div', { className: 'agy-lab-md-fallback' }, streamingText),
          el('span', { className: 'agy-lab-stream-caret', 'aria-hidden': 'true' })));
      }
      feedEl.replaceChildren(...nodes);
      feedEl.dataset.rendercount = String(messages.length);
      feedEl.dataset.firstid = messages[0]?.messageId || '';
      const newHeight = feedScroll.scrollHeight || 0;
      const addedEarlier = messages.length > previousCount && previousFirst && (messages[0]?.messageId || '') !== previousFirst;
      if (addedEarlier) feedScroll.scrollTop = previousTop + Math.max(0, newHeight - previousHeight);
      else if (wasNearBottom || sending || pendingUserText || streamingText) feedScroll.scrollTop = newHeight;
      else feedScroll.scrollTop = previousTop;
      if (typeof feedEl.scrollTop === 'number') feedEl.scrollTop = feedScroll.scrollTop;
    }

    function buildChannelCard(type, title, fields) {
      const ch = (channels.channels && channels.channels[type]) || {};
      const inputs = {};
      const modeDef = fields.find(def => def.key === 'mode');
      let activeMode = modeDef ? String(ch.mode || modeDef.options?.[0]?.value || '') : '';
      const fieldRows = fields.map(def => {
        const value = def.type === 'select'
          ? String(ch[def.key] ?? def.options?.[0]?.value ?? '')
          : Array.isArray(ch[def.key])
            ? (ch[def.key] || []).join(', ')
            : (def.secret ? '' : String(ch[def.key] ?? ''));
        let input;
        if (def.type === 'select') {
          input = el('select', { className: 'agy-lab-input' });
          for (const opt of def.options || []) input.append(new Option(opt.label, opt.value));
          input.value = value;
          if (def.key === 'mode') {
            input.addEventListener('change', () => {
              activeMode = input.value;
              syncFieldVisibility();
            });
          }
        } else {
          input = el('input', {
            type: def.secret ? 'password' : 'text',
            className: 'agy-lab-input',
            value,
            placeholder: def.secret
              ? (ch[def.placeholderKey] ? txt('已保存', 'Saved') : def.placeholder)
              : def.placeholder,
          });
        }
        inputs[def.key] = input;
        const row = el('label', { className: 'agy-lab-channel-field' },
          el('span', { className: 'agy-lab-channel-label' }, def.label), input);
        return { def, row };
      });
      function syncFieldVisibility() {
        for (const { def, row } of fieldRows) {
          row.hidden = Array.isArray(def.modes) && def.modes.length > 0 && Boolean(activeMode)
            && !def.modes.includes(activeMode);
        }
      }
      syncFieldVisibility();
      const rows = fieldRows.map(entry => entry.row);
      const dot = el('span', { className: 'agy-lab-clone-dot', style: { background: ch.connected ? 'var(--lab-success)' : 'var(--lab-muted)' } });
      const enabledBox = el('input', {
        type: 'checkbox',
        checked: Boolean(ch.enabled),
        onChange: () => {
          void api.botChannelToggle(type, enabledBox.checked)
            .then(() => refreshChannels())
            .catch(error => { settingsStatus.textContent = cleanError(error); });
        },
      });
      const saveBtn = btn(txt('保存', 'Save'), () => {
        const patch = {};
        for (const def of fields) {
          if (Array.isArray(def.modes) && def.modes.length > 0 && activeMode && !def.modes.includes(activeMode)) continue;
          const raw = inputs[def.key].value.trim();
          if (def.secret) { if (raw) patch[def.key] = raw; }
          else if (Array.isArray(ch[def.key])) patch[def.key] = raw ? raw.split(/[,\s]+/).filter(Boolean) : [];
          else if (raw) patch[def.key] = raw;
        }
        if (modeDef) patch.mode = activeMode;
        void api.botChannelSave(type, patch)
          .then(() => { settingsStatus.textContent = `${title} ✓`; return refreshChannels(); })
          .catch(error => { settingsStatus.textContent = cleanError(error); });
      }, 'ghost');
      const testBtn = btn(txt('测试', 'Test'), () => {
        settingsStatus.textContent = txt(`测试 ${title}…`, `Testing ${title}…`);
        void api.botChannelTest(type)
          .then(res => { settingsStatus.textContent = `${title} ✓${res?.botUsername ? ` (@${res.botUsername})` : ''}`; })
          .catch(error => { settingsStatus.textContent = cleanError(error); });
      }, 'ghost');
      return el('div', { className: 'agy-lab-channel-card' },
        el('div', { className: 'agy-lab-channel-head' },
          el('div', { className: 'agy-lab-clone-identity' }, dot, el('span', { className: 'agy-lab-channel-name' }, title)),
          el('div', { className: 'agy-lab-toolbar' },
            el('label', { className: 'agy-lab-check' }, enabledBox, el('span', null, txt('启用', 'On'))))),
        el('details', { className: 'agy-lab-tool-details', open: Boolean(ch.enabled) },
          el('summary', { className: 'agy-lab-channel-trigger' }, title),
          el('div', { className: 'agy-lab-channel-form' },
            ...rows,
            el('div', { className: 'agy-lab-channel-actions' }, testBtn, saveBtn))));
    }

    function renderChannels() {
      const tgCard = buildChannelCard('telegram', 'Telegram', [
        { key: 'token', label: 'Bot Token', secret: true, placeholderKey: 'hasToken', placeholder: '123456:ABC…' },
        { key: 'allowedSenders', label: txt('允许的发送者 ID', 'Allowed sender IDs'), placeholder: '123456789' },
        { key: 'notifyChatIds', label: txt('通知 Chat ID', 'Notify chat IDs'), placeholder: '123456789' },
      ]);
      const fsCard = buildChannelCard('feishu', txt('飞书 / Lark', 'Feishu / Lark'), [
        { key: 'mode', type: 'select', label: txt('接入模式', 'Mode'), options: [
          { value: 'ws', label: txt('长连接（WebSocket）', 'Long connection (WebSocket)') },
          { value: 'webhook', label: 'Webhook' },
          { value: 'open-app', label: txt('本地回调（HTTP）', 'Local HTTP callback') },
        ] },
        { key: 'webhookUrl', label: 'Webhook URL', placeholder: 'https://open.feishu.cn/...', modes: ['webhook'] },
        { key: 'secret', label: txt('签名密钥', 'Webhook secret'), secret: true, placeholderKey: 'hasSecret', placeholder: txt('可选', 'Optional'), modes: ['webhook'] },
        { key: 'appId', label: 'App ID', placeholder: 'cli_xxx', modes: ['ws', 'open-app'] },
        { key: 'appSecret', label: 'App Secret', secret: true, placeholderKey: 'hasAppSecret', placeholder: 'cli_xxx', modes: ['ws', 'open-app'] },
        { key: 'verificationToken', label: 'Verification Token', secret: true, placeholderKey: 'hasVerificationToken', placeholder: txt('事件校验', 'Verify'), modes: ['open-app'] },
        { key: 'listenPort', label: txt('本地端口（0 关闭）', 'Port (0 off)'), placeholder: '0', modes: ['open-app'] },
        { key: 'allowedSenders', label: txt('允许的 open_id', 'Allowed open_ids'), placeholder: 'ou_xxx', modes: ['ws', 'open-app'] },
        { key: 'notifyChatIds', label: txt('通知 Chat ID', 'Notify chat IDs'), placeholder: 'oc_xxx', modes: ['ws', 'open-app'] },
      ]);
      channelsWrap.replaceChildren(tgCard, fsCard);
    }

    async function refreshChannels() {
      if (destroyed) return;
      try {
        channels = await api.botChannelsState();
        renderChannels();
      } catch (error) {
        settingsStatus.textContent = cleanError(error);
      }
    }

    function mountTasksIfNeeded() {
      if (view !== 'tasks' || tasksMount || typeof ui.mountBotTasksView !== 'function') return;
      tasksMount = ui.mountBotTasksView(tasksHost, { api, lang, getClones });
    }

    function unmountTasks() {
      try { tasksMount?.destroy?.(); } catch { /* ignore */ }
      tasksMount = null;
    }

    function mountMemoryIfNeeded() {
      if (memoryMount || typeof ui.mountBotMemoryPanel !== 'function') return;
      memoryMount = ui.mountBotMemoryPanel(memoryHost, {
        api, txt,
        onSessionCreated: next => { if (next) state = next; switchView('chat'); },
        onChanged: () => { void refresh(); },
      });
    }

    function renderViews() {
      chatView.hidden = view !== 'chat';
      tasksView.hidden = view !== 'tasks';
      settingsView.hidden = view !== 'settings';
      if (view === 'tasks') mountTasksIfNeeded();
      else unmountTasks();
      if (view === 'settings') { mountMemoryIfNeeded(); memoryMount?.refresh?.(); void refreshChannels(); }
      if (view === 'chat') { renderModelMenu(); renderChat(); renderInline(); }
      syncUsage();
    }

    function switchView(next) {
      const target = normalizeView(next);
      if (target !== 'chat') usageController?.closePopover?.();
      view = target;
      onViewChange?.(view);
      renderViews();
    }

    async function handleStop() {
      const reqId = activeRequestId || undefined;
      const sid = state.activeSessionId || undefined;
      try {
        await api.botAbort?.(reqId ? { ...(sid ? { sessionId: sid } : {}), requestId: reqId } : undefined);
      } catch { /* ignore */ }
    }

    async function submitSend(text, extra = {}) {
      if (sending || destroyed) return;
      const clean = String(text || '').trim();
      if (!clean) return;
      const requestId = extra.requestId || `req-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const sessionId = state.activeSessionId || '';
      const referenceIds = Array.isArray(extra.referenceIds)
        ? extra.referenceIds.slice()
        : (historyUi ? historyUi.getReferenceIds() : []);
      activeRequestId = requestId;
      sending = true;
      pendingUserText = clean;
      streamingText = '';
      statusEl.textContent = txt('处理中…', 'Working…');
      if (!extra.fromAuth) { inputEl.value = ''; resizeInput(); syncUsage(); }
      setProgress(null);
      pendingAuth = null;
      renderChat();
      renderInline();
      const clearSentInput = () => {
        if (inputEl.value.trim() === clean) { inputEl.value = ''; resizeInput(); syncUsage(); }
      };
      try {
        const result = await api.botSend(clean, undefined, {
          ...(sessionId ? { sessionId } : {}),
          requestId,
          ...(referenceIds.length ? { referenceIds } : {}),
          ...(extra.recipientChallenge ? { recipientChallenge: extra.recipientChallenge } : {}),
          ...(extra.recipientChoice ? { recipientChoice: extra.recipientChoice } : {}),
        });
        if (destroyed) return;
        if (result?.needsAuthorization) {
          pendingAuth = {
            ...result, sessionId: result.sessionId || sessionId, text: clean, referenceIds,
          };
          if (!inputEl.value.trim()) { inputEl.value = clean; resizeInput(); }
          statusEl.textContent = '';
          return;
        }
        if (result?.cancelled) {
          statusEl.textContent = '';
          return;
        }
        if (result?.localOnly) {
          const sid = sessionId || state.activeSessionId || '';
          const list = localReceipts.get(sid) || [];
          list.push({
            id: `local-u-${requestId}`, requestId, role: 'user', text: clean, localOnly: true, localState: 'done',
          }, {
            id: `local-a-${requestId}`, requestId, role: 'assistant', text: String(result.reply || ''),
            localOnly: true, localState: result.memoryDraft ? 'confirm-memory' : 'done',
            ...(result.memoryDraft ? { memoryDraft: result.memoryDraft } : {}),
          });
          while (list.length > 30) list.shift();
          localReceipts.set(sid, list);
          clearSentInput();
          statusEl.textContent = '';
          return;
        }
        clearSentInput();
        if (!result?.aborted && !result?.error && referenceIds.length) historyUi?.clearReferences();
        let refreshed = null;
        let refreshError = '';
        try { refreshed = await api.botState(); }
        catch (error) { refreshError = cleanError(error); }
        if (refreshError) {
          statusEl.textContent = txt(`发送已完成，但刷新对话失败：${refreshError}`, `Sent, but refreshing the conversation failed: ${refreshError}`);
        } else if (refreshed && typeof refreshed === 'object') {
          const reflected = Array.isArray(refreshed.messages)
            && refreshed.messages.some(item => item.requestId === requestId || (item.role === 'user' && item.text === clean));
          const hasHistory = Boolean(refreshed.history && typeof refreshed.history === 'object');
          if (reflected || hasHistory) {
            state = refreshed;
          } else {
            const now = new Date().toISOString();
            state = {
              ...refreshed,
              messages: [...(refreshed.messages || []),
                { role: 'user', text: clean, timestamp: now, requestId },
                { role: 'assistant', text: result?.reply || '', timestamp: now, requestId,
                  ...(Array.isArray(result?.toolTrace) && result.toolTrace.length ? { toolTrace: result.toolTrace } : {}) }],
            };
          }
          statusEl.textContent = '';
        } else {
          statusEl.textContent = txt('发送已完成，但未获取到最新对话状态。', 'Sent, but the latest conversation state could not be loaded.');
        }
        syncUsage();
      } catch (error) {
        statusEl.textContent = cleanError(error);
        if (!inputEl.value.trim()) { inputEl.value = clean; resizeInput(); }
      } finally {
        activeRequestId = '';
        pendingUserText = '';
        streamingText = '';
        sending = false;
        setProgress(null);
        if (!destroyed) { renderChat(); renderInline(); syncUsage(); }
      }
    }

    async function handleSend() {
      if (sending || destroyed) return;
      const text = inputEl.value.trim();
      if (!text) return;
      await submitSend(text);
    }

    async function refresh() {
      if (destroyed) return;
      try {
        state = await api.botState();
        const alive = new Set((state.sessions || []).map(session => session.id));
        for (const id of [...localReceipts.keys()]) {
          if (!alive.has(id)) localReceipts.delete(id);
        }
        if (pendingAuth && !alive.has(pendingAuth.sessionId)) pendingAuth = null;
        if (deleteConfirm && !alive.has(deleteConfirm.sessionId)) deleteConfirm = null;
        const cfg = state.config || {};
        autoBox.checked = cfg.autoNotifyEvents !== false;
        thresholdMenu.setValue(String(cfg.quotaAlertThreshold ?? 0.1));
        renderViews();
      } catch (error) {
        statusEl.textContent = cleanError(error);
      }
    }

    const onHistoryKey = event => {
      if (destroyed || event?.key !== 'Escape' || event.defaultPrevented) return;
      const current = historyUi?.getState();
      if (!current || (!current.search.open && !current.reader.open)) return;
      event.preventDefault?.();
      if (current.reader.open) historyUi.closeSource();
      else historyUi.closeSearch();
    };
    document.addEventListener?.('keydown', onHistoryKey);
    const offEvent = api.onBotEvent?.(event => {
      if (!event || destroyed) return;
      if (event.type === 'state_changed') {
        void refresh();
        return;
      }
      if (String(event.type || '').startsWith('task_') || event.type === 'quota_alert') {
        state.events = [...(state.events || []), event];
        renderAlerts();
        return;
      }
      if (event.source !== 'bot' || event.channel !== 'desktop') return;
      const matches = Boolean(sending && activeRequestId && event.requestId === activeRequestId
        && (!event.sessionId || event.sessionId === state.activeSessionId));
      if (matches && event.type === 'tool_call') { setProgress({ kind: 'tool_call', name: event.name }); return; }
      if (matches && event.type === 'tool_result') { setProgress({ kind: 'tool_result', name: event.name, ok: event.ok }); return; }
      if (matches && event.type === 'summary_progress') {
        if (event.status === 'running' || event.status === 'done') {
          setProgress({ kind: 'summary', status: event.status, startSeq: event.startSeq, endSeq: event.endSeq });
        } else if (event.status === 'failed') {
          setProgress({ kind: 'summary', status: 'failed' });
        }
        return;
      }
      if (event.type === 'stream_delta') {
        if (matches) {
          streamingText += String(event.delta || '');
          renderChat();
        }
        return;
      }
      if (event.type === 'stream_reset') {
        if (matches) {
          streamingText = '';
          renderChat();
        }
        return;
      }
    }) || null;
    const offChannels = api.onBotChannelsChange?.(() => { if (view === 'settings') void refreshChannels(); }) || null;
    void refresh();

    return {
      destroy() {
        destroyed = true;
        try { usageMount?.dispose?.(); } catch { /* ignore */ }
        usageMount = null;
        try { usageController?.dispose?.(); } catch { /* ignore */ }
        unmountTasks();
        try { memoryMount?.destroy?.(); } catch { /* ignore */ }
        memoryMount = null;
        try { offEvent?.(); } catch { /* ignore */ }
        try { document.removeEventListener?.('keydown', onHistoryKey); } catch { /* ignore */ }
        try { offChannels?.(); } catch { /* ignore */ }
        try { historyHosts?.earlier.dispose?.(); historyHosts?.references.dispose?.(); historyHosts?.overlay.dispose?.(); } catch { /* ignore */ }
        effortMenu.destroy();
        try { modelMenu.destroy?.(); } catch { /* ignore */ }
        try { sessionMenu.destroy?.(); } catch { /* ignore */ }
        try { thresholdMenu.destroy?.(); } catch { /* ignore */ }
        root.remove();
      },
      refresh,
      setView: switchView,
    };
  }

  Object.assign(ui, { mountBotPanel });
})();
