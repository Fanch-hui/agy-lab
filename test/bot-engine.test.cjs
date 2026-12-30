'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBotTools, REMOTE_ALLOWED_TOOLS } = require('../lab/bot-tools.cjs');
const { createBotEngine } = require('../lab/bot-engine.cjs');
const { createWorkspaceGuard } = require('../lab/workspace-guard.cjs');

function makeFakeCloud(t, { quota = { google: [], chatgpt: [] } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bot-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const created = [];
  const clones = [
    { id: 'clone-1', name: '分身 1', running: true, connected: true, leasedEmail: 'low@example.test', preferredGoogleEmail: 'low@example.test' },
    { id: 'clone-2', name: '分身 2', running: true, connected: true, leasedEmail: 'high@example.test', preferredGoogleEmail: 'high@example.test' },
  ];
  const endpoints = {
    'clone-1': { origin: 'http://127.0.0.1', port: 41001, csrfToken: 't1' },
    'clone-2': { origin: 'http://127.0.0.1', port: 41002, csrfToken: 't2' },
  };
  const tasksState = new Map();
  const cloneManager = {
    async getState() { return { supported: true, clones: clones.map(c => ({ ...c })), accounts: [] }; },
    getCloneEndpoint: id => endpoints[id] || null,
    getMasterEndpoint: () => ({ origin: 'http://127.0.0.1', port: 41000, csrfToken: 'tm' }),
    launchClone: async (id, opts) => ({ cloneId: id, ...opts }),
    stopClone: async id => ({ stopped: true, cloneId: id }),
    switchCloneAccount: async (id, email) => ({ id, preferredGoogleEmail: email }),
    syncHistory: async () => ({ committed: ['conv_1'], updated: ['conv_1'], removed: [] }),
    setMasterRunningIdsProvider() {},
  };
  const projects = new Map();
  const conversationClient = {
    async language(ep, method, data) {
      if (method === 'GetAllCascadeTrajectories') {
        const items = tasksState.get(ep.port) || [];
        return { trajectorySummaries: Object.fromEntries(items.map(c => [c.id, {
          status: c.state.runState.replace('RUN_STATE_', 'CASCADE_RUN_STATUS_'),
        }])) };
      }
      if (method === 'CreateProject') { projects.set(data.project.id, data.project); return {}; }
      if (method === 'ReadProject') return { project: projects.get(data.id) || { id: data.id, path: dir } };
      throw new Error(method);
    },
    async createConversation(endpoint, opts) {
      created.push({ endpoint, opts });
      return { id: `conv-${created.length}-0000`, annotations: { title: opts.title } };
    },
    async listConversations(endpoint) {
      const port = endpoint.port;
      const list = tasksState.get(port) || [];
      return { conversations: list };
    },
    async getConversation(endpoint, id) {
      return { id, annotations: { title: 'Task' }, state: { summary: 'Working on tests', runState: 'RUN_STATE_IDLE' } };
    },
    readTranscriptTail: () => [{ role: 'user', text: 'Please fix tests' }, { role: 'assistant', text: 'Fixed 2 of 3' }],
  };
  const googleQuota = {
    getSnapshot: async () => ({
      accounts: [
        { email: 'low@example.test', leasedBy: { cloneId: 'clone-1', label: '分身 1' }, groups: [{ displayName: 'Gemini', buckets: [{ remainingFraction: 0.2, effectiveFraction: 0.2 }] }] },
        { email: 'high@example.test', leasedBy: { cloneId: 'clone-2', label: '分身 2' }, groups: [{ displayName: 'Gemini', buckets: [{ remainingFraction: 0.9, effectiveFraction: 0.9 }] }] },
      ],
    }),
  };
  return { dir, clones, endpoints, created, tasksState, cloneManager, conversationClient, googleQuota, quota };
}

test('dispatch_task auto-selects highest-quota idle clone, enforces workspace conflict and supports handoff', async t => {
  const env = makeFakeCloud(t);
  const guard = createWorkspaceGuard();
  const tools = createBotTools({
    masterDir: env.dir,
    cloneManager: env.cloneManager,
    googleQuota: env.googleQuota,
    conversationClient: env.conversationClient,
    workspaceGuard: guard,
  });

  // Mark clone-1 as busy while clone-2 is idle.
  env.tasksState.set(41001, [{ id: 'conv-busy-1', state: { runState: 'RUN_STATE_RUNNING' } }]);
  env.tasksState.set(41002, []);

  const dispatched = await tools.execute('dispatch_task', { cloneId: 'auto', prompt: 'Run all tests' });
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.cloneId, 'clone-2');
  assert.equal(env.created.length, 1);

  // Workspace conflict blocks without useWorktree, succeeds with useWorktree.
  const ws = path.join(env.dir, 'repo');
  fs.mkdirSync(ws);
  env.tasksState.clear();
  guard.registerTask({ holderId: 'clone-2', label: '分身 2', conversationId: dispatched.conversationId, workspacePath: ws });
  const blocked = await tools.execute('dispatch_task', { cloneId: 'clone-1', prompt: 'Edit', workspacePath: ws });
  assert.equal(blocked.queued, true);
  assert.match(blocked.reason, /目录/);
  assert.equal(env.created.length, 1);
  await tools.scheduler.act({ jobId: blocked.jobId, action: 'cancel' });

  let wtCalled = 0;
  const toolsWithWt = createBotTools({
    masterDir: env.dir,
    cloneManager: env.cloneManager,
    googleQuota: env.googleQuota,
    conversationClient: env.conversationClient,
    workspaceGuard: {
      ...guard,
      createWorktree: async ({ branchName, worktreeRoot }) => {
        wtCalled++;
        fs.mkdirSync(path.join(worktreeRoot, branchName), { recursive: true });
        return { worktreePath: path.join(worktreeRoot, branchName), branchName };
      },
    },
  });
  const isolated = await toolsWithWt.execute('dispatch_task', { cloneId: 'clone-1', prompt: 'Edit', workspacePath: ws, useWorktree: true });
  assert.equal(isolated.ok, true);
  assert.equal(wtCalled, 1);
  assert.ok(isolated.worktreePath);
  assert.ok(env.created.at(-1).opts.projectId);

  // Handoff reads transcript and dispatches to target clone.
  const handoff = await tools.execute('handoff_task', {
    fromCloneId: 'clone-2',
    conversationId: 'conv-1234',
    toCloneId: 'clone-1',
    note: 'Quota low',
  });
  assert.equal(handoff.ok, true);
  assert.equal(handoff.toCloneId, 'clone-1');
  assert.match(env.created.at(-1).opts.prompt[0].text, /Fixed 2 of 3/);

  // Remote scope blocks admin/mutating tools that are not allowlisted.
  assert.equal(REMOTE_ALLOWED_TOOLS.has('switch_clone_account'), false);
  await assert.rejects(
    () => tools.execute('switch_clone_account', { cloneId: 'clone-1', googleEmail: 'high@example.test' }, { scope: 'remote' }),
    /不允许/,
  );
  await assert.rejects(
    () => tools.execute('focus_clone', { cloneId: 'clone-1' }, { scope: 'remote' }),
    /不允许/,
  );
});

test('bot engine handles slash commands without LLM and runs multi-turn tool loop with configured connection', async t => {
  const env = makeFakeCloud(t);
  const tools = createBotTools({
    masterDir: env.dir,
    cloneManager: env.cloneManager,
    googleQuota: env.googleQuota,
    conversationClient: env.conversationClient,
    workspaceGuard: createWorkspaceGuard(),
  });
  const engine = createBotEngine({
    masterDir: env.dir,
    botTools: tools,
    listConnections: () => [{ id: 'mock-conn', displayName: 'Mock Model', model: 'mock-1' }],
    resolveConnection: async id => ({ id, model: 'mock-1', baseUrl: 'https://example.test', apiKey: 'test' }),
    generateFn: async ({ request, onChunk }) => {
      const last = request.contents.at(-1);
      if (last.role === 'user' && last.parts[0].functionResponse) {
        onChunk({ candidates: [{ content: { parts: [{ text: `已完成派发：${last.parts[0].functionResponse.response.cloneId}` }] } }] });
      } else {
        onChunk({
          candidates: [{
            content: {
              parts: [{ functionCall: { name: 'dispatch_task', args: { cloneId: 'auto', prompt: 'Check build' } } }],
            },
          }],
        });
      }
    },
  });

  // Slash commands work without configuring a model connection.
  const help = await engine.sendMessage({ text: '/help' });
  assert.match(help.reply, /\/clones/);
  const clones = await engine.sendMessage({ text: '/clones' });
  assert.match(clones.reply, /分身 1/);
  const quota = await engine.sendMessage({ text: '/quota' });
  assert.match(quota.reply, /90%/);
  const sync = await engine.sendMessage({ text: '/sync' });
  assert.match(sync.reply, /归档 1/);

  // Configure connection and exercise multi-turn tool loop.
  engine.setConfig({ connectionId: 'mock-conn' });
  const res = await engine.sendMessage({ text: '帮我派一个构建检查任务' });
  assert.match(res.reply, /已完成派发：clone-2/);
  assert.equal(res.toolTrace.length, 1);
  assert.equal(res.toolTrace[0].name, 'dispatch_task');
});

test('proactive monitor emits task_ended and deduplicated quota_alert events', async t => {
  const env = makeFakeCloud(t);
  const tools = createBotTools({
    masterDir: env.dir,
    cloneManager: env.cloneManager,
    googleQuota: env.googleQuota,
    conversationClient: env.conversationClient,
    workspaceGuard: createWorkspaceGuard(),
  });
  const engine = createBotEngine({ masterDir: env.dir, botTools: tools });
  const seen = [];
  engine.onEvent(ev => seen.push(ev));

  env.tasksState.set(41002, [{ id: 'conv-mon-1', annotations: { title: 'Build' }, state: { runState: 'RUN_STATE_RUNNING' } }]);
  await engine.pollEvents();
  env.tasksState.set(41002, [{ id: 'conv-mon-1', annotations: { title: 'Build' }, state: { runState: 'RUN_STATE_IDLE' } }]);
  // Low quota account leased by clone-1 should also trigger an alert.
  env.googleQuota.getSnapshot = async () => ({
    accounts: [{ email: 'low@example.test', leasedBy: { cloneId: 'clone-1', label: '分身 1' }, groups: [{ displayName: 'Gemini', buckets: [{ effectiveFraction: 0.05 }] }] }],
  });
  const emitted = await engine.pollEvents();
  assert.ok(emitted.some(e => e.type === 'task_ended' && e.conversationId === 'conv-mon-1'));
  assert.ok(emitted.some(e => e.type === 'quota_alert' && e.remainingPercent === 5));

  // Second poll inside cooldown must not emit a duplicate quota_alert.
  const second = await engine.pollEvents();
  assert.equal(second.filter(e => e.type === 'quota_alert').length, 0);
});

test('bot engine preserves multi-turn context across consecutive messages', async t => {
  const env = makeFakeCloud(t);
  const tools = createBotTools({
    masterDir: env.dir,
    cloneManager: env.cloneManager,
    googleQuota: env.googleQuota,
    conversationClient: env.conversationClient,
    workspaceGuard: createWorkspaceGuard(),
  });
  const seenRequests = [];
  let turn = 0;
  const engine = createBotEngine({
    masterDir: env.dir,
    botTools: tools,
    listConnections: () => [{ id: 'mock-conn', displayName: 'Mock Model', model: 'mock-1' }],
    resolveConnection: async id => ({ id, model: 'mock-1', baseUrl: 'https://example.test', apiKey: 'test' }),
    generateFn: async ({ request, onChunk }) => {
      seenRequests.push(structuredClone(request.contents));
      turn++;
      onChunk({ candidates: [{ content: { parts: [{ text: `reply-${turn}` }] } }] });
    },
  });
  engine.setConfig({ connectionId: 'mock-conn' });

  const r1 = await engine.sendMessage({ text: 'first question' });
  assert.equal(r1.reply, 'reply-1');
  const r2 = await engine.sendMessage({ text: 'follow up question' });
  assert.equal(r2.reply, 'reply-2');
  assert.deepEqual(seenRequests[1].map(item => item.role), ['user', 'model', 'user']);
  assert.equal(seenRequests[1][0].parts[0].text, 'first question');
  assert.equal(seenRequests[1][1].parts[0].text, 'reply-1');
  assert.equal(seenRequests[1][2].parts[0].text, 'follow up question');
});

test('bot tools support focus_clone delegation and list_projects in desktop and remote scopes', async t => {
  const env = makeFakeCloud(t);
  const focused = [];
  const tools = createBotTools({
    masterDir: env.dir,
    cloneManager: env.cloneManager,
    googleQuota: env.googleQuota,
    conversationClient: env.conversationClient,
    workspaceGuard: createWorkspaceGuard(),
    focusClone: cloneId => { focused.push(cloneId); return { ok: true, cloneId }; },
  });

  const focusRes = await tools.execute('focus_clone', { cloneId: 'clone-1' });
  assert.equal(focusRes.ok, true);
  assert.deepEqual(focused, ['clone-1']);

  const projDir = path.join(env.dir, 'gemini', 'config', 'projects');
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'proj-b.json'), JSON.stringify({ id: 'proj-b', name: 'Beta', path: '/work/beta' }));
  fs.writeFileSync(path.join(projDir, 'proj-a.json'), JSON.stringify({ id: 'proj-a', displayName: 'Alpha', rootPath: '/work/alpha' }));
  fs.writeFileSync(path.join(projDir, 'broken.json'), '{invalid');

  const desktopProjects = await tools.execute('list_projects', {}, { scope: 'desktop' });
  const remoteProjects = await tools.execute('list_projects', {}, { scope: 'remote' });
  assert.deepEqual(desktopProjects.projects, [
    { id: 'proj-a', name: 'Alpha', path: '/work/alpha' },
    { id: 'proj-b', name: 'Beta', path: '/work/beta' },
  ]);
  assert.deepEqual(remoteProjects.projects, desktopProjects.projects);

  // Slash commands /projects, /dispatch, /handoff work without LLM.
  const engine = createBotEngine({ masterDir: env.dir, botTools: tools });
  const projRes = await engine.sendMessage({ text: '/projects' });
  assert.match(projRes.reply, /Alpha \(proj-a\)/);
  const dispRes = await engine.sendMessage({ text: '/dispatch auto Run smoke test' });
  assert.match(dispRes.reply, /已派发到/);
  const handoffRes = await engine.sendMessage({ text: '/handoff clone-1 conv-1234 clone-2 quota low' });
  assert.match(handoffRes.reply, /接力已排队/);
});

test('bot engine injects dispatch contextHint and persists compact toolTrace on assistant messages', async t => {
  const env = makeFakeCloud(t);
  const tools = createBotTools({
    masterDir: env.dir,
    cloneManager: env.cloneManager,
    googleQuota: env.googleQuota,
    conversationClient: env.conversationClient,
    workspaceGuard: createWorkspaceGuard(),
  });
  const capturedInputs = [];
  const engine = createBotEngine({
    masterDir: env.dir,
    botTools: tools,
    listConnections: () => [{ id: 'mock-conn', displayName: 'Mock Model', model: 'mock-1' }],
    resolveConnection: async id => ({ id, model: 'mock-1', baseUrl: 'https://example.test', apiKey: 'test' }),
    generateFn: async ({ request, onChunk }) => {
      const last = request.contents.at(-1);
      if (last.role === 'user' && last.parts[0].functionResponse) {
        onChunk({ candidates: [{ content: { parts: [{ text: '已完成派发' }] } }] });
        return;
      }
      capturedInputs.push(last.parts[0].text);
      onChunk({
        candidates: [{
          content: {
            parts: [{ functionCall: { name: 'dispatch_task', args: { cloneId: 'clone-2', prompt: 'Build check' } } }],
          },
        }],
      });
    },
  });
  engine.setConfig({ connectionId: 'mock-conn' });
  await engine.sendMessage({
    text: '帮我派发构建检查',
    contextHint: { targetCloneId: 'clone-2', projectId: 'proj-a', useWorktree: false },
  });
  assert.match(capturedInputs[0], /^\[调度偏好: 目标=clone-2, 项目=proj-a\]/);
  const st = engine.getState();
  const assistantMsg = st.messages.findLast(m => m.role === 'assistant');
  assert.equal(assistantMsg.toolTrace.length, 1);
  assert.equal(assistantMsg.toolTrace[0].name, 'dispatch_task');
  assert.equal(assistantMsg.toolTrace[0].cloneId, 'clone-2');
  assert.ok(assistantMsg.toolTrace[0].conversationId);
});
