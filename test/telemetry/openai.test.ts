// OpenAI-family requests (GPT via openai-codex/ or github-copilot/) price at their own OpenAI
// row — never the Sonnet fallback — whether the model id carries its route prefix (as
// SynapsCLI writes it) or is bare (as the store keys it), through parse, ingest and query.
import { test, expect, afterEach } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cost, modelPrices, cacheReadMultiplier } from "../../telemetry/pricing.ts";
import { parseApiLog } from "../../telemetry/parse.ts";
import { openDb } from "../../telemetry/schema.ts";
import { ingestOnce, resolveRoot } from "../../telemetry/ingest.ts";
import { sandbox, relaxTimeouts } from "./helpers.ts";

relaxTimeouts();

let sb: ReturnType<typeof sandbox> | null = null;
afterEach(() => { sb?.done(); sb = null; });

// The record SynapsCLI writes for one Codex attempt (fix/openai-telemetry-record): the routed
// model id, chatgpt.com's request id, usage as uncached input + cache read (the provider
// reported input_tokens 203373 including 202667 cached), cost_usd from pricing.rs.
const astra = (over: Record<string, unknown> = {}) => ({
  ts: 1797397106787, request_id: "7f3c2a10-5b1e-4c3d-9e8f-0a1b2c3d4e5f", model: "openai-codex/gpt-6.3-astra",
  thinking: "medium", attempt: 1, ttft_ms: 2598, total_ms: 12734,
  usage: { input: 706, output: 341, cache_read: 202667, cache_write: 0, hit_pct: 99.7 },
  cost_usd: 0.1003548, context: { messages: 202, tools: 24, system_bytes: 10417, breakpoints: [] },
  session_id: "20261216-040000-abcd", runtime_session_id: "session-3090448-1797368958672-363",
  turn_id: "turn-3090448-1707", trace_request_id: "req-3090448-1707", ...over,
});
// GPT-6.3 Astra at its short tier: $8 in, $40 out, $0.40 cached.
const ASTRA_COST = (706 * 8 + 341 * 40 + 202667 * 0.4) / 1e6;

test("a provider-prefixed and a bare GPT id key and price the same, at the model's own row", () => {
  const prefixed = parseApiLog(JSON.stringify(astra()), "avante")!;
  const bare = parseApiLog(JSON.stringify(astra({ model: "gpt-6.3-astra" })), "avante")!;
  expect(prefixed.model).toBe("gpt-6.3-astra");
  expect(bare.model).toBe("gpt-6.3-astra");
  expect(prefixed.cost).toBeCloseTo(ASTRA_COST, 12);
  expect(bare.cost).toBe(prefixed.cost);
  // ...and the record's own figure agrees (pricing.rs computed it).
  expect(prefixed.cost).toBeCloseTo(prefixed.cost_reported!, 6);
  // Cache savings are priced from the same row (reads at 0.05× input).
  expect(prefixed.saved).toBeCloseTo((202667 / 1e6) * 8 * 0.95, 12);
});

test("over 272K input tokens the whole request pays the long tier", () => {
  const r = parseApiLog(JSON.stringify(astra({ usage: { input: 100_000, output: 1000, cache_read: 200_000, cache_write: 0 } })), "avante")!;
  expect(r.cost).toBeCloseTo((100_000 * 16 + 1000 * 60 + 200_000 * 0.8) / 1e6, 12);
});

test("other OpenAI routes and ids: Copilot prices from the same row; foreign routes and unknown ids fall back", () => {
  // 100K prompt tokens (short tier), 1M output.
  expect(cost("github-copilot/gpt-5.4", 50_000, 1e6, 50_000, 0)).toBeCloseTo(0.05 * 2.5 + 15 + 0.05 * 0.25, 9);
  expect(cost("gpt-6-luna", 50_000, 1e6, 50_000, 0)).toBeCloseTo(0.05 * 0.1 + 0.5 + 0.05 * 0.01, 9);
  for (const m of ["openai/gpt-5.5", "openrouter/openai/gpt-5.5", "kimi/gpt-5.5", "gpt-99-turbo"]) expect(cost(m, 1e6, 1e6, 1e6, 0)).toBeCloseTo(18.3, 9);
  // query.ts prices keep-warm savings with modelPrices / cacheReadMultiplier on the bare key.
  expect(modelPrices("gpt-6.3-astra", 1000)).toEqual([8, 40]);
  expect(modelPrices("gpt-6.3-astra", 272_001)).toEqual([16, 60]);
  expect(cacheReadMultiplier("gpt-6.3-astra")).toBeCloseTo(0.05, 12);
});

test("a record with no provider request id is keyed by its trace correlation ids, else dropped", () => {
  // Broker-routed transports (Chat Completions, xAI, Muse) see no response headers.
  const keyless = astra({ request_id: undefined, model: "local/test-model", attempt: 2 });
  const r = parseApiLog(JSON.stringify(keyless), "avante")!;
  expect(r).not.toBeNull();
  expect(r.request_id).toBe("trace:session-3090448-1797368958672-363/req-3090448-1707#2");
  expect(parseApiLog(JSON.stringify({ ...keyless, trace_request_id: undefined }), "avante")).toBeNull();
  expect(parseApiLog(JSON.stringify({ ...keyless, runtime_session_id: undefined }), "avante")).toBeNull();
});

test("ingest stores Astra requests at Astra's price, keyed or not", () => {
  sb = sandbox();
  const root = join(sb.dir, "src", "avante");
  mkdirSync(join(root, "cache"), { recursive: true });
  const lines = [astra(), astra({ request_id: undefined, attempt: 2, ts: 1797397106999 })];
  writeFileSync(join(root, "cache", "api-log.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const db = openDb(sb.db);
  const st = ingestOnce(db, [resolveRoot("avante", root)]);
  expect(st.errors).toBe(0);
  const rows = db.query("SELECT request_id, model, cost FROM requests ORDER BY ts").all() as any[];
  expect(rows.map((r) => r.request_id)).toEqual(["7f3c2a10-5b1e-4c3d-9e8f-0a1b2c3d4e5f", "trace:session-3090448-1797368958672-363/req-3090448-1707#2"]);
  for (const r of rows) {
    expect(r.model).toBe("gpt-6.3-astra");
    expect(r.cost).toBeCloseTo(ASTRA_COST, 12);
  }
});
