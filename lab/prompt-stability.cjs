'use strict';

// Tool definitions keep their first-seen order across calls; the host still controls which
// tools can be called on each step. Instruction changes belong to the individual conversation.
const fs = require('node:fs');
const { isDeepStrictEqual } = require('node:util');
const { prepareInstructions } = require('./prompt-history.cjs');

const TOOL_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const TOOL_SEEN_WRITE_INTERVAL = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 100;

function sameToolSchema(left, right) {
  return isDeepStrictEqual(left.parameters, right.parameters)
    && isDeepStrictEqual(left.parametersJsonSchema, right.parametersJsonSchema);
}

function updateTools(catalog, declarations, now, persistSeen = false, { freezeDescription = false } = {}) {
  let changed = false;
  for (const declaration of declarations) {
    const entry = catalog.find(item => item.declaration.name === declaration.name);
    if (!entry) {
      catalog.push({ declaration, seenAt: now });
      changed = true;
      continue;
    }
    // Shared catalogues are reloaded on each call. Renew active tools before another
    // terminal expires them, even if their definition has not changed.
    if (persistSeen && now - entry.seenAt >= TOOL_SEEN_WRITE_INTERVAL) changed = true;
    if (!isDeepStrictEqual(entry.declaration, declaration)) {
      if (!freezeDescription || !sameToolSchema(entry.declaration, declaration)) {
        entry.declaration = declaration;
        changed = true;
      }
    }
    entry.seenAt = now;
  }
  const entries = catalog.filter(item => now - item.seenAt <= TOOL_TTL_MS);
  return { entries, changed: changed || entries.length !== catalog.length };
}

function resolveWarmCheckpointTools(warmTools, offered, allowedTools, calling, toolConfig) {
  if (!offered.length) {
    const { allowedFunctionNames: _ignored, ...rest } = calling || {};
    return {
      tools: warmTools,
      allowedTools: [],
      toolConfig: { ...toolConfig, functionCallingConfig: { ...rest, mode: 'NONE' } },
    };
  }
  if (calling?.mode === 'NONE') return { tools: warmTools, allowedTools: [], toolConfig };
  const warmNames = new Set(warmTools.map(tool => tool.name));
  const requested = calling?.allowedFunctionNames?.length
    ? allowedTools.filter(name => calling.allowedFunctionNames.includes(name))
    : allowedTools;
  const intersection = requested.filter(name => warmNames.has(name));
  if (!intersection.length) return;
  return { tools: warmTools, allowedTools: intersection, toolConfig };
}

class PromptStability {
  constructor(file, withLock) {
    this.file = file;
    this.withLock = withLock;
    this.catalogs = this.readCatalogs();
    this.sessions = new Map();
  }

  readCatalogs() {
    return this.file && fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {};
  }

  // Returns the stable tool list for a connection after merging the tools of this request.
  stableTools(connectionId, declarations, now = Date.now(), options) {
    const { entries, changed } = updateTools(this.catalogs[connectionId] || [], declarations, now, this.withLock, options);
    this.catalogs[connectionId] = entries;
    if (changed) this.save();
    return entries.map(item => item.declaration);
  }

  // Rewrites a Gemini-format request for OpenAI's cache and returns what the provider
  // request needs: the tool names AGY offered and the optional instruction updates.
  apply(connectionId, request, options = {}) {
    if (!this.withLock || options.sessionOnly) return this.applyRequest(connectionId, request, options);
    return this.withLock(this.file, () => {
      // Separate terminal processes share tool order, but each keeps its own live conversations.
      this.catalogs = this.readCatalogs();
      return this.applyRequest(connectionId, request, options);
    });
  }

  applyRequest(connectionId, request, {
    describeUnavailable = false, sessionOnly = false, sessionId = request.sessionId, requestType,
  } = {}) {
    const offered = (request.tools || []).flatMap(group => group.functionDeclarations || []);
    if ((request.tools || []).some(group => !Array.isArray(group.functionDeclarations))) return { request };
    const planTools = offered.some(tool => tool.name === 'enter_plan_mode' || tool.name === 'exit_plan_mode');
    if (sessionOnly && !sessionId) return { request };
    const calling = request.toolConfig?.functionCallingConfig;
    let allowedTools = offered.map(tool => tool.name);
    let toolConfig = request.toolConfig;
    if (describeUnavailable && calling?.allowedFunctionNames?.length) {
      allowedTools = allowedTools.filter(name => calling.allowedFunctionNames.includes(name));
      if (!allowedTools.length) return { request };
      // Lab enforces this intersection locally. Forwarding the list as well would filter
      // Chat's definitions a second time or send an unsupported allowed_tools to a gateway.
      const { allowedFunctionNames, ...rest } = calling;
      toolConfig = { ...toolConfig, functionCallingConfig: rest };
    }
    if (describeUnavailable && calling?.mode === 'NONE') allowedTools = [];
    // Isolate plan workflows, regular tool conversations, and tool-less auxiliary calls
    // even when they share a host session ID.
    const isCheckpoint = requestType === 'checkpoint';
    const lane = planTools ? 'plan' : offered.length ? 'tools' : 'plain';
    let session;
    let tools;
    if (isCheckpoint) {
      const warmSession = this.warmSessionFor(connectionId, sessionId, lane);
      const warmTools = warmSession
        ? (sessionOnly ? warmSession.tools : this.catalogs[connectionId])?.map(item => item.declaration)
        : undefined;
      const checkpointTools = warmTools?.length
        ? resolveWarmCheckpointTools(warmTools, offered, allowedTools, calling, toolConfig)
        : undefined;
      if (!checkpointTools) return { request };
      session = warmSession;
      ({ tools, allowedTools, toolConfig } = checkpointTools);
    } else {
      if (describeUnavailable && !offered.length) return { request };
      session = this.sessionFor(connectionId, sessionId, lane);
      if (sessionOnly) {
        // A subscription must not replay tool definitions from another conversation.
        // Keep them in the same bounded session state as the matching instructions.
        const freezeDescription = Boolean(session?.history);
        const { entries } = updateTools(session.tools || [], offered, Date.now(), false, { freezeDescription });
        session.tools = entries;
        tools = entries.map(item => item.declaration);
      } else {
        tools = this.stableTools(connectionId, offered, Date.now(), { freezeDescription: Boolean(session?.history) });
      }
    }
    const allowed = new Set(allowedTools);
    const unavailable = describeUnavailable ? tools.map(tool => tool.name).filter(name => !allowed.has(name)) : [];
    const stable = prepareInstructions(session, request, {
      planTools, unavailable, normalizeToolJson: sessionOnly, isCheckpoint,
    });
    return {
      request: {
        ...request, systemInstruction: stable.systemInstruction, toolConfig,
        tools: tools.length ? [{ functionDeclarations: tools }] : undefined,
      },
      allowedTools, historyUpdates: stable.historyUpdates,
      offered: describeUnavailable && (planTools || unavailable.length) ? allowed : undefined,
      diagnostics: stable.diagnostics,
    };
  }

  warmSessionFor(connectionId, sessionId, preferredLane) {
    if (!sessionId) return;
    const keys = new Set([preferredLane, 'plan', 'tools'].map(lane => JSON.stringify([connectionId, sessionId, lane])));
    let latest;
    for (const [key, session] of this.sessions) {
      if (keys.has(key) && session?.history) latest = session;
    }
    return latest;
  }

  sessionFor(connectionId, sessionId, lane) {
    if (!sessionId) return;
    const key = JSON.stringify([connectionId, sessionId, lane]);
    const session = this.sessions.get(key) || {};
    this.sessions.delete(key);
    this.sessions.set(key, session);
    if (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value);
    return session;
  }

  save() {
    if (!this.file) return;
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(this.catalogs) + '\n', { mode: 0o600 });
      fs.renameSync(temporary, this.file);
    } catch (error) {
      // The catalogue only improves caching; a failed write must not interrupt the request.
      console.error('无法保存外部模型工具目录：', error.message);
    }
  }
}

module.exports = { PromptStability };
