'use strict';

// Dedicated Master sidebar entry & full-pane 2-column Command Center ("Clones & Bot").
// Mounts in both Standalone and Powertools builds when clone-feature is enabled on Master.
(() => {
  if (typeof window === 'undefined' || window !== window.top) return;
  if (globalThis.__agyLabWorkspaceInstalled) return;
  const ui = globalThis.__agyLabUi;
  const api = ui?.createLabApi?.();
  if (!ui || !api || typeof api.cloneFeature !== 'function') return;
  globalThis.__agyLabWorkspaceInstalled = true;

  const { el, svgIcon, btn, makeText } = ui;
  const WORKSPACE_ICON = [
    'M4 6a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6z',
    'M12 14a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-4a2 2 0 0 1-2-2v-4z',
    'M12 8h3a2 2 0 0 1 2 2v2',
  ];
  const CLOSE_ICON = ['M18 6L6 18', 'M6 6l12 12'];
  const SYNC_ICON = ['M21 12a9 9 0 0 1-15 6.7L3 16', 'M3 12a9 9 0 0 1 15-6.7L21 8', 'M3 21v-5h5', 'M21 3v5h-5'];
  const RAIL_ICON = ['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5z', 'M15 3v18'];

  let featureEnabled = false;
  let open = false;
  let activeView = 'console';
  let clones = [];
  let runningCount = 0;
  let railOpen = true;
  let railPinned = false;
  let pageEl = null;
  let gridEl = null;
  let navWrap = null;
  let navButton = null;
  let navDot = null;
  let railToggleBtn = null;
  let railToggleDot = null;
  let activeLeft = null;
  let activeRight = null;
  let layoutObserver = null;
  let renderedLang = '';
  let offNativeI18n = null;
  let langObserver = null;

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
    if (!railPinned) {
      const width = pageEl?.getBoundingClientRect?.().width || window.innerWidth || 1280;
      railOpen = width >= 1040;
    }
    if (gridEl) gridEl.dataset.railOpen = String(railOpen);
    if (railToggleBtn) {
      railToggleBtn.setAttribute('aria-pressed', String(railOpen));
      railToggleBtn.dataset.active = String(railOpen);
    }
    if (railToggleDot) railToggleDot.hidden = runningCount <= 0;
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

  function syncNavHighlight() {
    if (!navButton) return;
    navButton.setAttribute('aria-current', open ? 'page' : 'false');
    navButton.className = `flex w-full items-center justify-start h-8 min-w-0 gap-1.5 px-2 py-1 rounded-lg text-secondary-foreground hover:bg-sidebar-muted transition-colors duration-150 ${open ? 'bg-sidebar-muted text-foreground font-medium' : ''}`;
    if (navDot) navDot.hidden = runningCount <= 0;
  }

  function removeNavTrigger() {
    navWrap?.remove();
    navWrap = null;
    navButton = null;
    navDot = null;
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
    if (!featureEnabled) return;
    if (!navWrap) {
      const lang = currentLang();
      const txt = makeText(lang);
      navDot = el('span', { className: 'agy-lab-nav-dot', hidden: true, 'aria-hidden': 'true' });
      navButton = el('button', {
        type: 'button',
        dataset: { testid: 'agy-lab-workspace-nav-trigger' },
        style: { border: '0', background: 'transparent', cursor: 'pointer', font: 'inherit', textAlign: 'left' },
        onClick: () => {
          if (open) closePage();
          else openPage(activeView);
        },
      }, svgIcon(WORKSPACE_ICON, 16), el('span', { className: 'truncate agy-lab-grow' }, txt('分身与 Bot', 'Clones & Bot')), navDot);
      navWrap = el('span', { className: 'block w-full', dataset: { agyLabRoot: 'workspace-nav' } }, navButton);
      syncNavHighlight();
    }
    const target = resolveSidebarTarget();
    if (!target) return;
    const { parent, before } = target;
    if (before === navWrap || (navWrap.parentElement === parent && navWrap.nextSibling === before)) return;
    parent.insertBefore(navWrap, before);
  }

  function updateRunningDot() {
    runningCount = clones.filter(c => c.running).length;
    if (navDot) navDot.hidden = runningCount <= 0;
    if (railToggleDot) railToggleDot.hidden = runningCount <= 0;
  }

  function refreshCloneState() {
    if (!api.cloneState || !featureEnabled) return Promise.resolve();
    return Promise.resolve(api.cloneState()).then(st => {
      clones = st?.clones || [];
      updateRunningDot();
    }).catch(() => {});
  }

  function unmountPanels() {
    try { activeLeft?.destroy?.(); } catch { /* ignore */ }
    try { activeRight?.destroy?.(); } catch { /* ignore */ }
    activeLeft = null;
    activeRight = null;
  }

  function renderHeader(txt) {
    const tasksCount = clones.reduce((acc, c) => acc + (c.running ? 1 : 0), 0);
    const segItems = [
      ['console', txt('对话', 'Chat')],
      ['tasks', txt('任务', 'Tasks') + (tasksCount ? ` (${tasksCount})` : '')],
      ['channels', txt('通道', 'Channels')],
    ];
    const seg = el('nav', { className: 'agy-lab-seg', role: 'tablist' },
      ...segItems.map(([id, label]) => el('button', {
        type: 'button',
        className: 'agy-lab-seg-btn',
        role: 'tab',
        'aria-selected': String(activeView === id),
        dataset: { testid: `agy-lab-ws-tab-${id}` },
        onClick: () => {
          activeView = id;
          renderBody();
        },
      }, label)));
    railToggleDot = el('span', { className: 'agy-lab-rail-toggle-dot', hidden: runningCount <= 0, 'aria-hidden': 'true' });
    railToggleBtn = btn(el('span', { className: 'agy-lab-rail-toggle-ico' }, svgIcon(RAIL_ICON, 14), railToggleDot), () => {
      railPinned = true;
      railOpen = !railOpen;
      syncRailState();
    }, 'ghost icon agy-lab-rail-toggle', {
      title: txt('分身与额度', 'Clones & Quota'),
      'aria-label': txt('分身与额度', 'Clones & Quota'),
      'aria-pressed': String(railOpen),
      dataset: { testid: 'agy-lab-ws-rail-toggle', active: String(railOpen) },
    });
    const syncBtn = btn(svgIcon(SYNC_ICON, 14), () => {
      void api.cloneSyncHistory?.().then(() => refreshCloneState()).catch(() => {});
    }, 'ghost icon', { title: txt('同步历史与配置', 'Sync history & config'), 'aria-label': txt('同步', 'Sync') });
    const closeBtn = btn(svgIcon(CLOSE_ICON, 15), () => closePage(), 'ghost icon', {
      title: txt('返回', 'Back'),
      'aria-label': txt('返回', 'Back'),
      dataset: { testid: 'agy-lab-workspace-close' },
    });
    return el('header', { className: 'agy-lab-ws-header' },
      el('div', { className: 'agy-lab-brand' },
        el('span', { className: 'agy-lab-brand-icon' }, svgIcon(WORKSPACE_ICON, 16)),
        txt('分身与 Bot', 'Clones & Bot')),
      el('div', { className: 'agy-lab-toolbar' }, seg, railToggleBtn, syncBtn, closeBtn));
  }

  function renderBody() {
    if (!open || !pageEl) return;
    const lang = currentLang();
    renderedLang = lang;
    const txt = makeText(lang);
    unmountPanels();
    const mainSlot = el('section', { className: 'agy-lab-workspace-main' });
    const railSlot = el('aside', { className: 'agy-lab-workspace-rail' });
    const grid = el('div', { className: 'agy-lab-workspace-grid', dataset: { railOpen: String(railOpen) } }, mainSlot, railSlot);
    gridEl = grid;

    pageEl.replaceChildren(renderHeader(txt), grid);
    syncRailState();
    activeLeft = ui.mountClonesPanel?.(railSlot, { api, lang }) || null;
    activeRight = ui.mountBotPanel?.(mainSlot, {
      api,
      lang,
      activeView,
      onViewChange: next => { activeView = next; },
      getClones: () => clones,
    }) || null;
    if (activeView !== 'console') activeRight?.setView?.(activeView);
    void activeLeft?.refresh?.();
  }

  function openPage(view = 'console') {
    if (!featureEnabled) return;
    try { globalThis.__agyLabStandalone?.closePage?.(); } catch { /* ignore */ }
    activeView = ['console', 'tasks', 'channels'].includes(view) ? view : (view === 'tasks' ? 'tasks' : 'console');
    if (view === 'bot') activeView = 'console';
    if (!pageEl) {
      pageEl = el('div', {
        className: 'agy-lab-page agy-lab-workspace-page',
        role: 'region',
        'aria-label': 'Clones & Bot',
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
    void refreshCloneState();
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
    railPinned = false;
    syncNavHighlight();
  }

  function applyFeatureState(next) {
    const wasEnabled = featureEnabled;
    featureEnabled = Boolean(next?.enabled);
    if (!featureEnabled) {
      closePage();
      removeNavTrigger();
      return;
    }
    ensureNavTrigger();
    if (!wasEnabled) void refreshCloneState();
  }

  document.addEventListener('click', event => {
    if (!open) return;
    const target = event.target;
    if (!target || pageEl?.contains(target) || navWrap?.contains(target)) return;
    if (target.closest?.('a[href], button, [role="button"], [data-testid="sidebar-navigation-items"]')) {
      closePage();
    }
  }, true);

  document.addEventListener('keydown', event => {
    if (!open || event.key !== 'Escape') return;
    const tag = event.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    closePage();
  });

  window.addEventListener('resize', () => { if (open) applyPageBounds(); });
  window.addEventListener('popstate', () => { if (open) closePage(); });

  const observer = new MutationObserver(() => { if (featureEnabled) ensureNavTrigger(); });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  api.onClonesChange?.(() => { void refreshCloneState(); });
  api.onCloneHistoryChange?.(() => { void refreshCloneState(); });
  api.onCloneFeatureChange?.(next => applyFeatureState(next));
  api.onOpenPanel?.(payload => {
    if (!featureEnabled) return;
    const tab = payload?.tab || 'console';
    if (['workspace', 'clones', 'bot', 'tasks'].includes(tab)) openPage(tab);
  });

  void Promise.resolve(api.cloneSelf?.()).then(self => {
    if (self?.isClone) return;
    return Promise.resolve(api.cloneFeature?.()).then(st => applyFeatureState(st));
  }).catch(() => {});

  globalThis.__agyLabWorkspace = { openPage, closePage, isOpen: () => open };
})();
