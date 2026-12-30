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
      componentDidCatch() {}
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
      const [botState, setBotState] = R.useState({ config: { connectionId: '' }, connections: [], messages: [], events: [] });
      const [sending, setSending] = R.useState(false);
      const [pendingUserText, setPendingUserText] = R.useState('');
      const [streamingText, setStreamingText] = R.useState('');
      const [liveStep, setLiveStep] = R.useState(null);
      const [errorMsg, setErrorMsg] = R.useState('');
      const activeRequestIdRef = R.useRef('');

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

      const refreshBot = R.useCallback(async () => {
        try {
          const next = await api.botState();
          if (next) setBotState(next);
        } catch (error) { setErrorMsg(cleanError(error)); }
      }, []);

      R.useEffect(() => {
        if (clonesOn) void refreshClones();
        else onRunningCount?.(0);
        void refreshSubscriptions();
        void refreshBot();
        const offs = [
          api.onCloneFeatureChange?.(st => setClonesOn(Boolean(st?.enabled))),
          api.onClonesChange?.(() => { if (clonesOn) void refreshClones(); }),
          api.onCloneHistoryChange?.(() => { if (clonesOn) void refreshClones(); }),
          api.onSiwcQuotaChange?.(() => void refreshSubscriptions()),
          api.onBotEvent?.(ev => {
            if (!ev) return;
            if (ev.type === 'tool_call') setLiveStep({ kind: 'tool_call', name: ev.name });
            else if (ev.type === 'tool_result') setLiveStep({ kind: 'tool_result', name: ev.name, ok: ev.ok });
            else if (ev.type === 'stream_delta') {
              if (!activeRequestIdRef.current || ev.requestId === activeRequestIdRef.current) {
                setStreamingText(prev => prev + String(ev.delta || ''));
              }
            } else if (ev.type === 'stream_reset') {
              if (!activeRequestIdRef.current || ev.requestId === activeRequestIdRef.current) setStreamingText('');
            } else if (String(ev.type || '').startsWith('task_') || ev.type === 'quota_alert') {
              setBotState(prev => ({ ...prev, events: [...(prev.events || []), ev] }));
            }
          }),
        ];
        return () => { for (const off of offs) { try { off?.(); } catch { /* ignore */ } } };
      }, [clonesOn, refreshClones, refreshSubscriptions, refreshBot]);

      async function handleSend(text) {
        if (sending) return;
        const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const sessionId = botState.activeSessionId || '';
        activeRequestIdRef.current = requestId;
        setSending(true);
        setErrorMsg('');
        setLiveStep(null);
        setPendingUserText(text);
        setStreamingText('');
        try {
          const result = await api.botSend(text, undefined, {
            ...(sessionId ? { sessionId } : {}),
            requestId,
          });
          const now = new Date().toISOString();
          setBotState(prev => {
            const activeId = prev.activeSessionId || sessionId;
            const nextSessions = Array.isArray(prev.sessions)
              ? prev.sessions.map(s => {
                  if (s.id !== activeId) return s;
                  const needsTitle = !s.title || s.title === '新对话' || s.title === '默认对话';
                  const nextTitle = needsTitle ? (text.replace(/\s+/g, ' ').trim().slice(0, 26) || s.title) : s.title;
                  return { ...s, title: nextTitle, updatedAt: now };
                })
              : prev.sessions;
            return {
              ...prev,
              sessions: nextSessions,
              messages: [
                ...(prev.messages || []),
                { role: 'user', text, timestamp: now },
                {
                  role: 'assistant',
                  text: result?.reply || '',
                  timestamp: now,
                  ...(Array.isArray(result?.toolTrace) && result.toolTrace.length ? { toolTrace: result.toolTrace } : {}),
                },
              ],
            };
          });
        } catch (error) {
          setErrorMsg(cleanError(error));
        } finally {
          activeRequestIdRef.current = '';
          setPendingUserText('');
          setStreamingText('');
          setSending(false);
          setLiveStep(null);
        }
      }

      async function handleStop() {
        try { await api.botAbort?.(); } catch { /* ignore */ }
      }

      async function handleClear() {
        try {
          const next = await api.botClear();
          if (next) setBotState(next);
          else setBotState(prev => ({ ...prev, messages: [] }));
        } catch (error) { setErrorMsg(cleanError(error)); }
      }

      async function handleNewSession() {
        if (sending) return;
        try {
          const next = await api.botNewSession?.();
          if (next) setBotState(next);
        } catch (error) { setErrorMsg(cleanError(error)); }
      }

      function handleDismissEvents() {
        setBotState(prev => ({
          ...prev,
          events: (prev.events || []).filter(ev => !(ev && (ev.type === 'quota_alert' || String(ev.type || '').startsWith('task_')))),
        }));
      }

      async function handleModelChange(value) {
        try {
          const next = await api.botConfig({ connectionId: value || null });
          if (next) setBotState(next);
        } catch (error) { setErrorMsg(cleanError(error)); }
      }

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
                    activeSessionId: botState.activeSessionId || '',
                    api,
                    txt,
                    onRefresh: next => { if (next) setBotState(next); },
                  }),
                  h(Uy, {
                    variant: 'ghost', size: 'icon', type: 'button',
                    tooltip: txt('新建对话', 'New chat'),
                    'aria-label': txt('新建对话', 'New chat'),
                    'data-testid': 'agy-lab-bot-new-session',
                    disabled: sending,
                    onClick: () => void handleNewSession(),
                  }, Icon('add', 15)))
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
              ? h(AlertStrip, { api, txt, events: botState.events || [], onDismiss: handleDismissEvents })
              : null,
            view === 'chat' ? h(ChatView, {
              key: botState.activeSessionId || 'default',
              api,
              txt,
              messages: botState.messages || [],
              pendingUserText,
              streamingText,
              sending,
              liveStep,
              errorMsg,
              modelValue: botState.config?.connectionId || '',
              connections: botState.connections || [],
              clonesEnabled: clonesOn,
              onModelChange: value => void handleModelChange(value),
              onSend: text => void handleSend(text),
              onStop: () => void handleStop(),
              onClear: () => void handleClear(),
            }) : null,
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
              onSaved: next => { if (next) setBotState(prev => ({ ...prev, ...next })); },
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

    const root = ReactDOM.createRoot(container);
    root.render(h(ErrorBoundary, {
      text: initialView,
      fallback: () => h('div', { className: 'agy-lab-ui agy-lab-status', role: 'alert' }, cleanError(new Error('界面渲染失败，请关闭重试'))),
    }, h(WorkspaceApp)));
    return {
      destroy() { try { root.unmount(); } catch { /* ignore */ } },
      setView(next) { setViewExternal?.(normalizeView(next)); },
      setClonesEnabled(next) { setClonesEnabledExternal?.(Boolean(next)); },
    };
  }

  Object.assign(ui, { canUseNativeWorkspace, mountNativeWorkspace });
})();
