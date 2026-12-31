'use strict';

// Adapter between the isolated AGY Bot controller and the native 2.43.1 conversation page.
(() => {
  const ui = globalThis.__agyLabUi;
  if (!ui) return;

  const CAPABILITY_VERSION = '2.43.1-bot-2';
  const ICON_PREFIX = 'data:image/svg+xml;base64,';

  function nativeBotCapability() {
    const cap = globalThis.__agyLabBotConversation;
    if (!cap || cap.version !== CAPABILITY_VERSION) return null;
    if (typeof cap.renderConversation !== 'function' || typeof cap.mountPortal !== 'function') return null;
    return cap;
  }

  function canUseNativeBotConversation() {
    return Boolean(nativeBotCapability() && globalThis.React?.createElement);
  }

  function connectionSource(conn, txt) {
    if (conn?.authType === 'siwc') return txt('ChatGPT 订阅', 'ChatGPT subscription');
    try {
      return new URL(String(conn?.baseUrl || '')).host || '';
    } catch {
      return '';
    }
  }

  function safeIconDetails(details) {
    const uri = typeof details?.uri === 'string' && details.uri.startsWith(ICON_PREFIX) ? details.uri : '';
    const darkUri = typeof details?.darkUri === 'string' && details.darkUri.startsWith(ICON_PREFIX) ? details.darkUri : '';
    if (!uri && !darkUri) return undefined;
    return { ...(uri ? { uri } : {}), ...(darkUri ? { darkUri } : {}) };
  }

  function buildBotModelPicker(snapshot, txt) {
    const commandLabel = txt('仅命令模式', 'Commands only');
    const unavailableLabel = txt('连接不可用，请重新选择', 'Connection unavailable — choose again');
    const connections = Array.isArray(snapshot?.connections) ? snapshot.connections : [];

    const prepared = connections.map((conn, index) => {
      const base = String(conn?.name || conn?.model || conn?.id || 'Bot').trim() || 'Bot';
      return { conn, index, base, label: base };
    });
    const baseCounts = new Map();
    for (const item of prepared) baseCounts.set(item.base, (baseCounts.get(item.base) || 0) + 1);
    for (const item of prepared) {
      if ((baseCounts.get(item.base) || 0) < 2) continue;
      const source = connectionSource(item.conn, txt);
      item.label = `${item.base} · ${source || txt('本地连接', 'Local connection')}`;
    }
    const labelCounts = new Map();
    for (const item of prepared) labelCounts.set(item.label, (labelCounts.get(item.label) || 0) + 1);

    const usedLabels = new Set([commandLabel, unavailableLabel]);
    const sequenceByLabel = new Map();
    const commandOption = { label: commandLabel, value: 0, isCustom: true, modelId: 'agy-bot:command' };
    const options = [commandOption];
    const connectionByOption = new Map([[commandOption, '']]);
    let selected = commandOption;

    for (const item of prepared) {
      let label = item.label;
      if (usedLabels.has(label) || (labelCounts.get(item.label) || 0) > 1) {
        let sequence = (sequenceByLabel.get(item.label) || 0) + 1;
        let candidate = `${label} #${sequence}`;
        while (usedLabels.has(candidate)) candidate = `${label} #${++sequence}`;
        sequenceByLabel.set(item.label, sequence);
        label = candidate;
      }
      usedLabels.add(label);
      const iconDetails = safeIconDetails(item.conn?.iconDetails);
      const option = {
        label, value: 0, isCustom: true, modelId: `agy-bot:${item.index}`,
        ...(iconDetails ? { iconDetails } : {}),
      };
      options.push(option);
      connectionByOption.set(option, item.conn?.id ? String(item.conn.id) : null);
    }

    if (snapshot?.config?.connectionUnavailable) {
      selected = { label: unavailableLabel, value: 0, isCustom: true, modelId: 'agy-bot:unavailable' };
    } else if (snapshot?.config?.connectionId) {
      const match = options.find(option => connectionByOption.get(option) === snapshot.config.connectionId);
      selected = match || { label: unavailableLabel, value: 0, isCustom: true, modelId: 'agy-bot:unavailable' };
    }

    return {
      options,
      selected,
      connectionByOption,
      manageLabel: txt('管理模型连接…', 'Manage model connections…'),
    };
  }

  function createNativeBotConversation({ R, h, ToolTraceBlock }) {
    const cap = nativeBotCapability();
    if (!cap) return null;

    function NativeBotConversation({
      controller, snapshot, api, txt, onManageModels, usageIndicator = null, effortControl = null,
    }) {
      const [localError, setLocalError] = R.useState('');
      const activeSessionId = snapshot.activeSessionId || '';
      const controllerError = snapshot.errorMsg && (!snapshot.errorSessionId || snapshot.errorSessionId === activeSessionId)
        ? snapshot.errorMsg : '';
      const errorMsg = localError || controllerError;
      const connectionId = snapshot.config?.connectionId || '';
      const connectionUnavailable = Boolean(snapshot.config?.connectionUnavailable);
      const connections = snapshot.connections;
      const picker = R.useMemo(
        () => buildBotModelPicker({ connections, config: { connectionId, connectionUnavailable } }, txt),
        [connections, connectionId, connectionUnavailable, txt],
      );
      const onSelectModel = option => {
        if (snapshot.sending) return false;
        if (!picker.connectionByOption.has(option)) return false;
        const nextConnectionId = picker.connectionByOption.get(option);
        if (nextConnectionId === null) return false;
        if (!connectionUnavailable && nextConnectionId === connectionId) return true;
        setLocalError('');
        void controller.updateConfig({ connectionId: nextConnectionId }).then(res => {
          if (res && !res.ok) setLocalError(res.error || '');
        });
        return true;
      };

      const liveStep = snapshot.liveStep;
      const summaryStep = liveStep?.kind === 'summary' ? liveStep : null;
      const summaryLabel = summaryStep
        ? (typeof ui.botSummaryProgressLabel === 'function'
          ? ui.botSummaryProgressLabel(summaryStep, txt)
          : txt('正在整理较早对话…', 'Summarizing earlier context…'))
        : '';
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
        progress: summaryStep
          ? h('div', {
              className: 'agy-lab-bot-progress', 'data-testid': 'agy-lab-bot-progress',
              'data-kind': 'summary', 'data-status': summaryStep.status || '',
            }, h('span', {
              className: 'agy-lab-bot-step', 'data-tone': summaryStep.status === 'failed' ? 'error' : 'active',
            }, summaryLabel))
          : null,
        sending: Boolean(snapshot.sending),
        activeRequestId: snapshot.activeRequest?.requestId || '',
        errorMsg,
        draftText: controller.getDraft(activeSessionId),
        modelPicker: {
          effortControl, options: picker.options,
          selected: picker.selected,
          manageLabel: picker.manageLabel,
          onSelect: onSelectModel,
          onManage: () => onManageModels?.(),
        },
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
        contextUsageIndicator: usageIndicator ?? null,
      };
      return cap.renderConversation(labBot);
    }
    return NativeBotConversation;
  }

  Object.assign(ui, {
    nativeBotCapability, canUseNativeBotConversation, createNativeBotConversation, buildBotModelPicker,
  });
})();
