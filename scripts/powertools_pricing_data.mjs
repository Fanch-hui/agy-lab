// Verified official external API pricing baseline (USD per 1M tokens, Standard / Fast / Ultra Fast + >272K).
// Source verified from https://developers.openai.com/api/docs/pricing on 2026-12-06.

export const OPENAI_PRICING_SOURCE = 'https://developers.openai.com/api/docs/pricing';
export const OPENAI_PRICING_VERIFIED_AT = '2026-12-06';
export const OPENAI_LONG_CONTEXT_TOKENS = 272000;

function roundRate(value) {
  return Number(value.toFixed(6));
}

function buildLongContext(rate) {
  return Object.freeze({
    input: roundRate(rate.input * 2),
    ...(rate.cache != null ? { cache: roundRate(rate.cache * 2) } : {}),
    ...(rate.cacheWrite != null ? { cacheWrite: roundRate(rate.cacheWrite * 2) } : {}),
    output: roundRate(rate.output * 1.5),
  });
}

function openaiRate({ model, input, cache = null, cacheWrite = null, output, longContext = false, until, next }) {
  const withTier = entry => Object.freeze({
    input: entry.input,
    ...(entry.cache != null ? { cache: entry.cache } : {}),
    ...(entry.cacheWrite != null ? { cacheWrite: entry.cacheWrite, cacheWriteTtl: '30m' } : {}),
    output: entry.output,
    ...(longContext ? { longContextThreshold: OPENAI_LONG_CONTEXT_TOKENS, longContext: buildLongContext(entry) } : {}),
  });
  const base = withTier({ input, cache, cacheWrite, output });
  return Object.freeze({
    model,
    ...base,
    ...(until && next ? { until, next: withTier(next) } : {}),
    source: OPENAI_PRICING_SOURCE,
    verifiedAt: OPENAI_PRICING_VERIFIED_AT,
    external: true,
  });
}

// Marked external: true so the Pricing table only lists external models configured or observed in AGY Lab,
// while historical & active external requests still resolve API reference cost and cache savings.
export const EXTERNAL_PRICING_BASELINE = Object.freeze([
  // Standard tier (short <=272K, plus official >272K long-context tier where applicable).
  openaiRate({ model: 'gpt-6.2-astra', input: 8, cache: 0.4, cacheWrite: 10, output: 40, longContext: true }),
  openaiRate({ model: 'gpt-6.2-sol', input: 2, cache: 0.1, cacheWrite: 2.5, output: 10, longContext: true }),
  openaiRate({ model: 'gpt-6-astra', input: 10, cache: 1, cacheWrite: 12.5, output: 50, longContext: true }),
  openaiRate({ model: 'gpt-6.1-sol', input: 2, cache: 0.1, cacheWrite: 2.5, output: 10, longContext: true }),
  openaiRate({ model: 'gpt-6.1-terra', input: 1, cache: 0.05, cacheWrite: 1.25, output: 5, longContext: true }),
  openaiRate({ model: 'gpt-6-luna', input: 0.1, cache: 0.01, cacheWrite: 0.125, output: 0.5, longContext: true }),
  openaiRate({ model: 'gpt-6-sol', input: 2, cache: 0.2, cacheWrite: 2.5, output: 10, longContext: true }),
  openaiRate({ model: 'gpt-5.6-sol', input: 5, cache: 0.5, cacheWrite: 6.25, output: 30, longContext: true }),
  openaiRate({ model: 'gpt-5.6-terra', input: 2, cache: 0.2, cacheWrite: 2.5, output: 12, longContext: true }),
  openaiRate({ model: 'gpt-5.6-luna', input: 0.2, cache: 0.02, cacheWrite: 0.25, output: 1.2, longContext: true }),
  openaiRate({ model: 'gpt-5.5', input: 5, cache: 0.5, output: 30, longContext: true }),
  openaiRate({ model: 'gpt-5.5-pro', input: 30, output: 180, longContext: true }),
  openaiRate({ model: 'gpt-5.4', input: 2.5, cache: 0.25, output: 15, longContext: true }),
  openaiRate({ model: 'gpt-5.4-mini', input: 0.75, cache: 0.075, output: 4.5 }),
  openaiRate({ model: 'gpt-5.4-nano', input: 0.2, cache: 0.02, output: 1.25 }),
  openaiRate({ model: 'gpt-5.4-pro', input: 30, output: 180, longContext: true }),
  openaiRate({ model: 'gpt-5.3-codex', input: 1.75, cache: 0.175, output: 14 }),
  openaiRate({ model: 'gpt-5.2', input: 1.75, cache: 0.175, output: 14 }),
  openaiRate({ model: 'gpt-5.2-pro', input: 21, output: 168 }),
  // Fast mode (formerly Priority processing; 2x Standard, 2.5x for gpt-5.5).
  openaiRate({ model: 'gpt-6.2-astra-fast', input: 16, cache: 0.8, cacheWrite: 20, output: 80, longContext: true }),
  openaiRate({ model: 'gpt-6.2-sol-fast', input: 4, cache: 0.2, cacheWrite: 5, output: 20, longContext: true }),
  openaiRate({ model: 'gpt-6-astra-fast', input: 20, cache: 2, cacheWrite: 25, output: 100, longContext: true }),
  openaiRate({ model: 'gpt-6.1-sol-fast', input: 4, cache: 0.2, cacheWrite: 5, output: 20, longContext: true }),
  openaiRate({ model: 'gpt-6.1-terra-fast', input: 2, cache: 0.1, cacheWrite: 2.5, output: 10, longContext: true }),
  openaiRate({ model: 'gpt-6-luna-fast', input: 0.2, cache: 0.02, cacheWrite: 0.25, output: 1, longContext: true }),
  openaiRate({ model: 'gpt-6-sol-fast', input: 4, cache: 0.4, cacheWrite: 5, output: 20, longContext: true }),
  openaiRate({ model: 'gpt-5.6-sol-fast', input: 10, cache: 1, cacheWrite: 12.5, output: 60, longContext: true }),
  openaiRate({ model: 'gpt-5.6-terra-fast', input: 4, cache: 0.4, cacheWrite: 5, output: 24, longContext: true }),
  openaiRate({ model: 'gpt-5.6-luna-fast', input: 0.4, cache: 0.04, cacheWrite: 0.5, output: 2.4, longContext: true }),
  openaiRate({ model: 'gpt-5.5-fast', input: 12.5, cache: 1.25, output: 75 }),
  openaiRate({ model: 'gpt-5.4-fast', input: 5, cache: 0.5, output: 30 }),
  openaiRate({ model: 'gpt-5.4-mini-fast', input: 1.5, cache: 0.15, output: 9 }),
  openaiRate({ model: 'gpt-5.3-codex-fast', input: 3.5, cache: 0.35, output: 28 }),
  openaiRate({ model: 'gpt-5.2-fast', input: 3.5, cache: 0.35, output: 28 }),
  // Ultrafast mode (GPT-6.2 promo 3x through 2027-02-28, list 6x from 2027-03-01; GPT-6/6.1 6x).
  openaiRate({
    model: 'gpt-6.2-astra-ultrafast',
    input: 24, cache: 1.2, cacheWrite: 30, output: 120,
    until: '2027-03-01',
    next: { input: 48, cache: 2.4, cacheWrite: 60, output: 240 },
    longContext: true,
  }),
  openaiRate({
    model: 'gpt-6.2-sol-ultrafast',
    input: 6, cache: 0.3, cacheWrite: 7.5, output: 30,
    until: '2027-03-01',
    next: { input: 12, cache: 0.6, cacheWrite: 15, output: 60 },
    longContext: true,
  }),
  openaiRate({ model: 'gpt-6-astra-ultrafast', input: 60, cache: 6, cacheWrite: 75, output: 300, longContext: true }),
  openaiRate({ model: 'gpt-6.1-sol-ultrafast', input: 12, cache: 0.6, cacheWrite: 15, output: 60, longContext: true }),
]);
