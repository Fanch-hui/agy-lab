'use strict';

// Main-window AGY Bot session state shared by the native conversation page and fallback chat.
(() => {
  const ui = globalThis.__agyLabUi || (globalThis.__agyLabUi = {});
  const { cleanError = error => String(error?.message || error || '执行失败') } = ui;
  const draftMap = () => {
    if (!(globalThis.__agyLabBotDrafts instanceof Map)) globalThis.__agyLabBotDrafts = new Map();
    return globalThis.__agyLabBotDrafts;
  };
  const getDraft = sessionId => draftMap().get(String(sessionId || '')) || '';
  const setDraft = (sessionId, text) => {
    const id = String(sessionId || '');
    if (!id) return;
    const map = draftMap();
    map.delete(id);
    if (text) {
      map.set(id, String(text));
      while (map.size > 40) map.delete(map.keys().next().value);
    }
  };
  const alertOnly = ev => ev && (ev.type === 'quota_alert' || String(ev.type || '').startsWith('task_'));

  function createBotWorkspaceController({ api, onSnapshot = null, onDraftRestore = null } = {}) {
    if (!api) throw new Error('createBotWorkspaceController requires api');
    let base = {
      revision: 0, config: { connectionId: null }, connections: [],
      sessions: [], messages: [], events: [], activeSessionId: '',
    };
    let current = null;
    let watermark = 0;
    let alerts = [];
    let errorMsg = '';
    let errorSessionId = '';
    let restore = null;
    let disposed = false;
    let started = false;
    let initializing = false;
    let buffered = [];
    let offEvent = null;
    let syncTask = null;
    let syncAgain = false;
    let frame = null;
    let snapshot = null;
    const terminated = new Map();
    let authorization = null;
    const localReceipts = new Map();
    const usageController = typeof ui.createBotUsageController === 'function'
      ? ui.createBotUsageController({
          api,
          onStateChanged: next => {
            if (!next || disposed) return;
            acceptBase(next);
            flush();
          },
        })
      : null;

    const schedule = () => {
      if (disposed || frame) return;
      const raf = globalThis.requestAnimationFrame;
      frame = typeof raf === 'function'
        ? { raf: true, id: raf(() => { frame = null; flush(); }) }
        : { raf: false, id: setTimeout(() => { frame = null; flush(); }, 16) };
    };

    const historyUi = typeof ui.createBotHistoryUi === 'function'
      ? ui.createBotHistoryUi({
          api,
          onChange: () => {
            syncUsage();
            if (!disposed) schedule();
          },
        })
      : null;

    function syncUsage() {
      if (!usageController || disposed || typeof ui.botUsageContext !== 'function') return;
      const sid = base.activeSessionId || '';
      usageController.setContext(ui.botUsageContext(
        base, getDraft(sid), historyUi ? historyUi.getReferenceIds() : [],
      ));
    }

    const syncHistorySession = state => {
      if (!historyUi || !state) return;
      const sid = state.activeSessionId || '';
      const info = (state.sessions || []).find(item => item.id === sid);
      const generation = Number(state.history?.generation ?? info?.generation ?? 0);
      historyUi.syncSession({
        sessionId: sid, generation,
        messages: Array.isArray(state.messages) ? state.messages : [],
        history: state.history || null,
        sessions: Array.isArray(state.sessions) ? state.sessions : [],
        memoryRevision: state.memoryRevision === undefined ? null : state.memoryRevision,
      });
    };

    const buildSnapshot = () => {
      const sid = base.activeSessionId || '';
      const req = current && current.sessionId === sid ? current : null;
      const echoed = Boolean(req && (base.messages || []).some(m => m?.requestId === req.requestId && m.role === 'user'));
      return {
        revision: Math.max(Number(base.revision) || 0, watermark),
        state: base,
        activeSessionId: sid,
        sessions: base.sessions || [],
        messages: historyUi ? historyUi.getMessages(sid) : (base.messages || []),
        history: historyUi ? {
          sessionId: sid, ...historyUi.getMeta(sid),
          generation: Number(base.history?.generation ?? (base.sessions || []).find(item => item.id === sid)?.generation ?? 0),
        } : (base.history || null),
        historyUi: historyUi ? historyUi.getState() : null,
        connections: base.connections || [],
        config: base.config || { connectionId: null },
        events: alerts.slice(),
        sending: Boolean(current),
        activeRequest: req ? {
          requestId: req.requestId,
          sessionId: req.sessionId,
          status: req.status,
          partial: req.partial,
          liveStep: req.liveStep ? { ...req.liveStep } : null,
        } : null,
        pendingUserText: req && !echoed ? (req.userText || '') : '',
        pendingEchoed: Boolean(req && echoed),
        streamingText: req ? req.partial : '',
        liveStep: req?.liveStep ? { ...req.liveStep } : null,
        liveToolTrace: req?.toolTrace ? req.toolTrace.map(t => ({ ...t })) : [],
        errorMsg,
        errorSessionId,
        restoreDraft: restore,
        draft: getDraft(sid),
        authorization: authorization && authorization.sessionId === sid ? {
          ...authorization,
          recipient: authorization.recipient ? { ...authorization.recipient } : null,
          scope: authorization.scope ? { ...authorization.scope } : null,
          options: Array.isArray(authorization.options) ? authorization.options.slice() : ['once', 'session', 'cancel'],
        } : null,
        localReceipts: (localReceipts.get(sid) || []).map(item => {
          const { memoryDraft, ...rest } = item;
          return { ...rest, ...(memoryDraft ? { memoryDraft: { ...memoryDraft } } : {}) };
        }),
      };
    };

    const flush = () => {
      if (frame) {
        if (frame.raf) globalThis.cancelAnimationFrame?.(frame.id);
        else clearTimeout(frame.id);
        frame = null;
      }
      if (disposed) return snapshot;
      snapshot = buildSnapshot();
      try { onSnapshot?.(snapshot); } catch { /* isolate consumers */ }
      return snapshot;
    };

    const acceptBase = next => {
      if (!next || typeof next !== 'object' || disposed) return false;
      const rev = Number(next.revision);
      const hasRev = Number.isFinite(rev);
      if (hasRev && rev < watermark) return false;
      const baseRev = Number(base.revision) || 0;
      if (hasRev && rev < baseRev) return false;
      base = next;
      if (hasRev) watermark = Math.max(watermark, rev);
      syncHistorySession(next);
      syncUsage();
      if (Array.isArray(next.sessions)) {
        const alive = new Set(next.sessions.map(session => session.id));
        for (const sessionId of [...localReceipts.keys()]) {
          if (!alive.has(sessionId)) localReceipts.delete(sessionId);
        }
      }
      if (Array.isArray(next.events)) {
        for (const ev of next.events) {
          if (alertOnly(ev) && !alerts.some(old => old?.id === ev.id)) alerts.push(ev);
        }
        alerts = alerts.slice(-50);
      }
      const server = next.activeRequest;
      if (server && server.channel === 'desktop') {
        if (!current || current.requestId !== server.requestId || current.sessionId !== server.sessionId) {
          current = {
            requestId: server.requestId,
            sessionId: server.sessionId,
            status: server.status || 'connecting',
            partial: typeof server.partial === 'string' ? server.partial : '',
            liveStep: server.liveStep ? { ...server.liveStep } : null,
            toolTrace: [],
            userText: '',
            confirmed: true,
            startedRevision: hasRev ? rev : 0,
            appliedRevision: hasRev ? rev : -1,
          };
        } else {
          const applied = current.appliedRevision === undefined ? -1 : current.appliedRevision;
          if (!hasRev || rev >= applied) {
            current.confirmed = true;
            current.status = server.status || current.status;
            if (typeof server.partial === 'string') current.partial = server.partial;
            if (server.liveStep) current.liveStep = { ...server.liveStep };
            if (hasRev) current.appliedRevision = rev;
          }
        }
      }
      return true;
    };

    const refresh = () => {
      if (disposed || typeof api.botState !== 'function') return Promise.resolve();
      if (syncTask) { syncAgain = true; return syncTask; }
      syncTask = (async () => {
        do {
          syncAgain = false;
          try { acceptBase(await api.botState()); }
          catch (error) { if (!disposed) { errorMsg = cleanError(error); errorSessionId = base.activeSessionId || ''; } }
        } while (syncAgain && !disposed);
        syncTask = null;
        if (!disposed) schedule();
      })();
      return syncTask;
    };

    const restoreDraft = (requestId, sessionId, message, fallbackText = '') => {
      const req = current?.requestId === requestId ? current : null;
      const text = req?.userText || fallbackText || '';
      if (!text || getDraft(sessionId)) return;
      setDraft(sessionId, text);
      syncUsage();
      restore = { sessionId, text, nonce: (restore?.nonce || 0) + 1 };
      errorMsg = errorMsg || message || '执行失败';
      errorSessionId = sessionId;
      try { onDraftRestore?.({ sessionId, text }); } catch { /* ignore */ }
    };

    const handleChat = ev => {
      if (!ev || ev.source !== 'bot' || ev.channel !== 'desktop') return;
      const req = current;
      const exact = Boolean(req && ev.requestId === req.requestId && ev.sessionId === req.sessionId);
      if (ev.type === 'request_start') {
        if (!exact) {
          if (req) { refresh(); return; }
          current = {
            requestId: ev.requestId, sessionId: ev.sessionId, status: ev.status || 'connecting',
            partial: '', liveStep: null, toolTrace: [], userText: '', confirmed: true,
            startedRevision: Number(ev.revision) || watermark, appliedRevision: Number(ev.revision) || watermark,
          };
        } else {
          req.confirmed = true;
          req.startedRevision = req.startedRevision ?? (Number(ev.revision) || watermark);
          req.appliedRevision = Math.max(req.appliedRevision ?? -1, Number(ev.revision) || watermark);
        }
        refresh();
        schedule();
        return;
      }
      if (!exact) return;
      const evRev = Number(ev.revision);
      if (Number.isFinite(evRev)) req.appliedRevision = Math.max(req.appliedRevision ?? -1, evRev);
      if (ev.type === 'stream_delta') {
        req.partial += String(ev.delta || '');
        req.status = 'streaming';
        req.liveStep = null;
        schedule();
      } else if (ev.type === 'stream_reset') {
        req.partial = '';
        req.liveStep = null;
        schedule();
      } else if (ev.type === 'tool_call') {
        req.status = 'tools';
        req.liveStep = { kind: 'tool_call', name: ev.name, toolCallId: ev.toolCallId };
        req.toolTrace.push({ toolCallId: ev.toolCallId, name: ev.name, ok: null,
          ...(ev.argsSummary ? { argsSummary: ev.argsSummary } : {}) });
        schedule();
      } else if (ev.type === 'tool_result') {
        req.liveStep = { kind: 'tool_result', name: ev.name, ok: Boolean(ev.ok), toolCallId: ev.toolCallId };
        const item = req.toolTrace.find(t => t.toolCallId === ev.toolCallId);
        if (item) {
          item.ok = Boolean(ev.ok);
          if (ev.summary) item.summary = ev.summary;
        }
        schedule();
      } else if (ev.type === 'summary_progress') {
        req.liveStep = {
          kind: 'summary', status: ev.status || 'running',
          ...(ev.startSeq ? { startSeq: ev.startSeq } : {}),
          ...(ev.endSeq ? { endSeq: ev.endSeq } : {}),
          ...(ev.reason ? { reason: ev.reason } : {}),
        };
        schedule();
      } else if (ev.type === 'request_end') {
        const status = ev.status || 'completed';
        if (exact && status === 'completed' && Array.isArray(req?.referenceIds) && req.referenceIds.length) {
          historyUi?.clearReferences();
        }
        terminated.set(ev.requestId, { status, error: ev.error || '' });
        while (terminated.size > 20) terminated.delete(terminated.keys().next().value);
        if (status === 'error') {
          errorMsg = ev.error || '执行失败';
          errorSessionId = ev.sessionId;
          restoreDraft(ev.requestId, ev.sessionId, errorMsg);
        } else if (errorSessionId === ev.sessionId) {
          errorMsg = '';
        }
        current = null;
        refresh();
        schedule();
      }
    };

    const handleEvent = ev => {
      if (disposed || !ev) return;
      if (initializing) {
        buffered.push(ev);
        if (buffered.length > 500) buffered.splice(0, buffered.length - 500);
        return;
      }
      const rev = Number(ev.revision);
      if (Number.isFinite(rev)) {
        if (rev <= watermark) return;
        watermark = rev;
      }
      if (alertOnly(ev)) {
        alerts = [...alerts.filter(old => old?.id !== ev.id), ev].slice(-50);
        schedule();
        return;
      }
      if (ev.type === 'state_changed') {
        refresh();
        return;
      }
      handleChat(ev);
    };

    async function start() {
      if (disposed || started) return snapshot;
      started = true;
      initializing = true;
      if (typeof api.onBotEvent === 'function') offEvent = api.onBotEvent(handleEvent);
      try { acceptBase(await api.botState()); }
      catch (error) { errorMsg = cleanError(error); }
      initializing = false;
      const queued = buffered.splice(0);
      for (const ev of queued) handleEvent(ev);
      flush();
      return snapshot;
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      if (frame) {
        if (frame.raf) globalThis.cancelAnimationFrame?.(frame.id);
        else clearTimeout(frame.id);
        frame = null;
      }
      buffered.length = 0;
      try { usageController?.dispose?.(); } catch { /* ignore */ }
      try { offEvent?.(); } catch { /* ignore */ }
      offEvent = null;
    }

    async function applySendResult(req, clean, result) {
      if (disposed) return;
      if (result?.needsAuthorization) {
        if (current !== req) return;
        current = null;
        authorization = {
          requestId: result.requestId || req.requestId,
          sessionId: req.sessionId,
          text: clean,
          challenge: result.challenge,
          recipient: result.recipient || null,
          scope: result.scope || null,
          message: result.message || '',
          options: result.options || ['once', 'session', 'cancel'],
          referenceIds: Array.isArray(req.referenceIds) ? req.referenceIds.slice() : [],
        };
        if (!getDraft(req.sessionId)) restoreDraft(req.requestId, req.sessionId, '', clean);
        schedule();
        return;
      }
      if (result?.cancelled) {
        if (current === req) current = null;
        schedule();
        return;
      }
      if (current === req) current = null;
      if (!result?.localOnly && !result?.aborted && !result?.error
          && Array.isArray(req.referenceIds) && req.referenceIds.length) {
        historyUi?.clearReferences();
      }
      if (result?.localOnly) {
        const list = localReceipts.get(req.sessionId) || [];
        list.push({
          id: `local-u-${req.requestId}`, requestId: req.requestId, role: 'user', text: clean, localOnly: true, localState: 'done',
        }, {
          id: `local-a-${req.requestId}`, requestId: req.requestId, role: 'assistant', text: String(result.reply || ''),
          localOnly: true, localState: result.memoryDraft ? 'confirm-memory' : 'done',
          ...(result.memoryDraft ? { memoryDraft: { ...result.memoryDraft } } : {}),
        });
        while (list.length > 30) list.shift();
        localReceipts.set(req.sessionId, list);
        if (getDraft(req.sessionId) === clean) setDraft(req.sessionId, '');
        syncUsage();
        schedule();
        return;
      }
      await refresh();
      schedule();
    }

    function send(text, { sessionId = null, requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 7)}` } = {}) {
      const clean = String(text || '').trim();
      if (!clean) return { ok: false, error: '消息不能为空。' };
      if (current) return { ok: false, error: '当前有生成中的回复，请等待完成或先停止。' };
      const sid = sessionId === null || sessionId === undefined ? (base.activeSessionId || '') : sessionId;
      if (typeof sid !== 'string' || !sid || !(base.sessions || []).some(s => s.id === sid)) {
        return { ok: false, error: '未找到该对话。' };
      }
      const referenceIds = historyUi ? historyUi.getReferenceIds() : [];
      const req = {
        requestId, sessionId: sid, userText: clean, partial: '', liveStep: null,
        toolTrace: [], status: 'connecting', confirmed: false, referenceIds,
      };
      authorization = null;
      current = req;
      errorMsg = '';
      errorSessionId = '';
      setDraft(sid, '');
      syncUsage();
      flush();
      void (async () => {
        try {
          const result = await api.botSend(clean, undefined, {
            sessionId: sid, requestId, ...(referenceIds.length ? { referenceIds } : {}),
          });
          if (disposed || terminated.has(requestId) || current !== req) return;
          if (result?.aborted) errorMsg = '';
          await applySendResult(req, clean, result);
        } catch (error) {
          if (disposed || terminated.has(requestId) || current !== req) return;
          current = null;
          errorMsg = cleanError(error);
          errorSessionId = sid;
          restoreDraft(requestId, sid, errorMsg, clean);
          await refresh();
          schedule();
        }
      })();
      return { ok: true, requestId };
    }

    function confirmAuthorization(choice) {
      if (disposed || !authorization) return { ok: false, error: '没有待确认的发送授权。' };
      const auth = authorization;
      const currentRefs = historyUi ? historyUi.getReferenceIds() : [];
      const authRefs = Array.isArray(auth.referenceIds) ? auth.referenceIds : [];
      if (JSON.stringify(currentRefs) !== JSON.stringify(authRefs)) {
        authorization = null;
        errorMsg = '引用内容已变更，请重新发送并确认。';
        errorSessionId = auth.sessionId;
        schedule();
        return { ok: false, error: errorMsg };
      }
      if (choice !== 'once' && choice !== 'session') {
        authorization = null;
        schedule();
        return { ok: true, cancelled: true };
      }
      if (current) return { ok: false, error: '当前有生成中的回复，请等待完成或先停止。' };
      authorization = null;
      const req = {
        requestId: auth.requestId, sessionId: auth.sessionId, userText: auth.text,
        partial: '', liveStep: null, toolTrace: [], status: 'connecting', confirmed: false,
        referenceIds: Array.isArray(auth.referenceIds) ? auth.referenceIds.slice() : [],
      };
      current = req;
      errorMsg = '';
      errorSessionId = '';
      flush();
      void (async () => {
        try {
          const result = await api.botSend(auth.text, undefined, {
            sessionId: auth.sessionId, requestId: auth.requestId,
            recipientChallenge: auth.challenge, recipientChoice: choice,
            ...(req.referenceIds.length ? { referenceIds: req.referenceIds } : {}),
          });
          if (disposed || terminated.has(auth.requestId) || current !== req) return;
          if (getDraft(auth.sessionId) === auth.text) setDraft(auth.sessionId, '');
          syncUsage();
          await applySendResult(req, auth.text, result);
        } catch (error) {
          if (disposed || terminated.has(auth.requestId) || current !== req) return;
          current = null;
          errorMsg = cleanError(error);
          errorSessionId = auth.sessionId;
          restoreDraft(auth.requestId, auth.sessionId, errorMsg, auth.text);
          await refresh();
          schedule();
        }
      })();
      return { ok: true };
    }

    function dismissReceipt(sessionId, id) {
      const list = localReceipts.get(sessionId);
      if (!list) return;
      localReceipts.set(sessionId, list.filter(item => item.id !== id && item.requestId !== id));
      schedule();
    }

    async function resolveMemoryDraft(sessionId, draftId, accept) {
      const list = localReceipts.get(sessionId) || [];
      const item = list.find(entry => entry.memoryDraft?.draftId === draftId);
      if (!item || item.localState === 'busy') return { ok: false };
      item.localState = 'busy';
      schedule();
      try {
        if (accept) {
          const res = await api.botMemoryCommit({ draftId, operationId: `ui-memory-${draftId}-${Date.now()}` });
          if (!res?.ok) throw new Error(res?.error || '保存记忆失败。');
          item.text += '\n已确认保存到长期记忆，下一轮生效。';
        } else {
          item.text += '\n已取消保存，未写入长期记忆。';
        }
        item.memoryDraft = null;
        item.localState = 'done';
        item.error = '';
        return { ok: true };
      } catch (error) {
        item.localState = 'confirm-memory';
        item.error = cleanError(error);
        return { ok: false, error: item.error };
      } finally {
        schedule();
      }
    }

    async function stop() {
      const req = current;
      if (!req) return { aborted: false };
      req.status = 'stopping';
      schedule();
      try {
        const res = await api.botAbort?.({ sessionId: req.sessionId, requestId: req.requestId });
        if (res?.aborted === false && current?.requestId === req.requestId) req.status = req.status === 'stopping' ? 'streaming' : req.status;
        return res;
      } catch (error) {
        errorMsg = cleanError(error);
        errorSessionId = req.sessionId;
        flush();
        return { aborted: false, error: errorMsg };
      }
    }

    function guardBusy() {
      if (!current) return null;
      errorMsg = '当前有生成中的回复，请等待完成或先停止。';
      flush();
      return { ok: false, error: errorMsg };
    }

    async function mutate(action) {
      const busy = guardBusy();
      if (busy) return busy;
      try {
        const next = await action();
        if (next) {
          acceptBase(next);
          if (!current) { errorMsg = ''; errorSessionId = ''; }
          flush();
        }
        return { ok: true, state: next };
      } catch (error) {
        errorMsg = cleanError(error);
        flush();
        return { ok: false, error: errorMsg };
      }
    }

    return {
      start, dispose, flush, refresh,
      replaceState: next => { if (acceptBase(next) && !current) { errorMsg = ''; errorSessionId = ''; } flush(); },
      getSnapshot: () => snapshot || (snapshot = buildSnapshot()),
      send, stop, confirmAuthorization, dismissReceipt, resolveMemoryDraft,
      setDraft: (sid, text) => { setDraft(sid, text); syncUsage(); },
      getDraft,
      getUsageController: () => usageController,
      loadEarlier: () => historyUi?.loadEarlier(),
      openHistorySearch: scope => historyUi?.openSearch(scope),
      closeHistorySearch: () => historyUi?.closeSearch(),
      runHistorySearch: query => historyUi?.runSearch(query),
      loadMoreHistorySearch: () => historyUi?.loadMoreSearch(),
      openHistorySource: input => historyUi?.openSource(input),
      closeHistorySource: () => historyUi?.closeSource(),
      toggleReference: item => {
        const before = historyUi ? historyUi.getReferenceIds().join('\u0000') : '';
        const res = historyUi?.toggleReference(item);
        const after = historyUi ? historyUi.getReferenceIds().join('\u0000') : '';
        if (authorization && before !== after) { authorization = null; errorMsg = ''; schedule(); }
        return res;
      },
      removeReference: id => {
        const before = historyUi ? historyUi.getReferenceIds().join('\u0000') : '';
        historyUi?.removeReference(id);
        const after = historyUi ? historyUi.getReferenceIds().join('\u0000') : '';
        if (authorization && before !== after) { authorization = null; errorMsg = ''; schedule(); }
      },
      clearReferences: () => {
        const before = historyUi ? historyUi.getReferenceIds().join('\u0000') : '';
        historyUi?.clearReferences();
        const after = historyUi ? historyUi.getReferenceIds().join('\u0000') : '';
        if (authorization && before !== after) { authorization = null; errorMsg = ''; schedule(); }
      },
      getHistoryController: () => historyUi,
      clearCurrent: () => mutate(async () => {
        const sid = base.activeSessionId || '';
        const next = await api.botClear(sid);
        historyUi?.invalidateSession(sid);
        setDraft(sid, '');
        localReceipts.delete(sid);
        if (authorization?.sessionId === sid) authorization = null;
        return next;
      }),
      newSession: options => mutate(() => api.botNewSession?.(options || undefined)),
      switchSession: id => mutate(() => api.botSwitchSession?.(id)),
      deleteSession: (id, options = {}) => mutate(async () => {
        const next = await api.botDeleteSession?.(id, options);
        historyUi?.invalidateSession(id);
        setDraft(id, '');
        localReceipts.delete(id);
        if (authorization?.sessionId === id) authorization = null;
        return next;
      }),
      updateConfig: patch => mutate(() => api.botConfig(patch)),
      dismissEvents: async ids => {
        try {
          const next = await api.botDismissEvents?.(ids);
          if (Array.isArray(next?.events)) {
            const idsKeep = new Set(next.events.map(e => e.id));
            alerts = alerts.filter(e => idsKeep.has(e.id));
          } else alerts = [];
          flush();
        } catch { /* ignore */ }
      },
    };
  }

  Object.assign(ui, {
    createBotWorkspaceController,
    botDraftGet: getDraft,
    botDraftSet: setDraft,
    botDraftClear: id => setDraft(id, ''),
  });
})();
