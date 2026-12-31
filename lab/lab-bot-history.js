'use strict';

// Shared Bot history DOM views: lightweight load-earlier bar, reference chips, search results and source reader.
(() => {
  const ui = globalThis.__agyLabUi || (globalThis.__agyLabUi = {});
  const maxReferences = () => Number(ui.BOT_HISTORY_MAX_REFERENCES) || 3;

  function highlightInto(container, text, query) {
    const doc = globalThis.document;
    const raw = String(text || '');
    const terms = String(query || '').toLowerCase().trim().split(/\s+/).filter(Boolean).slice(0, 8);
    if (!doc || !terms.length) {
      container.append(doc.createTextNode(raw));
      return container;
    }
    const escaped = terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const re = new RegExp(`(${escaped.join('|')})`, 'gi');
    let last = 0;
    for (const match of raw.matchAll(re)) {
      if (match.index > last) container.append(doc.createTextNode(raw.slice(last, match.index)));
      const mark = doc.createElement('mark');
      mark.className = 'agy-lab-bot-history-mark';
      mark.textContent = match[0];
      container.append(mark);
      last = match.index + match[0].length;
    }
    if (last < raw.length) container.append(doc.createTextNode(raw.slice(last)));
    return container;
  }

  function buildBotHistoryBar({ history, txt = zh => zh, part = 'all' } = {}) {
    if (!history) return null;
    const state = history.getState();
    const meta = state.meta || {};
    const nodes = [];
    if (part !== 'references' && (meta.hasMore || meta.loading || meta.error)) {
      nodes.push(ui.el('div', { className: 'agy-lab-bot-history-earlier-row' },
        meta.hasMore
          ? ui.btn(meta.loading ? txt('正在加载更早…', 'Loading earlier…') : txt('加载更早', 'Load earlier'),
            () => { void history.loadEarlier(); }, 'ghost', {
              disabled: Boolean(meta.loading), 'data-testid': 'agy-lab-bot-history-earlier',
              className: 'agy-lab-btn ghost agy-lab-bot-history-earlier-btn',
            })
          : null,
        meta.error ? ui.el('span', { className: 'agy-lab-bot-history-error', role: 'alert' }, meta.error) : null));
    }
    if (part !== 'earlier' && ((state.references || []).length || state.referenceError)) {
      const chips = (state.references || []).map(ref => ui.el('span', {
        className: 'agy-lab-bot-ref-chip', 'data-testid': `agy-lab-bot-ref-chip-${ref.messageId}`,
        title: ref.snippet,
      },
        ui.el('span', { className: 'agy-lab-bot-ref-text' },
          `${txt('引用', 'Ref')} #${ref.seq} · ${ref.snippet || ''}`),
        ui.btn('×', () => history.removeReference(ref.messageId), 'ghost', {
          'aria-label': txt('移除引用', 'Remove reference'),
          'data-testid': `agy-lab-bot-ref-remove-${ref.messageId}`,
          className: 'agy-lab-btn ghost icon agy-lab-bot-ref-remove',
        })));
      nodes.push(ui.el('div', { className: 'agy-lab-bot-refs', 'data-testid': 'agy-lab-bot-references' },
        ...chips,
        state.referenceError ? ui.el('span', { className: 'agy-lab-bot-history-error', role: 'alert' }, state.referenceError) : null));
    }
    if (!nodes.length) return null;
    return ui.el('div', { className: 'agy-lab-bot-history-bar', 'data-testid': 'agy-lab-bot-history-bar' }, ...nodes);
  }

  function buildBotHistoryOverlay({ history, txt = zh => zh, projectName = '' } = {}) {
    if (!history) return null;
    const state = history.getState();
    const reader = state.reader || {};
    const search = state.search || {};
    if (!reader.open && !search.open) return null;
    const root = ui.el('div', {
      className: 'agy-lab-bot-history-overlay', role: 'dialog', 'aria-label': txt('对话历史搜索与原文', 'Conversation history and source'),
      'data-testid': 'agy-lab-bot-history-overlay', tabIndex: -1,
      onKeyDown: event => {
        if (event?.key !== 'Escape') return;
        event.preventDefault?.();
        event.stopPropagation?.();
        if (reader.open) history.closeSource();
        else history.closeSearch();
      },
    });
    if (reader.open) {
      const source = reader.source;
      const selected = source?.messageId ? history.isReferenceSelected(source.messageId) : false;
      const atLimit = (state.references || []).length >= maxReferences();
      const canReference = Boolean(source && !source.legacy && source.referenceable !== false);
      const head = ui.el('div', { className: 'agy-lab-bot-history-head' },
        search.open
          ? ui.btn(txt('返回搜索', 'Back to search'), () => history.closeSource(), 'ghost', { 'data-testid': 'agy-lab-bot-history-reader-back' })
          : ui.btn(txt('关闭', 'Close'), () => history.closeSource(), 'ghost', { 'data-testid': 'agy-lab-bot-history-close' }),
        ui.el('span', { className: 'agy-lab-bot-history-title' },
          source ? `${txt('原文', 'Source')} · ${source.sessionTitle || txt('当前对话', 'Current chat')} · #${source.seq}` : txt('原文', 'Source')),
        ui.btn('×', () => history.closeSource(), 'ghost', {
          className: 'agy-lab-btn ghost icon', 'aria-label': txt('关闭原文', 'Close source'),
          'data-testid': 'agy-lab-bot-history-reader-close',
        }));
      root.append(head);
      if (reader.loading) {
        root.append(ui.el('div', { className: 'agy-lab-bot-history-empty', role: 'status' }, txt('正在读取原文…', 'Loading source…')));
      } else if (reader.error) {
        root.append(ui.el('div', { className: 'agy-lab-bot-history-error', role: 'alert' }, reader.error));
        root.append(ui.el('div', { className: 'agy-lab-bot-history-actions' },
          ui.btn(txt('重试', 'Retry'), () => { void history.retrySource(); }, 'ghost', { 'data-testid': 'agy-lab-bot-history-reader-retry' })));
      } else if (source) {
        root.append(ui.el('div', { className: 'agy-lab-bot-history-meta' },
          `${source.role === 'user' ? txt('你', 'You') : 'AGY Bot'}${source.createdAt ? ` · ${source.createdAt}` : ''}`));
        const body = ui.el('div', { className: 'agy-lab-bot-history-source-text', 'data-testid': 'agy-lab-bot-history-source-text' });
        highlightInto(body, source.text, reader.highlight);
        root.append(body);
        root.append(ui.el('div', { className: 'agy-lab-bot-history-actions' },
          canReference ? ui.el('button', {
            type: 'button', className: 'agy-lab-btn ghost', 'data-testid': 'agy-lab-bot-history-ref-toggle',
            disabled: !selected && atLimit,
            onClick: () => history.toggleReference(source),
          }, selected ? txt('移除引用', 'Remove reference') : txt('引用原文', 'Reference source')) : null,
          state.referenceError ? ui.el('span', { className: 'agy-lab-bot-history-error', role: 'alert' }, state.referenceError) : null));
      }
      return root;
    }

    const scopeLabel = search.scope === 'project'
      ? `${txt('搜索本项目', 'Search this project')}${projectName ? ` · ${projectName}` : ''}`
      : txt('搜索本会话', 'Search this chat');
    root.append(ui.el('div', { className: 'agy-lab-bot-history-head' },
      ui.el('span', { className: 'agy-lab-bot-history-title' }, scopeLabel),
      ui.btn('×', () => history.closeSearch(), 'ghost', {
        className: 'agy-lab-btn ghost icon', 'aria-label': txt('关闭搜索', 'Close search'),
        'data-testid': 'agy-lab-bot-history-close',
      })));
    const input = ui.el('input', {
      type: 'search', className: 'agy-lab-input agy-lab-bot-history-input', value: search.input || '',
      placeholder: txt('搜索原文、路径或任务编号', 'Search text, paths, or task IDs'),
      'aria-label': txt('搜索历史原文', 'Search conversation history'),
      'data-testid': 'agy-lab-bot-history-input', autocomplete: 'off', spellcheck: false,
      onInput: event => history.setSearchInput(event?.target?.value ?? ''),
      onKeyDown: event => {
        if (event?.key !== 'Enter') return;
        event.preventDefault?.();
        void history.runSearch();
      },
    });
    root.append(ui.el('div', { className: 'agy-lab-bot-history-search-row' },
      input,
      ui.btn(txt('搜索', 'Search'), () => { void history.runSearch(); }, 'ghost', {
        className: 'agy-lab-btn primary agy-lab-bot-history-search-btn', 'data-testid': 'agy-lab-bot-history-search-run',
        disabled: Boolean(search.loading),
      })));
    if (search.loading) root.append(ui.el('div', { className: 'agy-lab-bot-history-empty', role: 'status' }, txt('正在搜索…', 'Searching…')));
    if (search.error) root.append(ui.el('div', { className: 'agy-lab-bot-history-error', role: 'alert' }, search.error));
    if (!search.loading && search.query && !search.error && !(search.results || []).length) {
      root.append(ui.el('div', { className: 'agy-lab-bot-history-empty', 'data-testid': 'agy-lab-bot-history-no-results' },
        txt('未找到匹配原文。', 'No matching source found.')));
    }
    if ((search.results || []).length) {
      const list = ui.el('div', { className: 'agy-lab-bot-history-results', 'data-testid': 'agy-lab-bot-history-results' });
      for (const hit of search.results) {
        const selected = history.isReferenceSelected(hit.messageId);
        const atLimit = (state.references || []).length >= maxReferences();
        const snippet = ui.el('div', { className: 'agy-lab-bot-history-snippet' });
        highlightInto(snippet, hit.snippet, search.query);
        list.append(ui.el('div', { className: 'agy-lab-bot-history-result', 'data-testid': `agy-lab-bot-history-hit-${hit.messageId}` },
          ui.el('div', { className: 'agy-lab-bot-history-meta' },
            `${hit.role === 'user' ? txt('你', 'You') : 'AGY Bot'} · #${hit.seq}`
            + (search.scope === 'project' && hit.sessionTitle ? ` · ${hit.sessionTitle}` : '')),
          snippet,
          ui.el('div', { className: 'agy-lab-bot-history-actions' },
            ui.btn(txt('查看', 'View'), () => {
              void history.openSource({ messageId: hit.messageId, highlight: search.query });
            }, 'ghost', { 'data-testid': `agy-lab-bot-history-view-${hit.messageId}` }),
            hit.referenceable === false ? null : ui.el('button', {
              type: 'button', className: 'agy-lab-btn ghost', disabled: !selected && atLimit,
              'data-testid': `agy-lab-bot-history-ref-${hit.messageId}`,
              onClick: () => history.toggleReference(hit),
            }, selected ? txt('取消引用', 'Unreference') : txt('引用', 'Reference')))));
      }
      root.append(list);
    }
    if (search.hasMore) {
      root.append(ui.el('div', { className: 'agy-lab-bot-history-actions' },
        ui.btn(txt('加载更多结果', 'Load more results'), () => { void history.loadMoreSearch(); }, 'ghost', {
          disabled: Boolean(search.loading), 'data-testid': 'agy-lab-bot-history-search-more',
        })));
    }
    if (state.referenceError) root.append(ui.el('div', { className: 'agy-lab-bot-history-error', role: 'alert' }, state.referenceError));
    return root;
  }

  function createBotHistoryHost(node, part = 'overlay') {
    let wasOpen = false;
    let previousFocus = null;
    let disposed = false;
    function update({ history = null, txt = zh => zh, projectName = '' } = {}) {
      if (disposed || !node) return null;
      const state = history?.getState?.() || null;
      const isOpen = Boolean(state?.search?.open || state?.reader?.open);
      const doc = globalThis.document;
      const active = doc?.activeElement || null;
      const activeInside = Boolean(active && node.contains?.(active));
      const activeTestId = activeInside ? (active.getAttribute?.('data-testid') || '') : '';
      const selectionStart = activeInside && typeof active.selectionStart === 'number' ? active.selectionStart : null;
      const selectionEnd = activeInside && typeof active.selectionEnd === 'number' ? active.selectionEnd : null;
      const previousOverlay = node.querySelector?.('.agy-lab-bot-history-overlay');
      const previousResults = node.querySelector?.('.agy-lab-bot-history-results');
      const overlayScroll = previousOverlay?.scrollTop || 0;
      const resultsScroll = previousResults?.scrollTop || 0;
      let built = null;
      if (history) {
        built = part === 'overlay'
          ? buildBotHistoryOverlay({ history, txt, projectName })
          : buildBotHistoryBar({ history, txt, part });
      }
      node.replaceChildren?.();
      if (built) node.appendChild?.(built);
      const newOverlay = node.querySelector?.('.agy-lab-bot-history-overlay');
      const newResults = node.querySelector?.('.agy-lab-bot-history-results');
      if (newOverlay && overlayScroll) newOverlay.scrollTop = overlayScroll;
      if (newResults && resultsScroll) newResults.scrollTop = resultsScroll;
      if (activeInside && activeTestId) {
        const nodes = Array.from(node.querySelectorAll?.('[data-testid]') || []);
        const replacement = nodes.find(item => item.getAttribute?.('data-testid') === activeTestId);
        if (replacement?.focus) {
          try {
            replacement.focus({ preventScroll: true });
            if (selectionStart !== null && typeof replacement.setSelectionRange === 'function') {
              replacement.setSelectionRange(selectionStart, selectionEnd ?? selectionStart);
            }
          } catch { /* focus restore is best-effort */ }
        }
      }
      if (part === 'overlay') {
        if (isOpen && !wasOpen) {
          previousFocus = activeInside ? active : (doc?.activeElement || null);
          if (!state?.reader?.open) {
            try {
              const inputs = Array.from(node.querySelectorAll?.('input') || []);
              const input = inputs.find(item => item.tagName === 'INPUT') || node.querySelector?.('input');
              input?.focus?.();
            } catch { /* ignore */ }
          }
        } else if (!isOpen && wasOpen) {
          try { previousFocus?.focus?.(); } catch { /* ignore */ }
          previousFocus = null;
        }
        wasOpen = isOpen;
      }
      return built;
    }
    function dispose() {
      disposed = true;
      previousFocus = null;
    }
    return { update, dispose };
  }

  Object.assign(ui, { buildBotHistoryBar, buildBotHistoryOverlay, highlightInto, createBotHistoryHost });
})();
