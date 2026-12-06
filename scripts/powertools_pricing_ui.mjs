// Declarative Pricing panel UI & styles with inline per-model USD rate editing for bundled Agy Powertools.

export const PRICING_PANEL_CSS = `
      .pt-price-actions{display:inline-flex;align-items:center;justify-content:flex-end;gap:4px}
      .pt-price-act{display:inline-grid;place-items:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--muted-foreground);cursor:pointer;transition:background-color 120ms ease,color 120ms ease}
      .pt-price-act:hover:not(:disabled){background:color-mix(in srgb,var(--foreground) 8%,transparent);color:var(--foreground)}
      .pt-price-act[data-tone=primary]{color:var(--primary)}
      .pt-price-act[data-tone=primary]:hover:not(:disabled){background:color-mix(in srgb,var(--primary) 14%,transparent)}
      .pt-price-act:focus-visible{outline:2px solid var(--primary);outline-offset:-1px}
      .pt-price-act:disabled{opacity:.42;cursor:not-allowed}
      .pt-price-input-wrap{display:inline-flex;align-items:center;gap:2px;height:26px;padding:0 6px;border:1px solid var(--border);border-radius:6px;background:var(--background);color:var(--muted-foreground);font-size:12px}
      .pt-price-input-wrap:focus-within{border-color:var(--primary);box-shadow:0 0 0 2px color-mix(in srgb,var(--primary) 16%,transparent)}
      .pt-price-input{width:56px;border:0;background:transparent;color:var(--foreground);font:inherit;font-variant-numeric:tabular-nums;text-align:right;outline:none;padding:0}
      .pt-price-input::-webkit-inner-spin-button,.pt-price-input::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}
      .pt-price-custom-tag{display:inline-flex;align-items:center;font-size:10.5px;line-height:16px;padding:0 6px;border-radius:4px;font-weight:var(--agy-fw-medium,500);white-space:nowrap;border:1px solid color-mix(in srgb,var(--primary) 34%,var(--border));background:color-mix(in srgb,var(--primary) 12%,transparent);color:var(--primary)}
      .pt-price-tier-tag{display:inline-flex;align-items:center;font-size:10.5px;line-height:16px;padding:0 5px;border-radius:4px;white-space:nowrap;border:1px solid var(--border);background:color-mix(in srgb,var(--secondary) 55%,transparent);color:var(--muted-foreground);cursor:help}`;

export const PRICING_PANEL_BODY = `    function Pricing({dashboard}){
      const [busy,setBusy]=R.useState(false),[error,setError]=R.useState('');
      const [editingId,setEditingId]=R.useState(null);
      const [draft,setDraft]=R.useState({input:'',output:'',cache:'',cacheWrite:''});
      const [saving,setSaving]=R.useState(false);
      const catalog=env.capabilities()?.models||[],models=new Map();
      for(const config of catalog){const rawId=(config.modelId&&!/^(?:agy-ext-|MODEL_PLACEHOLDER_)/i.test(config.modelId))?config.modelId:config.label;const {id,effort}=D.modelIdentity(rawId);if(!id)continue;if(!models.has(id))models.set(id,new Set());if(effort)models.get(id).add(effort);}
      const pricingInfo=dashboard?.pricing||{};
      const rates=pricingInfo.rates||[];
      const pricingMode=activePricingMode(dashboard);
      const cur=activeCurrency();
      const formatUnitRate=val=>val==null?'-':(cur==='USD'?\`$\${val}\`:money(val));
      const today=new Date().toISOString().slice(0,10);
      const extractSpeed=label=>{
        const clean=String(label||'').replace(/\\([^)]*\\)/g,' ').trim();
        if(!clean)return '';
        if(/(?:^|[\\s\\-_·])ultra[\\s\\-_]?fast$/i.test(clean))return 'ultrafast';
        if(/(?:^|[\\s\\-_·])(?:fast|priority)$/i.test(clean))return 'fast';
        const dot=clean.indexOf('·');
        if(dot>=0){
          const head=clean.slice(0,dot).trim();
          if(/(?:^|[\\s\\-_])ultra[\\s\\-_]?fast$/i.test(head))return 'ultrafast';
          if(/(?:^|[\\s\\-_])(?:fast|priority)$/i.test(head))return 'fast';
        }
        return '';
      };
      const priceBaseKey=label=>{
        const speed=extractSpeed(label);
        let s=String(label||'');
        const dot=s.indexOf('·');
        if(dot>=0)s=s.slice(0,dot);
        const base=s.toLowerCase().replace(/\\([^)]*\\)/g,'').trim()
          .replace(/^(?:openai|anthropic|google|deepseek|xai|meta-llama|mistralai|qwen)\\//,'')
          .replace(/\\s+/g,'-')
          .replace(/(?:-(?:ultra-fast|ultrafast|fast|priority|flex|none|minimal|low|medium|high|xhigh|extra-high|max|thinking))+$/,'')
          .replace(/(claude-(?:opus|sonnet|haiku)-\\d+)\\.(\\d+)/,'$1-$2');
        return base&&speed?\`\${base}-\${speed}\`:base;
      };
      const priceOverrideKey=label=>{
        const raw=String(label||'').trim();
        if(!raw)return '';
        if(raw.includes('·'))return raw.replace(/\\s*\\([^)]*\\)\\s*/g,' ').split('·').map(p=>p.trim().replace(/\\s+/g,' ')).filter(Boolean).join(' · ').toLowerCase();
        return priceBaseKey(raw);
      };
      const lookupRate=id=>{
        const exactKey=priceOverrideKey(id);
        const exactCustom=exactKey&&rates.find(r=>r.custom&&(r.model===exactKey||r.overrideKey===exactKey));
        if(exactCustom)return exactCustom;
        const baseKey=priceBaseKey(id);
        const baseCustom=baseKey&&rates.find(r=>r.custom&&(r.model===baseKey||r.overrideKey===baseKey));
        if(baseCustom)return baseCustom;
        const exact=rates.find(r=>!r.custom&&r.model===id);
        if(exact)return exact;
        if(!baseKey)return null;
        let match=rates.find(r=>!r.custom&&r.model===baseKey)||null;
        if(!match){
          for(const cand of rates){
            if(cand.custom)continue;
            const tierSuffix=baseKey.startsWith(\`\${cand.model}-\`)?baseKey.slice(cand.model.length+1):'';
            if(tierSuffix&&!/^(?:pro|mini|nano|lite|flash|ultra|turbo|codex|spark|sol|terra|luna|astra|opus|sonnet|haiku|fast|ultrafast|priority|flex)(?:-|$)/i.test(tierSuffix)&&(!match||cand.model.length>match.model.length))match=cand;
          }
        }
        return match;
      };
      const seenKeys=new Set(),all=[];
      const pushModel=label=>{
        const textId=String(label||'').trim();
        if(!textId)return;
        const norm=priceOverrideKey(textId)||textId.toLowerCase();
        if(seenKeys.has(norm))return;
        seenKeys.add(norm);
        all.push(textId);
      };
      for(const r of rates){if(!r.external)pushModel(r.model);}
      for(const id of models.keys())pushModel(id);
      for(const req of (dashboard?.requests||[])){
        if(!req?.model||!String(req.model).includes('·'))continue;
        const {id}=D.modelIdentity(req.model);
        if(id)pushModel(id);
      }
      for(const r of rates){if(r.custom)pushModel(r.displayModel||r.model);}
      const hasCustom=rates.some(r=>r.custom);
      const reload=()=>Promise.all([env.refreshState?.(),env.loadDashboard(true,{refreshQuota:false})]);
      const refresh=async()=>{setBusy(true);setError('');try{await env.request('pricing.refresh');await reload();}catch(e){setError(e.message);}finally{setBusy(false);}};
      const switchMode=next=>{if(next===pricingMode)return;void env.change?.({pricingMode:next});};
      const startEdit=(id,active)=>{
        setError('');
        setEditingId(id);
        setDraft({
          input:active?.input!=null?String(active.input):'',
          output:active?.output!=null?String(active.output):'',
          cache:active?.cache!=null?String(active.cache):'',
          cacheWrite:active?.cacheWrite!=null?String(active.cacheWrite):''
        });
      };
      const cancelEdit=()=>{setEditingId(null);setError('');};
      const saveEdit=async id=>{
        if(saving)return;
        const reqNum=(raw,label)=>{
          const s=String(raw??'').trim();
          if(!s)throw new Error(text(\`请填写\${label}单价\`,\`Enter \${label} price\`));
          const v=Number(s);
          if(!Number.isFinite(v)||v<0||v>100000)throw new Error(text(\`\${label}单价无效\`,\`Invalid \${label} price\`));
          return v;
        };
        const optNum=(raw,label)=>{
          const s=String(raw??'').trim();
          if(!s)return null;
          const v=Number(s);
          if(!Number.isFinite(v)||v<0||v>100000)throw new Error(text(\`\${label}单价无效\`,\`Invalid \${label} price\`));
          return v;
        };
        setSaving(true);setError('');
        try{
          const payload={
            model:id,
            input:reqNum(draft.input,text('输入','input')),
            output:reqNum(draft.output,text('输出','output')),
            cache:optNum(draft.cache,text('缓存读取','cache read')),
            cacheWrite:optNum(draft.cacheWrite,text('缓存写入','cache write'))
          };
          await env.request('pricing.setOverride',payload);
          setEditingId(null);
          await reload();
        }catch(e){setError(e.message||String(e));}
        finally{setSaving(false);}
      };
      const resetRow=async (id,overrideKey)=>{
        if(saving||busy)return;
        setSaving(true);setError('');
        try{
          await env.request('pricing.resetOverride',{model:overrideKey||id});
          if(editingId===id)setEditingId(null);
          await reload();
        }catch(e){setError(e.message||String(e));}
        finally{setSaving(false);}
      };
      const resetAll=async()=>{
        if(saving||busy)return;
        setSaving(true);setError('');
        try{
          await env.request('pricing.resetOverride',{all:true});
          setEditingId(null);
          await reload();
        }catch(e){setError(e.message||String(e));}
        finally{setSaving(false);}
      };
      const svgIcon=(pathD,size=14)=>h('svg',{width:size,height:size,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.9,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true},...pathD.map((d,i)=>h('path',{key:i,d})));
      const editSvg=svgIcon(['M12 20h9','M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z']);
      const checkSvg=svgIcon(['M20 6 9 17l-5-5']);
      const closeSvg=svgIcon(['M18 6 6 18','M6 6l12 12']);
      const resetSvg=svgIcon(['M3 7v6h6','M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13']);
      return h('div',{className:'pt-stack'},
        h('div',{className:'pt-row pt-muted'},
          h('span',{'data-testid':'agy-price-unit-label'},text(\`每百万 Token 单价 (\${cur})\`,\`Price per 1M tokens (\${cur})\`)),
          h('div',{className:'pt-price-controls'},
            h('div',{className:'pt-price-mode',role:'group','aria-label':text('费用估算口径','Cost estimation basis'),'data-testid':'agy-pricing-mode'},
              h('button',{type:'button',className:'pt-price-mode-btn','aria-pressed':pricingMode==='standard','data-testid':'agy-pricing-mode-standard',onClick:()=>switchMode('standard')},text('正式标准价','Standard')),
              h('button',{type:'button',className:'pt-price-mode-btn','aria-pressed':pricingMode==='promo','data-testid':'agy-pricing-mode-promo',onClick:()=>switchMode('promo')},text('含 API 优惠','API promo'))),
            hasCustom&&h(Uy,{variant:'secondary',size:'sm',onClick:()=>{void resetAll();},disabled:busy||saving,'data-testid':'agy-price-reset-all'},text('恢复默认','Reset all')),
            h(Uy,{variant:'secondary',size:'sm',onClick:()=>{void refresh();},disabled:busy||saving,'data-testid':'agy-price-refresh'},text(busy?'正在拉取…':'重新拉取价格',busy?'Fetching…':'Fetch prices again')))),
        error&&h('div',{role:'alert',className:'pt-error-text',style:{color:'var(--pt-error-text)'}},error),
        h('div',{className:'pt-card pt-table-wrap'},
          h('table',{className:'pt-table','data-testid':'agy-price-table'},
            h('thead',null,h('tr',null,...['模型','输入','输出','缓存读取',text('缓存写入','Cache write'),''].map((label,index)=>h('th',{key:index,className:index?'numeric':''},t(label))))),
            h('tbody',null,...all.map(id=>{
              const rate=lookupRate(id);
              const isCustom=Boolean(rate?.custom);
              const hasScheduled=Boolean(!isCustom&&rate?.until&&rate?.next);
              const promoActive=Boolean(hasScheduled&&today<rate.until);
              const active=hasScheduled?(pricingMode==='standard'?rate.next:(today>=rate.until?rate.next:rate)):rate;
              const through=promoActive?promoThroughDate(rate.until):'';
              const efforts=[...(models.get(id)||[])].sort((a,b)=>['none','minimal','low','medium','high','xhigh','max'].indexOf(a)-['none','minimal','low','medium','high','xhigh','max'].indexOf(b));
              const isOrchestrator=!active&&/orchestrator/i.test(id);
              const promoTagText=text(\`API 优惠至 \${through}\`,\`API promo thru \${through}\`);
              const showPromoTag=promoActive&&pricingMode==='promo';
              const promoTagTip=showPromoTag?text(\`\${rate.until} 起恢复正式标准价（输入 \${formatUnitRate(rate.next.input)} / 输出 \${formatUnitRate(rate.next.output)}）\`,\`Standard list pricing (\${formatUnitRate(rate.next.input)} in / \${formatUnitRate(rate.next.output)} out) starts \${rate.until}\`):undefined;
              const longCtx=active?.longContext;
              const longThresholdK=active?.longContextThreshold?Math.round(active.longContextThreshold/1000):272;
              const longCtxTip=longCtx?text(\`单次输入超过 \${longThresholdK}K 按长上下文阶梯：输入 \${formatUnitRate(longCtx.input)} / 输出 \${formatUnitRate(longCtx.output)}\${longCtx.cache!=null?\` / 缓存 \${formatUnitRate(longCtx.cache)}\`:''}\`,\`Prompts >\${longThresholdK}K use long-context tier: \${formatUnitRate(longCtx.input)} in / \${formatUnitRate(longCtx.output)} out\${longCtx.cache!=null?\` / \${formatUnitRate(longCtx.cache)} cached\`:''}\`):undefined;
              const isEditing=editingId===id;
              const cacheWriteTip=active?.cacheWriteTtl==='30m'?text('30 分钟缓存写入','30-minute cache write'):(active?.cacheWriteTtl?text('5 分钟缓存写入','5-minute cache write'):undefined);
              const editField=(field,ariaLabel,placeholder='')=>h('td',{key:field,className:'numeric'},
                h('label',{className:'pt-price-input-wrap'},
                  h('span',{'aria-hidden':true},'$'),
                  h('input',{
                    type:'number',min:'0',step:'any',className:'pt-price-input',
                    value:draft[field],placeholder,disabled:saving,'aria-label':\`\${ariaLabel} (USD)\`,
                    'data-testid':\`agy-price-input-\${field}\`,
                    onChange:e=>{const v=e.target.value;setDraft(prev=>({...prev,[field]:v}));},
                    onKeyDown:e=>{if(e.key==='Enter'){e.preventDefault();void saveEdit(id);}else if(e.key==='Escape'){e.preventDefault();cancelEdit();}}
                  })));
              return h('tr',{key:id,'data-model':id,'data-custom':isCustom?'true':undefined},
                h('td',null,
                  h('div',{className:'pt-price-model'},id),
                  (efforts.length>0||showPromoTag||isCustom||longCtx)&&h('div',{className:'pt-efforts'},
                    ...efforts.map(effort=>h('span',{key:effort,className:'pt-effort','data-pt-tip':text('思考深度','Reasoning effort')},({none:'None',low:'Low',medium:'Medium',high:'High',xhigh:'XHigh',max:'Max',minimal:'Minimal',thinking:'Thinking'})[effort]||effort)),
                    isCustom&&h('span',{className:'pt-price-custom-tag','data-testid':'agy-price-custom-tag'},text('自定义','Custom')),
                    showPromoTag&&h('span',{className:'pt-price-promo-tag','data-active':'true','data-testid':'agy-price-promo-tag','data-pt-tip':promoTagTip},promoTagText),
                    longCtx&&h('span',{className:'pt-price-tier-tag','data-pt-tip':longCtxTip},\`>\${longThresholdK}K\`))),
                isOrchestrator
                  ?h('td',{colSpan:5,className:'numeric pt-muted'},text('按实际规划 / 执行模型计价','Priced by underlying planner / execution model'))
                  :isEditing
                    ?h(R.Fragment,null,
                      editField('input',text('输入','Input')),
                      editField('output',text('输出','Output')),
                      editField('cache',text('缓存读取','Cache read'),'-'),
                      editField('cacheWrite',text('缓存写入','Cache write'),'-'),
                      h('td',{className:'numeric'},
                        h('div',{className:'pt-price-actions'},
                          h('button',{type:'button',className:'pt-price-act','data-tone':'primary','data-testid':'agy-price-save','aria-label':text('保存','Save'),'data-pt-tip':text('保存 (USD)','Save (USD)'),disabled:saving,onClick:()=>{void saveEdit(id);}},checkSvg),
                          h('button',{type:'button',className:'pt-price-act','data-testid':'agy-price-cancel','aria-label':text('取消','Cancel'),'data-pt-tip':text('取消','Cancel'),disabled:saving,onClick:cancelEdit},closeSvg))))
                    :h(R.Fragment,null,
                      ...[active?.input,active?.output,active?.cache,active?.cacheWrite].map((value,index)=>h('td',{key:index,className:'numeric','data-pt-tip':index===3?cacheWriteTip:undefined},formatUnitRate(value))),
                      h('td',{className:'numeric'},
                        h('div',{className:'pt-price-actions'},
                          h('button',{type:'button',className:'pt-price-act','data-testid':'agy-price-edit','aria-label':text('编辑价格','Edit price'),'data-pt-tip':text('编辑单价 (USD / 1M)','Edit price (USD / 1M)'),disabled:busy||saving,onClick:()=>startEdit(id,active)},editSvg),
                          isCustom&&h('button',{type:'button',className:'pt-price-act','data-testid':'agy-price-reset','aria-label':text('恢复默认','Reset default'),'data-pt-tip':text('恢复默认价格','Reset to default'),disabled:busy||saving,onClick:()=>{void resetRow(id,rate?.overrideKey);}},resetSvg),
                          rate?.source&&h('a',{href:rate.source,target:'_blank',rel:'noopener noreferrer','aria-label':t('官方价格'),'data-pt-tip':t('官方价格'),className:'pt-price-act'},icon('open_in_new',14))))));
            })))));
    }`;
