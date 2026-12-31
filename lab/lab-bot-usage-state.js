'use strict';

// Shared Bot context-usage controller and authoritative snapshot projection.
(() => {
  const ui = globalThis.__agyLabUi || (globalThis.__agyLabUi = {});
  const DEFAULT_DEBOUNCE_MS = 300;
  const WARN_RATIO = 0.85;

  function textOf(txt) {
    return typeof txt === 'function' ? txt : zh => zh;
  }

  function cleanError(error) {
    if (typeof ui.cleanError === 'function') return ui.cleanError(error);
    return String(error?.message || error || '操作失败');
  }

  function normalizeContext(raw) {
    const value = raw && typeof raw === 'object' ? raw : {};
    const connectionUnavailable = Boolean(value.connectionUnavailable);
    const rawConnectionId = typeof value.connectionId === 'string' ? value.connectionId : '';
    const temporary = Boolean(value.temporary);
    const storageKind = typeof value.storageKind === 'string' ? value.storageKind : '';
    let mode = 'ready';
    let reason = '';
    if (connectionUnavailable) { mode = 'unavailable'; reason = 'connection'; }
    else if (!rawConnectionId || value.commandsOnly) { mode = 'commands'; reason = 'commands'; }
    else if (temporary) { mode = 'unavailable'; reason = 'temporary'; }
    else if (storageKind && storageKind !== 'sqlite') { mode = 'unavailable'; reason = 'storage'; }
    const connectionId = mode === 'commands' ? '' : rawConnectionId;
    return {
      windowKey: typeof value.windowKey === 'string' && value.windowKey ? value.windowKey : 'default',
      sessionId: typeof value.sessionId === 'string' ? value.sessionId : '',
      generation: Number.isFinite(Number(value.generation)) ? Number(value.generation) : 0,
      stateRevision: Number(value.stateRevision) || 0,
      sessionRevision: Number(value.sessionRevision) || 0,
      draft: typeof value.draft === 'string' ? value.draft : '',
      connectionId,
      connectionUnavailable,
      commandsOnly: mode === 'commands',
      temporary,
      storageKind,
      mode, reason,
      referenceIds: Array.isArray(value.referenceIds)
        ? value.referenceIds.filter(id => typeof id === 'string' && id) : [],
      memoryRevision: Number.isFinite(Number(value.memoryRevision)) ? Number(value.memoryRevision) : -1,
      emptyChat: Boolean(value.emptyChat),
      historyKey: String(value.historyKey || ''),
      lastMessageId: String(value.lastMessageId || ''),
      summaryEnabled: Boolean(value.summaryEnabled),
      summaryConnections: Array.isArray(value.summaryConnections) ? value.summaryConnections.slice() : [],
      projectId: value.projectId || null,
      projectName: value.projectName || null,
      connectionName: value.connectionName || '',
      sessionMode: value.sessionMode || 'normal',
      storageWarning: value.storageWarning || null,
    };
  }

  function botUsageContext(state, draft = '', referenceIds = []) {
    const source = state && typeof state === 'object' ? state : {};
    const sid = source.activeSessionId || '';
    const info = (source.sessions || []).find(item => item.id === sid) || null;
    const cfg = source.config || {};
    const rawConnectionId = typeof cfg.connectionId === 'string' ? cfg.connectionId : '';
    const connectionId = cfg.commandsOnly ? '' : rawConnectionId;
    const connection = (source.connections || []).find(item => item.id === connectionId) || null;
    const messages = Array.isArray(source.messages) ? source.messages : [];
    return normalizeContext({
      windowKey: source.windowKey,
      sessionId: sid,
      generation: Number(source.history?.generation ?? info?.generation ?? 0) || 0,
      stateRevision: source.revision,
      sessionRevision: info?.revision,
      draft,
      connectionId,
      connectionUnavailable: Boolean(cfg.connectionUnavailable),
      commandsOnly: Boolean(cfg.commandsOnly),
      temporary: Boolean(source.temporary || info?.mode === 'temporary' || info?.temporary),
      storageKind: source.storage?.kind || '',
      referenceIds,
      memoryRevision: source.memoryRevision,
      emptyChat: !messages.length && !source.history?.total && !draft.trim() && !referenceIds.length,
      historyKey: [
        source.history?.sessionId || sid, source.history?.generation ?? info?.generation ?? 0,
        Number(source.history?.total ?? 0), messages.length,
        messages[0]?.messageId || '', messages.at(-1)?.messageId || '',
      ].join(':'),
      lastMessageId: messages.at(-1)?.messageId || '',
      summaryEnabled: cfg.summaryEnabled,
      summaryConnections: cfg.summaryConnections,
      projectId: info?.projectId || null,
      projectName: info?.projectName || null,
      connectionName: connection?.name || connection?.model || '',
      sessionMode: info?.mode || 'normal',
      storageWarning: source.storage?.sizeWarning || null,
    });
  }

  function signatureOf(context, includeDraft = true) {
    return JSON.stringify([
      context.windowKey, context.sessionId, context.generation,
      ...(includeDraft ? [context.draft] : []),
      context.connectionId, context.connectionName, context.mode, context.reason,
      context.referenceIds, context.memoryRevision, context.historyKey,
      context.stateRevision, context.sessionRevision, context.lastMessageId,
      context.projectId, context.sessionMode, context.storageKind, context.temporary,
    ]);
  }

  function summaryBinding(context, preview) {
    const checkpoint = preview?.checkpoint || null;
    return [
      context.windowKey, context.sessionId, context.generation, context.connectionId,
      context.mode, context.reason, context.memoryRevision, checkpoint?.id || '', checkpoint?.endSeq || '',
    ].join('|');
  }

  function usageDisplay(snapshotValue, txt = zh => zh) {
    const t = textOf(txt);
    const context = snapshotValue?.context || {};
    if (context.mode === 'commands') {
      return { mode: 'commands', label: t('仅命令', 'Commands only'), percent: null, tone: 'muted', over: false };
    }
    if (context.mode === 'unavailable') {
      return { mode: 'unavailable', label: t('不可用', 'Unavailable'), percent: null, tone: 'muted', over: false };
    }
    if (!snapshotValue?.preview) {
      if (snapshotValue?.error) return { mode: 'error', label: t('未估算', 'Not estimated'), percent: null, tone: 'error', over: false };
      return { mode: 'loading', label: '…', percent: null, tone: 'muted', over: false, loading: true };
    }
    const raw = snapshotValue.preview.ratio;
    if (raw === null || raw === undefined || raw === '') {
      return { mode: 'ready', label: t('未知', 'Unknown'), percent: null, tone: 'muted', over: false };
    }
    const ratio = Number(raw);
    if (!Number.isFinite(ratio) || ratio < 0) {
      return { mode: 'ready', label: t('未知', 'Unknown'), percent: null, tone: 'muted', over: false };
    }
    const percent = Math.round(ratio * 100);
    const over = Boolean(snapshotValue.preview.overBudget) || ratio > 1;
    const warning = over || ratio >= WARN_RATIO;
    return {
      mode: 'ready', label: t(`约 ${percent}%`, `~${percent}%`),
      percent: Math.max(0, Math.min(100, percent)), tone: warning ? 'warning' : 'normal', over,
    };
  }

  function createBotUsageController({ api = null, debounceMs = DEFAULT_DEBOUNCE_MS, onStateChanged = null } = {}) {
    let context = normalizeContext(null);
    let signature = signatureOf(context);
    let preview = null;
    let loading = false;
    let error = '';
    let open = false;
    let disposed = false;
    let timer = null;
    let timerSeq = 0;
    let requestSeq = 0;
    let summarySeq = 0;
    let actionSeq = 0;
    let summaryEpoch = 0;
    let summary = { status: 'idle', view: null, error: '', sessionId: '' };
    let lastBinding = summaryBinding(context, null);
    let actionBusy = false;
    let actionError = '';
    const listeners = new Set();

    function snapshot() {
      return {
        context: {
          ...context, referenceIds: context.referenceIds.slice(),
          summaryConnections: context.summaryConnections.slice(),
        },
        preview, loading: loading && context.mode === 'ready', error, open,
        summary: { ...summary, view: summary.view ? { ...summary.view } : null },
        summaryEpoch, actionBusy, actionError,
      };
    }

    function emit() {
      if (disposed) return;
      const value = snapshot();
      for (const listener of [...listeners]) {
        try { listener(value); } catch { /* isolate views */ }
      }
    }

    function clearTimer() {
      if (timer !== null) {
        try { clearTimeout(timer); } catch { /* ignore */ }
        timer = null;
      }
      timerSeq += 1;
    }

    function invalidateSummary(resetEpoch = true) {
      summarySeq += 1;
      summary = { status: 'idle', view: null, error: '', sessionId: context.sessionId };
      if (resetEpoch) summaryEpoch += 1;
    }

    function invalidateAction() {
      actionSeq += 1;
      actionBusy = false;
      actionError = '';
    }

    function syncSummaryBinding() {
      const nextBinding = summaryBinding(context, preview);
      if (nextBinding === lastBinding) return false;
      lastBinding = nextBinding;
      invalidateSummary(true);
      invalidateAction();
      return true;
    }

    function resetForContextChange() {
      preview = null;
      loading = false;
      lastBinding = summaryBinding(context, null);
      invalidateSummary(true);
      invalidateAction();
    }

    function failStale() {
      if (actionBusy) {
        actionBusy = false;
        emit();
      }
      return { ok: false, stale: true };
    }

    async function fetchPreview() {
      if (disposed || context.emptyChat || context.mode !== 'ready') return;
      const captured = context;
      const capturedSignature = signature;
      const seq = ++requestSeq;
      if (typeof api?.botContextPreview !== 'function') {
        loading = false;
        preview = null;
        syncSummaryBinding();
        error = '上下文预览不可用。';
        emit();
        return;
      }
      loading = true;
      error = '';
      emit();
      try {
        const result = await api.botContextPreview({
          sessionId: captured.sessionId || null,
          connectionId: captured.connectionId || null,
          draft: captured.draft || '',
          referenceIds: captured.referenceIds.slice(),
        });
        if (disposed || seq !== requestSeq || capturedSignature !== signature
            || captured.windowKey !== context.windowKey || captured.sessionId !== context.sessionId) return;
        if (result && result.sessionId && captured.sessionId && result.sessionId !== captured.sessionId) {
          preview = null;
          loading = false;
          syncSummaryBinding();
          error = '对话已变更，未采用旧的估算结果。';
          emit();
          return;
        }
        preview = result && typeof result === 'object' ? result : null;
        loading = false;
        error = preview ? '' : '未获取到上下文估算结果。';
        syncSummaryBinding();
        emit();
      } catch (caught) {
        if (disposed || seq !== requestSeq || capturedSignature !== signature
            || captured.sessionId !== context.sessionId) return;
        preview = null;
        loading = false;
        syncSummaryBinding();
        error = cleanError(caught);
        emit();
      }
    }

    function schedulePreview(delay = debounceMs) {
      clearTimer();
      if (disposed) return;
      if (context.emptyChat || context.mode !== 'ready') {
        loading = false;
        preview = null;
        syncSummaryBinding();
        error = '';
        emit();
        return;
      }
      loading = true;
      error = '';
      emit();
      const token = timerSeq;
      const capturedWindow = context.windowKey;
      const capturedSession = context.sessionId;
      timer = setTimeout(() => {
        timer = null;
        if (disposed || token !== timerSeq || context.windowKey !== capturedWindow || context.sessionId !== capturedSession) return;
        void fetchPreview();
      }, Math.max(0, Number(delay) || 0));
    }

    function setContext(raw) {
      if (disposed) return;
      const next = normalizeContext(raw);
      const nextSignature = signatureOf(next);
      if (nextSignature === signature) {
        if (context.summaryEnabled !== next.summaryEnabled
            || JSON.stringify(context.summaryConnections) !== JSON.stringify(next.summaryConnections)
            || context.connectionName !== next.connectionName
            || context.projectName !== next.projectName) {
          context = {
            ...context, summaryEnabled: next.summaryEnabled, summaryConnections: next.summaryConnections,
            connectionName: next.connectionName, projectName: next.projectName,
          };
          emit();
        }
        return;
      }
      const identityChanged = next.windowKey !== context.windowKey || next.sessionId !== context.sessionId
        || next.generation !== context.generation || next.connectionId !== context.connectionId
        || next.mode !== context.mode || next.reason !== context.reason;
      const nonDraftChanged = signatureOf(next, false) !== signatureOf(context, false);
      context = next;
      signature = nextSignature;
      requestSeq += 1;
      if (identityChanged || next.emptyChat) open = false;
      if (nonDraftChanged || context.mode !== 'ready') resetForContextChange();
      else syncSummaryBinding();
      schedulePreview(debounceMs);
    }

    function refresh() {
      if (disposed) return;
      requestSeq += 1;
      clearTimer();
      if (context.mode !== 'ready') { loading = false; emit(); return; }
      void fetchPreview();
    }

    function openPopover() {
      if (disposed || open || context.emptyChat) return;
      open = true;
      emit();
      if (context.mode === 'ready' && timer !== null) {
        clearTimer();
        void fetchPreview();
      } else if (context.mode === 'ready' && !preview && !loading) {
        void fetchPreview();
      }
    }

    function closePopover() {
      if (disposed || !open) return;
      open = false;
      invalidateSummary(true);
      actionError = '';
      emit();
    }

    function togglePopover() {
      if (open) closePopover();
      else openPopover();
    }

    async function setAutoSummary(enabled) {
      if (disposed || actionBusy || context.mode !== 'ready' || !context.connectionId) return { ok: false };
      if (typeof api?.botConfig !== 'function') {
        actionError = '无法保存自动摘要设置。';
        emit();
        return { ok: false, error: actionError };
      }
      const captured = context;
      const token = ++actionSeq;
      actionBusy = true;
      actionError = '';
      emit();
      try {
        const result = await api.botConfig({
          summary: { connectionId: captured.connectionId, enabled: Boolean(enabled) },
        });
        if (disposed || token !== actionSeq) return { ok: false, stale: true };
        const resultRevision = Number(result?.revision);
        const stateMismatch = (result && typeof result === 'object')
          && (('windowKey' in result && result.windowKey !== captured.windowKey)
            || ('activeSessionId' in result && result.activeSessionId !== captured.sessionId)
            || (Number.isFinite(resultRevision) && resultRevision < Number(context.stateRevision || 0)));
        if (stateMismatch
            || context.windowKey !== captured.windowKey || context.sessionId !== captured.sessionId
            || context.generation !== captured.generation || context.connectionId !== captured.connectionId
            || context.memoryRevision !== captured.memoryRevision || context.mode !== 'ready'
            || context.reason !== captured.reason) return failStale();
        if (result?.config && result.config.connectionId !== undefined
            && result.config.connectionId !== captured.connectionId) return failStale();
        actionBusy = false;
        const nextEnabled = result?.config?.summaryEnabled === undefined
          ? Boolean(enabled) : Boolean(result.config.summaryEnabled);
        const nextConnections = Array.isArray(result?.config?.summaryConnections)
          ? result.config.summaryConnections.slice() : context.summaryConnections;
        context = { ...context, summaryEnabled: nextEnabled, summaryConnections: nextConnections };
        try { onStateChanged?.(result); } catch { /* isolate host state */ }
        emit();
        return { ok: true, state: result };
      } catch (caught) {
        if (disposed || token !== actionSeq) return { ok: false, stale: true };
        actionBusy = false;
        actionError = cleanError(caught);
        emit();
        return { ok: false, error: actionError };
      }
    }

    async function loadSummary() {
      if (disposed || !open || summary.status === 'loading' || context.mode !== 'ready' || !context.sessionId) return;
      const expectedId = preview?.checkpoint?.id || null;
      if (!expectedId) return;
      const expectedEnd = preview.checkpoint.endSeq ?? null;
      const captured = context;
      const capturedBinding = lastBinding;
      const seq = ++summarySeq;
      summary = { status: 'loading', view: null, error: '', sessionId: captured.sessionId };
      actionError = '';
      emit();
      if (typeof api?.botSummaryGet !== 'function') {
        if (disposed || seq !== summarySeq || capturedBinding !== lastBinding) return;
        summary = { status: 'error', view: null, error: '无法读取摘要。', sessionId: captured.sessionId };
        emit();
        return;
      }
      try {
        const result = await api.botSummaryGet(captured.sessionId);
        if (disposed || seq !== summarySeq || capturedBinding !== lastBinding
            || captured.windowKey !== context.windowKey || captured.sessionId !== context.sessionId
            || captured.generation !== context.generation || captured.memoryRevision !== context.memoryRevision
            || context.mode !== 'ready' || !open) return;
        const view = result?.summary && typeof result.summary === 'object' ? { ...result.summary } : null;
        const mismatch = !view
          || (result?.sessionId && result.sessionId !== captured.sessionId)
          || (view.sessionId && view.sessionId !== captured.sessionId)
          || view.id !== expectedId
          || (expectedEnd != null && Number(view.endSeq) !== Number(expectedEnd));
        if (mismatch) {
          summary = { status: 'error', view: null, error: '摘要已变更，请关闭后重试。', sessionId: captured.sessionId };
          emit();
          return;
        }
        summary = { status: 'ready', view, error: '', sessionId: captured.sessionId };
        emit();
      } catch (caught) {
        if (disposed || seq !== summarySeq || capturedBinding !== lastBinding
            || captured.windowKey !== context.windowKey || captured.sessionId !== context.sessionId
            || captured.generation !== context.generation || !open) return;
        summary = { status: 'error', view: null, error: cleanError(caught), sessionId: captured.sessionId };
        emit();
      }
    }

    async function deleteSummary(expectedId) {
      if (disposed || actionBusy || context.mode !== 'ready') return { ok: false };
      const previewId = preview?.checkpoint?.id || null;
      const loadedId = summary.status === 'ready' && summary.view ? summary.view.id : null;
      if (typeof expectedId !== 'string' || !expectedId) {
        actionError = '缺少摘要版本，请刷新后重试。';
        emit();
        return { ok: false, error: actionError };
      }
      if (expectedId !== previewId || expectedId !== loadedId) {
        actionError = '摘要已变更，请刷新后重试。';
        emit();
        return { ok: false, error: actionError };
      }
      if (typeof api?.botSummaryDelete !== 'function') {
        actionError = '当前无法删除摘要。';
        emit();
        return { ok: false, error: actionError };
      }
      const captured = context;
      const capturedBinding = lastBinding;
      const token = ++actionSeq;
      actionBusy = true;
      actionError = '';
      emit();
      try {
        const result = await api.botSummaryDelete({ sessionId: captured.sessionId, expectedId });
        if (disposed || token !== actionSeq) return { ok: false, stale: true };
        if (capturedBinding !== lastBinding || captured.windowKey !== context.windowKey
            || captured.sessionId !== context.sessionId || captured.generation !== context.generation
            || captured.memoryRevision !== context.memoryRevision || context.mode !== 'ready') return failStale();
        if (result?.ok === false) throw new Error(result.error || '删除摘要失败。');
        actionBusy = false;
        preview = null;
        lastBinding = summaryBinding(context, null);
        invalidateSummary(true);
        invalidateAction();
        emit();
        refresh();
        return { ok: true, result };
      } catch (caught) {
        if (disposed || token !== actionSeq) return { ok: false, stale: true };
        if (capturedBinding !== lastBinding) return failStale();
        actionBusy = false;
        actionError = cleanError(caught);
        emit();
        return { ok: false, error: actionError };
      }
    }

    function subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      open = false;
      clearTimer();
      requestSeq += 1;
      summarySeq += 1;
      actionSeq += 1;
      summary = { status: 'idle', view: null, error: '', sessionId: context.sessionId };
      listeners.clear();
    }

    return {
      setContext, refresh, openPopover, closePopover, togglePopover,
      setAutoSummary, loadSummary, deleteSummary, subscribe, dispose,
      getSnapshot: snapshot, isOpen: () => open,
    };
  }

  Object.assign(ui, {
    createBotUsageController, botUsageContext, botUsageDisplay: usageDisplay,
    BOT_USAGE_DEBOUNCE_MS: DEFAULT_DEBOUNCE_MS, BOT_USAGE_WARN_RATIO: WARN_RATIO,
  });
})();
