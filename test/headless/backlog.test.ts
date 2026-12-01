// The backlog over real sockets (socket.ts serve): what a server holds for its clients, and what it
// does with the ones that stop. Small limits, throwaway paths; the transport-free accounting of
// one connection is in conn.test.ts.
import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { claim, serve, type Served } from "../../socket.ts";
import { waitFor } from "./harness.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) try { f(); } catch {} });

const LIM = { maxConnections: 3, stallMs: 600, sweepMs: 50, pauseRequests: 4, pauseBytes: 64 * 1024, maxPendingBytes: 256 * 1024 };
const MiB = 1 << 20;

/** info: a short reply; big: a 1 MiB one; hold: none, ever. */
const handle = async (line: string) => {
  const r = JSON.parse(line);
  if (r.method === "hold") return new Promise<string>(() => {});
  return JSON.stringify({ id: r.id, result: r.method === "big" ? "b".repeat(MiB) : "ok" });
};

async function server(): Promise<{ p: string; srv: Served; logs: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), "synaps-dash-backlog-"));
  const p = join(dir, "synaps-telemetry.sock");
  const logs: string[] = [];
  const srv = serve(await claim(p), handle, (...a) => logs.push(a.join(" ")), LIM);
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), () => srv.stop());
  return { p, srv, logs };
}

type Client = { s: Awaited<ReturnType<typeof Bun.connect>>; lines: string[]; closed: boolean; send(x: string): Promise<void> };
async function client(p: string): Promise<Client> {
  let buf = "";
  const c = { lines: [] as string[], closed: false } as Client;
  c.s = await Bun.connect({
    unix: p,
    socket: {
      data(_s, chunk) {
        buf += Buffer.from(chunk).toString();
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) { c.lines.push(buf.slice(0, i)); buf = buf.slice(i + 1); }
      },
      close() { c.closed = true; },
      error() { c.closed = true; },
    },
  });
  c.send = async (x: string) => {
    const b = Buffer.from(x);
    for (let off = 0; off < b.length;) {
      const n = c.s.write(b.subarray(off));
      if (n > 0) off += n; else await Bun.sleep(2);
    }
  };
  cleanup.push(() => c.s.terminate());
  return c;
}
const req = (id: number, method = "info") => JSON.stringify({ id, method }) + "\n";
const idsOf = (c: Client) => c.lines.map((l) => { const r = JSON.parse(l); return r.id ?? r.error?.code; });

/** A client asking `info` every 50 ms; resolves to how many were asked and answered. */
async function healthy(p: string, ms: number): Promise<[number, number]> {
  const c = await client(p);
  let asked = 0;
  const end = Date.now() + ms;
  while (Date.now() < end) { await c.send(req(++asked)); await Bun.sleep(50); }
  await waitFor("the healthy client's replies", () => c.lines.length >= asked, 5_000);
  return [asked, c.lines.length];
}

test("a client that sends half a request is closed after the stall time; an idle one is kept; another is answered throughout", async () => {
  const { p, logs } = await server();
  const half = await client(p);
  await half.send('{"id":1,"meth');
  const idle = await client(p);
  const t0 = Date.now();
  const [asked, answered] = await healthy(p, 1_500);
  expect(answered).toBe(asked);
  await waitFor("the half-sent client to be closed", () => half.closed, 5_000);
  expect(Date.now() - t0).toBeGreaterThanOrEqual(LIM.stallMs - 50);
  expect(logs.join("\n")).toMatch(/unfinished/);
  expect(idle.closed).toBe(false);
  await idle.send(req(7));
  await waitFor("the idle client's reply", () => idle.lines.length === 1, 5_000);
  expect(idsOf(idle)).toEqual([7]);
}, 20_000);

test("a client that never reads its replies is closed after the stall time, and another is answered meanwhile", async () => {
  const { p, logs } = await server();
  const greedy = await client(p);
  greedy.s.pause(); // reads nothing: our reply can't get out
  for (let i = 1; i <= 40; i++) await greedy.send(req(i, "big"));
  const [asked, answered] = await healthy(p, 1_000);
  expect(answered).toBe(asked);
  await waitFor("the server to close the client that doesn't read", () => /reply not taken/.test(logs.join("\n")), 5_000);
}, 20_000);

test("a request that is never answered: the connection is closed after the stall time, its client's backlog with it", async () => {
  const { p, logs } = await server();
  const c = await client(p);
  await c.send(req(1, "hold") + req(2) + req(3));
  await waitFor("the server to close it", () => c.closed, 5_000);
  expect(c.lines).toEqual([]);
  expect(logs.join("\n")).toMatch(/not answered/);
  const [asked, answered] = await healthy(p, 200);
  expect(answered).toBe(asked);
}, 20_000);

test("at most maxConnections at once: the next is answered overloaded and closed; when one goes, a new one is served", async () => {
  const { p } = await server();
  const held = [await client(p), await client(p), await client(p)];
  for (const [i, c] of held.entries()) { await c.send(req(i + 1)); }
  await waitFor("the three to be answered", () => held.every((c) => c.lines.length === 1), 5_000);
  const extra = await client(p);
  await waitFor("the fourth to be refused", () => extra.closed, 5_000);
  expect(extra.lines.map((l) => JSON.parse(l))).toEqual([{ id: null, error: { code: "overloaded", message: expect.stringContaining("3 connections") } }]);
  held[0].s.end();
  await waitFor("the first to be gone", () => held[0].closed, 5_000);
  await Bun.sleep(50);
  const next = await client(p);
  await next.send(req(9));
  await waitFor("the new one's reply", () => next.lines.length === 1, 5_000);
  expect(idsOf(next)).toEqual([9]);
}, 20_000);

test("pipelining far past the budget over a real socket, while reading: every request answered, in order, none refused", async () => {
  const { p } = await server();
  const c = await client(p);
  const N = 3_000;
  await c.send(Array.from({ length: N }, (_, i) => req(i + 1)).join(""));
  await waitFor("every reply", () => c.lines.length >= N || c.closed, 20_000);
  expect(idsOf(c)).toEqual(Array.from({ length: N }, (_, i) => i + 1));
}, 20_000);
