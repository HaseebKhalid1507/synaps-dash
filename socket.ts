// The Unix socket the protocol rides on (protocol.ts; spec in README.md, "The socket"): one per
// daemon, `<run_dir>/synaps-telemetry[-<profile>].sock`, mode 0600.
//
// Conn is one connection, transport-free so the tests drive it with a fake socket: bytes in,
// lines split at the byte level (a 0x0A never occurs inside a UTF-8 sequence, so a character
// split across reads is never cut), each line answered in order, and the answer written through
// a socket that may take only part of it until the next drain.

import { lstatSync, unlinkSync } from "node:fs";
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

/** Why the socket path can't be used: a live server holds it, or it isn't a socket. */
export class PathTaken extends Error {}

/** Make `path` free to bind: absent is free; a socket nobody answers on (left by a process that
 *  died) is removed; a socket someone answers on, or anything that isn't a socket, is left alone
 *  and refused with PathTaken. */
export async function claim(path: string): Promise<void> {
  let st;
  try { st = lstatSync(path); } catch (e: any) { if (e?.code === "ENOENT") return; throw e; }
  if (!st.isSocket()) throw new PathTaken(`${path} exists and is not a socket: left alone, not serving`);
  try {
    const s = await Bun.connect({ unix: path, socket: { data() {}, open() {} } });
    s.end();
  } catch (e: any) {
    if (e?.code === "ECONNREFUSED") { unlinkSync(path); return; }
    if (e?.code === "ENOENT") return; // gone in the meantime
    throw e;
  }
  throw new PathTaken(`${path} is already served by another live process: not serving`);
}

export type Served = { path: string; stop(): void };

/** Bind `path` (after claim()), created 0600 (the umask is narrowed around the bind, so the
 *  socket never exists with a wider mode), and answer each connection's lines with `handle`.
 *  stop() closes the listener; Bun removes the socket file with it. */
export function serve(path: string, handle: (line: string) => Promise<string>, log: (...a: unknown[]) => void): Served {
  const old = process.umask(0o177);
  let server: ReturnType<typeof Bun.listen<Conn>>;
  try {
    server = Bun.listen<Conn>({
      unix: path,
      socket: {
        open(s) { s.data = new Conn({ write: (b) => s.write(b), end: () => s.end() }, handle); },
        data(s, chunk) { s.data.data(chunk); },
        drain(s) { s.data.drain(); },
        close(s) { s.data?.close(); },
        error(_s, e) { log(`socket connection error: ${e}`); },
      },
    });
  } finally {
    process.umask(old);
  }
  return { path, stop: () => server.stop(true) };
}
