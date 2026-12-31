'use strict';

// Shared Bot history state: paging cache, scoped search, controlled source reader, and explicit references.
(() => {
  const ui = globalThis.__agyLabUi || (globalThis.__agyLabUi = {});
  const MAX_REFERENCES = 3;
  const PAGE_LIMIT = 50;
  const SEARCH_LIMIT = 10;

  function messageKey(message) {
    if (!message) return '';
    if (message.messageId) return `id:${message.messageId}`;
    if (message.seq !== undefined && message.seq !== null) return `seq:${message.seq}`;
    return `row:${message.role || ''}:${message.timestamp || ''}:${String(message.text || '').slice(0, 32)}`;
  }

  function seqValue(message) {
    const value = Number(message?.seq);
    return Number.isFinite(value) ? value : 0;
  }

  function mergeMessages(base, incoming, preferIncoming = false) {
    const map = new Map();
    for (const item of Array.isArray(base) ? base : []) {
      if (item) map.set(messageKey(item), { ...item });
    }
    for (const item of Array.isArray(incoming) ? incoming : []) {
      if (!item) continue;
      const key = messageKey(item);
      if (preferIncoming || !map.has(key)) map.set(key, { ...item });
    }
    return [...map.values()].sort((a, b) => seqValue(a) - seqValue(b)
      || String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
  }

  function cloneResult(item) {
    return {
      messageId: item.messageId, sessionId: item.sessionId, seq: Number(item.seq),
      role: item.role, snippet: item.snippet || '', createdAt: item.createdAt || '',
      projectId: item.projectId || null, projectName: item.projectName || null,
      sessionTitle: item.sessionTitle || '', temporary: Boolean(item.temporary),
      referenceable: item.referenceable !== false,
    };
  }

  function cloneReference(item) {
    return {
      messageId: item.messageId, sessionId: item.sessionId, seq: Number(item.seq),
      role: item.role, snippet: String(item.snippet || '').slice(0, 140),
      sessionTitle: item.sessionTitle || '', temporary: Boolean(item.temporary),
    };
  }

  function snippetForSource(source) {
    const clean = String(source?.text || '').replace(/\s+/g, ' ').trim();
    return clean.length > 120 ? `${clean.slice(0, 119)}…` : clean;
  }

  function createBotHistoryUi({ api, onChange = () => {} } = {}) {
    let activeSessionId = '';
    let lastMemoryRevision;
    const loaded = new Map();
    let references = [];
    let search = {
      open: false, scope: 'session', input: '', query: '',
      loading: false, results: [], nextCursor: null, hasMore: false, error: '',
    };
    let reader = { open: false, loading: false, messageId: null, sessionId: null, seq: null, highlight: '', source: null, error: '' };
    let searchToken = 0;
    let readerToken = 0;
    let loadToken = 0;
    let referenceError = '';
    const notify = () => { try { onChange(); } catch { /* isolate */ } };

    function entryFor(sessionId) {
      return loaded.get(String(sessionId || '')) || null;
    }

    function resetTransient() {
      searchToken += 1;
      readerToken += 1;
      search = { open: false, scope: 'session', input: '', query: '', loading: false, results: [], nextCursor: null, hasMore: false, error: '' };
      reader = { open: false, loading: false, messageId: null, sessionId: null, seq: null, highlight: '', source: null, error: '' };
      references = [];
      referenceError = '';
    }

    function invalidateMemoryChange() {
      searchToken += 1;
      readerToken += 1;
      loadToken += 1;
      loaded.clear();
      loadEarlierError = '';
      search = { ...search, loading: false, results: [], nextCursor: null, hasMore: false, error: '' };
      reader = { open: false, loading: false, messageId: null, sessionId: null, seq: null, highlight: '', source: null, error: '' };
      references = [];
      referenceError = '';
    }

    function syncSession({
      sessionId = '', generation = 0, messages = [], history = null, memoryRevision = null, sessions = [],
    } = {}) {
      const sid = String(sessionId || '');
      const gen = Number(generation ?? history?.generation ?? 0);
      const previous = loaded.get(sid);
      if (sid !== activeSessionId || (previous && previous.generation !== gen)) {
        activeSessionId = sid;
        loaded.clear();
        loadToken += 1;
        resetTransient();
        loadEarlierError = '';
      }
      if (memoryRevision !== undefined && memoryRevision !== null) {
        if (lastMemoryRevision !== undefined && lastMemoryRevision !== memoryRevision) invalidateMemoryChange();
        lastMemoryRevision = memoryRevision;
      }
      if (sid) {
        const alive = new Set((Array.isArray(sessions) ? sessions : []).map(item => item?.id).filter(Boolean));
        if (alive.size && references.length) {
          references = references.filter(ref => alive.has(ref.sessionId));
          if (references.length === 0) referenceError = '';
        }
      }
      if (!sid) { notify(); return; }
      let entry = loaded.get(sid);
      if (!entry || entry.generation !== gen) {
        entry = {
          sessionId: sid, generation: gen, messages: [], hasMore: Boolean(history?.hasMore),
          nextBeforeSeq: history?.nextBeforeSeq ?? null, total: Number(history?.total || 0),
          loadedEarlier: false, loading: false, error: '',
        };
        loaded.set(sid, entry);
      }
      const merged = mergeMessages(entry.messages, messages, true);
      entry.messages = merged;
      const total = Number(history?.total);
      if (Number.isFinite(total) && total >= 0) entry.total = Math.max(total, merged.length);
      else entry.total = Math.max(entry.total, merged.length);
      if (!entry.loadedEarlier) {
        entry.hasMore = Boolean(history?.hasMore);
        const seqs = merged.map(seqValue).filter(seq => seq > 0);
        const minSeq = seqs.length ? Math.min(...seqs) : null;
        entry.nextBeforeSeq = entry.hasMore ? (minSeq ?? history?.nextBeforeSeq ?? null) : null;
      }
      notify();
    }

    let loadEarlierError = '';

    async function loadEarlier() {
      const sid = activeSessionId;
      const entry = entryFor(sid);
      if (!entry || entry.loading || !entry.hasMore) return { ok: false };
      const generation = entry.generation;
      const cursor = entry.nextBeforeSeq ?? (entry.messages.length ? Math.min(...entry.messages.map(seqValue).filter(Boolean)) : null);
      if (!cursor) { entry.hasMore = false; entry.nextBeforeSeq = null; notify(); return { ok: false }; }
      const token = ++loadToken;
      entry.loading = true;
      entry.error = '';
      loadEarlierError = '';
      notify();
      try {
        if (typeof api?.botHistoryPage !== 'function') throw new Error('当前无法加载更早消息。');
        const page = await api.botHistoryPage(sid, cursor, PAGE_LIMIT);
        const current = entryFor(sid);
        if (activeSessionId !== sid || !current || current.generation !== generation || token !== loadToken) {
          return { ok: false, stale: true };
        }
        if (page?.sessionId && page.sessionId !== sid) throw new Error('分页会话不匹配。');
        const incoming = Array.isArray(page?.messages) ? page.messages : [];
        current.messages = mergeMessages(current.messages, incoming, false);
        current.total = Math.max(Number(page?.total || 0), current.total, current.messages.length);
        current.loadedEarlier = true;
        const more = Boolean(page?.hasMore) && incoming.length > 0;
        current.hasMore = more;
        current.nextBeforeSeq = more ? (page?.nextBeforeSeq ?? null) : null;
        current.loading = false;
        current.error = '';
        notify();
        return { ok: true, page };
      } catch (error) {
        const current = entryFor(sid);
        if (current && activeSessionId === sid && current.generation === generation && token === loadToken) {
          current.loading = false;
          current.error = String(error?.message || error || '加载失败');
          loadEarlierError = current.error;
        }
        notify();
        return { ok: false, error: String(error?.message || error || '加载失败') };
      }
    }

    function openSearch(scope = 'session') {
      searchToken += 1;
      readerToken += 1;
      search = {
        open: true, scope: scope === 'project' ? 'project' : 'session', input: '', query: '',
        loading: false, results: [], nextCursor: null, hasMore: false, error: '',
      };
      reader = { open: false, loading: false, messageId: null, sessionId: null, seq: null, highlight: '', source: null, error: '' };
      notify();
    }

    function setSearchInput(value) { search.input = String(value || ''); }

    async function runSearch(queryOverride = null, { append = false } = {}) {
      if (!search.open) return { ok: false };
      const input = queryOverride === null || queryOverride === undefined ? search.input : String(queryOverride);
      search.input = input;
      const query = input.trim();
      if (!query) {
        searchToken += 1;
        search = { ...search, query: '', loading: false, results: [], nextCursor: null, hasMore: false, error: '' };
        notify();
        return { ok: true, results: [] };
      }
      if (append && (search.loading || !search.hasMore)) return { ok: false };
      const sid = activeSessionId;
      const scope = search.scope;
      const cursor = append ? search.nextCursor : null;
      const token = ++searchToken;
      search = {
        ...search, query, loading: true, error: '',
        ...(append ? {} : { results: [], nextCursor: null, hasMore: false }),
      };
      notify();
      try {
        if (typeof api?.botHistorySearch !== 'function') throw new Error('当前无法搜索历史。');
        const page = await api.botHistorySearch({
          sessionId: sid || null, scope, query, limit: SEARCH_LIMIT, ...(cursor ? { cursor } : {}),
        });
        if (token !== searchToken || !search.open || activeSessionId !== sid || search.query !== query
          || search.scope !== scope) return { ok: false, stale: true };
        const incoming = (Array.isArray(page?.results) ? page.results : []).map(cloneResult);
        const map = new Map();
        if (append) for (const item of search.results) map.set(item.messageId, item);
        for (const item of incoming) map.set(item.messageId, item);
        search.results = [...map.values()];
        search.nextCursor = page?.nextCursor || null;
        search.hasMore = Boolean(page?.hasMore);
        search.loading = false;
        search.error = '';
        notify();
        return { ok: true, page };
      } catch (error) {
        if (token === searchToken && search.open && activeSessionId === sid) {
          search.loading = false;
          search.error = String(error?.message || error || '搜索失败');
          notify();
        }
        return { ok: false, error: String(error?.message || error || '搜索失败') };
      }
    }

    async function loadMoreSearch() { return runSearch(search.query, { append: true }); }

    function closeSearch() {
      searchToken += 1;
      readerToken += 1;
      search = { ...search, open: false, loading: false, error: '', results: [], nextCursor: null, hasMore: false };
      reader = { open: false, loading: false, messageId: null, sessionId: null, seq: null, highlight: '', source: null, error: '' };
      notify();
    }

    async function openSource({ messageId, sessionId = null, seq = null, highlight = '' } = {}) {
      if (!messageId) return { ok: false };
      const token = ++readerToken;
      const currentSid = activeSessionId;
      reader = {
        open: true, loading: true, messageId, sessionId: sessionId || null, seq,
        highlight: String(highlight || search.query || ''), source: null, error: '',
      };
      notify();
      try {
        if (typeof api?.botHistorySource !== 'function') throw new Error('当前无法读取原文。');
        const source = await api.botHistorySource({
          messageId, ...(currentSid ? { sessionId: currentSid } : {}),
        });
        if (token !== readerToken || !reader.open || reader.messageId !== messageId || activeSessionId !== currentSid) {
          return { ok: false, stale: true };
        }
        reader.loading = false;
        reader.source = source;
        reader.error = '';
        notify();
        return { ok: true, source };
      } catch (error) {
        if (token === readerToken && reader.open && reader.messageId === messageId) {
          reader.loading = false;
          reader.error = String(error?.message || error || '读取原文失败');
          notify();
        }
        return { ok: false, error: String(error?.message || error || '读取原文失败') };
      }
    }

    function retrySource() {
      if (!reader.messageId) return Promise.resolve({ ok: false });
      return openSource({
        messageId: reader.messageId, sessionId: reader.sessionId, highlight: reader.highlight,
      });
    }

    function closeSource() {
      readerToken += 1;
      reader = { open: false, loading: false, messageId: null, sessionId: null, seq: null, highlight: '', source: null, error: '' };
      notify();
    }

    function toggleReference(item) {
      if (!item?.messageId) return { ok: false };
      const existing = references.findIndex(ref => ref.messageId === item.messageId);
      if (existing < 0 && (item.referenceable === false || item.legacy === true)) {
        referenceError = '历史旧格式消息仅可查看，请先升级本地历史库后再引用。';
        notify();
        return { ok: false, error: referenceError };
      }
      if (existing >= 0) {
        references = references.filter(ref => ref.messageId !== item.messageId);
        referenceError = '';
        notify();
        return { ok: true, selected: false };
      }
      if (references.length >= MAX_REFERENCES) {
        referenceError = '最多选择 3 条原文引用。';
        notify();
        return { ok: false, error: referenceError };
      }
      const source = reader.open && reader.source?.messageId === item.messageId ? reader.source : null;
      const snippet = source ? snippetForSource(source) : String(item.snippet || '').slice(0, 140);
      references = [...references, cloneReference({ ...item, snippet })];
      referenceError = '';
      notify();
      return { ok: true, selected: true };
    }

    function removeReference(messageId) {
      references = references.filter(ref => ref.messageId !== messageId);
      referenceError = '';
      notify();
    }

    function clearReferences() {
      if (!references.length && !referenceError) return;
      references = [];
      referenceError = '';
      notify();
    }

    function getReferenceIds() { return references.map(ref => ref.messageId); }
    function isReferenceSelected(messageId) { return references.some(ref => ref.messageId === messageId); }

    function invalidateSession(sessionId = activeSessionId) {
      const sid = String(sessionId || '');
      if (sid) loaded.delete(sid);
      if (!sid || sid === activeSessionId) {
        loadToken += 1;
        resetTransient();
      }
      notify();
    }

    function getMessages(sessionId = activeSessionId) {
      return (entryFor(sessionId)?.messages || []).map(item => ({ ...item }));
    }

    function getMeta(sessionId = activeSessionId) {
      const entry = entryFor(sessionId);
      if (!entry) return { hasMore: false, nextBeforeSeq: null, total: 0, loading: false, error: loadEarlierError || '' };
      return {
        hasMore: Boolean(entry.hasMore), nextBeforeSeq: entry.nextBeforeSeq ?? null,
        total: Number(entry.total || entry.messages.length), loading: Boolean(entry.loading),
        error: entry.error || '',
      };
    }

    function getState() {
      return {
        sessionId: activeSessionId,
        meta: getMeta(activeSessionId),
        references: references.map(cloneReference),
        referenceError,
        search: {
          ...search, results: search.results.map(cloneResult),
        },
        reader: {
          ...reader, source: reader.source ? { ...reader.source } : null,
        },
      };
    }

    return {
      syncSession, loadEarlier, openSearch, setSearchInput, runSearch, loadMoreSearch, closeSearch,
      openSource, retrySource, closeSource, toggleReference, removeReference, clearReferences,
      getReferenceIds, isReferenceSelected, invalidateSession, invalidateMemoryChange,
      getMessages, getMeta, getState,
    };
  }

  Object.assign(ui, { createBotHistoryUi, BOT_HISTORY_MAX_REFERENCES: MAX_REFERENCES });
})();
