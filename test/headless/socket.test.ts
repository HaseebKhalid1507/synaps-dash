// The headless extension, black-box: a fake daemon (fake-daemon.ts) spawns the real main.ts in a
// throwaway home; every assertion goes through what a client can see: the socket file in the
// run dir, its line-JSON replies, the config file on disk, and the process's open sockets.
// The protocol is specified in README.md ("The socket"); the telemetry result shapes in
// docs/telemetry-api.md.
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { writeFileSync, readFileSync, statSync, existsSync, mkdirSync, readdirSync, lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../../telemetry/schema.ts";
import { TelemetryQuery } from "../../telemetry/query.ts";
import { handleTelemetry } from "../../telemetry/http.ts";
import { relaxTimeouts, SLOW } from "../telemetry/helpers.ts";
import { home, fixtureConfig, startExtension, spawnExtension, sockPath, call, rpc, exchange, tcpListeners, stable, waitFor, type Ext, type Home } from "./harness.ts";

relaxTimeouts();

const METHODS = [
  "info",
  "telemetry.summary", "telemetry.spend", "telemetry.agents", "telemetry.cache", "telemetry.latency",
  "telemetry.sessions", "telemetry.heatmap", "telemetry.health", "telemetry.session",
  "config.get", "config.set",
];

/** The closed key set config.get shows and config.set may write (README, "config.get"). */
const KEYS = [
  "model", "thinking", "context_window", "compaction_model", "compaction_mode", "favorite_models",
  "api_retries", "refusal_retries", "subagent_timeout", "max_tool_output", "bash_timeout", "bash_max_timeout",
  "tools.activation_confirm", "progressive_tool_disclosure", "events.auto_turn", "events.auto_turn_cap",
  "context_management.mode", "cache_ttl", "memory.backend", "daemon.idle_exit_secs", "daemon.prompt_abandon_secs",
  "daemon.parked_evict_secs", "startup.quick_start", "startup.extensions_ready_timeout_secs", "disabled_plugins",
];

const CONFIG = [
  "# the daemon's config: comments and unknown lines stay byte-for-byte",
  "model = anthropic/claude-opus-5-5",
  "thinking = high",
  "provider.openai.key = sk-SECRET-never-leaves",
  "shell.allow = SECRET-shell-line",
  "favorite_models = anthropic/claude-opus-5-5, openai/gpt-6",
  "disabled_plugins = foo",
  "",
].join("\n");

function writeDaemonConfig(h: Home) {
  writeFileSync(join(h.base, "config"), CONFIG, { mode: 0o600 });
  writeFileSync(join(h.base, "auth.json"), JSON.stringify({ anthropic: { type: "oauth", access: "SECRET-access", refresh: "SECRET-refresh", expires: 9_999_999_999_999 } }), { mode: 0o600 });
  const plug = join(h.base, "plugins", "foo", ".synaps-plugin");
  mkdirSync(plug, { recursive: true });
  writeFileSync(join(plug, "plugin.json"), JSON.stringify({ name: "foo", description: "a plugin", version: "1.2.3" }));
}

const ODD = "odd/id %2F é";

// ── one extension: the default daemon, telemetry over the fixtures, remote_config unset ──────

describe("the default daemon's socket", () => {
  let h: Home;
  let e: Ext;
  let q: TelemetryQuery;
  beforeAll(async () => {
    h = home();
    writeDaemonConfig(h);
    // a session whose id needs encoding on a path: `/`, `%`, a space and a non-ASCII letter
    writeFileSync(join(h.bella, "sessions", "20260801-100000-odd.json"), JSON.stringify({
      id: ODD, title: "odd id", model: "anthropic/claude-opus-4-8", created_at: "2026-08-01T14:00:00Z", updated_at: "2026-08-01T15:00:00Z",
      total_input_tokens: 1, total_output_tokens: 2, message_count: 2, session_cost: 0.5, api_messages: [],
    }));
    e = await startExtension(h, { config: fixtureConfig(h) });
    // the first ingest pass over the fixtures: 12 requests (api.test.ts's count)
    await waitFor("the first ingest pass", async () => (await rpc(e.sock, "telemetry.summary")).result?.all?.requests === 12);
    await waitFor("the odd session", async () => (await rpc(e.sock, "telemetry.session", { id: ODD })).result);
    q = new TelemetryQuery(openDb(h.db));
  }, SLOW);
  afterAll(async () => { await e?.stop(); h?.done(); });

  test("is synaps-telemetry.sock in the daemon's run dir, 0600, and the extension serves no HTTP and writes no URL file", () => {
    expect(e.sock).toBe(join(h.run, "synaps-telemetry.sock"));
    const st = lstatSync(e.sock);
    expect(st.isSocket()).toBe(true);
    expect((st.mode & 0o777).toString(8)).toBe("600");
    expect(tcpListeners(e.childPid)).toEqual([]);
    expect(readdirSync(h.run).filter((f) => f.startsWith("synaps-dash"))).toEqual([]);
  });

  test("info: the protocol version, this daemon, telemetry on, config.set off, the limits and the methods", async () => {
    const r = await rpc(e.sock, "info", undefined, "i-1");
    expect(r.id).toBe("i-1");
    expect(r.error).toBeUndefined();
    const i = r.result;
    expect(i.service).toBe("synaps-telemetry");
    expect(i.protocol).toBe(1);
    expect(typeof i.version).toBe("string");
    expect(i.daemon).toEqual({ pid: e.daemonPid, profile: null, daemon_version: "0.12.0-fake", protocol_version: 3 });
    expect(i.telemetry).toEqual({ enabled: true, why: null });
    expect(i.config_set).toBe("off");
    expect(i.limits).toEqual({
      max_request_bytes: 65536, max_response_bytes: 4194304,
      pause_requests: 16, pause_bytes: 262144, max_pending_bytes: 1048576, max_connections: 16, stall_ms: 30000,
    });
    expect(i.methods).toEqual(METHODS);
  });

  test("every telemetry method answers exactly what the shared router answers for its GET path", async () => {
    const sid = (await rpc(e.sock, "telemetry.sessions")).result.rows[0].id as string;
    const cases: [string, Record<string, unknown>, string][] = [
      ["summary", {}, "/api/telemetry/summary"],
      ["summary", { host: "jade" }, "/api/telemetry/summary?host=jade"],
      ["summary", { host: null, from: 0, to: 9_999_999_999_999 }, "/api/telemetry/summary?from=0&to=9999999999999"],
      ["spend", {}, "/api/telemetry/spend"],
      ["spend", { group: "role" }, "/api/telemetry/spend?group=role"],
      ["spend", { group: "host", bucket: "day", host: "bella" }, "/api/telemetry/spend?group=host&bucket=day&host=bella"],
      ["agents", {}, "/api/telemetry/agents"],
      ["cache", { host: "bella" }, "/api/telemetry/cache?host=bella"],
      ["latency", {}, "/api/telemetry/latency"],
      ["latency", { model: "anthropic/claude-opus-4-8" }, "/api/telemetry/latency?model=anthropic%2Fclaude-opus-4-8"],
      ["sessions", {}, "/api/telemetry/sessions"],
      ["sessions", { sort: "updated", limit: 2, offset: 1 }, "/api/telemetry/sessions?sort=updated&limit=2&offset=1"],
      ["sessions", { limit: 0 }, "/api/telemetry/sessions?limit=0"],
      ["sessions", { sort: "requests", limit: 9999, q: "a" }, "/api/telemetry/sessions?sort=requests&limit=9999&q=a"],
      ["heatmap", {}, "/api/telemetry/heatmap"],
      ["health", { host: "jade" }, "/api/telemetry/health?host=jade"],
      ["session", { id: sid }, `/api/telemetry/session/${encodeURIComponent(sid)}`],
      ["session", { id: ODD }, `/api/telemetry/session/${encodeURIComponent(ODD)}`],
    ];
    for (const [m, params, path] of cases) {
      const u = new URL(path, "http://x");
      const want = await handleTelemetry(new Request(u), u, q)!.json();
      const got = await rpc(e.sock, `telemetry.${m}`, params, `${m}-${path}`);
      expect([m, path, got.error]).toEqual([m, path, undefined]);
      expect(got.id).toBe(`${m}-${path}`);
      expect(stable(m, got.result)).toEqual(stable(m, want));
    }
  });

  test("the router's own checks come back as bad_params with its message", async () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ["spend", { group: "day" }, "group: model|role|host"],
      ["spend", { bucket: "week" }, "bucket: only 'day' is supported"],
      ["sessions", { sort: "price" }, "sort: cost|updated|requests"],
      ["latency", { model: "a b" }, "bad model"],
      ["summary", { host: "no/slash" }, "bad host"],
    ];
    for (const [m, params, msg] of cases) {
      const r = await rpc(e.sock, `telemetry.${m}`, params, 7);
      expect([m, r.id, r.error]).toEqual([m, 7, { code: "bad_params", message: msg }]);
    }
  });

  test("params are typed: unknown keys, wrong types, negatives and fractions are bad_params; null is absent", async () => {
    const bad: [string, unknown][] = [
      ["telemetry.summary", { hots: "bella" }],
      ["telemetry.summary", { from: "123" }],
      ["telemetry.summary", { from: -1 }],
      ["telemetry.summary", { to: 1.5 }],
      ["telemetry.summary", { host: 5 }],
      ["telemetry.sessions", { limit: "5" }],
      ["telemetry.sessions", { offset: 0.5 }],
      ["telemetry.session", {}],
      ["telemetry.session", { id: 5 }],
      ["telemetry.session", { id: "" }],
      ["info", { verbose: true }],
      ["config.get", { key: "model" }],
      ["config.set", { key: "thinking" }],
    ];
    for (const [m, params] of bad) {
      const r = await rpc(e.sock, m, params, "p");
      expect([m, params, r.id, r.error?.code]).toEqual([m, params, "p", "bad_params"]);
      expect(typeof r.error.message).toBe("string");
    }
    const a = await rpc(e.sock, "telemetry.heatmap", { host: null, from: null });
    const b = await rpc(e.sock, "telemetry.heatmap", {});
    expect(a.result).toEqual(b.result);
  });

  test("telemetry.session: an unknown id is not_found; an id with / and % in it reaches the store as itself", async () => {
    const r = await rpc(e.sock, "telemetry.session", { id: "no-such-session" }, 3);
    expect(r).toEqual({ id: 3, error: { code: "not_found", message: "no such session" } });
    const odd = await rpc(e.sock, "telemetry.session", { id: ODD }, 4);
    expect(odd.error).toBeUndefined();
    expect(odd.result.session.id).toBe(ODD);
    expect(odd.result.session.title).toBe("odd id");
  });

  test("the envelope: bad JSON, no or bad id, no method, unknown keys and unknown methods", async () => {
    const raw = [
      "not json",
      "[1,2]",
      '"info"',
      '{"method":"info"}',
      '{"id":true,"method":"info"}',
      '{"id":1.5,"method":"info"}',
      '{"id":"","method":"info"}',
      `{"id":"${"x".repeat(129)}","method":"info"}`,
      '{"id":1}',
      '{"id":2,"method":7}',
      '{"id":3,"method":"info","extra":1}',
      '{"id":4,"method":"nope"}',
      '{"id":5,"method":"info","params":[]}',
      '{"id":6,"method":"info","params":"x"}',
      '{"id":"ok","method":"info","params":null}',
      '{"id":7,"method":"toString"}',
      '{"id":8,"method":"constructor"}',
      '{"id":9,"method":"__proto__"}',
      '{"id":10,"method":"hasOwnProperty"}',
    ];
    const { lines } = await exchange(e.sock, [raw.join("\n") + "\n"], raw.length);
    const got = lines.map((l) => JSON.parse(l)).map((r) => [r.id, r.error?.code ?? "ok"]);
    expect(got).toEqual([
      [null, "bad_request"], [null, "bad_request"], [null, "bad_request"], [null, "bad_request"],
      [null, "bad_request"], [null, "bad_request"], [null, "bad_request"], [null, "bad_request"],
      [1, "bad_request"], [2, "bad_request"], [3, "bad_request"], [4, "unknown_method"],
      [5, "bad_request"], [6, "bad_request"], ["ok", "ok"],
      // a name every object inherits is no method
      [7, "unknown_method"], [8, "unknown_method"], [9, "unknown_method"], [10, "unknown_method"],
    ]);
  });

  test("one connection: replies in request order, several requests in one write, one split across writes inside a character", async () => {
    const reqs = [1, 2, 3].map((id) => JSON.stringify({ id, method: id === 2 ? "telemetry.summary" : "info" }) + "\n").join("");
    const split = Buffer.from(JSON.stringify({ id: 4, method: "telemetry.sessions", params: { q: "é→ü" } }) + "\n", "utf8");
    const at = split.indexOf(Buffer.from("→", "utf8")) + 1; // inside the 3-byte arrow
    const { lines } = await exchange(e.sock, [reqs, split.subarray(0, 9), split.subarray(9, at), split.subarray(at)], 4);
    const got = lines.map((l) => JSON.parse(l));
    expect(got.map((r) => r.id)).toEqual([1, 2, 3, 4]);
    expect(got.every((r) => r.result !== undefined)).toBe(true);
    const direct = await rpc(e.sock, "telemetry.sessions", { q: "é→ü" });
    expect(got[3].result).toEqual(direct.result);
  });

  test("a request line over 64 KiB: too_large, then the connection closes; the socket keeps serving", async () => {
    const big = JSON.stringify({ id: 9, method: "info", params: { pad: "x".repeat(70_000) } }) + "\n";
    const r = await exchange(e.sock, [JSON.stringify({ id: 8, method: "info" }) + "\n" + big], 2);
    const got = r.lines.map((l) => JSON.parse(l));
    expect(got.map((x) => [x.id, x.error?.code ?? "ok"])).toEqual([[8, "ok"], [null, "too_large"]]);
    expect(r.closed).toBe(true);
    // no newline at all: the same, once the partial line passes the limit
    const r2 = await exchange(e.sock, ["y".repeat(66_000)], 1);
    expect(JSON.parse(r2.lines[0]).error.code).toBe("too_large");
    expect(r2.closed).toBe(true);
    expect((await rpc(e.sock, "info")).result.protocol).toBe(1);
  });

  test("config.get: the closed key set from the daemon's config, its plugins, its providers, and no secret", async () => {
    const r = await rpc(e.sock, "config.get", undefined, "c");
    expect(r.id).toBe("c");
    const s = r.result;
    expect(s.profile).toBeNull();
    expect(s.path).toBe(join(h.base, "config"));
    expect(s.writePath).toBe(join(h.base, "config"));
    expect(s.writable).toBe(true);
    expect(Object.keys(s.values)).toEqual(KEYS);
    expect(Object.keys(s.applies)).toEqual(KEYS);
    expect(s.values.model).toBe("anthropic/claude-opus-5-5");
    expect(s.values.thinking).toBe("high");
    expect(s.values.cache_ttl).toBeNull();
    expect(s.applies.model).toBe("reload");
    expect(s.applies.favorite_models).toBe("live");
    expect(s.pending).toEqual([]);
    expect(s.reloadCmd).toBe("synaps daemon reload");
    expect(s.idleExitRunning).toBe(600);
    expect(s.plugins).toEqual([{ name: "foo", scope: "global", description: "a plugin", version: "1.2.3", enabled: false, self: false }]);
    expect(s.providers).toEqual([
      { name: "openai", kind: "API key", source: "config" },
      { name: "anthropic", kind: "OAuth sign-in", source: "login", note: "token valid" },
    ]);
    expect(JSON.stringify(r)).not.toContain("SECRET");
  });

  test("config.set is off by default: config_set_off, and the config file is untouched", async () => {
    const before = readFileSync(join(h.base, "config"));
    const r = await rpc(e.sock, "config.set", { key: "thinking", value: "low" }, "s");
    expect(r.id).toBe("s");
    expect(r.error.code).toBe("config_set_off");
    expect(r.error.message).toContain("remote_config");
    expect(readFileSync(join(h.base, "config")).equals(before)).toBe(true);
    expect(existsSync(join(h.base, "config.tmp"))).toBe(false);
  });
});

// ── config.set with remote_config = on ─────────────────────────────────────────────────

describe("config.set with remote_config = on", () => {
  let h: Home;
  let e: Ext;
  const cfg = () => readFileSync(join(h.base, "config"), "utf8");
  beforeAll(async () => {
    h = home();
    writeDaemonConfig(h);
    e = await startExtension(h, { config: fixtureConfig(h, { telemetry: "off", remote_config: "on" }) });
  }, SLOW);
  afterAll(async () => { await e?.stop(); h?.done(); });

  test("info says config_set on", async () => {
    expect((await rpc(e.sock, "info")).result.config_set).toBe("on");
  });

  test("writes one key in place, 0600, every other line byte-for-byte, and answers the new snapshot", async () => {
    const r = await rpc(e.sock, "config.set", { key: "thinking", value: "low" }, 1);
    expect(r.error).toBeUndefined();
    expect(r.result.values.thinking).toBe("low");
    expect(r.result.pending).toEqual(["thinking"]);
    expect(cfg()).toBe(CONFIG.replace("thinking = high", "thinking = low"));
    expect((statSync(join(h.base, "config")).mode & 0o777).toString(8)).toBe("600");
    expect(existsSync(join(h.base, "config.tmp"))).toBe(false);
    expect(existsSync(join(h.base, "config.lock"))).toBe(true);
    // null removes the key; a list is trimmed and deduplicated
    expect((await rpc(e.sock, "config.set", { key: "thinking", value: null })).result.values.thinking).toBeNull();
    expect(cfg()).not.toContain("thinking");
    const fav = await rpc(e.sock, "config.set", { key: "favorite_models", value: " a/b ,a/b, c/d " });
    expect(fav.result.values.favorite_models).toBe("a/b, c/d");
    expect(cfg()).toContain("favorite_models = a/b, c/d\n");
    expect(cfg()).toContain("provider.openai.key = sk-SECRET-never-leaves\n");
  });

  test("refuses keys outside the set, invalid values, non-strings and disabling itself; the file stays as it was", async () => {
    const before = cfg();
    const bad: [unknown, unknown][] = [
      ["provider.openai.key", "sk-x"],
      ["shell.allow", "x"],
      ["thinking", "ultra"],
      ["api_retries", "99"],
      ["thinking", 5],
      ["disabled_plugins", "foo, synaps-dash"],
      [7, "x"],
    ];
    for (const [key, value] of bad) {
      const r = await rpc(e.sock, "config.set", { key, value }, "b");
      expect([key, value, r.error?.code]).toEqual([key, value, "bad_params"]);
    }
    expect(cfg()).toBe(before);
  });
});

// ── profiles, telemetry off, and the socket's life ─────────────────────────────────────

describe("the socket's name, life and neighbours", () => {
  test("a profile daemon: synaps-telemetry-<profile>.sock, telemetry off by default and saying why, and no config of its own to write", async () => {
    const h = home();
    writeDaemonConfig(h);
    const e = await startExtension(h, { profile: "sbx", config: { remote_config: "on" } });
    try {
      expect(e.sock).toBe(join(h.run, "synaps-telemetry-sbx.sock"));
      expect(existsSync(sockPath(h, null))).toBe(false);
      const i = (await rpc(e.sock, "info")).result;
      expect(i.daemon.profile).toBe("sbx");
      expect(i.telemetry.enabled).toBe(false);
      expect(i.telemetry.why).toContain("profile 'sbx'");
      const s = await rpc(e.sock, "telemetry.summary", {}, 2);
      expect(s.error.code).toBe("unavailable");
      expect(s.error.message).toContain("profile 'sbx'");
      const g = (await rpc(e.sock, "config.get")).result;
      expect([g.profile, g.path, g.writePath, g.writable]).toEqual(["sbx", join(h.base, "config"), join(h.base, "sbx", "config"), false]);
      const w = await rpc(e.sock, "config.set", { key: "thinking", value: "low" });
      expect(w.error.code).toBe("conflict");
      expect(existsSync(join(h.base, "sbx", "config"))).toBe(false);
    } finally { await e.stop(); h.done(); }
  }, SLOW);

  test("telemetry = off: every telemetry method is unavailable with the reason; info and config.get still answer", async () => {
    const h = home();
    const e = await startExtension(h, { config: { telemetry: "off" } });
    try {
      for (const m of METHODS.filter((x) => x.startsWith("telemetry."))) {
        const r = await rpc(e.sock, m, m === "telemetry.session" ? { id: "x" } : {}, m);
        expect([m, r.id, r.error?.code]).toEqual([m, m, "unavailable"]);
        expect(r.error.message).toContain("disabled");
      }
      // a malformed request is malformed whatever the state: params are checked first
      for (const [m, params] of [["telemetry.summary", { from: -1 }], ["telemetry.sessions", { limit: "5" }], ["telemetry.session", {}]] as const) {
        const r = await rpc(e.sock, m, params, "b");
        expect([m, params, r.error?.code]).toEqual([m, params, "bad_params"]);
      }
      expect((await rpc(e.sock, "info")).result.telemetry.enabled).toBe(false);
      expect((await rpc(e.sock, "config.get")).result.values).toBeDefined();
    } finally { await e.stop(); h.done(); }
  }, SLOW);

  test("other daemons registered, its own registering late: the socket is its own daemon's, not the first one found", async () => {
    const h = home();
    // two neighbours (alive, but not this extension's parent), as on a machine running a
    // default and a profile daemon; the parent registers 800 ms after spawning the extension
    for (const [file, profile] of [["daemon.json", null], ["daemon-other.json", "other"]] as const) {
      writeFileSync(join(h.run, file), JSON.stringify({ protocol_version: 3, daemon_version: "0.12.0-other", profile, pid: process.pid }));
    }
    const e = await startExtension(h, { profile: "mine", config: { telemetry: "off" }, registerAfterMs: 800 });
    try {
      expect(e.sock).toBe(sockPath(h, "mine"));
      const i = (await rpc(e.sock, "info")).result;
      expect([i.daemon.pid, i.daemon.profile, i.daemon.daemon_version]).toEqual([e.daemonPid, "mine", "0.12.0-fake"]);
      expect(existsSync(sockPath(h))).toBe(false);
      expect(existsSync(sockPath(h, "other"))).toBe(false);
    } finally { await e.stop(); h.done(); }
  }, SLOW);

  test("a stale socket file is replaced, and the socket goes when the daemon ends the extension", async () => {
    const h = home();
    const sock = sockPath(h);
    const py = Bun.spawnSync(["python3", "-c", `import socket; s=socket.socket(socket.AF_UNIX); s.bind(${JSON.stringify(sock)}); s.close()`]);
    expect(py.exitCode).toBe(0);
    expect(lstatSync(sock).isSocket()).toBe(true);
    const e = await startExtension(h, { config: { telemetry: "off" } });
    try {
      expect((await rpc(e.sock, "info")).result.daemon.pid).toBe(e.daemonPid);
      expect((lstatSync(sock).mode & 0o777).toString(8)).toBe("600");
    } finally { await e.stop(); }
    expect(e.out).toContain("EXIT 0");
    expect(existsSync(sock)).toBe(false);
    h.done();
  }, SLOW);

  test("a live socket is not taken over: a second instance stays dormant, and the first keeps it after the second ends", async () => {
    const h = home();
    const a = await startExtension(h, { config: { telemetry: "off" } });
    try {
      const b = await spawnExtension(h, { config: { telemetry: "off" } });
      await waitFor("the second instance to give up the socket", () => /already served/.test(b.log()));
      expect((await rpc(a.sock, "info")).result.daemon.pid).toBe(a.daemonPid);
      await b.stop();
      expect(existsSync(a.sock)).toBe(true);
      expect((await rpc(a.sock, "info")).result.daemon.pid).toBe(a.daemonPid);
    } finally { await a.stop(); h.done(); }
  }, SLOW);

  test("an instance that ends leaves a listener that took its path since alone", async () => {
    const h = home();
    const a = await startExtension(h, { config: { telemetry: "off" } });
    let b: ReturnType<typeof Bun.listen> | null = null;
    try {
      unlinkSync(a.sock);
      b = Bun.listen({ unix: a.sock, socket: { data(s) { s.write("stranger\n"); } } });
      await a.stop();
      expect(a.out).toContain("EXIT 0");
      expect(lstatSync(a.sock).isSocket()).toBe(true);
      const r = await exchange(a.sock, ['{"id":1,"method":"info"}\n'], 1, 5_000);
      expect(r.lines).toEqual(["stranger"]);
    } finally { b?.stop(true); await a.stop(); h.done(); }
  }, SLOW);

  test("a file at the socket's path that isn't a socket is left alone, and nothing is served", async () => {
    const h = home();
    const sock = sockPath(h);
    writeFileSync(sock, "keep me");
    const e = await spawnExtension(h, { config: { telemetry: "off" } });
    try {
      await waitFor("the extension to refuse the path", () => /not a socket/.test(e.log()));
      expect(readFileSync(sock, "utf8")).toBe("keep me");
      expect(tcpListeners(e.childPid)).toEqual([]);
    } finally { await e.stop(); h.done(); }
    expect(e.out).toContain("EXIT 0");
  }, SLOW);
});
