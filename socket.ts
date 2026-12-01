// The Unix socket the protocol rides on (protocol.ts; spec in README.md, "The socket"): one per
// daemon, `<run_dir>/synaps-telemetry[-<profile>].sock`, mode 0600.
//
// Conn is one connection, transport-free so the tests drive it with a fake socket: bytes in,
// lines split at the byte level (a 0x0A never occurs inside a UTF-8 sequence, so a character
// split across reads is never cut), each line answered in order, and the answer written through
// a socket that may take only part of it until the next drain.
//
// What a connection holds (LIMITS, in info.limits): one reply waiting for the client (at most
// max_response_bytes; the next request is only worked on once it is out), and what it has read
// but not answered: the request being answered, requests split off and waiting their turn,
// complete lines not yet split off, and an unfinished line. pending() counts all of it. Once
// that is pause_requests request lines or pause_bytes bytes, reading stops (the kernel's buffers
// fill and the client's writes wait) until it drains. One read can still bring in many more
// lines (they're counted, and answered in turn), but what's held never passes max_pending_bytes:
// of a read that would take it past, the whole lines that fit are kept (and answered in turn),
// the rest is refused: `overloaded` after them (`too_large` if its first line is over the
// request limit), then the end. A connection holding work that makes no progress for stall_ms
// is closed: a request line left unfinished (while we read), a reply the client takes none of,
// a request its method doesn't answer. An idle connection, holding nothing, is kept as long as
// the client likes.
// A server holds at most max_connections; one more is answered `overloaded` and closed.

import { lstatSync, unlinkSync, linkSync, renameSync, openSync, closeSync, readdirSync, constants } from "node:fs";
import { basename, dirname, join } from "node:path";
import { libcFlock, LOCK_EX, LOCK_NB } from "./flock.ts";
import { errorLine, MAX_REQUEST_BYTES } from "./protocol.ts";

/** The part of a socket a connection writes to. `write` returns how many bytes it took;
 *  pause/resume stop and restart reading (a transport without them is bounded all the same). */
export type Sink = { write(b: Uint8Array): number; end(): void; pause?(): void; resume?(): void };

export type Limits = {
  /** one request line, without its newline */
  maxRequest: number;
  /** stop reading at this many request lines read and not answered (and split off no more) */
  pauseRequests: number;
  /** stop reading at this many bytes read and not answered */
  pauseBytes: number;
  /** at most this many bytes read and not answered: a read past it is refused (`overloaded`) */
  maxPendingBytes: number;
  /** a connection holding work that makes no progress for this long is closed */
  stallMs: number;
};
export type ServeLimits = Limits & { maxConnections: number; sweepMs: number };

export const LIMITS: ServeLimits = {
  maxRequest: MAX_REQUEST_BYTES,
  pauseRequests: 16,
  pauseBytes: 256 * 1024,
  maxPendingBytes: 1024 * 1024,
  stallMs: 30_000,
  maxConnections: 16,
  sweepMs: 1_000,
};

const NL = 0x0a;
const utf8 = new TextDecoder("utf-8", { fatal: true });
type Refusal = "too_large" | "overloaded";

export class Conn {
  private lim: Limits;
  /** Bytes read and not yet split off into `queue` (an unfinished line, or lines past its room). */
  private inBuf = Buffer.alloc(0);
  /** The complete lines in `inBuf`. */
  private unsplit = 0;
  private queue: (Buffer | Refusal)[] = [];
  private queuedBytes = 0;
  /** The request being answered: its bytes, with its newline (0: none). */
  private activeBytes = 0;
  private out = Buffer.alloc(0);
  private busy = false;
  /** No more input is read: a refusal is queued (or the peer is gone). */
  private stopped = false;
  /** A read went past max_pending_bytes: no more input is read, and this refusal is queued once
   *  the whole lines kept are all split off. */
  private due: Refusal | null = null;
  /** End the connection once `out` is written. */
  private ending = false;
  /** The peer is gone, or we closed it: nothing more is written or held. */
  private closed = false;
  private paused = false;
  /** When the unfinished line at the end of `inBuf` began (its clock restarts when reading does). */
  private partialSince: number | null = null;
  /** A reply waiting: when the client last took any of it. */
  private outSince: number | null = null;
  /** A request being answered: since when. */
  private handlingSince: number | null = null;

  /** `limits` as a number is the request-line limit alone (the rest default). */
  constructor(private sink: Sink, private handle: (line: string) => Promise<string>, limits: number | Partial<Limits> = {}, private now: () => number = Date.now) {
    this.lim = { ...LIMITS, ...(typeof limits === "number" ? { maxRequest: limits } : limits) };
  }

  /** What was read and not answered: request lines (the one being answered, those split off, the
   *  complete lines not yet split; a blank line until it's skipped) and their bytes, with any
   *  unfinished line's. A request is answered once its reply is handed to the socket. */
  pending(): { requests: number; bytes: number } {
    const b = this.backlog();
    return { requests: b.active + b.queued + b.unsplit, bytes: b.bytes };
  }

  /** pending(), part by part: the request being answered (0 or 1), the requests split off and
   *  waiting (at most pauseRequests), the complete lines not yet split, and all their bytes. */
  backlog(): { active: number; queued: number; unsplit: number; bytes: number } {
    const queued = this.queue.filter((q) => typeof q !== "string").length;
    return { active: this.activeBytes ? 1 : 0, queued, unsplit: this.unsplit, bytes: this.activeBytes + this.queuedBytes + this.inBuf.length };
  }

  data(chunk: Uint8Array) {
    if (this.stopped || this.due) return;
    const t = this.now();
    const c = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.inBuf = this.inBuf.length ? Buffer.concat([this.inBuf, c]) : Buffer.from(c);
    for (let i = c.indexOf(NL); i >= 0; i = c.indexOf(NL, i + 1)) this.unsplit++;
    // an unfinished line's clock starts at its first byte; a newline in this read ended the one before
    if (!this.inBuf.length || this.inBuf[this.inBuf.length - 1] === NL) this.partialSince = null;
    else if (this.partialSince === null || c.includes(NL)) this.partialSince = t;
    if (this.pending().bytes > this.lim.maxPendingBytes) return this.overflow();
    this.fill();
    if (this.stopped) return;
    this.throttle();
    void this.pump();
  }

  /** A read took the backlog past max_pending_bytes: nothing more is read. Of what isn't split
   *  off, the whole lines that fit are kept, in order, and split off and answered in turn as the
   *  queue has room; once they all are, the refusal, then the end: `overloaded`, or `too_large`
   *  if the first line not kept is over the request limit (as it would be without the cap). A
   *  line over the limit among those kept is refused at its turn (too_large). What's held never
   *  passes the cap. */
  private overflow() {
    const room = this.lim.maxPendingBytes - this.activeBytes - this.queuedBytes;
    let cut = 0, lines = 0;
    for (let nl = this.inBuf.indexOf(NL); nl >= 0 && nl < room; nl = this.inBuf.indexOf(NL, nl + 1)) { cut = nl + 1; lines++; }
    const next = this.inBuf.indexOf(NL, cut);
    this.due = (next < 0 ? this.inBuf.length : next) - cut > this.lim.maxRequest ? "too_large" : "overloaded";
    this.inBuf = Buffer.from(this.inBuf.subarray(0, cut));
    this.unsplit = lines;
    this.partialSince = null; // the line not kept, if unfinished, is refused: no clock
    // Reading doesn't start again meanwhile: while kept lines remain, the queue is full
    // (pause_requests), and the refusal is queued as the last one is split off.
    this.fill();
    void this.pump();
  }

  /** The socket has room again. */
  drain() {
    this.flush();
    void this.pump();
  }

  /** The peer is gone: nothing more is read, written or kept. */
  close() {
    this.closed = this.stopped = true;
    this.ending = false;
    this.queue = [];
    this.queuedBytes = this.activeBytes = this.unsplit = 0;
    this.inBuf = Buffer.alloc(0);
    this.out = Buffer.alloc(0);
    this.partialSince = this.outSince = null;
  }

  /** Why this connection should be closed now, or null: work held with no progress for stallMs.
   *  An idle connection is never stalled. */
  stalled(now = this.now()): string | null {
    if (this.closed) return null;
    const s = Math.round(this.lim.stallMs / 1000);
    const over = (since: number | null) => since !== null && now - since >= this.lim.stallMs;
    if (!this.paused && over(this.partialSince)) return `a request line left unfinished for ${s}s`;
    if (over(this.outSince)) return `a reply not taken by the client for ${s}s`;
    if (over(this.handlingSince)) return `a request not answered after ${s}s`;
    return null;
  }

  /** Split complete lines off `inBuf` while the queue has room. A line over the limit, whole or
   *  still unfinished, is refused once the lines before it are queued; past the cap, the refusal
   *  due is queued once every line kept is. */
  private fill() {
    while (!this.stopped && this.queue.length < this.lim.pauseRequests) {
      const nl = this.inBuf.indexOf(NL);
      if ((nl < 0 ? this.inBuf.length : nl) > this.lim.maxRequest) return this.refuse("too_large");
      if (nl < 0) {
        if (this.due) this.refuse(this.due);
        return;
      }
      this.queue.push(Buffer.from(this.inBuf.subarray(0, nl))); // a copy: the read buffer isn't kept for it
      this.queuedBytes += nl + 1;
      this.unsplit--;
      this.inBuf = this.inBuf.subarray(nl + 1);
    }
  }

  /** Stop reading while the backlog is at its budget; read again once it isn't. */
  private throttle() {
    if (this.stopped) return;
    const p = this.pending();
    const full = p.requests >= this.lim.pauseRequests || p.bytes >= this.lim.pauseBytes;
    if (full && !this.paused) {
      this.paused = true;
      this.sink.pause?.();
    } else if (!full && this.paused) {
      this.paused = false;
      if (this.partialSince !== null) this.partialSince = this.now(); // the client couldn't send it meanwhile
      this.sink.resume?.();
    }
  }

  /** Refuse what follows: the requests already queued are still answered, then the refusal
   *  (id null: its line was never parsed), then the end. Nothing more is read. */
  private refuse(why: Refusal) {
    this.stopped = true;
    this.inBuf = Buffer.alloc(0);
    this.unsplit = 0;
    this.partialSince = null;
    this.queue.push(why);
    void this.pump();
  }

  private async pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      // one request at a time, and none while an earlier reply still waits for room
      while (!this.closed && this.queue.length && !this.out.length) {
        const raw = this.queue.shift()!;
        if (typeof raw === "string") {
          this.queue = [];
          this.queuedBytes = 0;
          this.ending = true;
          this.send(raw === "too_large"
            ? errorLine(null, "too_large", `a request line is at most ${this.lim.maxRequest} bytes`)
            : errorLine(null, "overloaded", `more than ${this.lim.maxPendingBytes} bytes of requests not yet answered: read the replies before sending more`));
          return;
        }
        this.queuedBytes -= raw.length + 1;
        this.activeBytes = raw.length + 1;
        this.fill();
        let reply: string | null = null;
        try {
          let text: string | null = null;
          try { text = utf8.decode(raw); } catch { reply = errorLine(null, "bad_request", "not UTF-8"); }
          if (text !== null) {
            if (text.endsWith("\r")) text = text.slice(0, -1);
            if (text.trim()) {
              this.handlingSince = this.now();
              reply = await this.handle(text);
            }
          }
        } finally {
          this.handlingSince = null;
          this.activeBytes = 0;
        }
        if (reply !== null) this.send(reply);
        this.throttle();
      }
    } finally {
      this.busy = false;
    }
  }

  private send(line: string) {
    if (this.closed) return; // the peer went while it was being answered
    const b = Buffer.from(line + "\n", "utf8");
    if (!this.out.length) this.outSince = this.now();
    this.out = this.out.length ? Buffer.concat([this.out, b]) : b;
    this.flush();
  }

  private flush() {
    while (this.out.length) {
      const n = this.sink.write(this.out);
      if (!(n > 0)) return; // the rest goes on the next drain
      this.out = this.out.subarray(n);
      this.outSince = this.now(); // progress
    }
    this.outSince = null;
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
 *  socket the claim found at the path, pinned (see claim): serve() may replace that one and no
 *  other. */
export type Owner = { path: string; stale: { dev: number; ino: number; pin: string } | null; release(): void };

const lstatOrNull = (p: string) => {
  try { return lstatSync(p); } catch (e: any) { if (e?.code === "ENOENT") return null; throw e; }
};
const same = (a: { dev: number; ino: number }, b: { dev: number; ino: number }) => a.dev === b.dev && a.ino === b.ino;
const nonce = () => `${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
/** The private names a holder of the lock gives sockets beside `base`: the temporary bind
 *  (`.<base>.<pid>.<nonce>`) and the pin (`.<base>.pin.<pid>.<nonce>`). */
const scratch = (base: string) => new RegExp(`^\\.${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.(pin\\.)?\\d+\\.[a-z0-9]+$`);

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
 *  a socket someone answers on, or anything that isn't a socket, is left alone.
 *
 *  "That very socket": the probe takes time, and a dead socket's inode, once unlinked, is free
 *  for the next file the filesystem creates (ext4 hands it straight back), so the same (dev,
 *  ino) afterwards proves nothing by itself. So before probing, the claim pins the socket with a
 *  second, private name (a hard link): while the pin exists the inode can't be freed, and the
 *  path naming the pinned inode after the probe is the same socket. serve() drops the pin. */
export async function claim(path: string): Promise<Owner> {
  const dir = dirname(path), base = basename(path);
  checkPrivate(dir);
  const flock = libcFlock();
  if (!flock) throw new PathTaken(`cannot lock ${path}.lock (no flock on this system): not serving`);
  const fd = openSync(path + ".lock", constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_CLOEXEC, 0o600);
  if (flock(fd, LOCK_EX | LOCK_NB) !== 0) {
    closeSync(fd);
    throw new PathTaken(`${path} is already served by another instance (it holds ${path}.lock): not serving`);
  }
  let held = true, pin: string | null = null;
  const unpin = () => { if (pin) { try { unlinkSync(pin); } catch {} pin = null; } };
  const release = () => { unpin(); if (held) { held = false; try { closeSync(fd); } catch {} } }; // closing drops the lock
  try {
    // only a holder of the lock names sockets this way: any there now is a dead holder's leftover
    for (const n of readdirSync(dir)) if (scratch(base).test(n)) try { if (lstatSync(join(dir, n)).isSocket()) unlinkSync(join(dir, n)); } catch {}
    for (let look = 0; look < 5; look++) {
      unpin();
      const st = lstatOrNull(path);
      if (!st) return { path, stale: null, release };
      if (!st.isSocket()) throw new PathTaken(`${path} exists and is not a socket: left alone, not serving`);
      const name = join(dir, `.${base}.pin.${nonce()}`);
      try { linkSync(path, name); } catch (e: any) { if (e?.code === "ENOENT") continue; throw e; }
      pin = name;
      const pinned = lstatSync(pin);
      if (!same(pinned, st)) continue; // replaced between the look and the pin: look again
      if ((await probe(path)) === "live") throw new PathTaken(`${path} is already served by another live process: not serving`);
      // the probe answered for the socket it reached: is the pinned one still what the path names?
      const now = lstatOrNull(path);
      if (now && same(now, pinned)) return { path, stale: { dev: pinned.dev, ino: pinned.ino, pin }, release };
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
export function serve(owner: Owner, handle: (line: string) => Promise<string>, log: (...a: unknown[]) => void, limits: Partial<ServeLimits> = {}): Served {
  const { path } = owner;
  const lim: ServeLimits = { ...LIMITS, ...limits };
  type Sock = Parameters<NonNullable<Parameters<typeof Bun.listen<Conn | null>>[0]["socket"]["open"]>>[0];
  const conns = new Set<Sock>();
  const tmp = join(dirname(path), `.${basename(path)}.${nonce()}`);
  const old = process.umask(0o177);
  let server: ReturnType<typeof Bun.listen<Conn | null>>;
  try {
    server = Bun.listen<Conn | null>({
      unix: tmp,
      socket: {
        open(s) {
          if (conns.size >= lim.maxConnections) {
            s.data = null;
            s.write(errorLine(null, "overloaded", `this socket serves at most ${lim.maxConnections} connections at once`) + "\n");
            s.end();
            return;
          }
          conns.add(s);
          s.data = new Conn({ write: (b) => s.write(b), end: () => s.end(), pause: () => s.pause(), resume: () => s.resume() }, handle, lim);
        },
        data(s, chunk) { s.data?.data(chunk); },
        drain(s) { s.data?.drain(); },
        close(s) { conns.delete(s); s.data?.close(); },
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
    } else if (owner.stale && same(cur, owner.stale)) { // still the pinned dead socket
      renameSync(tmp, path);
      try { unlinkSync(owner.stale.pin); } catch {}
    } else {
      throw new PathTaken(`${path} changed after it was claimed: left alone, not serving`);
    }
  } catch (e) {
    server.stop(true);
    try { unlinkSync(tmp); } catch {}
    owner.release();
    throw e;
  }
  // close the connections whose work has stalled (Conn.stalled); idle ones stay
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const s of conns) {
      const why = s.data?.stalled(now);
      if (!why) continue;
      log(`closing a connection: ${why}`);
      conns.delete(s);
      s.data?.close();
      s.terminate();
    }
  }, lim.sweepMs);
  sweep.unref?.();
  let stopped = false;
  return {
    path,
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(sweep);
      const cur = lstatOrNull(path);
      if (cur && same(cur, ours)) try { unlinkSync(path); } catch {}
      server.stop(true);
      owner.release();
    },
  };
}
