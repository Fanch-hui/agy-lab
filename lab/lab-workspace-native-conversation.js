'use strict';

// Adapter between the isolated AGY Bot controller and the native 2.43.1 conversation page.
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;

  function nativeBotCapability() {
    const cap = globalThis.__agyLabBotConversation;
    if (!cap || typeof cap.version !== 'string' || !cap.version.startsWith('2.43.1-bot-')) return null;
    if (typeof cap.renderConversation !== 'function' || typeof cap.mountPortal !== 'function') return null;
    return cap;
  }

  function canUseNativeBotConversation() {
    return Boolean(nativeBotCapability() && globalThis.React?.createElement);
  }

  function createNativeBotConversation({ R, h, Icon, NativeMenuSelect, ToolTraceBlock }) {
    const cap = nativeBotCapability();
    if (!cap) return null;

    function NativeBotConversation({
      controller, snapshot, api, txt, onOpenSettings,
    }) {
      const [localError, setLocalError] = R.useState('');
      const activeSessionId = snapshot.activeSessionId || '';
      const controllerError = snapshot.errorMsg && (!snapshot.errorSessionId || snapshot.errorSessionId === activeSessionId)
        ? snapshot.errorMsg : '';
      const errorMsg = localError || controllerError;
      const modelOptions = [
        { value: '', label: txt('仅命令模式', 'Commands only') },
        ...(snapshot.connections || []).map(conn => ({
          value: conn.id, label: conn.name || conn.model || conn.id,
        })),
        { value: '__agy_lab_bot_settings__', label: txt('管理模型连接…', 'Manage model connections…') },
      ];
      const unavailable = Boolean(snapshot.config?.connectionUnavailable);
      const modelSelector = h(NativeMenuSelect, {
        value: unavailable ? '__agy_lab_bot_unavailable__' : (snapshot.config?.connectionId || ''),
        options: modelOptions,
        placeholder: unavailable
          ? txt('连接不可用，请重新选择', 'Connection unavailable — choose again')
          : txt('仅命令模式', 'Commands only'),
        ariaLabel: txt('Bot 模型', 'Bot model'),
        title: unavailable
          ? txt('原连接已失效，请重新选择', 'Previous connection is unavailable; choose again')
          : txt('选择主控 Bot 使用的模型', 'Select model for Master Bot'),
        placement: 'top-start',
        testId: 'agy-lab-bot-native-model-menu',
        disabled: Boolean(snapshot.sending),
        onChange: value => {
          if (value === '__agy_lab_bot_settings__') {
            onOpenSettings?.();
            return;
          }
          setLocalError('');
          void controller.updateConfig({ connectionId: value || '' }).then(res => {
            if (res && !res.ok) setLocalError(res.error || '');
          });
        },
      });

      const labBot = {
        sessionKey: activeSessionId || 'default',
        activeSessionId,
        editorKey: `${activeSessionId}:${snapshot.restoreDraft?.nonce || 0}`,
        messages: snapshot.messages || [],
        pendingUserText: snapshot.pendingUserText || '',
        pendingEchoed: Boolean(snapshot.pendingEchoed),
        streamingText: snapshot.streamingText || '',
        liveStep: snapshot.liveStep || null,
        liveToolTrace: snapshot.liveToolTrace || [],
        sending: Boolean(snapshot.sending),
        activeRequestId: snapshot.activeRequest?.requestId || '',
        errorMsg,
        draftText: controller.getDraft(activeSessionId),
        modelSelector,
        onSend: text => {
          const res = controller.send(text, { sessionId: activeSessionId });
          if (res?.ok) setLocalError('');
          return res;
        },
        onStop: () => controller.stop(),
        onDraftChange: text => {
          controller.setDraft(activeSessionId, text);
          if (localError) setLocalError('');
        },
        onInputError: message => setLocalError(String(message || '')),
        renderToolTrace: trace => h(ToolTraceBlock, { trace, api, txt }),
      };
      return cap.renderConversation(labBot);
    }
    return NativeBotConversation;
  }

  Object.assign(ui, { nativeBotCapability, canUseNativeBotConversation, createNativeBotConversation });
})();
