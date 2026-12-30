'use strict';

// Native AGY React workspace for Master "Clones & Bot":
// Reuses AGY's native React components (Uy button, HC/IC/JC popover, dq icon,
// markdown renderer, k0 collapsible) in Powertools builds.
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;
  const { makeText, cleanError } = ui;

  function canUseNativeWorkspace() {
    const B = globalThis.__agyNativeBindings;
    return Boolean(
      globalThis.React?.createElement
      && globalThis.ReactDOM?.createRoot
      && typeof B?.Uy === 'function'
      && typeof B?.dq === 'function'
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
    const { Uy, HC, IC, JC, dq, markdown: NativeMd, k0: NativeK0 } = B;
    const useNativePopover = typeof HC === 'function' && typeof IC === 'function' && typeof JC === 'function';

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

    function NativeMarkdown({ text }) {
      const str = String(text || '');
      const fallback = () => h('div', { className: 'agy-lab-md-fallback' }, str);
      if (typeof NativeMd !== 'function') return fallback();
      return h(ErrorBoundary, { text: str, fallback },
        h('div', { className: 'pt-ext-native-md-host' },
          h(NativeMd, {
            markdown: str,
            animate: false,
            disableBrowserPreview: true,
            className: 'pt-ext-native-md',
          })));
    }

    function NativeMenuSelect({
      value = '',
      options = [],
      placeholder = '',
      ariaLabel = '',
      title = '',
      placement = 'bottom-start',
      disabled = false,
      testId = '',
      onChange = null,
    }) {
      const [open, setOpen] = R.useState(false);
      const active = options.find(opt => String(opt.value ?? '') === String(value ?? ''));
      const trigger = h('button', {
        type: 'button',
        className: 'agy-lab-menu-trigger',
        disabled,
        'aria-haspopup': 'listbox',
        'aria-expanded': open,
        'aria-label': ariaLabel || title || undefined,
        title: title || undefined,
        'data-testid': testId || undefined,
        onClick: useNativePopover ? undefined : () => setOpen(v => !v),
      },
        h('span', { className: active ? 'agy-lab-menu-label' : 'agy-lab-menu-label agy-lab-menu-placeholder' },
          active ? active.label : placeholder),
        active?.meta ? h('span', { className: 'agy-lab-menu-meta' }, String(active.meta)) : null,
        Icon('keyboard_arrow_down', 14, { className: 'agy-lab-menu-chev' }));

      const body = h('div', {
        className: 'agy-lab-menu-list',
        role: 'listbox',
        'aria-label': ariaLabel || title || undefined,
      },
        ...options.map(opt => {
          const selected = String(opt.value ?? '') === String(value ?? '');
          return h('button', {
            key: String(opt.value ?? ''),
            type: 'button',
            className: 'agy-lab-menu-item',
            role: 'option',
            'aria-selected': selected,
            disabled: Boolean(opt.disabled),
            title: opt.title || opt.label || undefined,
            onClick: () => {
              if (opt.disabled) return;
              setOpen(false);
              onChange?.(opt.value);
            },
          },
            h('span', { className: 'agy-lab-menu-item-main' },
              h('span', { className: 'agy-lab-menu-item-label' }, opt.label),
              opt.sub ? h('span', { className: 'agy-lab-menu-item-sub' }, opt.sub) : null),
            opt.meta ? h('span', { className: 'agy-lab-menu-item-meta' }, String(opt.meta)) : null,
            selected ? h('span', { className: 'agy-lab-menu-check', 'aria-hidden': true }, Icon('check', 14)) : null);
        }));

      if (useNativePopover) {
        return h(HC, {
          open,
          onOpenChange: next => setOpen(Boolean(next)),
          placement,
          disableMobileSheet: false,
        },
          h(IC, { asChild: true }, trigger),
          h(JC, { className: 'pt-popover-card agy-lab-menu-popover', role: 'dialog' }, body));
      }
      return h('div', { className: 'agy-lab-menu-wrap' },
        trigger,
        open ? h('div', { className: 'agy-lab-menu-popover agy-lab-menu-popover-fallback', 'data-placement': placement }, body) : null);
    }

    function ToolTraceBlock({ trace, api: labApi, txt }) {
      const count = trace.length;
      const rows = trace.map((t, idx) => h('div', {
        key: `${t.name}-${idx}`,
        className: 'agy-lab-tool-row',
        'data-ok': String(Boolean(t.ok)),
      },
        Icon(t.ok ? 'check_circle' : 'error', 14, { className: 'agy-lab-tool-row-ico' }),
        h('span', { className: 'agy-lab-tool-row-name' }, t.name),
        t.cloneId ? h('span', { className: 'agy-lab-tool-row-clone' }, t.cloneId) : null,
        t.cloneId && typeof labApi.cloneFocus === 'function'
          ? h(Uy, {
              variant: 'ghost',
              size: 'sm',
              type: 'button',
              onClick: () => { void labApi.cloneFocus(t.cloneId).catch(() => {}); },
            }, txt('打开', 'Open'))
          : null));
      if (typeof NativeK0 === 'function') {
        return h('div', { className: 'agy-lab-tool-details-wrap' },
          h(NativeK0, {
            defaultExpanded: false,
            trigger: expanded => h('span', { className: 'pt-subws-k0-think', 'data-expanded': expanded ? 'true' : 'false' },
              Icon('build', 13),
              h('span', null, txt(`已执行 ${count} 个操作`, `${count} actions`))),
          }, h('div', { className: 'agy-lab-tool-list' }, ...rows)));
      }
      return h('details', { className: 'agy-lab-tool-details' },
        h('summary', { className: 'pt-subws-k0-think' }, Icon('build', 13),
          h('span', null, txt(`已执行 ${count} 个操作`, `${count} actions`))),
        h('div', { className: 'agy-lab-tool-list' }, ...rows));
    }

    function ChatView({
      api: labApi, txt, messages, sending, liveStep, errorMsg, modelValue, connections,
      clonesEnabled: clonesOn, onModelChange, onSend, onClear,
    }) {
      const scrollRef = R.useRef(null);
      const inputRef = R.useRef(null);
      const [draft, setDraft] = R.useState('');

      R.useEffect(() => {
        const el = scrollRef.current;
        if (el && typeof el.scrollHeight === 'number') el.scrollTop = el.scrollHeight;
      }, [messages.length, sending, liveStep]);

      function resizeInput(el) {
        if (!el?.style) return;
        el.style.height = 'auto';
        if (typeof el.scrollHeight === 'number' && el.scrollHeight > 0) {
          el.style.height = `${Math.min(160, el.scrollHeight)}px`;
        }
      }

      function submit(override) {
        const text = (override ?? draft).trim();
        if (!text || sending) return;
        if (override === undefined) {
          setDraft('');
          if (inputRef.current) resizeInput(inputRef.current);
        }
        onSend(text);
      }

      const modelOptions = [
        { value: '', label: txt('仅命令模式', 'Commands only') },
        ...(connections || []).map(conn => ({
          value: conn.id,
          label: conn.name || conn.model || conn.id,
        })),
      ];

      const isEmpty = !messages.length;
      return h(R.Fragment, null,
        h('div', { ref: scrollRef, className: 'agy-lab-bot-scroll-stage' },
          h('div', {
            className: 'agy-lab-bot-feed',
            'data-testid': 'agy-lab-bot-feed',
            'data-empty': String(isEmpty),
          },
            isEmpty
              ? h('div', { className: 'agy-lab-bot-hero' },
                  h('div', { className: 'agy-lab-bot-hero-icon' }, Icon('smart_toy', 20)),
                  h('h2', { className: 'agy-lab-bot-hero-title' }, 'AGY Bot'),
                  h('div', { className: 'agy-lab-bot-hero-chips' },
                    ...(clonesOn
                      ? [
                          [txt('查看分身与额度', 'Clones & quota'), '/quota'],
                          [txt('汇总当前进度', 'Status report'), '/report'],
                          [txt('同步历史会话', 'Sync history'), '/sync'],
                        ]
                      : [
                          [txt('查看当前设置', 'Lab settings'), '/settings'],
                          [txt('查看模型列表', 'Models'), '/models'],
                          [txt('查看账号额度', 'Quota'), '/quota'],
                        ]
                    ).map(([label, cmd]) => h('button', {
                      key: cmd,
                      type: 'button',
                      className: 'agy-lab-prompt-chip',
                      onClick: () => submit(cmd),
                    }, label))))
              : messages.map((msg, idx) => {
                  if (msg.role === 'user') {
                    return h('div', { key: `u-${idx}`, className: 'pt-ext-user-bubble-row' },
                      h('div', { className: 'pt-ext-user-bubble-frame' },
                        h('div', { className: 'pt-ext-user-bubble-inner' }, msg.text)));
                  }
                  const hasTrace = Array.isArray(msg.toolTrace) && msg.toolTrace.length > 0;
                  return h('div', { key: `a-${idx}`, className: 'agy-lab-bot-assistant' },
                    hasTrace ? h(ToolTraceBlock, { trace: msg.toolTrace, api: labApi, txt }) : null,
                    h(NativeMarkdown, { text: msg.text || '' }));
                }),
            liveStep ? h('div', { className: 'agy-lab-bot-progress', 'data-testid': 'agy-lab-bot-progress' },
              h('span', { className: 'agy-lab-bot-step', 'data-tone': liveStep.kind === 'tool_result' && !liveStep.ok ? 'error' : 'active' },
                liveStep.kind === 'tool_call'
                  ? `${txt('正在调用', 'Running')} ${liveStep.name}…`
                  : `${liveStep.ok ? '✓' : '✗'} ${liveStep.name}`)) : null,
            errorMsg ? h('div', { className: 'agy-lab-status agy-lab-bot-error', role: 'alert' }, errorMsg) : null)),
        h('div', { className: 'agy-lab-bot-dock' },
          h('div', { className: 'agy-lab-bot-dock-inner' },
            h('div', { className: 'pt-subws-composer' },
              h('textarea', {
                ref: inputRef,
                rows: 1,
                className: 'pt-subws-input',
                value: draft,
                disabled: sending,
                placeholder: txt('跟 AGY Bot 说要做什么…', 'Ask AGY Bot anything…'),
                'aria-label': txt('跟 AGY Bot 对话', 'Message AGY Bot'),
                'data-testid': 'agy-lab-bot-input',
                onChange: e => {
                  setDraft(e.target?.value ?? '');
                  resizeInput(e.target);
                },
                onKeyDown: e => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !e.nativeEvent?.isComposing) {
                    e.preventDefault?.();
                    submit();
                  }
                },
              }),
              h('div', { className: 'pt-subws-composer-bar' },
                h('div', { className: 'pt-subws-composer-meta' },
                  h(NativeMenuSelect, {
                    value: modelValue,
                    options: modelOptions,
                    placeholder: txt('仅命令模式', 'Commands only'),
                    ariaLabel: txt('Bot 模型', 'Bot model'),
                    title: txt('选择主控 Bot 使用的模型', 'Select model for Master Bot'),
                    placement: 'top-start',
                    testId: 'agy-lab-bot-model-menu',
                    onChange: onModelChange,
                  })),
                h('div', { className: 'pt-subws-composer-actions' },
                  h(Uy, {
                    variant: 'ghost',
                    size: 'icon',
                    type: 'button',
                    disabled: !messages.length || sending,
                    tooltip: txt('清空对话', 'Clear conversation'),
                    'aria-label': txt('清空对话', 'Clear conversation'),
                    'data-testid': 'agy-lab-bot-clear',
                    onClick: onClear,
                  }, Icon('delete_outline', 15)),
                  h(Uy, {
                    variant: 'primary',
                    size: 'icon',
                    type: 'button',
                    className: 'pt-subws-send-btn',
                    disabled: sending || !draft.trim(),
                    'aria-label': txt('发送', 'Send'),
                    'data-testid': 'agy-lab-bot-send',
                    onClick: () => submit(),
                  }, Icon('arrow_upward', 16))))))));
    }

    function normalizeView(v) {
      if (v === 'tasks') return 'tasks';
      if (v === 'channels' || v === 'settings') return 'settings';
      return 'chat';
    }

    const views = ui.createNativeWorkspaceViews?.({ R, h, B, Icon, NativeMenuSelect }) || {};
    const { ClonesDrawer, SettingsView, TasksBridgeView } = views;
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
      const [liveStep, setLiveStep] = R.useState(null);
      const [errorMsg, setErrorMsg] = R.useState('');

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
            else if (ev.type.startsWith('task_') || ev.type === 'quota_alert') {
              setBotState(prev => ({ ...prev, events: [...(prev.events || []), ev] }));
            }
          }),
        ];
        return () => { for (const off of offs) { try { off?.(); } catch { /* ignore */ } } };
      }, [clonesOn, refreshClones, refreshSubscriptions, refreshBot]);

      async function handleSend(text) {
        if (sending) return;
        setSending(true);
        setErrorMsg('');
        setLiveStep(null);
        try {
          const result = await api.botSend(text);
          setBotState(prev => ({
            ...prev,
            messages: [
              ...(prev.messages || []),
              { role: 'user', text, timestamp: new Date().toISOString() },
              {
                role: 'assistant',
                text: result?.reply || '',
                timestamp: new Date().toISOString(),
                ...(Array.isArray(result?.toolTrace) && result.toolTrace.length ? {
                  toolTrace: result.toolTrace.map(t => ({
                    name: t.name, ok: t.ok, cloneId: t.cloneId, conversationId: t.conversationId,
                  })),
                } : {}),
              },
            ],
          }));
        } catch (error) {
          setErrorMsg(cleanError(error));
        } finally {
          setSending(false);
          setLiveStep(null);
        }
      }

      async function handleClear() {
        try {
          const next = await api.botClear();
          if (next) setBotState(next);
          else setBotState(prev => ({ ...prev, messages: [] }));
        } catch (error) { setErrorMsg(cleanError(error)); }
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
            h('span', null, 'AGY Bot')),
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
            view === 'chat' ? h(ChatView, {
              api,
              txt,
              messages: botState.messages || [],
              sending,
              liveStep,
              errorMsg,
              modelValue: botState.config?.connectionId || '',
              connections: botState.connections || [],
              clonesEnabled: clonesOn,
              onModelChange: value => void handleModelChange(value),
              onSend: text => void handleSend(text),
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
