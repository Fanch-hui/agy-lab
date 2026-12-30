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
    let view = normalizeView(activeView);
    let state = { config: { connectionId: '' }, connections: [], messages: [], events: [] };
    let channels = { channels: { telegram: {}, feishu: {} }, audit: [] };
    let tasksMount = null;

    const root = el('div', { className: 'agy-lab-ui agy-lab-stack agy-lab-bot-root', dataset: { testid: 'agy-lab-bot-section' } });
    const statusEl = el('div', { className: 'agy-lab-status', role: 'status' });

    // Chat view
    const modelMenu = menuSelect({
      value: '',
      options: [{ value: '', label: txt('仅命令模式', 'Commands only') }],
      placeholder: txt('仅命令模式', 'Commands only'),
      ariaLabel: txt('Bot 模型', 'Bot model'),
      title: txt('选择主控 Bot 使用的模型', 'Select model for Master Bot'),
      placement: 'top',
      onChange: value => {
        void api.botConfig({ connectionId: value || null }).then(next => { state = { ...state, ...next }; })
          .catch(error => { statusEl.textContent = cleanError(error); });
      },
    });
    modelMenu.element.dataset.testid = 'agy-lab-bot-model-menu';

    const clearBtn = btn(icon(TRASH_ICON, 14), () => {
      void api.botClear().then(next => { state = next; renderChat(); })
        .catch(error => { statusEl.textContent = cleanError(error); });
    }, 'ghost icon', {
      title: txt('清空对话', 'Clear conversation'),
      'aria-label': txt('清空对话', 'Clear conversation'),
      dataset: { testid: 'agy-lab-bot-clear' },
    });

    const feedEl = el('div', { className: 'agy-lab-bot-feed', dataset: { testid: 'agy-lab-bot-feed' } });
    const feedScroll = el('div', { className: 'agy-lab-bot-scroll-stage' }, feedEl);
    const progressEl = el('div', { className: 'agy-lab-bot-progress', hidden: true, dataset: { testid: 'agy-lab-bot-progress' } });

    const inputEl = el('textarea', {
      rows: 1,
      className: 'pt-subws-input agy-lab-bot-input',
      placeholder: txt('跟 AGY Bot 说要做什么…', 'Ask AGY Bot anything…'),
      'aria-label': txt('跟 AGY Bot 对话', 'Message AGY Bot'),
      onInput: () => resizeInput(),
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

    const sendBtn = btn(icon(SEND_ICON, 15), () => void handleSend(), 'primary agy-lab-send-btn pt-subws-send-btn', {
      title: txt('发送', 'Send'),
      'aria-label': txt('发送', 'Send'),
      dataset: { testid: 'agy-lab-bot-send' },
    });

    const composerCard = el('div', { className: 'pt-subws-composer' },
      inputEl,
      el('div', { className: 'pt-subws-composer-bar' },
        el('div', { className: 'pt-subws-composer-meta' }, modelMenu.element),
        el('div', { className: 'pt-subws-composer-actions' }, clearBtn, sendBtn)));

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
      el('div', { className: 'agy-lab-bot-dock-inner' }, progressEl, composerCard));
    const chatView = el('div', { className: 'agy-lab-bot-view agy-lab-bot-console' }, feedScroll, composerDock);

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
    const roundsMenu = menuSelect({
      value: '6',
      options: ['4', '6', '8', '12'].map(n => ({ value: n, label: n })),
      onChange: value => void saveBotConfig({ maxToolRounds: Number(value) }),
    });
    const autoCard = el('div', { className: 'agy-lab-card' },
      el('div', { className: 'agy-lab-setting-row' }, el('span', null, txt('任务完成通知', 'Task completed alerts')), autoBox),
      el('div', { className: 'agy-lab-setting-row' }, el('span', null, txt('低额度预警阈值', 'Low quota alert')), thresholdMenu.element),
      el('div', { className: 'agy-lab-setting-row' }, el('span', null, txt('最大工具轮次', 'Max tool rounds')), roundsMenu.element));
    const channelsWrap = el('div', { className: 'agy-lab-channels-card', dataset: { testid: 'agy-lab-bot-channels-wrap' } });
    const settingsStatus = el('div', { className: 'agy-lab-status', role: 'status' });
    const settingsView = el('div', { className: 'agy-lab-main-view agy-lab-bot-view agy-lab-bot-scroll', hidden: true },
      el('div', { className: 'agy-lab-view-head' },
        el('h2', { className: 'agy-lab-view-title' }, txt('Bot 设置', 'Bot settings')),
        btn([icon(BACK_ICON, 14), el('span', null, txt('返回对话', 'Back to chat'))], () => switchView('chat'), 'ghost')),
      settingsStatus,
      el('div', { className: 'agy-lab-settings-stack' }, autoCard, channelsWrap));

    // Tasks view
    const tasksHost = el('div', { className: 'agy-lab-tasks-host' });
    const tasksView = el('div', { className: 'agy-lab-main-view agy-lab-bot-view agy-lab-bot-scroll', hidden: true },
      el('div', { className: 'agy-lab-view-head' },
        el('h2', { className: 'agy-lab-view-title' }, txt('任务', 'Tasks')),
        btn([icon(BACK_ICON, 14), el('span', null, txt('返回对话', 'Back to chat'))], () => switchView('chat'), 'ghost')),
      tasksHost);

    root.append(statusEl, chatView, tasksView, settingsView);
    container.replaceChildren(root);

    function setProgress(step) {
      if (!step) {
        progressEl.hidden = true;
        progressEl.replaceChildren();
        return;
      }
      progressEl.hidden = false;
      const label = step.kind === 'tool_call'
        ? `${txt('正在调用', 'Running')} ${step.name}…`
        : `${step.ok ? '✓' : '✗'} ${step.name}`;
      progressEl.replaceChildren(el('span', {
        className: 'agy-lab-bot-step',
        dataset: { tone: step.kind === 'tool_result' && !step.ok ? 'error' : 'active' },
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
          actions.push(btn(txt('打开', 'Open'), () => { void api.cloneFocus(t.cloneId).catch(() => {}); }, 'ghost'));
        }
        return el('div', { className: 'agy-lab-tool-row', dataset: { ok: String(Boolean(t.ok)) } },
          el('span', { className: 'agy-lab-tool-row-ico' }, t.ok ? '✓' : '✗'),
          el('span', { className: 'agy-lab-tool-row-name' }, t.name),
          t.cloneId ? el('span', { className: 'agy-lab-tool-row-clone' }, t.cloneId) : null,
          actions.length ? el('div', { className: 'agy-lab-toolbar' }, actions) : null);
      });
      return el('details', { className: 'agy-lab-tool-details' },
        el('summary', { className: 'pt-subws-k0-think' }, txt(`已执行 ${trace.length} 个操作`, `${trace.length} actions`)),
        el('div', { className: 'agy-lab-tool-list' }, ...rows));
    }

    function renderChat() {
      const messages = state.messages || [];
      const hasMessages = messages.length > 0;
      clearBtn.disabled = !hasMessages;
      sendBtn.disabled = sending;
      if (!hasMessages) {
        feedEl.dataset.empty = 'true';
        feedEl.replaceChildren(emptyHeroEl);
        feedScroll.scrollTop = 0;
        feedEl.scrollTop = 0;
        return;
      }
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
      feedEl.replaceChildren(...nodes);
      feedScroll.scrollTop = feedScroll.scrollHeight;
      feedEl.scrollTop = feedEl.scrollHeight;
    }

    function buildChannelCard(type, title, fields) {
      const ch = (channels.channels && channels.channels[type]) || {};
      const inputs = {};
      const rows = fields.map(def => {
        const value = Array.isArray(ch[def.key])
          ? (ch[def.key] || []).join(', ')
          : (def.secret ? '' : String(ch[def.key] ?? ''));
        const input = el('input', {
          type: def.secret ? 'password' : 'text',
          className: 'agy-lab-input',
          value,
          placeholder: def.secret
            ? (ch[def.placeholderKey] ? txt('已保存', 'Saved') : def.placeholder)
            : def.placeholder,
        });
        inputs[def.key] = input;
        return el('label', { className: 'agy-lab-channel-field' },
          el('span', { className: 'agy-lab-channel-label' }, def.label), input);
      });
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
          const raw = inputs[def.key].value.trim();
          if (def.secret) { if (raw) patch[def.key] = raw; }
          else if (Array.isArray(ch[def.key])) patch[def.key] = raw ? raw.split(/[,\s]+/).filter(Boolean) : [];
          else if (raw) patch[def.key] = raw;
        }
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
        { key: 'mode', label: txt('模式（webhook / open-app）', 'Mode'), placeholder: 'webhook' },
        { key: 'webhookUrl', label: 'Webhook URL', placeholder: 'https://open.feishu.cn/...' },
        { key: 'secret', label: txt('签名密钥', 'Webhook secret'), secret: true, placeholderKey: 'hasSecret', placeholder: txt('可选', 'Optional') },
        { key: 'appId', label: 'App ID', placeholder: 'open-app' },
        { key: 'appSecret', label: 'App Secret', secret: true, placeholderKey: 'hasAppSecret', placeholder: 'open-app' },
        { key: 'verificationToken', label: 'Verification Token', secret: true, placeholderKey: 'hasVerificationToken', placeholder: txt('事件校验', 'Verify') },
        { key: 'listenPort', label: txt('本地端口（0 关闭）', 'Port (0 off)'), placeholder: '0' },
        { key: 'allowedSenders', label: txt('允许的 open_id', 'Allowed open_ids'), placeholder: 'ou_xxx' },
        { key: 'notifyChatIds', label: txt('通知 Chat ID', 'Notify chat IDs'), placeholder: 'oc_xxx' },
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

    function renderViews() {
      chatView.hidden = view !== 'chat';
      tasksView.hidden = view !== 'tasks';
      settingsView.hidden = view !== 'settings';
      if (view === 'tasks') mountTasksIfNeeded();
      else unmountTasks();
      if (view === 'settings') void refreshChannels();
      if (view === 'chat') { renderModelMenu(); renderChat(); }
    }

    function switchView(next) {
      view = normalizeView(next);
      onViewChange?.(view);
      renderViews();
    }

    async function handleSend() {
      if (sending || destroyed) return;
      const text = inputEl.value.trim();
      if (!text) return;
      sending = true;
      sendBtn.disabled = true;
      statusEl.textContent = txt('处理中…', 'Working…');
      inputEl.value = '';
      resizeInput();
      setProgress(null);
      try {
        const result = await api.botSend(text);
        state.messages = [...(state.messages || []),
          { role: 'user', text, timestamp: new Date().toISOString() },
          {
            role: 'assistant',
            text: result?.reply || '',
            timestamp: new Date().toISOString(),
            ...(Array.isArray(result?.toolTrace) && result.toolTrace.length ? {
              toolTrace: result.toolTrace.map(t => ({
                name: t.name, ok: t.ok, cloneId: t.cloneId, conversationId: t.conversationId,
              })),
            } : {}),
          }];
        statusEl.textContent = '';
        renderChat();
      } catch (error) {
        statusEl.textContent = cleanError(error);
      } finally {
        sending = false;
        sendBtn.disabled = false;
        setProgress(null);
      }
    }

    async function refresh() {
      if (destroyed) return;
      try {
        state = await api.botState();
        const cfg = state.config || {};
        autoBox.checked = cfg.autoNotifyEvents !== false;
        thresholdMenu.setValue(String(cfg.quotaAlertThreshold ?? 0.1));
        roundsMenu.setValue(String(cfg.maxToolRounds ?? 6));
        renderViews();
      } catch (error) {
        statusEl.textContent = cleanError(error);
      }
    }

    const offEvent = api.onBotEvent?.(event => {
      if (!event || destroyed) return;
      if (sending && event.type === 'tool_call') { setProgress({ kind: 'tool_call', name: event.name }); return; }
      if (sending && event.type === 'tool_result') { setProgress({ kind: 'tool_result', name: event.name, ok: event.ok }); return; }
      if (event.type.startsWith('task_') || event.type === 'quota_alert') {
        state.events = [...(state.events || []), event];
      }
    }) || null;
    const offChannels = api.onBotChannelsChange?.(() => { if (view === 'settings') void refreshChannels(); }) || null;
    void refresh();

    return {
      destroy() {
        destroyed = true;
        unmountTasks();
        try { offEvent?.(); } catch { /* ignore */ }
        try { offChannels?.(); } catch { /* ignore */ }
        try { modelMenu.destroy?.(); } catch { /* ignore */ }
        try { thresholdMenu.destroy?.(); } catch { /* ignore */ }
        try { roundsMenu.destroy?.(); } catch { /* ignore */ }
        root.remove();
      },
      refresh,
      setView: switchView,
    };
  }

  Object.assign(ui, { mountBotPanel });
})();
