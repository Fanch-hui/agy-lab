'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBotTools } = require('../lab/bot-tools.cjs');
const { createBotEngine } = require('../lab/bot-engine.cjs');
const { createWorkspaceGuard } = require('../lab/workspace-guard.cjs');
const { createBotHistoryFacade } = require('../lab/bot-history-storage.cjs');
const { createBotTaskLinks } = require('../lab/bot-task-links.cjs');
const { buildTaskContext } = require('../lab/bot-task-context.cjs');

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bot-task-links-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeCloud(t) {
  const dir = tempDir(t);
  const snapshots = { a: {}, b: {} };
  const projects = new Map();
  const created = [];
  const client = {
    async language(id, method, args) {
      switch (method) {
        case 'GetAllCascadeTrajectories': return { trajectorySummaries: snapshots[id] || {} };
        case 'GetCascadeTrajectorySteps': return { steps: [] };
        case 'CreateProject': projects.set(args.project.id, args.project); return {};
        case 'ReadProject': return { project: projects.get(args.id) };
        case 'CancelCascadeInvocation': if (snapshots[id]?.[args.cascadeId]) snapshots[id][args.cascadeId].status = 'CASCADE_RUN_STATUS_IDLE'; return {};
        case 'WaitForConversationFullyIdle': return {};
        case 'SendUserCascadeMessage': snapshots[id][args.cascadeId].status = 'CASCADE_RUN_STATUS_RUNNING'; return {};
        default: throw new Error(method);
      }
    },
    async createConversation(id, opts) {
      created.push({ id, opts });
      const key = `conv-${created.length}`;
      snapshots[id][key] = { status: 'CASCADE_RUN_STATUS_RUNNING', stepCount: 1 };
      return { id: key };
    },
    async getConversation(id, key) {
      return { id: key, state: { runState: snapshots[id][key].status.replace('CASCADE_RUN_STATUS_', 'RUN_STATE_') } };
    },
    readTranscriptTail: () => [{ role: 'assistant', text: 'snapshot' }],
  };
  const cloneManager = {
    getCloneEndpoint: id => id,
    getMasterEndpoint: () => null,
    getState: async () => ({ clones: Object.keys(snapshots).map(id => ({ id, running: true, connected: true, leasedEmail: id })) }),
  };
  const googleQuota = {
    getSnapshot: async () => ({ accounts: Object.entries(snapshots).map(([email]) => ({
      email, groups: [{ buckets: [{ remainingFraction: email === 'a' ? 0.8 : 0.2 }] }],
    })) }),
  };
  const buildTools = () => createBotTools({
    masterDir: dir, conversationClient: client, cloneManager, googleQuota,
    workspaceGuard: createWorkspaceGuard(),
  });
  return { dir, created, client, buildTools, snapshots };
}

function makeEngine(t, env, { generateFn, connection = null } = {}) {
  const conn = connection || {
    id: 'c1', displayName: 'C1', model: 'm1', baseUrl: 'https://example.test/v1', apiKey: 'test',
    contextTokens: 128000, providerContextTokens: 128000, providerOutputTokens: 16000,
  };
  const tools = env.buildTools();
  const engine = createBotEngine({
    masterDir: env.dir, botTools: tools,
    listConnections: () => [conn],
    resolveConnection: async id => ({ ...conn, id }),
    generateFn: generateFn || (async ({ onChunk }) => {
      onChunk({ candidates: [{ content: { parts: [{ text: '回复' }] } }] });
    }),
  });
  t.after(() => engine.close());
  engine.setConfig({ connectionId: conn.id });
  return { engine, tools, conn };
}

async function authorize(engine, args) {
  const first = await engine.sendMessage(args);
  if (!first.needsAuthorization) return first;
  return engine.sendMessage({
    ...args, requestId: first.requestId, recipientChallenge: first.challenge, recipientChoice: 'session',
  });
}

test('scheduler keeps trusted operation IDs for dedupe, lookup, persistence, and does not trust model arguments', async t => {
  const env = makeCloud(t);
  const tools = env.buildTools();
  const q = tools.scheduler;
  const first = await q.submit({ prompt: 'build' }, { operationId: 'op-1' });
  const duplicate = await q.submit({ prompt: 'build' }, { operationId: 'op-1' });
  assert.equal(duplicate.jobId, first.jobId);
  assert.equal(env.created.length, 1);
  const dedupedPrompt = await q.submit({ prompt: 'build' }, { operationId: 'op-2' });
  assert.equal(dedupedPrompt.jobId, first.jobId);
  assert.equal(env.created.length, 1);
  assert.equal(q.findByOperation('op-1')?.jobId, first.jobId);
  assert.equal(q.findByOperation('op-2')?.jobId, first.jobId);
  assert.equal(q.findByOperation('fake')?.jobId, undefined);
  assert.equal(Object.hasOwn(q.list()[0], 'operationId'), false);
  assert.equal(Object.hasOwn(q.list()[0], 'operationIds'), false);

  const viaExecute = await tools.execute('dispatch_task',
    { cloneId: 'b', prompt: 'other', operationId: 'model-forged' },
    { scope: 'desktop', operationId: 'op-real' });
  assert.ok(viaExecute.jobId);
  assert.equal(q.findByOperation('op-real')?.jobId, viaExecute.jobId);
  assert.equal(q.findByOperation('model-forged')?.jobId, undefined, 'model-supplied operationId is ignored');

  const reloaded = env.buildTools().scheduler;
  assert.equal(reloaded.findByOperation('op-real')?.jobId, viaExecute.jobId);
  assert.equal(reloaded.findByOperation('op-2')?.jobId, first.jobId);
});

test('engine records trusted dispatch links immediately, keeps source quotes out of task_links, and drops ended tasks from later context', async t => {
  const env = makeCloud(t);
  let phase = 'dispatch';
  const requests = [];
  const secretTail = '工具参数尾部不应写入关联表-'.repeat(10);
  const { engine, tools, conn } = makeEngine(t, env, {
    generateFn: async ({ request, onChunk }) => {
      const last = request.contents.at(-1);
      if (last?.parts?.[0]?.functionResponse) {
        onChunk({ candidates: [{ content: { parts: [{ text: '已派发并继续' }] } }] });
        return;
      }
      requests.push(structuredClone(request.contents));
      if (phase === 'dispatch') {
        onChunk({ candidates: [{ content: { parts: [{ functionCall: {
          name: 'dispatch_task', args: { cloneId: 'a', prompt: `运行回归 ${secretTail}` },
        } }] } }] });
      } else {
        onChunk({ candidates: [{ content: { parts: [{ text: '普通回复' }] } }] });
      }
    },
  });
  const first = await engine.sendMessage({ text: '请运行回归，只测试不发布' });
  assert.match(first.reply, /已派发/);
  const jobs = tools.scheduler.list();
  assert.equal(jobs.length, 1);
  const state = engine.getState();
  assert.equal(state.taskLinks.length, 1);
  const link = state.taskLinks[0];
  assert.equal(link.state, 'confirmed');
  assert.equal(link.jobId, jobs[0].id);
  assert.equal(link.actualCloneId, 'a');
  assert.ok(link.sourceMessageId);
  assert.equal(link.operationId.startsWith('op-'), true);
  const db = createBotHistoryFacade({ masterDir: env.dir });
  const row = db.getCurrentStore().getDatabase().prepare('SELECT * FROM task_links WHERE operation_id = ?').get(link.operationId);
  assert.equal(JSON.stringify(row).includes(secretTail), false, 'tool arguments are not stored in task_links');
  assert.equal(JSON.stringify(row).includes('请运行回归'), false, 'source text is referenced by message ID, not copied into task_links');
  db.close();

  phase = 'reply';
  // Use a small window to prove the fixed task context is retained instead of being dropped with history.
  Object.assign(conn, { contextTokens: 8000, providerContextTokens: 8000, providerOutputTokens: 1024 });
  const second = await authorize(engine, { text: '继续检查' });
  assert.match(second.reply, /普通回复/);
  const contextText = JSON.stringify(requests.at(-1));
  assert.match(contextText, new RegExp(link.jobId));
  assert.match(contextText, /只测试不发布/);
  assert.match(contextText, /目标 a/);
  assert.match(contextText, /任务上下文/);

  // Cancel the job and verify the completed/ended task is not inherited into later requests.
  await tools.scheduler.act({ action: 'cancel', jobId: link.jobId });
  assert.equal(tools.scheduler.list()[0].status, 'cancelled');
  const afterCancel = await engine.sendMessage({ text: '普通新问题' });
  assert.match(afterCancel.reply, /普通回复/);
  const nextContext = JSON.stringify(requests.at(-1));
  assert.equal(nextContext.includes(link.jobId), false, 'ended task is not carried into new requests');
  assert.equal(nextContext.includes('[当前任务上下文'), false, 'ended task is not carried as active task context');
});

test('restart reconciles pending operations by scheduler operation ID, marks missing ones uncertain, and blocks silent re-dispatch on continuation', async t => {
  const env = makeCloud(t);
  const dir = env.dir;
  const facade = createBotHistoryFacade({ masterDir: dir });
  const sessionId = facade.getActiveSessionId();
  const user = facade.appendMessage({ role: 'user', text: '旧请求：只测试不发布', channel: 'desktop', sessionId });
  const links = createBotTaskLinks({ historyStore: facade });
  links.begin({
    operationId: 'op-recover', sessionId, generation: 0, requestId: 'rq-old', toolSeq: 1,
    sourceMessageId: user.messageId, projectId: null, targetCloneId: 'a',
  });
  links.begin({
    operationId: 'op-lost', sessionId, generation: 0, requestId: 'rq-lost', toolSeq: 1,
    sourceMessageId: user.messageId, projectId: null, targetCloneId: 'b',
  });
  facade.close();
  fs.writeFileSync(path.join(dir, 'bot-jobs.json'), JSON.stringify({ jobs: [{
    id: 'job-recovered', prompt: 'x', original: 'x', title: '已恢复任务', target: 'a', source: null,
    projectId: null, workspacePath: null, model: null, useWorktree: false, dependsOn: [],
    status: 'running', updated: Date.now(), cloneId: 'a', cloneName: '分身 A', conversationId: 'conv-existing',
    operationId: 'op-recover',
  }] }));

  const executed = [];
  const generated = [];
  const { engine, tools } = makeEngine(t, env, {
    generateFn: async ({ request, onChunk }) => {
      const last = request.contents.at(-1);
      if (last?.parts?.[0]?.functionResponse) {
        onChunk({ candidates: [{ content: { parts: [{ text: `工具结果：${last.parts[0].functionResponse.response.error || 'ok'}` }] } }] });
        return;
      }
      generated.push(structuredClone(request.contents));
      onChunk({ candidates: [{ content: { parts: [{ functionCall: {
        name: 'dispatch_task', args: { cloneId: 'b', prompt: '试图重新派发' },
      } }] } }] });
    },
  });
  const originalExecute = tools.execute.bind(tools);
  tools.execute = async (name, args, ctx) => {
    if (name === 'dispatch_task') executed.push(args);
    return originalExecute(name, args, ctx);
  };
  const before = engine.getState().taskLinks;
  const recovered = before.find(link => link.operationId === 'op-recover');
  const lost = before.find(link => link.operationId === 'op-lost');
  assert.equal(recovered.state, 'confirmed');
  assert.equal(recovered.jobId, 'job-recovered');
  assert.equal(lost.state, 'uncertain');
  assert.match(lost.reason, /未找到已创建/);
  assert.equal(tools.scheduler.list().length, 1, 'reconciliation does not dispatch or duplicate jobs');

  const result = await authorize(engine, { text: '继续刚才的回归' });
  assert.match(result.reply, /未核对|待确认|不会自动/);
  assert.equal(executed.length, 0, 'unresolved dispatch blocks silent re-dispatch before tool execution');
  assert.equal(tools.scheduler.list().length, 1);
  const requestText = JSON.stringify(generated[0]);
  assert.match(requestText, /job-recovered/);
  assert.match(requestText, /op-lost/);
  assert.match(requestText, /只测试不发布/);
  assert.match(requestText, /multiple|多个活动任务候选|多个/);
  assert.match(JSON.stringify(result.toolTrace), /未核对|不会静默/);
});

test('task context enforces project boundaries, ignores ended tasks, and reports multiple candidates or explicit references', () => {
  const source = { m1: '只测试不发布，不要创建 tag' };
  const links = {
    listForSession: () => [
      { operationId: 'op-1', state: 'confirmed', jobId: 'job-a', sessionId: 's1', sourceMessageId: 'm1', generation: 0, verifiedAt: '2026-01-01T00:00:00Z', projectId: 'p1', targetCloneId: 'clone-a' },
      { operationId: 'op-2', state: 'confirmed', jobId: 'job-b', sessionId: 's1', sourceMessageId: 'm1', generation: 0, verifiedAt: '2026-01-01T00:00:00Z', projectId: 'p1', targetCloneId: 'clone-b' },
    ],
    sourceText: (id) => source[id] || null,
  };
  const jobs = [
    { id: 'job-a', title: '回归 A', status: 'running', cloneId: 'clone-a', projectId: 'p1', updated: 1 },
    { id: 'job-b', title: '回归 B', status: 'queued', cloneId: 'clone-b', projectId: 'p1', updated: 2 },
  ];
  const multi = buildTaskContext({ taskLinks: links, jobs, session: { id: 's1', projectId: 'p1' }, clean: '继续' });
  assert.equal(multi.candidates.length, 2);
  assert.match(multi.text, /job-a/);
  assert.match(multi.text, /job-b/);
  assert.match(multi.text, /不要创建 tag/);
  assert.match(multi.text, /多个活动任务候选/);
  assert.match(multi.dispatchBlockReason, /多个活动任务候选/);

  const cross = buildTaskContext({
    taskLinks: links,
    jobs: [
      { id: 'job-a', title: '回归 A', status: 'running', cloneId: 'clone-a', projectId: 'p2', updated: 1 },
      { id: 'job-done', title: '已完成', status: 'completed', cloneId: 'clone-a', projectId: 'p1', updated: 2 },
      { id: 'job-other', title: '其他项目明确', status: 'running', cloneId: 'clone-c', projectId: 'p2', updated: 3 },
    ],
    session: { id: 's1', projectId: 'p1' },
    clean: '继续 job-other',
  });
  assert.equal(cross.candidates.length, 0, 'cross-project linked jobs and ended tasks are excluded');
  assert.equal(cross.text, '');

  const explicit = buildTaskContext({
    taskLinks: { listForSession: () => [], sourceText: () => null },
    jobs: [{ id: 'job-exp', title: '专项回归', status: 'queued', cloneId: 'clone-x', projectId: null, updated: 1 }],
    session: { id: 's2', projectId: null },
    clean: '请处理 job-exp',
  });
  assert.equal(explicit.candidates.length, 1);
  assert.match(explicit.text, /job-exp/);
  assert.match(explicit.text, /没有本对话的来源关联/);

  const unresolved = buildTaskContext({
    taskLinks: {
      listForSession: () => [{ operationId: 'op-wait', state: 'uncertain', sessionId: 's1', projectId: null, targetCloneId: 'clone-z', generation: 0, sourceMessageId: null }],
      sourceText: () => null,
    },
    jobs: [],
    session: { id: 's1', projectId: null },
    clean: '重试一下',
  });
  assert.equal(unresolved.unresolved.length, 1);
  assert.match(unresolved.dispatchBlockReason, /未核对的派发操作/);
  const newTask = buildTaskContext({
    taskLinks: {
      listForSession: () => [{ operationId: 'op-wait', state: 'uncertain', sessionId: 's1', projectId: null, targetCloneId: 'clone-z', generation: 0, sourceMessageId: null }],
      sourceText: () => null,
    },
    jobs: [],
    session: { id: 's1', projectId: null },
    clean: '这是全新的任务说明',
  });
  assert.equal(newTask.dispatchBlockReason, '', 'unrelated new task text is not treated as continuation of unresolved dispatch');
});
