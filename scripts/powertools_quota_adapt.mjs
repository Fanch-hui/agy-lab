// Adapt bundled Agy Powertools Overview quota so AGY Lab renders its own managed
// ChatGPT subscription quota (real 5h/7d % when available, otherwise local stats / limit status)
// without re-enabling upstream codex-bridge scraping.
import path from 'node:path';

function patchSettings(src, replaceOnce) {
  return replaceOnce(
    src,
    '      try { return labSafe(normalizeSettings(existsSync(path) ? JSON.parse(readFileSync(path, \'utf8\')) : {})); }',
    '      try { const raw = existsSync(path) ? JSON.parse(readFileSync(path, \'utf8\')) : {}; const seeded = (globalThis.__agyLabPowertoolsPaths && raw && typeof raw === \'object\' && !Object.hasOwn(raw, \'overviewCodexQuota\')) ? { overviewCodexQuota: true, ...raw } : raw; return labSafe(normalizeSettings(seeded)); }',
    'settings.mjs default overviewCodexQuota on in Lab',
  );
}

function patchHost(src, replaceOnce) {
  src = replaceOnce(
    src,
    'export function startNativeIntegration({ parseSessionData, portFile, listTargets, labMode = false,',
    'export function startNativeIntegration({ parseSessionData, portFile, listTargets, labMode = false, labChatgptQuota = null,',
    'native-host.mjs labChatgptQuota param',
  );
  src = replaceOnce(
    src,
    `        else if (labMode && request.method === 'codexQuota.read') {
          reply = { codexQuota: null, labManaged: true };
        }`,
    `        else if (labMode && request.method === 'codexQuota.read') {
          const allowed = !isSshWindow() && !isRemoteSshEnvironment({ platform, env, wsl }) && codexQuotaEnabled();
          const codexQuota = allowed && typeof labChatgptQuota?.read === 'function'
            ? await labChatgptQuota.read({ force: request.force === true }) : null;
          reply = { codexQuota: allowed ? codexQuota : null, labManaged: true };
        }
        else if (labMode && request.method === 'codexQuota.openUsage') {
          if (typeof labChatgptQuota?.openUsage === 'function') await labChatgptQuota.openUsage();
          reply = { ok: true, labManaged: true };
        }`,
    'native-host.mjs labChatgptQuota RPCs',
  );
  src = replaceOnce(
    src,
    '  const broadcastCustomCss = (css, { settingsObj = settings.get(), revision = customCssRevision } = {}) => {',
    `  const unsubscribeLabChatgptQuota = labMode && typeof labChatgptQuota?.subscribe === 'function'
    ? labChatgptQuota.subscribe(event => {
      if (stopped || !codexQuotaEnabled()) return;
      const expression = \`globalThis.__agyPowertoolsSetCodexQuota?.(\${JSON.stringify(event?.overview ?? null)})\`;
      for (const client of clients.values()) {
        if (!client.sshHost && client.sshKind !== 'ssh') void client.send('Runtime.evaluate', { expression }).catch(() => {});
      }
    }) : null;
  const broadcastCustomCss = (css, { settingsObj = settings.get(), revision = customCssRevision } = {}) => {`,
    'native-host.mjs labChatgptQuota subscribe',
  );
  return replaceOnce(
    src,
    '    await wslBridge?.close?.();',
    '    try { unsubscribeLabChatgptQuota?.(); } catch {}\n    await wslBridge?.close?.();',
    'native-host.mjs labChatgptQuota unsubscribe',
  );
}

function patchUi(src, replaceOnce) {
  src = replaceOnce(
    src,
    'overviewQuota: false, overviewCodexQuota: false,',
    'overviewQuota: false, overviewCodexQuota: Boolean(globalThis.__agyLabManaged),',
    'native-ui.js default overviewCodexQuota',
  );
  return replaceOnce(
    src,
    'codexQuota:()=>codexQuotaEnabled()?codexQuota:null, refreshCodexQuota,',
    "codexQuota:()=>codexQuotaEnabled()?codexQuota:null, refreshCodexQuota, openCodexUsage:()=>{if(globalThis.__agyLabManaged)void request('codexQuota.openUsage',{},5000).catch(()=>{});},",
    'native-ui.js openCodexUsage',
  );
}

function patchPanels(src, replaceOnce) {
  src = replaceOnce(
    src,
    `      const codexQuotaLabel=text('显示本机 Codex 额度','Show local Codex quota');
      const codexQuotaDescription=text('在概览中显示本机 Codex 的 5 小时与周剩余额度。','Show remaining 5-hour and weekly quota for local Codex in Overview.');`,
    `      const codexQuotaLabel=globalThis.__agyLabManaged?text('显示 ChatGPT 订阅额度','Show ChatGPT subscription quota'):text('显示本机 Codex 额度','Show local Codex quota');
      const codexQuotaDescription=globalThis.__agyLabManaged?text('在概览中显示当前 ChatGPT 订阅账号的剩余额度或本机统计。','Show active ChatGPT subscription remaining quota or local usage in Overview.'):text('在概览中显示本机 Codex 的 5 小时与周剩余额度。','Show remaining 5-hour and weekly quota for local Codex in Overview.');`,
    'native-panels.js lab ChatGPT quota setting label',
  );
  return replaceOnce(
    src,
    `      if(!rows.length&&!codexPills.length)return null;
      const badge=rows.length?(open?String(rows.length):(minBucket?\`\${minBucket.pct}%\`:String(rows.length))):undefined;
      const badgeTone=!open&&minBucket&&minBucket.tone!=='ok'?minBucket.tone:undefined;
      const renderPills=buckets=>h('span',{className:'pt-ov-quota-pills'},...buckets.map(b=>{
        const winLbl=b.win==='weekly'?text('周','7d'):'5h';
        const resetTip=fmtReset(b.resetMs);
        return h('span',{key:b.id,className:'pt-ov-qpill','data-tone':b.tone,'data-pt-tip':resetTip?\`\${winLbl} \${b.pct}% (\${resetTip})\`:\`\${winLbl} \${b.pct}%\`,'data-pt-tip-place':'left'},
          h('span',{className:'pt-muted',style:{fontSize:10.5}},winLbl),
          h('span',null,\`\${b.pct}%\`),
          h('span',{className:'pt-ov-qpill-bar',style:{width:\`\${b.pct}%\`}}));
      }));
      const children=rows.map(({group,idx,ordered})=>h('button',{
        key:group.displayName||idx,type:'button',className:'pt-ov-quota-row',
        'data-testid':\`agy-overview-quota-row-\${idx}\`,
        onClick:()=>{env.openManagementTab?.('quota');}
      },
        h('span',{className:'pt-label',style:{fontWeight:'var(--agy-fw-medium,500)'}},shortLabel(group)),
        renderPills(ordered)));
      if(codexPills.length)children.push(h('div',{key:'codex',className:'pt-ov-quota-row pt-ov-codex-quota','data-testid':'agy-overview-quota-codex'},
        h('span',{className:'pt-label',style:{fontWeight:'var(--agy-fw-medium,500)'}},'Codex'),renderPills(codexPills)));`,
    `      const labChatgptRow=Boolean(globalThis.__agyLabManaged&&codexQuota);
      if(!rows.length&&!codexPills.length&&!labChatgptRow)return null;
      const badge=rows.length?(open?String(rows.length):(minBucket?\`\${minBucket.pct}%\`:String(rows.length))):undefined;
      const badgeTone=!open&&minBucket&&minBucket.tone!=='ok'?minBucket.tone:undefined;
      const fmtTok=n=>{const v=Number(n)||0;return v>=1e6?\`\${(v/1e6).toFixed(v>=1e7?0:1)}M\`:v>=1e3?\`\${(v/1e3).toFixed(v>=1e5?0:1)}K\`:String(Math.round(v));};
      const renderPills=buckets=>h('span',{className:'pt-ov-quota-pills'},...buckets.map(b=>{
        const winLbl=b.win==='weekly'?text('周','7d'):'5h';
        const resetTip=fmtReset(b.resetMs);
        return h('span',{key:b.id,className:'pt-ov-qpill','data-tone':b.tone,'data-pt-tip':resetTip?\`\${winLbl} \${b.pct}% (\${resetTip})\`:\`\${winLbl} \${b.pct}%\`,'data-pt-tip-place':'left'},
          h('span',{className:'pt-muted',style:{fontSize:10.5}},winLbl),
          h('span',null,\`\${b.pct}%\`),
          h('span',{className:'pt-ov-qpill-bar',style:{width:\`\${b.pct}%\`}}));
      }));
      const children=rows.map(({group,idx,ordered})=>h('button',{
        key:group.displayName||idx,type:'button',className:'pt-ov-quota-row',
        'data-testid':\`agy-overview-quota-row-\${idx}\`,
        onClick:()=>{env.openManagementTab?.('quota');}
      },
        h('span',{className:'pt-label',style:{fontWeight:'var(--agy-fw-medium,500)'}},shortLabel(group)),
        renderPills(ordered)));
      if(labChatgptRow){
        const w5=codexQuota.localUsage?.window5h||{},w7=codexQuota.localUsage?.window7d||{};
        const t5=(w5.inputTokens||0)+(w5.outputTokens||0),t7=(w7.inputTokens||0)+(w7.outputTokens||0);
        const tipLines=[
          [codexQuota.email||'',codexQuota.planLabel?(\`(\${codexQuota.planLabel})\`):''].filter(Boolean).join(' '),
          codexQuota.source==='codex-bridge'?text('来源：本机 Codex（邮箱匹配）','Source: local Codex (matched)')
            :codexQuota.source==='siwc-header'?text('来源：SIWC 响应头','Source: SIWC headers')
              :text('来源：本机统计','Source: local usage'),
          w5.requests>0?text(\`本机 5h：\${fmtTok(t5)} tok（\${w5.requests} 次）\`,\`Local 5h: \${fmtTok(t5)} tok (\${w5.requests})\`):'',
          w7.requests>0?text(\`本机 7d：\${fmtTok(t7)} tok（\${w7.requests} 次）\`,\`Local 7d: \${fmtTok(t7)} tok (\${w7.requests})\`):'',
          codexQuota.codexAccountMismatch?text('本机 Codex 登录了其他账号','Local Codex uses another account'):'',
          text('点击打开 ChatGPT 官网用量页','Click to open ChatGPT Usage')
        ].filter(Boolean).join(' · ');
        const renderLabFallback=()=>{
          const pills=[];
          if(codexQuota.limitHitAt){
            pills.push(h('span',{key:'hit',className:'pt-ov-qpill','data-tone':'critical','data-pt-tip':tipLines,'data-pt-tip-place':'left'},text('已限额','Limit')));
          }else if(w5.requests>0||w7.requests>0){
            if(w5.requests>0)pills.push(h('span',{key:'l5',className:'pt-ov-qpill','data-tone':'ok','data-pt-tip':tipLines,'data-pt-tip-place':'left'},h('span',{className:'pt-muted',style:{fontSize:10.5}},'5h'),h('span',null,fmtTok(t5))));
            if(w7.requests>0&&(!w5.requests||t7>t5))pills.push(h('span',{key:'l7',className:'pt-ov-qpill','data-tone':'ok','data-pt-tip':tipLines,'data-pt-tip-place':'left'},h('span',{className:'pt-muted',style:{fontSize:10.5}},text('周','7d')),h('span',null,fmtTok(t7))));
          }else{
            pills.push(h('span',{key:'active',className:'pt-ov-qpill','data-tone':'ok','data-pt-tip':tipLines,'data-pt-tip-place':'left'},text('已连接','Active')));
          }
          return h('span',{className:'pt-ov-quota-pills'},...pills);
        };
        const rowLabel=codexQuota.planLabel?\`ChatGPT · \${codexQuota.planLabel}\`:'ChatGPT';
        children.push(h('button',{key:'codex',type:'button',className:'pt-ov-quota-row pt-ov-codex-quota','data-testid':'agy-overview-quota-codex','data-pt-tip':tipLines,'data-pt-tip-place':'left',onClick:()=>{env.openCodexUsage?.();}},
          h('span',{className:'pt-label',style:{fontWeight:'var(--agy-fw-medium,500)'}},rowLabel),
          codexPills.length?renderPills(codexPills):renderLabFallback()));
      }else if(codexPills.length)children.push(h('div',{key:'codex',className:'pt-ov-quota-row pt-ov-codex-quota','data-testid':'agy-overview-quota-codex'},
        h('span',{className:'pt-label',style:{fontWeight:'var(--agy-fw-medium,500)'}},'Codex'),renderPills(codexPills)));`,
    'native-panels.js OverviewQuota Lab ChatGPT row',
  );
}

export async function adaptChatgptQuota(libDir, { patchFile, replaceOnce }) {
  for (const [name, patch] of [
    ['settings.mjs', patchSettings],
    ['native-host.mjs', patchHost],
    ['native-ui.js', patchUi],
    ['native-panels.js', patchPanels],
  ]) {
    await patchFile(path.join(libDir, name), source => patch(source, replaceOnce));
  }
}
