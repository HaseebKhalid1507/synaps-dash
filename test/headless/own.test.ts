// Who may serve at the socket's path (socket.ts: claim, serve): one owner per path, from the claim
// through the bind to the end of its life, and cleanup that only ever removes its own socket.
// Driven in-process on throwaway paths; the end-to-end lifecycle is in socket.test.ts.
import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync, readFileSync, symlinkSync, unlinkSync, linkSync, lstatSync, readlinkSync, chmodSync, statfsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { claim, serve, PathTaken, type Owner } from "../../socket.ts";
import { waitFor } from "./harness.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
/** A run dir as Synaps makes it: 0700, ours (in TMPDIR, or under `parent`). */
function runDir(parent = tmpdir()): string {
  mkdirSync(parent, { recursive: true });
  const d = mkdtempSync(join(parent, "synaps-dash-own-"));
  dirs.push(d);
  return d;
}
// The checkout's filesystem as well as TMPDIR (tmpfs here): ext4 gives a freed inode straight to
// the next file created, a socket included.
const DISK = join(import.meta.dir, "..", "..", ".test-disk");
const EXT4 = 0xef53;
const log = () => {};
const info = async (line: string) => JSON.stringify({ id: JSON.parse(line).id, result: "ours" });

/** A socket file nobody listens on, as a process that died leaves it. */
function deadSocket(p: string) {
  const t = p + ".mk";
  const s = Bun.listen({ unix: t, socket: { data() {} } });
  linkSync(t, p);
  s.stop(true); // Bun unlinks the name it bound; `p` stays, refusing connections
}
/** The first line a connection to `p` gets after sending one request (or the error code). */
async function ask(p: string): Promise<string> {
  let got = "";
  let done!: () => void;
  const finished = new Promise<void>((r) => (done = r));
  try {
    const s = await Bun.connect({ unix: p, socket: {
      data(_s, c) { got += Buffer.from(c).toString(); if (got.includes("\n")) done(); },
      close() { done(); }, error() { done(); },
    } });
    s.write('{"id":1,"method":"info"}\n');
    await Promise.race([finished, Bun.sleep(5_000)]);
    s.end();
  } catch (e: any) { return e?.code ?? String(e); }
  return got.split("\n")[0];
}
/** A listener that knows nothing of owners (another program, an old build) at `p`. */
const stranger = (p: string) => Bun.listen({ unix: p, socket: { data(s) { s.write("stranger\n"); } } });

/** Hold claim()'s liveness probe across its async boundary: the connection attempt runs and its
 *  result is in, but claim() only gets it when the test says so. */
function holdProbe() {
  const real = Bun.connect;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const s = { calls: 0, settled: false };
  (Bun as any).connect = async (opts: any) => {
    if (++s.calls > 1) return real(opts);
    let res: any, err: any;
    try { res = await real(opts); } catch (e) { err = e; }
    s.settled = true;
    await gate;
    if (err) throw err;
    return res;
  };
  return { s, release: () => release(), restore: () => { (Bun as any).connect = real; } };
}

test("the stale check across its async boundary: a regular file, a dangling symlink or a live listener put there meanwhile survives, and is not claimed", async () => {
  const replacements: [string, (p: string) => (() => void) | void, (p: string) => Promise<void>][] = [
    ["a regular file", (p) => writeFileSync(p, "keep me"), async (p) => expect(readFileSync(p, "utf8")).toBe("keep me")],
    ["a dangling symlink", (p) => symlinkSync(p + ".nowhere", p), async (p) => expect(readlinkSync(p)).toBe(p + ".nowhere")],
    ["a live listener", (p) => { const l = stranger(p); return () => l.stop(true); }, async (p) => expect(await ask(p)).toBe("stranger")],
  ];
  // On ext4 the scenario is real: unlink a dead socket, bind a listener at its path, and the
  // listener has the dead one's inode. A (dev, ino) taken before the probe proves nothing then.
  // (Usually at once; a file created meanwhile by anything else can take the inode first, so try.)
  const d0 = runDir(DISK);
  if (statfsSync(d0).type === EXT4) {
    let reused = false;
    for (let i = 0; i < 25 && !reused; i++) {
      const p = join(d0, `x${i}.sock`);
      deadSocket(p);
      const before = lstatSync(p).ino;
      unlinkSync(p);
      const l = stranger(p);
      reused = lstatSync(p).ino === before;
      l.stop(true);
    }
    expect(reused).toBe(true);
  }
  for (const [parent, what, put, intact] of replacements.flatMap((r) => [tmpdir(), DISK].map((parent) => [parent, ...r] as const))) {
    const p = join(runDir(parent), "synaps-telemetry.sock");
    deadSocket(p);
    const h = holdProbe();
    let undo: (() => void) | void;
    try {
      const claiming = claim(p).then((o: Owner | void) => { (o as Owner | undefined)?.release?.(); return "claimed"; }, (e) => e);
      await waitFor("the probe's result", () => h.s.settled);
      // while the probe is out the socket has a second name, the pin: its inode can't be freed,
      // so nothing put at the path meanwhile can have its number, on any filesystem
      expect(lstatSync(p).nlink).toBe(2);
      unlinkSync(p);
      undo = put(p);
      h.release();
      const r = await claiming;
      expect([parent, what, r instanceof PathTaken]).toEqual([parent, what, true]);
      await intact(p);
      expect(readdirSync(dirname(p)).filter((n) => n.includes(".pin."))).toEqual([]); // the pin is gone
    } finally {
      h.restore();
      undo?.();
    }
  }
});

test("two claims of one path at once: one owner; the other is refused until it lets go, a stale socket or not", async () => {
  for (const stale of [false, true]) {
    const p = join(runDir(), "synaps-telemetry.sock");
    if (stale) deadSocket(p);
    const r = await Promise.allSettled([claim(p), claim(p)]);
    const won = r.filter((x) => x.status === "fulfilled") as PromiseFulfilledResult<Owner>[];
    const lost = r.filter((x) => x.status === "rejected") as PromiseRejectedResult[];
    expect([stale, won.length, lost.length]).toEqual([stale, 1, 1]);
    expect(lost[0].reason).toBeInstanceOf(PathTaken);
    expect(String(lost[0].reason.message)).toContain("already served");
    await expect(claim(p)).rejects.toBeInstanceOf(PathTaken);
    won[0].value.release();
    (await claim(p)).release();
  }
});

test("a dangling symlink or a regular file at the path is refused and left alone; a stale socket is replaced; two profiles each get their own", async () => {
  const d = runDir();
  const link = join(d, "synaps-telemetry.sock");
  symlinkSync(join(d, "nowhere"), link);
  await expect(claim(link)).rejects.toBeInstanceOf(PathTaken);
  expect(readlinkSync(link)).toBe(join(d, "nowhere"));
  const file = join(d, "synaps-telemetry-a.sock");
  writeFileSync(file, "keep me");
  await expect(claim(file)).rejects.toBeInstanceOf(PathTaken);
  expect(readFileSync(file, "utf8")).toBe("keep me");

  const p1 = join(d, "synaps-telemetry-one.sock"), p2 = join(d, "synaps-telemetry-two.sock");
  deadSocket(p1);
  const [o1, o2] = await Promise.all([claim(p1), claim(p2)]);
  const [s1, s2] = [serve(o1, info, log), serve(o2, info, log)];
  try {
    expect(readdirSync(d).filter((n) => n.includes(".pin."))).toEqual([]); // the stale socket's pin went with it
    for (const p of [p1, p2]) {
      expect(JSON.parse(await ask(p)).result).toBe("ours");
      expect((lstatSync(p).mode & 0o777).toString(8)).toBe("600");
    }
  } finally { s1.stop(); s2.stop(); }
  expect([existsSync(p1), existsSync(p2)]).toEqual([false, false]);
  for (const p of [p1, p2]) (await claim(p)).release(); // a stop lets go of the path's lock
});

test("a server's stop removes only its own socket: a listener that took the path since stays reachable", async () => {
  const p = join(runDir(), "synaps-telemetry.sock");
  const a = serve(await claim(p), info, log);
  expect(JSON.parse(await ask(p)).result).toBe("ours");
  unlinkSync(p);
  const b = stranger(p);
  try {
    a.stop();
    expect(existsSync(p)).toBe(true);
    expect(await ask(p)).toBe("stranger");
  } finally { b.stop(true); }
});

test("the claimed stale socket is replaced only if it's still the one claimed", async () => {
  const p = join(runDir(), "synaps-telemetry.sock");
  deadSocket(p);
  const o = await claim(p);
  unlinkSync(p);
  writeFileSync(p, "keep me"); // after the claim, before the bind
  expect(() => serve(o, info, log)).toThrow(PathTaken);
  expect(readFileSync(p, "utf8")).toBe("keep me");
  // the failed bind gave up its ownership: the path can be claimed (and refused) again
  await expect(claim(p)).rejects.toThrow(/not a socket/);
});

test("ownership lasts the server's life and ends with its process: a second claim is refused while it serves, and succeeds after a crash", async () => {
  const p = join(runDir(), "synaps-telemetry.sock");
  const child = Bun.spawn(["bun", "-e", `
    const { claim, serve } = await import(${JSON.stringify(join(import.meta.dir, "../../socket.ts"))});
    serve(await claim(${JSON.stringify(p)}), async () => "{}", () => {});
    console.log("serving");
    await Bun.sleep(600_000);`], { stdout: "pipe", stderr: "inherit" });
  try {
    const out = child.stdout.getReader();
    expect(new TextDecoder().decode((await out.read()).value)).toContain("serving");
    await expect(claim(p)).rejects.toThrow(/another instance/); // its lock, not just its live socket
    child.kill(9); // no cleanup runs: the socket file stays, the kernel drops the lock
    await child.exited;
    expect(lstatSync(p).isSocket()).toBe(true);
    const s = serve(await claim(p), info, log);
    try { expect(JSON.parse(await ask(p)).result).toBe("ours"); } finally { s.stop(); }
  } finally { child.kill(9); }
});

test("under the lock, an earlier holder's leftovers (a temporary bind, a pin) are cleared; other names are not", async () => {
  const d = runDir();
  const p = join(d, "synaps-telemetry.sock");
  for (const n of [".synaps-telemetry.sock.4242.abc123", ".synaps-telemetry.sock.pin.4242.def456", ".synaps-telemetry-x.sock.4242.abc123"]) deadSocket(join(d, n));
  writeFileSync(join(d, ".synaps-telemetry.sock.4243.notasocket"), "keep");
  const s = serve(await claim(p), info, log);
  try {
    expect(readdirSync(d).sort()).toEqual([".synaps-telemetry-x.sock.4242.abc123", ".synaps-telemetry.sock.4243.notasocket", "synaps-telemetry.sock", "synaps-telemetry.sock.lock"]);
  } finally { s.stop(); }
});

test("the run dir must be private: one that others can enter, or a symlink, is refused and nothing is created in it", async () => {
  const open = runDir();
  chmodSync(open, 0o755);
  await expect(claim(join(open, "synaps-telemetry.sock"))).rejects.toThrow(/private/);
  const real = runDir(), alias = join(runDir(), "run");
  symlinkSync(real, alias);
  await expect(claim(join(alias, "synaps-telemetry.sock"))).rejects.toThrow(/private/);
  for (const d of [open, real]) expect(require("node:fs").readdirSync(d)).toEqual([]);
  // nor is a symlink at the lock's path followed
  const d = runDir(), p = join(d, "synaps-telemetry.sock");
  symlinkSync(join(d, "elsewhere"), p + ".lock");
  await expect(claim(p)).rejects.toThrow();
  expect(existsSync(join(d, "elsewhere"))).toBe(false);
});
