'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  CHATGPT_USAGE_URL,
  FIVE_HOUR_MS,
  SEVEN_DAY_MS,
  createChatgptQuotaStore,
  parseSiwcQuotaHeaders,
} = require('../lab/chatgpt-quota.cjs');
const {
  createCodexQuotaBridge,
  queryCodexAppServer,
} = require('../lab/codex-quota-bridge.cjs');
const { createDesktopChatgptQuota } = require('../lab/chatgpt-quota-desktop.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { createCliChatgpt, runChatgptCommand } = require('../lab/cli-chatgpt.cjs');

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-chatgpt-quota-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeResponse() {
  const res = new EventEmitter();
  res.headersSent = false;
  res.writableFinished = false;
  res.destroyed = false;
  res.statusCode = 200;
  res.chunks = [];
  res.writeHead = (code, headers) => {
    res.statusCode = code;
    res.headers = headers;
    res.headersSent = true;
  };
  res.write = chunk => {
    res.chunks.push(String(chunk));
    return true;
  };
  res.end = chunk => {
    if (chunk) res.chunks.push(String(chunk));
    res.writableFinished = true;
  };
  return res;
}

test('parseSiwcQuotaHeaders parses forward-compatible codex headers and retry-after', () => {
  const now = Date.UTC(2026, 11, 5, 12, 0, 0);
  const headers = new Headers({
    'x-codex-primary-used-percent': '28',
    'x-codex-primary-window-minutes': '300',
    'x-codex-primary-reset-after-seconds': '7200',
    'x-codex-secondary-used-percent': '16',
    'x-codex-secondary-window-minutes': '10080',
    'x-codex-secondary-reset-at': String(Math.floor(now / 1000) + 86400),
    'x-codex-plan-type': 'Pro',
    'retry-after': '120',
  });
  const parsed = parseSiwcQuotaHeaders(headers, now);
  assert.equal(parsed.planType, 'pro');
  assert.equal(parsed.retryAfterSec, 120);
  assert.equal(parsed.fiveHour.remainingFraction, 0.72);
  assert.equal(parsed.fiveHour.resetsAt, Math.floor(now / 1000) + 7200);
  assert.equal(parsed.weekly.remainingFraction, 0.84);
  assert.equal(parsed.weekly.resetsAt, Math.floor(now / 1000) + 86400);
  assert.equal(parseSiwcQuotaHeaders(new Headers({ 'content-type': 'application/json' }), now), null);
});

test('quota store tracks per-account 5h/7d windows, matches emails strictly, and clears limitHit on recovery', t => {
  const dir = makeTempDir(t);
  let clock = Date.UTC(2026, 11, 5, 12, 0, 0);
  const store = createChatgptQuotaStore({ file: path.join(dir, 'chatgpt-quota.json'), now: () => clock });

  // Record older usage (2 days ago) and recent usage (within 5h) on account A, plus a limit hit on account B.
  store.recordGeneration({
    accountId: 'acc-a',
    usage: { promptTokenCount: 20_000, cachedContentTokenCount: 10_000, outputTokenCount: 1_000 },
    serviceTier: 'fast',
    at: clock - 2 * 24 * 60 * 60 * 1000,
  });
  store.recordGeneration({
    accountId: 'acc-a',
    usage: { promptTokenCount: 8_000, cachedContentTokenCount: 6_000, outputTokenCount: 500, thoughtsTokenCount: 500 },
    at: clock - 30 * 60 * 1000,
  });
  // Very old usage (> 7d ago) should be pruned on next write.
  store.recordGeneration({
    accountId: 'acc-a',
    usage: { promptTokenCount: 999_000, outputTokenCount: 1_000 },
    at: clock - SEVEN_DAY_MS - 3_600_000,
  });
  store.recordGeneration({
    accountId: 'acc-b',
    limitHit: true,
    headers: { 'retry-after': '600' },
    at: clock - 60_000,
  });

  const accounts = [
    { id: 'acc-a', active: true, status: 'connected', sharing: true, account: { email: 'Alice@Example.com' } },
    { id: 'acc-b', active: false, status: 'connected', sharing: true, account: { email: 'bob@example.com' } },
  ];
  const codexSnapshot = {
    email: 'alice@example.com',
    planType: 'plus',
    fiveHour: { remainingFraction: 0.65, resetsAt: Math.floor((clock + FIVE_HOUR_MS) / 1000) },
    weekly: { remainingFraction: 0.8, resetsAt: Math.floor((clock + SEVEN_DAY_MS) / 1000) },
    observedAt: clock,
  };

  const [a, b] = store.summarizeAll(accounts, codexSnapshot, clock);
  assert.equal(a.source, 'codex-bridge');
  assert.equal(a.planLabel, 'Plus');
  assert.equal(a.fiveHour.remainingFraction, 0.65);
  assert.equal(a.weekly.remainingFraction, 0.8);
  assert.equal(a.codexAccountMismatch, false);
  assert.equal(a.localUsage.window5h.requests, 1);
  assert.equal(a.localUsage.window5h.inputTokens, 8_000);
  assert.equal(a.localUsage.window5h.outputTokens, 1_000);
  assert.equal(a.localUsage.window7d.requests, 2);
  assert.equal(a.localUsage.window7d.inputTokens, 28_000);
  assert.equal(a.localUsage.window7d.fastRequests, 1);

  // Account B has a different email: must NOT inherit Alice's Codex percentages.
  assert.equal(b.source, 'local-only');
  assert.equal(b.fiveHour, null);
  assert.equal(b.weekly, null);
  assert.equal(b.codexAccountMismatch, true);
  assert.equal(b.limitHitAt, clock - 60_000);
  assert.equal(b.limitRetryAt, clock - 60_000 + 600_000);

  // Successful generation on B clears limitHit, and SIWC headers override Codex bridge priority.
  store.recordGeneration({
    accountId: 'acc-b',
    usage: { promptTokenCount: 1_000, outputTokenCount: 200 },
    headers: { 'x-codex-primary-used-percent': '10', 'x-codex-primary-window-minutes': '300' },
    at: clock,
  });
  const afterB = store.summarizeAccount(accounts[1], codexSnapshot, clock);
  assert.equal(afterB.limitHitAt, null);
  assert.equal(afterB.source, 'siwc-header');
  assert.equal(afterB.fiveHour.remainingFraction, 0.9);

  store.removeAccount('acc-b');
  assert.equal(store.summarizeAccount(accounts[1], null, clock).localUsage.window7d.requests, 0);
});

test('queryCodexAppServer speaks stdio JSON-RPC and extracts email, planType, and rate limits', async t => {
  const dir = makeTempDir(t);
  const fakeScript = path.join(dir, 'fake-codex.js');
  fs.writeFileSync(fakeScript, `
    const rl = require('node:readline').createInterface({ input: process.stdin });
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'fake' } } }) + '\\n');
      } else if (msg.method === 'account/read') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { account: { email: 'Dev@Example.com', planType: 'pro' } } }) + '\\n');
      } else if (msg.method === 'account/rateLimits/read') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: msg.id, result: {
            rateLimitsByLimitId: {
              codex: {
                limitId: 'codex',
                primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: 1796500000 },
                secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1797000000 },
              },
            },
          },
        }) + '\\n');
      }
    });
  `, 'utf8');

  // Spawn node running our fake app-server via custom spawnFn adapter.
  const { spawn } = require('node:child_process');
  const result = await queryCodexAppServer({
    binPath: fakeScript,
    spawnFn: (bin, _args, opts) => spawn(process.execPath, [bin], opts),
    now: () => 1796400000000,
  });
  assert.equal(result.email, 'dev@example.com');
  assert.equal(result.planType, 'pro');
  assert.equal(result.fiveHour.remainingFraction, 0.65);
  assert.equal(result.fiveHour.resetsAt, 1796500000);
  assert.equal(result.weekly.remainingFraction, 0.88);
  assert.equal(result.weekly.resetsAt, 1797000000);
});

test('codex quota bridge enforces cooldown, respects proxy conflict, and clears snapshot on sign-out', async () => {
  let clock = 1_796_400_000_000;
  let calls = 0;
  let nextReply = {
    email: 'user@example.com',
    planType: 'plus',
    fiveHour: { remainingFraction: 0.7, resetsAt: Math.floor(clock / 1000) + 3600 },
    weekly: null,
    observedAt: clock,
  };
  let proxyError = null;
  const bridge = createCodexQuotaBridge({
    now: () => clock,
    detectBinary: async () => ({ available: true, path: '/fake/codex', status: 'ready' }),
    getProxyEnv: async () => { if (proxyError) throw proxyError; return {}; },
    queryServer: async () => { calls += 1; return nextReply ? { ...nextReply, observedAt: clock } : null; },
  });

  const first = await bridge.read();
  assert.equal(first.status, 'ready');
  assert.equal(first.snapshot.fiveHour.remainingFraction, 0.7);
  assert.equal(calls, 1);

  // Within cooldown, cached result is reused.
  clock += 60_000;
  const cached = await bridge.read();
  assert.equal(cached.snapshot.fiveHour.remainingFraction, 0.7);
  assert.equal(calls, 1);

  // Force refresh bypasses cooldown.
  nextReply = null;
  const signedOut = await bridge.read({ force: true });
  assert.equal(signedOut.status, 'unauthenticated');
  assert.equal(signedOut.snapshot, null);
  assert.equal(calls, 2);

  // PAC conflict refuses silent direct fallback.
  proxyError = Object.assign(new Error('PAC conflict'), { code: 'AGY_LAB_PROXY_ROUTE_CONFLICT' });
  const conflicted = await bridge.read({ force: true });
  assert.equal(conflicted.status, 'proxy_conflict');
  assert.equal(conflicted.snapshot, null);
  assert.equal(calls, 2);
});

test('native-route reports SIWC response headers, usage, and 429 limit hits to onSiwcGeneration', async t => {
  const dir = makeTempDir(t);
  const events = [];
  const connection = {
    id: 'conn-1',
    model: 'gpt-6.2-sol',
    baseUrl: 'https://api.openai.com/v1',
    authType: 'siwc',
    apiKey: 'secret-token',
    siwcAccountId: 'acc-1',
    siwcAccountEmail: 'user@example.com',
  };
  let failLimit = false;
  const route = createNativeRoute({
    listConnections: () => [connection],
    getConnection: async () => connection,
    signatures: new SignatureStore(path.join(dir, 'sigs.json')),
    onSiwcGeneration: event => { events.push(event); },
    generate: async ({ onPost, onResponseHeaders, onUsage, onChunk }) => {
      onPost?.();
      if (failLimit) {
        onResponseHeaders?.(new Headers({ 'retry-after': '90' }), 429);
        throw Object.assign(new Error('quota reached'), { code: 'subscription_sharing_usage_limit_exceeded' });
      }
      onResponseHeaders?.(new Headers({ 'x-codex-primary-used-percent': '20', 'x-codex-primary-window-minutes': '300' }), 200);
      onUsage?.({ promptTokenCount: 1200, cachedContentTokenCount: 800, outputTokenCount: 300 });
      await onChunk({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
      return {};
    },
  });

  const modelId = 'agy-ext-conn1-medium';
  const res1 = makeFakeResponse();
  await route.handle({ model: modelId, request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } }, res1);
  assert.equal(events.length, 1);
  assert.equal(events[0].accountId, 'acc-1');
  assert.equal(events[0].usage.promptTokenCount, 1200);
  assert.equal(events[0].limitHit, false);
  assert.equal(events[0].headers.get('x-codex-primary-used-percent'), '20');

  failLimit = true;
  const res2 = makeFakeResponse();
  await route.handle({ model: modelId, request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } }, res2);
  assert.equal(events.length, 2);
  assert.equal(events[1].limitHit, true);
  assert.equal(events[1].headers.get('retry-after'), '90');
});

test('desktop quota coordinator merges bridge state, toggles bridge, and notifies subscribers', async t => {
  const dir = makeTempDir(t);
  const store = createChatgptQuotaStore({ file: path.join(dir, 'chatgpt-quota.json') });
  let reads = 0;
  const bridge = {
    peek: () => ({ snapshot: null, status: 'idle' }),
    read: async () => {
      reads += 1;
      return {
        status: 'ready',
        snapshot: {
          email: 'active@example.com',
          planType: 'pro',
          fiveHour: { remainingFraction: 0.75, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
          weekly: { remainingFraction: 0.9, resetsAt: Math.floor(Date.now() / 1000) + 86400 },
          observedAt: Date.now(),
        },
      };
    },
  };
  const coordinator = createDesktopChatgptQuota({
    store,
    bridge,
    listAccounts: () => [
      { id: 'default', active: true, status: 'connected', sharing: true, account: { email: 'active@example.com' } },
    ],
  });
  const notifications = [];
  const unsubscribe = coordinator.subscribe(detail => notifications.push(detail));
  t.after(unsubscribe);

  const snap = await coordinator.getSnapshot();
  assert.equal(snap.bridgeEnabled, true);
  assert.equal(snap.usageUrl, CHATGPT_USAGE_URL);
  assert.equal(snap.accounts[0].fiveHour.remainingFraction, 0.75);
  assert.equal(reads, 1);

  const overview = await coordinator.getOverviewQuota();
  assert.equal(overview.planLabel, 'Pro');
  assert.equal(overview.fiveHour.remainingFraction, 0.75);

  const disabled = await coordinator.setCodexBridgeEnabled(false);
  assert.equal(disabled.bridgeEnabled, false);
  assert.equal(disabled.accounts[0].source, 'local-only');
  assert.equal(disabled.accounts[0].fiveHour, null);
  assert.ok(notifications.length >= 1);
});

test('CLI chatgpt quota command displays matched Codex limits, mismatch hints, and local mode', async t => {
  const dir = makeTempDir(t);
  const chatgptDir = path.join(dir, 'chatgpt');
  fs.mkdirSync(chatgptDir, { recursive: true });
  const encryption = {
    masterKey() {},
    isAvailable: () => true,
    encrypt: text => Buffer.from(text),
    decrypt: bytes => bytes.toString(),
  };
  const writeAccount = (file, email, subject) => {
    const data = {
      status: 'connected', clientId: 'c1', subject,
      identity: { email }, scopes: ['chatgpt.tokens.use.direct'],
      credentials: { accessToken: 'tok', refreshToken: 'ref', expiresAt: Date.now() + 3_600_000 },
    };
    fs.writeFileSync(path.join(chatgptDir, file), JSON.stringify({
      version: 1, encrypted: Buffer.from(JSON.stringify(data)).toString('base64'),
    }));
  };
  writeAccount('chatgpt-siwc.json', 'primary@example.com', 'sub-1');
  writeAccount('chatgpt-siwc-11111111-1111-4111-8111-111111111111.json', 'other@example.com', 'sub-2');
  fs.writeFileSync(path.join(chatgptDir, 'chatgpt-accounts.json'), JSON.stringify({
    version: 1, active: 'default', ids: ['default', '11111111-1111-4111-8111-111111111111'],
  }));

  let bridgeCalls = 0;
  const chatgpt = createCliChatgpt(dir, {
    encryption,
    codexBridge: {
      peek: () => ({ snapshot: null, status: 'idle' }),
      read: async () => {
        bridgeCalls += 1;
        return {
          status: 'ready',
          snapshot: {
            email: 'primary@example.com',
            planType: 'plus',
            fiveHour: { remainingFraction: 0.8, resetsAt: Math.floor(Date.now() / 1000) + 7200 },
            weekly: { remainingFraction: 0.5, resetsAt: Math.floor(Date.now() / 1000) + 172800 },
            observedAt: Date.now(),
          },
        };
      },
    },
  });
  await chatgpt.quotaStore.recordGeneration({
    accountId: 'default',
    usage: { promptTokenCount: 50_000, outputTokenCount: 5_000 },
  });

  const printed = [];
  await runChatgptCommand(['list'], chatgpt, line => printed.push(line));
  assert.match(printed[0], /primary@example\.com/);
  assert.match(printed[0], /本机 5h 55\.0K/);
  assert.equal(bridgeCalls, 0);

  printed.length = 0;
  await runChatgptCommand(['quota'], chatgpt, line => printed.push(line));
  assert.equal(bridgeCalls, 1);
  assert.match(printed[0], /primary@example\.com \[Plus\]/);
  assert.match(printed[0], /5h 剩余 80%/);
  assert.match(printed[0], /周剩余 50%/);
  assert.match(printed[0], /other@example\.com.*本机 Codex 为其他账号/);
  assert.match(printed[0], new RegExp(CHATGPT_USAGE_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  printed.length = 0;
  await runChatgptCommand(['quota', '--local'], chatgpt, line => printed.push(line));
  assert.equal(bridgeCalls, 1);
  assert.doesNotMatch(printed[0], /5h 剩余 80%/);
});
