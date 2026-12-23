/**
 * Transparent resource accounting.
 *
 * TAMAS reports exactly what the provider reports. When a provider (or a local server) omits
 * token counts we do not invent them: `requests` stays exact and `tokensReported` is false.
 * Costs are only shown when the user configured prices (`pricing` in the config), so a missing
 * price is never silently turned into a fake number.
 */

export interface ProviderUsage { inputTokens?: number; outputTokens?: number }

export interface UsageCounters {
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

export interface ModelUsage extends UsageCounters {
  provider: string;
  model: string;
}

export interface UsageSnapshot {
  totals: UsageCounters;
  byModel: ModelUsage[];
  /** Which models reported token counts (false => tokens are under-counted). */
  tokensReported: boolean;
}

export interface Price { input: number; output: number }
/** USD per 1M tokens, keyed by "provider/model", "model", or "*". */
export type Pricing = Record<string, Price>;

interface SerializedUsage { totals?: Partial<UsageCounters>; byModel?: Partial<ModelUsage>[] }

const emptyCounters = (): UsageCounters => ({ requests: 0, inputTokens: 0, outputTokens: 0 });

export class UsageTracker {
  private models = new Map<string, ModelUsage>();
  private total = emptyCounters();
  private reported = false;
  private reportedCalls = 0;

  reset(): void { this.models.clear(); this.total = emptyCounters(); this.reported = false; this.reportedCalls = 0; }

  /** Record one model request. `usage` is whatever the provider reported (may be empty). */
  add(provider: string, model: string, usage: ProviderUsage | undefined): void {
    const key = `${provider}/${model}`;
    let m = this.models.get(key);
    if (!m) { m = { provider, model, ...emptyCounters() }; this.models.set(key, m); }
    for (const t of [this.total, m]) {
      t.requests++;
      if (typeof usage?.inputTokens === 'number' && Number.isFinite(usage.inputTokens)) t.inputTokens += usage.inputTokens;
      if (typeof usage?.outputTokens === 'number' && Number.isFinite(usage.outputTokens)) t.outputTokens += usage.outputTokens;
    }
    if (typeof usage?.inputTokens === 'number' || typeof usage?.outputTokens === 'number') { this.reported = true; this.reportedCalls++; }
  }

  totals(): UsageCounters { return { ...this.total }; }
  because(): ModelUsage[] { return [...this.models.values()].map((m) => ({ ...m })); }
  snapshot(): UsageSnapshot { return { totals: this.totals(), byModel: this.because(), tokensReported: this.reported }; }

  /** Merge persisted counters (e.g. a resumed session) without losing the current run. */
  merge(s: SerializedUsage | undefined): void {
    if (!s) return;
    const t = s.totals;
    if (t && typeof t.requests === 'number') {
      this.total.requests += t.requests;
      this.total.inputTokens += t.inputTokens ?? 0;
      this.total.outputTokens += t.outputTokens ?? 0;
    }
    for (const m of s.byModel ?? []) {
      if (!m || typeof m.provider !== 'string' || typeof m.model !== 'string') continue;
      const key = `${m.provider}/${m.model}`;
      const cur = this.models.get(key) ?? { provider: m.provider, model: m.model, ...emptyCounters() };
      cur.requests += m.requests ?? 0;
      cur.inputTokens += m.inputTokens ?? 0;
      cur.outputTokens += m.outputTokens ?? 0;
      this.models.set(key, cur);
    }
    if (this.total.inputTokens > 0 || this.total.outputTokens > 0) this.reported = true;
  }

  toJSON(): { totals: UsageCounters; byModel: ModelUsage[] } {
    return { totals: this.totals(), byModel: this.because() };
  }
}

/** Look up a price: exact "provider/model", then "model", then the catch-all "*". */
export function priceFor(pricing: Pricing | undefined, provider: string, model: string): Price | undefined {
  if (!pricing) return undefined;
  return pricing[`${provider}/${model}`] ?? pricing[model] ?? pricing['*'];
}

export interface CostBreakdown {
  usd: number;
  /** Models with tokens but no configured price (their cost is missing from `usd`). */
  unpriced: string[];
}

/** Total estimated cost in USD and the models that could not be priced. */
export function costOf(byModel: ModelUsage[], pricing: Pricing | undefined): CostBreakdown {
  let usd = 0;
  const unpriced: string[] = [];
  for (const m of byModel) {
    const p = priceFor(pricing, m.provider, m.model);
    if (!p) { if (m.inputTokens || m.outputTokens) unpriced.push(`${m.provider}/${m.model}`); continue; }
    usd += (m.inputTokens / 1_000_000) * p.input + (m.outputTokens / 1_000_000) * p.output;
  }
  return { usd, unpriced };
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0';
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

export function formatCost(usd: number): string {
  if (!Number.isFinite(usd)) return '$0';
  if (usd === 0) return '$0';
  if (usd < 0.0001) return `$${usd.toExponential(2)}`;
  if (usd < 1) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}
