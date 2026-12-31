'use strict';

// Model/tool loop orchestration separated from the Bot engine state facade.
const { randomUUID } = require('node:crypto');
const { formatArgsSummary, sanitizeText } = require('./bot-history.cjs');
const { fitContents } = require('./bot-context.cjs');
const { createBudgetWire } = require('./bot-context-request.cjs');

function isAbortError(error, signal) {
  return Boolean(signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR');
}

function stoppedReply(text) {
  const partial = String(text || '').trim();
  return partial ? `${partial}\n\n（已停止生成）` : '（已停止生成）';
}

function contextTooLarge(estimate, budget, stage = 'round') {
  const error = new Error('本轮上下文超出模型可用输入上限，已阻止发送。请缩短当前问题或清理较早历史后重试。');
  error.code = 'BOT_CONTEXT_TOO_LARGE';
  error.details = { estimate, availableInput: budget, stage };
  return error;
}

function createBotGeneration({ botTools, generateFn, toolResultStore } = {}) {
  async function runToolRounds({
    connection, clean, ctx, signal, onDelta, hint, cache,
    maxToolRounds, updateRequest, emitChat, recordUsage, validateBeforeRound, contextPlan,
  }) {
    const declarations = contextPlan.toolDeclarations;
    const systemText = contextPlan.systemText;
    const generationConfig = contextPlan.generationConfig;
    const allowedTools = new Set(declarations.map(item => item.name));
    const budget = contextPlan.budget;
    const fixedTokens = contextPlan.fixedTokens;
    if (budget <= 0) {
      throw contextTooLarge(contextPlan.stats?.totalEstimate || 0, budget, 'preflight');
    }
    let contents = JSON.parse(JSON.stringify(contextPlan.contents || []));
    const toolTrace = [];

    for (let round = 0; round < maxToolRounds; round++) {
      if (signal?.aborted) return { reply: stoppedReply(''), toolTrace, aborted: true };
      if (round > 0) {
        await validateBeforeRound?.();
        if (signal?.aborted) return { reply: stoppedReply(''), toolTrace, aborted: true };
      }
      const fitted = fitContents(contents, budget, { fixedTokens });
      contents = fitted.contents;
      if (fitted.overBudget) throw contextTooLarge(fitted.estimate, budget, 'round');
      let textOut = '';
      const fnCalls = [];
      if (round > 0 && ctx.scope === 'desktop') {
        updateRequest?.({ partial: '', liveStep: null, status: 'connecting' });
        emitChat?.(ctx, { type: 'stream_reset', round });
      }
      const request = {
        systemInstruction: { parts: [{ text: systemText }] },
        contents,
        ...(declarations.length ? { tools: [{ functionDeclarations: declarations }] } : {}),
        ...(generationConfig ? { generationConfig } : {}),
      };
      const wire = createBudgetWire({ budget });
      let posts = 0;
      const attemptStarted = new Map();
      const recordSafe = row => {
        try { recordUsage?.(row); } catch (error) { console.warn('[agy-lab] Bot usage:', error?.message || error); }
      };
      try {
        await generateFn({
          connection, request, signal, wire,
          ...(cache ? { cache } : {}),
          onPost: () => {
            posts += 1;
            attemptStarted.set(posts, Date.now());
            recordSafe({
              event: 'post', requestId: ctx.requestId, purpose: 'main', round, attempt: posts,
              modelHash: ctx.modelHash,
            });
          },
          onUsage: (counts, cacheWrite) => {
            const attempt = Math.max(1, posts || 1);
            const startedAt = attemptStarted.get(attempt);
            recordSafe({
              event: 'usage', requestId: ctx.requestId, purpose: 'main', round, attempt,
              modelHash: ctx.modelHash,
              inputTokens: counts?.promptTokenCount,
              outputTokens: counts?.outputTokenCount ?? counts?.candidatesTokenCount,
              cachedTokens: counts?.cachedContentTokenCount,
              cacheWriteTokens: cacheWrite ?? counts?.cacheWriteTokens,
              thoughtsTokens: counts?.thoughtsTokenCount,
              durationMs: startedAt ? Date.now() - startedAt : undefined,
              estimated: false,
            });
          },
          onChunk: chunk => {
            if (signal?.aborted) return;
            for (const candidate of (chunk?.candidates || [])) {
              for (const part of (candidate?.content?.parts || [])) {
                if (part?.text && !part.thought) {
                  textOut += part.text;
                  if (typeof onDelta === 'function') { try { onDelta(part.text); } catch { /* ignore */ } }
                } else if (part?.functionCall?.name) {
                  fnCalls.push({
                    ...(part.functionCall.id ? { id: part.functionCall.id } : {}),
                    name: part.functionCall.name,
                    args: part.functionCall.args || {},
                    ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
                  });
                }
              }
            }
          },
        });
      } catch (error) {
        if (isAbortError(error, signal)) return { reply: stoppedReply(textOut), toolTrace, aborted: true };
        throw error;
      }
      if (signal?.aborted) return { reply: stoppedReply(textOut), toolTrace, aborted: true };
      if (!fnCalls.length) return { reply: textOut.trim() || '（模型未返回文本内容）', toolTrace };
      if (ctx.temporary) {
        return { reply: textOut.trim() || '临时对话不执行工具调用；如需派发任务请切回普通对话。', toolTrace };
      }
      const modelParts = [];
      if (textOut.trim()) modelParts.push({ text: textOut });
      for (const call of fnCalls) {
        modelParts.push({
          functionCall: { ...(call.id ? { id: call.id } : {}), name: call.name, args: call.args },
          ...(call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {}),
        });
      }
      contents.push({ role: 'model', parts: modelParts });
      const resultParts = [];
      for (const call of fnCalls) {
        if (signal?.aborted) return { reply: stoppedReply(textOut), toolTrace, aborted: true };
        await validateBeforeRound?.();
        if (signal?.aborted) return { reply: stoppedReply(textOut), toolTrace, aborted: true };
        if (call.name === 'dispatch_task' && hint) {
          if (hint.projectId) {
            call.args.projectId = hint.projectId;
            if (hint.workspacePath) call.args.workspacePath = hint.workspacePath;
            else delete call.args.workspacePath;
          }
          if (hint.targetCloneId) call.args.cloneId = hint.targetCloneId;
          if (hint.useWorktree) call.args.useWorktree = true;
          if (hint.check) call.args.check = hint.check;
          if (hint.autoHandoff !== undefined) call.args.autoHandoff = hint.autoHandoff === true;
          if (hint.dependsOn?.length) call.args.dependsOn = [...new Set([...hint.dependsOn, ...(call.args.dependsOn || [])])];
        }
        const toolCallId = ++ctx.toolSeq;
        const argsSummary = formatArgsSummary(call.args);
        updateRequest?.({ status: 'tools', liveStep: { kind: 'tool_call', name: call.name, toolCallId } });
        emitChat?.(ctx, { type: 'tool_call', name: call.name, toolCallId, ...(argsSummary ? { argsSummary } : {}) });
        let result;
        let ok = true;
        let dispatchOperationId = null;
        try {
          if (!allowedTools.has(call.name)) {
            throw new Error(`该工具在当前请求中未声明或不可用：${call.name}`);
          }
          if (call.name === 'dispatch_task' && ctx.tasks) {
            if (ctx.dispatchBlockReason) throw new Error(ctx.dispatchBlockReason);
            dispatchOperationId = `op-${randomUUID()}`;
            ctx.tasks.beginDispatch({
              operationId: dispatchOperationId,
              sessionId: ctx.sessionId, generation: Number(ctx.generation || 0),
              requestId: ctx.requestId, toolSeq: toolCallId,
              sourceMessageId: ctx.sourceMessageId || null,
              projectId: call.args.projectId || null,
              targetCloneId: call.args.cloneId || null,
              sourceText: ctx.sourceText || '',
            });
          }
          if (call.name === 'read_tool_result') {
            result = toolResultStore.read(call.args, { ownerKey: ctx.ownerKey, requestId: ctx.requestId });
          } else {
            result = await botTools.execute(call.name, call.args, {
              scope: ctx.scope,
              ...(dispatchOperationId ? { operationId: dispatchOperationId } : {}),
            });
          }
          if (dispatchOperationId) {
            try { ctx.tasks.finishDispatch({ operationId: dispatchOperationId, result }); }
            catch (error) { console.warn('[agy-lab] Bot task link update:', error?.message || error); }
          }
        } catch (error) {
          ok = false;
          result = { ok: false, error: error.message };
          if (dispatchOperationId) {
            try {
              const verified = ctx.tasks.reconcileOne?.(dispatchOperationId) || null;
              if (verified) ctx.tasks.finishDispatch({ operationId: dispatchOperationId, result: verified, error });
              else ctx.tasks.markUncertain?.({ operationId: dispatchOperationId, reason: error?.message || '派发结果待确认' });
            } catch (linkError) {
              console.warn('[agy-lab] Bot task link recovery:', linkError?.message || linkError);
            }
          }
        }
        if (result?.ok === false) ok = false;
        const okSummary = ok
          ? (result?.message || result?.testResult || (result?.count != null ? `${result.count} 项` : 'ok'))
          : (result?.error || '执行失败');
        const safeSummary = ok ? sanitizeText(okSummary, 160) : sanitizeText(result?.error || okSummary || '执行失败', 160);
        toolTrace.push({
          name: call.name, ok, args: call.args, summary: okSummary,
          ...(result?.cloneId ? { cloneId: result.cloneId } : {}),
          ...(result?.conversationId ? { conversationId: result.conversationId } : {}),
        });
        updateRequest?.({ status: signal?.aborted ? 'stopping' : 'streaming', liveStep: { kind: 'tool_result', name: call.name, ok, toolCallId } });
        emitChat?.(ctx, { type: 'tool_result', name: call.name, toolCallId, ok, ...(safeSummary ? { summary: safeSummary } : {}) });
        const captured = call.name === 'read_tool_result'
          ? { result }
          : toolResultStore.capture(result, { ownerKey: ctx.ownerKey, requestId: ctx.requestId });
        resultParts.push({
          functionResponse: { ...(call.id ? { id: call.id } : {}), name: call.name, response: captured.result },
        });
      }
      if (signal?.aborted) return { reply: stoppedReply(textOut), toolTrace, aborted: true };
      contents.push({ role: 'user', parts: resultParts });
    }
    return { reply: '已达到最大工具调用轮次上限，请缩小范围或继续追问。', toolTrace };
  }

  return { runToolRounds };
}

module.exports = { createBotGeneration, isAbortError, stoppedReply };
