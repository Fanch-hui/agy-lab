'use strict';

(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;

  function createNativeChat({ R, B, Icon, ErrorBoundary, isReactComponent, NativeMenuSelect, ToolTraceBlock }) {
    const h = R.createElement;
    const { Uy, markdown: NativeMd, chatStepProvider, chatUserText, chatReply, chatSend } = B;
    // Keep Bot input and delivery independent from AGY's project, drafts and Cascade RPCs.
    const nativeComposer = isReactComponent(B.chatComposer);
    const Composer = nativeComposer ? B.chatComposer : 'div';
    const composerProps = nativeComposer ? null : { className: 'pt-subws-composer' };

    function sendButton(txt, draft, submit) {
      const props = {
        type: 'button', disabled: !draft.trim(),
        'aria-label': txt('发送', 'Send'), 'data-testid': 'agy-lab-bot-send',
        onClick: () => submit(),
      };
      if (isReactComponent(chatSend)) return h(chatSend, props);
      return h(Uy, { ...props, variant: 'primary', size: 'icon' }, Icon('arrow_upward', 16));
    }

    function userMessage(text, key) {
      const props = { key, className: 'pt-ext-user-bubble-row' };
      if (key === 'pending') props['data-testid'] = 'agy-lab-bot-pending-user';
      const fallback = () => h('div', { className: 'pt-ext-user-bubble-frame' },
        h('div', { className: 'pt-ext-user-bubble-inner' }, text));
      if (!isReactComponent(chatStepProvider) || !isReactComponent(chatUserText)) {
        return h('div', props, fallback());
      }
      const items = [{ chunk: { case: 'text', value: text } }];
      return h('div', props, h(ErrorBoundary, { text, fallback },
        h(chatStepProvider, { isHostReadOnly: true, artifactsDir: '' },
          h('div', { className: 'agy-user-bubble-frame relative p-px rounded-xl bg-card-border min-w-0 max-w-[80%]' },
            h('div', { className: 'agy-user-bubble relative p-2 rounded-[calc(theme(borderRadius.xl)-1px)] bg-card' },
              h(chatUserText, { items }))))));
    }

    function reply(text) {
      const content = h(NativeMarkdown, { text });
      if (!isReactComponent(chatReply)) return content;
      return h(ErrorBoundary, { text, fallback: () => content },
        h(chatReply, { variant: 'unboxed' }, content));
    }

    function NativeMarkdown({ text }) {
      const str = String(text || '');
      const fallback = () => h('div', { className: 'agy-lab-md-fallback' }, str);
      if (!isReactComponent(NativeMd)) return fallback();
      return h(ErrorBoundary, { text: str, fallback },
        h('div', { className: 'pt-ext-native-md-host' },
          h(NativeMd, {
            markdown: str,
            animate: false,
            disableBrowserPreview: true,
            className: 'pt-ext-native-md',
          })));
    }

    function ChatView({
      api: labApi, txt, messages, pendingUserText, streamingText, sending, liveStep, errorMsg,
      modelValue, connections, clonesEnabled: clonesOn, onModelChange, onSend, onStop, onClear,
      draftText = '', onDraftChange = null,
      historyEarlier = null, historyReferences = null, historyOverlay = null,
      usageIndicator = null, effortControl = null,
    }) {
      const scrollRef = R.useRef(null);
      const inputRef = R.useRef(null);
      const followTail = R.useRef(true);
      const [draft, setDraft] = R.useState(String(draftText || ''));

      R.useEffect(() => {
        const el = scrollRef.current;
        if (followTail.current && el && typeof el.scrollHeight === 'number') el.scrollTop = el.scrollHeight;
      }, [messages.length, pendingUserText, streamingText, sending, liveStep, errorMsg]);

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
        const result = onSend(text);
        if (result && result.ok === false) return;
        if (override === undefined) {
          setDraft('');
          onDraftChange?.('');
          if (inputRef.current) inputRef.current.style.height = 'auto';
        }
        followTail.current = true;
      }

      const modelOptions = [
        { value: '', label: txt('仅命令模式', 'Commands only') },
        ...(connections || []).map(conn => ({
          value: conn.id,
          label: conn.name || conn.model || conn.id,
        })),
      ];

      const isEmpty = !messages.length && !pendingUserText && !streamingText && !errorMsg && !sending;
      return h(R.Fragment, null,
        historyEarlier,
        h('div', {
          ref: scrollRef, className: 'agy-lab-bot-scroll-stage',
          onScroll: ({ currentTarget: el }) => {
            followTail.current = el.scrollHeight - el.clientHeight - el.scrollTop < 40;
          },
        },
          h('div', {
            className: 'agy-lab-bot-feed',
            'data-testid': 'agy-lab-bot-feed',
            'data-empty': String(isEmpty),
          },
            isEmpty
              ? h('div', { className: 'agy-lab-bot-hero' },
                  h('h2', { className: 'agy-lab-bot-hero-title' }, txt('需要我做什么？', 'How can I help?')),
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
                    ).map(([label, cmd]) => h(Uy, {
                      key: cmd, variant: 'secondary', size: 'sm',
                      type: 'button',
                      className: 'agy-lab-bot-suggestion',
                      onClick: () => submit(cmd),
                    }, label))))
              : messages.map((msg, idx) => {
                  if (msg.role === 'user') {
                    return userMessage(msg.text, `u-${idx}`);
                  }
                  const hasTrace = Array.isArray(msg.toolTrace) && msg.toolTrace.length > 0;
                  return h('div', { key: `a-${idx}`, className: 'agy-lab-bot-assistant' },
                    hasTrace ? h(ToolTraceBlock, { trace: msg.toolTrace, api: labApi, txt }) : null,
                    reply(msg.text || ''));
                }),
            pendingUserText ? userMessage(pendingUserText, 'pending') : null,
            streamingText ? h('div', { className: 'agy-lab-bot-assistant', 'data-testid': 'agy-lab-bot-streaming' },
              reply(streamingText),
              h('span', { className: 'agy-lab-stream-caret', 'aria-hidden': true })) : null,
            liveStep ? h('div', { className: 'agy-lab-bot-progress', 'data-testid': 'agy-lab-bot-progress' },
              h('span', {
                className: 'agy-lab-bot-step',
                'data-tone': (liveStep.kind === 'tool_result' && !liveStep.ok)
                  || (liveStep.kind === 'summary' && liveStep.status === 'failed') ? 'error' : 'active',
              },
                (() => {
                  if (liveStep.kind === 'summary') {
                    return typeof ui.botSummaryProgressLabel === 'function'
                      ? ui.botSummaryProgressLabel(liveStep, txt)
                      : txt('正在整理较早对话…', 'Summarizing earlier context…');
                  }
                  if (liveStep.kind === 'tool_call') return `${txt('正在调用', 'Running')} ${liveStep.name}…`;
                  return `${liveStep.ok ? '✓' : '✗'} ${liveStep.name}`;
                })())) : null,
            errorMsg ? h('div', { className: 'agy-lab-status agy-lab-bot-error', role: 'alert' }, errorMsg) : null)),
        historyReferences,
        h('div', { className: 'agy-lab-bot-dock' },
          h('div', { className: 'agy-lab-bot-dock-inner' },
            h(Composer, composerProps,
              h('textarea', {
                ref: inputRef,
                rows: 1,
                className: 'pt-subws-input agy-lab-chat-editor',
                value: draft,
                disabled: sending,
                placeholder: txt('跟 AGY Bot 说要做什么…', 'Ask AGY Bot anything…'),
                'aria-label': txt('跟 AGY Bot 对话', 'Message AGY Bot'),
                'data-testid': 'agy-lab-bot-input',
                onChange: e => {
                  const next = e.target?.value ?? '';
                  setDraft(next);
                  onDraftChange?.(next);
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
                  }),
                  effortControl, usageIndicator),
                h('div', { className: 'pt-subws-composer-actions' },
                  messages.length > 0 && !sending && h(Uy, {
                    variant: 'ghost',
                    size: 'icon',
                    type: 'button',
                    tooltip: txt('清空对话', 'Clear conversation'),
                    'aria-label': txt('清空对话', 'Clear conversation'),
                    'data-testid': 'agy-lab-bot-clear',
                    onClick: onClear,
                  }, Icon('delete', 15)),
                  sending
                    ? h(Uy, {
                        variant: 'secondary',
                        size: 'icon',
                        type: 'button',
                        className: 'pt-subws-send-btn agy-lab-stop-btn',
                        tooltip: txt('停止生成', 'Stop generating'),
                        'aria-label': txt('停止生成', 'Stop generating'),
                        'data-testid': 'agy-lab-bot-stop',
                        onClick: onStop,
                      }, Icon('stop_circle', 15))
                    : sendButton(txt, draft, submit)))))),
        historyOverlay);
    }

    return ChatView;
  }
  ui.createNativeChat = createNativeChat;
})();
