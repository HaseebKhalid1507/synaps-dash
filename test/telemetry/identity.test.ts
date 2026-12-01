// Review round 3: a saved offset is proved without holding any file open (ingest.ts header):
// by the file's birth time, by its status unchanged since the last pass, or by its content. A
// file ingest can't open or list is an error, never a skipped special file. A file cut while its
// proof reads it is never proved by bytes it no longer holds.
import { test, expect, afterEach, spyOn } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, renameSync, writeFileSync, truncateSync, readFileSync, statSync, statfsSync, chmodSync, rmSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, utimesSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { openDb } from "../../telemetry/schema.ts";
import { ingestOnce, resolveRoot } from "../../telemetry/ingest.ts";
import { sandbox, FIXTURES, relaxTimeouts, SLOW } from "./helpers.ts";

relaxTimeouts();

let sb: ReturnType<typeof sandbox> | null = null;
afterEach(() => { sb?.done(); sb = null; });

const FX_TRACE = readFileSync(join(FIXTURES, "bella/cache/request-trace.jsonl"), "utf8").split("\n")[0];
/** A fixture trace record with its ids changed (all after byte 64): same head, same length. */
const trace = (n: number) => FX_TRACE.replace('"turn-1-1"', `"turn-1-${n}"`).replace('"req-1-1"', `"req-1-${n}"`).replace('"req_fx1"', `"req_p${n}"`) + "\n";
/** A long trace record (100 retries, a null provider id): two differ only in their middle. */
const longTrace = (n: number) => {
  const d = JSON.parse(FX_TRACE);
  d.turn_id = `turn-1-${n}`;
  d.request_id = `req-probe-${n}`;
  d.outcome.timings.send_start_unix_ms = 1793116797000 + n * 1000;
  d.outcome.retries = Array.from({ length: 100 }, (_, i) => ({ attempt: i + 1, class: "network", delay_ms: 64000 }));
  d.outcome.provider_request_id = null;
  return JSON.stringify(d) + "\n";
};
const keys = (db: any) => (db.query("SELECT key FROM traces ORDER BY key").all() as any[]).map((r) => r.key);
const probeIds = (db: any) => (db.query("SELECT local_request_id FROM traces ORDER BY local_request_id").all() as any[]).map((r) => r.local_request_id);
const meta = (db: any, k: string) => (db.query("SELECT value FROM meta WHERE key = ?").get(k) as any)?.value ?? null;
const state = (db: any) => db.query("SELECT offset, size, prefix FROM ingest_state").all() as any[];
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
/** The files this process has open under `dir`. */
const openUnder = (dir: string) => readdirSync("/proc/self/fd").map((f) => { try { return readlinkSync(`/proc/self/fd/${f}`); } catch { return ""; } }).filter((l) => l.startsWith(dir + "/"));

function traceRoot(dir: string) {
  const root = join(dir, "t");
  mkdirSync(join(root, "cache"), { recursive: true });
  return { roots: [resolveRoot("bella", root)], x: join(root, "cache", "request-trace.jsonl"), root };
}

// Birth times and statuses are trusted once they are older than the settle time (a reused inode
// is born after the pass that saw its old file, so past the clock's granularity it can't share
// its birth time). Tests use a short one and wait it out.
const SETTLE = 50;
const settle = () => Bun.sleepSync(SETTLE + 30);
const FAST = { settleMs: SETTLE };

test("no pass leaves a file open", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  writeFileSync(x + ".1", trace(101));
  writeFileSync(x, trace(102));
  const db = openDb(sb.db);
  for (let i = 0; i < 3; i++) {
    ingestOnce(db, roots);
    expect(openUnder(join(sb.dir, "t"))).toEqual([]);
  }
  ingestOnce(db, [resolveRoot("bella", sb.bella), resolveRoot("jade", sb.jade)]);
  expect(openUnder(join(sb.dir, "src"))).toEqual([]);
});

test("a new process continues a file by its birth time: nothing before the offset is read again", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  writeFileSync(x, trace(101) + "not json\n");
  settle();
  let db = openDb(sb.db);
  expect(ingestOnce(db, roots, FAST).bad_lines).toBe(1);
  db.close();
  appendFileSync(x, trace(102));
  db = openDb(sb.db); // a new process: nothing carried over but the store
  const st = ingestOnce(db, roots, FAST);
  expect([st.traces, st.bad_lines, st.lost_bytes, st.verify_bytes]).toEqual([1, 0, 0, 0]);
  expect(keys(db)).toEqual(["req_p101", "req_p102"]);
});

// The checkout's filesystem (ext4 here and on CI), not TMPDIR: a freed inode is handed back.
const DISK = join(import.meta.dir, "..", "..", ".test-disk");
const EXT4 = 0xef53;

test("real rotations, birth times settled: a fresh log on a reused inode is another file (born later), read from 0 without a proof", () => {
  mkdirSync(DISK, { recursive: true });
  let tries = 0, reused = 0;
  for (; tries < 25 && !reused; tries++) {
    const dir = mkdtempSync(join(DISK, "birth-"));
    try {
      const { roots, x } = traceRoot(dir);
      const db = openDb(join(dir, "t.db"));
      const frag = longTrace(109).slice(0, 300);
      writeFileSync(x, longTrace(101) + frag);
      settle();
      ingestOnce(db, roots, FAST);
      const first = statSync(x).ino;
      renameSync(x, x + ".1");
      writeFileSync(x, longTrace(102));
      renameSync(x, x + ".1"); // the first generation is dropped, its inode freed
      writeFileSync(x, longTrace(103)); // …and the fresh log usually gets it
      const again = statSync(x).ino === first;
      if (again) reused++;
      settle();
      const st = ingestOnce(db, roots, FAST);
      // reused: the first generation's state meets a file born after it: another file, its
      // unread fragment lost; not reused: the state is unseen this pass (missing once)
      expect([st.traces, st.verify_bytes, st.lost_bytes]).toEqual([2, 0, again ? frag.length : 0]);
      expect(probeIds(db)).toEqual(["req-probe-101", "req-probe-102", "req-probe-103"]);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (statfsSync(DISK).type === EXT4) expect(reused).toBe(1);
  else console.log(`(not ext4: ${tries} tries, the inode reused in ${reused})`);
});

test("no birth times (a filesystem without them): a file not changed since the last pass is not read; a changed one is proved by content", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  const NB = { births: false, settleMs: SETTLE };
  writeFileSync(x, trace(101) + "not json\n");
  const off = statSync(x).size;
  settle();
  const db = openDb(sb.db);
  expect(ingestOnce(db, roots, NB).bad_lines).toBe(1);
  const same = ingestOnce(db, roots, NB);
  expect([same.traces, same.bad_lines, same.verify_bytes]).toEqual([0, 0, 0]);
  appendFileSync(x, trace(102));
  settle();
  const grown = ingestOnce(db, roots, NB);
  expect([grown.traces, grown.bad_lines, grown.lost_bytes, grown.verify_bytes]).toEqual([1, 0, 0, off]);
  const after = ingestOnce(db, roots, NB);
  expect([after.traces, after.bad_lines, after.verify_bytes]).toEqual([0, 0, 0]);
});

test("a birth time or status younger than the settle time proves nothing: the file is proved by content", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  writeFileSync(x, trace(101) + "not json\n");
  const off = statSync(x).size;
  const db = openDb(sb.db);
  const SLOWLY = { settleMs: 600_000 };
  expect(ingestOnce(db, roots, SLOWLY).bad_lines).toBe(1);
  const same = ingestOnce(db, roots, SLOWLY);
  expect([same.bad_lines, same.verify_bytes]).toEqual([0, off]);
  appendFileSync(x, trace(102));
  const grown = ingestOnce(db, roots, SLOWLY);
  expect([grown.traces, grown.bad_lines, grown.verify_bytes]).toEqual([1, 0, off]);
});

test("a saved birth time that differs on the same device is another file (read from 0, its unread counted lost); on another device it proves nothing (read again, nothing lost)", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  const frag = trace(109).slice(0, 120);
  writeFileSync(x, trace(101) + "not json\n" + frag);
  settle();
  const db = openDb(sb.db);
  ingestOnce(db, roots, FAST);
  const saved = db.query("SELECT birth, stamp FROM ingest_state").get() as any;
  const [dev, born] = String(saved.birth).split(":");
  expect([dev, BigInt(born)]).toEqual([String(statSync(x).dev), statSync(x, { bigint: true }).birthtimeNs]); // the device, then the birth
  expect(String(saved.stamp).split(":")[0]).toBe(dev); // the status names the device too
  db.run("UPDATE ingest_state SET birth = ?, stamp = NULL", [`${dev}:${BigInt(born) - 1n}`]);
  const other = ingestOnce(db, roots, FAST);
  expect([other.bad_lines, other.lost_bytes, other.verify_bytes]).toEqual([1, frag.length, 0]);
  db.run("UPDATE ingest_state SET birth = ?, stamp = NULL, prefix = NULL", [`${Number(dev) + 1}:${born}`]);
  const moved = ingestOnce(db, roots, FAST);
  expect([moved.bad_lines, moved.lost_bytes, moved.verify_bytes]).toEqual([1, 0, 0]);
  const settled = ingestOnce(db, roots, FAST);
  expect([settled.bad_lines, settled.lost_bytes, settled.verify_bytes]).toEqual([0, 0, 0]);
});

// ── a file cut while its proof reads it ──
// B is whole lines, one read chunk long; the log holds B‖B. The proof reads it a chunk at a
// time with a beat before each read, and the file is cut at a beat: before the first read (an
// early EOF), after the first (the next read returns 0: a buffer still holding B must not be
// hashed again), or to 1.5 B (a short positive read, then EOF).
const apiLine = (i: number) => JSON.stringify({ ts: 1793120000000 + i, request_id: `req_cut${i}`, model: "claude-opus-5-5", attempt: 1, ttft_ms: 0, total_ms: 1000, stop_reason: "end_turn", usage: { input: 1, output: 2, cache_read: 0, cache_write: 0 } }) + "\n";
for (const [name, beat, cut] of [
  ["before the first read (early EOF)", 1, 0],
  ["after one full read (then EOF: the stale buffer holds the expected bytes)", 2, 1],
  ["to a read and a half (a short positive read, then EOF)", 2, 1.5],
] as const) {
  test(`a file cut while its proof reads it, ${name}: never proved by bytes it no longer holds`, () => {
    sb = sandbox();
    const root = join(sb.dir, "c");
    mkdirSync(join(root, "cache"), { recursive: true });
    const p = join(root, "cache", "api-log.jsonl"); // the pass's first source: its first beats are the proof's
    const B = apiLine(1).repeat(40);
    writeFileSync(p, B + B);
    const roots = [resolveRoot("c", root)];
    const db = openDb(sb.db);
    const opts = { births: false, settleMs: 600_000, chunk: B.length };
    expect(ingestOnce(db, roots, opts).requests).toBe(1);
    expect(state(db)).toEqual([{ offset: 2 * B.length, size: 2 * B.length, prefix: sha(B + B) }]);
    let beats = 0;
    const st = ingestOnce(db, roots, { ...opts, onProgress: () => { if (++beats === beat) truncateSync(p, Math.round(cut * B.length)); } });
    expect(beats).toBeGreaterThanOrEqual(beat);
    const now = readFileSync(p);
    expect(now.length).toBe(Math.round(cut * B.length));
    const [s] = state(db);
    expect(s.offset).toBeLessThanOrEqual(now.length); // not the old offset, past the end
    expect(s.offset).toBe(now.lastIndexOf(10) + 1); // read again from 0: every whole line there
    expect(s.prefix).toBe(sha(now.subarray(0, s.offset)));
    expect([st.errors, st.requests]).toEqual([0, 0]);
    const next = ingestOnce(db, roots, opts);
    expect([next.requests, next.bad_lines, next.lost_bytes, next.verify_bytes]).toEqual([0, 0, 0, s.offset]);
  });
}

// ── errors are errors ──

test("a file ingest may not open (EACCES) is an error, not a skipped special file, and is read once it can be", () => {
  if (process.getuid?.() === 0) return console.log("(root reads anything: EACCES can't be tested)");
  const control = sandbox();
  const roots = (s: typeof control) => [resolveRoot("bella", s.bella)];
  const cdb = openDb(control.db);
  const want = ingestOnce(cdb, roots(control));
  const wantSkipped = [Number(meta(cdb, "skipped_special")), Number(meta(cdb, "count_skipped"))];
  cdb.close();
  control.done();
  sb = sandbox();
  const shut = [join(sb.bella, "cache", "api-log.jsonl"), join(sb.bella, "sessions", "20260501-100000-bbbb.json"), join(sb.bella, "subagent-history", "1-abc", "sa_1.json")];
  for (const f of shut) chmodSync(f, 0o000);
  const db = openDb(sb.db);
  const st = ingestOnce(db, roots(sb));
  expect(st.errors).toBe(3);
  expect(String(meta(db, "last_error"))).toContain("EACCES");
  expect([Number(meta(db, "skipped_special")), Number(meta(db, "count_skipped"))]).toEqual(wantSkipped);
  expect([st.sessions, st.workers]).toEqual([want.sessions - 1, want.workers - 1]);
  for (const f of shut) chmodSync(f, 0o644); // a chmod changes neither mtime nor size
  const again = ingestOnce(db, roots(sb));
  expect([again.errors, st.requests + again.requests, st.sessions + again.sessions, st.workers + again.workers]).toEqual([0, want.requests, want.sessions, want.workers]);
  expect([Number(meta(db, "skipped_special")), Number(meta(db, "count_skipped"))]).toEqual(wantSkipped);
});

test("out of file descriptors (EMFILE): the pass reports errors (never skipped files, never a state aged out), and the next one reads everything", () => {
  sb = sandbox();
  const tree = join(import.meta.dir, "..", "..");
  const child = join(sb.dir, "emfile.ts");
  writeFileSync(child, `
    const fs = require("node:fs");
    const [tree, dir, bella] = process.argv.slice(2);
    const { openDb } = await import(tree + "/telemetry/schema.ts");
    const { ingestOnce, resolveRoot } = await import(tree + "/telemetry/ingest.ts");
    const roots = [resolveRoot("bella", bella)];
    const db = openDb(dir + "/t.db");
    const meta = (k) => db.query("SELECT value FROM meta WHERE key = ?").get(k)?.value ?? null;
    const out = { p1: ingestOnce(db, roots) };
    // what arrives meanwhile: a record in the log, a new daily log, a new session
    fs.appendFileSync(bella + "/cache/api-log.jsonl", ${JSON.stringify("\n" + apiLine(7))}); // (the fixture ends in an unfinished line)
    fs.writeFileSync(bella + "/logs/synaps.log.2026-05-02", "2026-05-02T10:00:00.000001Z DEBUG ThreadId(1) Token Usage: 1 input | 2 output | 3 cache_read | 4 cache_create\\n");
    fs.writeFileSync(bella + "/sessions/20260503-100000-gggg.json", fs.readFileSync(bella + "/sessions/20260501-100000-bbbb.json", "utf8").replaceAll("bbbb", "gggg"));
    const fill = [];
    try { for (;;) fill.push(fs.openSync("/dev/null", "r")); } catch (e) { out.fill = e.code; }
    out.p2 = ingestOnce(db, roots);
    out.p2err = meta("last_error"); out.p2special = meta("skipped_special");
    for (const fd of fill) fs.closeSync(fd);
    out.p3 = ingestOnce(db, roots);
    out.p3special = meta("skipped_special");
    out.p4 = ingestOnce(db, roots);
    out.skips = db.query("SELECT COUNT(*) n FROM file_state WHERE status = 'skip'").get().n;
    console.log(JSON.stringify(out));
  `);
  const r = Bun.spawnSync(["bash", "-c", `ulimit -n 128 && exec "$0" "$@"`, process.execPath, child, tree, sb.dir, sb.bella], { stdout: "pipe", stderr: "pipe" });
  const err = r.stderr.toString();
  expect(r.exitCode, err).toBe(0);
  const o = JSON.parse(r.stdout.toString().trim().split("\n").at(-1)!);
  expect(o.fill).toBe("EMFILE");
  expect(o.p2.errors).toBeGreaterThan(0);
  expect(String(o.p2err)).toContain("EMFILE");
  expect([Number(o.p2special), Number(o.p3special)]).toEqual([0, 0]);
  expect([o.p2.requests, o.p2.legacy, o.p2.sessions, o.p2.lost_bytes]).toEqual([0, 0, 0, 0]);
  expect([o.p3.errors, o.p3.requests, o.p3.legacy, o.p3.sessions, o.p3.lost_bytes]).toEqual([0, 1, 1, 1, 0]);
  expect([o.p4.errors, o.p4.requests, o.p4.legacy, o.p4.sessions, o.p4.bad_lines, o.p4.lost_bytes]).toEqual([0, 0, 0, 0, 0, 0]);
  expect(o.skips).toBe(3); // the fixture's .lock, index.jsonl, broken.json: nothing more
}, SLOW);

// ── what the mutants found (dash-mutants-r4.py on 551bb16) ──

test("cut in place below its offset, birth time settled (the same file): read again from 0, the unread counted lost", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  const frag = trace(109).slice(0, 150);
  writeFileSync(x, trace(101) + trace(104) + frag);
  settle();
  const db = openDb(sb.db);
  ingestOnce(db, roots, FAST);
  const ino = statSync(x).ino;
  truncateSync(x, 0);
  appendFileSync(x, trace(105));
  expect(statSync(x).ino).toBe(ino);
  settle();
  const st = ingestOnce(db, roots, FAST);
  expect([st.errors, st.traces, st.lost_bytes, st.by_birth]).toEqual([0, 1, 150, 0]);
  expect(keys(db)).toEqual(["req_p101", "req_p104", "req_p105"]);
});

test("no birth times: a file rewritten in place to the same size, its mtime put back, isn't unchanged (its ctime moved): proved by content, and read again", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  const NB = { births: false, settleMs: SETTLE };
  writeFileSync(x, trace(101));
  utimesSync(x, 1_790_000_000, 1_790_000_000); // whole seconds: put back exactly below
  settle();
  const db = openDb(sb.db);
  expect(ingestOnce(db, roots, NB).traces).toBe(1);
  writeFileSync(x, trace(103)); // the same size, other bytes
  utimesSync(x, 1_790_000_000, 1_790_000_000);
  expect(statSync(x, { bigint: true }).mtimeNs).toBe(1_790_000_000_000_000_000n);
  settle();
  const st = ingestOnce(db, roots, NB);
  expect([st.by_stamp, st.by_content, st.traces, st.verify_bytes]).toEqual([0, 0, 1, trace(101).length]);
  expect(keys(db)).toEqual(["req_p101", "req_p103"]);
});

test("a file continued by its birth time keeps no prefix once it grows: if its birth time proves nothing later (another device), it's read again from 0, not checked against a stale hash", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  writeFileSync(x, trace(101) + "not json\n");
  settle();
  const db = openDb(sb.db);
  ingestOnce(db, roots, FAST);
  appendFileSync(x, trace(102));
  settle();
  expect(ingestOnce(db, roots, FAST).by_birth).toBe(1);
  expect(state(db)[0].prefix).toBeNull();
  const { birth } = db.query("SELECT birth FROM ingest_state").get() as any;
  db.run("UPDATE ingest_state SET birth = ?, stamp = NULL", [`${Number(birth.split(":")[0]) + 1}:${birth.split(":")[1]}`]);
  const st = ingestOnce(db, roots, FAST);
  expect([st.bad_lines, st.verify_bytes, st.lost_bytes, st.by_content]).toEqual([1, 0, 0, 0]);
});

test("a directory ingest may not list (EACCES) is an error, and nothing under it is pruned", () => {
  if (process.getuid?.() === 0) return console.log("(root lists anything: EACCES can't be tested)");
  sb = sandbox();
  const roots = [resolveRoot("bella", sb.bella)];
  const db = openDb(sb.db);
  const first = ingestOnce(db, roots);
  const sessions = (db.query("SELECT COUNT(*) n FROM session_copies").get() as any).n;
  expect(sessions).toBeGreaterThan(0);
  const dir = join(sb.bella, "sessions");
  chmodSync(dir, 0o000);
  try {
    const st = ingestOnce(db, roots);
    expect(st.errors).toBe(1);
    expect(String(meta(db, "last_error"))).toContain("EACCES");
    expect([st.pruned, (db.query("SELECT COUNT(*) n FROM session_copies").get() as any).n]).toEqual([0, sessions]);
  } finally {
    chmodSync(dir, 0o755);
  }
  expect([first.errors, ingestOnce(db, roots).errors]).toEqual([0, 0]);
});

/** Every saved offset, exactly. */
const saved = (db: any) => db.query("SELECT source, inode, offset, size, missing FROM ingest_state ORDER BY source, inode").all() as any[];
const skips = (db: any) => [Number(meta(db, "skipped_special")), Number(meta(db, "count_skipped"))];
const proved = (st: { by_birth: number; by_stamp: number; by_content: number }) => st.by_birth + st.by_stamp + st.by_content;

test("logs ingest can't reach for two passes (their directory unlistable, or listable and not searchable, or searchable and not listable, or not a directory; a file unopenable): errors, no state ages out, nothing counts lost; once they can be read, nothing is read again", () => {
  if (process.getuid?.() === 0) return console.log("(root reads anything: EACCES can't be tested)");
  sb = sandbox();
  const roots = [resolveRoot("bella", sb.bella)];
  const db = openDb(sb.db);
  ingestOnce(db, roots);
  const before = saved(db), skipped = skips(db);
  expect(before.length).toBeGreaterThanOrEqual(3); // api-log, .1, request-trace
  expect(before.some((s) => s.offset < s.size)).toBe(true); // an unfinished line: had they aged out, it would count lost
  const cache = join(sb.bella, "cache");
  for (const [what, code, shut, open] of [
    ["the cache directory unlistable (0000)", "EACCES", () => chmodSync(cache, 0o000), () => chmodSync(cache, 0o755)],
    ["the cache directory listable, not searchable (0444)", "EACCES", () => chmodSync(cache, 0o444), () => chmodSync(cache, 0o755)],
    ["the cache directory searchable, not listable (0111): its rotated generations can't be known", "EACCES", () => chmodSync(cache, 0o111), () => chmodSync(cache, 0o755)],
    ["a file where the cache directory was", "ENOTDIR", () => { renameSync(cache, cache + ".away"); writeFileSync(cache, "not a directory"); }, () => { rmSync(cache); renameSync(cache + ".away", cache); }],
    ["the api-log", "EACCES", () => chmodSync(join(cache, "api-log.jsonl"), 0o000), () => chmodSync(join(cache, "api-log.jsonl"), 0o644)],
  ] as const) {
    shut();
    try {
      for (let i = 0; i < 2; i++) {
        db.query("DELETE FROM meta WHERE key = 'last_error'").run(); // this pass's, not one before
        const st = ingestOnce(db, roots);
        expect([what, st.errors > 0, String(meta(db, "last_error")).includes(code), st.lost_bytes, skips(db)]).toEqual([what, true, true, 0, skipped]);
      }
      expect([what, saved(db)]).toEqual([what, before]);
    } finally {
      open();
    }
    const back = ingestOnce(db, roots);
    expect([what, back.errors, back.requests, back.traces, back.bad_lines, back.lost_bytes, proved(back)]).toEqual([what, 0, 0, 0, 0, 0, before.length]);
  }
  expect(Number(meta(db, "lost_bytes"))).toBe(0);
});

test("an I/O error on a log, identifying it (its status, before it counts as seen) or reading it, for two passes: reported, no state ages out, nothing counts lost; once it clears, it carries on from its offset", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  writeFileSync(x, trace(301) + trace(302) + '{"unfinish'); // ten bytes of an unfinished line
  const db = openDb(sb.db);
  expect(ingestOnce(db, roots, FAST).traces).toBe(2);
  const before = saved(db);
  expect(before.map((s) => s.size - s.offset)).toEqual([10]);
  const isX = (fd: number) => { try { return readlinkSync(`/proc/self/fd/${fd}`) === x; } catch { return false; } };
  const eio = (call: string) => Object.assign(new Error(`EIO: i/o error, ${call}`), { code: "EIO", errno: -5, syscall: call });
  const fstat = fs.fstatSync, read = fs.readSync;
  for (const [what, inject] of [
    // the bigint fstat after the open (its own fstat passes): the file isn't known as seen yet
    ["its status", () => spyOn(fs, "fstatSync").mockImplementation(((fd: number, o?: any) => { if (o?.bigint && isX(fd)) throw eio("fstat"); return fstat(fd, o); }) as any)],
    ["a read", () => spyOn(fs, "readSync").mockImplementation(((fd: number, ...a: any[]) => { if (isX(fd)) throw eio("read"); return (read as any)(fd, ...a); }) as any)],
  ] as const) {
    const spy = inject();
    try {
      for (let i = 0; i < 2; i++) {
        db.query("DELETE FROM meta WHERE key = 'last_error'").run();
        const st = ingestOnce(db, roots, FAST);
        expect([what, st.errors, String(meta(db, "last_error")).includes("EIO"), st.lost_bytes, st.traces]).toEqual([what, 1, true, 0, 0]);
      }
      expect([what, saved(db)]).toEqual([what, before]);
    } finally {
      spy.mockRestore();
    }
    const back = ingestOnce(db, roots, FAST);
    expect([what, back.errors, back.traces, back.lost_bytes, proved(back)]).toEqual([what, 0, 0, 0, 1]);
    expect([what, saved(db)]).toEqual([what, before]);
  }
  appendFileSync(x, 'ed":1}\n' + trace(303));
  const last = ingestOnce(db, roots, FAST);
  expect([last.errors, last.traces, last.bad_lines, last.lost_bytes, proved(last)]).toEqual([0, 1, 1, 0, 1]);
  expect(Number(meta(db, "lost_bytes"))).toBe(0);
});

test("a home root whose layout can't be told when the extension starts (the home listable, not searchable; or no ~/.synaps-cli and ~/.cache shut) is an error on each pass, never another layout: once it can be, its logs carry on from their offsets", () => {
  if (process.getuid?.() === 0) return console.log("(root reads anything: EACCES can't be tested)");
  for (const [what, cli, shut] of [["the home 0444", true, ""], ["~/.cache 0000, no ~/.synaps-cli", false, ".cache"]] as const) {
    sb?.done();
    sb = sandbox();
    const home = join(sb.dir, "home"), dir = join(home, shut);
    if (cli) mkdirSync(join(home, ".synaps-cli"), { recursive: true });
    mkdirSync(join(home, ".cache", "synaps"), { recursive: true });
    const x = join(home, ".cache", "synaps", "request-trace.jsonl");
    writeFileSync(x, trace(401) + trace(402) + '{"unfinish');
    const db = openDb(sb.db);
    expect([what, ingestOnce(db, [resolveRoot("bella", home)], FAST).traces]).toEqual([what, 2]);
    const before = saved(db);
    chmodSync(dir, shut ? 0o000 : 0o444);
    let roots: ReturnType<typeof resolveRoot>[];
    try {
      roots = [resolveRoot("bella", home)]; // the extension (re)starting now
      for (let i = 0; i < 2; i++) {
        db.query("DELETE FROM meta WHERE key = 'last_error'").run();
        const st = ingestOnce(db, roots, FAST);
        expect([what, st.errors > 0, String(meta(db, "last_error")).includes("EACCES"), st.lost_bytes, st.pruned]).toEqual([what, true, true, 0, 0]);
      }
      expect([what, saved(db)]).toEqual([what, before]);
    } finally {
      chmodSync(dir, 0o755);
    }
    appendFileSync(x, 'ed":1}\n' + trace(403));
    const back = ingestOnce(db, roots, FAST);
    expect([what, back.errors, back.traces, back.lost_bytes, proved(back)]).toEqual([what, 0, 1, 0, 1]);
    db.close();
  }
});
