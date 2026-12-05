// Adapt bundled Agy Powertools modules so AGY Lab external models (e.g. "gpt-6.2-sol · ChatGPT 订阅 (High)")
// are recognized cleanly across Overview, Quota isolation, Pricing, Orchestrator context, Subagents, and Cache.
import path from 'node:path';

const OPENAI_PRICING_SOURCE = 'https://openai.com/api/pricing/';
const OPENAI_PRICING_VERIFIED_AT = '2026-12-04';

// Official OpenAI standard API rates (USD per 1M tokens, short-context tier).
// Marked external: true so the Pricing table only lists external models actually configured in AGY Lab,
// while historical & active external requests still resolve API reference cost and cache savings.
export const EXTERNAL_PRICING_BASELINE = Object.freeze([
  { model: 'gpt-6.2-astra', input: 8, cache: 0.4, output: 40 },
  { model: 'gpt-6.2-sol', input: 2, cache: 0.1, output: 10 },
  { model: 'gpt-6.1-sol', input: 2, cache: 0.1, output: 10 },
  { model: 'gpt-6.1-terra', input: 1, cache: 0.05, output: 5 },
  { model: 'gpt-6-astra', input: 10, cache: 1, output: 50 },
  { model: 'gpt-6-sol', input: 2, cache: 0.1, output: 10 },
  { model: 'gpt-6-luna', input: 0.1, cache: 0.01, output: 0.5 },
  { model: 'gpt-5.6-sol', input: 5, cache: 0.5, output: 30 },
  { model: 'gpt-5.6-terra', input: 2, cache: 0.2, output: 12 },
  { model: 'gpt-5.6-luna', input: 0.2, cache: 0.02, output: 1.2 },
  { model: 'gpt-5.4', input: 2.5, cache: 0.25, output: 15 },
].map(rate => Object.freeze({
  ...rate,
  source: OPENAI_PRICING_SOURCE,
  verifiedAt: OPENAI_PRICING_VERIFIED_AT,
  external: true,
})));

const EXTERNAL_BASELINE_JS = JSON.stringify(EXTERNAL_PRICING_BASELINE);

export async function adaptExternalModelBackend(libDir, { patchFile, replaceOnce }) {
  // Note: dashboard.mjs and account-helpers.mjs are concatenated into a shared browser IIFE
  // via .replaceAll('export function', 'function'), so avoid top-level export const or colliding names.
  await patchFile(path.join(libDir, 'dashboard.mjs'), src => {
    src = replaceOnce(
      src,
      `export function modelIdentity(label='') {
  const raw=String(label||'').trim();
  const effort=raw.match(/\\((low|medium|high|xhigh|extra\\s+high|max|minimal|thinking)\\)|[-_\\s](low|medium|high|xhigh|extra\\s+high|max|minimal)$/i);
  const depth=(effort?.[1]||effort?.[2]||'').toLowerCase().replace(/^extra\\s+high$/,'xhigh');`,
      `function isLabExternalModel(label='') {
  return /^(?:agy-ext-|MODEL_PLACEHOLDER_)|·/i.test(String(label || ''));
}
export function modelIdentity(label='') {
  const raw=String(label||'').trim();
  const effort=raw.match(/\\((none|low|medium|high|xhigh|extra\\s+high|max|minimal|thinking)\\)|[-_\\s](none|low|medium|high|xhigh|extra\\s+high|max|minimal)$/i);
  const depth=(effort?.[1]||effort?.[2]||'').toLowerCase().replace(/^extra\\s+high$/,'xhigh');
  if(raw.includes('·')){
    const cleanId=raw.replace(/\\s*\\([^)]*\\)\\s*/g,' ').split('·').map(part=>part.trim().replace(/\\s+/g,' ')).filter(Boolean).join(' · ');
    return {id:cleanId,effort:depth};
  }`,
      'dashboard.mjs modelIdentity external models',
    );
    src = replaceOnce(
      src,
      `function requestQuotaPoolKey(modelLabel = '', hasArgonPool = false) {
  const raw = String(modelLabel || '');`,
      `function requestQuotaPoolKey(modelLabel = '', hasArgonPool = false) {
  const raw = String(modelLabel || '');
  if (isLabExternalModel(raw)) return '';`,
      'dashboard.mjs requestQuotaPoolKey external exclusion',
    );
    src = replaceOnce(
      src,
      `    const billedAt = request.timestampMs + (Number.isFinite(request.durationMs) && request.durationMs > 0 ? request.durationMs : 0);
    if (billedAt < start || billedAt > now) return false;`,
      `    const billedAt = request.timestampMs + (Number.isFinite(request.durationMs) && request.durationMs > 0 ? request.durationMs : 0);
    if (isLabExternalModel(request.model)) {
      const extStart = (status === 'active' || status === 'expired') ? start : rollingStart;
      return billedAt >= extStart && billedAt <= now;
    }
    if (billedAt < start || billedAt > now) return false;`,
      'dashboard.mjs resolveWeeklyQuotaWindow external match',
    );
    src = replaceOnce(
      src,
      'for(const model of catalog){const {id}=modelIdentity(model.modelId||model.label);if(!models.has(id))models.set(id,emptyModel(id));}',
      "for(const model of catalog){const rawCatalogId=(model.modelId&&!/^(?:agy-ext-|MODEL_PLACEHOLDER_)/i.test(model.modelId))?model.modelId:model.label;const {id}=modelIdentity(rawCatalogId);if(id&&!models.has(id))models.set(id,emptyModel(id));}",
      'dashboard.mjs summarizeRequests catalog external labels',
    );
    src = replaceOnce(
      src,
      `  const width=Math.max(1,range.end-range.start);
  for(const r of selected){`,
      `  const bucketStart=range?.status==='unstarted'&&selected.some(r=>isLabExternalModel(r.model))?Math.min(range.start,range.end-WEEKLY_QUOTA_DURATION_MS):range.start;
  const width=Math.max(1,range.end-bucketStart);
  for(const r of selected){`,
      'dashboard.mjs summarizeRequests unstarted external bucket span',
    );
    return replaceOnce(
      src,
      'const index=Math.min(31,Math.max(0,Math.floor((r.timestampMs-range.start)/width*32)));',
      'const index=Math.min(31,Math.max(0,Math.floor((r.timestampMs-bucketStart)/width*32)));',
      'dashboard.mjs summarizeRequests bucket index',
    );
  });

  await patchFile(path.join(libDir, 'quota.mjs'), src => replaceOnce(
    src,
    `function requestQuotaPoolKey(modelLabel = '', hasArgonPool = false) {
  const raw = String(modelLabel || '');`,
    `function requestQuotaPoolKey(modelLabel = '', hasArgonPool = false) {
  const raw = String(modelLabel || '');
  if (/^(?:agy-ext-|MODEL_PLACEHOLDER_)|·/i.test(raw)) return '';`,
    'quota.mjs requestQuotaPoolKey external exclusion',
  ));

  await patchFile(path.join(libDir, 'account-helpers.mjs'), src => replaceOnce(
    src,
    `export function resolveModelQuotaGroup(modelLabel = '', groups = []) {
  let raw = String(modelLabel || '').trim();
  if (!raw) return '';`,
    `export function resolveModelQuotaGroup(modelLabel = '', groups = []) {
  let raw = String(modelLabel || '').trim();
  if (!raw || /^(?:agy-ext-|MODEL_PLACEHOLDER_)|·/i.test(raw)) return '';`,
    'account-helpers.mjs resolveModelQuotaGroup external exclusion',
  ));

  await patchFile(path.join(libDir, 'context.mjs'), src => {
    src = replaceOnce(
      src,
      `export function shortModelName(name) {
  const clean = String(name || '').replace(/\\s*\\([^)]*\\)\\s*/g, ' ').trim();
  if (!clean) return 'Unknown';`,
      `export function shortModelName(name) {
  const clean = String(name || '').replace(/\\s*\\([^)]*\\)\\s*/g, ' ').trim();
  if (!clean) return 'Unknown';
  if (clean.includes('·')) {
    const [head, ...rest] = clean.split('·');
    const base = head.trim().replace(/^(?:openai|anthropic|google|deepseek|xai|meta-llama|mistralai|qwen)\\//i, '');
    const tail = rest.join('·').trim();
    const speedMatch = tail.match(/\\b(Ultra\\s+Fast|Fast)$/i);
    const speedTag = speedMatch ? speedMatch[1].replace(/\\s+/g, ' ').replace(/\\b\\w/g, ch => ch.toUpperCase()) : '';
    const suffix = speedTag && !new RegExp(\`\\\\b\${speedTag.replace(/\\s+/g, '\\\\s+')}$\`, 'i').test(base) ? \` \${speedTag}\` : '';
    if (base) return \`\${base}\${suffix}\`;
  }`,
      'context.mjs shortModelName external models',
    );
    src = replaceOnce(
      src,
      `    const shortName = shortModelName(g.modelName);
    const key = \`\${role}:\${shortName.toLowerCase()}\`;`,
      `    const shortName = shortModelName(g.modelName);
    const modelIdentityKey = g.modelName.includes('·')
      ? g.modelName.replace(/\\s*\\([^)]*\\)\\s*/g, ' ').trim().toLowerCase()
      : shortName.toLowerCase();
    const key = \`\${role}:\${modelIdentityKey}\`;`,
      'context.mjs modelContexts distinct external providers',
    );
    return replaceOnce(
      src,
      `  const models = [...map.values()].map(entry => {
    const isCurrent = entry.key === lastKey;`,
      `  const distinctLabelsByShort = new Map();
  for (const entry of map.values()) {
    const labelNoEffort = entry.fullName.replace(/\\s*\\([^)]*\\)\\s*/g, ' ').trim();
    if (!distinctLabelsByShort.has(entry.shortName)) distinctLabelsByShort.set(entry.shortName, new Set());
    distinctLabelsByShort.get(entry.shortName).add(labelNoEffort.toLowerCase());
  }
  const models = [...map.values()].map(rawEntry => {
    const entry = (distinctLabelsByShort.get(rawEntry.shortName)?.size || 0) > 1
      ? { ...rawEntry, shortName: rawEntry.fullName.replace(/\\s*\\([^)]*\\)\\s*/g, ' ').trim() }
      : rawEntry;
    const isCurrent = entry.key === lastKey;`,
      'context.mjs modelContexts disambiguate duplicate shortNames',
    );
  });

  await patchFile(path.join(libDir, 'subagents.mjs'), src => replaceOnce(
    src,
    `  const stripped = raw.replace(/\\s*\\([^)]*\\)\\s*/g, ' ').replace(/\\s+/g, ' ').trim();`,
    `  let stripped = raw.replace(/\\s*\\([^)]*\\)\\s*/g, ' ').replace(/\\s+/g, ' ').trim();
  if (stripped.includes('·')) {
    const [head, ...rest] = stripped.split('·');
    const base = head.trim().replace(/^(?:openai|anthropic|google|deepseek|xai|meta-llama|mistralai|qwen)\\//i, '');
    const tail = rest.join('·').trim();
    const speedMatch = tail.match(/\\b(Ultra\\s+Fast|Fast)$/i);
    const speedTag = speedMatch ? speedMatch[1].replace(/\\s+/g, ' ').replace(/\\b\\w/g, ch => ch.toUpperCase()) : '';
    const suffix = speedTag && !new RegExp(\`\\\\b\${speedTag.replace(/\\s+/g, '\\\\s+')}$\`, 'i').test(base) ? \` \${speedTag}\` : '';
    if (base) stripped = \`\${base}\${suffix}\`;
  }`,
    'subagents.mjs shortSubagentModel external models',
  ));

  await patchFile(path.join(libDir, 'pricing.mjs'), src => {
    src = replaceOnce(
      src,
      "export function modelKey(label) { return String(label||'').toLowerCase().replace(/\\([^)]*\\)/g,'').trim().replace(/\\s+/g,'-').replace(/(claude-(?:opus|sonnet|haiku)-\\d+)\\.(\\d+)/,'$1-$2'); }",
      `const externalBaseline=${EXTERNAL_BASELINE_JS};
export function modelKey(label) {
  let raw=String(label||'');
  const dot=raw.indexOf('·');
  if(dot>=0)raw=raw.slice(0,dot);
  return raw.toLowerCase().replace(/\\([^)]*\\)/g,'').trim()
    .replace(/^(?:openai|anthropic|google|deepseek|xai|meta-llama|mistralai|qwen)\\//,'')
    .replace(/\\s+/g,'-')
    .replace(/(?:-(?:ultra-fast|ultrafast|fast|priority|flex|none|minimal|low|medium|high|xhigh|extra-high|max|thinking))+$/,'')
    .replace(/(claude-(?:opus|sonnet|haiku)-\\d+)\\.(\\d+)/,'$1-$2');
}`,
      'pricing.mjs modelKey & externalBaseline',
    );
    src = replaceOnce(
      src,
      `      if (key.startsWith(\`\${candidate.model}-\`) && (!rate || candidate.model.length > rate.model.length)) {`,
      `      const tierSuffix = key.startsWith(\`\${candidate.model}-\`) ? key.slice(candidate.model.length + 1) : '';
      if (tierSuffix && !/^(?:pro|mini|nano|lite|flash|ultra|turbo|codex|spark|sol|terra|luna|astra|opus|sonnet|haiku)(?:-|$)/i.test(tierSuffix) && (!rate || candidate.model.length > rate.model.length)) {`,
      'pricing.mjs resolveActiveRate tier guard',
    );
    return replaceOnce(
      src,
      'const defaults=[...baseline,...partnerBaseline];',
      'const defaults=[...baseline,...partnerBaseline,...externalBaseline];',
      'pricing.mjs createPricingStore defaults',
    );
  });

  await patchFile(path.join(libDir, 'analytics.mjs'), src => {
    src = replaceOnce(
      src,
      '  if (options?.includeCli !== false) {',
      '  if (options?.includeCli !== false && !globalThis.__agyLabPowertoolsPaths) {',
      'analytics.mjs disable external CLI dir scan in Lab',
    );
    src = replaceOnce(
      src,
      `function loadDbEventsCache(dataDir, convDir) {
  if (loadedDiskDirs.has(dataDir)) return;
  loadedDiskDirs.add(dataDir);
  const cachePath = join(dataDir, 'plugin_data', 'agy-powertools', 'db-events-cache.json');`,
      `function normalizePathKey(target) {
  const resolved = resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function powertoolsCacheDir(dataDir) {
  const lab = globalThis.__agyLabPowertoolsPaths;
  if (lab?.dataDir && lab?.appDataDir && normalizePathKey(dataDir) === normalizePathKey(lab.appDataDir)) return lab.dataDir;
  return join(dataDir, 'plugin_data', 'agy-powertools');
}

function loadDbEventsCache(dataDir, convDir) {
  if (loadedDiskDirs.has(dataDir)) return;
  loadedDiskDirs.add(dataDir);
  const cachePath = join(powertoolsCacheDir(dataDir), 'db-events-cache.json');`,
      'analytics.mjs loadDbEventsCache dataDir',
    );
    src = replaceOnce(
      src,
      `function saveDbEventsCache(dataDir, convDir, activeFileNames) {
  const directory = join(dataDir, 'plugin_data', 'agy-powertools');`,
      `function saveDbEventsCache(dataDir, convDir, activeFileNames) {
  const directory = powertoolsCacheDir(dataDir);`,
      'analytics.mjs saveDbEventsCache dataDir',
    );
    src = replaceOnce(
      src,
      `function mergeUsageArchive(dataDir, parsedIds, liveEvents, now) {
  const directory = join(dataDir, 'plugin_data', 'agy-powertools');`,
      `function mergeUsageArchive(dataDir, parsedIds, liveEvents, now) {
  const directory = powertoolsCacheDir(dataDir);`,
      'analytics.mjs mergeUsageArchive dataDir',
    );
    src = replaceOnce(
      src,
      "    const archivePath = join(dataDir, 'plugin_data', 'agy-powertools', 'usage-history-cache.json');",
      "    const archivePath = join(powertoolsCacheDir(dataDir), 'usage-history-cache.json');",
      'analytics.mjs usageDashboard archivePath',
    );
    return replaceOnce(
      src,
      "    const dbCachePath = join(dataDir, 'plugin_data', 'agy-powertools', 'db-events-cache.json');",
      "    const dbCachePath = join(powertoolsCacheDir(dataDir), 'db-events-cache.json');",
      'analytics.mjs usageDashboard dbCachePath',
    );
  });

  await patchFile(path.join(libDir, 'native-host.mjs'), src => replaceOnce(
    src,
    "      ? entry.modelName.replace(/\\s*\\((?:low|medium|high|xhigh|extra\\s+high|max|minimal|thinking)\\)\\s*/gi, ' ').trim()",
    "      ? entry.modelName.replace(/\\s*\\((?:none|low|medium|high|xhigh|extra\\s+high|max|minimal|thinking)\\)\\s*/gi, ' ').trim()",
    'native-host.mjs buildSessionModelBreakdown none effort',
  ));
}

export async function adaptExternalModelFrontend(libDir, { patchFile, replaceOnce }) {
  await patchFile(path.join(libDir, 'native-client.js'), src => replaceOnce(
    src,
    'cachedCapabilityModels = Array.isArray(rawConfigs) ? rawConfigs.map(m=>({label:m.label,modelId:m.modelId})) : EMPTY_CAPABILITY_MODELS;',
    "cachedCapabilityModels = Array.isArray(rawConfigs) ? rawConfigs.map(m=>({label:m.label,modelId:/^(?:agy-ext-|MODEL_PLACEHOLDER_)/i.test(m.modelId||'')?'':m.modelId})) : EMPTY_CAPABILITY_MODELS;",
    'native-client.js capabilities external modelId',
  ));

  await patchFile(path.join(libDir, 'native-ui.js'), src => {
    src = replaceOnce(
      src,
      `      const shortModelFallback = name => {
        const clean = String(name || '').replace(/\\s*\\([^)]*\\)\\s*/g, ' ').trim();
        if (!clean) return 'Unknown';`,
      `      const shortModelFallback = name => {
        const clean = String(name || '').replace(/\\s*\\([^)]*\\)\\s*/g, ' ').trim();
        if (!clean) return 'Unknown';
        if (clean.includes('·')) {
          const [head, ...rest] = clean.split('·');
          const base = head.trim().replace(/^(?:openai|anthropic|google|deepseek|xai|meta-llama|mistralai|qwen)\\//i, '');
          const tail = rest.join('·').trim();
          const speedMatch = tail.match(/\\b(Ultra\\s+Fast|Fast)$/i);
          const speedTag = speedMatch ? speedMatch[1].replace(/\\s+/g, ' ').replace(/\\b\\w/g, ch => ch.toUpperCase()) : '';
          const suffix = speedTag && !new RegExp(\`\\\\b\${speedTag.replace(/\\s+/g, '\\\\s+')}$\`, 'i').test(base) ? \` \${speedTag}\` : '';
          if (base) return \`\${base}\${suffix}\`;
        }`,
      'native-ui.js shortModelFallback external models',
    );
    src = replaceOnce(
      src,
      "            ? entry.modelName.replace(/\\s*\\((?:low|medium|high|xhigh|extra\\s+high|max|minimal|thinking)\\)\\s*/gi, ' ').trim()",
      "            ? entry.modelName.replace(/\\s*\\((?:none|low|medium|high|xhigh|extra\\s+high|max|minimal|thinking)\\)\\s*/gi, ' ').trim()",
      'native-ui.js modelBreakdown none effort',
    );
    return replaceOnce(
      src,
      `      const label = String(modelLabel || adapter.capabilities?.()?.model || '');
      const hasArgon = groups.some(`,
      `      const label = String(modelLabel || adapter.capabilities?.()?.model || '');
      if (/^(?:agy-ext-|MODEL_PLACEHOLDER_)|·/i.test(label)) return null;
      const hasArgon = groups.some(`,
      'native-ui.js resolveComposerQuotaBuckets external exclusion',
    );
  });

  await patchFile(path.join(libDir, 'native-panels.js'), src => {
    src = replaceOnce(
      src,
      '      for(const config of catalog){const {id,effort}=D.modelIdentity(config.modelId||config.label);if(!models.has(id))models.set(id,new Set());if(effort)models.get(id).add(effort);}',
      "      for(const config of catalog){const rawId=(config.modelId&&!/^(?:agy-ext-|MODEL_PLACEHOLDER_)/i.test(config.modelId))?config.modelId:config.label;const {id,effort}=D.modelIdentity(rawId);if(!id)continue;if(!models.has(id))models.set(id,new Set());if(effort)models.get(id).add(effort);}",
      'native-panels.js Pricing catalog external labels',
    );
    src = replaceOnce(
      src,
      '      const all=[...new Set([...rates.map(r=>r.model),...models.keys()])];',
      `      const priceBaseKey=label=>{
        let s=String(label||'');
        const dot=s.indexOf('·');
        if(dot>=0)s=s.slice(0,dot);
        return s.toLowerCase().replace(/\\([^)]*\\)/g,'').trim()
          .replace(/^(?:openai|anthropic|google|deepseek|xai|meta-llama|mistralai|qwen)\\//,'')
          .replace(/\\s+/g,'-')
          .replace(/(?:-(?:ultra-fast|ultrafast|fast|priority|flex|none|minimal|low|medium|high|xhigh|extra-high|max|thinking))+$/,'')
          .replace(/(claude-(?:opus|sonnet|haiku)-\\d+)\\.(\\d+)/,'$1-$2');
      };
      const lookupRate=id=>{
        const exact=rates.find(r=>r.model===id);
        if(exact)return exact;
        const key=priceBaseKey(id);
        if(!key)return null;
        let match=rates.find(r=>r.model===key)||null;
        if(!match){
          for(const cand of rates){
            const tierSuffix=key.startsWith(\`\${cand.model}-\`)?key.slice(cand.model.length+1):'';
            if(tierSuffix&&!/^(?:pro|mini|nano|lite|flash|ultra|turbo|codex|spark|sol|terra|luna|astra|opus|sonnet|haiku)(?:-|$)/i.test(tierSuffix)&&(!match||cand.model.length>match.model.length))match=cand;
          }
        }
        return match;
      };
      const all=[...new Set([...rates.filter(r=>!r.external).map(r=>r.model),...models.keys()])];`,
      'native-panels.js Pricing lookupRate & external filtering',
    );
    src = replaceOnce(
      src,
      '              const rate=rates.find(r=>r.model===id);',
      '              const rate=lookupRate(id);',
      'native-panels.js Pricing use lookupRate',
    );
    src = replaceOnce(
      src,
      "              const efforts=[...(models.get(id)||[])].sort((a,b)=>['minimal','low','medium','high','xhigh','max'].indexOf(a)-['minimal','low','medium','high','xhigh','max'].indexOf(b));",
      "              const efforts=[...(models.get(id)||[])].sort((a,b)=>['none','minimal','low','medium','high','xhigh','max'].indexOf(a)-['none','minimal','low','medium','high','xhigh','max'].indexOf(b));",
      'native-panels.js Pricing effort sort includes none',
    );
    return replaceOnce(
      src,
      "({low:'Low',medium:'Medium',high:'High',xhigh:'XHigh',max:'Max',minimal:'Minimal',thinking:'Thinking'})[effort]||effort",
      "({none:'None',low:'Low',medium:'Medium',high:'High',xhigh:'XHigh',max:'Max',minimal:'Minimal',thinking:'Thinking'})[effort]||effort",
      'native-panels.js Pricing effort labels include none',
    );
  });
}
