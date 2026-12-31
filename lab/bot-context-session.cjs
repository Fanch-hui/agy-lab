'use strict';

// Shared session projection for read-only context preview and send-time request setup.
const { buildRequestContext } = require('./bot-context-request.cjs');
const { buildContextHintPrefix } = require('./bot-request-context.cjs');
const { buildTaskContext } = require('./bot-task-context.cjs');
const { SYSTEM_INSTRUCTION } = require('./bot-commands.cjs');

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

function composeModelInput({ clean, sanitizedHint, isolated = false }) {
  const hintPrefix = isolated ? '' : buildContextHintPrefix(sanitizedHint);
  return hintPrefix ? `${hintPrefix}\n${clean}` : clean;
}

function buildPreviewProjection({
  session, temporary = false, draft = '', connection = null, sanitizedHint = null,
  priorMessages = [], memoryService, taskLinks, scheduler, botTools, references = [],
}) {
  const clean = String(draft || '');
  const memoryEntries = memoryEntriesFor({ memoryService, session, temporary });
  const taskInfo = loadTaskInfo({ taskLinks, scheduler, session, temporary, clean });
  const modelInput = composeModelInput({ clean, sanitizedHint });
  const built = buildRequestContext({
    priorMessages,
    currentText: modelInput,
    memoryEntries,
    references,
    taskContext: temporary ? '' : taskInfo.text,
    connection,
    systemInstruction: SYSTEM_INSTRUCTION,
    temporary,
    toolDeclarations: temporary ? [] : (botTools?.getDeclarations?.('desktop') || []),
  });
  return {
    built, memoryEntries, taskInfo, modelInput,
    scope: {
      mode: session?.mode || 'normal', projectId: session?.projectId || null,
      projectName: session?.projectName || null,
    },
  };
}

module.exports = {
  connectionSignature, connectionChanged, memoryScopeFor, memoryEntriesFor, loadTaskInfo, composeModelInput, buildPreviewProjection,
};
