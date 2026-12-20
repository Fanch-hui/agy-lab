"""Keep an explicit Lab pick bound to its connection while the host refreshes models."""

from renderer_roles import IDENT, replace_one


def patch_external_selection(source):
    # The host resolves ordinary choices by label, which is also used by hidden
    # execution slots. Keep the actual row for a Lab pick.
    source = replace_one(
        source, rf'var va=fa\.isCustom\?fa:{IDENT}\(v,t,fa\.label\);if\(va\)\{{fa=n\?\.getState\(\);',
        lambda m: 'const agyId=fa.modelId?.startsWith("agy-ext-")?fa.modelId:void 0;'
        + m[0].replace('fa.isCustom?', 'agyId||fa.isCustom?'),
        "external model picker",
    )
    source = replace_one(
        source, r'model:va\.value,customLabel:va\.isCustom\?\s*va\.label:void 0,contextWindow:ma,pick:',
        r'agyLabModelId:va.modelId?.startsWith("agy-ext-")?va.modelId:void 0,\g<0>', "external model pick identity",
    )
    # Only the conversation owns this guard. Neither global defaults nor a
    # different conversation with the same enum should be affected.
    source = replace_one(
        source, rf'modelPicked:\(a,b\)=>\{{var \{{pick:c,\.\.\.d\}}=b\.payload;{IDENT}\(a,d,d\.fallbackConversationId===void 0\);',
        r'\g<0>if(c&&d.conversationId!==void 0){const entry=a.byConversation[d.conversationId];'
        r'if(d.agyLabModelId)entry.agyLabModelId=d.agyLabModelId;else delete entry.agyLabModelId;}',
        "conversation model pick",
    )
    # Mode reconciliation runs separately from the picker. Its replacement
    # would delete the connection identity before the catalogue guard runs.
    source = replace_one(
        source, r'if\(c\)for\(let \[f,g\]of Object\.entries\(c\)\)b=f,d=g,\(c=a\.byConversation\[b\]\)&&c\.scope===void 0&&',
        r'\g<0>!c.agyLabModelId&&', "mode preset conversation fallback",
    )
    # A delayed generation can start after the pick even though its request was
    # built before it. Wait for the selected model before consuming the pick.
    source = replace_one(
        source, rf'var \{{apply:t,pick:u\}}={IDENT}\(n\.pick,b\.payload\);if\(!k\|\|t\)',
        r'if(n.pick&&q?.agyLabModelId&&q.model!==f&&q.scope===l)return;\g<0>',
        "late trajectory model observation",
    )
    source = replace_one(
        source, r'var c=a\.customModels,d=a\.modelSorts;if\(a\.visibleModelConfigs\.length!==0',
        r'if(b?.agyLabModelId)return a.visibleModelConfigs.find(row=>row.modelId===b.agyLabModelId'
        r'&&!row.disabled&&row.value===b.model);\g<0>', "external selection catalogue lookup",
    )
    # Sending can await editor state, permission writes and cancellation. Read
    # the store again immediately before dispatch. Never retarget queued text.
    source = replace_one(
        source, rf'var (?P<lookup>{IDENT})=\(a,b,c,d,f=!1\)=>{IDENT}\(a\.modelSelection\?\?{IDENT},{IDENT}\(a,d\),b,c,d,f\),',
        r"""
function agyLabCheckFollowUp(state,id,selected,config){
    const pick=state.modelSelection?.byConversation[id];
    if(!pick||(!pick.agyLabModelId&&!selected?.modelId?.startsWith("agy-ext-")))return;
    const current=\g<lookup>(state,id,void 0,pick.scope,true);
    const planner=config?.plannerConfig;
    if(!current||current.modelId!==selected?.modelId||current.value!==selected?.value||
       planner?.planModel!==(current.agyLabByok?.modelId??current.value)||
       (current.agyLabByok&&planner.customModelInfoOverride?.modelName!==current.agyLabByok.modelName)){
        throw Error("The selected model changed or is unavailable. Please reselect it and resend.");
    }
}
\g<0>""", "live conversation model selector",
    )
    return replace_one(
        source, r'let rb=\{\.\.\.ya,cascadeConfig:Za\?void 0:ya\.cascadeConfig,customAgentSpec:Za\?void 0:J\};',
        r'if(!Ba&&!Za&&b===ya.cascadeId&&b!==void 0)agyLabCheckFollowUp(F.getState(),b,t,ya.cascadeConfig);'
        r'\g<0>', "pending follow-up model check",
    )
