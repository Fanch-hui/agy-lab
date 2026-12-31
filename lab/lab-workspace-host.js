'use strict';

// Dedicated Master sidebar entry & full-pane workspace ("AGY Bot").
// Always available on Master windows; multi-clone drawer & controls appear only when clones are enabled.
(() => {
  if (typeof window === 'undefined' || window !== window.top) return;
  if (globalThis.__agyLabWorkspaceInstalled) return;
  const ui = globalThis.__agyLabUi;
  const api = ui?.createLabApi?.();
  if (!ui || !api || typeof api.cloneFeature !== 'function') return;
  globalThis.__agyLabWorkspaceInstalled = true;

  const { el, svgIcon, btn, makeText } = ui;
  // Bot head: antenna, rounded face, side ears, two eyes (24px grid, stroke icon).
  const BOT_ICON = [
    'M12 5a1 1 0 1 0 0-2 1 1 0 0 0 0 2z',
    'M12 5v3',
    'M7 8h10a3 3 0 0 1 3 3v5a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3v-5a3 3 0 0 1 3-3z',
    'M2 12.5v2',
    'M22 12.5v2',
    'M9.5 12.5v1.5',
    'M14.5 12.5v1.5',
  ];
  const CLOSE_ICON = ['M18 6L6 18', 'M6 6l12 12'];
  const RAIL_ICON = ['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5z', 'M15 3v18'];
  const TASKS_ICON = ['M9 11l3 3L22 4', 'M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11'];
  const SETTINGS_ICON = [
    'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
    'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
  ];

  let botReady = false;
  let clonesEnabled = false;
  let open = false;
  let activeView = 'chat';
  let clones = [];
  let runningCount = 0;
  let railOpen = true;
  let railPinned = false;
  let pageEl = null;
  let gridEl = null;
  let navWrap = null;
  let navButton = null;
  let navDot = null;
  let navAnchor = null;
  const navMetricsObserver = new MutationObserver(syncNavMetrics);

  let placedBeforeRunningGroup = false;
  let railToggleBtn = null;
  let railToggleDot = null;
  let tasksToggleBtn = null;
  let settingsToggleBtn = null;
  let railSlotEl = null;
  let activeNative = null;
  let activeLeft = null;
  let activeRight = null;
  let layoutObserver = null;
  let renderedLang = '';
  let offNativeI18n = null;
  let langObserver = null;

  function normalizeView(v) {
    if (v === 'tasks') return 'tasks';
    if (v === 'channels' || v === 'settings') return 'settings';
    return 'chat';
  }

  function currentLang() {
    const nativeLocale = String(
      globalThis.__agyLabNativeI18n?.getLocaleSnapshot?.()?.locale
      || globalThis.chrome?.i18n?.getUILanguage?.()
      || ''
    ).trim();
    if (nativeLocale) return nativeLocale;
    const htmlLang = String(document.documentElement?.lang || '').trim();
    if (htmlLang) return htmlLang;
    return String(navigator.language || '').trim() || 'zh-CN';
  }

  function findLayoutBounds() {
    const navContainer = document.querySelector('[data-testid="sidebar-navigation-items"]')
      || document.querySelector('a[href="/customizations"]')?.parentElement;
    if (navContainer) {
      let node = navContainer;
      while (node?.parentElement && node.parentElement !== document.body && node.parentElement !== document.documentElement) {
        const parent = node.parentElement;
        const style = globalThis.getComputedStyle?.(parent);
        if (style && /^(inline-)?flex$/.test(style.display) && /^row$/.test(style.flexDirection)) {
          const nodeRect = node.getBoundingClientRect();
          if (nodeRect.width > 0 && nodeRect.width < window.innerWidth * 0.55) {
            for (const sib of parent.children) {
              if (sib === node) continue;
              const r = sib.getBoundingClientRect();
              if (r.width >= 200 && r.height >= 200 && r.left >= nodeRect.right - 8) {
                return { pane: sib, rect: r };
              }
            }
          }
        }
        node = parent;
      }
      const fallback = navContainer.getBoundingClientRect();
      if (fallback.width > 0 && fallback.right < window.innerWidth * 0.55) {
        const top = fallback.top > 0 && fallback.top < 80 ? Math.round(fallback.top) : 0;
        const left = Math.round(fallback.right);
        return {
          pane: null,
          rect: { top, left, width: Math.max(320, window.innerWidth - left), height: Math.max(240, window.innerHeight - top) },
        };
      }
    }
    return { pane: null, rect: { top: 0, left: 0, width: window.innerWidth, height: window.innerHeight } };
  }

  function syncRailState() {
    if (!clonesEnabled) {
      railOpen = false;
    } else if (!railPinned) {
      const width = pageEl?.getBoundingClientRect?.().width || window.innerWidth || 1280;
      railOpen = width >= 1040;
    }
    if (gridEl) gridEl.dataset.railOpen = String(clonesEnabled && railOpen);
    if (railSlotEl) railSlotEl.hidden = !clonesEnabled || !railOpen || activeView === 'settings';
    if (railToggleBtn) {
      railToggleBtn.setAttribute('aria-pressed', String(clonesEnabled && railOpen));
      railToggleBtn.dataset.active = String(clonesEnabled && railOpen);
    }
    if (railToggleDot) railToggleDot.hidden = !clonesEnabled || runningCount <= 0;
  }

  function applyPageBounds() {
    if (!pageEl) return;
    const { rect } = findLayoutBounds();
    pageEl.style.top = `${Math.max(0, Math.round(rect.top))}px`;
    pageEl.style.left = `${Math.max(0, Math.round(rect.left))}px`;
    pageEl.style.width = `${Math.max(320, Math.round(rect.width))}px`;
    pageEl.style.height = `${Math.max(240, Math.round(rect.height))}px`;
    if (open && !railPinned && gridEl) syncRailState();
  }

  function syncNavMetrics() {
    if (!navButton) return;
    // Powertools measures the actual plugins row, including compact mode and custom fonts.
    const style = navAnchor?.style || {};
    for (const key of ['paddingLeft', 'gap', 'height', 'fontSize', 'lineHeight']) {
      navButton.style[key] = style[key] || '';
    }
    const icon = navButton.querySelector?.('svg');
    if (icon) icon.style.width = navAnchor?.firstElementChild?.style.width || '';
  }

  function watchNavMetrics(anchor) {
    if (anchor === navAnchor) return;
    navMetricsObserver.disconnect?.();
    navAnchor = anchor;
    if (anchor) navMetricsObserver.observe(anchor, { attributes: true, attributeFilter: ['style'], subtree: true });
    syncNavMetrics();
  }

  function syncNavHighlight() {
    if (!navButton) return;
    navButton.setAttribute('aria-current', open ? 'page' : 'false');
    navButton.className = `flex w-full items-center justify-start h-8 min-w-0 gap-1.5 px-2 py-1 rounded-lg text-secondary-foreground hover:bg-sidebar-muted transition-colors duration-150 ${open ? 'bg-sidebar-muted text-foreground font-medium' : ''}`;
    if (navDot) navDot.hidden = !clonesEnabled || runningCount <= 0;
  }

  function removeNavTrigger() {
    watchNavMetrics(null);
    navWrap?.remove();
    navWrap = null;
    navButton = null;
    navDot = null;
    placedBeforeRunningGroup = false;
  }

  function isHorizontalRow(node) {
    const style = globalThis.getComputedStyle?.(node);
    if (style) return /^(inline-)?flex$/.test(style.display) && /^row(-reverse)?$/.test(style.flexDirection);
    return false;
  }

  function resolveSidebarTarget() {
    const selector = '[data-testid="sidebar-navigation-items"]';
    const labRow = document.querySelector('[data-agy-powertools-root="management"], [data-agy-lab-root="sidebar-nav"]');
    if (labRow?.parentElement) {
      return { parent: labRow.parentElement, before: labRow.nextSibling || null };
    }
    const customLink = document.querySelector('a[href="/customizations"]');
    const navContainer = customLink?.closest?.(selector) || document.querySelector(selector);
    for (let anchor = customLink; anchor?.parentElement && navContainer; anchor = anchor.parentElement) {
      if (anchor.parentElement === navContainer) {
        return { parent: navContainer, before: anchor.nextSibling || null };
      }
    }
    if (customLink?.parentElement) {
      let anchor = customLink;
      let row = anchor.parentElement;
      while (row?.parentElement && row.parentElement !== document.body &&
        row.parentElement !== document.documentElement && isHorizontalRow(row)) {
        anchor = row;
        row = anchor.parentElement;
      }
      return { parent: anchor.parentElement, before: anchor.nextSibling || null };
    }
    return navContainer ? { parent: navContainer, before: null } : null;
  }

  function ensureNavTrigger() {
    if (!botReady) return;
    if (!navWrap) {
      navDot = el('span', { className: 'agy-lab-nav-dot', hidden: true, 'aria-hidden': 'true' });
      navButton = el('button', {
        type: 'button',
        dataset: { testid: 'agy-lab-workspace-nav-trigger' },
        style: { border: '0', cursor: 'pointer', textAlign: 'left' },
        onClick: () => {
          if (open) closePage();
          else openPage(activeView);
        },
      }, svgIcon(BOT_ICON, 16), el('span', { className: 'truncate agy-lab-grow' }, 'AGY Bot'), navDot);
      navWrap = el('span', { className: 'block w-full', dataset: { agyLabRoot: 'workspace-nav' } }, navButton);
      syncNavHighlight();
    }
    const target = resolveSidebarTarget();
    if (!target) return;
    const { parent, before } = target;
    watchNavMetrics(parent.querySelector?.('[data-testid="agy-management-trigger"]') || null);
    const isBeforeRunningGroup = before?.dataset?.agyPowertoolsRoot === 'sidebar-running-group';
    const inParent = navWrap.parentElement === parent && (
      typeof navWrap.isConnected === 'boolean'
        ? navWrap.isConnected
        : !Array.isArray(parent.children) || parent.children.includes(navWrap)
    );
    if (before === navWrap && inParent) {
      if (navWrap.nextSibling?.dataset?.agyPowertoolsRoot === 'sidebar-running-group') {
        placedBeforeRunningGroup = true;
      }
      return;
    }
    if (inParent && navWrap.nextSibling === before) {
      if (isBeforeRunningGroup) placedBeforeRunningGroup = true;
      return;
    }
    if (
      isBeforeRunningGroup
      && inParent
      && placedBeforeRunningGroup
      && before.nextSibling === navWrap
    ) {
      return;
    }
    placedBeforeRunningGroup = isBeforeRunningGroup;
    parent.insertBefore(navWrap, before);
  }

  function updateRunningDot() {
    runningCount = clonesEnabled ? clones.filter(c => c.running).length : 0;
    if (navDot) navDot.hidden = !clonesEnabled || runningCount <= 0;
    if (railToggleDot) railToggleDot.hidden = !clonesEnabled || runningCount <= 0;
  }

  function refreshCloneState() {
    if (!api.cloneState || !clonesEnabled) return Promise.resolve();
    return Promise.resolve(api.cloneState()).then(st => {
      clones = st?.clones || [];
      updateRunningDot();
    }).catch(() => {});
  }

  function unmountPanels() {
    try { activeNative?.destroy?.(); } catch { /* ignore */ }
    try { activeLeft?.destroy?.(); } catch { /* ignore */ }
    try { activeRight?.destroy?.(); } catch { /* ignore */ }
    activeNative = null;
    activeLeft = null;
    activeRight = null;
  }

  function renderHeader(txt) {
    tasksToggleBtn = btn(svgIcon(TASKS_ICON, 15), () => {
      activeView = activeView === 'tasks' ? 'chat' : 'tasks';
      renderBody();
    }, 'ghost icon', {
      title: txt('任务', 'Tasks'),
      'aria-label': txt('任务', 'Tasks'),
      'aria-pressed': String(activeView === 'tasks'),
      dataset: { testid: 'agy-lab-ws-tasks-toggle' },
    });
    railToggleDot = el('span', { className: 'agy-lab-rail-toggle-dot', hidden: runningCount <= 0, 'aria-hidden': 'true' });
    railToggleBtn = clonesEnabled
      ? btn(el('span', { className: 'agy-lab-rail-toggle-ico' }, svgIcon(RAIL_ICON, 14), railToggleDot), () => {
          railPinned = true;
          railOpen = !railOpen;
          syncRailState();
        }, 'ghost icon agy-lab-rail-toggle', {
          title: txt('分身与额度', 'Clones & quota'),
          'aria-label': txt('分身与额度', 'Clones & quota'),
          'aria-pressed': String(railOpen),
          dataset: { testid: 'agy-lab-ws-rail-toggle', active: String(railOpen) },
        })
      : null;
    settingsToggleBtn = btn(svgIcon(SETTINGS_ICON, 15), () => {
      activeView = activeView === 'settings' ? 'chat' : 'settings';
      renderBody();
    }, 'ghost icon', {
      title: txt('设置', 'Settings'),
      'aria-label': txt('设置', 'Settings'),
      'aria-pressed': String(activeView === 'settings'),
      dataset: { testid: 'agy-lab-ws-settings-toggle' },
    });
    const closeBtn = btn(svgIcon(CLOSE_ICON, 15), () => closePage(), 'ghost icon', {
      title: txt('返回', 'Back'),
      'aria-label': txt('返回', 'Back'),
      dataset: { testid: 'agy-lab-workspace-close' },
    });
    return el('header', { className: 'agy-lab-ws-header' },
      el('div', { className: 'agy-lab-brand' },
        el('span', { className: 'agy-lab-brand-icon' }, svgIcon(BOT_ICON, 16)),
        'AGY Bot'),
      el('div', { className: 'agy-lab-header-actions' },
        ...[tasksToggleBtn, railToggleBtn, settingsToggleBtn, closeBtn].filter(Boolean)));
  }

  function renderBody() {
    if (!open || !pageEl) return;
    const lang = currentLang();
    renderedLang = lang;
    const txt = makeText(lang);
    unmountPanels();
    gridEl = null;
    railToggleBtn = null;
    railToggleDot = null;
    railSlotEl = null;

    if (ui.canUseNativeWorkspace?.() && typeof ui.mountNativeWorkspace === 'function') {
      pageEl.dataset.native = 'true';
      pageEl.replaceChildren();
      activeNative = ui.mountNativeWorkspace(pageEl, {
        api,
        lang,
        initialView: activeView,
        clonesEnabled,
        onClose: closePage,
        onRunningCount: count => {
          runningCount = clonesEnabled ? (Number(count) || 0) : 0;
          if (navDot) navDot.hidden = !clonesEnabled || runningCount <= 0;
        },
      }) || null;
      return;
    }

    pageEl.dataset.native = 'false';
    const mainSlot = el('section', { className: 'agy-lab-workspace-main' });
    railSlotEl = clonesEnabled ? el('aside', { className: 'agy-lab-workspace-rail' }) : null;
    const grid = el('div', {
      className: 'agy-lab-workspace-grid',
      dataset: { railOpen: String(clonesEnabled && railOpen) },
    }, mainSlot, railSlotEl);
    gridEl = grid;

    pageEl.replaceChildren(renderHeader(txt), grid);
    syncRailState();
    activeLeft = clonesEnabled && railSlotEl ? (ui.mountClonesPanel?.(railSlotEl, { api, lang }) || null) : null;
    activeRight = ui.mountBotPanel?.(mainSlot, {
      api,
      lang,
      activeView,
      clonesEnabled,
      onViewChange: next => {
        activeView = normalizeView(next);
        tasksToggleBtn?.setAttribute('aria-pressed', String(activeView === 'tasks'));
        settingsToggleBtn?.setAttribute('aria-pressed', String(activeView === 'settings'));
        if (railSlotEl) railSlotEl.hidden = !clonesEnabled || !railOpen || activeView === 'settings';
      },
      getClones: () => clones,
    }) || null;
    if (activeView !== 'chat') activeRight?.setView?.(activeView);
    if (clonesEnabled) void activeLeft?.refresh?.();
  }

  function openPage(view = 'chat') {
    if (!botReady) return;
    try { globalThis.__agyLabStandalone?.closePage?.(); } catch { /* ignore */ }
    activeView = normalizeView(view);
    if (!pageEl) {
      pageEl = el('div', {
        className: 'agy-lab-page agy-lab-workspace-page',
        role: 'region',
        'aria-label': 'AGY Bot',
        dataset: { testid: 'agy-lab-workspace-page' },
      });
      document.body.appendChild(pageEl);
    }
    open = true;
    if (!offNativeI18n) {
      offNativeI18n = globalThis.__agyLabNativeI18n?.subscribe?.(() => {
        if (open && currentLang() !== renderedLang) renderBody();
      }) || null;
    }
    if (!langObserver && typeof MutationObserver === 'function' && document.documentElement) {
      langObserver = new MutationObserver(() => {
        if (open && currentLang() !== renderedLang) renderBody();
      });
      langObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
    }
    applyPageBounds();
    if (typeof ResizeObserver === 'function' && !layoutObserver) {
      layoutObserver = new ResizeObserver(() => applyPageBounds());
      const { pane } = findLayoutBounds();
      if (pane) layoutObserver.observe(pane);
      layoutObserver.observe(document.documentElement);
    }
    syncNavHighlight();
    renderBody();
    if (clonesEnabled) void refreshCloneState();
  }

  function closePage() {
    if (!open) return;
    open = false;
    offNativeI18n?.();
    offNativeI18n = null;
    langObserver?.disconnect?.();
    langObserver = null;
    unmountPanels();
    layoutObserver?.disconnect?.();
    layoutObserver = null;
    pageEl?.remove();
    pageEl = null;
    gridEl = null;
    railToggleBtn = null;
    railToggleDot = null;
    tasksToggleBtn = null;
    settingsToggleBtn = null;
    railSlotEl = null;
    railPinned = false;
    syncNavHighlight();
  }

  function applyFeatureState(next) {
    clonesEnabled = Boolean(next?.enabled);
    if (!clonesEnabled) {
      clones = [];
      runningCount = 0;
      updateRunningDot();
    }
    if (!botReady) return;
    ensureNavTrigger();
    if (open) {
      if (typeof activeNative?.setClonesEnabled === 'function') {
        activeNative.setClonesEnabled(clonesEnabled);
      } else {
        renderBody();
      }
    }
    if (clonesEnabled) void refreshCloneState();
  }

  const isOpenBotModelPicker = () => Boolean(document.querySelector('[data-agy-lab-bot-picker="true"][data-open="true"]'));

  document.addEventListener('click', event => {
    if (!open) return;
    const target = event.target;
    if (!target || pageEl?.contains(target) || navWrap?.contains(target)) return;
    if (isOpenBotModelPicker() && target.closest?.('[data-testid="model-selector-panel"]')) return;
    if (target.closest?.('a[href], button, [role="button"], [data-testid="sidebar-navigation-items"]')) {
      closePage();
    }
  }, true);

  document.addEventListener('keydown', event => {
    if (!open || event.key !== 'Escape') return;
    const tag = event.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (event.defaultPrevented || event.target?.closest?.('[data-testid="model-selector-panel"]')) return;
    if (isOpenBotModelPicker()) return;
    closePage();
  });

  window.addEventListener('resize', () => { if (open) applyPageBounds(); });
  window.addEventListener('popstate', () => { if (open) closePage(); });
  window.addEventListener('agy-native-bindings-ready', () => {
    if (open && !activeNative && ui.canUseNativeWorkspace?.()) renderBody();
  });

  const observer = new MutationObserver(() => { if (botReady) ensureNavTrigger(); });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  api.onClonesChange?.(() => { void refreshCloneState(); });
  api.onCloneHistoryChange?.(() => { void refreshCloneState(); });
  api.onCloneFeatureChange?.(next => applyFeatureState(next));
  api.onOpenPanel?.(payload => {
    if (!botReady) return;
    const tab = payload?.tab || 'chat';
    if (['workspace', 'clones', 'bot', 'tasks', 'channels', 'settings'].includes(tab)) openPage(tab);
  });

  void Promise.resolve(api.cloneSelf?.()).then(self => {
    if (self?.isClone) return;
    botReady = true;
    ensureNavTrigger();
    return Promise.resolve(api.cloneFeature?.()).then(st => applyFeatureState(st));
  }).catch(() => {});

  globalThis.__agyLabWorkspace = { openPage, closePage, isOpen: () => open };
})();
