import { test, expect, afterEach } from "bun:test";
import { appendFileSync, renameSync, writeFileSync, truncateSync, readFileSync, statSync, statfsSync, utimesSync, symlinkSync, rmSync, openSync, closeSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { openDb } from "../../telemetry/schema.ts";
import { ingestOnce, resolveRoot, parseSources, scanArchiveRefs, localRoot, Tails } from "../../telemetry/ingest.ts";
import { sandbox, FIXTURES, relaxTimeouts } from "./helpers.ts";

relaxTimeouts();

let sb: ReturnType<typeof sandbox> | null = null;
afterEach(() => { sb?.done(); sb = null; });

const counts = (db: any) => Object.fromEntries(["requests", "traces", "sessions", "workers", "worker_links", "legacy_usage", "rollup_daily", "legacy_daily"].map((t) => [t, (db.query(`SELECT COUNT(*) n FROM ${t}`).get() as any).n]));
const ids = (db: any) => (db.query("SELECT request_id FROM requests ORDER BY request_id").all() as any[]).map((r) => r.request_id);
const line = (i: number) => JSON.stringify({ ts: 1793120000000 + i, request_id: `req_new${i}`, model: "claude-opus-5-5", attempt: 1, ttft_ms: 0, total_ms: 1000, stop_reason: "end_turn", usage: { input: 1, output: 1, cache_read: 1, cache_write: 1, cache_write_5m: 1, cache_write_1h: 0 }, context: {} }) + "\n";

test("backfill counts; second pass inserts nothing (idempotent)", () => {
  sb = sandbox();
  const db = openDb(sb.db);
  const roots = [resolveRoot("bella", sb.bella), resolveRoot("jade", sb.jade)];
  const a = ingestOnce(db, roots);
  expect(a.errors).toBe(0);
  // .1: fx1-3; current: fx4, fx5+fx6 glued, fx7-9 (the unterminated fx10 is not consumed yet); jade: 101-103
  expect(ids(db)).toEqual(["req_fx1", "req_fx2", "req_fx3", "req_fx4", "req_fx5", "req_fx6", "req_fx7", "req_fx8", "req_fx9", "req_fx101", "req_fx102", "req_fx103"].sort());
  expect(a.bad_lines).toBe(2); // the broken api-log line + the non-JSON trace line
  const c1 = counts(db);
  expect(c1).toEqual({ requests: 12, traces: 2, sessions: 6, workers: 2, worker_links: 1, legacy_usage: 3, rollup_daily: 6, legacy_daily: 2 });
  const b = ingestOnce(db, roots);
  expect([b.requests, b.traces, b.legacy, b.sessions, b.workers, b.bad_lines]).toEqual([0, 0, 0, 0, 0, 0]);
  expect(counts(db)).toEqual(c1);
  // a fresh DB over the same files gets the same rows
  const db2 = openDb(join(sb.dir, "t2.db"));
  ingestOnce(db2, roots);
  expect(counts(db2)).toEqual(c1);
});

test("sessions on both hosts: data from the newest copy, host = origin; junk files skipped + counted", () => {
  sb = sandbox();
  const db = openDb(sb.db);
  ingestOnce(db, [resolveRoot("jade", sb.jade), resolveRoot("bella", sb.bella)]); // jade first: bella must still win
  // aaaa: no api-log span covers its start; bella has the request activity inside it → bella
  const s = db.query("SELECT host, cost, updated, copies FROM sessions WHERE id = '20261027-100000-aaaa'").get() as any;
  expect([s.host, s.cost, s.updated, s.copies]).toEqual(["bella", 12.5, Date.parse("2026-10-27T16:00:00Z"), 2]);
  expect((db.query("SELECT host FROM sessions WHERE id = '20260420-100000-cccc'").get() as any).host).toBe("jade");
  expect((db.query("SELECT COUNT(*) n FROM file_state WHERE status = 'skip'").get() as any).n).toBe(3); // .lock, index.jsonl, broken.json
  // the older copy changing later must not overwrite the newer winner
  const p = join(sb.jade, "sessions", "20261027-100000-aaaa.json");
  writeFileSync(p, readFileSync(p, "utf8").replace('"session_cost":11', '"session_cost":11.5'));
  ingestOnce(db, [resolveRoot("jade", sb.jade), resolveRoot("bella", sb.bella)]);
  expect((db.query("SELECT cost FROM sessions WHERE id = '20261027-100000-aaaa'").get() as any).cost).toBe(12.5);
});

test("partial last line waits for its newline; appends picked up", () => {
  sb = sandbox();
  const db = openDb(sb.db);
  const roots = [resolveRoot("bella", sb.bella)];
  ingestOnce(db, roots);
  const p = join(sb.bella, "cache", "api-log.jsonl");
  // finish the dangling fx10 record
  const tail = readFileSync(p, "utf8").split("\n").at(-1)!;
  const rest = JSON.stringify({ ts: 1793120760000, request_id: "req_fx10", model: "claude-opus-5-5", attempt: 1, ttft_ms: 0, total_ms: 3000, stop_reason: "tool_use", usage: { input: 10, output: 100, cache_read: 90000, cache_write: 1000, cache_write_5m: 1000, cache_write_1h: 0, hit_pct: 0 }, context: { messages: 3, tools: 20, system_bytes: 2000, breakpoints: [2] } }).slice(tail.length);
  appendFileSync(p, rest + "\n" + line(1));
  const st = ingestOnce(db, roots);
  expect(st.requests).toBe(2);
  expect(st.bad_lines).toBe(0);
  expect(ids(db)).toContain("req_fx10");
  expect(ids(db)).toContain("req_new1");
});

test("rotation (rename X → X.1, fresh X): the old file is finished, the new one read from 0", () => {
  sb = sandbox();
  const db = openDb(sb.db);
  const roots = [resolveRoot("bella", sb.bella)];
  ingestOnce(db, roots);
  const p = join(sb.bella, "cache", "api-log.jsonl");
  appendFileSync(p, "\n" + line(2)); // terminates fx10's fragment (malformed) and adds an unread record
  renameSync(p, p + ".1"); // Synaps' rotation: rename, then a fresh file
  writeFileSync(p, line(3) + line(4));
  const st = ingestOnce(db, roots);
  expect(st.requests).toBe(3);
  for (const id of ["req_new2", "req_new3", "req_new4"]) expect(ids(db)).toContain(id);
  // state follows inodes: exactly the two live generations remain, both fully consumed
  const rows = db.query("SELECT path, offset, size FROM ingest_state WHERE source = 'bella:api-log' AND missing = 0 ORDER BY path").all() as any[];
  expect(rows.length).toBe(2); // + the vanished generation, kept one more pass (see the race test)
  for (const r of rows) expect(r.offset).toBe(r.size);
  expect(ingestOnce(db, roots).requests).toBe(0);
});

test("truncation / replacement restarts at 0 (rows are deduped)", () => {
  sb = sandbox();
  const db = openDb(sb.db);
  const roots = [resolveRoot("bella", sb.bella)];
  ingestOnce(db, roots);
  const p = join(sb.bella, "cache", "api-log.jsonl");
  truncateSync(p, 0);
  writeFileSync(p, line(5));
  const st = ingestOnce(db, roots);
  expect(st.requests).toBe(1);
  expect(st.errors).toBe(0);
  // same size, different head → replaced, re-read
  writeFileSync(p, line(6));
  expect(ingestOnce(db, roots).requests).toBe(1);
});

test("unchanged whole files are not re-read; touched ones are", () => {
  sb = sandbox();
  const db = openDb(sb.db);
  const roots = [resolveRoot("bella", sb.bella)];
  ingestOnce(db, roots);
  expect(ingestOnce(db, roots).sessions).toBe(0);
  const p = join(sb.bella, "sessions", "20261027-100000-aaaa.json");
  const t = statSync(p).mtime;
  writeFileSync(p, readFileSync(p, "utf8").replace('"updated_at":"2026-10-27T16:00:00Z"', '"updated_at":"2026-10-27T17:00:00Z"'));
  utimesSync(p, t, new Date(t.getTime() + 5000));
  expect(ingestOnce(db, roots).sessions).toBe(1);
});

test("sources never written: sizes and mtimes unchanged by ingest", () => {
  sb = sandbox();
  const files = ["cache/api-log.jsonl", "cache/api-log.jsonl.1", "cache/request-trace.jsonl", "sessions/20261027-100000-aaaa.json", "logs/synaps.log.2026-05-01"].map((f) => join(sb!.bella, f));
  const before = files.map((f) => { const s = statSync(f); return [s.size, s.mtimeMs, s.ino]; });
  ingestOnce(openDb(sb.db), [resolveRoot("bella", sb.bella)]);
  expect(files.map((f) => { const s = statSync(f); return [s.size, s.mtimeMs, s.ino]; })).toEqual(before);
});

test("missing roots are harmless; telemetry_sources parsing", () => {
  sb = sandbox();
  const st = ingestOnce(openDb(sb.db), [resolveRoot("ghost", join(sb.dir, "nope"))]);
  expect(st.errors).toBe(0);
  expect(st.requests).toBe(0);
  const r = parseSources(`jade=${sb.jade}, lab = /x/y ; bad`);
  expect(r.map((x) => [x.host, x.cacheDir])).toEqual([["jade", join(sb.jade, "cache")], ["lab", "/x/y/cache"]]);
});

test("rotation landing mid-pass: the briefly unseen generation keeps its offset (no re-read)", () => {
  sb = sandbox();
  const db = openDb(sb.db);
  const roots = [resolveRoot("bella", sb.bella)];
  ingestOnce(db, roots);
  const p = join(sb.bella, "cache", "api-log.jsonl");
  // The pass misses .1 (as if it were rotated away between our two reads)…
  renameSync(p + ".1", join(sb.dir, "parked"));
  expect(ingestOnce(db, roots).requests).toBe(0);
  expect((db.query("SELECT missing FROM ingest_state WHERE path = ?").get(p + ".1") as any).missing).toBe(1);
  // …and it is back next pass: resumed from its offset, nothing re-read, nothing lost.
  renameSync(join(sb.dir, "parked"), p + ".1");
  appendFileSync(p + ".1", line(7));
  const st = ingestOnce(db, roots);
  expect([st.requests, st.bad_lines, st.lost_bytes]).toEqual([1, 0, 0]);
});

test("double rotation between passes: the unread tail is counted in lost_bytes", () => {
  sb = sandbox();
  const db = openDb(sb.db);
  const roots = [resolveRoot("bella", sb.bella)];
  ingestOnce(db, roots);
  const p = join(sb.bella, "cache", "api-log.jsonl");
  const unread = "\n" + line(8); // terminates the fx10 fragment + one new record, never read
  appendFileSync(p, unread);
  renameSync(p, p + ".1"); // rotation 1 (the old .1 is replaced)
  writeFileSync(p, line(9));
  renameSync(p, p + ".1"); // rotation 2: the generation holding the unread tail is gone
  writeFileSync(p, line(10));
  const st2 = ingestOnce(db, roots);
  const st3 = ingestOnce(db, roots); // 2nd pass without it → state dropped, loss counted
  // a lower bound: the bytes we last saw unread (the dangling fx10 fragment); later appends were never seen
  const tailBytes = Buffer.byteLength(readFileSync(join(FIXTURES, "bella/cache/api-log.jsonl"), "utf8").split("\n").at(-1)!);
  expect(tailBytes).toBeGreaterThan(0);
  // Counted once, in pass 2 or 3 depending on the filesystem: ext4 gives the fresh file the dropped
  // generation's inode (found replaced in pass 2), tmpfs doesn't (its state dropped in pass 3).
  expect(st2.lost_bytes + st3.lost_bytes).toBe(tailBytes);
  expect(Number((db.query("SELECT value FROM meta WHERE key = 'lost_bytes'").get() as any).value)).toBe(tailBytes);
  expect(ids(db)).toContain("req_new9");
  expect(ids(db)).not.toContain("req_new8");
});

test("chunk boundaries: any chunk size (incl. lines longer than a chunk) yields the same rows", () => {
  sb = sandbox();
  const roots = [resolveRoot("bella", sb.bella), resolveRoot("jade", sb.jade)];
  const ref = openDb(join(sb.dir, "ref.db"));
  ingestOnce(ref, roots);
  const dump = (db: any) => JSON.stringify([
    db.query("SELECT request_id, cost FROM requests ORDER BY 1").all(),
    db.query("SELECT key FROM traces ORDER BY 1").all(),
    db.query("SELECT file, off, ts FROM legacy_usage ORDER BY 1, 2").all(),
    db.query("SELECT host, proc, handle, session_id FROM worker_links ORDER BY 1, 2, 3").all(),
    db.query("SELECT id, host, grain FROM sessions ORDER BY 1").all(),
  ]);
  for (const chunk of [1, 7, 64, 333, 4096]) {
    const db = openDb(join(sb.dir, `c${chunk}.db`));
    const st = ingestOnce(db, roots, { chunk, headBytes: 256 });
    expect(st.bad_lines).toBe(2);
    expect(dump(db)).toBe(dump(ref));
  }
}, 60_000);

test("archive_path scan across chunk edges finds every reference once", () => {
  sb = sandbox();
  const p = join(sb.dir, "big.json");
  const ref = (i: number) => `{\\"archive_path\\":\\"/home/x/.synaps-cli/subagent-history/9-p/sa_${i}.json\\"}`;
  let body = '{"id":"s","created_at":"2026-10-27T14:00:00Z","api_messages":[';
  for (let i = 1; i <= 40; i++) body += `"${"x".repeat(i * 37)}${ref(i)}",`;
  writeFileSync(p, body + '"end"]}');
  for (const chunk of [1, 5, 100, 1000, 1 << 20]) {
    const fd = openSync(p, "r");
    const refs = scanArchiveRefs(fd, chunk).map((r) => r[1]).sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)));
    closeSync(fd);
    expect(refs).toEqual(Array.from({ length: 40 }, (_, i) => `sa_${i + 1}`));
  }
});

test("symlinks and FIFOs are skipped, never followed or opened blocking", () => {
  sb = sandbox();
  const outside = join(sb.dir, "outside.json");
  writeFileSync(outside, readFileSync(join(sb.jade, "sessions", "20260420-100000-cccc.json"), "utf8").replace("cccc", "zzzz"));
  symlinkSync(outside, join(sb.bella, "sessions", "20260101-000000-zzzz.json"));
  spawnSync("mkfifo", [join(sb.bella, "sessions", "20260101-000000-fifo.json")]);
  // the api-log itself as a FIFO and the trace as a symlink
  const p = join(sb.bella, "cache", "api-log.jsonl");
  renameSync(p, join(sb.dir, "api-log.real"));
  spawnSync("mkfifo", [p]);
  const tr = join(sb.bella, "cache", "request-trace.jsonl");
  renameSync(tr, join(sb.dir, "trace.real"));
  symlinkSync(join(sb.dir, "trace.real"), tr);
  const db = openDb(sb.db);
  const t0 = Date.now();
  const st = ingestOnce(db, [resolveRoot("bella", sb.bella)]);
  expect(Date.now() - t0).toBeLessThan(5000); // did not block on the FIFO
  expect(st.errors).toBe(0);
  expect((db.query("SELECT COUNT(*) n FROM sessions WHERE id LIKE '%zzzz'").get() as any).n).toBe(0);
  expect((db.query("SELECT COUNT(*) n FROM traces").get() as any).n).toBe(0);
  expect(ids(db)).toEqual(["req_fx1", "req_fx2", "req_fx3"]); // only the regular .1
  const skipped = Number((db.query("SELECT value FROM meta WHERE key = 'count_skipped'").get() as any).value) + Number((db.query("SELECT value FROM meta WHERE key = 'skipped_special'").get() as any).value);
  expect(skipped).toBe(3 + 2 + 2); // .lock, index.jsonl, broken.json + symlink + fifo (sessions) + fifo + symlink (streams)
});

test("deleted session and worker files are pruned", () => {
  sb = sandbox();
  const db = openDb(sb.db);
  const roots = [resolveRoot("bella", sb.bella), resolveRoot("jade", sb.jade)];
  ingestOnce(db, roots);
  rmSync(join(sb.bella, "sessions", "20260501-100000-bbbb.json"));
  rmSync(join(sb.bella, "sessions", "20261027-100000-aaaa.json")); // jade still has a copy
  rmSync(join(sb.bella, "subagent-history", "1-abc", "sa_2.json"));
  const st = ingestOnce(db, roots);
  expect(st.pruned).toBe(3);
  expect((db.query("SELECT COUNT(*) n FROM sessions WHERE id = '20260501-100000-bbbb'").get() as any).n).toBe(0);
  const a = db.query("SELECT host, copies, cost FROM sessions WHERE id = '20261027-100000-aaaa'").get() as any;
  expect([a.host, a.copies, a.cost]).toEqual(["jade", 1, 11]);
  expect((db.query("SELECT COUNT(*) n FROM worker_links WHERE host = 'bella'").get() as any).n).toBe(0);
  expect((db.query("SELECT COUNT(*) n FROM workers").get() as any).n).toBe(1);
});

test("profile-aware local root (sessions + logs per profile; api-log and subagents shared)", () => {
  const d = localRoot("bella", null), p = localRoot("bella", "webproto");
  expect(p.sessionsDir).toBe(join(d.logsDir, "webproto", "sessions"));
  expect(p.logsDir).toBe(join(d.logsDir, "webproto"));
  expect([p.cacheDir, p.subagentsDir]).toEqual([d.cacheDir, d.subagentsDir]);
});

// ── generations and inode reuse ────────────────────────────────────────────────────────────
// Ingest knows a generation by (source, inode). ext4 hands a freed inode straight to the next
// file created in the directory, so after a rotation the fresh log can sit on the inode of the
// generation that was just dropped. Trace records of one runtime session share their first 64
// bytes (schema + session id), and same-shape records have the same length: neither the head
// nor the size tells the generations apart. The tests below put the store in that state
// directly (`reuse`), so they don't depend on the filesystem; the last one rotates for real on
// the checkout's own filesystem (ext4 here and on CI).

const FX_TRACE = readFileSync(join(FIXTURES, "bella/cache/request-trace.jsonl"), "utf8").split("\n")[0];
/** A fixture trace record with its ids changed (all after byte 64): same head, same length. */
const trace = (n: number, session = "session-1-1793116800000") => {
  expect(n).toBeGreaterThanOrEqual(100);
  expect(n).toBeLessThan(1000);
  return FX_TRACE.replace('"turn-1-1"', `"turn-1-${n}"`).replace('"req-1-1"', `"req-1-${n}"`).replace('"req_fx1"', `"req_p${n}"`).replace("session-1-1793116800000", session) + "\n";
};
const keys = (db: any) => (db.query("SELECT key FROM traces ORDER BY key").all() as any[]).map((r) => r.key);
const TRACES = "bella:request-trace";
/** A root holding nothing but a request-trace log. */
function traceRoot(dir: string) {
  const root = join(dir, "t");
  mkdirSync(join(root, "cache"), { recursive: true });
  return { roots: [resolveRoot("bella", root)], x: join(root, "cache", "request-trace.jsonl") };
}
/** Replace `x` with a new file (a new inode) holding `text`. */
function newGeneration(x: string, text: string) {
  writeFileSync(x + ".new", text);
  renameSync(x + ".new", x);
}
/** Make the store's state for inode `old` the state of `x`'s inode: what ingest sees when the
 *  filesystem gives the new generation the old one's inode. */
function reuse(db: any, old: number, x: string) {
  const r = db.query("UPDATE ingest_state SET inode = ? WHERE source = ? AND inode = ?").run(statSync(x).ino, TRACES, old);
  expect(r.changes).toBe(1);
}

test("inode reuse, the same first 64 bytes, the same size: the new generation is read, exactly once, after a reopen too", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  expect(trace(101).slice(0, 64)).toBe(trace(103).slice(0, 64));
  expect(trace(101).length).toBe(trace(103).length);
  writeFileSync(x, trace(101));
  let db = openDb(sb.db);
  expect(ingestOnce(db, roots).traces).toBe(1);
  const old = statSync(x).ino;
  newGeneration(x, trace(103));
  reuse(db, old, x);
  const st = ingestOnce(db, roots);
  expect(keys(db)).toEqual(["req_p101", "req_p103"]);
  expect([st.traces, st.lost_bytes]).toEqual([1, 0]);
  db.close();
  db = openDb(sb.db);
  const again = ingestOnce(db, roots);
  expect([again.traces, again.bad_lines, again.lost_bytes]).toEqual([0, 0, 0]);
  expect(keys(db)).toEqual(["req_p101", "req_p103"]);
});

test("inode reuse, the same first 64 bytes, a larger file: every record of the new generation is read", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  writeFileSync(x, trace(101));
  const db = openDb(sb.db);
  ingestOnce(db, roots);
  const old = statSync(x).ino;
  newGeneration(x, trace(103) + trace(104));
  reuse(db, old, x);
  expect(ingestOnce(db, roots).traces).toBe(2);
  expect(keys(db)).toEqual(["req_p101", "req_p103", "req_p104"]);
});

test("inode reuse with an unread fragment left in the old generation: counted lost once, whether the head changed or not", () => {
  for (const session of ["session-2-1793116900000", "session-1-1793116800000"]) {
    sb = sandbox();
    const { roots, x } = traceRoot(sb.dir);
    const frag = trace(102).slice(0, 200); // a record still being written: never consumed
    writeFileSync(x, trace(101) + frag);
    const db = openDb(sb.db);
    expect(ingestOnce(db, roots).traces).toBe(1);
    const old = statSync(x).ino;
    newGeneration(x, trace(105, session) + trace(106, session));
    reuse(db, old, x);
    const st = ingestOnce(db, roots);
    expect([session, st.traces, st.lost_bytes]).toEqual([session, 2, 200]);
    expect(ingestOnce(db, roots).lost_bytes).toBe(0);
    expect(Number((db.query("SELECT value FROM meta WHERE key = 'lost_bytes'").get() as any).value)).toBe(200);
    expect(keys(db)).toEqual(["req_p101", "req_p105", "req_p106"]);
    sb.done();
    sb = null;
  }
});

test("a generation gone for two passes (its inode never reused): its unread fragment is counted once, when its state is dropped", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  writeFileSync(x, trace(101) + trace(102).slice(0, 150));
  const db = openDb(sb.db);
  ingestOnce(db, roots);
  renameSync(x, join(sb.dir, "parked")); // out of the source, still allocated: nothing can take its inode
  const a = ingestOnce(db, roots);
  const b = ingestOnce(db, roots);
  const c = ingestOnce(db, roots);
  expect([a.lost_bytes, b.lost_bytes, c.lost_bytes]).toEqual([0, 150, 0]);
  expect((db.query("SELECT COUNT(*) n FROM ingest_state WHERE source = ?").get(TRACES) as any).n).toBe(0);
});

test("a generation that grew, or was rotated to .1, is continued from its offset, not read again", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  writeFileSync(x, trace(101) + "not json\n" + trace(102));
  const db = openDb(sb.db);
  expect([ingestOnce(db, roots).bad_lines]).toEqual([1]);
  appendFileSync(x, trace(103));
  const grew = ingestOnce(db, roots);
  expect([grew.traces, grew.bad_lines]).toEqual([1, 0]); // a re-read would count the bad line again
  appendFileSync(x, trace(104));
  renameSync(x, x + ".1");
  writeFileSync(x, trace(105));
  const rotated = ingestOnce(db, roots);
  expect([rotated.traces, rotated.bad_lines, rotated.lost_bytes]).toEqual([2, 0, 0]);
  expect(keys(db)).toEqual(["req_p101", "req_p102", "req_p103", "req_p104", "req_p105"]);
});

test("state from before generation fingerprints (an upgraded store) is not trusted: the file is read again from 0, nothing counted lost", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  writeFileSync(x, trace(101) + "not json\n" + trace(102).slice(0, 90)); // a fragment: was it lost? can't be told
  const db = openDb(sb.db);
  ingestOnce(db, roots);
  const old = statSync(x).ino;
  // the old version skipped this generation: it took the reused inode's offset as its own
  newGeneration(x, trace(103) + "not json\n");
  reuse(db, old, x);
  db.run("UPDATE ingest_state SET prefix = NULL");
  const st = ingestOnce(db, roots);
  expect([st.traces, st.bad_lines, st.lost_bytes]).toEqual([1, 1, 0]); // recovered, by a read from 0
  expect(keys(db)).toEqual(["req_p101", "req_p103"]);
  const next = ingestOnce(db, roots);
  expect([next.traces, next.bad_lines]).toEqual([0, 0]); // fingerprinted now: continued, not re-read
});

test("records that end alike (no provider id, as codex traces) are told apart", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  const bare = (n: number) => trace(n).replace(`"provider_request_id":"req_p${n}",`, `"provider_request_id":null,`);
  expect(bare(101).slice(-120)).toBe(bare(103).slice(-120)); // the same last 120 bytes
  expect(bare(101).slice(0, 64)).toBe(bare(103).slice(0, 64));
  expect(bare(101).length).toBe(bare(103).length);
  writeFileSync(x, bare(101));
  const db = openDb(sb.db);
  expect(ingestOnce(db, roots).traces).toBe(1);
  const old = statSync(x).ino;
  newGeneration(x, bare(103));
  reuse(db, old, x);
  expect(ingestOnce(db, roots).traces).toBe(1);
  expect((db.query("SELECT local_request_id FROM traces ORDER BY local_request_id").all() as any[]).map((r) => r.local_request_id)).toEqual(["req-1-101", "req-1-103"]);
});

test("a generation that differs only in its first record (the same last 4 KiB) is read again", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  const rest = Array.from({ length: 12 }, (_, i) => trace(110 + i)).join("");
  expect(rest.length).toBeGreaterThan(4096);
  writeFileSync(x, trace(101) + rest);
  const db = openDb(sb.db);
  expect(ingestOnce(db, roots).traces).toBe(13);
  const old = statSync(x).ino;
  newGeneration(x, trace(150, "session-9-1793116999999") + rest); // another first record, the same last 4 KiB
  reuse(db, old, x);
  const st = ingestOnce(db, roots);
  expect([st.traces, st.lost_bytes]).toEqual([1, 0]);
  expect(keys(db)).toContain("req_p150");
});

/** A long trace record of a valid shape (review round 2's probe): the fixture with its ids and
 *  send time changed, a null provider id and 100 network retries. The ids sit between the first
 *  64 bytes and the last 4 KiB, so two of these differ nowhere a sample of either end looks. */
const longTrace = (n: number) => {
  const d = JSON.parse(FX_TRACE);
  d.turn_id = `turn-1-${n}`;
  d.request_id = `req-probe-${n}`;
  d.outcome.timings.send_start_unix_ms = 1793116797000 + n * 1000;
  d.outcome.retries = Array.from({ length: 100 }, (_, i) => ({ attempt: i + 1, class: "network", delay_ms: 64000 }));
  d.outcome.provider_request_id = null;
  d.outcome.stop_reason = "end_turn";
  return JSON.stringify(d) + "\n";
};
const probeIds = (db: any) => (db.query("SELECT local_request_id FROM traces ORDER BY local_request_id").all() as any[]).map((r) => r.local_request_id);
/** Same length, the same first 64 bytes and the same last 4 KiB: only the middle tells them apart. */
function alikeAtTheEnds(a: string, b: string) {
  expect(a.length).toBe(b.length);
  expect(a.length).toBeGreaterThan(64 + 4096);
  expect(a.slice(0, 64)).toBe(b.slice(0, 64));
  expect(a.slice(-4096)).toBe(b.slice(-4096));
  expect(a).not.toBe(b);
}

test("a generation that differs only between its first 64 bytes and its last 4 KiB (long records, null provider id) is read, once, after a reopen too", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  alikeAtTheEnds(longTrace(101), longTrace(103));
  writeFileSync(x, longTrace(101));
  let db = openDb(sb.db);
  expect(ingestOnce(db, roots).traces).toBe(1);
  const old = statSync(x).ino;
  newGeneration(x, longTrace(103));
  reuse(db, old, x);
  const st = ingestOnce(db, roots);
  expect([st.traces, st.lost_bytes]).toEqual([1, 0]);
  expect(probeIds(db)).toEqual(["req-probe-101", "req-probe-103"]);
  db.close();
  db = openDb(sb.db);
  const again = ingestOnce(db, roots);
  expect([again.traces, again.bad_lines, again.lost_bytes]).toEqual([0, 0, 0]);
  expect(probeIds(db)).toEqual(["req-probe-101", "req-probe-103"]);
});

test("several records: the same first record and the same trailing records around a changed middle one is another generation", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  const ends = Array.from({ length: 8 }, (_, i) => trace(120 + i)).join(""); // over 4 KiB, the same in both
  const a = trace(101) + trace(102) + ends, b = trace(101) + trace(150) + ends;
  alikeAtTheEnds(a, b);
  writeFileSync(x, a);
  const db = openDb(sb.db);
  expect(ingestOnce(db, roots).traces).toBe(10);
  const old = statSync(x).ino;
  newGeneration(x, b);
  reuse(db, old, x);
  const st = ingestOnce(db, roots);
  expect([st.traces, st.lost_bytes]).toEqual([1, 0]);
  expect(keys(db)).toContain("req_p150");
  expect(keys(db).length).toBe(11);
});

test("a larger replacement, alike at both ends of the old offset: its middle and everything after are read", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  writeFileSync(x, longTrace(101));
  const db = openDb(sb.db);
  ingestOnce(db, roots);
  const old = statSync(x).ino;
  newGeneration(x, longTrace(103) + longTrace(104) + trace(105));
  reuse(db, old, x);
  const st = ingestOnce(db, roots);
  expect([st.traces, st.lost_bytes]).toEqual([3, 0]);
  expect(probeIds(db)).toEqual(["req-1-105", "req-probe-101", "req-probe-103", "req-probe-104"]);
});

// The checkout's filesystem, not TMPDIR (tmpfs here): the case the review reproduced on ext4.
const DISK = join(import.meta.dir, "..", "..", ".test-disk");
const EXT4 = 0xef53;

test("real rotations on the checkout's filesystem: a fresh log on a reused inode is read (ext4 reuses it)", () => {
  mkdirSync(DISK, { recursive: true });
  // ext4 usually hands the freed inode straight back, but a file created meanwhile by anything
  // else on the filesystem can take it first: try until it happens; every try must read all
  let tries = 0, reused = 0;
  for (; tries < 25 && !reused; tries++) {
    const dir = mkdtempSync(join(DISK, "ingest-"));
    try {
      const { roots, x } = traceRoot(dir);
      const db = openDb(join(dir, "t.db"));
      writeFileSync(x, trace(101));
      ingestOnce(db, roots);
      const first = statSync(x).ino;
      renameSync(x, x + ".1"); // rotation 1
      writeFileSync(x, trace(102));
      renameSync(x, x + ".1"); // rotation 2: record 1's generation is dropped, its inode freed
      writeFileSync(x, trace(103)); // …and on ext4 the fresh log usually gets that inode
      if (statSync(x).ino === first) reused++;
      expect(ingestOnce(db, roots).traces).toBe(2);
      expect(keys(db)).toEqual(["req_p101", "req_p102", "req_p103"]);
      db.close();
      const again = openDb(join(dir, "t.db"));
      expect(ingestOnce(again, roots).traces).toBe(0);
      expect(keys(again)).toEqual(["req_p101", "req_p102", "req_p103"]);
      again.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (statfsSync(DISK).type === EXT4) expect(reused).toBe(1); // the case was met, not skipped
  else console.log(`(not ext4: ${tries} tries, the inode reused in ${reused})`);
});

test("real rotations, long records alike at both ends: the generation on the reused inode is read (the review's ext4 probe)", () => {
  mkdirSync(DISK, { recursive: true });
  let tries = 0, reused = 0;
  for (; tries < 25 && !reused; tries++) {
    const dir = mkdtempSync(join(DISK, "ingest-"));
    try {
      const { roots, x } = traceRoot(dir);
      const db = openDb(join(dir, "t.db"));
      writeFileSync(x, longTrace(101));
      ingestOnce(db, roots);
      const first = statSync(x).ino;
      renameSync(x, x + ".1");
      writeFileSync(x, longTrace(102));
      renameSync(x, x + ".1");
      writeFileSync(x, longTrace(103));
      if (statSync(x).ino === first) reused++;
      expect(ingestOnce(db, roots).traces).toBe(2);
      expect(probeIds(db)).toEqual(["req-probe-101", "req-probe-102", "req-probe-103"]);
      db.close();
      const again = openDb(join(dir, "t.db"));
      expect(ingestOnce(again, roots).traces).toBe(0);
      expect(probeIds(again)).toEqual(["req-probe-101", "req-probe-102", "req-probe-103"]);
      again.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (statfsSync(DISK).type === EXT4) expect(reused).toBe(1);
  else console.log(`(not ext4: ${tries} tries, the inode reused in ${reused})`);
});

// Held between passes (Tails): what the worker does. A file held open is never freed, so its
// inode can't be given to another file; the content proof is then needed only by a new worker.

/** The files this process has open under `dir`. */
const openUnder = (dir: string) => readdirSync("/proc/self/fd").map((f) => { try { return readlinkSync(`/proc/self/fd/${f}`); } catch { return ""; } }).filter((l) => l.startsWith(dir + "/"));

test("held between passes: a rotated-away generation's inode is never reused while held, and every record is read (real rotations)", () => {
  mkdirSync(DISK, { recursive: true });
  for (let i = 0; i < 10; i++) {
    const dir = mkdtempSync(join(DISK, "held-"));
    const tails = new Tails();
    try {
      const { roots, x } = traceRoot(dir);
      const db = openDb(join(dir, "t.db"));
      writeFileSync(x, longTrace(101));
      ingestOnce(db, roots, { tails });
      const first = statSync(x).ino;
      renameSync(x, x + ".1");
      writeFileSync(x, longTrace(102));
      renameSync(x, x + ".1"); // record 1's generation unlinked: held, so not freed
      writeFileSync(x, longTrace(103));
      expect(statSync(x).ino).not.toBe(first);
      const st = ingestOnce(db, roots, { tails });
      expect([st.traces, st.verify_bytes, st.lost_bytes]).toEqual([2, 0, 0]);
      expect(probeIds(db)).toEqual(["req-probe-101", "req-probe-102", "req-probe-103"]);
      expect(openUnder(join(dir, "t")).filter((l) => l.endsWith(" (deleted)")).length).toBe(1); // pinned while its state is kept…
      ingestOnce(db, roots, { tails });
      expect(openUnder(join(dir, "t")).filter((l) => l.endsWith(" (deleted)")).length).toBe(0); // …let go when it's dropped
      db.close();
    } finally {
      tails.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("held: a generation that grew is continued without reading it again; a new worker proves it by content, once", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  writeFileSync(x, trace(101) + "not json\n");
  const db = openDb(sb.db);
  const tails = new Tails();
  try {
    expect(ingestOnce(db, roots, { tails }).bad_lines).toBe(1);
    appendFileSync(x, trace(102));
    const held = ingestOnce(db, roots, { tails });
    expect([held.traces, held.bad_lines, held.verify_bytes]).toEqual([1, 0, 0]);
  } finally {
    tails.close();
  }
  const fresh = new Tails(); // the worker replaced: nothing held
  try {
    const first = ingestOnce(db, roots, { tails: fresh });
    expect([first.traces, first.bad_lines, first.lost_bytes, first.verify_bytes]).toEqual([0, 0, 0, statSync(x).size]);
    appendFileSync(x, trace(103));
    const next = ingestOnce(db, roots, { tails: fresh });
    expect([next.traces, next.bad_lines, next.verify_bytes]).toEqual([1, 0, 0]);
  } finally {
    fresh.close();
  }
});

test("open files: a pass without Tails leaves none; with Tails one per generation, all let go by close()", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  writeFileSync(x + ".1", trace(101));
  writeFileSync(x, trace(102));
  const db = openDb(sb.db);
  ingestOnce(db, roots);
  expect(openUnder(join(sb.dir, "t"))).toEqual([]);
  const tails = new Tails();
  ingestOnce(db, roots, { tails });
  ingestOnce(db, roots, { tails });
  expect(openUnder(join(sb.dir, "t")).sort()).toEqual([x, x + ".1"]);
  expect(tails.size).toBe(2);
  tails.close();
  expect(openUnder(join(sb.dir, "t"))).toEqual([]);
});

test("held: let go when its state is dropped (gone two passes), or when no pass looks at its source", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  writeFileSync(x, trace(101));
  const db = openDb(sb.db);
  const tails = new Tails();
  try {
    ingestOnce(db, roots, { tails });
    renameSync(x, join(sb.dir, "parked"));
    ingestOnce(db, roots, { tails });
    expect(tails.size).toBe(1); // unseen once: kept (it can come back under another name)
    ingestOnce(db, roots, { tails });
    expect(tails.size).toBe(0);
    renameSync(join(sb.dir, "parked"), x);
    ingestOnce(db, roots, { tails });
    expect(tails.size).toBe(1);
    ingestOnce(db, [], { tails }); // the root gone from the config
    expect(tails.size).toBe(0);
  } finally {
    tails.close();
  }
});

test("held, but cut below its offset (truncated in place): read again from 0, the unread counted lost", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  const frag = trace(102).slice(0, 150);
  writeFileSync(x, trace(101) + trace(104) + frag);
  const db = openDb(sb.db);
  const tails = new Tails();
  try {
    ingestOnce(db, roots, { tails });
    const ino = statSync(x).ino;
    truncateSync(x, 0);
    appendFileSync(x, trace(105));
    expect(statSync(x).ino).toBe(ino);
    const st = ingestOnce(db, roots, { tails });
    expect([st.traces, st.lost_bytes]).toEqual([1, 150]);
    expect(keys(db)).toEqual(["req_p101", "req_p104", "req_p105"]);
  } finally {
    tails.close();
  }
});

test("held, but the store's state isn't what we hold (another writer, an older store): the store's state decides", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  writeFileSync(x, trace(101) + "not json\n");
  const db = openDb(sb.db);
  const tails = new Tails();
  try {
    ingestOnce(db, roots, { tails });
    db.run("UPDATE ingest_state SET prefix = NULL"); // no proof: read again from 0, nothing lost
    expect([ingestOnce(db, roots, { tails }).bad_lines, ingestOnce(db, roots, { tails }).bad_lines]).toEqual([1, 0]);
    const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"; // SHA-256 of nothing
    db.run("UPDATE ingest_state SET offset = 0, prefix = ?", [empty]); // offset 0: proved, from 0
    const st = ingestOnce(db, roots, { tails });
    expect([st.bad_lines, st.lost_bytes]).toEqual([1, 0]);
  } finally {
    tails.close();
  }
});

test("held on another device proves nothing: the file is proved by content", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  writeFileSync(x, longTrace(101));
  const db = openDb(sb.db);
  const tails = new Tails();
  try {
    ingestOnce(db, roots, { tails });
    const old = statSync(x).ino;
    const h = tails.get(TRACES, old)!;
    newGeneration(x, longTrace(103));
    reuse(db, old, x);
    // a held file with the new file's inode number, on another device
    const other = join(sb.dir, "elsewhere");
    writeFileSync(other, "");
    tails.set(TRACES, statSync(x).ino, { ...h, fd: openSync(other, "r"), dev: h.dev + 1 });
    const st = ingestOnce(db, roots, { tails });
    expect([st.traces, st.lost_bytes]).toEqual([1, 0]);
    expect(probeIds(db)).toEqual(["req-probe-101", "req-probe-103"]);
    expect(openUnder(sb.dir)).not.toContain(other); // let go, not leaked
  } finally {
    tails.close();
  }
});

test("a pass that commits as it goes (over 5,000 lines): the saved prefix is the hash of what the last commit covers", () => {
  sb = sandbox();
  const root = join(sb.dir, "big");
  mkdirSync(join(root, "cache"), { recursive: true });
  const p = join(root, "cache", "api-log.jsonl");
  writeFileSync(p, "not json\n" + Array.from({ length: 12_000 }, (_, i) => line(i)).join(""));
  const roots = [resolveRoot("big", root)];
  const db = openDb(sb.db);
  expect(ingestOnce(db, roots).requests).toBe(12_000);
  const fresh = ingestOnce(db, roots); // proved by content: a re-read would count the bad line again
  expect([fresh.requests, fresh.bad_lines, fresh.lost_bytes, fresh.verify_bytes]).toEqual([0, 0, 0, statSync(p).size]);
});

test("a pass that fails while reading a held file lets it go: the saved prefix stays the hash of what its offset covers", () => {
  sb = sandbox();
  const { roots, x } = traceRoot(sb.dir);
  writeFileSync(x, trace(101) + "not json\n");
  const db = openDb(sb.db);
  const refuse = () => db.run("CREATE TEMP TRIGGER no_traces BEFORE INSERT ON main.traces BEGIN SELECT RAISE(ABORT, 'refused'); END");
  refuse();
  expect(ingestOnce(db, roots).errors).toBe(1); // without Tails: the file isn't left open
  expect(openUnder(join(sb.dir, "t"))).toEqual([]);
  db.run("DROP TRIGGER no_traces");
  const tails = new Tails();
  try {
    ingestOnce(db, roots, { tails });
    appendFileSync(x, trace(102));
    refuse();
    const failed = ingestOnce(db, roots, { tails });
    expect([failed.errors, failed.traces]).toEqual([1, 0]);
    expect(tails.size).toBe(0);
    db.run("DROP TRIGGER no_traces");
    const st = ingestOnce(db, roots, { tails });
    expect([st.traces, st.bad_lines]).toEqual([1, 0]);
  } finally {
    tails.close();
  }
  const fresh = ingestOnce(db, roots); // a new worker: the saved prefix must match the file
  expect([fresh.traces, fresh.bad_lines, fresh.lost_bytes, fresh.verify_bytes]).toEqual([0, 0, 0, statSync(x).size]);
});
