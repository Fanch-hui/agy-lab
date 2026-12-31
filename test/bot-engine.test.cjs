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
    listConnections: () => [{ id: 'mock-conn', displayName: 'Mock Model', model: 'mock-1', efforts: ['low', 'high'] }],
    resolveConnection: async id => ({ id, model: 'mock-1', baseUrl: 'https://example.test', apiKey: 'test' }),
    generateFn: async ({ request, onChunk, reasoningEffort }) => {
      assert.equal(reasoningEffort, 'high');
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
  assert.deepEqual(engine.getState().connections[0].efforts, ['low', 'high']);
  assert.throws(() => engine.setConfig({ connectionId: 'mock-conn', reasoningEffort: 'max' }), /推理强度/);
  engine.setConfig({ connectionId: 'mock-conn', reasoningEffort: 'high' });
  const res = await engine.sendMessage({ text: '帮我派一个构建检查任务' });
  assert.match(res.reply, /已完成派发：clone-2/);
  assert.equal(res.toolTrace.length, 1);
  assert.equal(res.toolTrace[0].name, 'dispatch_task');
  assert.equal(engine.setConfig({ connectionId: '' }).config.reasoningEffort, null);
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
  const projDir = path.join(env.dir, 'gemini', 'config', 'projects');
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'proj-a.json'), JSON.stringify({ id: 'proj-a', name: 'Alpha', path: '/work/alpha' }));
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
  await assert.rejects(() => engine.sendMessage({ text: '坏项目', contextHint: { projectId: 'proj-missing' } }), /项目不存在或不可用/);
  await assert.rejects(() => engine.sendMessage({ text: '坏目标', contextHint: { projectId: 'proj-a', targetCloneId: 'clone-missing' } }), /分身不存在或不可用/);
  await assert.rejects(() => engine.sendMessage({ text: '坏路径', contextHint: { projectId: 'proj-a', workspacePath: '/etc' } }), /工作目录不属于已核验项目/);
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

test('project-bound sessions inject their verified project and block cross-project or workspace overrides', async t => {
  const env = makeFakeCloud(t);
  const projDir = path.join(env.dir, 'gemini', 'config', 'projects');
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'proj-a.json'), JSON.stringify({ id: 'proj-a', name: 'Alpha', path: env.dir }));
  fs.writeFileSync(path.join(projDir, 'proj-b.json'), JSON.stringify({ id: 'proj-b', name: 'Beta', path: env.dir }));
  const tools = createBotTools({
    masterDir: env.dir, cloneManager: env.cloneManager, googleQuota: env.googleQuota,
    conversationClient: env.conversationClient, workspaceGuard: createWorkspaceGuard(),
  });
  const executed = [];
  tools.execute = async (name, args) => {
    executed.push({ name, args: JSON.parse(JSON.stringify(args)) });
    return { ok: true, jobId: 'job-1', status: 'queued', cloneId: name === 'dispatch_task' ? args.cloneId : undefined };
  };
  let call = 0;
  const engine = createBotEngine({
    masterDir: env.dir, botTools: tools,
    listConnections: () => [{ id: 'mock-conn', displayName: 'Mock', model: 'mock-1' }],
    resolveConnection: async id => ({ id, model: 'mock-1', baseUrl: 'https://example.test', apiKey: 'test' }),
    generateFn: async ({ onChunk }) => {
      call += 1;
      if (call === 1) {
        onChunk({ candidates: [{ content: { parts: [{ functionCall: {
          name: 'dispatch_task',
          args: { cloneId: 'clone-2', prompt: 'Build', projectId: 'proj-b', workspacePath: '/tmp/escape' },
        } }] } }] });
      } else {
        onChunk({ candidates: [{ content: { parts: [{ text: '完成' }] } }] });
      }
    },
  });
  t.after(() => engine.close());
  engine.setConfig({ connectionId: 'mock-conn' });
  const created = engine.createSession('项目 A', { mode: 'project', projectId: 'proj-a' });
  assert.equal(created.sessions.find(s => s.id === created.activeSessionId).projectName, 'Alpha');
  await assert.rejects(() => engine.sendMessage({ text: '想跨项目', contextHint: { projectId: 'proj-b' } }), /已绑定项目/);
  await assert.rejects(() => engine.sendMessage({ text: '想越界路径', contextHint: { workspacePath: '/tmp' } }), /不属于已核验项目/);
  const done = await engine.sendMessage({ text: '守卫后派发' });
  assert.equal(done.needsAuthorization, undefined);
  assert.equal(executed[0].name, 'dispatch_task');
  assert.equal(executed[0].args.projectId, 'proj-a', 'bound project overrides model-supplied project');
  assert.equal(executed[0].args.workspacePath, undefined, 'unverified model workspace path is stripped');
  assert.equal(executed[0].args.cloneId, 'clone-2');
});

test('bot tools manage clones and AGY Lab settings/models/accounts with remote scope restrictions', async t => {
  const env = makeFakeCloud(t);
  const mutated = [];
  const createdClones = [];
  const updatedClones = [];
  const deletedClones = [];
  const synced = [];
  let switchCalls = [];
  let switchGuard = { google: { count: 1, maxPromptTokens: 240000 }, chatgpt: null };

  const labAdmin = {
    getSettings: async () => ({
      historyMode: { mode: 'separate', active: 'separate' },
      mcpSyncMode: { mode: 'separate' },
      proxy: { mode: 'system', url: '', activeSummary: '当前线路：直连' },
      modelIdle: { minutes: 15 },
      orchestratorReview: { interval: 30 },
      subagentModels: { policy: { enabled: false, allowInherit: false, models: [] } },
      codexQuotaBridge: true,
      googleAccounts: { current: 'main@example.test', accounts: [{ email: 'main@example.test', current: true }] },
      chatgptAccounts: [{ id: 'cg-1', email: 'sub@example.test', active: true, status: 'connected', sharing: true }],
    }),
    updateSettings: async patch => ({ ok: true, updated: Object.keys(patch), requiresRestart: Boolean(patch.historyMode), settings: await labAdmin.getSettings() }),
    listModels: async () => ({
      models: [{ id: 'm-1', name: 'DeepSeek', model: 'deepseek-v4', authType: 'api', wireApi: 'chat', contextTokens: 512000, efforts: ['low', 'high'], orchestratorOnly: false }],
    }),
    configureModel: async args => ({ ok: true, model: { id: args.id, contextTokens: args.contextTokens ?? 512000 }, requiresRestart: true, ...(args.test ? { testResult: 'ok' } : {}) }),
    switchMasterAccount: async ({ provider, account, force = false }) => {
      const guard = switchGuard[provider];
      if (guard && force !== true) {
        return { ok: false, needsConfirmation: true, provider, guard, message: '当前会话上下文偏高' };
      }
      switchCalls.push({ provider, account, force });
      return { ok: true, provider, current: account };
    },
  };

  const cloneManager = {
    ...env.cloneManager,
    createClone: async input => { createdClones.push(input); return { id: 'clone-3', ...input }; },
    updateClone: async (id, patch) => { updatedClones.push({ id, patch }); return { id, ...patch }; },
    deleteClone: async id => { deletedClones.push(id); return { ok: true }; },
    syncConfigToClone: async id => { synced.push({ scope: 'one', id }); return { synced: [id] }; },
    syncConfigToAllClones: async () => { synced.push({ scope: 'all' }); return [{ cloneId: 'clone-1', ok: true }]; },
  };

  const tools = createBotTools({
    masterDir: env.dir,
    cloneManager,
    googleQuota: env.googleQuota,
    conversationClient: env.conversationClient,
    workspaceGuard: createWorkspaceGuard(),
    labAdmin,
    validateSubscription: input => {
      if (input?.preferredChatgptAccountId === 'bad-id') throw new Error('该 ChatGPT 账号不可用');
      return input;
    },
    onClonesMutated: () => mutated.push(true),
  });

  // Clone CRUD & sync.
  const created = await tools.execute('create_clone', { name: '项目B', googleEmail: 'b@example.test', chatgptAccountId: 'cg-1' });
  assert.equal(created.id, 'clone-3');
  assert.equal(createdClones.length, 1);
  await assert.rejects(() => tools.execute('create_clone', { name: 'Bad', chatgptAccountId: 'bad-id' }), /不可用/);
  const updated = await tools.execute('update_clone', { cloneId: 'clone-1', name: '新名字', chatgptAccountId: '' });
  assert.equal(updated.name, '新名字');
  assert.deepEqual(updatedClones[0], { id: 'clone-1', patch: { name: '新名字', preferredChatgptAccountId: null } });
  const del = await tools.execute('delete_clone', { cloneId: 'clone-3' });
  assert.equal(del.ok, true);
  assert.deepEqual(deletedClones, ['clone-3']);
  const syncOne = await tools.execute('sync_clone_config', { cloneId: 'clone-1' });
  assert.equal(syncOne.ok, true);
  const syncAll = await tools.execute('sync_clone_config', {});
  assert.equal(syncAll.scope, 'all');
  assert.equal(mutated.length, 3);

  // Lab settings, models, and guarded account switch.
  const settings = await tools.execute('get_lab_settings', {});
  assert.equal(settings.modelIdle.minutes, 15);
  const upSettings = await tools.execute('update_lab_settings', { modelIdleMinutes: 10, historyMode: 'shared' });
  assert.equal(upSettings.ok, true);
  assert.equal(upSettings.requiresRestart, true);
  const models = await tools.execute('list_models', {});
  assert.equal(models.models[0].id, 'm-1');
  const configured = await tools.execute('configure_model', { id: 'm-1', contextTokens: 600000, test: 'chat' });
  assert.equal(configured.ok, true);
  assert.equal(configured.testResult, 'ok');

  const guarded = await tools.execute('switch_master_account', { provider: 'google', account: 'next@example.test' });
  assert.equal(guarded.ok, false);
  assert.equal(guarded.needsConfirmation, true);
  assert.equal(switchCalls.length, 0);
  const forced = await tools.execute('switch_master_account', { provider: 'google', account: 'next@example.test', force: true });
  assert.equal(forced.ok, true);
  assert.equal(switchCalls.length, 1);

  // Remote scope allows read/sync tools but blocks desktop-only Lab admin mutations.
  await tools.execute('get_lab_settings', {}, { scope: 'remote' });
  await tools.execute('list_models', {}, { scope: 'remote' });
  await tools.execute('sync_clone_config', {}, { scope: 'remote' });
  for (const [name, args] of [
    ['create_clone', { name: 'x' }],
    ['update_clone', { cloneId: 'clone-1', name: 'x' }],
    ['delete_clone', { cloneId: 'clone-1' }],
    ['update_lab_settings', { modelIdleMinutes: 10 }],
    ['configure_model', { id: 'm-1', contextTokens: 100000 }],
    ['switch_master_account', { provider: 'google', account: 'a@example.test' }],
  ]) {
    await assert.rejects(() => tools.execute(name, args, { scope: 'remote' }), /不允许/, `${name} must be blocked on remote`);
  }

  // Slash commands /settings and /models.
  const engine = createBotEngine({ masterDir: env.dir, botTools: tools });
  const settingsReply = await engine.sendMessage({ text: '/settings' });
  assert.match(settingsReply.reply, /空闲超时：15 分钟/);
  assert.match(settingsReply.reply, /Codex 额度桥接：开启/);
  const modelsReply = await engine.sendMessage({ text: '/models' });
  assert.match(modelsReply.reply, /DeepSeek \(m-1\)/);
  const helpReply = await engine.sendMessage({ text: '/help' });
  assert.match(helpReply.reply, /\/settings/);
  assert.match(helpReply.reply, /\/models/);
});

test('AGY Bot stays usable when multi-clone is disabled while clone-only tools are hidden and blocked', async t => {
  const env = makeFakeCloud(t);
  let polls = 0;
  const labAdmin = {
    getSettings: async () => ({ modelIdle: { minutes: 15 } }),
    updateSettings: async patch => ({ ok: true, updated: Object.keys(patch), settings: {} }),
    listModels: async () => ({ models: [{ id: 'm-1', name: 'DeepSeek' }] }),
    configureModel: async args => ({ ok: true, model: { id: args.id } }),
    switchMasterAccount: async ({ provider, account }) => ({ ok: true, provider, current: account }),
  };
  const tools = createBotTools({
    masterDir: env.dir,
    cloneManager: env.cloneManager,
    googleQuota: env.googleQuota,
    conversationClient: env.conversationClient,
    workspaceGuard: createWorkspaceGuard(),
    labAdmin,
    enabled: () => false,
  });

  const declNames = tools.getDeclarations('desktop').map(d => d.name);
  assert.ok(declNames.includes('get_lab_settings'));
  assert.ok(declNames.includes('update_lab_settings'));
  assert.ok(declNames.includes('list_models'));
  assert.ok(declNames.includes('configure_model'));
  assert.ok(declNames.includes('switch_master_account'));
  assert.ok(declNames.includes('get_quota_overview'));
  assert.ok(declNames.includes('list_projects'));
  assert.ok(declNames.includes('list_tasks'));
  assert.equal(declNames.includes('dispatch_task'), false);
  assert.equal(declNames.includes('create_clone'), false);
  assert.equal(declNames.includes('list_clones'), false);

  // Non-clone tools still execute cleanly when clones are OFF.
  const settings = await tools.execute('get_lab_settings', {});
  assert.equal(settings.modelIdle.minutes, 15);
  const models = await tools.execute('list_models', {});
  assert.equal(models.models[0].id, 'm-1');
  const tasks = await tools.execute('list_tasks', {});
  assert.equal(tasks.targets.length, 1);
  assert.equal(tasks.targets[0].cloneId, 'master');
  assert.deepEqual(tasks.jobs, []);

  // Clone-only tools are blocked with clear error.
  await assert.rejects(() => tools.execute('dispatch_task', { prompt: 'run' }), /多窗口分身已关闭/);
  await assert.rejects(() => tools.execute('create_clone', { name: 'x' }), /多窗口分身已关闭/);
  await assert.rejects(() => tools.execute('list_clones', {}), /多窗口分身已关闭/);

  // Proactive pollEvents runs cleanly without scheduler errors while clones are OFF.
  const engine = createBotEngine({ masterDir: env.dir, botTools: tools });
  env.conversationClient.listConversations = async () => { polls++; return { conversations: [] }; };
  const events = await engine.pollEvents();
  assert.deepEqual(events, []);
  assert.ok(polls >= 1, 'Master task polling still works when clones are OFF');
});

test('AGY Bot toggles clonesEnabled and manages Powertools settings with remote restrictions', async t => {
  const env = makeFakeCloud(t);
  const updatedSettings = [];
  const updatedPowertools = [];
  const labAdmin = {
    getSettings: async () => ({
      clonesFeature: { enabled: true, supported: true },
      powertools: { available: true, enabled: true },
      modelIdle: { minutes: 15 },
    }),
    updateSettings: async patch => {
      updatedSettings.push(patch);
      return { ok: true, updated: Object.keys(patch), settings: await labAdmin.getSettings() };
    },
    listModels: async () => ({ models: [] }),
    configureModel: async args => ({ ok: true, model: { id: args.id } }),
    switchMasterAccount: async ({ provider, account }) => ({ ok: true, provider, current: account }),
    getPowertoolsSettings: async () => ({
      available: true,
      ready: true,
      settings: { compact: true, sidebarRunningGroup: true, composerWorkingBeam: false },
      allowedKeys: ['compact', 'sidebarRunningGroup', 'composerWorkingBeam'],
    }),
    updatePowertoolsSettings: async patch => {
      updatedPowertools.push(patch);
      return { ok: true, updated: Object.keys(patch || {}), settings: { compact: true, ...(patch || {}) } };
    },
  };
  const tools = createBotTools({
    masterDir: env.dir,
    cloneManager: env.cloneManager,
    googleQuota: env.googleQuota,
    conversationClient: env.conversationClient,
    workspaceGuard: createWorkspaceGuard(),
    labAdmin,
    enabled: () => false,
  });

  const declNames = tools.getDeclarations('desktop').map(d => d.name);
  assert.ok(declNames.includes('get_powertools_settings'));
  assert.ok(declNames.includes('update_powertools_settings'));

  const res1 = await tools.execute('update_lab_settings', { clonesEnabled: true });
  assert.equal(res1.ok, true);
  assert.deepEqual(updatedSettings, [{ clonesEnabled: true }]);

  const pwRead = await tools.execute('get_powertools_settings', {});
  assert.equal(pwRead.settings.sidebarRunningGroup, true);
  const pwWrite = await tools.execute('update_powertools_settings', { settings: { composerWorkingBeam: true } });
  assert.equal(pwWrite.ok, true);
  assert.deepEqual(updatedPowertools, [{ composerWorkingBeam: true }]);

  // Remote scope allows read-only Powertools settings but blocks mutation.
  await tools.execute('get_powertools_settings', {}, { scope: 'remote' });
  await assert.rejects(
    () => tools.execute('update_powertools_settings', { settings: { compact: false } }, { scope: 'remote' }),
    /不允许/,
  );

  // /settings slash command includes multi-clone and Powertools summary.
  const engine = createBotEngine({ masterDir: env.dir, botTools: tools });
  const reply = await engine.sendMessage({ text: '/settings' });
  assert.match(reply.reply, /多窗口分身：开启/);
  assert.match(reply.reply, /Powertools：开启/);
});

test('preserves functionCall.id, thoughtSignature, and functionResponse.id across tool rounds', async t => {
  const env = makeFakeCloud(t);
  const labAdmin = {
    getSettings: async () => ({ modelIdle: { minutes: 15 } }),
    listModels: async () => ({ models: [{ id: 'm-1', name: 'Model' }] }),
  };
  const tools = createBotTools({
    masterDir: env.dir,
    cloneManager: env.cloneManager,
    googleQuota: env.googleQuota,
    conversationClient: env.conversationClient,
    workspaceGuard: createWorkspaceGuard(),
    labAdmin,
    enabled: () => false,
  });
  let calls = 0;
  const captured = [];
  const engine = createBotEngine({
    masterDir: env.dir,
    botTools: tools,
    listConnections: () => [{ id: 'c1', displayName: 'Model 1' }],
    resolveConnection: async id => ({ id, model: 'm1', baseUrl: 'https://example.test' }),
    generateFn: async ({ request, onChunk }) => {
      calls++;
      captured.push(structuredClone(request.contents));
      if (calls === 1) {
        onChunk({
          candidates: [{
            content: {
              parts: [
                { functionCall: { id: 'call_a', name: 'get_lab_settings', args: {} }, thoughtSignature: 'sig-1' },
                { functionCall: { id: 'call_b', name: 'list_models', args: {} }, thoughtSignature: 'sig-2' },
              ],
            },
          }],
        });
      } else {
        onChunk({ candidates: [{ content: { parts: [{ text: '完成' }] } }] });
      }
    },
  });
  const res = await engine.sendMessage({ text: '检查设置和模型' });
  assert.equal(res.reply, '完成');
  assert.equal(captured.length, 2);
  const modelTurn = captured[1].find(item => item.role === 'model');
  assert.equal(modelTurn.parts[0].functionCall.id, 'call_a');
  assert.equal(modelTurn.parts[0].thoughtSignature, 'sig-1');
  assert.equal(modelTurn.parts[1].functionCall.id, 'call_b');
  assert.equal(modelTurn.parts[1].thoughtSignature, 'sig-2');
  const userResultTurn = captured[1].at(-1);
  assert.equal(userResultTurn.parts[0].functionResponse.id, 'call_a');
  assert.equal(userResultTurn.parts[1].functionResponse.id, 'call_b');
});

test('streams live deltas via events and supports abort() with partial reply saved', async t => {
  const env = makeFakeCloud(t);
  const tools = createBotTools({
    masterDir: env.dir, cloneManager: env.cloneManager, googleQuota: env.googleQuota,
    conversationClient: env.conversationClient, workspaceGuard: createWorkspaceGuard(), enabled: () => false,
  });
  let mode = 'stream';
  const engine = createBotEngine({
    masterDir: env.dir,
    botTools: tools,
    listConnections: () => [{ id: 'c1', displayName: 'Model 1' }],
    resolveConnection: async id => ({ id, model: 'm1', baseUrl: 'https://example.test' }),
    generateFn: async ({ signal, onChunk }) => {
      if (mode === 'stream') {
        onChunk({ candidates: [{ content: { parts: [{ text: 'Hel' }] } }] });
        onChunk({ candidates: [{ content: { parts: [{ text: 'lo' }] } }] });
        return;
      }
      onChunk({ candidates: [{ content: { parts: [{ text: 'partial ' }] } }] });
      await new Promise((_resolve, reject) => {
        const onAbort = () => { const err = new Error('aborted'); err.name = 'AbortError'; reject(err); };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
    },
  });
  const live = [];
  engine.onEvent(ev => live.push(ev));
  const deltas = [];
  const r1 = await engine.sendMessage({ text: 'hi', requestId: 'req-1', onDelta: d => deltas.push(d) });
  assert.equal(r1.reply, 'Hello');
  assert.deepEqual(deltas, ['Hel', 'lo']);
  assert.deepEqual(live.filter(e => e.type === 'stream_delta').map(e => e.delta), ['Hel', 'lo']);
  assert.equal(engine.getRecentEvents().some(e => e.type === 'stream_delta'), false, 'stream_delta must not pollute persisted events');

  mode = 'abort';
  const pending = engine.sendMessage({ text: 'long', requestId: 'req-2' });
  await new Promise(r => setTimeout(r, 15));
  const abortRes = engine.abort();
  assert.equal(abortRes.aborted, true);
  const r2 = await pending;
  assert.equal(r2.aborted, true);
  assert.match(r2.reply, /partial/);
  assert.match(r2.reply, /已停止生成/);
  const lastMsg = engine.getState().messages.at(-1);
  assert.match(lastMsg.text, /partial/);
});

test('auto-selects first available model unless user explicitly chooses commands-only', async t => {
  const env = makeFakeCloud(t);
  const tools = createBotTools({
    masterDir: env.dir, cloneManager: env.cloneManager, googleQuota: env.googleQuota,
    conversationClient: env.conversationClient, workspaceGuard: createWorkspaceGuard(), enabled: () => false,
  });
  const used = [];
  const make = () => createBotEngine({
    masterDir: env.dir,
    botTools: tools,
    listConnections: () => [{ id: 'c-first', displayName: 'First' }, { id: 'c-second', displayName: 'Second' }],
    resolveConnection: async id => { used.push(id); return { id, model: 'm', baseUrl: 'https://example.test' }; },
    generateFn: async ({ onChunk }) => { onChunk({ candidates: [{ content: { parts: [{ text: 'auto-ok' }] } }] }); },
  });
  const engine = make();
  assert.equal(engine.getState().config.connectionId, 'c-first');
  const r1 = await engine.sendMessage({ text: 'hello' });
  assert.equal(r1.reply, 'auto-ok');
  assert.deepEqual(used, ['c-first']);

  engine.setConfig({ connectionId: '' });
  assert.equal(engine.getState().config.connectionId, null);
  const r2 = await engine.sendMessage({ text: 'hello again' });
  assert.match(r2.reply, /尚未配置主控 Bot 模型连接/);
  assert.equal(used.length, 1);

  // Restart preserves explicit commands-only preference.
  assert.equal(make().getState().config.connectionId, null);
  // Removed explicit connection id must not silently switch billing source.
  engine.setConfig({ connectionId: 'missing-id' });
  assert.equal(engine.getState().config.connectionId, null);
  assert.equal(engine.getState().config.connectionUnavailable, true);
  const unavailable = await engine.sendMessage({ text: 'hello missing' });
  assert.match(unavailable.reply, /连接不可用/);
  assert.equal(used.length, 1);
});

test('manages multi-session desktop conversations, migrates legacy history, and preserves remote thread isolation', async t => {
  const env = makeFakeCloud(t);
  fs.writeFileSync(path.join(env.dir, 'bot-history.json'), JSON.stringify({
    messages: [
      { role: 'user', text: 'legacy q', channel: 'desktop', thread: 'desktop', timestamp: '2026-01-01T00:00:00.000Z' },
      { role: 'assistant', text: 'legacy a', channel: 'desktop', thread: 'desktop', timestamp: '2026-01-01T00:00:01.000Z' },
    ],
  }));
  const tools = createBotTools({
    masterDir: env.dir, cloneManager: env.cloneManager, googleQuota: env.googleQuota,
    conversationClient: env.conversationClient, workspaceGuard: createWorkspaceGuard(), enabled: () => false,
  });
  const engine = createBotEngine({ masterDir: env.dir, botTools: tools });
  assert.equal(engine.getState().sessions.length, 1);
  assert.equal(engine.getState().messages.length, 2);

  const created = engine.createSession();
  assert.equal(created.sessions.length, 2);
  assert.equal(created.messages.length, 0);
  const newId = created.activeSessionId;
  assert.notEqual(newId, 'default');

  await engine.sendMessage({ text: '新任务标题测试' });
  const afterSend = engine.getState();
  assert.equal(afterSend.sessions.find(s => s.id === newId).title, '新任务标题测试');
  assert.equal(afterSend.messages.length, 2);

  const switched = engine.switchSession('default');
  assert.equal(switched.activeSessionId, 'default');
  assert.equal(switched.messages[0].text, 'legacy q');

  // Remote channels remain isolated and never leak into desktop session messages.
  await engine.sendMessage({ channel: 'telegram', senderId: 'u1', chatId: 'c1', text: 'remote secret' });
  assert.equal(engine.getState().messages.some(m => m.text === 'remote secret'), false);

  const deleted = engine.deleteSession(newId);
  assert.equal(deleted.sessions.length, 1);
  assert.equal(deleted.activeSessionId, 'default');
});

test('compactToolTrace redacts secrets and preserves concise argsSummary and error summary', () => {
  const { compactToolTrace } = require('../lab/bot-history.cjs');
  const compacted = compactToolTrace([
    {
      name: 'update_powertools_settings',
      ok: false,
      args: { settings: { apiKey: 'sk-secret1234567890', token: 'tok-123', compact: false } },
      summary: 'Failed with sk-abcdef1234567890 and Bearer abcdef',
    },
    {
      name: 'list_tasks',
      ok: true,
      args: { cloneId: 'clone-1' },
      summary: 'ok',
    },
  ]);
  assert.equal(compacted[0].ok, false);
  assert.match(compacted[0].argsSummary, /apiKey=\[redacted\]/);
  assert.match(compacted[0].argsSummary, /token=\[redacted\]/);
  assert.match(compacted[0].argsSummary, /compact=false/);
  assert.equal(compacted[0].argsSummary.includes('sk-secret'), false);
  assert.equal(compacted[0].argsSummary.includes('tok-123'), false);
  assert.equal(compacted[0].summary.includes('sk-abcdef'), false);
  assert.equal(compacted[0].summary.includes('Bearer abcdef'), false);
  assert.match(compacted[0].summary, /\[redacted\]/);
  assert.equal(compacted[1].argsSummary, 'cloneId=clone-1');
  assert.equal(compacted[1].summary, undefined);
});

test('get_recent_errors and run_lab_action enforce allowlist, remote scope, and /errors /set slash commands', async t => {
  const env = makeFakeCloud(t);
  const updatedSettings = [];
  const updatedPowertools = [];
  const actions = [];
  const labAdmin = {
    getSettings: async () => ({ modelIdle: { minutes: 15 } }),
    updateSettings: async patch => {
      updatedSettings.push(patch);
      return { ok: true, updated: Object.keys(patch), settings: { clonesFeature: { enabled: patch.clonesEnabled ?? false }, modelIdle: { minutes: patch.modelIdleMinutes ?? 15 }, orchestratorReview: { interval: patch.orchestratorReviewInterval ?? 30 } } };
    },
    updatePowertoolsSettings: async patch => { updatedPowertools.push(patch); return { ok: true, settings: patch }; },
    getRecentErrors: async ({ limit = 10 } = {}) => ({ total: 1, errors: [{ observedAt: '2026-05-01T12:00:00.000Z', model: 'deepseek-v4', status: 429, code: 'rate_limit', message: '限流' }].slice(0, limit) }),
    runLabAction: async ({ action } = {}) => { actions.push(action); return { ok: true, action, message: '已执行' }; },
  };
  const tools = createBotTools({
    masterDir: env.dir, cloneManager: env.cloneManager, googleQuota: env.googleQuota,
    conversationClient: env.conversationClient, workspaceGuard: createWorkspaceGuard(), labAdmin, enabled: () => false,
  });
  const desktopDecls = tools.getDeclarations('desktop').map(d => d.name);
  const remoteDecls = tools.getDeclarations('remote').map(d => d.name);
  assert.ok(desktopDecls.includes('get_recent_errors'));
  assert.ok(desktopDecls.includes('run_lab_action'));
  assert.ok(remoteDecls.includes('get_recent_errors'));
  assert.equal(remoteDecls.includes('run_lab_action'), false);

  const errRes = await tools.execute('get_recent_errors', { limit: 3 }, { scope: 'remote' });
  assert.equal(errRes.errors[0].status, 429);
  const actRes = await tools.execute('run_lab_action', { action: 'refresh_proxy' }, { scope: 'desktop' });
  assert.equal(actRes.ok, true);
  assert.deepEqual(actions, ['refresh_proxy']);
  await assert.rejects(() => tools.execute('run_lab_action', { action: 'refresh_proxy' }, { scope: 'remote' }), /不允许/);

  const engine = createBotEngine({ masterDir: env.dir, botTools: tools });
  const errorsReply = await engine.sendMessage({ text: '/errors 2' });
  assert.match(errorsReply.reply, /deepseek-v4 HTTP 429/);
  const setReply = await engine.sendMessage({ text: '/set idle 10' });
  assert.match(setReply.reply, /空闲超时已设为 10 分钟/);
  assert.deepEqual(updatedSettings.at(-1), { modelIdleMinutes: 10 });
  const ptReply = await engine.sendMessage({ text: '/set pt compact off' });
  assert.match(ptReply.reply, /compact 已更新为 false/);
  assert.deepEqual(updatedPowertools.at(-1), { compact: false });
  const clonesReply = await engine.sendMessage({ text: '/set clones on' });
  assert.match(clonesReply.reply, /多窗口分身已开启/);
  assert.deepEqual(updatedSettings.at(-1), { clonesEnabled: true });
  const histReply = await engine.sendMessage({ text: '/set history shared' });
  assert.match(histReply.reply, /sharing|shared/);
  assert.deepEqual(updatedSettings.at(-1), { historyMode: 'shared' });
  await assert.rejects(
    () => engine.sendMessage({ channel: 'telegram', senderId: 'u1', chatId: 'c1', text: '/set idle 10' }),
    /不允许/,
  );
});

test('connection snapshots expose trusted display metadata and icons without credentials', async t => {
  const env = makeFakeCloud(t);
  const tools = createBotTools({
    masterDir: env.dir, cloneManager: env.cloneManager, googleQuota: env.googleQuota,
    conversationClient: env.conversationClient, workspaceGuard: createWorkspaceGuard(), enabled: () => false,
  });
  const engine = createBotEngine({
    masterDir: env.dir, botTools: tools,
    listConnections: () => [
      {
        id: 'c-api', displayName: 'DS', model: 'deepseek-v4.1-flash',
        baseUrl: 'https://api.deepseek.com', apiKey: 'secret-key', authType: 'api',
      },
      {
        id: 'c-sub', name: 'GPT', model: 'gpt-5.2',
        baseUrl: 'https://api.openai.com/v1', token: 'secret-token', authType: 'siwc',
      },
    ],
  });
  const [api, subscription] = engine.getState().connections;
  assert.equal(api.name, 'DS');
  assert.equal(api.authType, undefined);
  assert.equal(api.iconDetails.uri.startsWith('data:image/svg+xml;base64,'), true);
  assert.equal(api.iconDetails.darkUri.startsWith('data:image/svg+xml;base64,'), true);
  assert.equal(subscription.authType, 'siwc');
  assert.equal(subscription.iconDetails.uri.startsWith('data:image/svg+xml;base64,'), true);
  assert.equal(JSON.stringify([api, subscription]).includes('secret'), false);
});
