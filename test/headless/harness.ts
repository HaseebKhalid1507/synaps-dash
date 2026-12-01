// Test harness for the headless extension: a fake daemon in a throwaway home (fake-daemon.ts),
// the extension it spawns (the real main.ts), and a client for its socket. Everything lives
// under one mkdtemp dir: HOME, XDG_DATA_HOME, XDG_RUNTIME_DIR, the Synaps base dir and its run
// dir, so no test ever reads or writes a real store, config or socket.
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, readdirSync, readlinkSync, cpSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { FIXTURES } from "../telemetry/helpers.ts";

export const MAIN = resolve(import.meta.dir, "../../main.ts");
const FAKE = resolve(import.meta.dir, "fake-daemon.ts");

export async function waitFor<T>(what: string, f: () => T | Promise<T>, ms = 20_000, every = 50): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await Bun.sleep(every);
  }
}

export type Home = { dir: string; home: string; base: string; run: string; data: string; bella: string; jade: string; db: string; done(): void };

/** A throwaway home: the Synaps base dir (`base`), its run dir, XDG dirs, and a copy of the
 *  telemetry fixture roots (`bella`, `jade`). */
export function home(): Home {
  const dir = mkdtempSync(join(tmpdir(), "synaps-dash-headless-"));
  const h = { dir, home: join(dir, "home"), base: join(dir, "base"), run: join(dir, "base", "run"), data: join(dir, "data"), bella: join(dir, "src", "bella"), jade: join(dir, "src", "jade"), db: join(dir, "data", "t.db") };
  for (const d of [h.home, h.base, h.run, h.data, join(dir, "xdg")]) mkdirSync(d, { recursive: true, mode: 0o700 });
  cpSync(FIXTURES, join(dir, "src"), { recursive: true });
  return { ...h, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Plugin config for a store over the fixture roots only (never this machine's own logs). */
export const fixtureConfig = (h: Home, extra: Record<string, string> = {}) => ({
  telemetry_db: h.db, telemetry_host: "bella", telemetry_sources: `bella=${h.bella},jade=${h.jade}`, ...extra,
});

export type Ext = { h: Home; profile: string | null; sock: string; daemonPid: number; childPid: number; out: string[]; stop(): Promise<void>; log(): string };

export const sockPath = (h: Home, profile: string | null = null) => join(h.run, profile ? `synaps-telemetry-${profile}.sock` : "synaps-telemetry.sock");

/** Spawn a fake daemon that spawns the extension. Does not wait for the socket (see `ready`). */
export async function spawnExtension(h: Home, opts: { profile?: string | null; config?: Record<string, string>; registerAfterMs?: number } = {}): Promise<Ext> {
  const profile = opts.profile ?? null;
  const env = { ...process.env, HOME: h.home, XDG_DATA_HOME: h.data, XDG_RUNTIME_DIR: join(h.dir, "xdg"), SYNAPS_BASE_DIR: h.base, SYNAPS_RUNTIME_DIR: h.run };
  delete (env as any).SYNAPS_DASH_DAEMON_SOCKET;
  const args = JSON.stringify({ run: h.run, profile, config: opts.config ?? {}, main: MAIN, register_after_ms: opts.registerAfterMs ?? 0 });
  // `--idle-exit 600` as a real daemon's argv may carry it (config.get reads it from /proc)
  const p = Bun.spawn(["bun", FAKE, "daemon", args, "--idle-exit", "600"], { stdin: "pipe", stdout: "pipe", stderr: "inherit", cwd: h.home, env });
  const out: string[] = [];
  const reader = (async () => {
    let rest = "";
    for await (const c of p.stdout as any) {
      rest += Buffer.from(c).toString();
      let nl: number;
      while ((nl = rest.indexOf("\n")) >= 0) { out.push(rest.slice(0, nl)); rest = rest.slice(nl + 1); }
    }
  })();
  const child = await waitFor("the fake daemon to spawn the extension", () => out.find((l) => l.startsWith("CHILD ")));
  const childPid = Number(child.slice(6));
  return {
    h, profile, sock: sockPath(h, profile), daemonPid: p.pid, childPid, out,
    async stop() {
      try { p.stdin.end(); } catch {}
      const t = setTimeout(() => p.kill(9), 10_000);
      await p.exited;
      await reader; // every line the fake daemon printed, `EXIT <code>` included
      clearTimeout(t);
    },
    log() {
      try { return readFileSync(join(h.dir, "base", `extension-${p.pid}.log`), "utf8"); } catch { return ""; }
    },
  };
}

/** …and wait until its socket answers. */
export async function startExtension(h: Home, opts: { profile?: string | null; config?: Record<string, string>; registerAfterMs?: number } = {}): Promise<Ext> {
  const e = await spawnExtension(h, opts);
  try {
    await waitFor(`the extension's socket at ${e.sock}`, () => existsSync(e.sock));
    await waitFor("the socket to answer info", async () => {
      try { return (await call(e.sock, [{ id: 0, method: "info" }]))[0]?.result; } catch { return null; }
    });
  } catch (err) {
    await e.stop();
    throw new Error(`${(err as Error).message}\n--- extension log ---\n${e.log()}`);
  }
  return e;
}

/** Write `bytes` (in the given pieces, with a pause between them) and read until `lines` reply
 *  lines have arrived or the server closes. Returns the raw reply lines and whether it closed. */
export async function exchange(sock: string, pieces: (string | Uint8Array)[], lines: number, ms = 20_000): Promise<{ lines: string[]; closed: boolean }> {
  const got: string[] = [];
  let rest = Buffer.alloc(0);
  let closed = false;
  let wake: (() => void) | null = null;
  const s = await Bun.connect({
    unix: sock,
    socket: {
      data(_s, chunk) {
        rest = Buffer.concat([rest, Buffer.from(chunk)]);
        let nl: number;
        while ((nl = rest.indexOf(10)) >= 0) { got.push(rest.subarray(0, nl).toString("utf8")); rest = rest.subarray(nl + 1); }
        wake?.();
      },
      close() { closed = true; wake?.(); },
      error() { closed = true; wake?.(); },
    },
  });
  for (const [i, p] of pieces.entries()) {
    const b = typeof p === "string" ? Buffer.from(p, "utf8") : Buffer.from(p);
    let off = 0;
    while (off < b.length) {
      const n = s.write(b.subarray(off));
      if (n > 0) off += n; else await Bun.sleep(5);
    }
    if (i < pieces.length - 1) await Bun.sleep(30);
  }
  const end = Date.now() + ms;
  while (got.length < lines && !closed && Date.now() < end) {
    await new Promise<void>((r) => { wake = r; setTimeout(r, 50); });
  }
  if (lines > 0 && got.length < lines && !closed) throw new Error(`timed out: ${got.length} of ${lines} replies`);
  try { s.end(); } catch {}
  return { lines: got, closed };
}

/** One connection, `reqs` as one line each, their replies parsed. */
export async function call(sock: string, reqs: unknown[]): Promise<any[]> {
  const r = await exchange(sock, [reqs.map((q) => JSON.stringify(q) + "\n").join("")], reqs.length);
  return r.lines.map((l) => JSON.parse(l));
}

/** One request, its reply. */
export async function rpc(sock: string, method: string, params?: unknown, id: string | number = 1): Promise<any> {
  const req: any = { id, method };
  if (params !== undefined) req.params = params;
  return (await call(sock, [req]))[0];
}

/** TCP sockets `pid` is listening on (from /proc: its socket inodes in LISTEN state). */
export function tcpListeners(pid: number): string[] {
  const inodes = new Set<string>();
  for (const fd of readdirSync(`/proc/${pid}/fd`)) {
    try {
      const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`));
      if (m) inodes.add(m[1]);
    } catch {}
  }
  const out: string[] = [];
  for (const f of ["tcp", "tcp6"]) {
    let text = "";
    try { text = readFileSync(`/proc/${pid}/net/${f}`, "utf8"); } catch { continue; }
    for (const line of text.split("\n").slice(1)) {
      const c = line.trim().split(/\s+/);
      if (c.length > 9 && c[3] === "0A" && inodes.has(c[9])) out.push(`${f} ${c[1]}`);
    }
  }
  return out;
}

/** The fields that change between two reads of the same store (clock, ingest passes). */
export function stable(method: string, body: any): any {
  const b = structuredClone(body);
  if (method === "summary") delete b.generated_at;
  if (method === "health") { delete b.ingest.last_run; delete b.ingest.last_run_ms; }
  return b;
}
