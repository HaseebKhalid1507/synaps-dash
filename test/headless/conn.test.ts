// The socket's two transport-free parts, driven directly: Conn (socket.ts: bytes in, reply
// lines out, in order, through a socket that takes only some bytes per write) and dispatch
// (protocol.ts: one request line in, one reply line out). The end-to-end behaviour through the
// real extension is in socket.test.ts.
import { test, expect } from "bun:test";
import { Conn } from "../../socket.ts";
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
