// Bundle and adapt WhiteBr1ck/agy-powertools (MIT) into an isolated, zero-protocol-tampering
// AGY Lab build. Usage: node powertools_bundle.mjs <powertools-project> <renderer-main.js> <output-dir>
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { REMOVED_LIB_FILES, STUBBED_LIB_MODULES } from './powertools_stubs.mjs';

const REQUIRED_SOURCE_FILES = [
  'package.json',
  'LICENSE',
  'lib/native-host.mjs',
  'lib/native-cache.mjs',
  'lib/native-bindings.js',
  'lib/native-client.js',
  'lib/native-i18n.js',
  'lib/native-panels.js',
  'lib/native-ui.js',
  'lib/paths.mjs',
  'lib/proxy.mjs',
  'lib/session-parser.mjs',
  'lib/settings.mjs',
];

// Core structural signatures checked by lib/native-bindings.js at runtime.
// Failing at build time catches Antigravity renderer breaks early, matching zh_bundle.mjs.
const RENDERER_MARKERS = [
  'defaultOpen:',
  'matchTriggerWidth:',
  'disableMobileSheet:',
  'startDragTracking:',
  'popover-trigger-element',
  'arrowNavigable:',
  'tooltipPlace:',
  'secondaryAction:',
  'main-row-trigger',
  'CompactTooltipBaseUi',
  'sourceTrajectoryStepInfo?.stepIndex',
  'lookupCustomModelInfo',
  'getStepRendererConfig:',
  'onRenameClick:',
  'CascadeConfigSchema',
  'createFileRoute',
  '_dirtyElements',
];

const LAB_DISABLED_SETTINGS = Object.freeze({
  multiAccount: false,
  accountSwitcher: false,
  autoSwitchAccount: false,
  proxyEnabled: false,
  proxyUrl: '',
  macAutoRelaunch: false,
  autoCheckUpdates: false,
  autoInstallUpdates: false,
  bundledRules: false,
  externalSubagents: false,
  stageUpdates: false,
  efficientIO: false,
  contextLimit: 0,
  autoAllow: false,
  overviewCodexQuota: false,
  syncSshHosts: '',
  betaSidebarTitleTranslate: false,
  betaComposerPredict: false,
  betaThinkingEngine: 'free',
  betaAiModel: '',
  betaAiTranslateModel: '',
  betaAiPredictModel: '',
});

const LAB_DISABLED_SETTINGS_JS = JSON.stringify(LAB_DISABLED_SETTINGS);

function replaceOnce(source, expected, replacement, description) {
  const index = source.indexOf(expected);
  if (index < 0 || source.indexOf(expected, index + expected.length) >= 0) {
    throw new Error(`Agy Powertools adaptation anchor mismatch (${description})`);
  }
  return source.slice(0, index) + replacement + source.slice(index + expected.length);
}

async function patchFile(filePath, transform) {
  const original = await readFile(filePath, 'utf8');
  await writeFile(filePath, transform(original), 'utf8');
}

function checkRendererCompatibility(rendererSource) {
  const missing = RENDERER_MARKERS.filter(marker => !rendererSource.includes(marker));
  if (missing.length) {
    throw new Error(`Renderer is not compatible with Agy Powertools: ${missing.join(', ')}`);
  }
}

async function copyRuntimeTree(projectDir, outputDir) {
  const excluded = new Set([...REMOVED_LIB_FILES, ...Object.keys(STUBBED_LIB_MODULES)]);
  const libRoot = path.join(projectDir, 'lib');
  await rm(outputDir, { recursive: true, force: true });
  await mkdir(outputDir, { recursive: true });
  await cp(libRoot, path.join(outputDir, 'lib'), {
    recursive: true,
    dereference: false,
    filter: src => {
      const base = path.basename(src);
      if (base === '.DS_Store') return false;
      const rel = path.relative(libRoot, src);
      return !(rel && !rel.includes(path.sep) && excluded.has(rel));
    },
  });
  for (const [name, content] of Object.entries(STUBBED_LIB_MODULES)) {
    await writeFile(path.join(outputDir, 'lib', name), content, 'utf8');
  }
  for (const name of ['package.json', 'project.json', 'LICENSE']) {
    const src = path.join(projectDir, name);
    try {
      if ((await stat(src)).isFile()) await cp(src, path.join(outputDir, name));
    } catch (error) {
      if (name !== 'project.json' || error.code !== 'ENOENT') throw error;
    }
  }
  const cssDoc = path.join(projectDir, 'docs', 'CUSTOM_CSS.md');
  try {
    if ((await stat(cssDoc)).isFile()) {
      await mkdir(path.join(outputDir, 'docs'), { recursive: true });
      await cp(cssDoc, path.join(outputDir, 'docs', 'CUSTOM_CSS.md'));
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function adaptBackendModules(libDir) {
  await patchFile(path.join(libDir, 'paths.mjs'), src => {
    src = replaceOnce(
      src,
      '  if(env.ANTIGRAVITY_USER_DATA_DIR)return env.ANTIGRAVITY_USER_DATA_DIR;',
      '  if(env.ANTIGRAVITY_USER_DATA_DIR)return env.ANTIGRAVITY_USER_DATA_DIR;\n'
      + '  if(globalThis.__agyLabPowertoolsPaths?.userDataDir)return globalThis.__agyLabPowertoolsPaths.userDataDir;',
      'paths.mjs antigravityUserDataDir',
    );
    return replaceOnce(
      src,
      "export const pluginDataDir=()=>join(homedir(),'.gemini','antigravity','plugin_data','agy-powertools');",
      "export const pluginDataDir=()=>globalThis.__agyLabPowertoolsPaths?.dataDir||join(homedir(),'.gemini','antigravity','plugin_data','agy-powertools');",
      'paths.mjs pluginDataDir',
    );
  });

  await patchFile(path.join(libDir, 'session-parser.mjs'), src => replaceOnce(
    src,
    "export const getAppDataDir = () => process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');",
    "export const getAppDataDir = () => globalThis.__agyLabPowertoolsPaths?.appDataDir || process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');",
    'session-parser.mjs getAppDataDir',
  ));

  await patchFile(path.join(libDir, 'proxy.mjs'), src => replaceOnce(
    src,
    "    const settingsPath = join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools', 'settings.json');\n    if (existsSync(settingsPath)) {",
    "    const settingsPath = globalThis.__agyLabPowertoolsPaths ? '' : join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools', 'settings.json');\n    if (settingsPath && existsSync(settingsPath)) {",
    'proxy.mjs resolveEffectiveProxyConfig',
  ));

  await patchFile(path.join(libDir, 'settings.mjs'), src => {
    const enforce = `const labSafe = v => globalThis.__agyLabPowertoolsPaths ? { ...v, ...${LAB_DISABLED_SETTINGS_JS} } : v;`;
    src = replaceOnce(
      src,
      "    get() {\n      try { return normalizeSettings(existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}); }\n      catch { return normalizeSettings({}); }\n    },",
      `    get() {\n      ${enforce}\n      try { return labSafe(normalizeSettings(existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {})); }\n      catch { return labSafe(normalizeSettings({})); }\n    },`,
      'settings.mjs get',
    );
    return replaceOnce(
      src,
      '      const value = normalizeSettings({ ...this.get(), ...patch });',
      `      ${enforce}\n      const value = labSafe(normalizeSettings({ ...this.get(), ...patch }));`,
      'settings.mjs set',
    );
  });

  await patchFile(path.join(libDir, 'native-host.mjs'), src => {
    src = replaceOnce(
      src,
      'globalThis.__agyBundleHash=${JSON.stringify(bundleHash)};',
      'globalThis.__agyLabManaged=${JSON.stringify(Boolean(globalThis.__agyLabPowertoolsPaths))};\nglobalThis.__agyBundleHash=${JSON.stringify(bundleHash)};',
      'native-host.mjs nativeSource lab flag',
    );
    src = replaceOnce(
      src,
      "export function startNativeIntegration({ parseSessionData, portFile, dataDir = join(homedir(),'.gemini','antigravity','plugin_data','agy-powertools'), onStatus = console.log, onMissingDebugPort, onDebugPortReady, connect=connectCdp,discover=nativeDeclarations,",
      "export function startNativeIntegration({ parseSessionData, portFile, listTargets, labMode = false, dataDir = join(homedir(),'.gemini','antigravity','plugin_data','agy-powertools'), onStatus = console.log, onMissingDebugPort, onDebugPortReady, connect=connectCdp,discover=nativeDeclarations,",
      'native-host.mjs startNativeIntegration signature',
    );
    src = replaceOnce(
      src,
      '  const updateComponentSettings = (update, options) => updateInstalledComponentSettings({ home, pluginDir, dataDir }, settings, update, options);\n  let optionalComponentsMigrated = false;',
      '  const updateComponentSettings = (update, options) => labMode ? Promise.resolve(update()) : updateInstalledComponentSettings({ home, pluginDir, dataDir }, settings, update, options);\n  let optionalComponentsMigrated = Boolean(labMode);',
      'native-host.mjs updateComponentSettings',
    );
    src = replaceOnce(
      src,
      "    appDataDirGetter: () => env.ANTIGRAVITY_APP_DATA_DIR || join(resolvedHome, '.gemini', 'antigravity'),\n    settingsGetter: () => settings.get(),\n    quotaTracker: quota,\n    remoteBridge: remote,",
      "    appDataDirGetter: () => globalThis.__agyLabPowertoolsPaths?.appDataDir || env.ANTIGRAVITY_APP_DATA_DIR || join(resolvedHome, '.gemini', 'antigravity'),\n    settingsGetter: () => settings.get(),\n    quotaTracker: quota,\n    remoteBridge: labMode ? null : remote,",
      'native-host.mjs usageSync isolation',
    );
    src = replaceOnce(
      src,
      '  function pollCodexWorkerCompletion() {\n    if (!codexQuotaEnabled() || isRemoteSshEnvironment({ platform, env, wsl })) {',
      '  function pollCodexWorkerCompletion() {\n    if (labMode || !codexQuotaEnabled() || isRemoteSshEnvironment({ platform, env, wsl })) {',
      'native-host.mjs pollCodexWorkerCompletion',
    );
    const labRpcGuard = `        if (labMode && typeof request.method === 'string' && /^(?:accounts|proxy|launcher|update|external\\.workers|autoAllow)\\./.test(request.method)) {
          if (request.method === 'update.check' || request.method === 'update.autoCheck') reply = { status: 'current', version: pluginVersion, labManaged: true };
          else if (request.method === 'update.status') reply = { status: 'idle', labManaged: true };
          else if (request.method === 'update.dismiss' || request.method === 'update.localizeNotes') reply = { ok: true, notes: '', labManaged: true };
          else if (request.method === 'update.install') throw new Error('请通过 AGY Lab 内置更新功能检查和安装更新');
          else if (request.method === 'proxy.status') reply = { configured: false, active: false, mismatch: false, reason: 'disabled', isRemoteSsh: false, canRelaunch: false, relaunching: false, labManaged: true };
          else if (request.method.startsWith('proxy.')) reply = { ok: false, labManaged: true, error: 'AGY Lab 不支持 Powertools 独立代理' };
          else if (request.method.startsWith('launcher.')) reply = { ok: false, supported: false, installed: false, labManaged: true };
          else if (request.method === 'accounts.list' || request.method === 'accounts.syncActive') reply = { accounts: [], activeId: '', vaultSupported: false, labManaged: true };
          else if (request.method === 'accounts.autoSwitchCandidate') reply = { candidate: null, candidates: [], cooldownRemainingMs: 0, labManaged: true };
          else if (request.method.startsWith('accounts.')) throw new Error('请在 AGY Lab「账号与模型连接」中管理 Google 账号');
          else if (request.method.startsWith('autoAllow.')) reply = { ok: false, items: [], labManaged: true };
          else if (request.method === 'external.workers.list' || request.method === 'external.workers.status') reply = { ok: true, enabled: false, active: [], recent: [], workers: [], labManaged: true };
          else reply = { ok: false, enabled: false, labManaged: true, error: '请直接使用 AGY Lab 原生第三方模型与编排功能' };
        }
        else if (labMode && request.method === 'codexQuota.read') {
          reply = { codexQuota: null, labManaged: true };
        }
        else if (labMode && ['beta.providersList', 'beta.providerSave', 'beta.providerDelete', 'beta.aiListModels', 'beta.aiTest', 'beta.predictIntent', 'beta.abortPredict'].includes(request.method)) {
          reply = request.method === 'beta.providersList'
            ? { ok: true, providers: [], labManaged: true }
            : { ok: false, suggestion: '', skipped: true, labManaged: true, error: '自定义 AI 供应商已由 AGY Lab 原生模型连接管理替代' };
        }
        else if (request.method === 'state') {`;
    src = replaceOnce(src, "        if (request.method === 'state') {", labRpcGuard, 'native-host.mjs labMode RPC guard');
    src = replaceOnce(
      src,
      '            forceSsh: request.forceSsh !== false,',
      '            forceSsh: !labMode && request.forceSsh !== false,',
      'native-host.mjs sync.run disable SSH',
    );
    src = replaceOnce(
      src,
      `      const port = Number(readFileSync(activePortFile, 'utf8').split('\\n')[0]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('调试端口不可用');
      let targets;
      let directErr = null;
      if (!usingWslBridge) {`,
      `      let targets;
      if (typeof listTargets === 'function') {
        targets = await listTargets();
      } else {
      const port = Number(readFileSync(activePortFile, 'utf8').split('\\n')[0]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('调试端口不可用');
      let directErr = null;
      if (!usingWslBridge) {`,
      'native-host.mjs poll listTargets start',
    );
    src = replaceOnce(
      src,
      "      if (!Array.isArray(targets)) throw new Error('调试接口返回格式异常');",
      "      }\n      if (!Array.isArray(targets)) throw new Error('调试接口返回格式异常');",
      'native-host.mjs poll listTargets end',
    );
    return replaceOnce(
      src,
      '      const hubs = targets.filter(t => isHubTarget(t) || (isLoopbackHttpsPage(t) && clients.get(t.id)?.origin === new URL(t.url).origin));',
      '      const hubs = targets.filter(t => (labMode && isLoopbackHttpsPage(t)) || isHubTarget(t) || (isLoopbackHttpsPage(t) && clients.get(t.id)?.origin === new URL(t.url).origin));',
      'native-host.mjs hubs filter',
    );
  });
}

async function adaptFrontendModules(libDir) {
  // Zero outgoing CascadeConfig mutation & no side-question fork bypass.
  await patchFile(path.join(libDir, 'native-client.js'), src => {
    src = replaceOnce(
      src,
      '  function configureRequest(base) {\n    const config=tc(I.CascadeConfigSchema,base);',
      '  function configureRequest(base) {\n    if(globalThis.__agyLabManaged)return base;\n    const config=tc(I.CascadeConfigSchema,base);',
      'native-client.js configureRequest guard',
    );
    src = replaceOnce(
      src,
      '    const hasConfigOverride=contextLimit>0||stageUpdatesEnabled||efficientIOEnabled;',
      '    const hasConfigOverride=!globalThis.__agyLabManaged&&(contextLimit>0||stageUpdatesEnabled||efficientIOEnabled);',
      'native-client.js hasConfigOverride guard',
    );
    src = replaceOnce(
      src,
      '        const activeConfigOverride=runtimeEnabled&&(contextLimit>0||stageUpdatesEnabled||efficientIOEnabled);',
      '        const activeConfigOverride=!globalThis.__agyLabManaged&&runtimeEnabled&&(contextLimit>0||stageUpdatesEnabled||efficientIOEnabled);',
      'native-client.js activeConfigOverride guard',
    );
    src = replaceOnce(
      src,
      '  function setStageUpdates(enabled){\n    stageUpdatesEnabled=enabled===true;installRequestOverrides();',
      '  function setStageUpdates(enabled){\n    stageUpdatesEnabled=!globalThis.__agyLabManaged&&enabled===true;installRequestOverrides();',
      'native-client.js setStageUpdates guard',
    );
    return replaceOnce(
      src,
      '  async function fork(conversationId, stepIndex = -1, { exact = false, autoRename = true, allowSideQuestionFallback = true } = {}) {',
      '  async function fork(conversationId, stepIndex = -1, { exact = false, autoRename = true, allowSideQuestionFallback = true } = {}) {\n    if (globalThis.__agyLabManaged) allowSideQuestionFallback = false;',
      'native-client.js disable forkViaSideQuestion bypass',
    );
  });

  // Hide conflicting, redundant, and risky settings & replace About updater with MIT notice.
  await patchFile(path.join(libDir, 'native-panels.js'), src => {
    src = replaceOnce(
      src,
      "    const SETTINGS_CATS=['general','beams','features','accounts','system','beta'];",
      "    const SETTINGS_CATS=globalThis.__agyLabManaged?['general','beams','features','system','beta']:['general','beams','features','accounts','system','beta'];",
      'native-panels.js SETTINGS_CATS',
    );
    src = replaceOnce(
      src,
      "        ['accounts',text('账号与网络','Accounts & Proxy')],",
      "        ...(globalThis.__agyLabManaged?[]:[['accounts',text('账号与网络','Accounts & Proxy')]]),",
      'native-panels.js settingsCategories accounts tab',
    );
    src = replaceOnce(
      src,
      "                options.overviewQuota&&h('div',{key:'overviewCodexQuota',className:'pt-bubble-panel'},subToggle('overviewCodexQuota',codexQuotaLabel,codexQuotaDescription))",
      "                !globalThis.__agyLabManaged&&options.overviewQuota&&h('div',{key:'overviewCodexQuota',className:'pt-bubble-panel'},subToggle('overviewCodexQuota',codexQuotaLabel,codexQuotaDescription))",
      'native-panels.js hide overviewCodexQuota',
    );
    src = replaceOnce(
      src,
      "        h(UP,{label:text('启用多设备用量同步','Enable multi-device usage sync'),description:text('默认关闭。通过共享目录或 SSH 汇总多台设备的用量统计，不同步聊天内容。','Disabled by default. Merge usage stats across devices via a shared folder or SSH without syncing chat text.'),",
      "        h(UP,{label:text('启用多设备用量同步','Enable multi-device usage sync'),description:globalThis.__agyLabManaged?text('默认关闭。通过本地共享目录汇总多台设备的用量统计，不同步聊天内容。','Disabled by default. Merge usage stats across devices via a shared folder without syncing chat text.'):text('默认关闭。通过共享目录或 SSH 汇总多台设备的用量统计，不同步聊天内容。','Disabled by default. Merge usage stats across devices via a shared folder or SSH without syncing chat text.'),",
      'native-panels.js sync description',
    );
    src = replaceOnce(
      src,
      "          h('label',{className:'pt-proxy-field'},\n            h('div',{className:'pt-proxy-field-head'},\n              h('span',{className:'pt-proxy-field-label'},text('远端 SSH 主机（可选）','Remote SSH hosts (optional)')),",
      "          !globalThis.__agyLabManaged&&h('label',{className:'pt-proxy-field'},\n            h('div',{className:'pt-proxy-field-head'},\n              h('span',{className:'pt-proxy-field-label'},text('远端 SSH 主机（可选）','Remote SSH hosts (optional)')),",
      'native-panels.js hide syncSshHosts input',
    );
    src = replaceOnce(
      src,
      "          discoveredSshHosts.length>0&&h('div',{className:'pt-proxy-field','data-testid':'agy-sync-ssh-suggestions'},",
      "          !globalThis.__agyLabManaged&&discoveredSshHosts.length>0&&h('div',{className:'pt-proxy-field','data-testid':'agy-sync-ssh-suggestions'},",
      'native-panels.js hide discoveredSshHosts',
    );
    src = replaceOnce(
      src,
      "              h(Uy,{variant:'ghost',size:'sm',type:'button','data-testid':'agy-sync-copy-prompt-btn','data-pt-tip':buildPromptText(),onClick:()=>{void copyAgentPrompt();}},copiedPrompt?text('已复制提示词','Prompt copied'):text('复制 Agent 配置提示词','Copy Agent setup prompt'))),",
      "              !globalThis.__agyLabManaged&&h(Uy,{variant:'ghost',size:'sm',type:'button','data-testid':'agy-sync-copy-prompt-btn','data-pt-tip':buildPromptText(),onClick:()=>{void copyAgentPrompt();}},copiedPrompt?text('已复制提示词','Prompt copied'):text('复制 Agent 配置提示词','Copy Agent setup prompt'))),",
      'native-panels.js hide sync copy prompt',
    );
    src = replaceOnce(
      src,
      "                  options.betaThinkingTranslate&&h('div',{key:'betaThinkingOptions',className:'pt-bubble-panel','data-testid':'agy-setting-row-betaThinkingOptions'},\n                    h('div',{className:'pt-bubble-head pt-sub-toggle-row'},\n                      h('div',{className:'pt-bubble-meta'},h('div',{className:'pt-bubble-title'},text('翻译引擎','Translation engine'))),",
      "                  options.betaThinkingTranslate&&h('div',{key:'betaThinkingOptions',className:'pt-bubble-panel','data-testid':'agy-setting-row-betaThinkingOptions'},\n                    !globalThis.__agyLabManaged&&h('div',{className:'pt-bubble-head pt-sub-toggle-row'},\n                      h('div',{className:'pt-bubble-meta'},h('div',{className:'pt-bubble-title'},text('翻译引擎','Translation engine'))),",
      'native-panels.js hide betaThinkingEngine selector',
    );
    src = replaceOnce(
      src,
      '      for(const sec of sections){\n        if(!trimmedQuery&&sec.category!==activeCat)continue;',
      "      const labHiddenSections=new Set(['accounts-switch','accounts-proxy','system-macos','system-context','beta-assist','beta-ai-model']);\n      const labHiddenItems=new Set(['bundledRules','externalSubagents','stageUpdates','efficientIO','autoAllow','betaSidebarTitleTranslate']);\n      for(const sec of sections){\n        if(globalThis.__agyLabManaged&&labHiddenSections.has(sec.id))continue;\n        if(!trimmedQuery&&sec.category!==activeCat)continue;",
      'native-panels.js hide conflicting sections',
    );
    src = replaceOnce(
      src,
      '        const matched=trimmedQuery?sec.items.filter(it=>matchesSearch(it.search)):sec.items;',
      '        const visibleItems=globalThis.__agyLabManaged?sec.items.filter(it=>!labHiddenItems.has(it.id)):sec.items;\n        const matched=trimmedQuery?visibleItems.filter(it=>matchesSearch(it.search)):visibleItems;',
      'native-panels.js hide conflicting items',
    );
    src = replaceOnce(
      src,
      "                    h('div',{className:'pt-bubble-head pt-beam-subrow pt-sub-toggle-row'},\n                      h('div',{className:'pt-bubble-meta'},h('div',{className:'pt-bubble-title'},text('显示方式','Display mode'))),",
      "                    h('div',{className:globalThis.__agyLabManaged?'pt-bubble-head pt-sub-toggle-row':'pt-bubble-head pt-beam-subrow pt-sub-toggle-row'},\n                      h('div',{className:'pt-bubble-meta'},h('div',{className:'pt-bubble-title'},text('显示方式','Display mode'))),",
      'native-panels.js betaThinkingDisplay top row styling',
    );
    src = replaceOnce(
      src,
      '      const aboutSearchTerms=[',
      "      const aboutSearchTerms=globalThis.__agyLabManaged?[text('关于','About'),'About','Agy Powertools','MIT']:[",
      'native-panels.js aboutSearchTerms',
    );
    return replaceOnce(
      src,
      '    function About(){\n      useData();',
      `    function About(){
      useData();
      if(globalThis.__agyLabManaged){
        const project=env.project||{name:'Agy Powertools'};
        const validUrl=url=>{try{const u=new URL(url);return u.protocol==='https:'&&!u.username&&!u.password;}catch{return false;}};
        const projectName=validUrl(project.githubUrl)?h('a',{href:project.githubUrl,target:'_blank',rel:'noopener noreferrer','data-testid':'agy-project-link',className:'inline-flex items-center gap-1.5 text-foreground hover:underline rounded-sm focus-visible:outline-2 outline-ring'},project.name,icon('open_in_new',14,{'aria-hidden':true})):h('span',{'data-testid':'agy-project-name'},project.name);
        const labelNode=h('span',{className:'pt-about-head'},projectName,h('span',{className:'pt-about-ver'},'v',h('span',{'data-testid':'agy-about-version'},env.version)));
        const desc=text('已集成于 AGY Lab（MIT 许可）；已停用协议改写、高频云端轮询与冲突功能，账号与应用更新由 AGY Lab 统一管理。','Integrated into AGY Lab (MIT License). Protocol overrides, background quota polling, and conflicting modules are disabled; accounts and updates are managed by AGY Lab.');
        return section(text('关于','About'),h(TP,null,h(UP,{label:labelNode,description:desc,'data-testid':'agy-setting-row-project'})));
      }`,
      'native-panels.js About Lab attribution',
    );
  });

  // Zero background Google quota polling, never pass forceRefresh:true, skip conflict startup RPCs.
  await patchFile(path.join(libDir, 'native-ui.js'), src => {
    src = replaceOnce(
      src,
      '    function needsBackgroundQuotaSync() {',
      '    function needsBackgroundQuotaSync() {\n      if (globalThis.__agyLabManaged) return false;',
      'native-ui.js disable background quota polling',
    );
    src = replaceOnce(
      src,
      '        .then(() => adapter.service().retrieveUserQuotaSummary(isForce ? { forceRefresh: true } : {}))',
      '        .then(() => adapter.service().retrieveUserQuotaSummary(!globalThis.__agyLabManaged && isForce ? { forceRefresh: true } : {}))',
      'native-ui.js disable forced cloud quota refresh',
    );
    src = replaceOnce(
      src,
      '    function loadProxyStatus() {',
      '    function loadProxyStatus() {\n      if (globalThis.__agyLabManaged) return Promise.resolve(null);',
      'native-ui.js loadProxyStatus',
    );
    src = replaceOnce(
      src,
      '    function refreshMacDirectLauncher() {',
      '    function refreshMacDirectLauncher() {\n      if (globalThis.__agyLabManaged) return Promise.resolve(null);',
      'native-ui.js refreshMacDirectLauncher',
    );
    src = replaceOnce(
      src,
      '    function refreshWindowsDirectLauncher() {',
      '    function refreshWindowsDirectLauncher() {\n      if (globalThis.__agyLabManaged) return Promise.resolve(null);',
      'native-ui.js refreshWindowsDirectLauncher',
    );
    return replaceOnce(
      src,
      '    function checkForUpdateNotice({ force = false } = {}) {',
      '    function checkForUpdateNotice({ force = false } = {}) {\n      if (globalThis.__agyLabManaged) return Promise.resolve(null);',
      'native-ui.js checkForUpdateNotice',
    );
  });
}

export async function bundlePowertools(projectDir, rendererFile, outputDir) {
  for (const rel of REQUIRED_SOURCE_FILES) {
    try {
      if (!(await stat(path.join(projectDir, rel))).isFile()) throw new Error('not a file');
    } catch {
      throw new Error(`Agy Powertools project is missing required file: ${rel}`);
    }
  }
  const rendererSource = await readFile(rendererFile, 'utf8');
  checkRendererCompatibility(rendererSource);

  const { declaredNativeNames } = await import(
    pathToFileURL(path.join(projectDir, 'lib', 'native-cache.mjs')).href
  );
  const names = declaredNativeNames(rendererSource);
  if (!Array.isArray(names) || names.length === 0) {
    throw new Error('Renderer is not compatible with Agy Powertools: no declared native names found');
  }

  await copyRuntimeTree(projectDir, outputDir);
  const libDir = path.join(outputDir, 'lib');
  await adaptBackendModules(libDir);
  await adaptFrontendModules(libDir);

  const pkg = JSON.parse(await readFile(path.join(outputDir, 'package.json'), 'utf8'));
  const sourceHash = createHash('sha256').update(rendererSource).digest('hex');
  await writeFile(
    path.join(outputDir, 'declared-names.json'),
    JSON.stringify({ format: 1, powertoolsVersion: pkg.version || '', sourceHash, names }),
    'utf8',
  );
  return { version: pkg.version || '', declaredCount: names.length };
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const [projectDir, rendererFile, outputDir] = process.argv.slice(2);
  if (!projectDir || !rendererFile || !outputDir) {
    throw new Error('Usage: powertools_bundle.mjs <powertools-project> <renderer-main.js> <output-dir>');
  }
  await bundlePowertools(projectDir, rendererFile, outputDir);
}
