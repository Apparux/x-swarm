export interface TokenUsage {
  input_tokens: number;          // uncached input tokens
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  total_tokens: number;
  cost_usd: number | null;
  cost_source: 'provider' | 'estimated' | 'unavailable';
}

type ModelPricing = {
  inputPerMillion: number;
  outputPerMillion: number;
  cacheReadPerMillion: number;
  cacheCreatePerMillion: number;
};

// Conservative family-level estimates (USD / 1M tokens) used only when the CLI omits cost_usd.
const MODEL_PRICING: Array<{ pattern: RegExp; price: ModelPricing }> = [
  { pattern: /opus/i, price: { inputPerMillion: 15, outputPerMillion: 75, cacheReadPerMillion: 1.5, cacheCreatePerMillion: 18.75 } },
  { pattern: /sonnet/i, price: { inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheCreatePerMillion: 3.75 } },
  { pattern: /haiku/i, price: { inputPerMillion: 0.8, outputPerMillion: 4, cacheReadPerMillion: 0.08, cacheCreatePerMillion: 1 } },
  { pattern: /gpt-5|codex/i, price: { inputPerMillion: 2.5, outputPerMillion: 10, cacheReadPerMillion: 0.25, cacheCreatePerMillion: 2.5 } },
  { pattern: /\bo[34](?:-|$)/i, price: { inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 0.5, cacheCreatePerMillion: 2 } },
  { pattern: /gemini-.*(?:pro|neon|carbon|ultra)/i, price: { inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.31, cacheCreatePerMillion: 1.25 } },
  { pattern: /gemini-.*flash/i, price: { inputPerMillion: 0.3, outputPerMillion: 2.5, cacheReadPerMillion: 0.075, cacheCreatePerMillion: 0.3 } },
];

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function posFloat(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function computeCacheHitRate(inputTokens: number, cacheReadTokens: number): number | null {
  const read = Math.max(0, cacheReadTokens);
  if (read <= 0) return null;
  const denom = Math.max(Math.max(0, inputTokens) + read, 1);
  return Math.min(1, Math.max(0, read / denom));
}

export function estimateUsageCostUsd(
  model: string | null | undefined,
  counts: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_creation_tokens: number },
): number | null {
  const name = model?.trim();
  if (!name) return null;
  const entry = MODEL_PRICING.find(item => item.pattern.test(name));
  if (!entry) return null;
  const p = entry.price;
  const usd = (
    counts.input_tokens * p.inputPerMillion
    + counts.output_tokens * p.outputPerMillion
    + counts.cache_read_tokens * p.cacheReadPerMillion
    + counts.cache_creation_tokens * p.cacheCreatePerMillion
  ) / 1_000_000;
  return Number(usd.toFixed(6));
}

export function buildTokenUsage(params: {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  provider_cost_usd?: number | null;
  model?: string | null;
}): TokenUsage | undefined {
  const input_tokens = nonNegInt(params.input_tokens);
  const output_tokens = nonNegInt(params.output_tokens);
  const cache_read_tokens = nonNegInt(params.cache_read_tokens);
  const cache_creation_tokens = nonNegInt(params.cache_creation_tokens);
  const total_tokens = input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens;
  const providerCost = posFloat(params.provider_cost_usd);
  if (total_tokens === 0 && providerCost === null) return undefined;

  if (providerCost !== null) {
    return {
      input_tokens,
      output_tokens,
      cache_read_tokens,
      cache_creation_tokens,
      total_tokens,
      cost_usd: Number(providerCost.toFixed(6)),
      cost_source: 'provider',
    };
  }
  const estimated = estimateUsageCostUsd(params.model, {
    input_tokens,
    output_tokens,
    cache_read_tokens,
    cache_creation_tokens,
  });
  return {
    input_tokens,
    output_tokens,
    cache_read_tokens,
    cache_creation_tokens,
    total_tokens,
    cost_usd: estimated,
    cost_source: estimated !== null ? 'estimated' : 'unavailable',
  };
}

export function extractClaudeUsage(resultEvent: Record<string, any>, model?: string | null): TokenUsage | undefined {
  const usage = resultEvent?.usage;
  if (!usage || typeof usage !== 'object') return undefined;
  return buildTokenUsage({
    input_tokens: nonNegInt(usage.input_tokens),
    output_tokens: nonNegInt(usage.output_tokens),
    cache_read_tokens: nonNegInt(usage.cache_read_input_tokens ?? usage.cache_read_tokens),
    cache_creation_tokens: nonNegInt(usage.cache_creation_input_tokens ?? usage.cache_creation_tokens),
    provider_cost_usd: posFloat(resultEvent.total_cost_usd ?? resultEvent.cost_usd),
    model: typeof resultEvent.model === 'string' ? resultEvent.model : model,
  });
}

export function extractCodexUsage(stdout: string, model?: string | null): TokenUsage | undefined {
  let input = 0;
  let cached = 0;
  let output = 0;
  let cost = 0;
  let hasCost = false;
  let found = false;

  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;
    let ev: Record<string, any>;
    try { ev = JSON.parse(trimmed); } catch { continue; }
    if (ev.type !== 'turn.completed' || !ev.usage || typeof ev.usage !== 'object') continue;
    found = true;
    const turnIn = nonNegInt(ev.usage.input_tokens);
    const turnCached = nonNegInt(ev.usage.cached_input_tokens ?? ev.usage.cache_read_input_tokens);
    // Codex reports total input_tokens including cached_input_tokens; convert to uncached input.
    input += Math.max(0, turnIn - turnCached);
    cached += turnCached;
    output += nonNegInt(ev.usage.output_tokens);
    const turnCost = posFloat(ev.usage.cost_usd ?? ev.cost_usd);
    if (turnCost !== null) {
      cost += turnCost;
      hasCost = true;
    }
  }
  if (!found) return undefined;
  return buildTokenUsage({
    input_tokens: input,
    output_tokens: output,
    cache_read_tokens: cached,
    provider_cost_usd: hasCost ? cost : null,
    model,
  });
}

export function extractAgyUsage(resultPayload: Record<string, any>, model?: string | null): TokenUsage | undefined {
  const usage = resultPayload?.usage ?? resultPayload?.stats ?? resultPayload?.token_usage;
  if (!usage || typeof usage !== 'object') return undefined;
  const rawInput = nonNegInt(usage.input_tokens ?? usage.prompt_tokens ?? usage.inputTokens);
  const cacheRead = nonNegInt(usage.cache_read_tokens ?? usage.cached_tokens ?? usage.cached_input_tokens ?? usage.cachedContentTokenCount);
  const cacheCreate = nonNegInt(usage.cache_creation_tokens ?? usage.cache_write_tokens);
  const uncached = usage.cached_input_tokens !== undefined ? Math.max(0, rawInput - cacheRead) : rawInput;
  return buildTokenUsage({
    input_tokens: uncached,
    output_tokens: nonNegInt(usage.output_tokens ?? usage.completion_tokens ?? usage.outputTokens ?? usage.candidatesTokenCount),
    cache_read_tokens: cacheRead,
    cache_creation_tokens: cacheCreate,
    provider_cost_usd: posFloat(usage.cost_usd ?? resultPayload.cost_usd ?? resultPayload.total_cost_usd),
    model: typeof resultPayload.model === 'string' ? resultPayload.model : model,
  });
}
