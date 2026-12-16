// Pricing identity. The dash prices a request from the model id its producer wrote, route
// prefix and all (`openai-codex/gpt-6.3-astra`), exactly as pricing.rs does: the route picks
// the provider's row. `model` (modelKey: route and snapshot date dropped) is only the
// display/group key; the routed id is stored beside it (`price_model`) for what is priced
// again later (session savings, keep-warm estimates). Where pricing.rs has no price for the
// routed id (a local model, a foreign route, a bare non-Claude id), the request costs what its
// producer reported (`cost_usd`), else 0 (unpriced): never pricing.rs's Sonnet fallback guess.
import { test, expect, afterEach } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseApiLog } from "../../telemetry/parse.ts";
import { openDb } from "../../telemetry/schema.ts";
import { ingestOnce, resolveRoot } from "../../telemetry/ingest.ts";
import { TelemetryQuery } from "../../telemetry/query.ts";
import { sandbox, relaxTimeouts } from "./helpers.ts";

relaxTimeouts();

let sb: ReturnType<typeof sandbox> | null = null;
afterEach(() => { sb?.done(); sb = null; });

// The record SynapsCLI writes for one Codex attempt (#479): the routed model id, chatgpt.com's
// request id, usage as uncached input + cache read (the provider reported input_tokens 203373
// including 202667 cached), cost_usd from pricing.rs.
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
const parse = (over: Record<string, unknown> = {}) => parseApiLog(JSON.stringify(astra(over)), "avante")!;

test("the routed id prices the request; the display key drops the route", () => {
  const r = parse();
  expect(r.model).toBe("gpt-6.3-astra");
  expect(r.price_model).toBe("openai-codex/gpt-6.3-astra");
  expect(r.cost).toBeCloseTo(ASTRA_COST, 12);
  // ...and the record's own figure agrees (pricing.rs computed it).
  expect(r.cost).toBeCloseTo(r.cost_reported!, 6);
  // Cache savings are priced from the same row (reads at 0.05× input).
  expect(r.saved).toBeCloseTo((202667 / 1e6) * 8 * 0.95, 12);
});

test("over 272K input tokens the whole request pays the long tier", () => {
  const r = parse({ usage: { input: 100_000, output: 1000, cache_read: 200_000, cache_write: 0 } });
  expect(r.cost).toBeCloseTo((100_000 * 16 + 1000 * 60 + 200_000 * 0.8) / 1e6, 12);
});

test("a bare GPT id has no row, as in pricing.rs: it costs its producer's cost_usd, else 0", () => {
  // Policy: pricing.rs reaches a provider row only through its route, so a bare id prices only
  // by its Anthropic arms; a bare `gpt-*` could have come from any route, so it is not guessed.
  const reported = parse({ model: "gpt-6.3-astra" });
  expect(reported.model).toBe("gpt-6.3-astra");
  expect(reported.price_model).toBe("gpt-6.3-astra");
  expect(reported.cost).toBe(0.1003548);
  expect([reported.saved, reported.saved_net]).toEqual([0, 0]);
  expect(parse({ model: "gpt-6.3-astra", cost_usd: undefined }).cost).toBe(0);
  // A bare Claude id still prices by its arms, as it always has.
  const claude = parse({ model: "claude-opus-5-5", cost_usd: undefined });
  expect(claude.cost).toBeCloseTo((706 * 4 + 341 * 20 + 202667 * 4 * 0.05) / 1e6, 12);
});

test("foreign GPT-looking routes are never priced at the OpenAI row, nor at Sonnet", () => {
  // Shady's probe: 1,000 uncached in, 100 out, 9,000 cached reads.
  const usage = { input: 1000, output: 100, cache_read: 9000, cache_write: 0 };
  for (const [routed, key] of [
    ["local/gpt-6.3-astra", "gpt-6.3-astra"],
    ["kimi/gpt-5.5", "gpt-5.5"],
    ["openai/gpt-5.5", "gpt-5.5"],
    ["openrouter/openai/gpt-5.5", "openai/gpt-5.5"],
  ]) {
    // SynapsCLI writes no cost_usd for a model it has no price for.
    const unreported = parse({ model: routed, usage, cost_usd: undefined });
    expect([unreported.model, unreported.price_model]).toEqual([key, routed]);
    expect([unreported.cost, unreported.saved, unreported.saved_net]).toEqual([0, 0, 0]);
    expect(unreported.cost_reported).toBeNull();
    // A producer that did price it is believed.
    expect(parse({ model: routed, usage, cost_usd: 0.0042 }).cost).toBe(0.0042);
  }
});

test("non-GPT compatible routes: the recomputed cost is the producer's cost_usd", () => {
  // cost_usd as pricing.rs computes it from each route's row (long tiers included).
  const small = { input: 1000, output: 100, cache_read: 9000 };
  for (const [model, usage, costUsd] of [
    ["github-copilot/gemini-2.5-pro", small, 0.00125 + 0.001 + 0.001125],
    ["google-gemini/gemini-2.5-pro", { input: 150_000, output: 1000, cache_read: 60_000 }, 0.375 + 0.015 + 0.015], // > 200K: long
    ["xai-auth/grok-4.7", { input: 100_000, output: 1000, cache_read: 100_000 }, 0.4 + 0.1 + 0.012], // ≥ 200K: long
    ["groq/openai/gpt-oss-120b", small, 0.00015 + 0.00006 + 0.000675],
    ["kimi/kimi-k3.1-pro", small, 0.002 + 0.001 + 0.0018],
  ] as [string, Record<string, number>, number][]) {
    const r = parse({ model, usage: { ...usage, cache_write: 0 }, cost_usd: costUsd });
    expect(r.price_model).toBe(model);
    expect(r.cost).toBeCloseTo(costUsd, 12);
    expect(r.cost).toBeCloseTo(r.cost_reported!, 12);
  }
});

test("OpenAI cache writes bill at the model's write price, and net savings pay its premium", () => {
  // 15K input: 12K read from the cache, 3K written to it, none ordinary.
  const usage = { input: 0, output: 100, cache_read: 12_000, cache_write: 3_000 };
  const a = parse({ usage, cost_usd: 0.0388 });
  // Astra writes at $10 (1.25 × $8): 0.003 × 10 + 0.012 × 0.4 + 0.0001 × 40.
  expect(a.cost).toBeCloseTo(0.03 + 0.0048 + 0.004, 12);
  expect(a.saved).toBeCloseTo(0.012 * 8 * 0.95, 12);
  expect(a.saved_net).toBeCloseTo(0.012 * 8 * 0.95 - 0.003 * 8 * 0.25, 12);
  // GPT-5.5 lists no write price: a write is ordinary input, with no premium.
  const old = parse({ model: "openai-codex/gpt-5.5", usage, cost_usd: undefined });
  expect(old.cost).toBeCloseTo(0.003 * 5 + 0.012 * 0.5 + 0.0001 * 30, 12);
  expect(old.saved_net).toBeCloseTo(old.saved, 12);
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

const session = (id: string, model: string) => JSON.stringify({
  id, title: id, model, created_at: "2026-12-16T05:00:00Z", updated_at: "2026-12-16T05:10:00Z",
  total_input_tokens: 706, total_output_tokens: 341, total_cache_read_tokens: 202667, total_cache_creation_tokens: 0,
  session_cost: 0.1003548, message_count: 2, api_messages: [],
});

test("ingest stores the routed id and prices requests and sessions from it", () => {
  sb = sandbox();
  const root = join(sb.dir, "src", "avante");
  mkdirSync(join(root, "cache"), { recursive: true });
  mkdirSync(join(root, "sessions"), { recursive: true });
  const lines = [
    astra(),
    astra({ request_id: undefined, attempt: 2, ts: 1797397106999 }),
    astra({ request_id: "local-1", model: "local/gpt-6.3-astra", cost_usd: undefined, ts: 1797397107000 }),
    astra({ request_id: "kimi-1", model: "kimi/kimi-k3.1-pro", usage: { input: 1000, output: 100, cache_read: 9000, cache_write: 0 }, cost_usd: 0.0048, ts: 1797397107001 }),
  ];
  writeFileSync(join(root, "cache", "api-log.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  writeFileSync(join(root, "sessions", "20261216-050000-aaaa.json"), session("20261216-050000-aaaa", "openai-codex/gpt-6.3-astra"));
  writeFileSync(join(root, "sessions", "20261216-050000-bbbb.json"), session("20261216-050000-bbbb", "local/gpt-6.3-astra"));
  const db = openDb(sb.db);
  const st = ingestOnce(db, [resolveRoot("avante", root)]);
  expect(st.errors).toBe(0);
  const rows = db.query("SELECT request_id, model, price_model, cost FROM requests ORDER BY ts").all() as any[];
  expect(rows.map((r) => [r.request_id, r.model, r.price_model])).toEqual([
    ["7f3c2a10-5b1e-4c3d-9e8f-0a1b2c3d4e5f", "gpt-6.3-astra", "openai-codex/gpt-6.3-astra"],
    ["trace:session-3090448-1797368958672-363/req-3090448-1707#2", "gpt-6.3-astra", "openai-codex/gpt-6.3-astra"],
    ["local-1", "gpt-6.3-astra", "local/gpt-6.3-astra"],
    ["kimi-1", "kimi-k3.1-pro", "kimi/kimi-k3.1-pro"],
  ]);
  expect(rows[0].cost).toBeCloseTo(ASTRA_COST, 12);
  expect(rows[1].cost).toBeCloseTo(ASTRA_COST, 12);
  expect(rows[2].cost).toBe(0);
  expect(rows[3].cost).toBeCloseTo(0.0048, 12);
  const sessions = db.query("SELECT id, model, saved FROM sessions ORDER BY id").all() as any[];
  expect(sessions.map((s) => s.model)).toEqual(["gpt-6.3-astra", "gpt-6.3-astra"]);
  expect(sessions[0].saved).toBeCloseTo((202667 / 1e6) * 8 * 0.95, 12);
  expect(sessions[1].saved).toBe(0);
});

test("a store from before the routed id (v5) keeps its rows and prices them from `model`", () => {
  sb = sandbox();
  // A v5 store: today's schema without the v6 columns, holding an Anthropic keep-warm ping
  // (every request row before v6 came from the Anthropic transport).
  let db = openDb(sb.db);
  db.exec("ALTER TABLE requests DROP COLUMN price_model; ALTER TABLE session_copies DROP COLUMN price_model; PRAGMA user_version = 5");
  const ping = parseApiLog(JSON.stringify({
    ts: 1797397106787, request_id: "msg_kw_1", model: "claude-opus-5-5", attempt: 1, keepwarm: true,
    usage: { input: 10, output: 1, cache_read: 100_000, cache_write: 0 }, cost_usd: 0.02,
  }), "avante")! as Record<string, unknown>;
  delete ping.price_model;
  const cols = Object.keys(ping);
  db.prepare(`INSERT INTO requests (${cols.join(",")}) VALUES (${cols.map((c) => "$" + c).join(",")})`)
    .run(Object.fromEntries(cols.map((c) => ["$" + c, ping[c] as any])));
  db.close();

  db = openDb(sb.db);
  expect((db.query("PRAGMA user_version").get() as any).user_version).toBe(6);
  expect((db.query("SELECT price_model FROM requests").get() as any).price_model).toBeNull();
  // Keep-warm savings price the old row from its `model`: Opus 5.5, $4 in, reads at 0.05×.
  const kw = new TelemetryQuery(db).cache({}).keepwarm;
  expect(kw.pings).toBe(1);
  expect(kw.est_saved).toBeCloseTo(0.1 * 4 * (1.25 - 0.05), 4);
  db.close();
});
