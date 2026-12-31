'use strict';

// Shared DOM, formatting, and IPC helpers for AGY Lab's native-styled UI modules.
(() => {
  const ui = globalThis.__agyLabUi || (globalThis.__agyLabUi = {});

  function createLabApi() {
    const bridge = globalThis.__agyLabBridge;
    if (bridge && typeof bridge.invoke === 'function') {
      const call = (cmd, ...args) => bridge.invoke(cmd, ...args);
      return {
        googleAccounts: () => call('google-accounts'),
        onGoogleRenewalChange: fn => bridge.on('google-renewal-changed', fn),
        googleSwitch: email => call('google-switch', email),
        googleAdd: () => call('google-add'),
        googleBackupPreview: text => call('google-backup-preview', text),
        googleBackupImport: (text, indexes) => call('google-backup-import', text, indexes),
        googleRemove: email => call('google-remove', email),
        storageWarning: () => call('storage-warning'),
        siwcAccounts: () => call('siwc-accounts'),
        siwcAdd: () => call('siwc-add'),
        siwcSignIn: (id, reconsent) => call('siwc-signin', id, reconsent),
        siwcActivate: id => call('siwc-activate', id),
        siwcRemove: id => call('siwc-remove', id),
        siwcCancelSignIn: () => call('siwc-cancel-signin'),
        siwcQuota: force => call('siwc-quota', force),
        siwcQuotaAuthorize: id => call('siwc-quota-authorize', id),
        siwcQuotaDisconnect: id => call('siwc-quota-disconnect', id),
        siwcSetCodexBridge: enabled => call('siwc-set-codex-bridge', enabled),
        siwcOpenUsage: () => call('siwc-open-usage'),
        onSiwcQuotaChange: fn => bridge.on('siwc-quota-changed', fn),
        compactAdvisory: () => call('compact-advisory'),
        dismissCompactAdvisory: id => call('dismiss-compact-advisory', id),
        onCompactAdvisoryChange: fn => bridge.on('compact-advisory-changed', fn),
        list: () => call('list'),
        discover: input => call('discover', input),
        saveDiscovered: input => call('save-discovered', input),
        test: (id, mode) => call('test', id, mode),
        remove: id => call('remove', id),
        setContext: (id, tokens) => call('set-context', id, tokens),
        setOrchestratorContext: (id, tokens) => call('set-orchestrator-context', id, tokens),
        setEfforts: (id, efforts) => call('set-efforts', id, efforts),
        setWireApi: (id, value) => call('set-wire-api', id, value),
        setResponsesWebSocket: (id, enabled) => call('set-responses-websocket', id, enabled),
        setOrchestratorOnly: (id, enabled) => call('set-orchestrator-only', id, enabled),
        setImageSupport: (id, enabled) => call('set-image-support', id, enabled),
        setSubscriptionSpeed: (id, speed, enabled) => call('set-subscription-speed', id, speed, enabled),
        historyMode: () => call('history-mode'),
        setHistoryMode: mode => call('set-history-mode', mode),
        subagentModels: () => call('subagent-models'),
        setSubagentModels: input => call('set-subagent-models', input),
        onSubagentModelsChange: fn => bridge.on('subagent-models-changed', fn),
        orchestratorReview: () => call('orchestrator-review'),
        setOrchestratorReview: value => call('set-orchestrator-review', value),
        onOrchestratorReviewChange: fn => bridge.on('orchestrator-review-changed', fn),
        modelIdle: () => call('model-idle'),
        setModelIdle: value => call('set-model-idle', value),
        onModelIdleChange: fn => bridge.on('model-idle-changed', fn),
        proxyState: () => call('proxy-state'),
        setProxy: input => call('set-proxy', input),
        refreshProxy: () => call('refresh-proxy'),
        mcpSyncMode: () => call('mcp-sync-mode'),
        setMcpSyncMode: mode => call('set-mcp-sync-mode', mode),
        mcpImportPreview: text => call('mcp-import-preview', text),
        mcpImportApply: (text, previewId, names) => call('mcp-import-apply', text, previewId, names),
        openLabConfigDir: () => call('open-lab-config-dir'),
        showCloudInventory: () => call('show-cloud-inventory'),
        exportErrors: () => call('export-errors'),
        checkForUpdates: () => call('check-for-updates'),
        cloneState: () => call('clone-state'),
        cloneCreate: input => call('clone-create', input),
        cloneUpdate: (id, patch) => call('clone-update', id, patch),
        cloneDelete: id => call('clone-delete', id),
        cloneLaunch: (id, googleEmail) => call('clone-launch', id, googleEmail),
        cloneStop: id => call('clone-stop', id),
        cloneSwitchAccount: (id, email) => call('clone-switch-account', id, email),
        cloneFocus: id => call('clone-focus', id),
        cloneOpenMasterLogin: () => call('clone-open-master-login'),
        cloneSelf: () => call('clone-self'),
        cloneFeature: () => call('clone-feature'),
        setCloneFeature: enabled => call('set-clone-feature', enabled),
        cloneSyncHistory: cloneId => call('clone-sync-history', cloneId),
        cloneSyncConfig: cloneId => call('clone-sync-config', cloneId),
        cloneHistoryStatus: () => call('clone-history-status'),
        cloneProjects: () => call('clone-projects'),
        cloneQuotaOverview: () => call('clone-quota-overview'),
        cloneTaskProgress: args => call('clone-task-progress', args),
        cloneJobAction: args => call('clone-job-action', args),
        cloneTasks: opts => call('clone-tasks', opts),
        cloneDispatchTask: args => call('clone-dispatch-task', args),
        cloneHandoffTask: args => call('clone-handoff-task', args),
        botState: () => call('bot-state'),
        botConfig: patch => call('bot-config', patch),
        botSend: (text, contextHint, opts) => call('bot-send', {
          text,
          ...(contextHint ? { contextHint } : {}),
          ...(opts || {}),
        }),
        botAbort: target => call('bot-abort', target),
        botClear: sessionId => call('bot-clear', sessionId),
        botNewSession: input => call('bot-new-session', input),
        botSwitchSession: sessionId => call('bot-switch-session', sessionId),
        botDeleteSession: (sessionId, options) => call('bot-delete-session', sessionId, options),
        botDismissEvents: ids => call('bot-dismiss-events', ids),
        botHistoryUpgrade: () => call('bot-history-upgrade'),
        botHistoryClearBackup: () => call('bot-history-clear-backup'),
        botHistoryPage: (sessionId, beforeSeq, limit) => call('bot-history-page', sessionId, beforeSeq, limit),
        botHistorySearch: input => call('bot-history-search', input),
        botHistorySource: input => call('bot-history-source', input),
        botContextPreview: input => call('bot-context-preview', input),
        botSummaryGet: sessionId => call('bot-summary-get', sessionId),
        botSummaryDelete: input => call('bot-summary-delete', input),
        botMemoryList: input => call('bot-memory-list', input),
        botMemoryPrepare: input => call('bot-memory-prepare', input),
        botMemoryCommit: input => call('bot-memory-commit', input),
        botMemoryForget: input => call('bot-memory-forget', input),
        botChannelsState: () => call('bot-channels-state'),
        botChannelSave: (type, patch) => call('bot-channel-save', type, patch),
        botChannelToggle: (type, enabled) => call('bot-channel-toggle', type, enabled),
        botChannelTest: type => call('bot-channel-test', type),
        botAuditLog: limit => call('bot-audit-log', limit),
        onClonesChange: fn => bridge.on('clones-changed', fn),
        onCloneFeatureChange: fn => bridge.on('clone-feature-changed', fn),
        onCloneHistoryChange: fn => bridge.on('clone-history-changed', fn),
        onBotEvent: fn => bridge.on('bot-event', fn),
        onBotChannelsChange: fn => bridge.on('bot-channels-changed', fn),
        onOpenPanel: fn => bridge.on('open-panel', fn),
      };
    }
    return globalThis.modelConnections || null;
  }

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    if (props && typeof props === 'object') {
      for (const [key, value] of Object.entries(props)) {
        if (value == null || value === false) continue;
        if (key === 'className') node.className = value;
        else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
        else if (key === 'dataset' && typeof value === 'object') Object.assign(node.dataset, value);
        else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
        else if (key === 'checked' || key === 'disabled' || key === 'hidden' || key === 'open' || key === 'required' || key === 'indeterminate') node[key] = Boolean(value);
        else if (key === 'value' || key === 'type' || key === 'placeholder' || key === 'title' || key === 'id' || key === 'htmlFor' || key === 'min' || key === 'max' || key === 'step' || key === 'rows' || key === 'accept' || key === 'autocomplete' || key === 'spellcheck') node[key] = value;
        else node.setAttribute(key, String(value));
      }
    }
    const appendChild = item => {
      if (item == null || item === false || item === true) return;
      if (Array.isArray(item)) { item.forEach(appendChild); return; }
      node.append(typeof item === 'string' || typeof item === 'number' ? document.createTextNode(String(item)) : item);
    };
    children.forEach(appendChild);
    return node;
  }

  function svgIcon(paths, size = 15) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.9');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of paths) {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  function btn(label, onClick, variant = '', extra = {}) {
    return el('button', {
      type: 'button',
      className: variant ? `agy-lab-btn ${variant}` : 'agy-lab-btn',
      onClick,
      ...extra,
    }, label);
  }

  function cleanError(error) {
    const msg = error?.message || String(error || '操作失败');
    return msg.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  }

  function formatCompact(value) {
    const n = Number(value) || 0;
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`;
    return String(Math.round(n));
  }

  function formatResetDate(ms, lang = 'zh-CN') {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    try {
      return new Date(ms).toLocaleString(lang || 'zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
    } catch {
      return '';
    }
  }

  function makeText(lang) {
    const normalized = typeof lang === 'string' ? lang.trim() : '';
    const isZh = !normalized || /^zh\b/i.test(normalized);
    return (zh, en) => (isZh ? zh : (en ?? zh));
  }

  const CHEVRON_ICON = ['M6 9l6 6 6-6'];
  const CHECK_ICON = ['M20 6L9 17l-5-5'];

  function menuSelect({ value = '', options = [], placeholder = '', ariaLabel = '', title = '', placement = 'bottom', className = '', onChange = null, getActions = null } = {}) {
    let currentValue = value;
    let currentOptions = Array.isArray(options) ? options : [];
    let open = false;

    const labelEl = el('span', { className: 'agy-lab-menu-label' });
    const metaEl = el('span', { className: 'agy-lab-menu-meta' });
    const trigger = el('button', {
      type: 'button',
      className: className ? `agy-lab-menu-trigger ${className}` : 'agy-lab-menu-trigger',
      'aria-haspopup': 'listbox',
      'aria-expanded': 'false',
      'aria-label': ariaLabel || title || undefined,
      title: title || undefined,
      onClick: event => {
        event?.stopPropagation?.();
        setOpen(!open);
      },
    }, labelEl, metaEl, svgIcon(CHEVRON_ICON, 12));
    const list = el('div', {
      className: 'agy-lab-menu-list',
      role: 'listbox',
      'aria-label': ariaLabel || title || undefined,
      dataset: { placement },
      hidden: true,
    });
    const element = el('div', { className: 'agy-lab-menu-wrap' }, trigger, list);

    function setOpen(next) {
      open = Boolean(next);
      list.hidden = !open;
      trigger.setAttribute('aria-expanded', String(open));
      element.dataset.open = String(open);
    }

    function syncTrigger() {
      const active = currentOptions.find(opt => String(opt.value ?? '') === String(currentValue ?? ''));
      labelEl.textContent = active ? active.label : (placeholder || '');
      labelEl.className = active ? 'agy-lab-menu-label' : 'agy-lab-menu-label agy-lab-menu-placeholder';
      metaEl.textContent = active?.meta ? String(active.meta) : '';
      metaEl.hidden = !active?.meta;
      if (active?.disabled) trigger.setAttribute('disabled', 'disabled');
      else trigger.removeAttribute?.('disabled');
    }

    function renderList() {
      const actionDefs = typeof getActions === 'function' ? (getActions() || []) : [];
      const actionNodes = actionDefs.filter(Boolean).map(action => el('button', {
        type: 'button',
        className: 'agy-lab-menu-action',
        disabled: Boolean(action.disabled),
        title: action.title || action.label || undefined,
        dataset: { testid: action.testid || '' },
        onClick: event => {
          event?.stopPropagation?.();
          if (action.disabled) return;
          setOpen(false);
          action.onClick?.();
        },
      }, action.label));
      const optionNodes = currentOptions.map(opt => {
        const selected = String(opt.value ?? '') === String(currentValue ?? '');
        const item = el('button', {
          type: 'button',
          className: 'agy-lab-menu-item',
          role: 'option',
          'aria-selected': String(selected),
          disabled: Boolean(opt.disabled),
          title: opt.title || opt.label || undefined,
          dataset: { value: String(opt.value ?? ''), selected: String(selected) },
          onClick: event => {
            event?.stopPropagation?.();
            if (opt.disabled) return;
            currentValue = String(opt.value ?? '');
            setOpen(false);
            syncTrigger();
            renderList();
            onChange?.(opt.value);
          },
        },
          el('span', { className: 'agy-lab-menu-item-main' },
            el('span', { className: 'agy-lab-menu-item-label' }, opt.label),
            opt.sub ? el('span', { className: 'agy-lab-menu-item-sub' }, opt.sub) : null),
          opt.meta ? el('span', { className: 'agy-lab-menu-item-meta' }, String(opt.meta)) : null,
          selected ? el('span', { className: 'agy-lab-menu-check', 'aria-hidden': 'true' }, svgIcon(CHECK_ICON, 13)) : null);
        return item;
      });
      list.replaceChildren(...actionNodes, ...optionNodes);
    }

    function onDocClick(event) {
      if (!open) return;
      if (element.contains?.(event?.target)) return;
      setOpen(false);
    }
    function onDocKey(event) {
      if (open && event?.key === 'Escape') setOpen(false);
    }
    document.addEventListener?.('click', onDocClick);
    document.addEventListener?.('keydown', onDocKey);

    syncTrigger();
    renderList();

    return {
      element,
      getValue: () => currentValue,
      setValue(next) {
        currentValue = String(next ?? '');
        syncTrigger();
        renderList();
      },
      setOptions(next) {
        currentOptions = Array.isArray(next) ? next : [];
        syncTrigger();
        renderList();
      },
      close() { setOpen(false); },
      destroy() {
        setOpen(false);
        document.removeEventListener?.('click', onDocClick);
        document.removeEventListener?.('keydown', onDocKey);
      },
    };
  }

  // Push notifications and invoke replies can reach the renderer in either order.
  // Selection indexes are valid only for the most recently displayed input.
  function createGoogleImportPreview(api, renderRows) {
    let revision = 0;
    let current;
    let selection;
    let timer;
    function clearPreview() {
      clearTimeout(timer);
      revision++;
      current = undefined;
      renderRows([]);
    }
    function invalidate() {
      selection = undefined;
      clearPreview();
    }
    function select(index, checked) {
      const id = current?.rows[index]?.selectionId;
      if (!id) return;
      // Until the first explicit choice, valid records are included by default.
      selection ??= new Set(current.rows.filter(row => !row.error).map(row => row.selectionId));
      if (checked) selection.add(id);
      else selection.delete(id);
    }
    async function preview(text) {
      clearTimeout(timer);
      if (!text.trim()) return clearPreview();
      const version = ++revision;
      let rows;
      try { rows = await api.googleBackupPreview(text); }
      catch (error) { rows = [{ error: cleanError(error) }]; }
      if (version !== revision) return;
      current = { text, rows };
      renderRows(rows, row => !row.error && (!selection || selection.has(row.selectionId)));
      return rows;
    }
    return {
      invalidate,
      select,
      preview,
      schedule(text) {
        clearPreview();
        if (text.trim()) timer = setTimeout(() => void preview(text), 250);
      },
      async forSubmit(text) {
        if (current?.text === text) return current.rows;
        const rows = await preview(text);
        // A fresh multi-account list must be seen before any verification starts.
        return rows?.length === 1 && !selection ? rows : null;
      },
    };
  }

  function createQuotaSnapshotState(onExpire) {
    let latest = null;
    let revision;
    let timer;
    const deadline = window => window?.expiresAt ?? (window?.resetsAt ? window.resetsAt * 1000 : Infinity);
    const deadlines = account => [deadline(account.fiveHour), deadline(account.weekly)];
    function scheduleExpiry() {
      clearTimeout(timer);
      const now = Date.now();
      const next = Math.min(...(latest?.accounts ?? []).flatMap(deadlines).filter(at => at > now));
      if (Number.isFinite(next)) {
        timer = setTimeout(() => {
          scheduleExpiry();
          onExpire();
        }, Math.min(next - now, 2 ** 31 - 1));
      }
    }
    return {
      accept(snapshot) {
        if (!Array.isArray(snapshot?.accounts)) return false;
        if (Number.isFinite(revision) && !(snapshot.revision > revision)) return false;
        revision = snapshot.revision;
        latest = snapshot;
        scheduleExpiry();
        return true;
      },
      read() {
        if (!latest) return null;
        const now = Date.now();
        const accounts = latest.accounts.map(account => {
          const current = window => Number.isFinite(window?.remainingFraction) && deadline(window) > now;
          const fiveHour = current(account.fiveHour) ? account.fiveHour : null;
          const weekly = current(account.weekly) ? account.weekly : null;
          return { ...account, fiveHour, weekly, source: fiveHour || weekly ? account.source : 'local-only' };
        });
        return { ...latest, accounts };
      },
      clear() {
        latest = null;
        clearTimeout(timer);
      },
    };
  }

  function createSwitchGuard(txt, { onConfirm } = {}) {
    let pendingTarget = null;
    const message = el('div', { className: 'agy-lab-grow agy-lab-switch-guard-text' });
    const cancelBtn = btn(txt('取消', 'Cancel'), () => clear(), 'ghost');
    const confirmBtn = btn(txt('仍然切换', 'Switch anyway'), () => {
      const target = pendingTarget;
      clear();
      onConfirm?.(target);
    }, 'warning');
    const element = el('div', {
      className: 'agy-lab-ui agy-lab-switch-guard',
      role: 'alert',
      hidden: true,
      dataset: { testid: 'agy-lab-switch-guard' },
    },
    el('span', { className: 'agy-lab-compact-hint-dot', 'aria-hidden': 'true' }),
    message,
    el('div', { className: 'agy-lab-toolbar' }, cancelBtn, confirmBtn));

    function clear() {
      pendingTarget = null;
      element.hidden = true;
    }

    function prompt(guard, target = null) {
      if (!guard || !Number.isFinite(guard.maxPromptTokens)) return clear();
      pendingTarget = target;
      const ctx = formatCompact(guard.maxPromptTokens);
      const count = Number.isFinite(guard.count) ? guard.count : 1;
      const head = count > 1
        ? txt(`有 ${count} 个会话上下文偏高（最高 ${ctx}），直接切号后新账号需冷启动重算。建议先 `, `${count} conversations have high context (up to ${ctx}). Switching now loses prompt cache; consider running `)
        : txt(`当前会话上下文已达 ${ctx}，直接切号后新账号需冷启动重算。建议先 `, `Active conversation context is at ${ctx}. Switching now loses prompt cache; consider running `);
      const tail = txt(' 再切换。', ' first.');
      message.replaceChildren(
        document.createTextNode(head),
        el('code', null, '/compact'),
        document.createTextNode(tail),
      );
      element.hidden = false;
    }

    return { element, prompt, clear, isOpen: () => !element.hidden };
  }

  function botSummaryProgressLabel(step, txt = zh => zh) {
    const status = step?.status;
    if (status === 'done') return txt('已整理较早对话', 'Earlier context summarized');
    if (status === 'failed') return txt('摘要未更新，本次使用缩减的上下文', 'Summary not updated; using reduced context');
    return txt('正在整理较早对话…', 'Summarizing earlier context…');
  }

  function botEffortOptions(state, txt) {
    const row = state.connections?.find(c => c.id === state.config?.connectionId);
    if (!row?.efforts?.length) return [];
    const names = { none: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' };
    return [
      { value: '', label: txt('默认强度', 'Default effort') },
      ...row.efforts.map(value => ({
        value, label: txt(names[value] || value, value[0].toUpperCase() + value.slice(1)),
      })),
    ];
  }

  Object.assign(ui, {
    botEffortOptions,
    botSummaryProgressLabel,
    createLabApi,
    createGoogleImportPreview,
    createQuotaSnapshotState,
    createSwitchGuard,
    el,
    svgIcon,
    btn,
    cleanError,
    formatCompact,
    formatResetDate,
    makeText,
    menuSelect,
  });
})();
