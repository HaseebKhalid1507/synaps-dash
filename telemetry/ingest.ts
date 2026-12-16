// Ingest: read-only tail of every source into the store. Never writes, moves,
// truncates or locks a source file: open(O_RDONLY|O_NOFOLLOW|O_NONBLOCK), read,
// close.
//
// Streamed sources (api-log, request-trace, synaps.log.*) keep a byte offset per
// (logical source, inode). Synaps rotates by rename (X → X.1, fresh X), so the
// old inode shows up as X.1: we finish it from its saved offset, then start the
// new X at 0. Only complete lines are consumed. No file is held open between
// passes: each is opened, read and closed within its pass.
//
// An inode is not a generation: ext4 gives a freed inode straight to the next
// file created, so after a rotation the fresh X can sit on the inode of the
// generation just dropped, with the same first bytes, the same size, even the
// same last records (no sample of a file tells two generations apart). So a
// saved offset is used only when it is proved to be this file's, by the first
// of these that applies:
//  - its birth time (statx btime; ext4, btrfs, xfs, tmpfs have one): the state
//    keeps the file's device and birth time, and the same inode on the same
//    device born at the same instant is the same file. A reused inode is born
//    when it is reused: after the pass that saw the old file, so later than the
//    old birth by more than the clock's granularity once that birth is older
//    than the settle time (2 s) when the state is saved. A younger one isn't kept.
//    Born at another instant on the same device: another file.
//  - its status unchanged since the last pass (device, size, mtime, ctime, a
//    ctime older than the settle time when saved): nothing was written to it.
//  - its content: `prefix` is the SHA-256 of every byte the offset covers,
//    [0, offset), and the file's first `offset` bytes must hash to it. A
//    generation that differs anywhere in them doesn't (short of a collision).
//    This is the fallback where there's no birth time: it reads the offset's
//    bytes again, only for files changed since the last pass. A file continued
//    by its birth or status keeps no prefix once it grows (the hash can't be
//    continued without reading those bytes): it has no need of one.
// Otherwise the file is read from 0. Inserts are INSERT OR IGNORE on natural
// keys, so reading anything again is harmless (idempotent): when continuity
// can't be proved, we pay a re-read, never a skipped record. A state saved
// before prefixes existed (prefix NULL, no birth) proves nothing: read from 0.
// Not seen: a log rewritten in place (its inode truncated and written again)
// is caught only if it is then shorter than the offset, as with `tail -F`.
// Synaps only appends to a log, and rotates it by rename. A wall clock stepped
// back past a birth time can, in principle, let a reused inode be born at the
// same nanosecond as its old file.
//
// Only ENOENT says a file or directory isn't there. Any other failure to look
// it up, list, open, stat or read it (EACCES, ENOTDIR, EMFILE, EIO…) is an
// error: counted, last_error set, and its source's states aren't aged that
// pass (a file whose status can't be read isn't even known as seen). A root
// given by path has its layout looked at again on every pass: one that can't
// be looked into is an error, never taken for the other layout. Only symlinks,
// FIFOs, sockets and devices are skipped (and counted).
//
// Lost bytes (meta lost_bytes, a lower bound): what we had seen but not read of
// a generation that is gone, either when its inode turns up holding another
// generation (or the file was cut below its offset), or when it has been absent
// for 2 passes and its state is dropped (absent once is kept: a rotation landing
// mid-pass must not cost a re-read).
//
// Whole-file sources (sessions/*.json, subagent-history/*/sa_N.json) are
// re-read only when mtime or size change, and only a bounded head is parsed;
// archive_path links are found by a chunked scan. Deleted files are pruned.
//
// After the sources, the pass refreshes what the HTTP side reads: the derived
// sessions table (origin host + grain), daily rollups for the days it touched,
// and table counts in meta.

import type { Database } from "bun:sqlite";
import { openSync, readSync, closeSync, readdirSync, existsSync, fstatSync, lstatSync, statSync, constants, type BigIntStats } from "node:fs";
import { join, basename } from "node:path";
import { homedir } from "node:os";
import { createHash, type Hash } from "node:crypto";
import { parseLine, parseApiLog, parseTrace, parseLegacy, parseSession, parseWorkerHead, archiveRefs, type RequestRow, type TraceRow } from "./parse.ts";
import { cacheSavings, cacheNetSavings, isPriced } from "./pricing.ts";
import { dayOf } from "./tz.ts";
import { metaGet, metaSet } from "./schema.ts";
import { rebuildRollupDays } from "./rollup.ts";

/** `auto`: a root given by path (resolveRoot), its layout looked at again on every pass. */
export type HostRoot = { host: string; root: string; cacheDir: string; sessionsDir: string; subagentsDir: string; logsDir: string; auto?: boolean };

/** Is there anything at `p`? Only ENOENT is no: any other failure (EACCES on a directory above
 *  it…) can't tell, and is thrown. */
function there(p: string): boolean {
  try { statSync(p); return true; } catch (e) {
    if (gone(e)) return false;
    throw e;
  }
}

/** Is `root` a home dir (~/.cache/synaps + ~/.synaps-cli), not a snapshot dir laid out as
 *  {cache/, sessions/, subagent-history/, logs/}? Throws if it can't be told. */
const isHome = (root: string) => there(join(root, ".synaps-cli")) || there(join(root, ".cache", "synaps"));

function laidOut(host: string, root: string, home: boolean): HostRoot {
  if (home) {
    const base = join(root, ".synaps-cli");
    return { host, root, cacheDir: join(root, ".cache", "synaps"), sessionsDir: join(base, "sessions"), subagentsDir: join(base, "subagent-history"), logsDir: base, auto: true };
  }
  return { host, root, cacheDir: join(root, "cache"), sessionsDir: join(root, "sessions"), subagentsDir: join(root, "subagent-history"), logsDir: join(root, "logs"), auto: true };
}

/** A source root by path. Its layout is looked at again on every pass (ingestOnce): a root that
 *  can't be looked into then is an error on that pass, never taken for the other layout. */
export function resolveRoot(host: string, root: string): HostRoot {
  root = root.replace(/^~(?=$|\/)/, homedir());
  let home = false;
  try { home = isHome(root); } catch {} // can't be told now: a first guess
  return laidOut(host, root, home);
}

/** The running machine, profile-aware like main.ts sessionsDir() and Synaps' own paths:
 *  sessions + synaps.log.* live in <base>/<profile>/, subagent-history in <base>/, and the
 *  api-log/trace in ~/.cache/synaps (shared by every profile). */
export function localRoot(host: string, profile: string | null = null): HostRoot {
  const home = homedir();
  const base = process.env.SYNAPS_BASE_DIR || join(home, ".synaps-cli");
  const pdir = profile ? join(base, profile) : base;
  return { host, root: home, cacheDir: join(home, ".cache", "synaps"), sessionsDir: join(pdir, "sessions"), subagentsDir: join(base, "subagent-history"), logsDir: pdir };
}

/** "jade=/path, lab=/other" → roots. Invalid entries are ignored. */
export function parseSources(spec: string | null | undefined): HostRoot[] {
  const out: HostRoot[] = [];
  for (const part of (spec ?? "").split(/[,;\n]/)) {
    const m = /^\s*([A-Za-z0-9_.-]+)\s*=\s*(.+?)\s*$/.exec(part);
    if (m) out.push(resolveRoot(m[1], m[2]));
  }
  return out;
}

/** How saved offsets were proved (see the header): by_birth, by_stamp (status unchanged) and
 *  by_content files, and verify_bytes, the bytes read again for the content proofs. */
export type IngestStats = {
  ms: number; requests: number; traces: number; legacy: number; sessions: number; workers: number; bad_lines: number; errors: number; lost_bytes: number; pruned: number;
  by_birth: number; by_stamp: number; by_content: number; verify_bytes: number;
};
/** births: false ignores birth times, as on a filesystem without them; settleMs is the settle
 *  time (both for tests). onProgress is called often while files are read (the worker's beat). */
export type IngestOpts = { budgetMs?: number; chunk?: number; headBytes?: number; onProgress?: () => void; births?: boolean; settleMs?: number };

const HEAD = 64;
const LEGACY_MARK = Buffer.from("Token Usage:");
const ARCHIVE_MARK = Buffer.from("subagent-history/");
const RO = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const SETTLE_MS = 2_000;

/** Open a regular file read-only without following a symlink or blocking on a FIFO. null: not a
 *  regular file (a symlink, FIFO, socket or device), to be skipped. Anything else that stops the
 *  open (EACCES, EMFILE, ENFILE, EIO, ENOENT…) is thrown: an error, never a skip. */
export function openRegular(path: string): number | null {
  let fd: number;
  try { fd = openSync(path, RO); } catch (e: any) {
    if (e?.code === "ELOOP" || e?.code === "ENXIO") return null; // O_NOFOLLOW on a symlink; a socket
    throw e;
  }
  let file: boolean;
  try { file = fstatSync(fd).isFile(); } catch (e) { closeQuietly(fd); throw e; }
  if (file) return fd;
  closeQuietly(fd);
  return null;
}
/** Not there: only ENOENT says so. Anything else (EACCES, ENOTDIR, EIO…) is an error. */
const gone = (e: unknown) => (e as any)?.code === "ENOENT";

/** readdir, but a directory that isn't there is empty, and any other failure is the caller's error. */
function listDir(ctx: Ctx, dir: string, what: string): string[] | null {
  try { return readdirSync(dir); } catch (e) {
    if (!gone(e)) ctx.onError(`${what} ${dir}`, e);
    return null;
  }
}

const closeQuietly = (fd: number) => { try { closeSync(fd); } catch {} };

type Ctx = {
  db: Database; st: IngestStats; stmts: ReturnType<typeof prepare>; chunk: number; headBytes: number; births: boolean; settleNs: bigint;
  onError: (where: string, e: unknown) => void; progress: () => void;
  dirtyDays: Set<string>; dirtyLegacy: Set<string>; sessionsDirty: boolean; skipped: number;
};

function prepare(db: Database) {
  return {
    req: db.prepare(`INSERT OR IGNORE INTO requests VALUES (
      $request_id,$host,$ts,$day,$wd,$hour,$model,$attempt,$ttft_ms,$total_ms,$stop,$input,$output,$cache_read,$cache_write,$cw5m,$cw1h,$cw_unknown,
      $ctx_messages,$ctx_tools,$system_bytes,$worker,$keepwarm,$miss_reason,$missed_tokens,$refusal_retries,$cost,$saved,$saved_net,$cost_reported,
      $session_id,$turn_id,$runtime_session_id,$trace_request_id,$timing_v2,$agent,$handle,$parent_session,$parent_runtime_session_id,$sid,$price_model)`),
    trace: db.prepare(`INSERT OR IGNORE INTO traces VALUES (
      $key,$host,$ts,$session_id,$turn_id,$local_request_id,$attempt,$provider_request_id,$model,$wire_bytes,$message_count,$tool_count,
      $headers_ms,$first_byte_ms,$first_event_ms,$stream_end_ms,$retries,$losses,$http_status,$stop)`),
    reqDay: db.prepare(`SELECT day FROM requests WHERE request_id = ?`),
    legacy: db.prepare(`INSERT OR IGNORE INTO legacy_usage VALUES (?,?,?,?,?,?,?,?,?)`),
    stateGet: db.prepare(`SELECT offset, size, head, prefix, birth, stamp FROM ingest_state WHERE source = ? AND inode = ?`),
    statePut: db.prepare(`INSERT INTO ingest_state (source, inode, host, kind, path, size, offset, head, updated_at, missing, prefix, birth, stamp) VALUES (?,?,?,?,?,?,?,?,?,0,?,?,?)
      ON CONFLICT(source, inode) DO UPDATE SET path=excluded.path, size=excluded.size, offset=excluded.offset, head=excluded.head, updated_at=excluded.updated_at, missing=0,
        prefix=excluded.prefix, birth=excluded.birth, stamp=excluded.stamp`),
    fileGet: db.prepare(`SELECT mtime, size FROM file_state WHERE path = ?`),
    filePut: db.prepare(`INSERT INTO file_state VALUES (?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET mtime=excluded.mtime, size=excluded.size, status=excluded.status`),
    copy: db.prepare(`INSERT INTO session_copies VALUES ($host,$id,$path,$mtime,$title,$title_raw,$model,$created,$updated,$input,$output,$cache_read,$cache_write,$cost,$message_count,$price_model)
      ON CONFLICT(host, id) DO UPDATE SET path=excluded.path, mtime=excluded.mtime, title=excluded.title, title_raw=excluded.title_raw, model=excluded.model, created=excluded.created,
        updated=excluded.updated, input=excluded.input, output=excluded.output, cache_read=excluded.cache_read, cache_write=excluded.cache_write,
        cost=excluded.cost, message_count=excluded.message_count, price_model=excluded.price_model
      WHERE excluded.path = session_copies.path OR excluded.updated >= session_copies.updated`),
    unlink: db.prepare(`DELETE FROM worker_links WHERE host = ? AND session_id = ?`),
    link: db.prepare(`INSERT OR IGNORE INTO worker_links VALUES (?,?,?,?)`),
    worker: db.prepare(`INSERT INTO workers VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(host, proc, handle) DO UPDATE SET agent=excluded.agent, model=excluded.model, status=excluded.status, mtime=excluded.mtime, path=excluded.path`),
  };
}

/** The SHA-256 state after the first `n` bytes of `fd` (fewer if the file is shorter), with a
 *  beat before each read: a long proof is work, not a wedged worker. */
function hashPrefix(ctx: Ctx, fd: number, n: number): Hash {
  const h = createHash("sha256");
  const b = Buffer.allocUnsafe(Math.max(1, Math.min(ctx.chunk, n)));
  for (let at = 0; at < n; ) {
    ctx.progress();
    const r = readSync(fd, b, 0, Math.min(b.length, n - at), at);
    if (r <= 0) break;
    h.update(b.subarray(0, r));
    at += r;
  }
  return h;
}

const bind = (o: Record<string, unknown>) => {
  const b: Record<string, any> = {};
  for (const k in o) b["$" + k] = o[k];
  return b;
};

/** The file's identities as of now (see the header): its birth, and its status, each once older
 *  than the settle time; null otherwise. */
function identity(ctx: Ctx, s: BigIntStats): { birth: string | null; stamp: string | null } {
  const now = BigInt(Date.now()) * 1_000_000n;
  const old = (t: bigint) => t > 0n && now - t > ctx.settleNs; // 0: not known (Bun's birthtime where there's none)
  const born = ctx.births ? s.birthtimeNs : 0n;
  return {
    birth: old(born) ? `${s.dev}:${born}` : null,
    stamp: old(s.ctimeNs) ? `${s.dev}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` : null,
  };
}
const devOf = (id: string) => id.slice(0, id.indexOf(":"));

type State = { offset: number; size: number; head: string; prefix: string | null; birth: string | null; stamp: string | null };

/** Tail one logical source across its generations (oldest first). `files` null: they couldn't be
 *  listed (an error, reported): nothing is read and no state is aged. */
function streamSource(ctx: Ctx, host: string, kind: string, source: string, files: string[] | null, onLine: (line: string, absOff: number, file: string) => void, flush: () => void, marker?: Buffer) {
  const { db, stmts } = ctx;
  const live = new Set<number>();
  let complete = files !== null; // every file looked at: only then are unseen states aged
  for (const path of files ?? []) {
    let fd: number | null;
    try { fd = openRegular(path); } catch (e) {
      if (!gone(e)) { ctx.onError(`${kind} ${path}`, e); complete = false; } // ENOENT: no such file now (none yet, or rotated away meanwhile)
      continue;
    }
    if (fd === null) { ctx.skipped++; continue; } // symlink, FIFO, socket, device
    try {
      const s = fstatSync(fd, { bigint: true });
      const size = Number(s.size), inode = Number(s.ino);
      live.add(inode);
      const { birth, stamp } = identity(ctx, s);
      const hb = Buffer.alloc(Math.min(HEAD, size));
      if (hb.length) readSync(fd, hb, 0, hb.length, 0);
      const head = hb.toString("base64");
      const prev = stmts.stateGet.get(source, inode) as State | null;
      // sum: the hash of [0, consumed) while it can be kept; kept: the saved prefix, still the
      // hash of [0, offset) (a file continued by birth or status, until it grows)
      let offset = 0, sum: Hash | null = createHash("sha256"), kept: string | null = null;
      if (prev) {
        const ph = Buffer.from(prev.head, "base64");
        const fits = ph.length <= hb.length && hb.subarray(0, ph.length).equals(ph) && size >= prev.offset;
        let by: "birth" | "stamp" | "content" | null = null, other = !fits;
        if (fits && birth !== null && prev.birth === birth) by = "birth"; // born then, on this device: the same file
        else if (fits && birth !== null && prev.birth !== null && devOf(prev.birth) === devOf(birth)) other = true; // born at another instant
        else if (fits && stamp !== null && prev.stamp === stamp) by = "stamp"; // nothing written to it since
        else if (fits && prev.prefix !== null) {
          const h = hashPrefix(ctx, fd, prev.offset);
          ctx.st.verify_bytes += prev.offset;
          if (h.copy().digest("hex") === prev.prefix) { by = "content"; sum = h; } // the same bytes: proved
          else other = true;
        }
        if (by) {
          offset = prev.offset;
          ctx.st[`by_${by}`]++;
          if (by !== "content") { sum = null; kept = prev.prefix; }
        } else if (other) ctx.st.lost_bytes += Math.max(0, prev.size - prev.offset); // another generation on this inode, or cut
        // (no proof either way: a state saved before prefixes, or a device renumbered: read again from 0, nothing counted lost)
      }
      let pos = offset, consumed = offset, end = size, carry: Buffer = Buffer.alloc(0), pending = 0;
      const prefix = () => (sum ? sum.copy().digest("hex") : consumed === offset ? kept : null);
      const save = () => stmts.statePut.run(source, inode, host, kind, path, end, consumed, head, Date.now(), prefix(), birth, stamp);
      if (offset === size) { save(); continue; }
      const b = Buffer.allocUnsafe(Math.min(ctx.chunk, size - offset)); // one read buffer per file
      const commit = () => db.transaction(() => { flush(); save(); })();
      while (pos < size) {
        const n = Math.min(b.length, size - pos);
        const got = readSync(fd, b, 0, n, pos);
        if (got <= 0) { end = pos; break; } // cut meanwhile: it ends here
        const base = pos - carry.length; // absolute offset of buf[0]
        pos += got;
        const buf = carry.length ? Buffer.concat([carry, b.subarray(0, got)]) : b.subarray(0, got);
        let start = 0;
        if (marker) {
          // Sparse scan: only lines containing the marker are decoded.
          const lastNl = buf.lastIndexOf(10);
          let at = buf.indexOf(marker, 0);
          while (at >= 0 && at < lastNl) {
            const ls = buf.lastIndexOf(10, at) + 1, le = buf.indexOf(10, at);
            onLine(buf.toString("utf8", ls, le), base + ls, path);
            pending++;
            at = buf.indexOf(marker, le);
          }
          start = lastNl + 1;
        } else {
          let nl: number;
          while ((nl = buf.indexOf(10, start)) >= 0) {
            if (nl > start) { onLine(buf.toString("utf8", start, nl), base + start, path); pending++; }
            start = nl + 1;
          }
        }
        if (start) sum?.update(buf.subarray(0, start)); // the lines consumed: buf[0] is at `consumed`
        carry = start < buf.length ? Buffer.from(buf.subarray(start)) : Buffer.alloc(0);
        consumed = base + start;
        if (pending >= 5000) { commit(); pending = 0; }
        ctx.progress();
      }
      commit();
    } catch (e) {
      ctx.onError(`${kind} ${path}`, e);
      complete = false; // maybe before it was known as seen (its status): nothing is aged
    } finally {
      closeQuietly(fd);
    }
  }
  // Generations not seen this pass: count, drop at the 2nd consecutive miss, and count
  // any unread tail as lost (e.g. two rotations between passes). Not after a pass that
  // couldn't look at every file: an error isn't an absence.
  if (complete) {
    const known = db.query(`SELECT inode, offset, size, missing FROM ingest_state WHERE source = ?`).all(source) as any[];
    for (const k of known) {
      if (live.has(k.inode)) continue;
      if (k.missing + 1 >= 2) {
        if (k.offset < k.size) ctx.st.lost_bytes += k.size - k.offset;
        db.query(`DELETE FROM ingest_state WHERE source = ? AND inode = ?`).run(source, k.inode);
      } else db.query(`UPDATE ingest_state SET missing = missing + 1 WHERE source = ? AND inode = ?`).run(source, k.inode);
    }
  }
  ctx.progress();
}

/** X.N … X.1, X: oldest first. Synaps keeps 1 rotated generation by default and up to 100
 *  with telemetry_log_generations (SynapsCLI #322); rotation shifts each X.k to X.k+1. null: the
 *  directory couldn't be listed (`onError` has why); a directory that isn't there holds none. */
export function generations(path: string, onError: (e: unknown) => void = () => {}): string[] | null {
  const dir = join(path, ".."), base = basename(path);
  let names: string[] = [];
  try { names = readdirSync(dir); } catch (e) {
    if (!gone(e)) { onError(e); return null; }
  }
  const ks = names.map((n) => (n.startsWith(base + ".") ? /^\d{1,3}$/.exec(n.slice(base.length + 1))?.[0] : undefined)).filter((x): x is string => !!x).map(Number).filter((k) => k >= 1 && k <= 100);
  return [...ks.sort((a, b) => b - a).map((k) => `${path}.${k}`), path];
}

function ingestJsonl(ctx: Ctx, r: HostRoot) {
  const { stmts, st } = ctx;
  let reqs: RequestRow[] = [], traces: TraceRow[] = [];
  const api = join(r.cacheDir, "api-log.jsonl");
  streamSource(ctx, r.host, "api-log", `${r.host}:api-log`, generations(api, (e) => ctx.onError(`api-log ${r.cacheDir}`, e)), (line) => {
    const objs = parseLine(line);
    if (!objs.length) st.bad_lines++;
    for (const o of objs) { const row = parseApiLog(o, r.host); if (row) reqs.push(row); else st.bad_lines++; }
  }, () => {
    for (const x of reqs) if (stmts.req.run(bind(x)).changes) { st.requests++; ctx.dirtyDays.add(x.day); }
    reqs = [];
  });
  const tr = join(r.cacheDir, "request-trace.jsonl");
  streamSource(ctx, r.host, "request-trace", `${r.host}:request-trace`, generations(tr, (e) => ctx.onError(`request-trace ${r.cacheDir}`, e)), (line) => {
    const objs = parseLine(line);
    if (!objs.length) st.bad_lines++;
    for (const o of objs) { const row = parseTrace(o, r.host); if (row) traces.push(row); else st.bad_lines++; }
  }, () => {
    for (const x of traces) {
      if (!stmts.trace.run(bind(x)).changes) continue;
      st.traces++;
      // the joined request's day needs its TTFT/retry rollup redone
      const d = x.provider_request_id ? (stmts.reqDay.get(x.provider_request_id) as any)?.day : null;
      if (d) ctx.dirtyDays.add(d);
    }
    traces = [];
  });
}

function ingestLegacy(ctx: Ctx, r: HostRoot) {
  let names: string[];
  try {
    names = readdirSync(r.logsDir, { withFileTypes: true }).filter((e) => e.isFile() && /^synaps\.log\.\d{4}-\d\d-\d\d$/.test(e.name)).map((e) => e.name).sort();
  } catch (e) {
    if (!gone(e)) ctx.onError(`log ${r.logsDir}`, e);
    return;
  }
  let rows: any[][] = [];
  for (const n of names) {
    streamSource(ctx, r.host, "log", `${r.host}:log:${n}`, [join(r.logsDir, n)], (line, off) => {
      const x = parseLegacy(line);
      if (x) rows.push([r.host, n, off, x.ts, x.day, x.input, x.output, x.cache_read, x.cache_create]);
    }, () => {
      for (const x of rows) if (ctx.stmts.legacy.run(...x).changes) { ctx.st.legacy++; ctx.dirtyLegacy.add(`${x[4]}|${x[0]}`); }
      rows = [];
    }, LEGACY_MARK);
  }
}

/** Read up to `max` bytes from the start of an open fd. */
function readHead(fd: number, max: number): Buffer {
  const size = fstatSync(fd).size;
  const n = Math.min(size, max);
  const b = Buffer.allocUnsafe(n);
  let got = 0;
  while (got < n) { const k = readSync(fd, b, got, n - got, got); if (k <= 0) break; got += k; }
  return b.subarray(0, got);
}

/** archive_path references, by a chunked scan (bounded memory on multi-MB session files). */
export function scanArchiveRefs(fd: number, chunk: number): [string, string][] {
  const out = new Map<string, [string, string]>();
  const size = fstatSync(fd).size;
  const BEFORE = 256, AFTER = 256;
  let pos = 0, carry = Buffer.alloc(0), done = -1; // done = abs offset of the last processed hit
  const b = Buffer.allocUnsafe(Math.max(1, Math.min(chunk, size)));
  while (pos < size) {
    const n = Math.min(b.length, size - pos);
    const got = readSync(fd, b, 0, n, pos);
    if (got <= 0) break;
    const base = pos - carry.length;
    pos += got;
    const eof = pos >= size;
    const buf = carry.length ? Buffer.concat([carry, b.subarray(0, got)]) : b.subarray(0, got);
    let at = buf.indexOf(ARCHIVE_MARK);
    while (at >= 0) {
      if (!eof && at + AFTER > buf.length) break; // need more bytes after it: next round
      if (base + at > done) {
        for (const ref of archiveRefs(buf.toString("utf8", Math.max(0, at - BEFORE), Math.min(buf.length, at + AFTER)))) out.set(ref.join("/"), ref);
        done = base + at;
      }
      at = buf.indexOf(ARCHIVE_MARK, at + 1);
    }
    carry = Buffer.from(buf.subarray(Math.max(0, buf.length - (BEFORE + AFTER + ARCHIVE_MARK.length))));
  }
  return [...out.values()];
}

type Entry = { path: string; mtime: number; size: number; regular: boolean };

/** lstat-based listing: symlinks/FIFOs come back as non-regular (never followed). null: not
 *  listed (not there, or an error, reported). */
function listFiles(ctx: Ctx, dir: string, what: string, filter?: (name: string) => boolean): Entry[] | null {
  const names = listDir(ctx, dir, what)?.sort();
  if (!names) return null;
  const out: Entry[] = [];
  for (const n of names) {
    if (filter && !filter(n)) continue;
    const path = join(dir, n);
    try {
      const s = lstatSync(path);
      if (s.isDirectory()) continue;
      out.push({ path, mtime: Math.floor(s.mtimeMs), size: s.size, regular: s.isFile() });
    } catch (e) {
      if (gone(e)) continue;
      ctx.onError(`${what} ${path}`, e);
      return null; // not all listed: nothing pruned on it
    }
  }
  return out;
}

const unchanged = (ctx: Ctx, e: Entry) => {
  const prev = ctx.stmts.fileGet.get(e.path) as { mtime: number; size: number } | null;
  return !!prev && prev.mtime === e.mtime && prev.size === e.size;
};

/** Forget files that disappeared under `dir` (file_state rows + what they produced). */
function prune(ctx: Ctx, host: string, kind: string, dir: string, seen: Set<string>) {
  const { db } = ctx;
  const rows = db.query(`SELECT path FROM file_state WHERE host = ? AND kind = ? AND substr(path, 1, ?) = ?`).all(host, kind, dir.length + 1, dir + "/") as { path: string }[];
  for (const { path } of rows) {
    if (seen.has(path)) continue;
    db.transaction(() => {
      if (kind === "session") {
        const c = db.query(`SELECT id FROM session_copies WHERE host = ? AND path = ?`).get(host, path) as { id: string } | null;
        if (c) {
          db.query(`DELETE FROM session_copies WHERE host = ? AND path = ?`).run(host, path);
          ctx.stmts.unlink.run(host, c.id);
          ctx.sessionsDirty = true;
        }
      } else db.query(`DELETE FROM workers WHERE host = ? AND path = ?`).run(host, path);
      db.query(`DELETE FROM file_state WHERE path = ?`).run(path);
    })();
    ctx.st.pruned++;
  }
}

const HEAD_STEPS = (first: number) => [first, first * 8, 16 << 20];

function ingestSessions(ctx: Ctx, r: HostRoot, deadline: number) {
  const entries = listFiles(ctx, r.sessionsDir, "sessions");
  if (!entries) return;
  const { db, stmts } = ctx;
  const seen = new Set<string>();
  let batch: (() => void)[] = [];
  const flush = () => { if (batch.length) db.transaction(() => { for (const f of batch) f(); })(); batch = []; };
  for (const e of entries) {
    seen.add(e.path);
    if (unchanged(ctx, e)) continue;
    if (!e.regular || !e.path.endsWith(".json")) { batch.push(() => stmts.filePut.run(e.path, r.host, "session", e.mtime, e.size, "skip")); continue; }
    let fd: number | null;
    try { fd = openRegular(e.path); } catch (err) {
      if (!gone(err)) ctx.onError(`session ${e.path}`, err); // not marked: tried again next pass
      continue;
    }
    if (fd === null) { batch.push(() => stmts.filePut.run(e.path, r.host, "session", e.mtime, e.size, "skip")); continue; }
    let s = null, refs: [string, string][] = [];
    try {
      // Header: grow the head read until it holds `"api_messages":` (or the whole file).
      for (const cap of HEAD_STEPS(ctx.headBytes)) {
        const text = readHead(fd, cap).toString("utf8");
        if (text.includes(',"api_messages":') || e.size <= cap) { s = parseSession(text); break; }
      }
      if (s) refs = scanArchiveRefs(fd, ctx.chunk);
    } catch (err) {
      ctx.onError(`session ${e.path}`, err);
      continue; // not marked: tried again next pass
    } finally { closeSync(fd); }
    const row = s;
    batch.push(() => {
      if (row) {
        ctx.st.sessions += stmts.copy.run(bind({ ...row, host: r.host, path: e.path, mtime: e.mtime })).changes;
        stmts.unlink.run(r.host, row.id);
        for (const [proc, handle] of refs) stmts.link.run(r.host, proc, handle, row.id);
        ctx.sessionsDirty = true;
      }
      stmts.filePut.run(e.path, r.host, "session", e.mtime, e.size, row ? "ok" : "skip");
    });
    if (batch.length >= 50) flush();
    if (Date.now() > deadline) break;
  }
  flush();
  if (Date.now() <= deadline) prune(ctx, r.host, "session", r.sessionsDir, seen);
  ctx.progress();
}

function ingestWorkers(ctx: Ctx, r: HostRoot, deadline: number) {
  let procs: string[];
  try { procs = readdirSync(r.subagentsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); } catch (e) {
    if (!gone(e)) ctx.onError(`workers ${r.subagentsDir}`, e);
    return;
  }
  const { db, stmts } = ctx;
  const seen = new Set<string>();
  let batch: (() => void)[] = [];
  const flush = () => { if (batch.length) db.transaction(() => { for (const f of batch) f(); })(); batch = []; };
  let complete = true;
  for (const proc of procs) {
    const files = listFiles(ctx, join(r.subagentsDir, proc), "workers", (n) => /^sa_\d+\.json$/.test(n));
    if (!files) complete = false; // not listed: nothing under it is pruned
    for (const e of files ?? []) {
      seen.add(e.path);
      if (unchanged(ctx, e)) continue;
      let fd: number | null = null;
      try { fd = e.regular ? openRegular(e.path) : null; } catch (err) {
        if (!gone(err)) ctx.onError(`worker ${e.path}`, err); // not marked: tried again next pass
        continue;
      }
      let h = null;
      if (fd !== null) {
        try {
          for (const cap of HEAD_STEPS(ctx.headBytes)) {
            h = parseWorkerHead(readHead(fd, cap).toString("utf8"));
            if (h || e.size <= cap) break;
          }
        } catch (err) {
          ctx.onError(`worker ${e.path}`, err);
          continue; // not marked: tried again next pass
        } finally { closeSync(fd); }
      }
      const head = h;
      batch.push(() => {
        if (head) ctx.st.workers += stmts.worker.run(r.host, proc, basename(e.path, ".json"), head.agent, head.model, head.status, e.mtime, e.path).changes;
        stmts.filePut.run(e.path, r.host, "worker", e.mtime, e.size, head ? "ok" : "skip");
      });
      if (batch.length >= 200) flush();
    }
    if (Date.now() > deadline) { complete = false; break; }
  }
  flush();
  if (complete) prune(ctx, r.host, "worker", r.subagentsDir, seen);
  ctx.progress();
}

/** Derive `sessions` from every host's copies.
 *  - data (title, totals, cost) from the newest copy;
 *  - host = ORIGIN, decided first, among the hosts holding a copy, in order:
 *      1. the host whose api-log span covers `created`;
 *      2. (several or none) the host with the most activity inside [created, updated]: api-log
 *         rows + synaps.log `Token Usage:` lines (that machine was doing the work);
 *      3. the earliest copy: oldest `updated`, then oldest file mtime at 1 s precision
 *         (copies made with cp -p/rsync keep whole-second mtimes);
 *      nothing decides (identical copies, no activity) → "unknown", never a coin flip;
 *  - grain = 'request' when the session's spend is already in api-log rows, else 'session':
 *      a. rows linked to it (#322 session_id, or parent_session_id for its workers), or
 *      b. unlinked (pre-#322) rows on the ORIGIN host inside [created, updated]
 *         (unknown origin: on any host holding a copy).
 *    Another host's rows never cover a session (they're that host's work), so a bella-only
 *    session during jade's api-log span with no bella rows keeps its session_cost.
 *    One decision per session, independent of the host filter, so per-host sums add up. */
const originMemo = new Map<string, { sig: string; host: string }>();

export function rebuildSessions(db: Database) {
  const spans = new Map((db.query(`SELECT host, MIN(ts) a, MAX(ts) b FROM requests GROUP BY host`).all() as any[]).map((x) => [x.host, x]));
  const spanSig = [...spans.values()].map((s) => `${s.host}:${s.a}`).join(",");
  const copies = db.query(`SELECT * FROM session_copies ORDER BY id`).all() as any[];
  const linked = db.query(`SELECT 1 FROM requests WHERE sid = ? LIMIT 1`);
  const unlinked = db.query(`SELECT 1 FROM requests INDEXED BY requests_unlinked WHERE runtime_session_id IS NULL AND host = ? AND ts >= ? AND ts <= ? LIMIT 1`);
  const legacyAct = db.query(`SELECT COUNT(*) n FROM (SELECT 1 FROM legacy_usage WHERE host = ? AND ts >= ? AND ts <= ? LIMIT 500)`);
  const reqAct = db.query(`SELECT COUNT(*) n FROM (SELECT 1 FROM requests WHERE host = ? AND ts >= ? AND ts <= ? LIMIT 500)`);
  const activity = (h: string, a: number, b: number) => (legacyAct.get(h, a, b) as any).n + (reqAct.get(h, a, b) as any).n;
  const ins = db.prepare(`INSERT INTO sessions VALUES ($id,$host,$copies,$title,$title_raw,$model,$created,$updated,$created_day,$input,$output,$cache_read,$cache_write,$cost,$saved,$saved_net,$message_count,$grain)`);
  const age = (a: any, b: any) => a.updated - b.updated || Math.floor(a.mtime / 1000) - Math.floor(b.mtime / 1000);
  const origin = (group: any[], created: number, updated: number): string => {
    if (group.length === 1) return group[0].host;
    const sig = `${spanSig}|${group.map((c) => `${c.host}:${c.updated}:${c.mtime}`).join(",")}`;
    const memo = originMemo.get(group[0].id);
    if (memo && memo.sig === sig) return memo.host;
    let cands = group.filter((c) => { const s = spans.get(c.host); return s && s.a <= created && created <= s.b; });
    if (cands.length !== 1) {
      const pool = cands.length ? cands : group;
      const act = pool.map((c) => ({ c, n: activity(c.host, created, updated) }));
      const best = Math.max(...act.map((x) => x.n));
      cands = best > 0 ? act.filter((x) => x.n === best).map((x) => x.c) : pool;
    }
    const sorted = cands.slice().sort(age);
    const tied = sorted.length > 1 && age(sorted[0], sorted[1]) === 0 && sorted[0].host !== sorted[1].host;
    const host = tied ? "unknown" : sorted[0].host;
    originMemo.set(group[0].id, { sig, host });
    return host;
  };
  db.transaction(() => {
    db.exec(`DELETE FROM sessions`);
    for (let i = 0; i < copies.length;) {
      const group: any[] = [];
      const id = copies[i].id;
      for (; i < copies.length && copies[i].id === id; i++) group.push(copies[i]);
      const newest = group.reduce((a, b) => (b.updated > a.updated || (b.updated === a.updated && b.mtime > a.mtime) ? b : a));
      const created = Math.min(...group.map((c) => c.created));
      const host = origin(group, created, newest.updated);
      const grainHosts = host === "unknown" ? [...new Set(group.map((c) => c.host))] : [host];
      const covered = !!linked.get(id) || grainHosts.some((h) => unlinked.get(h, created, newest.updated));
      const prompt = newest.input + (newest.cache_read ?? 0) + (newest.cache_write ?? 0);
      // Per-request prompt size picks the Haiku 5.5 tier; a session total is not one prompt.
      const perReq = prompt / Math.max(1, Math.round((newest.message_count ?? 2) / 2));
      // Savings are priced from the routed id (a pre-v6 copy has none: its `model`); a model the
      // table cannot price saves nothing rather than a Sonnet guess.
      const pm: string = newest.price_model ?? newest.model, priced = isPriced(pm);
      ins.run(bind({
        id, host, copies: group.length, title: newest.title, title_raw: newest.title_raw, model: newest.model, created, updated: newest.updated,
        created_day: dayOf(created), input: newest.input, output: newest.output, cache_read: newest.cache_read, cache_write: newest.cache_write,
        cost: newest.cost, message_count: newest.message_count,
        saved: priced ? cacheSavings(pm, newest.input, newest.cache_read ?? 0, newest.cache_write ?? 0, 0, perReq) : 0,
        saved_net: priced ? cacheNetSavings(pm, newest.input, newest.cache_read ?? 0, newest.cache_write ?? 0, 0, perReq) : 0,
        grain: covered ? "request" : "session",
      }));
    }
  })();
}

function rebuildLegacyDaily(db: Database, keys: Iterable<string>) {
  const q = db.prepare(`INSERT OR REPLACE INTO legacy_daily SELECT day, host, COUNT(*), SUM(input), SUM(output), SUM(cache_read), SUM(cache_create) FROM legacy_usage WHERE day = ? AND host = ? GROUP BY day, host`);
  db.transaction(() => { for (const k of keys) { const [day, host] = k.split("|"); q.run(day, host); } })();
}

export function refreshCounts(db: Database) {
  const n = (sql: string) => (db.query(sql).get() as any).n as number;
  db.transaction(() => {
    metaSet(db, "count_requests", n("SELECT COUNT(*) n FROM requests"));
    metaSet(db, "count_traces", n("SELECT COUNT(*) n FROM traces"));
    metaSet(db, "count_sessions", n("SELECT COUNT(*) n FROM sessions"));
    metaSet(db, "count_workers", n("SELECT COUNT(*) n FROM workers"));
    metaSet(db, "count_legacy", n("SELECT COUNT(*) n FROM legacy_usage"));
    metaSet(db, "count_skipped", n("SELECT COUNT(*) n FROM file_state WHERE status = 'skip'"));
  })();
}

/** One full pass over every root. Never throws: failures are counted in meta. */
export function ingestOnce(db: Database, roots: HostRoot[], opts: IngestOpts = {}): IngestStats {
  const t0 = performance.now();
  const deadline = Date.now() + (opts.budgetMs ?? 10 * 60_000);
  const st: IngestStats = { ms: 0, requests: 0, traces: 0, legacy: 0, sessions: 0, workers: 0, bad_lines: 0, errors: 0, lost_bytes: 0, pruned: 0, by_birth: 0, by_stamp: 0, by_content: 0, verify_bytes: 0 };
  const ctx: Ctx = {
    db, st, stmts: prepare(db), chunk: Math.max(1, opts.chunk ?? 1 << 20), headBytes: Math.max(256, opts.headBytes ?? 64 << 10),
    onError: (where, e) => {
      st.errors++;
      try { metaSet(db, "last_error", `${new Date().toISOString()} ${where}: ${String(e).slice(0, 300)}`); } catch {}
    },
    progress: opts.onProgress ?? (() => {}),
    dirtyDays: new Set(), dirtyLegacy: new Set(), sessionsDirty: false, skipped: 0,
    births: opts.births ?? true, settleNs: BigInt(Math.round(opts.settleMs ?? SETTLE_MS)) * 1_000_000n,
  };
  for (const given of roots) {
    let r = given;
    if (given.auto) {
      try { r = laidOut(given.host, given.root, isHome(given.root)); } catch (e) { ctx.onError(`${given.host} root ${given.root}`, e); continue; } // nothing read, nothing aged
    }
    for (const [name, fn] of [["jsonl", () => ingestJsonl(ctx, r)], ["legacy", () => ingestLegacy(ctx, r)], ["sessions", () => ingestSessions(ctx, r, deadline)], ["workers", () => ingestWorkers(ctx, r, deadline)]] as const) {
      const before = st.requests + st.traces + st.legacy + st.sessions + st.workers;
      try { fn(); } catch (e) { ctx.onError(`${r.host} ${name}`, e); }
      // A backfill phase leaves tens of MB of parsed-JSON garbage; collect it before the
      // next phase so the extension's peak RSS stays near one phase's, not the sum.
      if (st.requests + st.traces + st.legacy + st.sessions + st.workers - before > 1000) Bun.gc(true);
    }
  }
  const changed = st.requests || st.traces || st.legacy || st.sessions || st.workers || st.pruned || ctx.sessionsDirty;
  for (const [name, fn] of [
    ["sessions-derive", () => { if (st.requests || ctx.sessionsDirty) rebuildSessions(db); }],
    ["rollups", () => { if (ctx.dirtyDays.size) rebuildRollupDays(db, ctx.dirtyDays); }],
    ["legacy-daily", () => { if (ctx.dirtyLegacy.size) rebuildLegacyDaily(db, ctx.dirtyLegacy); }],
    ["counts", () => { if (changed || metaGet(db, "count_requests") === null) refreshCounts(db); }],
  ] as const) {
    try { fn(); } catch (e) { ctx.onError(name, e); }
  }
  st.ms = Math.round(performance.now() - t0);
  try {
    db.transaction(() => {
      metaSet(db, "last_run", Date.now());
      metaSet(db, "last_run_ms", st.ms);
      const add = (k: string, v: number) => metaSet(db, k, Number(metaGet(db, k) ?? 0) + v);
      add("errors", st.errors);
      add("bad_lines", st.bad_lines);
      add("lost_bytes", st.lost_bytes);
      metaSet(db, "skipped_special", ctx.skipped);
      metaSet(db, "roots", JSON.stringify(roots.map((r) => ({ host: r.host, root: r.root }))));
    })();
  } catch {}
  return st;
}

/** Synaps release tags for the cache chart. Async (never blocks a thread on git); the result
 *  lands in meta and the HTTP side serves whatever is there. */
export async function refreshReleases(db: Database, repo: string): Promise<void> {
  let v: { tag: string; ts: number }[] = [];
  try {
    if (existsSync(join(repo, ".git"))) {
      const p = Bun.spawn(["git", "-C", repo, "for-each-ref", "refs/tags", "--format=%(refname:short) %(creatordate:unix)"], { stdout: "pipe", stderr: "ignore" });
      const timer = setTimeout(() => p.kill(), 5000);
      const out = await new Response(p.stdout).text();
      clearTimeout(timer);
      if ((await p.exited) === 0)
        v = out.split("\n").map((l) => l.trim().split(" ")).filter((x) => x.length === 2 && /^\d+$/.test(x[1])).map(([tag, t]) => ({ tag, ts: Number(t) * 1000 })).sort((a, b) => a.ts - b.ts);
    }
  } catch {}
  try { metaSet(db, "releases", JSON.stringify(v)); metaSet(db, "releases_at", Date.now()); } catch {}
}
