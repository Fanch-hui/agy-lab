'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { createBotTools } = require('../lab/bot-tools.cjs');

function setup(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lab-jobs-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const snapshots = { a: {}, b: {} };
  const projects = new Map();
  const created = [];
  const calls = [];
  const remaining = { a: 0.8, b: 0.2 };
  const steps = [];
  const client = {
    async language(id, method, args) {
      calls.push(method);
      switch (method) {
        case 'GetAllCascadeTrajectories': return { trajectorySummaries: snapshots[id] };
        case 'GetCascadeTrajectorySteps': return { steps };
        case 'CreateProject': projects.set(args.project.id, args.project); return {};
        case 'ReadProject': return { project: projects.get(args.id) };
        case 'CancelCascadeInvocation': snapshots[id][args.cascadeId].status = 'CASCADE_RUN_STATUS_IDLE'; return {};
        case 'WaitForConversationFullyIdle': return {};
        case 'SendUserCascadeMessage': snapshots[id][args.cascadeId].status = 'CASCADE_RUN_STATUS_RUNNING'; return {};
        case 'GetCascadeModelConfigData': return { clientModelConfigs: [{ modelId: 'demo', supportsImages: id === 'b' }] };
        default: throw new Error(method);
      }
    },
    async createConversation(id, args) {
      calls.push('create');
      created.push({ id, ...args });
      const key = 'conv-' + created.length;
      snapshots[id][key] = { status: 'CASCADE_RUN_STATUS_RUNNING', stepCount: 1 };
      return { id: key };
    },
    async getConversation(id, key) {
      return { id: key, state: { runState: snapshots[id][key].status.replace('CASCADE_RUN_STATUS_', 'RUN_STATE_') } };
    },
    readTranscriptTail: () => [{ role: 'assistant', text: 'snapshot' }],
  };
  const build = () => createBotTools({
    masterDir: dir, conversationClient: client,
    cloneManager: {
      getCloneEndpoint: id => id,
      getState: async () => ({ clones: Object.keys(snapshots).map(id => ({ id, running: true, connected: true, leasedEmail: id })) }),
    },
    googleQuota: { getSnapshot: async () => ({ accounts: Object.entries(remaining).map(([email, remainingFraction]) =>
      ({ email, groups: [{ buckets: [{ remainingFraction }] }] })) }) },
  });
  return { dir, build, snapshots, created, calls, remaining, steps, projects, client };
}

test('queue persists, checks latest command evidence and releases dependencies exactly once', async t => {
  const env = setup(t);
  const a = env.build().scheduler;
  const [first, duplicate] = await Promise.all([1, 2].map(() => a.submit({ prompt: 'build', check: 'npm test' })));
  assert.equal(first.jobId, duplicate.jobId);
  const next = await a.submit({ prompt: 'summarize', dependsOn: [first.jobId], requiresImages: true });
  assert.ok(next.queued);
  const b = env.build().scheduler;
  env.steps.push({ runCommand: { commandLine: 'npm test', exitCode: 0 } }, { plannerResponse: { response: 'built' } });
  Object.assign(env.snapshots.a[first.conversationId], { status: 'CASCADE_RUN_STATUS_IDLE',
    latestExecutorTerminationReason: 'EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL' });
  await Promise.all([b.poll(), b.poll()]);
  assert.equal(b.list()[0].status, 'completed');
  assert.equal(env.created.length, 2);
  assert.equal(env.created[1].id, 'b');
  assert.match(env.created[1].prompt[0].text, /built/);
});

test('pause, resume, append, cancellation and manual acceptance use native state', async t => {
  const env = setup(t);
  const q = env.build().scheduler;
  const { jobId, conversationId } = await q.submit({ prompt: 'demo' });
  const step = env.snapshots.a[conversationId];
  step.waitingSteps = [{}];
  await q.poll();
  assert.equal(q.list()[0].status, 'waiting');
  delete step.waitingSteps;
  await q.act({ action: 'pause', jobId });
  assert.equal(q.list()[0].status, 'paused');
  await q.act({ action: 'resume', jobId });
  await q.act({ action: 'append', jobId, text: 'extra' });
  assert.equal(env.calls.filter(c => c === 'SendUserCascadeMessage').length, 2);
  await q.act({ action: 'cancel', jobId });
  assert.equal(q.list()[0].status, 'cancelled');
  await q.act({ action: 'retry', jobId });
  step.stepCount++;
  step.status = 'CASCADE_RUN_STATUS_IDLE';
  await q.poll();
  assert.equal(q.list()[0].status, 'review');
  await q.act({ action: 'accept', jobId });
  assert.equal(q.list()[0].status, 'completed');
});

test('real Git worktree binds to verified project and handoff stops original before reusing directory', async t => {
  const env = setup(t);
  const repo = path.join(env.dir, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args]);
  git('init', '-q');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'base', '--allow-empty');
  const q = env.build().scheduler;
  const a = await q.submit({ workspacePath: repo, prompt: 'change', useWorktree: true });
  assert.ok(fs.existsSync(path.join(a.worktreePath, '.git')));
  const b = await q.handoff({ fromCloneId: 'a', conversationId: a.conversationId, toCloneId: 'b' });
  assert.equal(b.cloneId, 'b');
  assert.ok(env.calls.indexOf('WaitForConversationFullyIdle') < env.calls.lastIndexOf('create'));
  assert.equal(q.list()[0].workspacePath, a.worktreePath);
  assert.equal(env.projects.get(env.created[1].projectId).projectResources.resources[0].folderUri,
    require('node:url').pathToFileURL(a.worktreePath).href);
  assert.match(env.created[1].prompt[0].text, /snapshot/);
});

test('one automatic transfer on quota failure, no replay on uncertain dispatch', async t => {
  const env = setup(t);
  const q = env.build().scheduler;
  const a = await q.submit({ prompt: 'change', autoHandoff: true });
  env.remaining.a = 0;
  Object.assign(env.snapshots.a[a.conversationId], { status: 'CASCADE_RUN_STATUS_IDLE',
    latestExecutorTerminationReason: 'EXECUTOR_TERMINATION_REASON_ERROR' });
  await q.poll();
  assert.equal(env.created[1].id, 'b');
  assert.equal(q.list()[0].transfers, 1);
  await q.act({ action: 'cancel', jobId: a.jobId });
  let attempts = 0;
  env.client.createConversation = async () => { attempts++; throw new Error('connection lost'); };
  const uncertain = await q.submit({ prompt: 'unknown' });
  assert.equal(uncertain.status, 'uncertain');
  await env.build().scheduler.poll();
  assert.equal(attempts, 1);
});
