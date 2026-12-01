// The Unix socket the protocol rides on (protocol.ts; spec in README.md, "The socket"): one per
// daemon, `<run_dir>/synaps-telemetry[-<profile>].sock`, mode 0600.
//
// Conn is one connection, transport-free so the tests drive it with a fake socket: bytes in,
// lines split at the byte level (a 0x0A never occurs inside a UTF-8 sequence, so a character
// split across reads is never cut), each line answered in order, and the answer written through
// a socket that may take only part of it until the next drain.

import { lstatSync, unlinkSync, linkSync, renameSync, openSync, closeSync, constants } from "node:fs";
import { basename, dirname, join } from "node:path";
import { libcFlock, LOCK_EX, LOCK_NB } from "./flock.ts";
import { errorLine, MAX_REQUEST_BYTES } from "./protocol.ts";

/** The part of a socket a connection writes to. `write` returns how many bytes it took. */
export type Sink = { write(b: Uint8Array): number; end(): void };

const NL = 0x0a;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export class Conn {
  private inBuf = Buffer.alloc(0);
  private queue: (Buffer | "too_large")[] = [];
  private out = Buffer.alloc(0);
  private busy = false;
  /** No more input is read: a line passed the limit (or the peer closed). */
  private stopped = false;
  /** End the connection once `out` is written. */
  private ending = false;

  constructor(private sink: Sink, private handle: (line: string) => Promise<string>, private maxRequest = MAX_REQUEST_BYTES) {}

  data(chunk: Uint8Array) {
    if (this.stopped) return;
    this.inBuf = this.inBuf.length ? Buffer.concat([this.inBuf, chunk]) : Buffer.from(chunk);
    let nl: number;
    while ((nl = this.inBuf.indexOf(NL)) >= 0) {
      const line = this.inBuf.subarray(0, nl);
      this.inBuf = this.inBuf.subarray(nl + 1);
      if (line.length > this.maxRequest) return this.overflow();
      this.queue.push(line);
    }
    if (this.inBuf.length > this.maxRequest) return this.overflow();
    void this.pump();
  }

  /** The socket has room again. */
  drain() {
    this.flush();
    void this.pump();
  }

  /** The peer is gone: nothing more is read or written. */
  close() {
    this.stopped = true;
    this.queue = [];
  }

  /** A line passed the limit: the requests before it are still answered, then `too_large`
   *  (with id null: the line was never parsed), then the end. Nothing after it is read. */
  private overflow() {
    this.stopped = true;
    this.inBuf = Buffer.alloc(0);
    this.queue.push("too_large");
    void this.pump();
  }

  private async pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      // one request at a time, and none while an earlier reply still waits for room
      while (this.queue.length && !this.out.length) {
        const raw = this.queue.shift()!;
        if (raw === "too_large") {
          this.queue = [];
          this.ending = true;
          this.send(errorLine(null, "too_large", `a request line is at most ${this.maxRequest} bytes`));
          return;
        }
        let text: string;
        try { text = utf8.decode(raw); } catch { this.send(errorLine(null, "bad_request", "not UTF-8")); continue; }
        if (text.endsWith("\r")) text = text.slice(0, -1);
        if (!text.trim()) continue;
        this.send(await this.handle(text));
      }
    } finally {
      this.busy = false;
    }
  }

  private send(line: string) {
    const b = Buffer.from(line + "\n", "utf8");
    this.out = this.out.length ? Buffer.concat([this.out, b]) : b;
    this.flush();
  }

  private flush() {
    while (this.out.length) {
      const n = this.sink.write(this.out);
      if (!(n > 0)) return; // the rest goes on the next drain
      this.out = this.out.subarray(n);
    }
    if (this.ending) {
      this.ending = false;
      this.sink.end();
    }
  }
}

/** Why the socket path can't be used: another instance owns it, a live server holds it, it isn't
 *  a socket, or the run dir isn't private. */
export class PathTaken extends Error {}

/** The right to serve at `path`: an exclusive flock on `<path>.lock`, held from the claim to the
 *  server's stop (or the process's end: the kernel drops the lock with it). `stale` is the dead
 *  socket the claim found at the path, by identity: serve() may replace that one and no other. */
export type Owner = { path: string; stale: { dev: number; ino: number } | null; release(): void };

const lstatOrNull = (p: string) => {
  try { return lstatSync(p); } catch (e: any) { if (e?.code === "ENOENT") return null; throw e; }
};
const same = (a: { dev: number; ino: number }, b: { dev: number; ino: number }) => a.dev === b.dev && a.ino === b.ino;

/** The run dir holds the socket's name: only a real directory of ours that nobody else can enter
 *  keeps that name ours (Synaps makes it 0700). */
function checkPrivate(dir: string) {
  const st = lstatOrNull(dir);
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (!st || !st.isDirectory() || (uid !== null && st.uid !== uid) || (st.mode & 0o077)) {
    throw new PathTaken(`${dir} is not a private directory of this user (a real directory, ours, mode 0700 as Synaps makes it): not serving`);
  }
}

/** Is anyone serving on the socket at `path`? A refused or vanished connection is "dead". */
async function probe(path: string): Promise<"live" | "dead"> {
  try {
    const s = await Bun.connect({ unix: path, socket: { data() {}, open() {} } });
    s.end();
    return "live";
  } catch (e: any) {
    if (e?.code === "ECONNREFUSED" || e?.code === "ENOENT") return "dead";
    throw e;
  }
}

/** Own `path`, or throw PathTaken. Under the lock: absent is free; a socket nobody answers on (a
 *  dead process's) is free to replace, if the path still names that very socket after the probe;
 *  a socket someone answers on, or anything that isn't a socket, is left alone. */
export async function claim(path: string): Promise<Owner> {
  checkPrivate(dirname(path));
  const flock = libcFlock();
  if (!flock) throw new PathTaken(`cannot lock ${path}.lock (no flock on this system): not serving`);
  const fd = openSync(path + ".lock", constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_CLOEXEC, 0o600);
  if (flock(fd, LOCK_EX | LOCK_NB) !== 0) {
    closeSync(fd);
    throw new PathTaken(`${path} is already served by another instance (it holds ${path}.lock): not serving`);
  }
  let held = true;
  const release = () => { if (held) { held = false; try { closeSync(fd); } catch {} } }; // closing drops the lock
  try {
    for (let look = 0; look < 5; look++) {
      const st = lstatOrNull(path);
      if (!st) return { path, stale: null, release };
      if (!st.isSocket()) throw new PathTaken(`${path} exists and is not a socket: left alone, not serving`);
      if ((await probe(path)) === "live") throw new PathTaken(`${path} is already served by another live process: not serving`);
      // the probe answered for the socket it reached, then: is that still what the path names?
      const now = lstatOrNull(path);
      if (now && now.isSocket() && same(now, st)) return { path, stale: { dev: st.dev, ino: st.ino }, release };
      // replaced (or removed) while we probed: look again at what is there now
    }
    throw new PathTaken(`${path} keeps changing: not serving`);
  } catch (e) {
    release();
    throw e;
  }
}

export type Served = { path: string; stop(): void };

/** Serve on the claimed path: bind a private temporary name (0600 from the start: the umask is
 *  narrowed around the bind), then put it in place, by link when the path is absent (never over
 *  anything) or by rename over the claimed dead socket, still the same one. Bun unlinks the name
 *  it bound when it stops: that is the temporary one, long gone, never `path`. stop() removes
 *  `path` only while it is still this socket, then lets go of the lock. */
export function serve(owner: Owner, handle: (line: string) => Promise<string>, log: (...a: unknown[]) => void): Served {
  const { path } = owner;
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${Math.random().toString(36).slice(2, 10)}`);
  const old = process.umask(0o177);
  let server: ReturnType<typeof Bun.listen<Conn>>;
  try {
    server = Bun.listen<Conn>({
      unix: tmp,
      socket: {
        open(s) { s.data = new Conn({ write: (b) => s.write(b), end: () => s.end() }, handle); },
        data(s, chunk) { s.data.data(chunk); },
        drain(s) { s.data.drain(); },
        close(s) { s.data?.close(); },
        error(_s, e) { log(`socket connection error: ${e}`); },
      },
    });
  } catch (e) {
    owner.release();
    throw e;
  } finally {
    process.umask(old);
  }
  let ours: { dev: number; ino: number };
  try {
    const t = lstatSync(tmp);
    ours = { dev: t.dev, ino: t.ino };
    const cur = lstatOrNull(path);
    if (!cur) {
      try { linkSync(tmp, path); } catch (e: any) {
        if (e?.code === "EEXIST") throw new PathTaken(`${path} appeared after it was claimed: not serving`);
        throw e;
      }
      unlinkSync(tmp);
    } else if (owner.stale && cur.isSocket() && same(cur, owner.stale)) {
      renameSync(tmp, path);
    } else {
      throw new PathTaken(`${path} changed after it was claimed: left alone, not serving`);
    }
  } catch (e) {
    server.stop(true);
    try { unlinkSync(tmp); } catch {}
    owner.release();
    throw e;
  }
  let stopped = false;
  return {
    path,
    stop() {
      if (stopped) return;
      stopped = true;
      const cur = lstatOrNull(path);
      if (cur && same(cur, ours)) try { unlinkSync(path); } catch {}
      server.stop(true);
      owner.release();
    },
  };
}
