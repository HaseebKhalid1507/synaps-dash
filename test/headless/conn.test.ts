// The socket's two transport-free parts, driven directly: Conn (socket.ts: bytes in, reply
// lines out, in order, through a socket that takes only some bytes per write) and dispatch
// (protocol.ts: one request line in, one reply line out). The end-to-end behaviour through the
// real extension is in socket.test.ts.
import { test, expect } from "bun:test";
import { Conn, LIMITS } from "../../socket.ts";
import { dispatch, Fail, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, type Deps } from "../../protocol.ts";

/** A socket that takes at most `room` bytes until the next drain, like a full kernel buffer. */
function sink(room = Infinity) {
  const s = {
    room, got: Buffer.alloc(0), ended: false, late: 0,
    write(b: Uint8Array) {
      if (s.ended) { s.late += b.length; return 0; } // an ended socket takes nothing more
      const n = Math.min(b.length, s.room);
      s.room -= n;
      s.got = Buffer.concat([s.got, Buffer.from(b.subarray(0, n))]);
      return n;
    },
    end() { s.ended = true; },
    lines: () => s.got.toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
  };
  return s;
}
const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle(c: Conn, s: ReturnType<typeof sink>, perDrain = Infinity, rounds = 10_000) {
  for (let i = 0; i < rounds; i++) {
    await tick();
    s.room = perDrain;
    c.drain();
  }
}
const echo = async (line: string) => JSON.stringify({ id: JSON.parse(line).id, result: "r".repeat(40) });
const req = (id: number | string, extra: Record<string, unknown> = {}) => JSON.stringify({ id, method: "info", ...extra }) + "\n";

test("a reply the socket takes 7 bytes at a time arrives whole, in order, with nothing dropped", async () => {
  const s = sink(7);
  const c = new Conn(s, echo, MAX_REQUEST_BYTES);
  c.data(Buffer.from(req(1) + req(2) + req(3)));
  await settle(c, s, 7, 400);
  expect(s.lines().map((r) => [r.id, r.result.length])).toEqual([[1, 40], [2, 40], [3, 40]]);
  expect(s.ended).toBe(false);
});

test("replies keep request order when an earlier request takes longer", async () => {
  const s = sink();
  const slow = async (line: string) => {
    const id = JSON.parse(line).id;
    if (id === 1) await new Promise((r) => setTimeout(r, 60));
    return JSON.stringify({ id, result: id });
  };
  const c = new Conn(s, slow, MAX_REQUEST_BYTES);
  c.data(Buffer.from(req(1)));
  c.data(Buffer.from(req(2)));
  await new Promise((r) => setTimeout(r, 120));
  expect(s.lines().map((r) => r.id)).toEqual([1, 2]);
});

test("a request split anywhere, even inside a character, is one request; blank lines are skipped; CRLF is fine", async () => {
  const s = sink();
  const seen: string[] = [];
  const c = new Conn(s, async (l) => { seen.push(l); return JSON.stringify({ id: JSON.parse(l).id, result: 1 }); }, MAX_REQUEST_BYTES);
  const b = Buffer.from(`\n  \n${JSON.stringify({ id: "é→", method: "info" })}\r\n\n`, "utf8");
  for (let i = 0; i < b.length; i++) c.data(b.subarray(i, i + 1));
  await settle(c, s, Infinity, 5);
  expect(seen).toEqual([JSON.stringify({ id: "é→", method: "info" })]);
  expect(s.lines()).toEqual([{ id: "é→", result: 1 }]);
});

test("a line that isn't UTF-8 is bad_request with id null, and the connection carries on", async () => {
  const s = sink();
  const c = new Conn(s, echo, MAX_REQUEST_BYTES);
  c.data(Buffer.concat([Buffer.from('{"id":1,"method":"in'), Buffer.from([0xff, 0xfe]), Buffer.from('fo"}\n'), Buffer.from(req(2))]));
  await settle(c, s, Infinity, 5);
  const got = s.lines();
  expect(got[0].id).toBeNull();
  expect(got[0].error.code).toBe("bad_request");
  expect(got[1].id).toBe(2);
});

test("a line over the limit: earlier requests are answered first, then too_large (id null), then the end, after the bytes are out", async () => {
  const s = sink(5);
  const slow = async (line: string) => { await new Promise((r) => setTimeout(r, 30)); return echo(line); };
  const c = new Conn(s, slow, 100);
  c.data(Buffer.from(req(1) + JSON.stringify({ id: 2, method: "info", params: { pad: "x".repeat(200) } }) + "\n" + req(3)));
  c.data(Buffer.from(req(4))); // after the end: never read
  await new Promise((r) => setTimeout(r, 60));
  expect(s.ended).toBe(false); // bytes still waiting for room
  await settle(c, s, 5, 400);
  const got = s.lines();
  expect(got.map((r) => [r.id, r.error?.code ?? "ok"])).toEqual([[1, "ok"], [null, "too_large"]]);
  expect(got[1].error.message).toContain(String(100));
  expect(s.ended).toBe(true);
  expect(s.late).toBe(0); // nothing was still waiting when it ended
});

test("a line of exactly the limit is a request; one byte more is too large", async () => {
  const got: string[] = [];
  for (const extra of [0, 1]) {
    const s = sink();
    const c = new Conn(s, echo, 100);
    const bare = JSON.stringify({ id: 1, method: "info", params: { pad: "" } });
    const line = JSON.stringify({ id: 1, method: "info", params: { pad: "x".repeat(100 - bare.length + extra) } });
    expect(Buffer.byteLength(line)).toBe(100 + extra);
    c.data(Buffer.from(line + "\n"));
    await settle(c, s, Infinity, 5);
    got.push(s.lines()[0].error?.code ?? "ok");
  }
  expect(got).toEqual(["ok", "too_large"]);
});

test("a client that doesn't read holds the work: one reply waits for room, nothing more is computed until it's out", async () => {
  const s = sink(0);
  let handled = 0;
  const c = new Conn(s, async (l) => { handled++; return echo(l); }, MAX_REQUEST_BYTES);
  c.data(Buffer.from(req(1) + req(2) + req(3)));
  for (let i = 0; i < 50; i++) await tick();
  expect([handled, s.got.length]).toEqual([1, 0]);
  await settle(c, s, Infinity, 10);
  expect(handled).toBe(3);
  expect(s.lines().map((r) => r.id)).toEqual([1, 2, 3]);
});

test("a partial line that passes the limit without a newline is too large as well", async () => {
  const s = sink();
  const c = new Conn(s, echo, 100);
  c.data(Buffer.from("z".repeat(60)));
  await tick();
  expect(s.got.length).toBe(0);
  c.data(Buffer.from("z".repeat(60)));
  await settle(c, s, Infinity, 5);
  expect(s.lines().map((r) => [r.id, r.error.code])).toEqual([[null, "too_large"]]);
  expect(s.ended).toBe(true);
});

// ── the backlog: what one connection may hold ─────────────────────────────────────────────

/** `sink` that can also stop and restart reading, as a socket's pause()/resume() do. */
function psink(room = Infinity) {
  const s = Object.assign(sink(room), { paused: false, pauses: 0, writes: 0 });
  const write = s.write;
  s.write = (b: Uint8Array) => { s.writes++; return write(b); };
  return Object.assign(s, { pause() { s.paused = true; s.pauses++; }, resume() { s.paused = false; } });
}
/** The review's probe: valid telemetry.sessions requests just under the line limit (60,056 bytes). */
const big = (id: number) => JSON.stringify({ id, method: "telemetry.sessions", params: { q: "x".repeat(60_000) } }) + "\n";
const LIM = { pauseRequests: 8, pauseBytes: 128 * 1024, maxPendingBytes: 512 * 1024 };
const ids = (s: { lines(): any[] }) => s.lines().map((r) => r.id ?? r.error?.code);

test("a writer that takes nothing, a transport that can't pause: valid pipelined requests are held up to the budget, then overloaded and the end", async () => {
  expect(big(1).length).toBe(60_056 + 1);
  const s = sink(0);
  const c = new Conn(s, echo, LIM);
  let peak = 0;
  for (let i = 1; i <= 200; i++) {
    c.data(Buffer.from(big(i)));
    await tick();
    const p = c.pending();
    peak = Math.max(peak, p.bytes);
    expect(p.requests).toBeLessThanOrEqual(Math.ceil(LIM.maxPendingBytes / big(1).length)); // what the byte budget holds
  }
  expect(peak).toBeLessThanOrEqual(LIM.maxPendingBytes + 60_057); // the budget, plus the one read that crossed it
  expect(c.pending().bytes).toBeLessThanOrEqual(LIM.maxPendingBytes); // nothing kept from after the refusal
  await settle(c, s, Infinity, 20);
  const got = ids(s);
  const n = got.length - 1;
  expect(got).toEqual([...Array.from({ length: n }, (_, i) => i + 1), "overloaded"]);
  expect(n).toBeGreaterThan(1);
  expect(n).toBeLessThan(20);
  expect(s.lines().at(-1).id).toBeNull();
  expect(s.ended).toBe(true);
  expect(c.pending()).toEqual({ requests: 0, bytes: 0 });
});

test("a transport that pauses: reading stops at the budget, nothing is refused, and every request is answered in order as the client reads", async () => {
  const s = psink(0);
  const c = new Conn(s, echo, LIM);
  const N = 120;
  let sent = 0;
  while (sent < N && !s.paused) { c.data(Buffer.from(big(++sent))); await tick(); } // the kernel delivers only while reading
  expect(s.paused).toBe(true);
  expect(sent).toBeLessThan(10);
  for (let i = 0; i < 20; i++) await tick();
  expect(c.pending().bytes).toBeLessThanOrEqual(LIM.pauseBytes + 60_057);
  for (let round = 0; round < 5_000 && s.lines().length < N; round++) {
    s.room = Infinity;
    c.drain();
    await tick();
    while (!s.paused && sent < N) { c.data(Buffer.from(big(++sent))); await tick(); }
  }
  expect(ids(s)).toEqual(Array.from({ length: N }, (_, i) => i + 1));
  expect(s.ended).toBe(false);
  expect(s.paused).toBe(false);
});

test("pipelined small requests: all 500 are counted, reading pauses, and all are answered in order", async () => {
  const s = psink(Infinity);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let first = true;
  const c = new Conn(s, async (l) => { if (first) { first = false; await gate; } return echo(l); }, LIM);
  c.data(Buffer.from(Array.from({ length: 500 }, (_, i) => req(i + 1)).join("")));
  await tick();
  expect(c.pending().requests).toBe(500);
  expect(s.paused).toBe(true);
  release();
  for (let round = 0; round < 2_000 && s.lines().length < 500; round++) { await tick(); c.drain(); }
  expect(ids(s)).toEqual(Array.from({ length: 500 }, (_, i) => i + 1));
  expect(c.pending()).toEqual({ requests: 0, bytes: 0 });
  expect(s.paused).toBe(false);
});

test("one read of 1,000 small requests, the first held: all are counted (the one being answered, those split off, the lines not yet split) and reading pauses", async () => {
  const s = psink(Infinity);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let first = true;
  const c = new Conn(s, async (l) => { if (first) { first = false; await gate; } return echo(l); }); // the default limits
  const batch = Array.from({ length: 1000 }, (_, i) => req(i + 1)).join("");
  c.data(Buffer.from(batch));
  await tick();
  expect(c.pending()).toEqual({ requests: 1000, bytes: Buffer.byteLength(batch) });
  expect(c.backlog()).toEqual({ active: 1, queued: 16, unsplit: 983, bytes: Buffer.byteLength(batch) }); // split off: at most 16
  expect(s.paused).toBe(true);
  release();
  let low = 1000;
  for (let round = 0; round < 2_000 && s.lines().length < 1000; round++) {
    await tick();
    c.drain();
    const p = c.pending();
    expect(p.requests).toBe(1000 - s.lines().length); // answered = replied, and only those
    low = Math.min(low, p.requests);
  }
  expect(ids(s)).toEqual(Array.from({ length: 1000 }, (_, i) => i + 1));
  expect(c.pending()).toEqual({ requests: 0, bytes: 0 });
  expect(s.paused).toBe(false);
});

test("the request being answered counts toward the pause: 16 requests, the first held, pause reading", async () => {
  const s = psink(Infinity);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let first = true;
  const c = new Conn(s, async (l) => { if (first) { first = false; await gate; } return echo(l); });
  c.data(Buffer.from(Array.from({ length: 15 }, (_, i) => req(i + 1)).join("")));
  await tick();
  expect([c.backlog().active, c.backlog().queued, s.paused]).toEqual([1, 14, false]);
  c.data(Buffer.from(req(16)));
  await tick();
  expect([c.backlog().active, c.backlog().queued, s.paused]).toEqual([1, 15, true]);
  release();
  await settle(c, s, Infinity, 20);
  expect(s.paused).toBe(false);
  expect(ids(s)).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
});

test("the cap counts the request being answered: held, it and the next one would pass max_pending_bytes: the next is refused (overloaded)", async () => {
  const s = psink(Infinity);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const c = new Conn(s, async (l) => { await gate; return echo(l); }, { pauseRequests: 100, pauseBytes: 1 << 30, maxPendingBytes: 100_000 });
  c.data(Buffer.from(big(1)));
  await tick();
  expect(c.backlog()).toEqual({ active: 1, queued: 0, unsplit: 0, bytes: big(1).length });
  c.data(Buffer.from(big(2))); // with it, 120,114 bytes not answered: over the cap, so it isn't kept
  expect(c.backlog()).toEqual({ active: 1, queued: 0, unsplit: 0, bytes: big(1).length });
  await tick();
  release();
  await settle(c, s, Infinity, 20);
  expect(ids(s)).toEqual([1, "overloaded"]);
  expect(s.ended).toBe(true);
  expect(c.pending()).toEqual({ requests: 0, bytes: 0 });
});

test("a writer that takes nothing: the first reply waits, and the 999 requests after it are counted, unanswered", async () => {
  const s = psink(0);
  const c = new Conn(s, echo);
  const batch = Array.from({ length: 1000 }, (_, i) => req(i + 1)).join("");
  c.data(Buffer.from(batch));
  for (let i = 0; i < 20; i++) await tick();
  expect(c.pending()).toEqual({ requests: 999, bytes: Buffer.byteLength(batch) - req(1).length });
  expect(s.paused).toBe(true);
  expect(s.got.length).toBe(0);
});

test("a handler that doesn't answer: reading stops at the budget; when it answers, the rest follow in order", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const s = psink(Infinity);
  const c = new Conn(s, async (l) => { await gate; return echo(l); }, LIM);
  let sent = 0;
  while (sent < 100 && !s.paused) { c.data(Buffer.from(big(++sent))); await tick(); }
  expect(s.paused).toBe(true);
  expect(c.pending().bytes).toBeLessThanOrEqual(LIM.pauseBytes + 60_057);
  expect(s.got.length).toBe(0);
  release();
  for (let round = 0; round < 5_000 && s.lines().length < 100; round++) {
    await tick();
    c.drain();
    while (!s.paused && sent < 100) { c.data(Buffer.from(big(++sent))); await tick(); }
  }
  expect(ids(s)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
});

test("closed while a request is being answered: its reply is never written, the rest are dropped, nothing is held", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const s = psink(Infinity);
  const c = new Conn(s, async (l) => { await gate; return echo(l); }, LIM);
  c.data(Buffer.from(req(1) + req(2) + req(3) + '{"id":4,'));
  await tick();
  c.close();
  expect(c.pending()).toEqual({ requests: 0, bytes: 0 });
  release();
  await settle(c, s, Infinity, 20);
  c.data(Buffer.from(req(5)));
  await settle(c, s, Infinity, 5);
  expect([s.writes, s.got.length, s.ended]).toEqual([0, 0, false]);
});

test("stalled work is named after stallMs without progress: a line left unfinished, a reply not taken, a request not answered; an idle connection never", async () => {
  let now = 0;
  const clock = () => now;
  const lim = { ...LIM, stallMs: 1_000 };
  // idle, before and after answering: never stalled
  const idle = new Conn(psink(), echo, lim, clock);
  now = 50_000;
  expect(idle.stalled(now)).toBeNull();
  idle.data(Buffer.from(req(1)));
  await settle(idle, psink(), Infinity, 3);
  now = 100_000;
  expect(idle.stalled(now)).toBeNull();

  // an unfinished line: its clock starts at its first byte, more bytes of it don't reset it
  now = 0;
  const part = new Conn(psink(), echo, lim, clock);
  part.data(Buffer.from('{"id":1,'));
  now = 900;
  part.data(Buffer.from('"method"'));
  expect(part.stalled(999)).toBeNull();
  expect(part.stalled(1_000)).toMatch(/unfinished/);
  part.data(Buffer.from(':"info"}\n'));
  await tick();
  expect(part.stalled(1_000_000)).toBeNull();

  // a reply the client doesn't take; any byte taken is progress
  now = 0;
  const rs = psink(0);
  const reply = new Conn(rs, echo, lim, clock);
  reply.data(Buffer.from(req(1)));
  for (let i = 0; i < 5; i++) await tick();
  now = 999;
  expect(reply.stalled(now)).toBeNull();
  rs.room = 3;
  reply.drain();
  now = 1_500;
  expect(reply.stalled(now)).toBeNull(); // 3 bytes taken at 999
  now = 1_999;
  expect(reply.stalled(now)).toMatch(/reply/);

  // a request not answered
  now = 0;
  const held = new Conn(psink(), () => new Promise<string>(() => {}), lim, clock);
  held.data(Buffer.from(req(1)));
  await tick();
  now = 1_000;
  expect(held.stalled(now)).toMatch(/answered/);
  held.close();
  expect(held.stalled(now)).toBeNull();
});

test("an unfinished line's clock doesn't run while reading is paused: the client couldn't send the rest", async () => {
  let now = 0;
  const s = psink(0);
  const c = new Conn(s, echo, { ...LIM, stallMs: 1_000 }, () => now);
  const b = Buffer.from(big(1) + big(2) + big(3) + big(4));
  c.data(b.subarray(0, b.length - 10)); // cut inside request 4
  await tick();
  expect(s.paused).toBe(true);
  now = 5_000;
  expect(c.stalled(now)).toMatch(/reply/); // the reply waiting is the stall, not the line
  s.room = Infinity;
  c.drain();
  for (let i = 0; i < 20; i++) { await tick(); c.drain(); }
  expect(s.paused).toBe(false);
  expect(c.stalled(5_999)).toBeNull(); // the line's clock restarted when reading did
  expect(c.stalled(6_000)).toMatch(/unfinished/);
});

// ── dispatch ─────────────────────────────────────────────────────────────────────────────

const deps = (over: Partial<Deps> = {}): Deps => ({
  info: () => ({ ok: true }),
  telemetry: () => ({ q: null, why: "telemetry is disabled" }),
  configGet: () => ({ values: {} }),
  configSet: async () => ({ values: {} }),
  configSetOn: () => false,
  onError: () => {},
  ...over,
});

test("the limits are 64 KiB in and 4 MiB out", () => {
  expect([MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES]).toEqual([65_536, 4_194_304]);
});

test("a reply over the response limit becomes too_large with the request's id", async () => {
  const big = deps({ info: () => ({ pad: "p".repeat(5_000) }) });
  const r = JSON.parse(await dispatch(JSON.stringify({ id: "big", method: "info" }), big, 4_096));
  expect(r.id).toBe("big");
  expect(r.error.code).toBe("too_large");
  expect(r.result).toBeUndefined();
  const ok = JSON.parse(await dispatch(JSON.stringify({ id: "big", method: "info" }), big, 8_192));
  expect(ok.result.pad.length).toBe(5_000);
});

test("a method that throws answers internal, without its message; the error itself goes to onError", async () => {
  const seen: unknown[] = [];
  const d = deps({ configGet: () => { throw new Error("/home/someone/secret path"); }, onError: (e) => seen.push(e) });
  const r = JSON.parse(await dispatch(JSON.stringify({ id: 1, method: "config.get" }), d));
  expect(r.error.code).toBe("internal");
  expect(r.error.message).not.toContain("secret");
  expect(String(seen[0])).toContain("secret path");
});

test("config.set asks the gate first: off never reaches the writer; on passes the key and value through", async () => {
  const calls: unknown[] = [];
  const set = async (k: string, v: string | null) => { calls.push([k, v]); return { values: { [k]: v } }; };
  const off = JSON.parse(await dispatch(JSON.stringify({ id: 1, method: "config.set", params: { key: "thinking", value: "low" } }), deps({ configSet: set })));
  expect(off.error.code).toBe("config_set_off");
  expect(calls).toEqual([]);
  const on = JSON.parse(await dispatch(JSON.stringify({ id: 2, method: "config.set", params: { key: "thinking", value: null } }), deps({ configSet: set, configSetOn: () => true })));
  expect(on).toEqual({ id: 2, result: { values: { thinking: null } } });
  expect(calls).toEqual([["thinking", null]]);
  // a writer's refusal keeps its own code
  const refused = deps({ configSetOn: () => true, configSet: async () => { throw new Fail("conflict", "locked"); } });
  expect(JSON.parse(await dispatch(JSON.stringify({ id: 3, method: "config.set", params: { key: "thinking", value: "low" } }), refused))).toEqual({ id: 3, error: { code: "conflict", message: "locked" } });
});

test("a param value the method refuses is bad_params whatever the method's state: telemetry off or on, config.set off or on", async () => {
  const q = new Proxy({}, { get: (_t, k) => () => { throw new Error(`query ${String(k)} reached with a refused param`); } });
  const refused: [string, Record<string, unknown>][] = [
    ["telemetry.summary", { host: "bad/host" }],
    ["telemetry.spend", { group: "nonsense" }],
    ["telemetry.spend", { bucket: "week" }],
    ["telemetry.sessions", { sort: "nope" }],
    ["telemetry.latency", { model: "has space" }],
    ["config.set", { key: "provider.openai.key", value: "sk-x" }],
    ["config.set", { key: "thinking", value: "loud" }],
    ["config.set", { key: "disabled_plugins", value: "a, synaps-dash" }],
  ];
  for (const on of [false, true]) {
    const d = deps({
      telemetry: () => ({ q: on ? (q as any) : null, why: "telemetry is disabled" }),
      configSetOn: () => on,
      configSet: async () => { throw new Error("the writer reached with a refused param"); },
    });
    for (const [method, params] of refused) {
      const r = JSON.parse(await dispatch(JSON.stringify({ id: 1, method, params }), d));
      expect([on, method, params, r.error?.code]).toEqual([on, method, params, "bad_params"]);
    }
  }
  // valid params still get the method's state
  const off = deps({ telemetry: () => ({ q: null, why: "telemetry is disabled" }) });
  const st = async (method: string, params: unknown) => JSON.parse(await dispatch(JSON.stringify({ id: 1, method, params }), off)).error?.code;
  expect(await st("telemetry.spend", { group: "role", bucket: "day", host: "jade" })).toBe("unavailable");
  expect(await st("telemetry.sessions", { sort: "updated", q: "x" })).toBe("unavailable");
  expect(await st("config.set", { key: "thinking", value: "low" })).toBe("config_set_off");
  expect(await st("config.set", { key: "favorite_models", value: null })).toBe("config_set_off");
});

// ── the byte cap is an invariant (review round 3) ──
// max_pending_bytes bounds what a connection holds read and not answered, right after any read:
// of a read that would take it past, the whole lines that fit are kept (in order) and answered,
// the rest is refused (`overloaded`), then the end.

/** A valid request line of exactly `n` bytes, without its newline (the protocol's largest: 65,536). */
const sized = (id: number, n = MAX_REQUEST_BYTES) => {
  const bare = JSON.stringify({ id, method: "telemetry.sessions", params: { q: "" } });
  return JSON.stringify({ id, method: "telemetry.sessions", params: { q: "x".repeat(n - bare.length) } }) + "\n";
};

test("default limits: a held 64 KiB request and 16 more in one read: right after it, what's held is within max_pending_bytes; the 14 that fit are answered, then overloaded", async () => {
  expect(sized(1).length).toBe(MAX_REQUEST_BYTES + 1);
  const s = psink(Infinity);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let first = true;
  const c = new Conn(s, async (l) => { if (first) { first = false; await gate; } return echo(l); });
  c.data(Buffer.from(sized(1)));
  await tick();
  expect(c.backlog()).toEqual({ active: 1, queued: 0, unsplit: 0, bytes: MAX_REQUEST_BYTES + 1 });
  c.data(Buffer.from(Array.from({ length: 16 }, (_, i) => sized(i + 2)).join("")));
  expect(c.pending().bytes).toBeLessThanOrEqual(LIMITS.maxPendingBytes); // right after the read
  expect(c.pending()).toEqual({ requests: 15, bytes: 15 * (MAX_REQUEST_BYTES + 1) }); // 16 would be 1,048,592
  await tick();
  expect(c.pending().bytes).toBeLessThanOrEqual(LIMITS.maxPendingBytes);
  release();
  await settle(c, s, Infinity, 20);
  expect(ids(s)).toEqual([...Array.from({ length: 15 }, (_, i) => i + 1), "overloaded"]);
  expect(s.ended).toBe(true);
  expect(c.pending()).toEqual({ requests: 0, bytes: 0 });
});

test("a smaller cap (100,000), a held 60,057-byte request and one more: the second would cross it, so it's refused, not kept", async () => {
  const s = psink(Infinity);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const c = new Conn(s, async (l) => { await gate; return echo(l); }, { pauseRequests: 100, pauseBytes: 1 << 30, maxPendingBytes: 100_000 });
  c.data(Buffer.from(big(1)));
  await tick();
  c.data(Buffer.from(big(2)));
  expect(c.pending()).toEqual({ requests: 1, bytes: big(1).length }); // right after the read
  release();
  await settle(c, s, Infinity, 20);
  expect(ids(s)).toEqual([1, "overloaded"]);
  expect(s.ended).toBe(true);
  expect(c.pending()).toEqual({ requests: 0, bytes: 0 });
});

test("a writer that takes nothing: the first reply waits, 16 max-size lines in one read: within the cap right after it; once the writer takes, every kept one is answered in order, then overloaded", async () => {
  const s = psink(0);
  const c = new Conn(s, echo);
  c.data(Buffer.from(sized(1)));
  for (let i = 0; i < 5; i++) await tick();
  expect(c.pending()).toEqual({ requests: 0, bytes: 0 }); // answered: its reply waits for the writer
  c.data(Buffer.from(Array.from({ length: 16 }, (_, i) => sized(i + 2)).join("")));
  expect(c.pending().bytes).toBeLessThanOrEqual(LIMITS.maxPendingBytes); // right after the read
  expect(c.pending()).toEqual({ requests: 15, bytes: 15 * (MAX_REQUEST_BYTES + 1) });
  await settle(c, s, Infinity, 50);
  expect(ids(s)).toEqual([...Array.from({ length: 16 }, (_, i) => i + 1), "overloaded"]);
  expect(s.ended).toBe(true);
  expect(c.pending()).toEqual({ requests: 0, bytes: 0 });
});

test("at the boundary: of a read past the cap, a line that exactly fills the room is kept; one byte more is refused", async () => {
  for (const [extra, want] of [[0, [1, 2, "overloaded"]], [1, [1, "overloaded"]]] as const) {
    const s = psink(Infinity);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    const n = big(1).length; // 60,057 with its newline
    const c = new Conn(s, async (l) => { if (first) { first = false; await gate; } return echo(l); }, { pauseRequests: 100, pauseBytes: 1 << 30, maxPendingBytes: 2 * n });
    c.data(Buffer.from(big(1)));
    await tick();
    c.data(Buffer.from(sized(2, n - 1 + extra) + big(3))); // the room is n: a line of n bytes, or n + 1, then one more
    expect(c.pending().bytes).toBeLessThanOrEqual(2 * n);
    expect(c.pending()).toEqual(extra ? { requests: 1, bytes: n } : { requests: 2, bytes: 2 * n });
    release();
    await settle(c, s, Infinity, 20);
    expect(ids(s)).toEqual([...want]);
    expect(c.pending()).toEqual({ requests: 0, bytes: 0 });
  }
});

// ── past the cap, every whole request that fits is kept and answered (review round 4) ──

const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const small = (a: number, b: number) => range(a, b).map((i) => req(i)).join("");
/** A handler that records every id it's given, holds id 0 until released (if `hold`), and
 *  keeps the most the connection held while it ran. */
function recorder(hold: boolean) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const r = {
    seen: [] as unknown[], peak: 0, conn: null as Conn | null, release: () => release(),
    handle: async (l: string) => {
      const id = JSON.parse(l).id;
      r.seen.push(id);
      r.peak = Math.max(r.peak, r.conn!.pending().bytes);
      if (hold && id === 0) await gate;
      return echo(l);
    },
  };
  return r;
}
const EMPTY = { active: 0, queued: 0, unsplit: 0, bytes: 0 };

for (const how of ["a held handler", "a writer that takes nothing"] as const) {
  test(`default limits, ${how}: a full queue and whole lines not yet split from an earlier read, then a read past the cap: every whole request is answered once, in order, then one overloaded`, async () => {
    const held = how === "a held handler";
    const h = recorder(held);
    const s = psink(held ? Infinity : 0);
    const c = (h.conn = new Conn(s, h.handle));
    c.data(Buffer.from(req(0)));
    await tick();
    c.data(Buffer.from(small(1, 20)));
    await tick();
    const first = held ? req(0).length : 0; // held: being answered; else answered, its reply waiting
    expect(c.backlog()).toEqual({ active: held ? 1 : 0, queued: 16, unsplit: 4, bytes: first + small(1, 20).length });
    // 40 more, then 16 of the largest requests: 15 of them fit, the last doesn't
    const read = small(21, 60) + range(61, 76).map((i) => sized(i)).join("");
    c.data(Buffer.from(read));
    const kept = first + small(1, 60).length + 15 * sized(61).length;
    expect(c.backlog()).toEqual({ active: held ? 1 : 0, queued: 16, unsplit: 44 + 15, bytes: kept });
    expect(kept).toBeLessThanOrEqual(LIMITS.maxPendingBytes);
    expect(kept + sized(76).length).toBeGreaterThan(LIMITS.maxPendingBytes);
    expect(s.paused).toBe(true); // at 21 requests, before that read: reading stopped
    c.data(Buffer.from(req(77))); // already read when reading stopped, past the cap: dropped
    h.release();
    s.room = Infinity;
    await settle(c, s, Infinity, 20);
    expect(h.seen).toEqual(range(0, 75));
    expect(ids(s)).toEqual([...range(0, 75), "overloaded"]);
    expect(s.paused).toBe(true); // never read again
    expect(h.peak).toBeLessThanOrEqual(LIMITS.maxPendingBytes);
    expect(s.ended).toBe(true);
    expect(c.backlog()).toEqual(EMPTY);
  });
}

test("default limits: one read past the cap with 40 small requests, a line over the request limit, then 10 more: the 40 are answered in order, then too_large (only), then the end", async () => {
  const h = recorder(true);
  const s = psink(Infinity);
  const c = (h.conn = new Conn(s, h.handle));
  c.data(Buffer.from(req(0)));
  await tick();
  const over = JSON.stringify({ id: 999, method: "info", params: { q: "x".repeat(MAX_REQUEST_BYTES) } }) + "\n";
  const read = small(1, 40) + over + small(41, 50);
  c.data(Buffer.from(read + " ".repeat(LIMITS.maxPendingBytes)));
  expect(c.backlog()).toEqual({ active: 1, queued: 16, unsplit: 24 + 1 + 10, bytes: req(0).length + read.length });
  h.release();
  await settle(c, s, Infinity, 20);
  expect(h.seen).toEqual(range(0, 40));
  expect(ids(s)).toEqual([...range(0, 40), "too_large"]);
  expect(s.ended).toBe(true);
  expect(c.backlog()).toEqual(EMPTY);
});

/** A valid `info` request padded to 30 bytes with its newline. */
const r30 = (id: number) => { const r = JSON.stringify({ id, method: "info" }); return r + " ".repeat(29 - r.length) + "\n"; };

test("a cap of 300, pause_requests 2, the first of five 30-byte requests held: a read past the cap keeps the queue, the lines not yet split, and the new whole lines that fit (to exactly 300), then overloaded", async () => {
  expect([r30(0).length, r30(12).length]).toEqual([30, 30]);
  const h = recorder(true);
  const s = psink(Infinity);
  const c = (h.conn = new Conn(s, h.handle, { pauseRequests: 2, pauseBytes: 1 << 30, maxPendingBytes: 300 }));
  c.data(Buffer.from(range(0, 4).map(r30).join("")));
  await tick();
  expect(c.backlog()).toEqual({ active: 1, queued: 2, unsplit: 2, bytes: 150 });
  c.data(Buffer.from(range(5, 12).map(r30).join("") + "x".repeat(200))); // of the 10 lines not split, 7 fit the room (210)
  expect(c.backlog()).toEqual({ active: 1, queued: 2, unsplit: 7, bytes: 300 });
  h.release();
  await settle(c, s, Infinity, 20);
  expect(h.seen).toEqual(range(0, 9));
  expect(ids(s)).toEqual([...range(0, 9), "overloaded"]);
  expect(h.peak).toBeLessThanOrEqual(300);
  expect(c.backlog()).toEqual(EMPTY);
});

test("draining what a read past the cap kept, the writer taking a little at a time, isn't a stall: the unfinished line it refused has no clock", async () => {
  let now = 0;
  const s = psink(0);
  const c = new Conn(s, echo, { pauseRequests: 2, pauseBytes: 1 << 30, maxPendingBytes: 300, stallMs: 1_000 }, () => now);
  c.data(Buffer.from(r30(0)));
  await tick(); // answered: its reply waits for the writer
  c.data(Buffer.from(range(1, 4).map(r30).join("") + "x".repeat(250)));
  expect(c.backlog()).toEqual({ active: 0, queued: 2, unsplit: 2, bytes: 120 });
  for (let i = 0; i < 200 && !s.ended; i++) {
    now += 400; // the drain takes 80 s of the clock, progress every 0.4 s
    s.room = 10;
    c.drain();
    await tick();
    expect(c.stalled()).toBeNull();
  }
  expect(ids(s)).toEqual([...range(0, 4), "overloaded"]);
  expect(s.ended).toBe(true);
});

test("a read past the cap whose first line not kept is itself over the request limit: the requests before it are answered, then too_large, as without the cap", async () => {
  for (const [what, tail] of [
    ["unfinished", "z".repeat(LIMITS.maxPendingBytes)],
    ["whole", JSON.stringify({ id: 999, method: "info", params: { q: "x".repeat(LIMITS.maxPendingBytes) } }) + "\n" + req(1000)],
  ] as const) {
    const h = recorder(true);
    const s = psink(Infinity);
    const c = (h.conn = new Conn(s, h.handle));
    c.data(Buffer.from(req(0)));
    await tick();
    c.data(Buffer.from(small(1, 20) + tail));
    expect([what, c.backlog()]).toEqual([what, { active: 1, queued: 16, unsplit: 4, bytes: req(0).length + small(1, 20).length }]);
    h.release();
    await settle(c, s, Infinity, 20);
    expect([what, h.seen]).toEqual([what, range(0, 20)]);
    expect([what, ids(s)]).toEqual([what, [...range(0, 20), "too_large"]]);
    expect([what, s.ended, c.backlog()]).toEqual([what, true, EMPTY]);
  }
});
