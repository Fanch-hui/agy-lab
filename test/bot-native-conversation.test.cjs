'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createBotEngine } = require('../lab/bot-engine.cjs');
const { createBotTools } = require('../lab/bot-tools.cjs');
const { createWorkspaceGuard } = require('../lab/workspace-guard.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lab-bot-native-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function engineFixture(t, generateImpl) {
  const dir = tempDir(t);
  const tools = createBotTools({
    masterDir: dir,
    cloneManager: null,
    googleQuota: null,
    chatgptQuota: null,
    conversationClient: null,
    workspaceGuard: createWorkspaceGuard(),
    enabled: () => false,
  });
  const calls = [];
  const engine = createBotEngine({
    masterDir: dir,
    botTools: tools,
    listConnections: () => [{ id: 'c1', displayName: 'Fake' }],
    resolveConnection: async id => ({ id }),
    generateFn: async opts => {
      calls.push(opts);
      return generateImpl(opts);
    },
  });
  engine.setConfig({ connectionId: 'c1' });
  return { engine, calls, dir };
}

function loadControllerModule(setup = null) {
  const sandbox = { globalThis: null, setTimeout, clearTimeout };
  sandbox.globalThis = sandbox;
  setup?.(sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'lab', 'lab-workspace-bot-state.js'), 'utf8'), sandbox);
  return sandbox.__agyLabUi;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('Bot request lifecycle rejects invalid targets before writing and keeps same-tool pairing metadata', async t => {
  const gate = deferred();
  let genCount = 0;
  const { engine, calls } = engineFixture(t, async ({ onChunk }) => {
    if (genCount++ === 0) {
      onChunk({ candidates: [{ content: { parts: [{ text: '先执行' }] } }] });
      onChunk({ candidates: [{ content: { parts: [{ functionCall: { name: 'get_quota_overview', args: { token: 'secret-token-value' } } }] } }] });
      await gate.promise;
      return;
    }
    onChunk({ candidates: [{ content: { parts: [{ text: '完成' }] } }] });
  });
  const events = [];
  engine.onEvent(ev => events.push({ ...ev, activeAtEnd: ev.type === 'request_end' ? engine.getState().activeRequest : undefined }));
  const initial = engine.getState();
  await assert.rejects(() => engine.sendMessage({ text: 'bad', sessionId: 'does-not-exist' }), /未找到该对话/);
  assert.equal(engine.getState().messages.length, initial.messages.length);

  const first = engine.sendMessage({ text: '第一次', sessionId: initial.activeSessionId, requestId: 'req-1' });
  await new Promise(setImmediate);
  await assert.rejects(() => engine.sendMessage({ text: '重复', sessionId: initial.activeSessionId, requestId: 'req-2' }), /生成中的回复/);
  assert.equal(engine.getState().messages.filter(m => m.role === 'user').length, 1, 'duplicate must not enter history');
  assert.throws(() => engine.clearHistory(initial.activeSessionId), /生成中的回复/);
  assert.throws(() => engine.switchSession(initial.activeSessionId), /生成中的回复/);
  assert.equal(engine.abort({}).aborted, false);
  const badAbort = engine.abort({});
  assert.equal(badAbort.aborted, false);
  const wrongAbort = engine.abort({ sessionId: initial.activeSessionId, requestId: 'other' });
  assert.equal(wrongAbort.aborted, false);
  gate.resolve();
  await first;
  const endEvent = events.find(e => e.type === 'request_end');
  assert.equal(endEvent.activeAtEnd, null, 'request_end must publish after active snapshot clears');
  const toolCall = events.find(e => e.type === 'tool_call');
  const toolResult = events.find(e => e.type === 'tool_result' && e.toolCallId === toolCall.toolCallId);
  assert.ok(toolCall && toolResult, 'tool call and result use matching sequence');
  assert.equal(toolCall.source, 'bot');
  assert.equal(toolCall.channel, 'desktop');
  assert.equal(toolCall.requestId, 'req-1');
  assert.equal(toolCall.sessionId, initial.activeSessionId);
  assert.ok(toolCall.toolCallId >= 1);
  assert.ok(!JSON.stringify(toolCall).includes('secret-token-value'));
  assert.equal(calls.length, 2, 'tool round + final model round counted separately');
});

test('Bot abort keeps occupancy until stop settles and late target stop never cancels a new request', async t => {
  let release;
  const { engine } = engineFixture(t, ({ signal, onChunk }) => new Promise((resolve, reject) => {
    release = () => {
      onChunk({ candidates: [{ content: { parts: [{ text: '部分内容' }] } }] });
      resolve();
    };
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
  }));
  const sid = engine.getState().activeSessionId;
  const pending = engine.sendMessage({ text: '长回复', sessionId: sid, requestId: 'r-old' });
  await new Promise(setImmediate);
  const stopped = engine.abort({ sessionId: sid, requestId: 'r-old' });
  assert.equal(stopped.aborted, true);
  assert.equal(engine.getState().activeRequest.requestId, 'r-old', 'occupancy persists until generation finalizes');
  const result = await pending;
  assert.equal(result.aborted, true);
  assert.match(result.reply, /已停止生成/);
  assert.equal(engine.getState().activeRequest, null);
  const nextPromise = engine.sendMessage({ text: '新请求', sessionId: sid, requestId: 'r-new' });
  assert.equal(engine.abort({ sessionId: sid, requestId: 'r-old' }).aborted, false);
  await new Promise(setImmediate);
  release();
  await nextPromise;
});

test('workspace controller subscribes before snapshot, isolates events, coalesces frames and releases on close', async () => {
  const rafQueue = [];
  const ui = loadControllerModule(sandbox => {
    sandbox.requestAnimationFrame = fn => { rafQueue.push(fn); return rafQueue.length; };
    sandbox.cancelAnimationFrame = () => {};
  });
  let listener = null;
  let activeSubs = 0;
  let revision = 3;
  let state = {
    revision,
    config: { connectionId: 'c1' },
    connections: [{ id: 'c1', name: 'Fake' }],
    activeSessionId: 's1',
    sessions: [{ id: 's1', title: '主对话' }],
    messages: [],
    events: [],
    activeRequest: null,
  };
  let resolveState;
  let stateCalls = 0;
  const refreshGate = deferred();
  const sendGate = deferred();
  const api = {
    onBotEvent(fn) { listener = fn; activeSubs += 1; return () => { listener = null; activeSubs -= 1; }; },
    botState() {
      stateCalls += 1;
      if (stateCalls === 1) return new Promise(resolve => { resolveState = resolve; });
      if (stateCalls === 2) return refreshGate.promise;
      return Promise.resolve({ ...state, revision: state.revision });
    },
    botSend: () => sendGate.promise,
    botAbort: async () => ({ aborted: true, requestId: 'req-1', sessionId: 's1' }),
    botClear: async id => ({ ...state, messages: [] }),
  };
  let latest = null;
  const controller = ui.createBotWorkspaceController({ api, onSnapshot: s => { latest = s; } });
  try {
    const starting = controller.start();
    assert.equal(activeSubs, 1, 'subscription must exist before botState resolves');
    resolveState(state);
    await starting;
    assert.equal(latest.activeSessionId, 's1');

    // Remote and wrong-request tool events cannot mutate the active request.
    listener({ source: 'bot', channel: 'remote', sessionId: null, requestId: 'remote-1', type: 'tool_call', name: 'quota' });
    assert.equal(latest.liveStep, null);

    const send = controller.send('你好', { sessionId: 's1', requestId: 'req-1' });
    assert.equal(send.ok, true);
    assert.equal(controller.send('重复', { sessionId: 's1', requestId: 'req-2' }).ok, false);
    listener({ source: 'bot', channel: 'desktop', sessionId: 's1', requestId: 'req-1', type: 'request_start', status: 'connecting', revision: 4 });
    listener({ source: 'bot', channel: 'desktop', sessionId: 's1', requestId: 'req-1', type: 'stream_delta', delta: '甲', revision: 5 });
    listener({ source: 'bot', channel: 'desktop', sessionId: 's1', requestId: 'req-1', type: 'stream_delta', delta: '乙', revision: 6 });
    listener({ source: 'bot', channel: 'desktop', sessionId: 's1', requestId: 'req-other', type: 'stream_delta', delta: '错', revision: 7 });
    // A stale start-triggered snapshot arriving after newer deltas must not roll back progress.
    refreshGate.resolve({ ...state, revision: 4, activeRequest: { channel: 'desktop', requestId: 'req-1', sessionId: 's1', status: 'connecting', partial: '' } });
    await new Promise(setImmediate);
    controller.flush();
    assert.equal(latest.streamingText, '甲乙');
    const rafCall = rafQueue.shift();
    if (rafCall) rafCall();
    assert.equal(latest.streamingText, '甲乙');
    const stopResult = await controller.stop();
    assert.equal(stopResult.aborted, true);

    state = {
      ...state, revision: 9,
      messages: [...state.messages, { role: 'user', text: '你好', requestId: 'req-1' }, { role: 'assistant', text: '最终回复', requestId: 'req-1' }],
    };
    listener({ source: 'bot', channel: 'desktop', sessionId: 's1', requestId: 'req-1', type: 'request_end', status: 'completed', revision: 9 });
    await controller.refresh();
    controller.flush();
    assert.equal(latest.sending, false);
    assert.equal(latest.streamingText, '');
    assert.match(latest.messages.at(-1).text, /最终回复/);
    // A late event from the finished request cannot mutate or cancel the next one.
    assert.equal(controller.send('下一轮', { sessionId: 's1', requestId: 'req-new' }).ok, true);
    listener({ source: 'bot', channel: 'desktop', sessionId: 's1', requestId: 'req-1', type: 'request_end', status: 'error', error: 'old', revision: 10 });
    controller.flush();
    assert.equal(latest.sending, true);
    assert.equal(latest.activeRequest.requestId, 'req-new');
    assert.equal(latest.errorMsg, '');
    sendGate.resolve({ reply: '最终回复', requestId: 'req-1' });
    await new Promise(setImmediate);

    // An older snapshot must never roll the state backward.
    const beforeOld = latest.revision;
    controller.replaceState({ ...state, revision: 1, messages: [] });
    assert.ok(latest.revision >= beforeOld);
    assert.ok(latest.messages.length > 0);
  } finally {
    controller.dispose();
  }
  assert.equal(activeSubs, 0);

  // Repeated open/close cycles return to the subscription baseline.
  for (let i = 0; i < 20; i++) {
    const c = ui.createBotWorkspaceController({ api: { onBotEvent: fn => { activeSubs += 1; return () => { activeSubs -= 1; }; }, botState: async () => state } });
    await c.start();
    c.dispose();
  }
  assert.equal(activeSubs, 0);
});

test('failed Bot request restores only its own draft and never overwrites newer input', async () => {
  const ui = loadControllerModule();
  let listener;
  let rejectSend;
  const base = {
    revision: 1, config: { connectionId: 'c1' }, connections: [{ id: 'c1', name: 'Fake' }],
    activeSessionId: 's1', sessions: [{ id: 's1', title: '主对话' }], messages: [], events: [], activeRequest: null,
  };
  const controller = ui.createBotWorkspaceController({
    api: {
      onBotEvent: fn => { listener = fn; return () => {}; },
      botState: async () => base,
      botSend: () => new Promise((_, reject) => { rejectSend = reject; }),
    },
  });
  await controller.start();
  const res = controller.send('不要丢', { sessionId: 's1', requestId: 'req-fail' });
  assert.equal(res.ok, true);
  rejectSend(new Error('model down'));
  await new Promise(setImmediate);
  controller.flush();
  assert.equal(controller.getDraft('s1'), '不要丢');
  assert.equal(controller.getSnapshot().errorMsg, 'model down');
  // A newer draft wins if the user typed before the late failure arrived.
  controller.setDraft('s1', '新的输入');
  listener({ source: 'bot', channel: 'desktop', sessionId: 's1', requestId: 'req-fail', type: 'request_end', status: 'error', error: '失败', revision: 5 });
  assert.equal(controller.getDraft('s1'), '新的输入');
  controller.dispose();
});

const INSTALLED_RENDERER = '/Applications/Antigravity.app/Contents/Resources/bin/language_server';
function hasTargetRenderer() {
  if (!fs.existsSync(INSTALLED_RENDERER)) return false;
  try {
    const asar = require('@electron/asar');
    const pkg = JSON.parse(asar.extractFile('/Applications/Antigravity.app/Contents/Resources/app.asar', 'package.json'));
    return pkg.version === '2.43.1';
  } catch { return false; }
}

test('native Bot conversation transform fails safely when anchors are absent', async () => {
  const mod = await import('../scripts/powertools_bot_conversation.mjs');
  assert.throws(() => mod.injectBotConversation('(function(){"use strict";var x=1;})'), /anchor/);
  const pickerOnly = mod.BOT_PICKER_ANCHORS.join('\n');
  assert.equal(mod.validateBotPickerSource(pickerOnly), true);
  assert.throws(() => mod.validateBotPickerSource(pickerOnly.replace('var zCd=', 'var xd=')), /anchor count 0/);
  assert.throws(() => mod.validateBotPickerSource(`${pickerOnly}\n${mod.BOT_PICKER_ANCHORS[0]}`), /anchor count 2/);
  assert.throws(() => mod.validateBotPickerSource(''), /anchor count 0/);
});

test('native Bot conversation core forwards contextUsageIndicator without touching picker anchors', async () => {
  const mod = await import('../scripts/powertools_bot_conversation.mjs');
  assert.equal((mod.BOT_CORE.match(/contextUsageIndicator/g) || []).length, 2);
  assert.match(mod.BOT_CORE, /feedbackBanner:null,aboveContent:null,contextUsageIndicator:labBot\.contextUsageIndicator\?\?null/);
  assert.ok(mod.BOT_PICKER_ANCHORS.some(anchor => anchor.startsWith('I.createElement(fCd,{placement:')));
  assert.equal(mod.BOT_PICKER_ANCHORS.some(anchor => anchor.includes('contextUsageIndicator')), false);
});

test('real 2.43.1 Jve/Fve/Ive/ohe reuse and isolation (local binary available)', {
  skip: !hasTargetRenderer(),
}, async t => {
  const { spawnSync } = require('node:child_process');
  const py = `
import json,mmap,zlib,sys
sys.path.insert(0,'scripts')
import renderer_patch as p
path='/Applications/Antigravity.app/Contents/Resources/bin/language_server'
with open(path,'rb') as f:
 b=mmap.mmap(f.fileno(),0,access=mmap.ACCESS_READ)
 _,_,o,n=p.find_renderer(b)
 src=zlib.decompress(b[o:o+n],-15).decode()
out=p.patch_source(src,powertools_scope_bridge=True,compact_model_labels=True,bot_preview=True)
import subprocess
# The release gate must win even when the preview environment is set.
assert '__LabBotPortalHost' not in out
# Exercise the isolated transform on the in-memory fixture, not the release bundle.
transform="""import {readFileSync} from 'node:fs';
import {injectBotConversation} from './scripts/powertools_bot_conversation.mjs';
const source=readFileSync(0,'utf8');
const end=source.lastIndexOf('}).call(this);');
if(end<0) throw new Error('missing renderer suffix');
process.stdout.write(injectBotConversation(source.slice(0,end))+source.slice(end));"""
out=subprocess.run(['node','--input-type=module','-e',transform],input=out,text=True,capture_output=True,check=True).stdout
chk=subprocess.run(['node','--check'],input=out,text=True,capture_output=True)
assert chk.returncode==0, chk.stderr[:1200]
assert '__LabBotPortalHost' in out and out.index('function __LabBotCreateCapability') < out.rindex('}).call(this)')
assert '2.43.1-bot-2' in out and 'data-agy-lab-bot-picker' in out and 'locked:!!labBot.sending' in out
i=out.index('var Jve=({cascadeId:a,disableFocusOnBgClick:b,isBestOfNMode:c,errorCard:d,__agyLabBot:__bot')
j=out.index(',Gve={paddingLeft:',i)
jve=out[i:j]
i=out.index('var Ive=({effectiveCascadeId:a,isLoading:b,hideModelSelector:c,labBot:__bot')
j=out.index(',Fve=({cascadeId:a,isBestOfNMode',i)
ive=out[i:j]
i=out.index(',Fve=({cascadeId:a,isBestOfNMode')
j=out.index(',$3=I.memo(a=>{var b=a.cascadeId',i)
fve=out[i+1:j]
i=out.index('function __LabBotCreateCapability(){')
j=out.index('var __LabBotPortalState=',i)
k=out.index('};',j)+2
core=out[i:k]
assert 'labBot:__bot' in fve and '__LabBotProp===__LabBotEditor' in out
assert out.count('fCd=a=>{var {setSelectedModel:')==1
assert out.count('function wCd(a){return[{name:"Recommended",groups:[{groupName:"",options:a}]}]}')==1
assert out.count('var zCd=async()=>{};')==1
i=out.index('fCd=a=>{var {setSelectedModel:')
j=out.index(';var gCd=',i)
fcd='var '+out[i:j]+';'
i=out.index('function wCd(a){return[{name:"Recommended",groups:[{groupName:"",options:a}]}]}')
j=out.index('function xCd(',i)
wcd=out[i:j]
zcd='var zCd=async()=>{};'
i=out.index('modelOptions:(a.__agyLabBotPicker===__LabBotEditor||agyLabSetLiveModels(a.modelOptions),a.modelOptions),selectedModel:a.selectedModel')
j=out.index(',a.modelOptions),selectedModel:',i)
tpc_guard=out[i+len('modelOptions:('):j]
print(json.dumps({'jve':jve,'ive':ive,'fve':fve,'core':core,'fcd':fcd,'wcd':wcd,'zcd':zcd,'tpcGuard':tpc_guard}))
`;
  const pyres = spawnSync('python3', ['-c', py], { cwd: path.join(__dirname, '..'), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  assert.equal(pyres.status, 0, pyres.stderr || 'python renderer extraction failed');
  const parts = JSON.parse(pyres.stdout);

  const events = [];
  const fakeNode = (type, props, ...children) => {
    const merged = { ...(props || {}) };
    if (children.length) merged.children = children.length === 1 ? children[0] : children;
    return { type, props: merged };
  };
  const React = {
    createElement: fakeNode,
    Fragment: 'Fragment',
    isValidElement: v => Boolean(v && typeof v === 'object' && 'props' in v),
    useRef: v => ({ current: v }),
    createRef: () => ({ current: null }),
    useState: v => [typeof v === 'function' ? v() : v, () => {}],
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useEffect: fn => { const cleanup = fn(); if (typeof cleanup === 'function') events.push(cleanup); },
    useContext: ctx => ctx?._value || {},
    useLayoutEffect: fn => { fn(); },
  };
  const portalTargets = [];
  const openedUrls = [];
  let qveProps = null;
  let abdProps = null;
  let oheProps = null;
  const readonlyValues = [];
  const throwProbe = name => () => { throw new Error(`ordinary path probe called: ${name}`); };
  const N = {
    CortexStepType: { USER_INPUT: 1, PLANNER_RESPONSE: 2 },
    CortexStepStatus: { DONE: 3, RUNNING: 4 },
    CascadeRunStatus: { IDLE: 0, RUNNING: 1 },
    CortexStepUserInputSchema: {}, CortexStepPlannerResponseSchema: {},
  };
  const ctx = {
    I: React, Cn: { createPortal: (el, dest) => { portalTargets.push(dest); return { portal: el, dest }; } },
    N, Bc: (_schema, val) => val, wda: fake => ({ ...fake, totalStepsLength: fake.steps.length, stepsInSlice: fake.steps }),
    iK: { _value: { base: true }, Provider: { provider: 'iK' } }, oM: { Provider: { provider: 'oM' } },
    qLe: 'qLe', I9d: 'I9d', use: 'Dock', W1: 'NativeMarkdown', k0: 'NativeK0',
    eRb: () => ({}), Acc: () => ({}),
    qve: props => { qveProps = props; return props.renderChildren(true, { current: null }, true, () => {}, () => {}); },
    aBd: props => { abdProps = props; return null; },
    ohe: props => { oheProps = props; return null; },
    sj: (...a) => a.filter(Boolean).join(' '), vcc: () => 0, g_: '720px', Gve: {},
    Dve: () => ({ reservePx: 0, gutterReservePx: 0, container: {}, scrollArea: {}, autoScrollViewport: {}, bottomGradient: {}, scrollToBottomButton: {} }),
    hue: () => undefined, iue: props => null,
    ezd: throwProbe('ezd'), Tpe: throwProbe('Tpe'), d4b: throwProbe('d4b'), wk: throwProbe('wk'), e1: throwProbe('e1'),
    Wfd: throwProbe('Wfd'), Sfd: throwProbe('Sfd'), Q_: throwProbe('Q_'), pAa: throwProbe('pAa'), kve: throwProbe('kve'),
    zve: throwProbe('zve'), xve: throwProbe('xve'), jN: throwProbe('jN'), l6b: throwProbe('l6b'), BM: throwProbe('BM'),
    yue: throwProbe('yue'), zM: throwProbe('zM'), Tl: throwProbe('Tl'), zAd: throwProbe('zAd'), SJ: throwProbe('SJ'),
    Eve: throwProbe('Eve'), m6d: throwProbe('m6d'), a2: throwProbe('a2'), sue: throwProbe('sue'), S$d: throwProbe('S$d'),
    Yue: throwProbe('Yue'), lue: throwProbe('lue'), Hve: throwProbe('Hve'), fve: throwProbe('fve'), wve: throwProbe('wve'),
    tce: throwProbe('tce'), Xue: throwProbe('Xue'), fue: throwProbe('fue'), Kve: throwProbe('Kve'), nId: throwProbe('nId'),
    mte: throwProbe('mte'), bue: throwProbe('bue'), cue: throwProbe('cue'), window: { open: url => openedUrls.push(url) },
    SM: 'NativeMenuButton', cy: 'NativeIcon', URL, globalThis: null, console,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  // Install readonly context capture.
  ctx.iK.Provider = { provider: 'iK', _capture: v => { readonlyValues.push(v); } };
  vm.runInContext(parts.jve, ctx);
  vm.runInContext(parts.ive, ctx);
  vm.runInContext('var ' + parts.fve + ';', ctx);
  vm.runInContext(parts.core, ctx);
  // Portal host registers capability from component effect.
  React.useEffect = fn => { const cleanup = fn(); if (typeof cleanup === 'function') events.push(cleanup); return cleanup; };
  // React useState setter should re-render? Not needed for single capability injection.
  vm.runInContext('__LabBotPortalHost()', ctx);
  const cap = ctx.__agyLabBotConversation;
  assert.equal(cap.version, '2.43.1-bot-2');
  const cleanupPortal = cap.mountPortal({ id: 'target' }, { element: 'workspace' });
  vm.runInContext('__LabBotPortalHost()', ctx);
  assert.ok(portalTargets.some(t => t && t.id === 'target'), 'host renders portal into target');
  cleanupPortal();

  const calls = { sent: [], stopped: 0, cleared: 0, drafts: [], updates: [], managed: 0 };
  ctx.__agyLabUi = {};
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'lab', 'lab-workspace-native-conversation.js'), 'utf8'), ctx);
  const NativeBotConversation = ctx.__agyLabUi.createNativeBotConversation({ R: React, h: fakeNode, ToolTraceBlock: 'ToolTrace' });
  assert.equal(typeof NativeBotConversation, 'function');
  const controller = {
    getDraft: id => (id === 's1' ? '草稿' : ''),
    setDraft: (_id, text) => calls.drafts.push(text),
    updateConfig: async patch => { calls.updates.push(patch); return { ok: true }; },
    send: text => { calls.sent.push(text); return { ok: true }; },
    stop: () => { calls.stopped += 1; },
  };
  const connectionList = [
    { id: 'c1', name: 'deepseek-v4.1-flash', baseUrl: 'https://api.deepseek.com/v1' },
    {
      id: 'c2', name: 'deepseek-v4.1-flash', baseUrl: 'https://openrouter.ai/api/v1',
      iconDetails: { uri: 'data:image/svg+xml;base64,AA==', darkUri: 'data:image/svg+xml;base64,AA==' },
    },
  ];
  const usageMarker = { type: 'UsageHost', props: { marker: true } };
  const outerNode = NativeBotConversation({
    controller,
    usageIndicator: usageMarker,
    snapshot: {
      activeSessionId: 's1',
      messages: [
        { role: 'user', text: '问题', requestId: 'r1' },
        { role: 'assistant', text: '答案', requestId: 'r1', toolTrace: [{ name: 'get_quota_overview', ok: true }] },
      ],
      pendingUserText: '', streamingText: '', liveToolTrace: [], liveStep: null, sending: false,
      connections: connectionList, config: { connectionId: 'c2' }, restoreDraft: null,
    },
    api: {},
    txt: zh => zh,
    onManageModels: () => { calls.managed += 1; },
  });
  const labBot = outerNode.props.labBot;
  assert.equal(labBot.modelSelector, undefined, 'adapter must pass picker data, not a generic menu');
  const pickerOptions = labBot.modelPicker.options;
  assert.deepEqual(Array.from(pickerOptions, option => option.label), [
    '仅命令模式',
    'deepseek-v4.1-flash · api.deepseek.com',
    'deepseek-v4.1-flash · openrouter.ai',
  ]);
  assert.equal(labBot.modelPicker.selected, pickerOptions[2]);
  const root = outerNode.type(outerNode.props);
  vm.runInContext(parts.fcd, ctx);
  vm.runInContext(parts.wcd, ctx);
  vm.runInContext(parts.zcd, ctx);
  const busyEditor = ctx.__LabBotEditor({ labBot: { ...labBot, sending: true }, dockRef: { current: null } });
  const busyOhe = busyEditor.props.children;
  assert.equal(busyOhe.type, ctx.ohe);
  assert.equal(busyOhe.props.modelSelector.props.children.props.locked, true);
  assert.equal(busyOhe.props.modelSelector.props.children.props.__agyLabBotPicker, ctx.__LabBotEditor);
  const seen = { Jve: 0, Fve: 0, Ive: 0, qve: 0, aBd: 0, ohe: 0 };
  function visit(node, depth = 0) {
    if (node == null || typeof node !== 'object' || depth > 80) return;
    if (Array.isArray(node)) { node.forEach(n => visit(n, depth + 1)); return; }
    if (node.type === ctx.iK.Provider) {
      if (typeof ctx.iK.Provider._capture === 'function') ctx.iK.Provider._capture(node.props.value);
      return visit(node.props.children, depth + 1);
    }
    if (node.type === ctx.oM.Provider) return visit(node.props.children, depth + 1);
    if (node.type === ctx.ohe) { seen.ohe += 1; oheProps = node.props; return; }
    if (node.type === ctx.aBd) { seen.aBd += 1; abdProps = node.props; return; }
    if (node.type === ctx.qve) { seen.qve += 1; qveProps = node.props; return visit(node.type(node.props), depth + 1); }
    if (typeof node.type === 'function') {
      const name = node.type.name;
      if (name === 'Jve') seen.Jve += 1;
      if (name === 'Fve') seen.Fve += 1;
      if (name === 'Ive') seen.Ive += 1;
      if (/^(Eve|m6d|a2|sue|lue|Hve|fve|wve|Xue|fue|Kve|nId|mte|bue|cue)$/.test(name) || name === 'bound __labThrow' || node.type.toString().includes('ordinary path probe')) {
        throw new Error('ordinary component should not render in Bot mode');
      }
      if (/^(__LabBot|Ree$)/.test(name) || ['Jve', 'Fve', 'Ive'].includes(name)) {
        return visit(node.type(node.props), depth + 1);
      }
      throw new Error(`unexpected rendered component ${name || 'anonymous'}`);
    }
    if (node.props && node.props.children !== undefined) {
      return visit(node.props.children, depth + 1);
    }
  }
  visit(root);
  assert.deepEqual(seen, { Jve: 1, Fve: 1, Ive: 1, qve: 1, aBd: 1, ohe: 1 }, 'must execute actual patched native components');
  assert.equal(oheProps.__agyLabBotEditor, ctx.__LabBotEditor);
  assert.equal(oheProps.labBot, undefined, 'ordinary public labBot prop must not unlock Bot mode');
  assert.equal(oheProps.conversationCapabilities.fileAttachments, false);
  assert.equal(oheProps.conversationCapabilities.voice, false);
  assert.equal(oheProps.draftScopeKey, 'agy-lab-bot:s1');
  assert.equal(oheProps.initialContent, '草稿');
  assert.equal(oheProps.isSignedIn, undefined, 'must not fake AGY sign-in');
  assert.equal(oheProps.hasQuotaOrCredits, false);
  assert.equal(oheProps.contextUsageIndicator, usageMarker, 'native composer forwards the Bot usage indicator slot');
  const selectorNode = oheProps.modelSelector;
  assert.equal(selectorNode.type, 'div');
  assert.equal(selectorNode.props.className, 'min-w-0 no-focus-agent-input');
  assert.equal(selectorNode.props['data-agy-lab-bot-picker'], 'true');
  assert.equal(selectorNode.props['data-open'], 'false');
  const pickerElement = selectorNode.props.children;
  assert.equal(pickerElement.type, ctx.fCd, 'composer must render the actual native fCd picker');
  assert.equal(pickerElement.props.modelOptions, pickerOptions);
  assert.equal(pickerElement.props.selectedModel, pickerOptions[2]);
  assert.equal(pickerElement.props.registerShortcut, false);
  assert.equal(pickerElement.props.enableVeLogging, false);
  assert.equal(pickerElement.props.hidePlanAndUsage, true);
  assert.equal(pickerElement.props.disableModePresets, true);
  assert.equal(pickerElement.props.locked, false);
  assert.equal(pickerElement.props.__agyLabBotPicker, ctx.__LabBotEditor);
  assert.equal(pickerElement.props.triggerVariant, undefined);
  assert.equal(pickerElement.props.orchestratorPick, undefined);

  let shortcutCalls = [];
  ctx.jN = (...args) => shortcutCalls.push(args);
  ctx.TPc = 'NativeTPc'; ctx.PM = 'NativePopover'; ctx.QM = 'NativeSlot';
  ctx.qBd = 'NativeTrigger'; ctx.eCd = 'NativePanel';
  ctx.dCd = placement => (placement === 'top-start' ? { side: 'top', align: 'start' } : { side: 'bottom', align: 'start' });
  let pickerClosed = false;
  const pickerTree = ctx.fCd({ ...pickerElement.props, open: true, setIsOpen: value => { pickerClosed = value === false; } });
  const findTree = (node, predicate, found = []) => {
    if (!node || typeof node !== 'object') return found;
    if (Array.isArray(node)) { node.forEach(child => findTree(child, predicate, found)); return found; }
    if (predicate(node)) found.push(node);
    if (node.props?.children) findTree(node.props.children, predicate, found);
    return found;
  };
  assert.equal(pickerTree.type, 'NativeTPc', 'native fCd must render its TPc provider');
  assert.equal(pickerTree.props.modelOptions, pickerOptions);
  assert.equal(pickerTree.props.refreshModels, ctx.zCd);
  assert.equal(pickerTree.props.placement, 'top-start');
  assert.equal(pickerTree.props.modelSorts[0].name, 'Recommended');
  assert.equal(pickerTree.props.modelSorts[0].groups[0].options, pickerOptions);
  assert.equal(findTree(pickerTree, node => node.type === 'NativePopover').length, 1);
  const trigger = findTree(pickerTree, node => node.type === 'NativeTrigger');
  assert.equal(trigger.length, 1, 'native fCd must render the native qBd trigger');
  assert.equal(trigger[0].props['data-agy-lab-bot-picker-trigger'], 'true');
  assert.equal(trigger[0].props.testId, undefined, 'must keep native default composer trigger test id');
  assert.equal(findTree(pickerTree, node => node.type === 'NativePanel').length, 1, 'native fCd must render eCd menu');
  assert.ok(shortcutCalls.length > 0);
  assert.ok(shortcutCalls.every(args => args[0] === undefined), 'Bot must not register native shortcut on ordinary path');
  const footer = pickerElement.props.footerExtra;
  assert.equal(footer.type, 'NativeMenuButton');
  assert.equal(footer.props['data-testid'], 'model-selector-manage-api-key');
  footer.props.onClick();
  assert.equal(calls.managed, 1);
  assert.equal(calls.updates.length, 0);

  let lockedClosed = false;
  const lockedTree = ctx.fCd({
    ...pickerElement.props, open: true, locked: true,
    setIsOpen: value => { if (value === false) lockedClosed = true; },
  });
  assert.equal(lockedClosed, true, 'native fCd closes an open menu when Bot is busy');
  assert.equal(findTree(lockedTree, node => node.type === 'NativeTrigger')[0].props.locked, true);
  lockedTree.props.setSelectedModel(pickerOptions[1]);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.updates)), [], 'locked native picker must not submit a Bot choice');
  assert.equal(pickerClosed, false);

  pickerTree.props.setSelectedModel(pickerOptions[1]);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.updates)), [{ connectionId: 'c1' }]);
  assert.equal(pickerClosed, true, 'native fCd must close after selecting a Bot connection');
  assert.equal(parts.tpcGuard, 'a.__agyLabBotPicker===__LabBotEditor||agyLabSetLiveModels(a.modelOptions)');
  const guard = vm.runInNewContext(`(()=>{let calls=0;const agyLabSetLiveModels=()=>{calls++};const __LabBotEditor=function(){};const check=a=>(${parts.tpcGuard});const bot={__agyLabBotPicker:__LabBotEditor,modelOptions:['bot']};const ordinary={modelOptions:['ordinary']};return [check(bot),calls,check(ordinary),calls];})()`);
  assert.equal(guard[0], true);
  assert.equal(guard[1], 0, 'Bot must skip global model-catalogue publication');
  assert.equal(guard[2], undefined);
  assert.equal(guard[3], 1, 'ordinary publication remains active when not using the Bot picker');
  const clearSpy = () => { calls.cleared += 1; };
  oheProps.handleSubmit([{ chunk: { case: 'text', value: ' 你好 ' } }], [], clearSpy);
  assert.deepEqual(calls.sent, ['你好']);
  assert.equal(calls.cleared, 1);
  oheProps.handleSubmit([{ chunk: { case: 'text', value: '带附件' } }], [{ name: 'a' }], clearSpy);
  assert.equal(calls.sent.length, 1);
  assert.equal(calls.cleared, 1);
  oheProps.cancelInvocation();
  assert.equal(calls.stopped, 1);
  oheProps.onPromptTextChange('新草稿');
  assert.deepEqual(calls.drafts, ['新草稿']);
  assert.ok(qveProps, 'qve native scroll viewport is used');
  assert.equal(qveProps.scrollPersistence, undefined);
  assert.equal(qveProps.key, 's1');
  assert.ok(abdProps, 'aBd native message list is used');
  assert.equal(abdProps.trajectorySlice.totalStepsLength, 2);
  assert.equal(abdProps.trajectorySlice.cascadeId, '');
  assert.equal(abdProps.pendingAgentMessages.length, 0);
  assert.ok(readonlyValues.length > 0);
  const ro = readonlyValues[readonlyValues.length - 1];
  assert.equal(ro.isHostReadOnly, true);
  assert.equal(ro.turnDiffsEnabled, false);
  const md = ro.renderers.markdown({ children: 'hello', stepIndex: 1 });
  const w1 = [];
  const findW1 = n => { if (!n || typeof n !== 'object') return; if (n.type === 'NativeMarkdown') w1.push(n); if (Array.isArray(n.props?.children)) n.props.children.forEach(findW1); };
  findW1(md);
  assert.equal(w1.length, 1);
  assert.equal(w1[0].props.disableImages, true);
  assert.equal(w1[0].props.disableBrowserPreview, true);
  assert.equal(w1[0].props.canOpenFileUri(), false);
  assert.equal(w1[0].props.onOpenUri('file:///etc/passwd'), true);
  assert.equal(openedUrls.length, 0);
  assert.equal(w1[0].props.onOpenUri('https://example.com/a'), true);
  assert.deepEqual(openedUrls, ['https://example.com/a']);
  assert.equal(ctx.__LabBotEditor !== undefined, true);

  // Host cleanup removes capability.
  for (const cleanup of events) cleanup();
  assert.equal(ctx.__agyLabBotConversation, undefined);
  assert.equal(portalTargets.length >= 1, true);
});
test('base preload allows Bot session controls and stop/clear commands', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'bundle_base.py'), 'utf8');
  for (const cmd of ['bot-abort', 'bot-clear', 'bot-new-session', 'bot-switch-session', 'bot-delete-session', 'bot-dismiss-events']) {
    assert.match(src, new RegExp(`'${cmd}'`));
  }
});
