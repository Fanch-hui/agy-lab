// Opt-in local-context bridge for reusing AGY's real conversation view with AGY Bot.
// Applies only to the verified Antigravity 2.43.1/Powertools renderer shape.

function replaceCount(source, needle, replacement) {
  let count = 0;
  let from = 0;
  for (;;) {
    const at = source.indexOf(needle, from);
    if (at < 0) break;
    count += 1;
    from = at + needle.length;
  }
  if (count !== 1) throw new Error(`anchor count ${count}: ${needle.slice(0, 48)}`);
  if (replacement === needle) return source;
  const at = source.indexOf(needle);
  return source.slice(0, at) + replacement + source.slice(at + needle.length);
}

function sliceBetween(source, start, end) {
  const a = source.indexOf(start);
  if (a < 0 || source.indexOf(start, a + start.length) >= 0) throw new Error(`anchor start: ${start.slice(0, 48)}`);
  const b = source.indexOf(end, a + start.length);
  if (b < 0 || source.indexOf(end, b + end.length) >= 0) throw new Error(`anchor end: ${end.slice(0, 48)}`);
  return { start: a, end: b, text: source.slice(a, b) };
}

export const BOT_CORE = `
function __LabBotCreateCapability(){
 return {
  version:"2.43.1-bot-2",
  mountPortal(target,element){
   if(!__LabBotPortalState.cap)return ()=>{};
   __LabBotPortalState.target=target;__LabBotPortalState.element=element;
   __LabBotPortalState.rerender?.();
   let dead=false;
   return ()=>{if(dead)return;dead=true;if(__LabBotPortalState.element===element){__LabBotPortalState.target=null;__LabBotPortalState.element=null;__LabBotPortalState.rerender?.();}};
  },
  renderConversation:labBot=>I.createElement(__LabBotConversation,{key:labBot.sessionKey||"bot",labBot})
 };
}
function __LabBotPortalHost(){
 const [,setTick]=I.useState(0);
 I.useEffect(()=>{
  const cap=__LabBotCreateCapability();
  __LabBotPortalState.cap=cap;
  __LabBotPortalState.rerender=()=>setTick(v=>v+1);
  globalThis.__agyLabBotConversation=cap;
  if(__LabBotPortalState.target&&__LabBotPortalState.element)setTick(v=>v+1);
  return()=>{
   __LabBotPortalState.cap=null;__LabBotPortalState.rerender=null;
   __LabBotPortalState.target=null;__LabBotPortalState.element=null;
   if(globalThis.__agyLabBotConversation===cap)delete globalThis.__agyLabBotConversation;
  };
 },[]);
 return __LabBotPortalState.cap&&__LabBotPortalState.target&&__LabBotPortalState.element
  ?Cn.createPortal(__LabBotPortalState.element,__LabBotPortalState.target):null;
}
function __LabBotMakeStep(text,role,index,requestId,running){
 const meta={sourceTrajectoryStepInfo:{trajectoryId:"agy-lab-bot",stepIndex:index}};
 if(role==="user"){
  return {type:N.CortexStepType.USER_INPUT,status:N.CortexStepStatus.DONE,metadata:meta,
   step:{case:"userInput",value:Bc(N.CortexStepUserInputSchema,{items:[{chunk:{case:"text",value:text}}],media:[],tags:[],artifactComments:[],fileDiffComments:[],fileComments:[],clientMessageId:requestId||("lab-u-"+index)})}};
 }
 return {type:N.CortexStepType.PLANNER_RESPONSE,status:running?N.CortexStepStatus.RUNNING:N.CortexStepStatus.DONE,metadata:meta,
  step:{case:"plannerResponse",value:Bc(N.CortexStepPlannerResponseSchema,{response:text})}};
}
function __LabBotTrajectory(root){
 const traceByStep={};
 const rows=[];
 for(const msg of (root.messages||[])){
  if(!msg||(msg.role!=="user"&&msg.role!=="assistant"))continue;
  rows.push(msg);
 }
 if(root.pendingUserText)rows.push({role:"user",text:root.pendingUserText,requestId:root.activeRequestId});
 const lastAuthoritative=(root.messages||[]).at(-1);
 const echoAssistant=Boolean(root.activeRequestId&&lastAuthoritative&&lastAuthoritative.requestId===root.activeRequestId&&lastAuthoritative.role==="assistant");
 if(root.sending&&!echoAssistant){
  const liveText=String(root.streamingText||"");
  const trace=Array.isArray(root.liveToolTrace)?root.liveToolTrace:[];
  if(liveText||trace.length||root.liveStep){
   rows.push({role:"assistant",text:liveText||(trace.length||root.liveStep?" ":""),live:true,toolTrace:trace});
  }
 }
 const steps=[];
 rows.forEach((msg,i)=>{
  steps.push(__LabBotMakeStep(msg.text||"",msg.role,i,msg.requestId,Boolean(msg.live)));
  if(msg.role==="assistant"&&Array.isArray(msg.toolTrace)&&msg.toolTrace.length)traceByStep[i]=msg.toolTrace;
 });
 const last=steps.at(-1)?.step?.case;
 const fake={cascadeId:"",trajectoryId:"",trajectoryType:0,metadata:{},parentReferences:[],battleModeInfos:[],executorMetadatas:[],generatorMetadata:[],steps,lastStepType:last==="userInput"?N.CortexStepType.USER_INPUT:N.CortexStepType.PLANNER_RESPONSE};
 return {trajectory:wda(fake),traceByStep};
}
function __LabBotOpenLink(url){
 try{
  const u=new URL(String(url||""));
  if(u.protocol==="https:"||u.protocol==="http:")window.open(u.href,"_blank","noopener,noreferrer");
 }catch{/* ignore unsafe links */}
 return true;
}
function __LabBotReadonly({labBot,children}){
 const base=I.useContext(iK);
 const cfg=eRb();
 const ref=I.useRef(labBot);ref.current=labBot;
 const value=I.useMemo(()=>({...base,
  isHostReadOnly:true,turnDiffsEnabled:false,syncTurnDiff:undefined,handleReviewChanges:undefined,
  stepHandler:{...base.stepHandler,isViewOnlyMode:()=>true},
  renderers:{...base.renderers,runCommand:{outputDisplay:()=>null,commandLineDisplay:()=>null},sendCommandInput:{userInteraction:()=>null},
   markdown:p=>{
    const lab=ref.current;
    const trace=p&&p.stepIndex!==undefined?lab.traceByStep&&lab.traceByStep[p.stepIndex]:null;
    const md=typeof p.children==="string"?p.children:String(p.children??"");
    const block=trace&&typeof lab.renderToolTrace==="function"?I.createElement(I.Fragment,{key:"trace"},lab.renderToolTrace(trace)):null;
    if(!md)return block;
    return I.createElement(I.Fragment,null,block,I.createElement(W1,{markdown:md,animate:false,disableBrowserPreview:true,disableAgentEmbed:true,disableAppSchemeLinks:true,disableDefaultCustomizationLinks:true,canOpenFileUri:()=>false,omitFileImages:true,disableImages:true,disableMath:false,onOpenUri:__LabBotOpenLink}));
   }},
  getStepRendererConfig:g=>Acc(cfg,g),
 }),[base,cfg]);
 return I.createElement(iK.Provider,{value},children);
}
const __LabBotDisabledCaps={fork:false,conversationMentions:false,pluginMentions:false,sideQuestion:false,subagentMessaging:false,revealInFileManager:false,extensions:false,connectors:false,terminal:false,browserSubagent:false,localPaths:false,voice:false,orchestratorModels:false,queuedMessageReordering:false,agentSelection:false,fileAttachments:false};
function __LabBotEditor({labBot,dockRef}){
 const [localError,setLocalError]=I.useState("");
 const [pickerOpen,setPickerOpen]=I.useState(!1);
 const wrapRef=I.useRef(null);
 const labRef=I.useRef(labBot);labRef.current=labBot;
 const reject=()=>{const msg="AGY Bot 输入框仅支持纯文本，未发送附件或文件。";setLocalError(msg);try{labRef.current.onInputError?.(msg)}catch{/* ignore */}};
 I.useEffect(()=>{
  const el=wrapRef.current;if(!el)return;
  const hasFile=dt=>Boolean(dt&&((dt.files&&dt.files.length)||Array.from(dt.types||[]).some(t=>t==="Files"||/^image\\//i.test(t)||t==="text/uri-list")));
  const onPaste=e=>{if(hasFile(e.clipboardData)){e.preventDefault();e.stopPropagation();reject();}};
  const onDrop=e=>{if(hasFile(e.dataTransfer)){e.preventDefault();e.stopPropagation();reject();}};
  el.addEventListener("paste",onPaste,true);el.addEventListener("drop",onDrop,true);
  return()=>{el.removeEventListener("paste",onPaste,true);el.removeEventListener("drop",onDrop,true);};
 },[]);
 const initial=I.useMemo(()=>labBot.draftText||void 0,[labBot.editorKey]);
 const picker=labBot.modelPicker;
 const modelSelector=picker?I.createElement("div",{className:"min-w-0 no-focus-agent-input","data-agy-lab-bot-picker":"true","data-open":pickerOpen?"true":"false"},
  I.createElement(fCd,{
   placement:"top-start",selectedModel:picker.selected,setSelectedModel:picker.onSelect,
   modelSorts:wCd(picker.options),modelOptions:picker.options,
   open:pickerOpen,setIsOpen:setPickerOpen,
   locked:!!labBot.sending,refreshModels:zCd,
   registerShortcut:!1,enableVeLogging:!1,
   hidePlanAndUsage:!0,hideHeaderRefresh:!0,disableModePresets:!0,
   __agyLabBotPicker:__LabBotEditor,
   triggerAttributes:{"data-agy-lab-bot-picker-trigger":"true"},
   footerExtra:picker.manageLabel?I.createElement(SM,{"data-testid":"model-selector-manage-api-key",onClick:()=>{setPickerOpen(!1);picker.onManage?.();}},I.createElement(cy,{name:"key"}),I.createElement("span",{className:"text-sm flex-1"},picker.manageLabel)):void 0
  }),...(picker.effortControl?[picker.effortControl]:[])
 ):null;
 const submit=(items,media,clear)=>{
  if((Array.isArray(media)&&media.length)||!Array.isArray(items)||items.some(it=>!it||!it.chunk||it.chunk.case!=="text")){reject();return;}
  const text=items.map(it=>String(it.chunk.value||"")).join("").trim();
  if(!text){setLocalError("");return;}
  setLocalError("");
  const res=labBot.onSend?.(text);
  if(res&&res.ok){try{clear?.();}catch{/* ignore */}}
  else{const msg=res?.error||"发送失败";setLocalError(msg);labRef.current.onInputError?.(msg);}
 };
 return I.createElement("div",{ref:wrapRef,className:"w-full","data-agy-lab-bot-editor":"true"},
  I.createElement(ohe,{key:labBot.editorKey,ref:dockRef,
   __agyLabBotEditor:__LabBotEditor,
   __agyLabBotDisabled:Boolean(labBot.sending),
   handleSubmit:submit,
   cancelInvocation:()=>{void labRef.current.onStop?.();},
   isRunning:Boolean(labBot.sending),
   canQueue:false,canSendWithoutText:false,isConvoLoading:false,
   modelSelector,
   toolbarPlacement:"bottom",showBottomToolbar:true,dropdownPlacement:"top-start",
   initialContent:initial,draftScopeKey:"agy-lab-bot:"+String(labBot.activeSessionId||"default"),
   inExistingConversation:true,
   conversationCapabilities:__LabBotDisabledCaps,
   disableAutoFocus:false,disableSeasonalEffects:true,disableHostApiListener:true,disableComposerPredictions:true,
   disableSatisfactionSurvey:true,disableBattleTriggerPrompt:true,
   allowDriveContext:false,canSetUpDrive:false,slashCommandItems:[],
   onPromptTextChange:text=>{setLocalError("");labRef.current.onDraftChange?.(String(text||""));},
   feedbackBanner:null,aboveContent:null,contextUsageIndicator:labBot.contextUsageIndicator??null,isSignedIn:void 0,hasQuotaOrCredits:false
  })
 );
}
function __LabBotConversation({labBot}){
 const built=__LabBotTrajectory(labBot);
 const editorRef=I.useRef(null);
 const draftsRef=I.useRef(new Map());
 const askRef=I.useRef(new Map());
 const ctxVal=I.useMemo(()=>({getLexicalEditor:()=>editorRef.current?.lexicalRef?.current??null,inputBoxRef:editorRef,draftsRef,askQuestionDraftsRef:askRef,isNested:false}),[]);
 const view={...labBot,traceByStep:built.traceByStep,trajectory:built.trajectory,editorRef,Editor:__LabBotEditor};
 const errorCard=labBot.errorMsg?I.createElement("div",{role:"alert","data-testid":"agy-lab-bot-error",className:"px-2 py-1 text-sm text-error"},String(labBot.errorMsg)):undefined;
 return I.createElement(oM.Provider,{value:ctxVal},
  I.createElement(qLe,null,
   I.createElement(__LabBotReadonly,{labBot:view},
    I.createElement(Jve,{key:"bot:"+String(labBot.activeSessionId||"default"),cascadeId:undefined,errorCard,__agyLabBot:view})
   )
  )
 );
}
var __LabBotPortalState={cap:null,target:null,element:null,rerender:null};
`;

export const BOT_PICKER_ANCHORS = [
  'I.createElement(fCd,{placement:a,selectedModel:k,setSelectedModel:W,modelSorts:u,modelOptions:v,',
  'I.createElement(TPc,{...a,open:p,setSelectedModel:u}',
  'I.createElement(qBd,{suppressShortcutTooltip:p',
  'I.createElement(eCd,{side:y,align:A,finalFocus:a.finalFocus',
  'function wCd(a){return[{name:"Recommended",groups:[{groupName:"",options:a}]}]}',
  'var zCd=async()=>{};',
  'I.createElement(SM,{"data-testid":"model-selector-manage-api-key"',
  'modelOptions:(agyLabSetLiveModels(a.modelOptions),a.modelOptions),selectedModel:a.selectedModel',
];

export function validateBotPickerSource(source) {
  for (const anchor of BOT_PICKER_ANCHORS) replaceCount(source, anchor, anchor);
  return true;
}

export function injectBotConversation(body) {
  const botOn = '__LabBotProp===__LabBotEditor';
  let updated = body;

  // Validate the real controlled model picker before touching any ordinary path.
  validateBotPickerSource(updated);

  // --- Real Jve: share its returned layout/tree, isolate all ordinary-side hooks. ---
  const jveMarker = 'var Jve=({cascadeId:a,disableFocusOnBgClick:b,isBestOfNMode:c,errorCard:d})=>{';
  const jveEnd = '},Gve={paddingLeft:';
  const jveSpan = sliceBetween(updated, jveMarker, jveEnd);
  let jve = jveSpan.text;
  jve = replaceCount(jve, jveMarker, 'var Jve=({cascadeId:a,disableFocusOnBgClick:b,isBestOfNMode:c,errorCard:d,__agyLabBot:__bot})=>{');
  jve = replaceCount(jve, 'var f=(0,I.useRef)(a),{inputBoxRef:g}', 'if(!__bot){var f=(0,I.useRef)(a),{inputBoxRef:g}');
  jve = replaceCount(jve,
    'var [O,P]=(0,I.useState)(),Q=!(c||!L||O===L);',
    'var [O,P]=(0,I.useState)(),Q=!(c||!L||O===L);}else{var t=(0,I.useRef)(null),[u,v]=(0,I.useState)(null);f=(0,I.useCallback)(R=>{t.current=R;v(R)},[]);n=(0,I.useRef)(null);A=(0,I.useRef)(null);M=Dve();K=false;H=false;L=hue();var [O,P]=(0,I.useState)();Q=!!(L&&O!==L);}');
  jve = replaceCount(jve,
    '"data-cascade-id":a??"conversation",...tce(a??"conversation"),"data-quotable-pane-cascade-id":a,"data-overview-gutter-reserve":M.gutterReservePx>0?"true":void 0,"data-media-drop-scope":""',
    '...(__bot?{"data-agy-lab-bot":"true","data-overview-gutter-reserve":M.gutterReservePx>0?"true":void 0}:{"data-cascade-id":a??"conversation",...tce(a??"conversation"),"data-quotable-pane-cascade-id":a,"data-overview-gutter-reserve":M.gutterReservePx>0?"true":void 0,"data-media-drop-scope":""})');
  jve = replaceCount(jve, 'I.createElement(Eve,{cascadeId:a,isLoading:C,isStarting:g})', '!__bot&&I.createElement(Eve,{cascadeId:a,isLoading:C,isStarting:g})');
  jve = replaceCount(jve, 'I.createElement(m6d,{cascadeId:a})', '!__bot&&I.createElement(m6d,{cascadeId:a})');
  jve = replaceCount(jve, 'I.createElement(a2,{cascadeId:a,enableEmbedSelection:!m},', 'I.createElement(__bot?I.Fragment:a2,__bot?null:{cascadeId:a,enableEmbedSelection:!m},');
  jve = replaceCount(jve, 'I.createElement(Fve,{cascadeId:a,isBestOfNMode:c,', 'I.createElement(Fve,{labBot:__bot,cascadeId:a,isBestOfNMode:c,');
  jve = replaceCount(jve, 'I.createElement(Ive,{effectiveCascadeId:a,isLoading:C,hideModelSelector:c})', 'I.createElement(Ive,{labBot:__bot,effectiveCascadeId:a,isLoading:C,hideModelSelector:c})');
  jve = replaceCount(jve, 'I.createElement(sue,null)', '!__bot&&I.createElement(sue,null)');
  jve = replaceCount(jve, 'k&&!l&&I.createElement(lue,null)', '!__bot&&k&&!l&&I.createElement(lue,null)');
  jve = replaceCount(jve, 'I.createElement(Hve,{effectiveCascadeId:a})', '!__bot&&I.createElement(Hve,{effectiveCascadeId:a})');
  jve = replaceCount(jve, '!m&&I.createElement(fve,{convoViewContainerRef:t,cascadeId:a??"conversation"})', '!__bot&&!m&&I.createElement(fve,{convoViewContainerRef:t,cascadeId:a??"conversation"})');
  updated = updated.slice(0, jveSpan.start) + jve + updated.slice(jveSpan.end);

  // --- Real Ive: Bot uses the actual full editor, ordinary path stays untouched. ---
  const iveMarker = 'var Ive=({effectiveCascadeId:a,isLoading:b,hideModelSelector:c})=>{';
  const iveEnd = ',Fve=({cascadeId:a,isBestOfNMode';
  const iveSpan = sliceBetween(updated, iveMarker, iveEnd);
  const ive = replaceCount(iveSpan.text, iveMarker, 'var Ive=({effectiveCascadeId:a,isLoading:b,hideModelSelector:c,labBot:__bot})=>{if(__bot)return I.createElement(__bot.Editor,{labBot:__bot,dockRef:__bot.editorRef});');
  updated = updated.slice(0, iveSpan.start) + ive + updated.slice(iveSpan.end);

  // --- Real Fve: reuse its qve viewport and native empty/list shell, skip ordinary hooks. ---
  const fveMarker = ',Fve=({cascadeId:a,isBestOfNMode:b,autoScrollRef:c,containerRef:d,';
  const fveEnd = '},$3=I.memo(a=>{var b=a.cascadeId';
  const fveSpan = sliceBetween(updated, fveMarker, fveEnd);
  let fve = fveSpan.text;
  fve = replaceCount(fve, 'overviewReserveStyles:m})=>{', 'overviewReserveStyles:m,labBot:__bot})=>{if(!__bot){');
  fve = replaceCount(fve, 'return I.createElement(mte,{key:a,enabled:x,', '}else{var B=__bot.trajectory;}return I.createElement(__bot?I.Fragment:mte,__bot?null:{key:a,enabled:x,');
  fve = replaceCount(fve, 'I.createElement(fue,{request:v})', '!__bot&&I.createElement(fue,{request:v})');
  fve = replaceCount(fve, 'I.createElement(Kve,null)', '!__bot&&I.createElement(Kve,null)');
  fve = replaceCount(fve, 'I.createElement(qve,{ref:c,key:a,elementBelowRef:h,', 'I.createElement(qve,{ref:c,key:__bot?(__bot.sessionKey||"bot"):a,elementBelowRef:h,');
  fve = replaceCount(fve, 'topDetached:!!y?.requestPageUpdate&&Wf(B)!==0,initialAutoScroll:!Y,followDisabled:!Xf(B),', 'topDetached:__bot?!1:!!y?.requestPageUpdate&&Wf(B)!==0,initialAutoScroll:__bot?!0:!Y,followDisabled:__bot?!1:!Xf(B),');
  fve = replaceCount(fve, 'renderChildren:(ta,Aa,Ca,ya,Ea)=>I.createElement(nId,{liveFromStepIndex:L?0:B.totalStepsLength??0},',
    'renderChildren:(ta,Aa,Ca,ya,Ea)=>__bot?I.createElement(I.Fragment,null,I.createElement(aBd,{trajectorySlice:B,status:__bot.sending?N.CascadeRunStatus.RUNNING:N.CascadeRunStatus.IDLE,pendingAgentMessages:[],forceScrollToBottom:ta,viewportRef:Aa,hideLoadingRow:!!__bot.liveStep,debugMode:false}),__bot.progress,I.createElement("div",{style:{height:48}})):I.createElement(nId,{liveFromStepIndex:L?0:B.totalStepsLength??0},');
  updated = updated.slice(0, fveSpan.start) + fve + updated.slice(fveSpan.end);

  // --- Real ohe: private Bot identity only, preserve ordinary permissions/shortcuts. ---
  updated = replaceCount(updated, 'predictionTurnToken:Ca},ya)=>{', 'predictionTurnToken:Ca,__agyLabBotEditor:__LabBotProp,__agyLabBotDisabled:__LabBotDisabled},ya)=>{');
  updated = replaceCount(updated, 'disabled:Y,disableAutoFocus:!!pa||gb,', `disabled:(${botOn})&&__LabBotDisabled?true:Y,disableAutoFocus:!!pa||gb,`);
  updated = replaceCount(updated, 'hasMicrophone:gd.hasMicrophone&&!Yg?.isOn&&(Ug!=="listening"||ph),', `hasMicrophone:(${botOn})?false:gd.hasMicrophone&&!Yg?.isOn&&(Ug!=="listening"||ph),`);
  updated = replaceCount(updated, 'gl=qa??(fl?am:void 0),hl=(0,I.useMemo)(()=>jhe({sendDisabledReason:qa,isSignedIn:va,hasQuotaOrCredits:V}),[qa,va,V]),Ai=!!(Q&&jb&&b),Lk=!!hl||n||Y,',
    `gl=qa??(fl?am:void 0),hl=(0,I.useMemo)(()=>(${botOn})?null:jhe({sendDisabledReason:qa,isSignedIn:va,hasQuotaOrCredits:V}),[__LabBotProp,qa,va,V]),Ai=!!(Q&&jb&&b),Lk=(${botOn})?false:(!!hl||n||Y),`);
  updated = replaceCount(updated, 'var pk=(0,I.useMemo)(()=>jhe({sendDisabledReason:gl,attachmentsError:fk,\nisSignedIn:va,hasQuotaOrCredits:V}),[gl,fk,va,V]),fm=(0,I.useRef)(!1),',
    `var pk=(0,I.useMemo)(()=>(${botOn})?void 0:jhe({sendDisabledReason:gl,attachmentsError:fk,\nisSignedIn:va,hasQuotaOrCredits:V}),[__LabBotProp,gl,fk,va,V]),fm=(0,I.useRef)(!1),`);
  updated = replaceCount(updated, 'jN("submitPrompt",$r,void 0,{canExecute:Nw,allowInTextInput:!0});', `if(!(${botOn}))jN("submitPrompt",$r,void 0,{canExecute:Nw,allowInTextInput:!0});`);
  updated = replaceCount(updated, 'Tb=lhe(d,k,Ab),', `Tb=(${botOn})?()=>!1:lhe(d,k,Ab),`);
  updated = replaceCount(updated, 'handleMediaPaste:Cd?Ik:void 0,mentionsConfig:f,resolveWorkspaceUrlPreview:Ka,chatPills:db,onDriveLinkResolveError:E,allowDriveContext:G,slashCommandItems:K,',
    `handleMediaPaste:(${botOn})?void 0:Cd?Ik:void 0,mentionsConfig:(${botOn})?void 0:f,resolveWorkspaceUrlPreview:(${botOn})?void 0:Ka,chatPills:(${botOn})?void 0:db,onDriveLinkResolveError:E,allowDriveContext:(${botOn})?!1:G,slashCommandItems:(${botOn})?[]:K,`);
  updated = replaceCount(updated, 'onEditorChange:zb,lexicalRef:Ab,', `onEditorChange:zb,lexicalRef:Ab,disableInlineCompletion:(${botOn})?!0:void 0,`);
  updated = replaceCount(updated, 'messageHistoryConfig:U,isMessageHistoryDisabled:df,', `messageHistoryConfig:(${botOn})?void 0:U,isMessageHistoryDisabled:df,`);
  updated = replaceCount(updated, 'contextMenuPopupFn:tb,', `contextMenuPopupFn:(${botOn})?void 0:tb,`);
  updated = replaceCount(updated, 'cascadeId:Q,enterToSendOnTouch:Xa,sendWithModEnter:ab,', `cascadeId:(${botOn})?void 0:Q,enterToSendOnTouch:Xa,sendWithModEnter:ab,`);

  // Keep the empty Lexical row in flow even when sending temporarily disables editing.
  updated = replaceCount(updated, 'I.createElement(a2b,{placeholder:dk,ariaLabel:wa,',
    `I.createElement(a2b,{placeholder:(${botOn})&&__LabBotDisabled?null:dk,contentEditableClassName:(${botOn})?"agy-lab-bot-text-row":void 0,ariaLabel:wa,`);

  // Native model picker must never publish Bot connections into the host catalogue.
  updated = replaceCount(updated,
    'modelOptions:(agyLabSetLiveModels(a.modelOptions),a.modelOptions),selectedModel:a.selectedModel',
    'modelOptions:(a.__agyLabBotPicker===__LabBotEditor||agyLabSetLiveModels(a.modelOptions),a.modelOptions),selectedModel:a.selectedModel');

  // Host portal is appended as the final sibling of the verified root provider list.
  updated = replaceCount(updated, 'I.createElement(B_d,null),I.createElement(eXd,null))', 'I.createElement(B_d,null),I.createElement(eXd,null),I.createElement(__LabBotPortalHost,null))');

  // Append declarations inside the renderer IIFE body (bridge/suffix are added by the caller).
  return updated + BOT_CORE;
}
