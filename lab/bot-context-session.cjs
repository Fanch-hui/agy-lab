'use strict';

// Shared session projection for read-only context preview and send-time request setup.
const { buildRequestContext } = require('./bot-context-request.cjs');
const { buildContextHintPrefix } = require('./bot-request-context.cjs');
const { buildTaskContext } = require('./bot-task-context.cjs');
const { SYSTEM_INSTRUCTION } = require('./bot-commands.cjs');
const { recipientHashOf } = require('./bot-recipient-auth.cjs');

const CONNECTION_SIGNATURE_FIELDS = [
  'id', 'model', 'baseUrl', 'wireApi', 'authType', 'siwcAccountId',
  'contextTokens', 'providerContextTokens', 'providerOutputTokens',
  'providerInputTokens', 'inputTokenLimit', 'providerInputLimit',
];

function connectionSignature(connection) {
  if (!connection || typeof connection !== 'object') return '';
  return JSON.stringify(CONNECTION_SIGNATURE_FIELDS.map(key => connection[key] ?? null));
}

function connectionChanged(initial, latest) {
  return connectionSignature(initial) !== connectionSignature(latest);
}

function memoryScopeFor(session) {
  return {
    scopeKind: session?.mode === 'projectOnly' ? 'projectOnly' : (session?.projectId ? 'project' : 'global'),
    projectId: session?.projectId || null,
    includePersonal: session?.mode !== 'projectOnly',
  };
}

function memoryEntriesFor({ memoryService, session, temporary = false }) {
  if (temporary || !session || session.mode === 'temporary') return [];
  return memoryService.contextEntries(memoryScopeFor(session));
}

function loadTaskInfo({ taskLinks, scheduler, session, temporary = false, clean = '' }) {
  if (temporary || !session) {
    return { text: '', candidates: [], unresolved: [], dispatchBlockReason: '' };
  }
  return buildTaskContext({
    taskLinks, jobs: scheduler?.list?.() || [], session, clean: String(clean || ''),
  });
}

function composeModelInput({ clean, sanitizedHint, isolated = false, boundProjectId }) {
  const dynamic = boundProjectId && sanitizedHint ? { ...sanitizedHint, projectId: undefined } : sanitizedHint;
  const hintPrefix = isolated ? '' : buildContextHintPrefix(dynamic);
  return hintPrefix ? `${hintPrefix}\n${clean}` : clean;
}

function buildPreviewProjection({
  session, temporary = false, draft = '', connection = null, sanitizedHint = null,
  priorMessages = [], previewReplay, memoryService, taskLinks, scheduler, botTools, references = [], checkpoint = null,
}) {
  const clean = String(draft || '');
  const memoryEntries = memoryEntriesFor({ memoryService, session, temporary });
  const taskInfo = loadTaskInfo({ taskLinks, scheduler, session, temporary, clean });
  const modelInput = composeModelInput({ clean, sanitizedHint, boundProjectId: session?.projectId });
  const toolDeclarations = temporary ? [] : (botTools?.getDeclarations?.('desktop') || []);
  const built = buildRequestContext({
    priorMessages, replay: previewReplay?.(toolDeclarations),
    currentText: modelInput, boundProjectId: session?.projectId,
    memoryEntries,
    references,
    checkpoint,
    taskContext: temporary ? '' : taskInfo.text,
    connection,
    systemInstruction: SYSTEM_INSTRUCTION,
    temporary,
    toolDeclarations,
  });
  return {
    built, memoryEntries, taskInfo, modelInput,
    scope: {
      mode: session?.mode || 'normal', projectId: session?.projectId || null,
      projectName: session?.projectName || null,
    },
  };
}

function createSendValidator({
  signal = null,
  snapshot = {},
  services = {},
} = {}) {
  const {
    persistent = false, startMemoryRevision = 0, targetSessionId = '', startGeneration = 0,
    session = null, scope = '', key = '', normalizedReferenceIds = [], temporary = false,
    activeConnId = '', baselineSignature = '', recipientHash = '',
  } = snapshot;
  const {
    memoryService, historyStore, sessions, tempSessions, botTools, getIsolated, getReferenceState,
    listConnections, connectionState, resolveConnection,
  } = services;

  function stale(message, code = 'BOT_CONTEXT_STALE') {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function checkLocal(projectCode = 'BOT_CONTEXT_STALE') {
    if (persistent && memoryService.getRevision() !== startMemoryRevision) {
      throw stale('长期记忆已变更，本请求已停止发送，请重新提问。');
    }
    if (persistent) {
      const latest = historyStore.sessionInfo(targetSessionId);
      if (!latest || Number(latest.generation || 0) !== Number(startGeneration)) {
        throw stale('当前对话已变更或清空，本请求已停止。');
      }
      const projectId = latest.projectId || session?.projectId || null;
      if (projectId) {
        const projects = botTools?.listProjects?.()?.projects || [];
        if (!projects.some(project => project.id === projectId)) {
          throw stale('当前对话绑定的项目已不存在或不可用，本请求已停止。', projectCode);
        }
      }
      const referenceState = getReferenceState?.() || { version: '' };
      if (!getIsolated?.() && referenceState.version && scope === 'desktop') {
        try {
          const latestRefs = sessions.resolveReferences(normalizedReferenceIds, key, targetSessionId);
          if (latestRefs.version !== referenceState.version) {
            throw stale('引用来源已变更，本请求已停止；请重新选择引用后发送。');
          }
        } catch (error) {
          if (error?.code === 'BOT_CONTEXT_STALE') throw error;
          throw stale('引用来源已变更或不可用，本请求已停止；请重新选择引用后发送。');
        }
      }
    } else if (temporary && !tempSessions.has(targetSessionId)) {
      throw stale('临时对话已结束，本请求已停止。');
    }
  }

  function checkDirectory(currentList) {
    const hasDirectory = typeof listConnections === 'function';
    const list = Array.isArray(currentList)
      ? currentList
      : (hasDirectory ? (listConnections() || []) : []);
    const state = connectionState(list);
    const entry = list.find(item => item.id === activeConnId) || null;
    const directoryChanged = hasDirectory
      && (!entry || !baselineSignature || connectionSignature(entry) !== baselineSignature);
    if (state.id !== activeConnId || state.unavailable || directoryChanged) {
      throw stale('模型连接或能力已变更，本请求已停止；请重新选择后发送。', 'BOT_CONNECTION_CHANGED');
    }
  }

  async function validateBeforeRound() {
    if (signal?.aborted) return;
    checkLocal();
    checkDirectory(listConnections ? listConnections() : []);
    const latestResolved = await resolveConnection(activeConnId, signal);
    if (signal?.aborted) return;
    checkDirectory(listConnections ? listConnections() : []);
    checkLocal();
    const latestHash = recipientHashOf({ ...latestResolved, id: latestResolved?.id || activeConnId });
    if (latestHash !== recipientHash) {
      throw stale('模型账号已变更，本请求已停止；请重新确认接收方后发送。', 'BOT_RECIPIENT_CHANGED');
    }
  }

  return { checkLocal, checkDirectory, validateBeforeRound };
}

module.exports = {
  connectionSignature, connectionChanged, memoryScopeFor, memoryEntriesFor, loadTaskInfo,
  composeModelInput, buildPreviewProjection, createSendValidator,
};
