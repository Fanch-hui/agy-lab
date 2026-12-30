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

    const schedule = () => {
      if (disposed || frame) return;
      const raf = globalThis.requestAnimationFrame;
      frame = typeof raf === 'function'
        ? { raf: true, id: raf(() => { frame = null; flush(); }) }
        : { raf: false, id: setTimeout(() => { frame = null; flush(); }, 16) };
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
        messages: base.messages || [],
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
      } else if (ev.type === 'request_end') {
        const status = ev.status || 'completed';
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
      try { offEvent?.(); } catch { /* ignore */ }
      offEvent = null;
    }

    function send(text, { sessionId = null, requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 7)}` } = {}) {
      const clean = String(text || '').trim();
      if (!clean) return { ok: false, error: '消息不能为空。' };
      if (current) return { ok: false, error: '当前有生成中的回复，请等待完成或先停止。' };
      const sid = sessionId === null || sessionId === undefined ? (base.activeSessionId || '') : sessionId;
      if (typeof sid !== 'string' || !sid || !(base.sessions || []).some(s => s.id === sid)) {
        return { ok: false, error: '未找到该对话。' };
      }
      const req = {
        requestId, sessionId: sid, userText: clean, partial: '', liveStep: null,
        toolTrace: [], status: 'connecting', confirmed: false,
      };
      current = req;
      errorMsg = '';
      errorSessionId = '';
      setDraft(sid, '');
      flush();
      void (async () => {
        try {
          const result = await api.botSend(clean, undefined, { sessionId: sid, requestId });
          if (disposed || terminated.has(requestId) || current !== req) return;
          if (result?.aborted) errorMsg = '';
          current = null;
          await refresh();
        } catch (error) {
          if (disposed || terminated.has(requestId) || current !== req) return;
          current = null;
          errorMsg = cleanError(error);
          errorSessionId = sid;
          restoreDraft(requestId, sid, errorMsg, clean);
          await refresh();
        }
        schedule();
      })();
      return { ok: true, requestId };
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
      send, stop,
      setDraft: (sid, text) => { setDraft(sid, text); },
      getDraft,
      clearCurrent: () => mutate(async () => {
        const sid = base.activeSessionId || '';
        const next = await api.botClear(sid);
        setDraft(sid, '');
        return next;
      }),
      newSession: () => mutate(() => api.botNewSession?.()),
      switchSession: id => mutate(() => api.botSwitchSession?.(id)),
      deleteSession: id => mutate(async () => {
        const next = await api.botDeleteSession?.(id);
        setDraft(id, '');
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
