// USD cost of one model request — a straight port of SynapsCLI's pricing table:
//   agent-runtime/crates/agent-core/src/pricing.rs @ a9e9840c (2026-10-10, "fix/pricing-table");
//   the provider rows (openai_row … kimi_row, provider_row, estimated_row, the provider-row
//   cost path, listed_prices / has_list_price, openai_write_multiplier) @ SynapsCLI #479
//   (fix/openai-telemetry-record, 2026-12-16).
// Keep it in lockstep with that file; it is the single source of truth.
// Prices are USD per million tokens, API list price (an estimate, not an invoice).
//
// Cache, relative to the input price: reads × cacheReadMultiplier (0.10 default,
// 0.05 Opus/Sonnet 5.5, 0.025 Fable/Mythos 5.1), 5m writes 1.25×, 1h writes 2×.
// Haiku 5.5 is tiered on the prompt (input + cache read + cache writes) > 100k.
// Other providers (OpenAI, Gemini, xAI, Groq, Kimi) have their own row, found by the route
// prefix of the model id as written (`openai-codex/gpt-6.3-astra`): input, output and
// cached-input prices, and a long tier that the whole request pays. OpenAI cache writes bill
// at OpenAI's write price (1.25× input for GPT-5.6+), not at Anthropic's TTL multipliers.

const HAIKU_5_5_TIER_TOKENS = 100_000;

function suffixOk(rest: string): boolean {
  if (rest === "" || rest === "-latest" || rest === ":0" || rest === "-v1:0") return true;
  let date: string;
  if (rest.startsWith("-") || rest.startsWith("@")) date = rest.slice(1);
  else return false;
  return date.length >= 8 && /^\d{8}/.test(date) && (date.slice(8) === "" || date.slice(8) === "-v1:0");
}

/** Whole-version match, dotted or hyphenated minor (`opus-5-5` ≡ `opus-5.5`). */
export function isVersion(model: string, version: string): boolean {
  const cands = [version];
  const i = version.lastIndexOf("-");
  if (i > 0) {
    const prefix = version.slice(0, i), minor = version.slice(i + 1);
    if (/\d$/.test(prefix) && /^\d*$/.test(minor)) cands.push(`${prefix}.${minor}`);
  }
  for (const v of cands) {
    let from = 0;
    for (;;) {
      const at = model.indexOf(v, from);
      if (at < 0) break;
      const before = at === 0 ? "" : model[at - 1];
      if ((at === 0 || before === "-" || before === "/" || before === ".") && suffixOk(model.slice(at + v.length))) return true;
      from = at + 1;
    }
  }
  return false;
}

export const isLegacyOpus = (m: string) => ["3-opus", "opus-3", "opus-4", "opus-4-0", "opus-4-1"].some((v) => isVersion(m, v));

// ── Provider rows: pricing.rs openai_row … kimi_row, provider_row ─────────────
// OpenAI, Standard tier: https://developers.openai.com/api/docs/pricing (read
// 2026-12-16). "Long" is ">272K input tokens", so 272_001 and up.

type Rates = { input: number; output: number; cached: number };
type ProviderRow = { base: Rates; long: [number, Rates] | null };
const rates = (input: number, output: number, cached: number): Rates => ({ input, output, cached });
const flat = (input: number, output: number, cached: number): ProviderRow => ({ base: rates(input, output, cached), long: null });
const tiered = (base: Rates, longFrom: number, long: Rates): ProviderRow => ({ base, long: [longFrom, long] });

function openaiRow(id: string): ProviderRow | null {
  const L = 272_001;
  switch (id) {
    case "gpt-6.3-astra": return tiered(rates(8, 40, 0.4), L, rates(16, 60, 0.8));
    case "gpt-6.2-astra": return tiered(rates(8, 40, 0.4), L, rates(16, 60, 0.8));
    case "gpt-6.2-sol": return tiered(rates(2, 10, 0.1), L, rates(4, 15, 0.2));
    case "gpt-6.1-sol": return tiered(rates(2, 10, 0.1), L, rates(4, 15, 0.2));
    case "gpt-6.1-terra": return tiered(rates(1, 5, 0.05), L, rates(2, 7.5, 0.1));
    case "gpt-6-astra": return tiered(rates(10, 50, 1), L, rates(20, 75, 2));
    case "gpt-6-sol": return tiered(rates(2, 10, 0.2), L, rates(4, 15, 0.4));
    case "gpt-6-luna": return tiered(rates(0.1, 0.5, 0.01), L, rates(0.2, 0.75, 0.02));
    case "gpt-5.6-sol": return tiered(rates(5, 30, 0.5), L, rates(10, 45, 1));
    case "gpt-5.6-terra": return tiered(rates(2, 12, 0.2), L, rates(4, 18, 0.4));
    case "gpt-5.6-luna": return tiered(rates(0.2, 1.2, 0.02), L, rates(0.4, 1.8, 0.04));
    case "gpt-5.5": return tiered(rates(5, 30, 0.5), L, rates(10, 45, 1));
    case "gpt-5.4": return tiered(rates(2.5, 15, 0.25), L, rates(5, 22.5, 0.5));
    case "gpt-5.4-mini": return flat(0.75, 4.5, 0.075);
    case "gpt-5.3-codex": return flat(1.75, 14, 0.175);
    case "gpt-5-mini": return flat(0.25, 2, 0.025);
    default: return null;
  }
}

// Google Gemini API, Standard paid tier, text input: https://aistudio.google.com/docs/pricing
// (read 2026-11-23). Long tier is "prompts > 200k tokens".
function geminiRow(id: string): ProviderRow | null {
  const L = 200_001;
  switch (id) {
    case "gemini-3.1-pro-preview": return tiered(rates(2, 12, 0.2), L, rates(4, 18, 0.4));
    case "gemini-3-flash-preview": return flat(0.5, 3, 0.05);
    case "gemini-3.1-flash-lite": return flat(0.25, 1.5, 0.025);
    case "gemini-2.5-pro": return tiered(rates(1.25, 10, 0.125), L, rates(2.5, 15, 0.25));
    case "gemini-2.5-flash": return flat(0.3, 2.5, 0.03);
    default: return null;
  }
}

// xAI: https://docs.x.ai/developers/pricing (read 2026-11-23). Long tier is "≥ 200k prompt tokens".
function xaiRow(id: string): ProviderRow | null {
  const L = 200_000;
  switch (id) {
    case "grok-4.7": case "grok-4.6": return tiered(rates(2, 6, 0.5), L, rates(4, 12, 1));
    case "grok-4.5": case "grok-4.5-latest": return tiered(rates(2, 6, 0.3), L, rates(4, 12, 0.6));
    case "grok-4.3": case "grok-4.3-latest": case "grok-4.20-0309-reasoning": case "grok-4.20-0309-non-reasoning":
    case "grok-4.20-multi-agent-0309": return tiered(rates(1.25, 2.5, 0.2), L, rates(2.5, 5, 0.4));
    default: return null;
  }
}

// Groq: https://console.groq.com/docs/models (read 2026-11-23); cached input is "a 50% discount".
function groqRow(id: string): ProviderRow | null {
  switch (id) {
    case "openai/gpt-oss-120b": return flat(0.15, 0.6, 0.075);
    case "openai/gpt-oss-20b": return flat(0.075, 0.3, 0.0375);
    default: return null;
  }
}

// Kimi (Moonshot AI) API: https://platform.kimi.ai/docs/pricing/chat (read 2026-11-23).
function kimiRow(id: string): ProviderRow | null {
  switch (id) {
    case "kimi-k3.1-pro": return flat(2, 10, 0.2);
    case "kimi-k3.1-pro-highspeed": return flat(4, 20, 0.2);
    case "kimi-k3": return flat(3, 15, 0.3);
    case "kimi-k2.7-code": return flat(0.95, 4, 0.19);
    case "kimi-k2.7-code-highspeed": return flat(1.9, 8, 0.38);
    case "kimi-k2.6": return flat(0.95, 4, 0.16);
    default: return null;
  }
}

/** Route prefix and model id of a full model string; a bare id has no route. */
function splitRoute(m: string): [string | null, string] {
  const i = m.indexOf("/");
  return i < 0 ? [null, m] : [m.slice(0, i), m.slice(i + 1)];
}

/** pricing.rs provider_row: the route picks the provider (the same id can cost differently
 *  elsewhere, e.g. `groq/openai/gpt-oss-20b`); a bare or unknown-route id has no row. Callers
 *  pass the routed id as the producer wrote it (RequestRow.price_model), never modelKey's. */
function providerRow(m: string): ProviderRow | null {
  const [route, id] = splitRoute(m);
  switch (route) {
    case "openai-codex": return openaiRow(id);
    case "github-copilot": return openaiRow(id) ?? geminiRow(id);
    case "google": case "google-gemini": return geminiRow(id);
    case "xai-auth": return xaiRow(id);
    case "groq": return groqRow(id);
    case "kimi": return kimiRow(id);
    default: return null;
  }
}

/** pricing.rs provider_rates: the row at the tier this prompt selects. */
function rowRates(row: ProviderRow | null, promptTokens: number): Rates | null {
  if (!row) return null;
  return row.long && promptTokens >= row.long[0] ? row.long[1] : row.base;
}

/** pricing.rs estimated_row: no published price, billed at the nearest listed family row.
 *  An estimate, not a list price. GPT-5.3-Codex-Spark → gpt-5.3-codex. */
function estimatedRow(m: string): ProviderRow | null {
  return m === "openai-codex/gpt-5.3-codex-spark" ? openaiRow("gpt-5.3-codex") : null;
}

/** pricing.rs priced_rates: the provider (else estimated) row at the tier this prompt selects. */
function providerRates(m: string, promptTokens: number): Rates | null {
  return rowRates(providerRow(m), promptTokens) ?? rowRates(estimatedRow(m), promptTokens);
}

/** pricing.rs openai_write_multiplier: OpenAI's cache-write price as a multiple of the request
 *  tier's input, for a model priced from an OpenAI row. 1.25× for GPT-5.6 and later (the
 *  pricing page's "Cache writes"; the default 30-minute lifetime, the only one Synaps
 *  requests), 1× (ordinary input) before. null for any other model. */
function openaiWriteMultiplier(m: string): number | null {
  const [route, id] = splitRoute(m);
  if ((route !== "openai-codex" && route !== "github-copilot") || !(openaiRow(id) || estimatedRow(m))) return null;
  const version = /^gpt-([^-]+)/.exec(id)?.[1];
  if (!version) return null;
  const [major, minor = "0"] = version.split(".");
  if (!/^\d+$/.test(major) || !/^\d+$/.test(minor)) return null;
  const [a, b] = [Number(major), Number(minor)];
  return a > 5 || (a === 5 && b >= 6) ? 1.25 : 1;
}

/** pricing.rs listed_prices: [input, output] without the fallback; null for a model the table
 *  does not know. Estimated rows are not listed. */
function listedPrices(m: string, promptTokens: number): [number, number] | null {
  const a = anthropicPrices(m, promptTokens);
  if (a) return a;
  const r = rowRates(providerRow(m), promptTokens);
  return r ? [r.input, r.output] : null;
}

/** pricing.rs has_list_price: the table has a price for `m` (not the Sonnet fallback). */
export function hasListPrice(m: string): boolean {
  return listedPrices(m, 0) !== null;
}

/** pricing.rs prompt_price_tier_differs: a long-context tier lies between the two prompt sizes. */
export function promptPriceTierDiffers(m: string, smaller: number, larger: number): boolean {
  const [a, b] = [listedPrices(m, smaller), listedPrices(m, larger)];
  return a?.[0] !== b?.[0] || a?.[1] !== b?.[1];
}

/** The dash's own rule (no pricing.rs counterpart): whether it recomputes a request's cost from
 *  this table: a list price, or a marked estimate (estimatedRow), for the routed id. Otherwise
 *  the producer's cost_usd stands, else 0 — never the Sonnet fallback, which is pricing.rs's
 *  guess for a model it does not know (SynapsCLI omits cost_usd rather than guess). */
export function isPriced(m: string): boolean {
  return hasListPrice(m) || estimatedRow(m) !== null;
}

/** [input, output] USD per MTok. Unknown models fall back to Sonnet. */
export function modelPrices(m: string, promptTokens: number): [number, number] {
  const a = anthropicPrices(m, promptTokens);
  if (a) return a;
  const r = providerRates(m, promptTokens);
  return r ? [r.input, r.output] : [3, 15];
}

/** pricing.rs anthropic_prices: these arms take precedence over provider rows. */
function anthropicPrices(m: string, promptTokens: number): [number, number] | null {
  if (m === "inferx/deepseek-v4-flash" || m === "deepseek-v4-flash") return [0, 0];
  if (m.includes("fable") || m.includes("mythos")) return [10, 50];
  if (isVersion(m, "opus-5-5")) return [4, 20];
  if (isLegacyOpus(m)) return [15, 75];
  if (m.includes("opus")) return [5, 25];
  if (isVersion(m, "sonnet-5-5")) return [2, 10];
  if (isVersion(m, "sonnet-5")) return [2, 10];
  if (m.includes("sonnet")) return [3, 15];
  if (isVersion(m, "haiku-5-5")) return promptTokens > HAIKU_5_5_TIER_TOKENS ? [0.5, 2.5] : [0.1, 0.5];
  if (isVersion(m, "haiku-3-5") || isVersion(m, "3-5-haiku") || isVersion(m, "3.5-haiku")) return [0.8, 4];
  if (isVersion(m, "3-haiku") || isVersion(m, "haiku-3")) return [0.25, 1.25];
  if (m.includes("haiku")) return [1, 5];
  return null;
}

export function cacheReadMultiplier(m: string): number {
  if (isVersion(m, "fable-5-1") || isVersion(m, "mythos-5-1")) return 0.025;
  if (isVersion(m, "opus-5-5") || isVersion(m, "sonnet-5-5")) return 0.05;
  if (anthropicPrices(m, 0)) return 0.1;
  // Other providers: the row's own cached-input price over its input price (base tier).
  const row = providerRow(m) ?? estimatedRow(m);
  return row ? row.base.cached / row.base.input : 0.1;
}

export function costSplit(model: string, input: number, output: number, cacheRead: number, w5m: number, w1h: number): number {
  const prompt = input + cacheRead + w5m + w1h;
  if (!anthropicPrices(model, prompt)) {
    const r = providerRates(model, prompt);
    if (r) {
      // One OpenAI write price, whichever bucket a write arrived in: Anthropic's 5m/1h
      // lifetimes do not exist on its rows. Other providers keep the TTL multipliers.
      const wm = openaiWriteMultiplier(model);
      const writes = wm !== null ? ((w5m + w1h) / 1e6) * r.input * wm : (w5m / 1e6) * r.input * 1.25 + (w1h / 1e6) * r.input * 2;
      // Cached input at the row's own listed price for this tier.
      return (input / 1e6) * r.input + (cacheRead / 1e6) * r.cached + writes + (output / 1e6) * r.output;
    }
  }
  const [ip, op] = modelPrices(model, prompt);
  return (input / 1e6) * ip + (cacheRead / 1e6) * ip * cacheReadMultiplier(model) + (w5m / 1e6) * ip * 1.25 + (w1h / 1e6) * ip * 2 + (output / 1e6) * op;
}

/** Aggregate cache_creation billed at the 5m rate (no TTL split known). */
export function cost(model: string, input: number, output: number, cacheRead: number, cacheCreation: number): number {
  return costSplit(model, input, output, cacheRead, cacheCreation, 0);
}

/** pricing.rs calculate_cost_optional_split: known split buckets kept, remainder → 1h (conservative). */
export function costOptionalSplit(model: string, input: number, output: number, cacheRead: number, cacheCreation: number, c5?: number | null, c1?: number | null): number {
  if (c5 == null && c1 == null) return cost(model, input, output, cacheRead, cacheCreation);
  const a = c5 ?? 0, b = c1 ?? 0;
  const rem = Math.max(0, cacheCreation - (a + b));
  return costSplit(model, input, output, cacheRead, a, b + rem);
}

/** Gross: what the cache reads saved, i.e. reads billed as fresh input minus billed as reads.
 *  `promptTokens` picks the Haiku 5.5 tier (defaults to this request's prompt). */
export function cacheSavings(model: string, input: number, cacheRead: number, w5m: number, w1h: number, promptTokens?: number): number {
  const [ip] = modelPrices(model, promptTokens ?? input + cacheRead + w5m + w1h);
  return (cacheRead / 1e6) * ip * (1 - cacheReadMultiplier(model));
}

/** Net: gross savings minus the write premium caching costs over plain input
 *  (5m writes +0.25×, 1h writes +1×; TTL-unknown writes billed as 5m, like pricing.rs; an
 *  OpenAI row's writes at its own write price: +0.25× for GPT-5.6 and later, +0 before). */
export function cacheNetSavings(model: string, input: number, cacheRead: number, w5m: number, w1h: number, promptTokens?: number): number {
  const p = promptTokens ?? input + cacheRead + w5m + w1h;
  const [ip] = modelPrices(model, p);
  const wm = openaiWriteMultiplier(model);
  const premium = wm !== null ? ((w5m + w1h) / 1e6) * ip * (wm - 1) : (w5m / 1e6) * ip * 0.25 + (w1h / 1e6) * ip * 1.0;
  return cacheSavings(model, input, cacheRead, w5m, w1h, p) - premium;
}
