'use strict';

// Master Bot workspace panel: 3 views (Console / Tasks / Channels) styled to match
// AGY Lab's native conversation canvas with model selection, tool traces, quick chips,
// a floating rounded composer, automation rules, and remote IM channels.
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { el, btn, cleanError, makeText, svgIcon } = ui;

  const SEND_ICON = ['M12 19V5', 'M5 12l7-7 7 7'];
  const SLIDERS_ICON = ['M4 21v-7', 'M4 10V3', 'M12 21v-9', 'M12 8V3', 'M20 21v-5', 'M20 12V3', 'M2 14h4', 'M10 8h4', 'M18 16h4'];
  const TRASH_ICON = ['M3 6h18', 'M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2', 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6'];
  const BOT_ICON = ['M12 3v3', 'M7 8h10a3 3 0 0 1 3 3v5a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3v-5a3 3 0 0 1 3-3z', 'M9 13h.01', 'M15 13h.01'];

  function icon(paths, size = 14) {
    if (typeof svgIcon === 'function') return svgIcon(paths, size);
    return el('span', { 'aria-hidden': 'true' });
  }

  function formatEventLine(event, txt) {
    const changes = {
      task_ended: txt('执行结束，待核对', 'Ended, check result'), task_failed: txt('执行失败', 'Failed'),
      task_review: txt('待验收', 'Review'), task_cancelled: txt('已取消', 'Cancelled'),
      task_waiting: txt('等待处理', 'Waiting'), task_stalled: txt('暂无进展', 'Stalled'),
      task_uncertain: txt('待核对', 'Check status'), task_queued: txt('已排队', 'Queued'),
    };
    if (changes[event.type]) return changes[event.type] + ' · ' + (event.title || event.conversationId);
    if (event.type === 'task_completed') {
      return `${txt('任务完成', 'Task done')} · ${event.cloneName || event.cloneId} · ${event.title || event.conversationId}`;
    }
    if (event.type === 'quota_alert') {
      return `${txt('额度提醒', 'Quota alert')} · ${event.email} (${event.remainingPercent}%) · ${event.cloneLabel || event.cloneId}`;
    }
    return '';
  }

  function mountBotPanel(container, {
    api = ui.createLabApi(),
    lang = 'zh-CN',
    activeView = 'console',
    onViewChange = null,
    getClones = () => [],
  } = {}) {
    if (!api || typeof api.botState !== 'function') {
      return { destroy() {}, refresh() {} };
    }
    const txt = makeText(lang);
    let destroyed = false;
    let sending = false;
    let view = activeView;
    let state = { config: { connectionId: null }, connections: [], messages: [], events: [] };
    let channels = { channels: { telegram: {}, feishu: {} }, audit: [] };
    let projects = [];
    let tasksMount = null;
    let optionsOpen = false;

    const root = el('div', { className: 'agy-lab-ui agy-lab-stack agy-lab-bot-root', dataset: { testid: 'agy-lab-bot-section' } });
    const statusEl = el('div', { className: 'agy-lab-status', role: 'status' });

    // Console view nodes
    const modelSelect = el('select', {
      className: 'agy-lab-composer-pill-select agy-lab-bot-model',
      'aria-label': txt('Bot 模型', 'Bot model'),
      title: txt('选择主控 Bot 使用的模型', 'Select model for Master Bot'),
      onChange: () => {
        const value = modelSelect.value || null;
        void api.botConfig({ connectionId: value }).then(next => { state = { ...state, ...next }; })
          .catch(error => { statusEl.textContent = cleanError(error); });
      },
    });
    const clearBtn = btn(icon(TRASH_ICON, 14), () => {
      void api.botClear().then(next => { state = next; renderConsole(); })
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
      className: 'agy-lab-bot-input',
      placeholder: txt('向主控 Bot 下达指令，或输入 /help…', 'Message Master Bot, or type /help…'),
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
        inputEl.style.height = `${Math.min(160, Math.max(44, inputEl.scrollHeight))}px`;
      }
    }
    const sendBtn = btn(icon(SEND_ICON, 15), () => void handleSend(), 'primary agy-lab-send-btn', {
      title: txt('发送', 'Send'),
      'aria-label': txt('发送', 'Send'),
      dataset: { testid: 'agy-lab-bot-send' },
    });

    const targetSelect = el('select', {
      className: 'agy-lab-composer-pill-select',
      'aria-label': txt('目标分身', 'Target clone'),
      dataset: { testid: 'agy-lab-composer-target' },
    }, el('option', { value: 'auto' }, txt('自动分身', 'Auto clone')));
    const projectSelect = el('select', {
      className: 'agy-lab-composer-pill-select',
      'aria-label': txt('项目', 'Project'),
      dataset: { testid: 'agy-lab-composer-project' },
      onChange: () => renderComposerOptions(),
    }, el('option', { value: '' }, txt('项目', 'Project')));

    const worktreeBox = el('input', {
      type: 'checkbox',
      disabled: true,
      onChange: () => { syncOptionsIndicator(); },
    });
    const worktreeLabel = el('label', { className: 'agy-lab-check agy-lab-composer-wt' }, worktreeBox, el('span', null, 'Worktree'));
    const checkInput = el('input', {
      className: 'agy-lab-input',
      placeholder: txt('验收命令，例如 npm test', 'Check, e.g. npm test'),
      onInput: () => syncOptionsIndicator(),
    });
    const transfer = el('input', { type: 'checkbox', onChange: () => syncOptionsIndicator() });
    const dependencyList = el('div', { className: 'agy-lab-stack' });
    const dependencies = new Set();

    async function loadDependencies() {
      try {
        const { jobs = [] } = await api.botState();
        if (destroyed) return;
        dependencyList.replaceChildren(...jobs.filter(j => j.status !== 'cancelled').reverse().map(j => {
          const box = el('input', {
            type: 'checkbox',
            checked: dependencies.has(j.id),
            onChange: () => {
              if (box.checked) dependencies.add(j.id);
              else dependencies.delete(j.id);
              syncOptionsIndicator();
            },
          });
          return el('label', { className: 'agy-lab-check' }, box, j.title);
        }));
      } catch (error) { statusEl.textContent = cleanError(error); }
    }

    const prereqs = el('details', { onToggle: () => { if (prereqs.open) void loadDependencies(); } },
      el('summary', null, txt('等待前置任务验收', 'Wait for prerequisite acceptance')), dependencyList);
    const optionsPanel = el('div', { className: 'agy-lab-composer-options', hidden: true, dataset: { testid: 'agy-lab-composer-options' } },
      el('div', { className: 'agy-lab-composer-opt-toggles' },
        worktreeLabel,
        el('label', { className: 'agy-lab-check agy-lab-composer-wt' }, transfer,
          el('span', null, txt('额度耗尽失败自动接力一次', 'Auto-handoff once on quota exhaustion')))),
      checkInput,
      prereqs);
    const optionsToggleBtn = btn(icon(SLIDERS_ICON, 14), () => {
      optionsOpen = !optionsOpen;
      syncOptionsIndicator();
      if (optionsOpen && prereqs.open) void loadDependencies();
    }, 'ghost icon agy-lab-composer-opt-btn', {
      title: txt('前置任务、验收与接力', 'Dependencies, checks & handoff'),
      'aria-label': txt('派发选项', 'Dispatch options'),
      dataset: { testid: 'agy-lab-composer-options-toggle' },
    });

    function syncOptionsIndicator() {
      const active = Boolean(
        (projectSelect.value && worktreeBox.checked)
        || transfer.checked
        || checkInput.value.trim()
        || dependencies.size > 0
      );
      optionsToggleBtn.dataset.active = String(active);
      optionsToggleBtn.setAttribute('aria-expanded', String(optionsOpen));
      optionsPanel.hidden = !optionsOpen;
    }

    const directBtn = btn(txt('直派', 'Direct'), () => void handleDirectDispatch(), 'ghost agy-lab-direct-btn', {
      title: txt('不经过模型，直接派发任务到目标分身', 'Dispatch directly without LLM'),
    });

    const composerFooter = el('div', { className: 'agy-lab-composer-footer' },
      el('div', { className: 'agy-lab-composer-tools' }, modelSelect, targetSelect, projectSelect, optionsToggleBtn),
      el('div', { className: 'agy-lab-composer-actions' }, clearBtn, directBtn, sendBtn));
    const composerCard = el('div', { className: 'agy-lab-bot-composer-card' },
      el('div', { className: 'agy-lab-bot-input-wrap' }, inputEl),
      optionsPanel,
      composerFooter);

    function buildChips(variant) {
      const list = [
        [txt('汇总', 'Report'), '/report'],
        [txt('巡检', 'Status'), '/status'],
        [txt('额度', 'Quota'), '/quota'],
        [txt('任务', 'Tasks'), '/tasks'],
        [txt('同步', 'Sync'), '/sync'],
      ];
      return list.map(([label, cmd]) => btn(label, () => {
        inputEl.value = cmd;
        resizeInput();
        void handleSend();
      }, variant));
    }

    const emptyHeroEl = el('div', { className: 'agy-lab-bot-hero' },
      el('div', { className: 'agy-lab-bot-hero-icon' }, icon(BOT_ICON, 20)),
      el('h2', { className: 'agy-lab-bot-hero-title' }, txt('主控 Bot', 'Master Bot')),
      el('div', { className: 'agy-lab-bot-hero-chips' }, ...buildChips('chip')));
    const dockChipsEl = el('div', { className: 'agy-lab-bot-chips' }, ...buildChips('chip compact'));
    const composerDock = el('div', { className: 'agy-lab-bot-dock' },
      el('div', { className: 'agy-lab-bot-dock-inner' }, progressEl, dockChipsEl, composerCard));
    const consoleView = el('div', { className: 'agy-lab-bot-view agy-lab-bot-console' },
      feedScroll, composerDock);

    // Channels & automation view nodes
    const autoBox = el('input', {
      type: 'checkbox',
      onChange: () => void saveBotConfig({ autoNotifyEvents: autoBox.checked }),
    });
    const thresholdSelect = el('select', {
      className: 'agy-lab-select',
      onChange: () => void saveBotConfig({ quotaAlertThreshold: Number(thresholdSelect.value) }),
    },
    new Option('10%', '0.1'), new Option('20%', '0.2'), new Option('30%', '0.3'));
    const roundsSelect = el('select', {
      className: 'agy-lab-select',
      onChange: () => void saveBotConfig({ maxToolRounds: Number(roundsSelect.value) }),
    },
    ...[4, 6, 8, 12].map(n => new Option(String(n), String(n))));
    const autoCard = el('section', { className: 'agy-lab-card' },
      el('div', { className: 'agy-lab-card-head' }, el('h2', { className: 'agy-lab-card-title' }, txt('自动化规则', 'Automation'))),
      el('div', { className: 'agy-lab-row agy-lab-row-between' },
        el('label', { className: 'agy-lab-check' }, autoBox, el('span', null, txt('任务完成通知', 'Task completed alerts'))), null),
      el('div', { className: 'agy-lab-row agy-lab-field' }, el('span', null, txt('低额度预警阈值', 'Low quota alert')), thresholdSelect),
      el('div', { className: 'agy-lab-row agy-lab-field' }, el('span', null, txt('最大工具轮次', 'Max tool rounds')), roundsSelect));
    const eventsEl = el('div', { className: 'agy-lab-stack', dataset: { testid: 'agy-lab-bot-events' } });
    const auditEl = el('div', { className: 'agy-lab-bot-audit' });
    const drawerStatus = el('div', { className: 'agy-lab-status', role: 'status' });
    const channelsWrap = el('div', { className: 'agy-lab-stack', dataset: { testid: 'agy-lab-bot-channels-wrap' } });
    const channelsView = el('div', { className: 'agy-lab-stack agy-lab-bot-view agy-lab-bot-scroll', hidden: true },
      autoCard, eventsEl, channelsWrap, auditEl, drawerStatus);

    // Tasks view container
    const tasksHost = el('div', { className: 'agy-lab-stack agy-lab-bot-view agy-lab-bot-scroll', hidden: true });

    root.append(statusEl, consoleView, tasksHost, channelsView);
    container.replaceChildren(root);

    function setProgress(step) {
      if (!step) {
        progressEl.hidden = true;
        progressEl.replaceChildren();
        return;
      }
      progressEl.hidden = false;
      const label = step.kind === 'tool_call'
        ? `${txt('调用', 'Running')} ${step.name}…`
        : `${step.ok ? '✓' : '✗'} ${step.name}`;
      progressEl.replaceChildren(el('span', {
        className: 'agy-lab-bot-step',
        dataset: { tone: step.kind === 'tool_result' && !step.ok ? 'error' : 'active' },
      }, label));
    }

    async function saveBotConfig(patch) {
      try {
        state = { ...state, ...(await api.botConfig(patch)) };
        statusEl.textContent = txt('已保存。', 'Saved.');
      } catch (error) {
        statusEl.textContent = cleanError(error);
      }
    }

    function renderModelSelect() {
      const options = [el('option', { value: '' }, txt('仅命令模式', 'Commands only'))];
      for (const conn of (state.connections || [])) {
        options.push(el('option', {
          value: conn.id,
          selected: state.config?.connectionId === conn.id,
        }, conn.name || conn.model || conn.id));
      }
      modelSelect.replaceChildren(...options);
    }

    function renderComposerOptions() {
      const clones = getClones().filter(c => c.running && c.connected);
      const prevTarget = targetSelect.value || 'auto';
      targetSelect.replaceChildren(
        el('option', { value: 'auto' }, txt('自动分身', 'Auto clone')),
        ...clones.map(c => el('option', { value: c.id, selected: prevTarget === c.id }, c.name)),
      );
      const prevProj = projectSelect.value || '';
      projectSelect.replaceChildren(
        el('option', { value: '' }, txt('项目', 'Project')),
        ...projects.map(p => el('option', { value: p.id, selected: prevProj === p.id }, p.name)),
      );
      worktreeBox.disabled = !projectSelect.value;
      if (!projectSelect.value) worktreeBox.checked = false;
      syncOptionsIndicator();
    }

    function renderEvents() {
      if (!eventsEl) return;
      const list = (state.events || []).slice(-10).reverse();
      if (!list.length) { eventsEl.replaceChildren(); return; }
      eventsEl.replaceChildren(...list.map(ev => {
        const line = formatEventLine(ev, txt);
        if (!line) return null;
        const actions = [];
        if (ev.type.startsWith('task_') && ev.cloneId && ev.cloneId !== 'master' && typeof api.cloneFocus === 'function') {
          actions.push(btn(txt('聚焦', 'Focus'), () => { void api.cloneFocus(ev.cloneId).catch(() => {}); }, 'ghost'));
        } else if (ev.type === 'quota_alert') {
          actions.push(btn(txt('接力', 'Handoff'), () => {
            const label = ev.cloneLabel || ev.cloneId || '';
            inputEl.value = txt(
              `把 ${label} 上正在运行的任务接力给额度更充裕的空闲分身`,
              `Hand off the running task from ${label} to an idle clone with more quota`,
            );
            resizeInput();
            if (view !== 'console') switchView('console');
            inputEl.focus();
          }, 'ghost'));
        }
        return el('div', { className: 'agy-lab-bot-event' },
          el('span', { className: 'agy-lab-grow' }, line),
          actions.length ? el('div', { className: 'agy-lab-toolbar' }, actions) : null);
      }).filter(Boolean));
    }

    function renderToolPill(t) {
      const label = `${t.ok ? '✓' : '✗'} ${t.name}${t.cloneId ? ` · ${t.cloneId}` : ''}`;
      if (t.cloneId && typeof api.cloneFocus === 'function') {
        return el('button', {
          type: 'button',
          className: 'agy-lab-bot-tool-pill clickable',
          dataset: { ok: String(Boolean(t.ok)) },
          title: txt('聚焦分身', 'Focus clone'),
          onClick: () => { void api.cloneFocus(t.cloneId).catch(() => {}); },
        }, label);
      }
      return el('span', { className: 'agy-lab-bot-tool-pill', dataset: { ok: String(Boolean(t.ok)) } }, label);
    }

    function renderConsole() {
      const messages = state.messages || [];
      const hasMessages = messages.length > 0;
      clearBtn.disabled = !hasMessages;
      if (!hasMessages) {
        feedEl.dataset.empty = 'true';
        feedEl.replaceChildren(emptyHeroEl);
        dockChipsEl.hidden = true;
        feedScroll.scrollTop = 0;
        feedEl.scrollTop = 0;
      } else {
        feedEl.dataset.empty = 'false';
        dockChipsEl.hidden = false;
        const nodes = messages.map(msg => {
          const cls = msg.role === 'user' ? 'agy-lab-bot-msg user' : 'agy-lab-bot-msg assistant';
          const traceNodes = Array.isArray(msg.toolTrace) && msg.toolTrace.length
            ? el('div', { className: 'agy-lab-bot-tool-trace' }, ...msg.toolTrace.map(renderToolPill))
            : null;
          return el('div', { className: cls }, traceNodes, el('div', null, msg.text));
        });
        feedEl.replaceChildren(...nodes);
        feedScroll.scrollTop = feedScroll.scrollHeight;
        feedEl.scrollTop = feedEl.scrollHeight;
      }
      renderEvents();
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
        return el('div', { className: 'agy-lab-bot-field' },
          el('span', { className: 'agy-lab-muted' }, def.label), input);
      });
      const dot = el('span', { className: 'agy-lab-clone-dot', style: { background: ch.connected ? 'var(--lab-success)' : 'var(--lab-muted)' } });
      const enabledBox = el('input', {
        type: 'checkbox',
        checked: Boolean(ch.enabled),
        onChange: () => {
          void api.botChannelToggle(type, enabledBox.checked)
            .then(() => refreshChannels())
            .catch(error => { drawerStatus.textContent = cleanError(error); });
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
          .then(() => { drawerStatus.textContent = `${title} ✓`; return refreshChannels(); })
          .catch(error => { drawerStatus.textContent = cleanError(error); });
      }, 'ghost');
      const testBtn = btn(txt('测试', 'Test'), () => {
        drawerStatus.textContent = txt(`测试 ${title}…`, `Testing ${title}…`);
        void api.botChannelTest(type)
          .then(res => { drawerStatus.textContent = `${title} ✓${res?.botUsername ? ` (@${res.botUsername})` : ''}`; })
          .catch(error => { drawerStatus.textContent = cleanError(error); });
      }, 'ghost');
      return el('div', { className: 'agy-lab-clone-card' },
        el('div', { className: 'agy-lab-clone-card-head' },
          el('div', { className: 'agy-lab-clone-identity' }, dot, el('span', { className: 'agy-lab-clone-name' }, title),
            el('label', { className: 'agy-lab-bot-toggle' }, enabledBox, el('span', null, txt('启用', 'On')))),
          el('div', { className: 'agy-lab-toolbar' }, testBtn, saveBtn)),
        ...rows);
    }

    function renderDrawer() {
      const tgCard = buildChannelCard('telegram', 'Telegram', [
        { key: 'token', label: 'Bot Token', secret: true, placeholderKey: 'hasToken', placeholder: '123456:ABC…' },
        { key: 'allowedSenders', label: txt('允许的发送者 ID', 'Allowed sender IDs'), placeholder: '123456789' },
        { key: 'notifyChatIds', label: txt('通知 Chat ID', 'Notify chat IDs'), placeholder: '123456789' },
      ]);
      const fsCard = buildChannelCard('feishu', txt('飞书 / Lark', 'Feishu / Lark'), [
        { key: 'mode', label: txt('模式（webhook / open-app）', 'Mode'), placeholder: 'webhook' },
        { key: 'webhookUrl', label: 'Webhook URL', placeholder: 'https://open.feishu.cn/...' },
        { key: 'secret', label: txt('签名密钥', 'Webhook secret'), secret: true, placeholderKey: 'hasSecret', placeholder: txt('可选', 'Optional') },
        { key: 'appId', label: 'App ID', placeholder: txt('App 模式', 'open-app') },
        { key: 'appSecret', label: 'App Secret', secret: true, placeholderKey: 'hasAppSecret', placeholder: txt('App 模式', 'open-app') },
        { key: 'verificationToken', label: 'Verification Token', secret: true, placeholderKey: 'hasVerificationToken', placeholder: txt('事件校验', 'Verify') },
        { key: 'listenPort', label: txt('本地端口（0 关闭）', 'Port (0 off)'), placeholder: '0' },
        { key: 'allowedSenders', label: txt('允许的 open_id', 'Allowed open_ids'), placeholder: 'ou_xxx' },
        { key: 'notifyChatIds', label: txt('通知 Chat ID', 'Notify chat IDs'), placeholder: 'oc_xxx' },
      ]);
      channelsWrap.replaceChildren(tgCard, fsCard);
      const auditLines = (channels.audit || []).slice(-6).map(item =>
        el('div', { className: 'agy-lab-sub' }, `${item.timestamp || ''} · ${item.channel} · ${item.senderId} · ${item.decision}`));
      auditEl.replaceChildren(...auditLines);
    }

    async function refreshChannels() {
      if (destroyed) return;
      try {
        channels = await api.botChannelsState();
        renderDrawer();
      } catch (error) {
        drawerStatus.textContent = cleanError(error);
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
      consoleView.hidden = view !== 'console';
      tasksHost.hidden = view !== 'tasks';
      channelsView.hidden = view !== 'channels';
      if (view === 'tasks') mountTasksIfNeeded();
      else unmountTasks();
      if (view === 'channels') void refreshChannels();
      if (view === 'console') { renderModelSelect(); renderComposerOptions(); renderConsole(); }
    }

    function switchView(next) {
      view = next;
      onViewChange?.(next);
      renderViews();
    }

    async function handleSend() {
      if (sending || destroyed) return;
      const text = inputEl.value.trim();
      if (!text) return;
      sending = true;
      sendBtn.disabled = true;
      directBtn.disabled = true;
      statusEl.textContent = txt('处理中…', 'Working…');
      inputEl.value = '';
      resizeInput();
      setProgress(null);
      try {
        const contextHint = api.cloneDispatchTask ? {
          targetCloneId: targetSelect.value && targetSelect.value !== 'auto' ? targetSelect.value : undefined,
          projectId: projectSelect.value || undefined,
          dependsOn: [...dependencies], check: checkInput.value.trim() || undefined, autoHandoff: transfer.checked,
          useWorktree: Boolean(projectSelect.value && worktreeBox.checked),
        } : undefined;
        const result = await api.botSend(text, contextHint);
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
        renderConsole();
      } catch (error) {
        statusEl.textContent = cleanError(error);
      } finally {
        sending = false;
        sendBtn.disabled = false;
        directBtn.disabled = false;
        setProgress(null);
      }
    }

    async function handleDirectDispatch() {
      const prompt = inputEl.value.trim();
      if (!prompt || sending || typeof api.cloneDispatchTask !== 'function') return;
      sending = true;
      directBtn.disabled = true;
      statusEl.textContent = txt('派发中…', 'Dispatching…');
      try {
        const res = await api.cloneDispatchTask({
          cloneId: targetSelect.value || 'auto',
          prompt,
          projectId: projectSelect.value || undefined,
          dependsOn: [...dependencies], check: checkInput.value.trim() || undefined, autoHandoff: transfer.checked,
          useWorktree: Boolean(projectSelect.value && worktreeBox.checked),
        });
        if (res?.ok === false) {
          statusEl.textContent = res.error || txt('派发失败', 'Dispatch failed');
        } else {
          inputEl.value = '';
          resizeInput();
          state.messages = [...(state.messages || []),
            { role: 'user', text: prompt, timestamp: new Date().toISOString() },
            { role: 'assistant', text: res.queued ? res.reason : txt(`已派发到 ${res.cloneName || res.cloneId}（会话 ${res.conversationId}）`, `Dispatched to ${res.cloneName || res.cloneId} (${res.conversationId})`), timestamp: new Date().toISOString() }];
          statusEl.textContent = '';
          renderConsole();
        }
      } catch (error) {
        statusEl.textContent = cleanError(error);
      } finally {
        sending = false;
        directBtn.disabled = false;
      }
    }

    async function refresh() {
      if (destroyed) return;
      try {
        const [nextState, nextProjects] = await Promise.all([
          api.botState(),
          Promise.resolve(api.cloneProjects?.()).catch(() => null),
        ]);
        state = nextState;
        if (nextProjects?.projects) projects = nextProjects.projects;
        const cfg = state.config || {};
        autoBox.checked = cfg.autoNotifyEvents !== false;
        thresholdSelect.value = String(cfg.quotaAlertThreshold ?? 0.1);
        roundsSelect.value = String(cfg.maxToolRounds ?? 6);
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
        renderEvents();
      }
    }) || null;
    const offChannels = api.onBotChannelsChange?.(() => { if (view === 'channels') void refreshChannels(); }) || null;
    void refresh();

    return {
      destroy() {
        destroyed = true;
        unmountTasks();
        try { offEvent?.(); } catch { /* ignore */ }
        try { offChannels?.(); } catch { /* ignore */ }
        root.remove();
      },
      refresh,
      setView: switchView,
    };
  }

  Object.assign(ui, { mountBotPanel });
})();
