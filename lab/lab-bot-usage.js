'use strict';

// Shared Bot context usage composer indicator and popover (native + fallback + panel).
(() => {
  const ui = globalThis.__agyLabUi || (globalThis.__agyLabUi = {});

  function textOf(txt) {
    return typeof txt === 'function' ? txt : zh => zh;
  }

  function formatCount(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
    return String(Math.round(Number(value))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function mountBotUsage(container, { controller, txt = zh => zh } = {}) {
    if (!container || !controller || typeof ui.el !== 'function') {
      return { update() {}, dispose() {} };
    }
    const t = textOf(txt);
    const doc = globalThis.document || null;
    const trigger = ui.el('button', {
      type: 'button', className: 'agy-lab-bot-usage-trigger', 'aria-haspopup': 'dialog', 'aria-expanded': 'false',
      dataset: { testid: 'agy-lab-bot-usage-trigger' },
      onClick: event => {
        event?.preventDefault?.();
        event?.stopPropagation?.();
        controller.togglePopover();
      },
    },
      ui.el('span', { className: 'agy-lab-bot-usage-ring', 'aria-hidden': 'true' }),
      ui.el('span', { className: 'agy-lab-bot-usage-value' }, '…'));
    const popover = ui.el('div', {
      className: 'agy-lab-ui agy-lab-bot-usage-popover', role: 'dialog', 'aria-label': t('上下文用量', 'Context usage'),
      dataset: { testid: 'agy-lab-bot-usage-popover' }, tabIndex: -1, hidden: true,
      onKeyDown: event => {
        if (event?.key !== 'Escape') return;
        event.preventDefault?.();
        event.stopPropagation?.();
        closeAndRestore();
      },
    });
    const root = ui.el('span', { className: 'agy-lab-bot-usage-host' }, trigger);
    container.replaceChildren?.(root);
    if (!container.replaceChildren && typeof container.appendChild === 'function') container.appendChild(root);
    const popoverHost = doc?.body && typeof doc.body.appendChild === 'function' ? doc.body : root;
    if (popoverHost.appendChild) popoverHost.appendChild(popover);
    const ring = trigger.querySelector?.('.agy-lab-bot-usage-ring')
      || (Array.isArray(trigger.children) ? trigger.children[0] : null);
    const valueEl = trigger.querySelector?.('.agy-lab-bot-usage-value')
      || (Array.isArray(trigger.children) ? trigger.children[1] : null);

    let snapshot = controller.getSnapshot();
    let mounted = true;
    let wereOpen = false;
    let previousFocus = null;
    let confirmDelete = false;
    let lastSummaryEpoch = snapshot.summaryEpoch || 0;
    let listenersAttached = false;
    let suppressFocusRestore = false;

    function positionPopover() {
      if (!popover.style || typeof trigger.getBoundingClientRect !== 'function') return;
      const rect = trigger.getBoundingClientRect();
      if (!rect) return;
      const win = globalThis.window || globalThis;
      const vw = Number(win.innerWidth) || 1024;
      const vh = Number(win.innerHeight) || 768;
      const width = Math.max(0, Math.min(320, Math.floor(vw - 24)));
      let left = Number(rect.left) || 12;
      if (left + width > vw - 12) left = vw - 12 - width;
      left = Math.max(12, left);
      const bottom = Math.max(12, Math.floor(vh - (Number(rect.top) || vh) + 6));
      const maxHeight = Math.max(0, Math.min(480, Math.floor((Number(rect.top) || 0) - 18)));
      popover.style.width = `${width}px`;
      popover.style.left = `${left}px`;
      popover.style.bottom = `${bottom}px`;
      popover.style.maxHeight = `${maxHeight}px`;
      popover.dataset.narrow = width <= 260 ? 'true' : 'false';
    }

    function onDocumentPointer(event) {
      const target = event?.target;
      if (!snapshot.open) return;
      if (popover.contains?.(target) || trigger.contains?.(target)) return;
      confirmDelete = false;
      suppressFocusRestore = true;
      try { controller.closePopover(); } finally { suppressFocusRestore = false; }
    }
    function onDocumentKey(event) {
      if (!snapshot.open || event?.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault?.();
      event.stopPropagation?.();
      confirmDelete = false;
      closeAndRestore();
    }
    function onViewportChange() {
      if (snapshot.open) positionPopover();
    }
    function attachListeners() {
      if (listenersAttached) return;
      listenersAttached = true;
      doc?.addEventListener?.('pointerdown', onDocumentPointer, true);
      doc?.addEventListener?.('click', onDocumentPointer, true);
      doc?.addEventListener?.('keydown', onDocumentKey, true);
      globalThis.window?.addEventListener?.('resize', onViewportChange);
      globalThis.window?.addEventListener?.('scroll', onViewportChange, true);
    }
    function detachListeners() {
      if (!listenersAttached) return;
      listenersAttached = false;
      doc?.removeEventListener?.('pointerdown', onDocumentPointer, true);
      doc?.removeEventListener?.('click', onDocumentPointer, true);
      doc?.removeEventListener?.('keydown', onDocumentKey, true);
      globalThis.window?.removeEventListener?.('resize', onViewportChange);
      globalThis.window?.removeEventListener?.('scroll', onViewportChange, true);
    }
    function closeAndRestore() {
      const target = previousFocus || trigger;
      controller.closePopover();
      try { target?.focus?.({ preventScroll: true }); } catch { /* ignore */ }
      previousFocus = null;
    }

    function tokenValue(value) {
      const formatted = formatCount(value);
      return formatted === null ? t('未上报', 'Not reported') : formatted;
    }
    function row(label, value, testId) {
      return ui.el('div', { className: 'agy-lab-bot-usage-row', dataset: testId ? { testid: testId } : undefined },
        ui.el('span', { className: 'agy-lab-bot-usage-row-label' }, label),
        ui.el('span', { className: 'agy-lab-bot-usage-row-value' }, value));
    }
    function section(title, children) {
      return ui.el('section', { className: 'agy-lab-bot-usage-section' },
        ui.el('div', { className: 'agy-lab-bot-usage-section-title' }, title), ...children);
    }
    function note(text, tone = 'muted', testId) {
      return ui.el('div', {
        className: 'agy-lab-bot-usage-note', dataset: { tone, ...(testId ? { testid: testId } : {}) },
      }, text);
    }

    function renderBreakdown(preview, context) {
      const nodes = [];
      const p = preview || {};
      nodes.push(section(t('预计输入构成', 'Estimated input'), [
        row(t('系统与工具', 'System & tools'), tokenValue(p.systemAndTools), 'usage-tokens-system'),
        row(t('当前问题', 'Current question'), tokenValue(p.currentInput), 'usage-tokens-current'),
        row(t('历史消息', 'History'), tokenValue(p.history), 'usage-tokens-history'),
        row(t('任务上下文', 'Task context'), tokenValue(p.taskContext), 'usage-tokens-tasks'),
        row(t('长期记忆', 'Memory'), tokenValue(p.memory), 'usage-tokens-memory'),
        row(t('原文引用', 'References'), tokenValue(p.references), 'usage-tokens-references'),
        row(t('对话摘要', 'Summary'), tokenValue(p.summary), 'usage-tokens-summary'),
        row(t('输出预留', 'Output reserve'), tokenValue(p.outputReserve), 'usage-tokens-output'),
      ]));
      const extras = [];
      if (context.projectId) {
        extras.push(row(t('绑定项目', 'Project'), context.projectName || context.projectId, 'usage-project'));
        if (context.sessionMode === 'projectOnly') extras.push(note(t('项目专属对话，不读取个人记忆。', 'Project-only chat; personal memory is excluded.')));
      }
      if ((p.memoryIncluded || []).length) {
        const topics = p.memoryIncluded
          .map(item => `${item.scopeKind === 'project' ? t('项目', 'Project') : t('个人', 'Personal')} · ${item.topicKey}`)
          .join(t('；', '; '));
        extras.push(ui.el('div', { className: 'agy-lab-bot-usage-sub', dataset: { testid: 'usage-memory-included' } }, `${t('已纳入记忆', 'Included memory')}：${topics}`));
      }
      if ((p.memoryExcluded || []).length) {
        extras.push(note(t(`有 ${p.memoryExcluded.length} 条记忆未纳入。`, `${p.memoryExcluded.length} memory item(s) not included.`)));
      }
      if ((p.referencesIncluded || []).length) {
        const refs = p.referencesIncluded.map(item => `#${item.seq ?? '?'}`).join('、');
        extras.push(ui.el('div', { className: 'agy-lab-bot-usage-sub', dataset: { testid: 'usage-references-included' } }, `${t('已纳入引用', 'Included references')}：${refs}`));
      }
      if (p.referencesExcluded?.length) extras.push(note(t(`有 ${p.referencesExcluded.length} 条引用未纳入。`, `${p.referencesExcluded.length} reference(s) not included.`)));
      if (p.historyTruncated) extras.push(note(t('部分历史消息已截断。', 'Some history messages were truncated.'), 'warning'));
      if (p.blockedHistorySkipped > 0) extras.push(note(t(`已跳过 ${p.blockedHistorySkipped} 条不可用历史。`, `${p.blockedHistorySkipped} unavailable history item(s) skipped.`)));
      if (p.summaryTruncated || (preview?.checkpoint && !p.checkpointIncluded)) {
        extras.push(note(t('已保存摘要未完整纳入，本次使用原始历史。', 'Saved summary could not fully fit; original history is used.'), 'warning'));
      }
      if (p.trimmedTools || p.compactedUnits) extras.push(note(t('部分工具或长内容已压缩。', 'Some tools or long content were compacted.')));
      if (p.overBudget) extras.push(note(t('超过可用输入上限，请缩短当前问题或减少历史。', 'Over the available input limit; shorten the question or history.'), 'error', 'usage-over-budget'));
      if (extras.length) nodes.push(ui.el('div', { className: 'agy-lab-bot-usage-extras' }, ...extras));
      return nodes;
    }

    function renderActualUsage(preview) {
      const usage = preview?.lastUsage;
      if (!usage) return [section(t('实际用量', 'Actual usage'), [note(t('本会话尚无用量记录。', 'No usage recorded for this chat yet.'))])];
      const main = usage.main || usage;
      const summaryUse = usage.summary || { calls: 0 };
      const mainParts = `${t('输入', 'In')} ${tokenValue(main.inputTokens)} · ${t('输出', 'Out')} ${tokenValue(main.outputTokens)} · ${t('缓存', 'Cache')} ${tokenValue(main.cachedTokens)}`;
      const mainFlags = [];
      if (main.partialCalls > 0) mainFlags.push(t('部分上报', 'partially reported'));
      if (main.unknownCalls > 0) mainFlags.push(t(`未上报 ${main.unknownCalls} 次`, `${main.unknownCalls} unreported`));
      const mainNode = ui.el('div', { className: 'agy-lab-bot-usage-usage-group', dataset: { testid: 'usage-main' } },
        ui.el('div', { className: 'agy-lab-bot-usage-usage-head' },
          ui.el('span', null, `${t('主请求', 'Main')} · ${main.calls || 0} ${t('次', 'call(s)')}`),
          mainFlags.length ? ui.el('span', { className: 'agy-lab-bot-usage-badge' }, mainFlags.join(' · ')) : null),
        ui.el('div', { className: 'agy-lab-bot-usage-usage-line' }, mainParts));
      const summaryParts = `${t('输入', 'In')} ${tokenValue(summaryUse.inputTokens)} · ${t('输出', 'Out')} ${tokenValue(summaryUse.outputTokens)} · ${t('缓存', 'Cache')} ${tokenValue(summaryUse.cachedTokens)}`;
      const summaryUnreported = summaryUse.calls > 0 && (summaryUse.inputTokens == null || summaryUse.outputTokens == null);
      const summaryNode = ui.el('div', { className: 'agy-lab-bot-usage-usage-group', dataset: { testid: 'usage-summary' } },
        ui.el('div', { className: 'agy-lab-bot-usage-usage-head' },
          ui.el('span', null, `${t('摘要', 'Summary')} · ${summaryUse.calls || 0} ${t('次', 'call(s)')}`),
          summaryUnreported
            ? ui.el('span', { className: 'agy-lab-bot-usage-badge' }, (summaryUse.inputTokens == null && summaryUse.outputTokens == null)
              ? t('未上报', 'Not reported') : t('部分上报', 'Partially reported')) : null),
        ui.el('div', { className: 'agy-lab-bot-usage-usage-line' }, summaryParts));
      const details = [mainNode];
      if (Number.isFinite(main.cacheHitRatio)) {
        details.push(row(t('主请求缓存命中率', 'Main cache hit rate'),
          `${(main.cacheHitRatio * 100).toFixed(1)}%`, 'usage-cache-rate'));
      }
      const prefix = usage.prefix;
      if (prefix?.incremental) {
        details.push(note(t('最近一次发送采用增量续接', 'Last send used incremental continuation')));
      } else if (prefix?.previousCount > 0) {
        const labels = {
          history: t('历史', 'history'), tools: t('工具', 'tools'), choice: t('工具限制', 'tool choice'),
          routing: t('路由', 'routing'), options: t('参数', 'options'), field: t('协议', 'protocol'),
        };
        details.push(row(t('最近一次输入前缀匹配', 'Last input prefix match'),
          `${prefix.matched}${prefix.truncated ? '+' : ''} / ${prefix.previousCount}`, 'usage-prefix'));
        if (prefix.changes.length) details.push(note(t('变化项：', 'Changed: ') +
          prefix.changes.map(key => labels[key]).join(t('、', ', '))));
      }
      return [section(t('实际用量', 'Actual usage'), [...details, summaryNode])];
    }

    function renderSummarySection(snap) {
      const context = snap.context;
      const nodes = [];
      const toggle = ui.el('input', {
        type: 'checkbox', className: 'agy-lab-bot-usage-checkbox',
        dataset: { testid: 'agy-lab-bot-usage-auto-summary' },
        checked: Boolean(context.summaryEnabled),
        disabled: snap.actionBusy || context.mode !== 'ready' || !context.connectionId,
        onChange: event => { void controller.setAutoSummary(Boolean(event?.target?.checked)); },
      });
      nodes.push(ui.el('label', { className: 'agy-lab-bot-usage-toggle' },
        toggle, ui.el('span', null, t('自动摘要', 'Automatic summary'))));
      nodes.push(note(t('每次提问最多额外调用当前模型一次，可能产生费用。',
        'At most one extra call to the current model per question; may incur charges.'), 'muted', 'usage-summary-cost-note'));
      if (snap.actionError) nodes.push(note(snap.actionError, 'error', 'usage-action-error'));

      const meta = snap.preview?.checkpoint
        || (snap.summary.view ? {
          id: snap.summary.view.id, startSeq: snap.summary.view.startSeq, endSeq: snap.summary.view.endSeq,
          createdAt: snap.summary.view.createdAt,
        } : null);
      const recordNodes = [];
      if (meta) {
        const end = meta.endSeq ?? '?';
        const range = `#1–#${end}`;
        const increment = Number(meta.startSeq) > 1 ? ` · ${t('本次增量', 'increment')} #${meta.startSeq}–#${end}` : '';
        const created = meta.createdAt ? ` · ${String(meta.createdAt).replace('T', ' ').replace(/\.\d+Z$/, ' UTC')}` : '';
        const notIncluded = snap.preview?.checkpoint && snap.preview.checkpoint.included === false
          ? t(' · 未完整纳入', ' · not fully included') : '';
        recordNodes.push(ui.el('div', { className: 'agy-lab-bot-usage-summary-meta', dataset: { testid: 'usage-summary-meta' } },
          `${t('已整理较早对话', 'Earlier context summarized')} ${range}${increment}${created}${notIncluded}`));
      } else {
        recordNodes.push(note(t('尚未保存较早对话摘要。', 'No saved earlier-conversation summary yet.'), 'muted', 'usage-summary-empty'));
      }
      const viewState = snap.summary;
      if (viewState.status === 'loading') {
        recordNodes.push(note(t('正在读取摘要…', 'Loading summary…')));
      } else if (viewState.status === 'error') {
        recordNodes.push(note(viewState.error || t('读取摘要失败。', 'Failed to load summary.'), 'error'));
        recordNodes.push(ui.el('div', { className: 'agy-lab-bot-usage-actions' },
          ui.el('button', {
            type: 'button', className: 'agy-lab-btn ghost', 'data-testid': 'agy-lab-bot-usage-summary-retry',
            onClick: () => { void controller.loadSummary(); },
          }, t('重试', 'Retry'))));
      } else if (viewState.status === 'ready' && viewState.view) {
        const view = viewState.view;
        recordNodes.push(ui.el('div', {
          className: 'agy-lab-bot-usage-summary-text', dataset: { testid: 'agy-lab-bot-usage-summary-text' },
        }, String(view.text || '')));
        if (confirmDelete) {
          recordNodes.push(ui.el('div', { className: 'agy-lab-bot-usage-confirm', dataset: { testid: 'usage-summary-delete-confirm' } },
            ui.el('span', null, t('确认删除这条摘要？下次将重新使用原始历史。', 'Delete this summary? Original history will be used next time.')),
            ui.el('div', { className: 'agy-lab-bot-usage-actions' },
              ui.el('button', {
                type: 'button', className: 'agy-lab-btn primary', 'data-testid': 'agy-lab-bot-usage-summary-delete-confirm',
                disabled: snap.actionBusy,
                onClick: () => { confirmDelete = false; void controller.deleteSummary(view.id); },
              }, t('确认删除', 'Confirm delete')),
              ui.el('button', {
                type: 'button', className: 'agy-lab-btn ghost', 'data-testid': 'agy-lab-bot-usage-summary-delete-cancel',
                disabled: snap.actionBusy,
                onClick: () => { confirmDelete = false; render(controller.getSnapshot()); },
              }, t('取消', 'Cancel')))));
        } else {
          recordNodes.push(ui.el('div', { className: 'agy-lab-bot-usage-actions' },
            ui.el('button', {
              type: 'button', className: 'agy-lab-btn ghost', 'data-testid': 'agy-lab-bot-usage-summary-delete',
              disabled: snap.actionBusy,
              onClick: () => { confirmDelete = true; render(controller.getSnapshot()); },
            }, t('删除摘要', 'Delete summary'))));
        }
      } else if (viewState.status === 'ready' && !viewState.view) {
        recordNodes.push(note(t('当前没有已保存的摘要。', 'No saved summary for this chat.'), 'muted', 'usage-summary-empty'));
      } else if (meta) {
        recordNodes.push(ui.el('div', { className: 'agy-lab-bot-usage-actions' },
          ui.el('button', {
            type: 'button', className: 'agy-lab-btn ghost', 'data-testid': 'agy-lab-bot-usage-summary-view',
            disabled: snap.actionBusy,
            onClick: () => { void controller.loadSummary(); },
          }, t('查看摘要', 'View summary'))));
      }
      nodes.push(ui.el('div', { className: 'agy-lab-bot-usage-summary-record' }, ...recordNodes));
      return [section(t('较早对话摘要', 'Earlier conversation summary'), nodes)];
    }

    function renderPopover(snap) {
      const context = snap.context;
      const display = ui.botUsageDisplay(snap, t);
      const prevScroll = popover.scrollTop || 0;
      const active = doc?.activeElement || null;
      const activeTestId = popover.contains?.(active) ? (active.getAttribute?.('data-testid') || '') : '';
      const children = [];
      children.push(ui.el('div', { className: 'agy-lab-bot-usage-head' },
        ui.el('span', { className: 'agy-lab-bot-usage-title' }, t('上下文用量', 'Context usage')),
        ui.el('button', {
          type: 'button', className: 'agy-lab-btn ghost icon agy-lab-bot-usage-close',
          'aria-label': t('关闭上下文用量', 'Close context usage'), 'data-testid': 'agy-lab-bot-usage-close',
          onClick: () => { confirmDelete = false; closeAndRestore(); },
        }, '×')));

      if (context.mode !== 'ready') {
        const messages = {
          commands: t('仅命令模式不调用模型，不会发送上下文，也不计算用量。', 'Commands-only mode does not call a model or use context.'),
          connection: t('当前模型连接不可用，暂无法估算上下文用量。', 'The selected model connection is unavailable; context usage cannot be estimated.'),
          temporary: t('临时对话不保存摘要，也不提供用量预览。', 'Temporary chats do not save summaries or provide usage preview.'),
          storage: t('当前历史库尚未升级到本地记忆库，暂不提供用量预览和自动摘要。', 'Local SQLite storage is not active; usage preview and auto summaries are unavailable.'),
        };
        children.push(note(messages[context.reason] || t('当前无法估算上下文用量。', 'Context usage is unavailable.'), 'muted', 'usage-mode-note'));
        if (context.storageWarning) children.push(note(t('本地记忆库占用较大，可在记忆设置中查看。', 'Local memory storage is large; see Memory settings.'), 'warning'));
      } else if (snap.error && !snap.preview) {
        children.push(note(snap.error, 'error', 'usage-preview-error'));
        children.push(ui.el('div', { className: 'agy-lab-bot-usage-actions' },
          ui.el('button', {
            type: 'button', className: 'agy-lab-btn ghost', 'data-testid': 'agy-lab-bot-usage-retry',
            onClick: () => controller.refresh(),
          }, t('重试估算', 'Retry estimate'))));
      } else if (!snap.preview) {
        children.push(note(t('正在估算上下文用量…', 'Estimating context usage…'), 'muted', 'usage-preview-loading'));
      } else {
        const p = snap.preview;
        const total = tokenValue(p.totalEstimate);
        const available = tokenValue(p.availableInput);
        children.push(ui.el('div', { className: 'agy-lab-bot-usage-headline', dataset: { testid: 'usage-headline' } },
          ui.el('span', { className: 'agy-lab-bot-usage-headline-label' }, t('预计输入 / 可用', 'Estimated input / available')),
          ui.el('span', { className: 'agy-lab-bot-usage-headline-value' }, `${total} / ${available}`)));
        children.push(ui.el('div', { className: 'agy-lab-bot-usage-headline-sub' },
          `${display.label}${p.estimated ? ` · ${t('估算值', 'estimated')}` : ''}`));
        children.push(...renderBreakdown(p, context));
        children.push(...renderActualUsage(p));
        children.push(...renderSummarySection(snap));
        if (snap.loading) children.push(note(t('正在刷新估算…', 'Refreshing estimate…')));
      }
      popover.replaceChildren(...children);
      if (popover.scrollTop !== undefined) popover.scrollTop = prevScroll;
      if (activeTestId) {
        const nodes = Array.from(popover.querySelectorAll?.('[data-testid]') || []);
        const replacement = nodes.find(node => node.getAttribute?.('data-testid') === activeTestId);
        try { replacement?.focus?.({ preventScroll: true }); } catch { /* ignore */ }
      }
    }

    function render(value) {
      if (!mounted || !value) return;
      snapshot = value;
      const display = ui.botUsageDisplay(snapshot, t);
      const classes = ['agy-lab-bot-usage-trigger'];
      if (display.tone === 'warning') classes.push('is-warning');
      if (display.mode === 'commands' || display.mode === 'unavailable') classes.push('is-muted');
      trigger.hidden = Boolean(snapshot.context?.emptyChat) || display.mode === 'unavailable';
      trigger.className = classes.join(' ');
      trigger.dataset.mode = display.mode;
      trigger.dataset.tone = display.tone;
      trigger.dataset.percent = display.percent == null ? '' : String(display.percent);
      trigger.setAttribute('aria-expanded', snapshot.open ? 'true' : 'false');
      trigger.setAttribute('aria-label', `${t('上下文用量', 'Context usage')} · ${display.label}`);
      if (valueEl) valueEl.textContent = display.label;
      if (ring) {
        ring.hidden = display.percent == null;
        ring.dataset.percent = display.percent == null ? '' : String(display.percent);
        if (ring.style) {
          const percent = `${display.percent ?? 0}%`;
          if (typeof ring.style.setProperty === 'function') ring.style.setProperty('--agy-lab-bot-usage-percent', percent);
          else ring.style['--agy-lab-bot-usage-percent'] = percent;
        }
      }
      if ((snapshot.summaryEpoch || 0) !== lastSummaryEpoch) {
        lastSummaryEpoch = snapshot.summaryEpoch || 0;
        confirmDelete = false;
      }
      popover.hidden = !snapshot.open;
      if (snapshot.open) {
        if (!wereOpen) {
          previousFocus = doc?.activeElement && doc.activeElement !== popover ? doc.activeElement : trigger;
          confirmDelete = false;
        }
        renderPopover(snapshot);
        attachListeners();
        positionPopover();
        if (!wereOpen) {
          try { popover.focus?.({ preventScroll: true }); } catch { /* ignore */ }
        }
      } else {
        if (wereOpen) {
          detachListeners();
          const active = doc?.activeElement || null;
          if (!suppressFocusRestore && previousFocus
              && (popover.contains?.(active) || active === popover || active === doc?.body)) {
            try { previousFocus.focus?.({ preventScroll: true }); } catch { /* ignore */ }
          }
          previousFocus = null;
          confirmDelete = false;
        }
        popover.replaceChildren?.();
      }
      wereOpen = snapshot.open;
    }

    const unsubscribe = controller.subscribe(render);
    render(controller.getSnapshot());

    function dispose() {
      if (!mounted) return;
      mounted = false;
      try { unsubscribe?.(); } catch { /* ignore */ }
      detachListeners();
      if (snapshot.open) { try { controller.closePopover?.(); } catch { /* ignore */ } }
      popover.remove?.();
      root.remove?.();
    }

    return { update: () => render(controller.getSnapshot()), refresh: () => controller.refresh(), dispose };
  }

  Object.assign(ui, { mountBotUsage });
})();
