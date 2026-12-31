// Fuse AGY Lab's native account management, model connections, environment settings, and tools
// directly into Powertools' native UI surfaces:
// - Top-right primary tab bar: Accounts & Models, Pricing, and dedicated "AGY Lab" tab
//   (Subagent Model Policy + Environment & Proxy/History/MCP/Diagnostics)
// - Menu bar / tray shortcut routing via window.__agyLabBridge.on('open-panel', ...)
import path from 'node:path';
import { CHAT_COMPONENTS } from './powertools_scope_bridge.mjs';

function patchUi(src, replaceOnce) {
  const consumeRequestedTab = "    const consumeRequestedTab=()=>{const next=requestedTab;requestedTab='';return next;};";
  src = replaceOnce(
    src,
    consumeRequestedTab,
    `    const offLabOpenPanel=globalThis.__agyLabManaged&&typeof globalThis.__agyLabBridge?.on==='function'
      ?globalThis.__agyLabBridge.on('open-panel',payload=>{
        if(disposed)return;
        const target=payload?.tab;
        if(target==='workspace'||target==='clones'||target==='bot')return;
        const tab=(target==='env'||target==='lab')?'lab':(target==='settings'?'settings':'quota');
        openManagementTab(tab);
      }):null;
    const botManageListener=globalThis.__agyLabManaged&&typeof window!=='undefined'
      ?()=>{
        if(disposed||globalThis.__agyLabBotConversation?.version!=='2.43.1-bot-2')return;
        try{globalThis.__agyLabWorkspace?.closePage?.();}catch{}
        openManagementTab('quota');
      }:null;
    if(botManageListener)window.addEventListener('agy-lab-bot-manage-models',botManageListener);
${consumeRequestedTab}`,
    'native-ui.js Lab open-panel listener',
  );
  src = replaceOnce(
    src,
    '        disposed = true;',
    '        disposed = true; try { offLabOpenPanel?.(); } catch {} try { if(botManageListener)window.removeEventListener("agy-lab-bot-manage-models",botManageListener); } catch {}',
    'native-ui.js Lab open-panel cleanup',
  );
  return replaceOnce(
    src,
    '      const runningBefore = mgmtMount?.isConnected ? mgmtMount.nextSibling : navTarget?.before;',
    '      let runningBefore = mgmtMount?.isConnected ? mgmtMount.nextSibling : navTarget?.before;\n      while (runningBefore?.dataset?.agyLabRoot) runningBefore = runningBefore.nextSibling;',
    'native-ui.js skip Lab nav siblings before sidebar-running-group',
  );
}

function patchPanels(src, replaceOnce) {
  src = replaceOnce(
    src,
    '    function Quotas({dashboard:quotaDashboard=null}={}){',
    `    function useLabUiReady(fnName){
      const [ready,setReady]=R.useState(()=>Boolean(globalThis.__agyLabUi?.[fnName]));
      R.useEffect(()=>{
        if(ready)return;
        const sync=()=>{if(globalThis.__agyLabUi?.[fnName])setReady(true);};
        sync();
        window.addEventListener('agy-lab-ui-ready',sync);
        return()=>window.removeEventListener('agy-lab-ui-ready',sync);
      },[ready,fnName]);
      return ready;
    }
    let labCloneCache=null;
    function readLabIsClone(){
      if(!labCloneCache){
        labCloneCache=Promise.resolve(globalThis.__agyLabBridge?.invoke?.('clone-self'))
          .then(info=>Boolean(info?.isClone))
          .catch(()=>false);
      }
      return labCloneCache;
    }
    function useLabIsClone(){
      const [isClone,setIsClone]=R.useState(false);
      R.useEffect(()=>{
        let alive=true;
        readLabIsClone().then(flag=>{if(alive&&flag)setIsClone(true);});
        return()=>{alive=false;};
      },[]);
      return isClone;
    }
    function LabGoogleAccountsHost({overlay,lang,onChanged,fallback}){
      const hostRef=R.useRef(null),handleRef=R.useRef(null),overlayRef=R.useRef(overlay),changedRef=R.useRef(onChanged);
      overlayRef.current=overlay;
      changedRef.current=onChanged;
      const isClone=useLabIsClone();
      const hasUi=useLabUiReady('mountGoogleAccounts');
      R.useEffect(()=>{
        const node=hostRef.current;
        if(isClone||!node||!hasUi||!globalThis.__agyLabUi?.mountGoogleAccounts)return;
        const handle=globalThis.__agyLabUi.mountGoogleAccounts(node,{
          lang,
          quotaOverlay:overlayRef.current,
          onChanged:()=>changedRef.current?.()
        });
        handleRef.current=handle;
        return()=>{handleRef.current=null;handle?.destroy?.();};
      },[lang,hasUi,isClone]);
      R.useEffect(()=>{handleRef.current?.updateQuota?.(overlay);},[overlay]);
      if(isClone)return null;
      if(!hasUi)return fallback?fallback():null;
      return h('div',{ref:hostRef});
    }
    function LabChatgptAccountsHost({lang,onChanged,fallback}){
      const hostRef=R.useRef(null),changedRef=R.useRef(onChanged);
      changedRef.current=onChanged;
      const isClone=useLabIsClone();
      const hasUi=useLabUiReady('mountChatgptAccounts');
      R.useEffect(()=>{
        const node=hostRef.current;
        if(isClone||!node||!hasUi||!globalThis.__agyLabUi?.mountChatgptAccounts)return;
        const handle=globalThis.__agyLabUi.mountChatgptAccounts(node,{
          lang,
          onChanged:()=>changedRef.current?.()
        });
        return()=>{handle?.destroy?.();};
      },[lang,hasUi,isClone]);
      if(isClone)return null;
      if(!hasUi)return fallback?fallback():null;
      return h('div',{ref:hostRef});
    }
    function LabModelsHost({lang,scope='api'}){
      const hostRef=R.useRef(null);
      const isClone=useLabIsClone();
      const hasUi=useLabUiReady('mountModelsPanel');
      R.useEffect(()=>{
        const node=hostRef.current;
        if(isClone||!node||!hasUi||!globalThis.__agyLabUi?.mountModelsPanel)return;
        const handle=globalThis.__agyLabUi.mountModelsPanel(node,{lang,scope});
        return()=>{handle?.destroy?.();};
      },[lang,hasUi,scope,isClone]);
      if(isClone)return null;
      if(!hasUi)return h('div',{className:'pt-card p-6 text-center pt-muted'},text('正在加载 AGY Lab 模型管理…','Loading AGY Lab models…'));
      return h('div',{ref:hostRef});
    }
    function LabEnvHost({lang}){
      const hostRef=R.useRef(null);
      const isClone=useLabIsClone();
      const hasUi=useLabUiReady('mountEnvPanel');
      R.useEffect(()=>{
        const node=hostRef.current;
        if(isClone||!node||!hasUi||!globalThis.__agyLabUi?.mountEnvPanel)return;
        const handle=globalThis.__agyLabUi.mountEnvPanel(node,{lang,showTools:true});
        return()=>{handle?.destroy?.();};
      },[lang,hasUi,isClone]);
      if(isClone)return null;
      if(!hasUi)return h('div',{className:'pt-card p-6 text-center pt-muted'},text('正在加载 AGY Lab 设置…','Loading AGY Lab settings…'));
      return h('div',{ref:hostRef});
    }
    function LabSubagentModelsHost({lang}){
      const hostRef=R.useRef(null);
      const isClone=useLabIsClone();
      const hasUi=useLabUiReady('mountSubagentModelsPanel');
      R.useEffect(()=>{
        const node=hostRef.current;
        if(isClone||!node||!hasUi||!globalThis.__agyLabUi?.mountSubagentModelsPanel)return;
        const handle=globalThis.__agyLabUi.mountSubagentModelsPanel(node,{lang});
        return()=>{handle?.destroy?.();};
      },[lang,hasUi,isClone]);
      if(isClone)return null;
      if(!hasUi)return h('div',{className:'pt-card p-6 text-center pt-muted'},text('正在加载 AGY Lab 设置…','Loading AGY Lab settings…'));
      return h('div',{ref:hostRef});
    }
    function LabSettingsTab({lang}){
      const isClone=useLabIsClone();
      if(isClone)return null;
      return h('div',{className:'pt-stack','data-testid':'agy-lab-settings-tab'},
        h(LabSubagentModelsHost,{key:'lab-subagent-models',lang}),
        h(LabEnvHost,{key:'lab-environment',lang}));
    }
    function Quotas({dashboard:quotaDashboard=null}={}){`,
    'native-panels.js Lab React host wrappers',
  );

  src = replaceOnce(
    src,
    '      const labSectionTitle=',
    `      const liveFetchedAt=env.accountFetchedAt?.();
      const labGoogleOverlay=useMemo(()=>({
        byEmail:new Map(labGoogleAccounts.map(a=>[String(a.email||'').trim().toLowerCase(),a])),
        liveGroups,
        liveFetchedAt,
        capEmail,
        capPlan:cap.plan||'',
        usageByEmail:labUsageByGoogleEmail,
        formatMoney:money
      }),[labQuota,groups,liveFetchedAt,capEmail,cap.plan,quotaDashboard]);
      const labSectionTitle=`,
    'native-panels.js Quotas memoize labGoogleOverlay unconditionally',
  );
  src = replaceOnce(
    src,
    '        renderLabGoogleAccounts(),\n        renderLabChatgptCards(),',
    `        globalThis.__agyLabManaged&&!isRemoteSsh&&h(LabGoogleAccountsHost,{
          lang,
          overlay:labGoogleOverlay,
          onChanged:()=>{void env.refreshLabQuota?.(true);},
          fallback:renderLabGoogleAccounts
        }),
        globalThis.__agyLabManaged&&!isRemoteSsh&&h(LabChatgptAccountsHost,{
          lang,
          onChanged:()=>{void env.refreshLabQuota?.(true);env.refreshCodexQuota?.(true);},
          fallback:renderLabChatgptCards
        }),
        globalThis.__agyLabManaged&&h(LabModelsHost,{lang,scope:isRemoteSsh?'all':'api'}),`,
    'native-panels.js Quotas unified Lab accounts & quota hosts',
  );

  // Promote the AGY Lab tab into the top-right navigation bar (Page + QuickPopover) and hide it on Clone windows.
  src = replaceOnce(
    src,
    "    const QUICK_TABS=['overview','requests','errors','quota','pricing','settings'];",
    "    const QUICK_TABS=globalThis.__agyLabManaged?['overview','requests','errors','quota','pricing','lab','settings']:['overview','requests','errors','quota','pricing','settings'];",
    'native-panels.js promote lab into QUICK_TABS',
  );
  src = replaceOnce(
    src,
    "      const opts=env.options(),enabled=opts.enabled;\n      let initReqSubagents=false;",
    "      const opts=env.options(),enabled=opts.enabled;\n      const isLabClone=useLabIsClone();\n      let initReqSubagents=false;",
    'native-panels.js Page track clone mode',
  );
  src = replaceOnce(
    src,
    "        ['pricing','价格'],\n        ['settings','设置']",
    "        ['pricing','价格'],\n        ...(globalThis.__agyLabManaged&&!isLabClone?[['lab','AGY Lab']]:[]),\n        ['settings','设置']",
    'native-panels.js Page top-bar AGY Lab tab',
  );
  // Disabling Powertools must not hide Lab's independent environment settings.
  src = replaceOnce(
    src,
    "      const pageTabIds=pageTabs.map(([id])=>id);",
    `      const canShowLab=globalThis.__agyLabManaged&&!isLabClone;
      const visibleTabs=enabled?pageTabs:pageTabs.filter(([id])=>id==='lab'||id==='settings');
      const visibleTab=enabled||(canShowLab&&tab==='lab')?tab:'settings';
      const pageTabIds=visibleTabs.map(([id])=>id);`,
    'native-panels.js keep Lab settings available without dashboards',
  );
  src = replaceOnce(src, "'data-page-tab':enabled?tab:'settings'", "'data-page-tab':visibleTab", 'Page active tab');
  src = replaceOnce(
    src,
    `enabled&&h('div',{className:'pt-toolbar'},
            h(Tabs,{value:tab,onChange:handleTabChange,testId:'agy-page-tabs',items:pageTabs}),
            h(Refresh,`,
    `(enabled||canShowLab)&&h('div',{className:'pt-toolbar'},
            h(Tabs,{value:visibleTab,onChange:handleTabChange,testId:'agy-page-tabs',items:visibleTabs}),
            enabled&&h(Refresh,`,
    'native-panels.js limit disabled toolbar to settings tabs',
  );
  src = replaceOnce(src, '!enabled?h(Settings)', "visibleTab==='settings'?h(Settings)", 'Page disabled settings fallback');
  src = replaceOnce(
    src,
    "              :tab==='pricing'?h(Pricing,{dashboard})\n              :h(Settings))));",
    "              :tab==='pricing'?h(Pricing,{dashboard})\n              :tab==='lab'&&globalThis.__agyLabManaged&&!isLabClone?h(LabSettingsTab,{lang:opts.language})\n              :h(Settings))));",
    'native-panels.js Page render LabSettingsTab',
  );
  src = replaceOnce(
    src,
    "      const opts=env.options?.()||{};\n      const [open,setOpen]=R.useState(false);",
    "      const opts=env.options?.()||{};\n      const isLabClone=useLabIsClone();\n      const [open,setOpen]=R.useState(false);",
    'native-panels.js QuickPopover track clone mode',
  );
  src = replaceOnce(
    src,
    "        ['pricing',text('价格','Pricing')],\n        ['settings',text('设置','Settings')]",
    "        ['pricing',text('价格','Pricing')],\n        ...(globalThis.__agyLabManaged&&!isLabClone?[['lab','AGY Lab']]:[]),\n        ['settings',text('设置','Settings')]",
    'native-panels.js QuickPopover top-bar AGY Lab tab',
  );
  src = replaceOnce(
    src,
    "          :tab==='pricing'?h(Pricing,{dashboard})\n          :h(Settings);",
    "          :tab==='pricing'?h(Pricing,{dashboard})\n          :tab==='lab'&&globalThis.__agyLabManaged&&!isLabClone?h(LabSettingsTab,{lang:opts.language})\n          :h(Settings);",
    'native-panels.js QuickPopover render LabSettingsTab',
  );

  // Keep the native quota tab ID and redirect older model-tab links and saved selections.
  src = replaceOnce(
    src,
    `      const [tab,setTab]=R.useState(()=>{
        const req=env.consumeRequestedTab?.()||'';
        if(req==='subagents'){initReqSubagents=true;return readSavedUiKey('agy_powertools_page_tab',QUICK_TABS,'overview');}
        return QUICK_TABS.includes(req)?req:readSavedUiKey('agy_powertools_page_tab',QUICK_TABS,'overview');
      })`,
    `      const [tab,setTab]=R.useState(()=>{
        const req=env.consumeRequestedTab?.()||'';
        if(req==='subagents')initReqSubagents=true;
        if(globalThis.__agyLabManaged&&req==='models')return 'quota';
        if(QUICK_TABS.includes(req))return req;
        const saved=readSavedUiKey('agy_powertools_page_tab',globalThis.__agyLabManaged?[...QUICK_TABS,'models']:QUICK_TABS,'overview');
        return saved==='models'?'quota':saved;
      })`,
    'native-panels.js Page restore legacy model tab',
  );
  src = replaceOnce(
    src,
    "        const resolved=QUICK_TABS.includes(next)?next:'overview';",
    "        const resolved=globalThis.__agyLabManaged&&next==='models'?'quota':(QUICK_TABS.includes(next)?next:'overview');",
    'native-panels.js Page redirect legacy model tab',
  );
  src = replaceOnce(
    src,
    "        ['quota',opts.multiAccount?text('账号与额度','Accounts & Quota'):'额度'],",
    "        ['quota',globalThis.__agyLabManaged?text('账号与模型','Accounts & Models'):(opts.multiAccount?text('账号与额度','Accounts & Quota'):'额度')],",
    'native-panels.js Page Accounts & Models label',
  );
  return replaceOnce(
    src,
    "        ['quota',opts.multiAccount?text('账号与额度','Accounts & Quota'):text('额度','Quota')],",
    "        ['quota',globalThis.__agyLabManaged?text('账号与模型','Accounts & Models'):(opts.multiAccount?text('账号与额度','Accounts & Quota'):text('额度','Quota'))],",
    'native-panels.js QuickPopover Accounts & Models label',
  );
}

function patchHost(src, replaceOnce) {
  src = replaceOnce(
    src,
    'globalThis.__agyNativeBindings = resolved.bindings;',
    "globalThis.__agyNativeBindings = resolved.bindings;\n    try { window.dispatchEvent(new CustomEvent('agy-native-bindings-ready')); } catch {}",
    'native-host.mjs notify AGY Bot on native bindings ready',
  );
  return replaceOnce(
    src,
    '  stop.ready=initialPoll;',
    `  stop.getSettings = () => settings.get();
  stop.updateSettings = async patch => {
    const prevSettings = settings.get();
    const nextPatch = patch && typeof patch === 'object' ? { ...patch } : {};
    const reply = await updateComponentSettings(() => settings.set(nextPatch));
    syncWindowSettings(prevSettings);
    if (typeof titleRenamer?.sync === 'function') titleRenamer.sync();
    return reply;
  };
  stop.ready=initialPoll;`,
    'native-host.mjs expose Lab settings read/write hooks',
  );
}

export async function adaptLabIntegration(libDir, { patchFile, replaceOnce }) {
  await patchFile(path.join(libDir, 'native-bindings.js'), source => {
    const anchor = "    findOptional('markdown',";
    const bindings = Object.entries(CHAT_COMPONENTS).map(([key, parts]) =>
      `    findOptional('${key}', s => ${JSON.stringify(parts)}.every(part => s.includes(part)));`);
    return replaceOnce(source, anchor, [...bindings, anchor].join('\n'), 'native-bindings.js chat components');
  });
  await patchFile(path.join(libDir, 'native-ui.js'), source => patchUi(source, replaceOnce));
  await patchFile(path.join(libDir, 'native-panels.js'), source => patchPanels(source, replaceOnce));
  await patchFile(path.join(libDir, 'native-host.mjs'), source => patchHost(source, replaceOnce));
}
