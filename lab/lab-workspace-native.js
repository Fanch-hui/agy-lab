'use strict';

// AGY Bot workspace shell and session state in Powertools builds.
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { makeText, cleanError } = ui;

  function isReactComponent(c) {
    return typeof c === 'function' || Boolean(
      c && typeof c === 'object' && (
        c.$$typeof === Symbol.for('react.memo')
        || c.$$typeof === Symbol.for('react.forward_ref')
      )
    );
  }

  function canUseNativeWorkspace() {
    const B = globalThis.__agyNativeBindings;
    return Boolean(
      globalThis.React?.createElement
      && globalThis.ReactDOM?.createRoot
      && isReactComponent(B?.Uy)
      && isReactComponent(B?.dq)
    );
  }

  function mountNativeWorkspace(container, {
    api = ui.createLabApi(),
    lang = 'zh-CN',
    initialView = 'chat',
    clonesEnabled = false,
    onClose = null,
    onRunningCount = null,
  } = {}) {
    const R = globalThis.React;
    const h = R.createElement;
    const ReactDOM = globalThis.ReactDOM;
    const B = globalThis.__agyNativeBindings || {};
    const { Uy, dq } = B;

    const Icon = (name, size = 15, extra = {}) => h(dq, { name, size, 'aria-hidden': true, ...extra });

    class ErrorBoundary extends R.Component {
      constructor(props) {
        super(props);
        this.state = { failed: false, lastText: props.text };
      }
      static getDerivedStateFromError() { return { failed: true }; }
      static getDerivedStateFromProps(props, state) {
        if (state.failed && props.text !== state.lastText) {
          return { failed: false, lastText: props.text };
        }
        return null;
      }
      componentDidCatch(error) { try { this.props.onError?.(error); } catch { /* ignore */ } }
      render() {
        if (this.state.failed) return this.props.fallback();
        return this.props.children;
      }
    }

    const views = ui.createNativeWorkspaceViews?.({ R, h, B, Icon, isReactComponent }) || {};
    const {
      NativeMenuSelect, ToolTraceBlock, ClonesDrawer, SettingsView, TasksBridgeView, SessionPicker, AlertStrip,
    } = views;

    const ChatView = ui.createNativeChat({ R, B, Icon, ErrorBoundary, isReactComponent, NativeMenuSelect, ToolTraceBlock });
    const NativeBotConversation = ui.createNativeBotConversation?.({ R, h, ToolTraceBlock }) || null;

    function BotInlineHost({ snapshot, controller, txt, activeSessionId, deleteTarget, onDeleteConfirm, onDeleteCancel }) {
      const hostRef = R.useRef(null);
      const auth = snapshot.authorization || null;
      const receipts = snapshot.localReceipts || [];
      const temporary = Boolean(snapshot.state?.temporary);
      const targetSession = deleteTarget ? (snapshot.state?.sessions || []).find(item => item.id === deleteTarget) : null;
      R.useEffect(() => {
        const node = hostRef.current;
        if (!node) return;
        const panel = typeof ui.buildBotInlinePanel === 'function' ? ui.buildBotInlinePanel({
          authorization: auth, receipts, temporary,
          deleteConfirm: deleteTarget ? { title: targetSession?.title || deleteTarget, removeMemories: false } : null,
          txt,
          onAuth: choice => controller.confirmAuthorization(choice),
          onMemoryResolve: (draftId, accept) => { void controller.resolveMemoryDraft(activeSessionId, draftId, accept); },
          onDismissReceipt: requestId => controller.dismissReceipt(activeSessionId, requestId),
          onDeleteConfirm: removeMemories => onDeleteConfirm?.(deleteTarget, removeMemories),
          onDeleteCancel: () => onDeleteCancel?.(),
          onEndTemporary: () => {
            void controller.deleteSession(activeSessionId).then(res => {
              if (res?.ok && !res.state?.activeSessionId) void controller.newSession();
            });
          },
        }) : null;
        node.replaceChildren?.();
        if (panel) node.appendChild(panel);
      }, [auth, receipts, temporary, deleteTarget, activeSessionId, txt, controller]);
      return h('div', { ref: hostRef, className: 'agy-lab-bot-inline-host' });
    }

    function HistoryHost({ controller, snapshot, txt, part = 'overlay' }) {
      const hostRef = R.useRef(null);
      const openRef = R.useRef(false);
      const previousFocusRef = R.useRef(null);
      const historyState = snapshot.historyUi || null;
      const historyStateKey = JSON.stringify(historyState);
      const historyOpen = Boolean(historyState?.search?.open || historyState?.reader?.open);
      const activeId = snapshot.activeSessionId || '';
      const activeSession = (snapshot.sessions || snapshot.state?.sessions || []).find(item => item.id === activeId);
      const projectName = activeSession?.projectName || activeSession?.projectId || '';
      R.useEffect(() => {
        const node = hostRef.current;
        if (!node) return;
        const history = controller.getHistoryController?.();
        const wasOpen = openRef.current;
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
            ? ui.buildBotHistoryOverlay({ history, txt, projectName })
            : ui.buildBotHistoryBar({ history, txt, part });
        }
        node.replaceChildren?.();
        if (built) node.appendChild(built);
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
          if (historyOpen && !wasOpen) {
            try { previousFocusRef.current = doc?.activeElement || null; } catch { /* ignore */ }
            if (!historyState?.reader?.open) {
              try { node.querySelector?.('input')?.focus?.(); } catch { /* ignore */ }
            }
          } else if (!historyOpen && wasOpen) {
            try { previousFocusRef.current?.focus?.(); } catch { /* ignore */ }
            previousFocusRef.current = null;
          }
          openRef.current = historyOpen;
        }
      }, [historyStateKey, activeId, projectName, controller, txt, part]);
      R.useEffect(() => {
        if (part !== 'overlay' || !historyOpen) return undefined;
        const onKey = event => {
          if (event?.key !== 'Escape' || event.defaultPrevented) return;
          event.preventDefault?.();
          const history = controller.getHistoryController?.();
          const live = history?.getState?.() || historyState;
          if (live?.reader?.open) history?.closeSource();
          else history?.closeSearch();
        };
        window.addEventListener?.('keydown', onKey);
        return () => window.removeEventListener?.('keydown', onKey);
      }, [part, historyOpen, historyStateKey, controller]);
      return h('div', {
        ref: hostRef,
        className: part === 'overlay' ? 'agy-lab-bot-history-overlay-host'
          : (part === 'earlier' ? 'agy-lab-bot-history-earlier-host' : 'agy-lab-bot-history-refs-host'),
      });
    }

    function normalizeView(v) {
      if (v === 'tasks') return 'tasks';
      if (v === 'channels' || v === 'settings') return 'settings';
      return 'chat';
    }

    let setViewExternal = null;
    let setClonesEnabledExternal = null;

    function WorkspaceApp() {
      const txt = makeText(lang);
      const [view, setView] = R.useState(() => normalizeView(initialView));
      const [clonesOn, setClonesOn] = R.useState(Boolean(clonesEnabled));
      const [railOpen, setRailOpen] = R.useState(() => (window.innerWidth || 1280) >= 1040);
      const railPinnedRef = R.useRef(false);
      const [clonesState, setClonesState] = R.useState({ supported: true, clones: [], accounts: [] });
      const [quotaMap, setQuotaMap] = R.useState(() => new Map());
      const [subscriptions, setSubscriptions] = R.useState([]);
      const controllerRef = R.useRef(null);
      if (!controllerRef.current) {
        controllerRef.current = ui.createBotWorkspaceController({
          api,
          onSnapshot: next => setSessionSnapshot(next),
        });
      }
      const controller = controllerRef.current;
      const [sessionSnapshot, setSessionSnapshot] = R.useState(() => controller.getSnapshot());
      const [nativeFailed, setNativeFailed] = R.useState(false);
      const [deleteTarget, setDeleteTarget] = R.useState(null);
      const botState = sessionSnapshot.state || {
        config: { connectionId: '' }, connections: [], messages: [], sessions: [], events: [], revision: 0,
      };
      const sending = Boolean(sessionSnapshot.sending);
      const activeSessionId = sessionSnapshot.activeSessionId || botState.activeSessionId || '';
      const activeDraft = controller.getDraft(activeSessionId);
      const nativeAvailable = Boolean(
        NativeBotConversation
        && ui.canUseNativeBotConversation?.()
        && !nativeFailed
      );
      const validDeleteTarget = deleteTarget && (botState.sessions || []).some(item => item.id === deleteTarget)
        ? deleteTarget : null;

      R.useEffect(() => {
        setDeleteTarget(null);
      }, [activeSessionId]);

      R.useEffect(() => {
        if (deleteTarget && !(botState.sessions || []).some(item => item.id === deleteTarget)) setDeleteTarget(null);
      }, [deleteTarget, botState.sessions]);

      R.useEffect(() => {
        setViewExternal = setView;
        setClonesEnabledExternal = setClonesOn;
        const onResize = () => {
          if (!railPinnedRef.current) setRailOpen((window.innerWidth || 1280) >= 1040);
        };
        window.addEventListener?.('resize', onResize);
        return () => {
          setViewExternal = null;
          setClonesEnabledExternal = null;
          window.removeEventListener?.('resize', onResize);
        };
      }, []);

      const refreshClones = R.useCallback(async () => {
        if (!clonesOn) {
          setClonesState({ supported: true, clones: [], accounts: [] });
          onRunningCount?.(0);
          return;
        }
        try {
          const [nextState, nextQuota] = await Promise.all([
            Promise.resolve(api.cloneState?.()).catch(() => null),
            Promise.resolve(api.cloneQuotaOverview?.()).catch(() => null),
          ]);
          if (nextState) {
            setClonesState(nextState);
            const running = (nextState.clones || []).filter(c => c.running).length;
            onRunningCount?.(running);
          }
          if (nextQuota?.google) {
            setQuotaMap(new Map(nextQuota.google.map(g => [String(g.email || '').toLowerCase(), g])));
          }
        } catch { /* ignore */ }
      }, [clonesOn]);

      const refreshSubscriptions = R.useCallback(async () => {
        if (!api.siwcAccounts) return;
        try {
          const next = await api.siwcAccounts();
          if (Array.isArray(next)) setSubscriptions(next);
        } catch { /* ignore */ }
      }, []);

      R.useEffect(() => {
        void controller.start();
        return () => { controller.dispose(); };
      }, [controller]);

      R.useEffect(() => {
        if (clonesOn) void refreshClones();
        else onRunningCount?.(0);
        void refreshSubscriptions();
        const offs = [
          api.onCloneFeatureChange?.(st => setClonesOn(Boolean(st?.enabled))),
          api.onClonesChange?.(() => { if (clonesOn) void refreshClones(); }),
          api.onCloneHistoryChange?.(() => { if (clonesOn) void refreshClones(); }),
          api.onSiwcQuotaChange?.(() => void refreshSubscriptions()),
        ];
        return () => { for (const off of offs) { try { off?.(); } catch { /* ignore */ } } };
      }, [clonesOn, refreshClones, refreshSubscriptions]);

      const runningCount = clonesOn ? (clonesState.clones || []).filter(c => c.running).length : 0;
      const headerBtns = [
        {
          key: 'tasks', icon: 'checklist', label: txt('任务', 'Tasks'),
          pressed: view === 'tasks', testId: 'agy-lab-ws-tasks-toggle', dot: runningCount > 0,
          onClick: () => setView(v => (v === 'tasks' ? 'chat' : 'tasks')),
        },
        ...(clonesOn ? [{
          key: 'rail', icon: 'dock_to_right', label: txt('分身与额度', 'Clones & quota'),
          pressed: railOpen, testId: 'agy-lab-ws-rail-toggle', dot: runningCount > 0,
          onClick: () => { railPinnedRef.current = true; setRailOpen(v => !v); },
        }] : []),
        {
          key: 'settings', icon: 'settings', label: txt('设置', 'Settings'),
          pressed: view === 'settings', testId: 'agy-lab-ws-settings-toggle', dot: false,
          onClick: () => setView(v => (v === 'settings' ? 'chat' : 'settings')),
        },
        {
          key: 'close', icon: 'close', label: txt('返回', 'Back'),
          pressed: undefined, testId: 'agy-lab-workspace-close', dot: false,
          onClick: () => onClose?.(),
        },
      ];

      return h('div', { className: 'agy-lab-ui agy-lab-native-ws' },
        h('header', { className: 'agy-lab-ws-header' },
          h('div', { className: 'agy-lab-brand' },
            Icon('smart_toy', 18, { className: 'agy-lab-brand-ico' }),
            h('span', null, 'AGY Bot'),
            view === 'chat' && SessionPicker
              ? h('span', { className: 'agy-lab-session-controls' },
                  h(SessionPicker, {
                    disabled: sending,
                    sessions: botState.sessions || [],
                    activeSessionId,
                    api,
                    txt,
                    onSwitch: id => { setDeleteTarget(null); return controller.switchSession(id); },
                    onDelete: id => { setDeleteTarget(id); return null; },
                    onSearch: scope => controller.openHistorySearch(scope),
                    onRefresh: next => { if (next) controller.replaceState(next); },
                  }),
                  h(Uy, {
                    variant: 'ghost', size: 'icon', type: 'button',
                    tooltip: txt('新建对话', 'New chat'),
                    'aria-label': txt('新建对话', 'New chat'),
                    'data-testid': 'agy-lab-bot-new-session',
                    disabled: sending,
                    onClick: () => { setDeleteTarget(null); void controller.newSession(); },
                  }, Icon('add', 15)),
                  h(Uy, {
                    variant: 'ghost', size: 'icon', type: 'button',
                    tooltip: txt('临时对话', 'Temporary chat'),
                    'aria-label': txt('临时对话', 'Temporary chat'),
                    'data-testid': 'agy-lab-bot-new-temp',
                    disabled: sending,
                    onClick: () => { setDeleteTarget(null); void controller.newSession({ temporary: true }); },
                  }, Icon('bolt', 15)),
                  nativeAvailable && (sessionSnapshot.messages || []).length > 0 && !sending
                    ? h(Uy, {
                        variant: 'ghost', size: 'icon', type: 'button',
                        tooltip: txt('清空对话', 'Clear conversation'),
                        'aria-label': txt('清空对话', 'Clear conversation'),
                        'data-testid': 'agy-lab-bot-header-clear',
                        onClick: () => void controller.clearCurrent(),
                      }, Icon('delete', 15))
                    : null)
              : null),
          h('div', { className: 'agy-lab-header-actions' },
            ...headerBtns.map(btn => h('span', { key: btn.key, className: 'agy-lab-hdr-btn-wrap' },
              h(Uy, {
                variant: 'ghost', size: 'icon', type: 'button',
                tooltip: btn.label, 'aria-label': btn.label,
                'aria-pressed': btn.pressed, 'data-testid': btn.testId,
                onClick: btn.onClick,
              }, Icon(btn.icon, 16)),
              btn.dot ? h('span', { className: 'agy-lab-hdr-dot', 'aria-hidden': true }) : null)))),
        h('div', { className: 'agy-lab-ws-body' },
          h('div', { className: 'agy-lab-ws-main' },
            view === 'chat' && AlertStrip
              ? h(AlertStrip, { api, txt, events: sessionSnapshot.events || [], onDismiss: () => void controller.dismissEvents() })
              : null,
            view === 'chat'
              ? h(BotInlineHost, {
                  snapshot: sessionSnapshot, controller, txt, activeSessionId,
                  deleteTarget: validDeleteTarget,
                  onDeleteConfirm: (id, removeMemories) => {
                    void controller.deleteSession(id, { removeMemories }).then(res => {
                      if (res?.ok) setDeleteTarget(null);
                    });
                  },
                  onDeleteCancel: () => setDeleteTarget(null),
                })
              : null,
            view === 'chat' ? (() => {
              const errorMsg = sessionSnapshot.errorMsg
                && (!sessionSnapshot.errorSessionId || sessionSnapshot.errorSessionId === activeSessionId)
                ? sessionSnapshot.errorMsg : '';
              const restoreNonce = sessionSnapshot.restoreDraft?.nonce || 0;
              const chatNode = h(ChatView, {
                key: `${activeSessionId || 'default'}:${restoreNonce}`,
                api,
                txt,
                messages: sessionSnapshot.messages || [],
                pendingUserText: sessionSnapshot.pendingUserText || '',
                streamingText: sessionSnapshot.streamingText || '',
                sending,
                liveStep: sessionSnapshot.liveStep || null,
                errorMsg,
                modelValue: botState.config?.connectionId || '',
                connections: botState.connections || [],
                clonesEnabled: clonesOn,
                draftText: activeDraft,
                onDraftChange: text => controller.setDraft(activeSessionId, text),
                onModelChange: value => { void controller.updateConfig({ connectionId: value || '' }); },
                onSend: text => controller.send(text, { sessionId: activeSessionId }),
                onStop: () => void controller.stop(),
                onClear: () => void controller.clearCurrent(),
                historyEarlier: h(HistoryHost, { controller, snapshot: sessionSnapshot, txt, part: 'earlier' }),
                historyReferences: h(HistoryHost, { controller, snapshot: sessionSnapshot, txt, part: 'references' }),
                historyOverlay: h(HistoryHost, { controller, snapshot: sessionSnapshot, txt, part: 'overlay' }),
              });
              if (!nativeAvailable) return chatNode;
              return h(ErrorBoundary, {
                text: `${activeSessionId || 'default'}:${restoreNonce}`,
                onError: () => setNativeFailed(true),
                fallback: () => chatNode,
              }, h('div', { className: 'agy-lab-bot-native-stage' },
                h(HistoryHost, { controller, snapshot: sessionSnapshot, txt, part: 'earlier' }),
                h(HistoryHost, { controller, snapshot: sessionSnapshot, txt, part: 'references' }),
                h('div', { className: 'agy-lab-bot-native-host' },
                  h(NativeBotConversation, {
                    key: activeSessionId || 'default',
                    controller,
                    snapshot: sessionSnapshot,
                    api,
                    txt,
                    onManageModels: () => {
                      if (typeof window === 'undefined') return;
                      queueMicrotask(() => window.dispatchEvent(new CustomEvent('agy-lab-bot-manage-models')));
                    },
                  })),
                h(HistoryHost, { controller, snapshot: sessionSnapshot, txt, part: 'overlay' })));
            })() : null,
            view === 'tasks' && TasksBridgeView ? h(TasksBridgeView, {
              api,
              lang,
              clones: clonesState.clones || [],
              onBack: () => setView('chat'),
              txt,
            }) : null,
            view === 'settings' && SettingsView ? h(SettingsView, {
              api,
              txt,
              botState,
              onBack: () => setView('chat'),
              onSaved: next => { if (next) controller.replaceState(next); },
            }) : null),
          view !== 'settings' && clonesOn && railOpen && ClonesDrawer ? h(ClonesDrawer, {
            api,
            txt,
            clones: clonesState.clones || [],
            accounts: clonesState.accounts || [],
            quotaMap,
            subscriptions,
            supported: clonesState.supported,
            onRefresh: refreshClones,
          }) : null));
    }

    const cap = ui.nativeBotCapability?.();
    let destroy;
    if (typeof cap?.mountPortal === 'function') {
      const detached = cap.mountPortal(container, h(ErrorBoundary, {
        text: initialView,
        fallback: () => h('div', { className: 'agy-lab-ui agy-lab-status', role: 'alert' }, cleanError(new Error('界面渲染失败，请关闭重试'))),
      }, h(WorkspaceApp)));
      destroy = () => { try { detached?.(); } catch { /* ignore */ } };
    } else {
      const root = ReactDOM.createRoot(container);
      root.render(h(ErrorBoundary, {
        text: initialView,
        fallback: () => h('div', { className: 'agy-lab-ui agy-lab-status', role: 'alert' }, cleanError(new Error('界面渲染失败，请关闭重试'))),
      }, h(WorkspaceApp)));
      destroy = () => { try { root.unmount(); } catch { /* ignore */ } };
    }
    return {
      destroy,
      setView(next) { setViewExternal?.(normalizeView(next)); },
      setClonesEnabled(next) { setClonesEnabledExternal?.(Boolean(next)); },
    };
  }

  Object.assign(ui, { canUseNativeWorkspace, mountNativeWorkspace });
})();
