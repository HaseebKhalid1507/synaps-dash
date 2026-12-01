// The extension wiring: config → store → ingest in a worker process → queries, off the main thread.
import { test, expect } from "bun:test";
import { writeFileSync, readFileSync, readdirSync, readlinkSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { startTelemetry, telemetryConfig, defaultDbPath } from "../../telemetry/extension.ts";
import { resolveRoot } from "../../telemetry/ingest.ts";
import { sandbox, synthRoot, PERF, SLOW, relaxTimeouts } from "./helpers.ts";

relaxTimeouts();

test("plugin config → TelemetryConfig; profiles are opt-in with their own DB", () => {
  expect(telemetryConfig({}).enabled).toBe(true);
  expect(telemetryConfig({ telemetry: "off" }).enabled).toBe(false);
  expect(telemetryConfig({}).dbPath).toBe(defaultDbPath());
  expect(defaultDbPath()).toEndWith("/synaps-telemetry/telemetry.db");
  const c = telemetryConfig({ telemetry_db: "/tmp/x.db", telemetry_host: "bella", telemetry_sources: "jade=/a" });
  expect([c.dbPath, c.host, c.sources]).toEqual(["/tmp/x.db", "bella", "jade=/a"]);
  // a profile daemon (sandbox, demo…): off by default, even with other keys set
  expect(telemetryConfig({}, "webproto").enabled).toBe(false);
  expect(telemetryConfig({ telemetry_host: "x" }, "webproto").enabled).toBe(false);
  const p = telemetryConfig({ telemetry: "on" }, "webproto");
  expect(p.enabled).toBe(true);
  expect(p.dbPath).toEndWith("/synaps-telemetry/telemetry-webproto.db");
  expect(p.profile).toBe("webproto");
  expect(startTelemetry(telemetryConfig({}, "demo"), () => {}).why).toContain("profile 'demo'");
});

test("disabled → no store, a reason for the 503", () => {
  const t = startTelemetry(telemetryConfig({ telemetry: "off" }), () => {});
  expect(t.query).toBeNull();
  expect(t.why).toContain("disabled");
});

test("unopenable db → telemetry off, never throws", () => {
  const t = startTelemetry({ enabled: true, dbPath: "/proc/definitely/not/here.db", host: "x", sources: "", includeLocal: false }, () => {});
  expect(t.query).toBeNull();
  expect(t.why).toContain("unavailable");
});

const TICK_GAP_MS = PERF ? 50 : 2500;
test(`a 60K-row backfill runs in the worker: main-thread tick gaps stay < ${TICK_GAP_MS} ms while querying`, async () => {
  const sb = sandbox();
  synthRoot(join(sb.dir, "syn"), 60_000, 120);
  // the worker beats while it reads (at most once a second): never taken for a silent one
  const t = startTelemetry({ enabled: true, dbPath: sb.db, host: "bella", sources: `syn=${join(sb.dir, "syn")}`, includeLocal: false, intervalMs: 50, staleMs: 3000 }, () => {});
  try {
    let last = performance.now(), maxGap = 0, ticks = 0;
    const timer = setInterval(() => { const n = performance.now(); maxGap = Math.max(maxGap, n - last); last = n; ticks++; }, 2);
    const deadline = Date.now() + 150_000;
    while (Date.now() < deadline && (t.query!.health({}).ingest.rows.requests < 60_000)) {
      t.query!.summary({}); // the HTTP side keeps answering meanwhile
      await Bun.sleep(25);
    }
    clearInterval(timer);
    expect(t.query!.health({}).ingest.rows.requests).toBe(60_000);
    expect(ticks).toBeGreaterThan(50);
    expect(maxGap).toBeLessThan(TICK_GAP_MS);
    expect(t.query!.summary({}).all.requests).toBe(60_000);
    expect(t.stats().spawns).toBe(1);
  } finally {
    t.stop();
    sb.done();
  }
}, SLOW);

/** A fake worker script: the worker is a subprocess (IPC: process.on("message"), process.send). */
const fake = (dir: string, name: string, body: string) => { const p = join(dir, name); writeFileSync(p, body); return p; };

test("watchdog: a worker that stops beating is replaced", async () => {
  const sb = sandbox();
  const url = fake(sb.dir, "silent.ts", `process.on("message", () => { /* never sends: wedged */ });`);
  const logs: string[] = [];
  const t = startTelemetry({ enabled: true, dbPath: sb.db, host: "x", sources: "", includeLocal: false, workerUrl: url, staleMs: 150, restartBaseMs: 20 }, (...a) => logs.push(a.join(" ")));
  try {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && t.stats().spawns < 3) await Bun.sleep(20);
    expect(t.stats().spawns).toBeGreaterThanOrEqual(3);
    expect(logs.some((l) => l.includes("silent for"))).toBe(true);
  } finally { t.stop(); sb.done(); }
}, SLOW);

test("crash → restart with backoff; a successful pass resets the backoff", async () => {
  const sb = sandbox();
  const crash = fake(sb.dir, "crash.ts", `process.on("message", () => { setTimeout(() => { throw new Error("boom"); }, 5); });`);
  const t1 = startTelemetry({ enabled: true, dbPath: sb.db, host: "x", sources: "", includeLocal: false, workerUrl: crash, restartBaseMs: 10 }, () => {});
  const healthy = fake(sb.dir, "passcrash.ts", `process.on("message", () => { process.send({ type: "pass", stats: { ms: 1, errors: 0 } }); setTimeout(() => { throw new Error("boom"); }, 5); });`);
  const t2 = startTelemetry({ enabled: true, dbPath: join(sb.dir, "t2.db"), host: "x", sources: "", includeLocal: false, workerUrl: healthy, restartBaseMs: 10 }, () => {});
  try {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline && (t1.stats().spawns < 5 || t2.stats().spawns < 5)) await Bun.sleep(10);
    expect(t1.stats().spawns).toBeGreaterThanOrEqual(5);
    expect(t1.stats().lastDelay).toBeGreaterThanOrEqual(80); // 10, 20, 40, 80… grows
    expect(t2.stats().spawns).toBeGreaterThanOrEqual(5);
    expect(t2.stats().lastDelay).toBe(10); // every pass reset it
  } finally { t1.stop(); t2.stop(); sb.done(); }
}, SLOW);

test("the worker's ingest of the fixtures; releases come from meta, not a spawn on this thread", async () => {
  const sb = sandbox();
  const t = startTelemetry({ enabled: true, dbPath: sb.db, host: "bella", sources: `bella=${sb.bella},jade=${sb.jade}`, includeLocal: false, intervalMs: 50, releasesRepo: join(sb.dir, "no-repo") }, () => {});
  try {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline && t.query!.health({}).ingest.rows.requests < 12) await Bun.sleep(20);
    expect(t.query!.health({}).ingest.rows).toEqual({ requests: 12, traces: 2, sessions: 6, workers: 2, legacy: 3 });
    expect(t.query!.health({}).ingest.last_run).toBeGreaterThan(0);
    expect(t.query!.cache({}).releases).toEqual([]);
  } finally { t.stop(); sb.done(); }
}, SLOW);

// ── the worker's lifetime (review round 3) ──
// A replaced or stopped worker must leave nothing behind: no source file open (deleted ones
// included), no store connection, no process. A fake below works as a worker thread or as a
// subprocess (IPC): whichever the extension starts.

/** This process's open files under `dir`. */
const openUnder = (dir: string, pid: number | "self" = "self") => {
  try {
    return readdirSync(`/proc/${pid}/fd`).map((f) => { try { return readlinkSync(`/proc/${pid}/fd/${f}`); } catch { return ""; } }).filter((l) => l.startsWith(dir + "/"));
  } catch { return []; }
};
/** Live child processes of this one whose command line holds `needle`. */
const children = (needle: string) => readdirSync("/proc").filter((d) => /^\d+$/.test(d)).filter((pid) => {
  try {
    const st = readFileSync(`/proc/${pid}/stat`, "utf8");
    if (Number(st.slice(st.lastIndexOf(")") + 2).split(" ")[1]) !== process.pid) return false;
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(needle);
  } catch { return false; }
}).map(Number);
const until = async (ok: () => boolean, ms = 60_000) => { const end = Date.now() + ms; while (Date.now() < end && !ok()) await Bun.sleep(20); return ok(); };
const traceLine = (n: number) => readFileSync(join(import.meta.dir, "fixtures/bella/cache/request-trace.jsonl"), "utf8").split("\n")[0].replace('"req-1-1"', `"req-1-${n}"`).replace('"req_fx1"', `"req_w${n}"`) + "\n";

test("the real worker, replaced by the watchdog again and again with its logs unlinked meanwhile, leaves nothing open; stop() leaves nothing either", async () => {
  const sb = sandbox();
  const root = join(sb.dir, "w");
  mkdirSync(join(root, "cache"), { recursive: true });
  const x = join(root, "cache", "request-trace.jsonl");
  const logs: string[] = [];
  // one pass, then a long sleep: silent, so the watchdog replaces it
  const t = startTelemetry({ enabled: true, dbPath: sb.db, host: "w", sources: `w=${root}`, includeLocal: false, intervalMs: 600_000, staleMs: 400, restartBaseMs: 20 }, (...a) => logs.push(a.join(" ")));
  const traces = () => t.query!.health({}).ingest.rows.traces;
  const worker = "telemetry/worker.ts";
  try {
    for (let i = 1; i <= 5; i++) {
      writeFileSync(x, traceLine(100 + i)); // a fresh log for this worker
      expect(await until(() => traces() === i)).toBe(true);
      const spawns = t.stats().spawns;
      unlinkSync(x); // gone while this worker may still have it
      expect(await until(() => t.stats().spawns > spawns)).toBe(true); // replaced
      expect(children(worker).length).toBeLessThanOrEqual(1);
      for (const pid of children(worker)) expect(openUnder(root, pid)).toEqual([]);
      expect(openUnder(root)).toEqual([]);
    }
  } finally {
    t.stop();
  }
  await until(() => children(worker).length === 0 && openUnder(sb.dir).length <= 3, 10_000);
  expect(children(worker)).toEqual([]);
  expect(openUnder(root)).toEqual([]); // no source file, deleted or not
  // the store: only the main thread's own connection (t.db, -wal, -shm), none of a worker's
  expect(openUnder(sb.dir).map((l) => l.slice(sb.dir.length + 1)).sort()).toEqual(["t.db", "t.db-shm", "t.db-wal"]);
  expect(logs.filter((l) => l.includes("silent for")).length).toBe(t.stats().spawns - 1); // every restart was a replacement
  sb.done();
}, SLOW);

test("an old worker's exit never starts another one: one live worker at a time, one restart per replacement", async () => {
  const sb = sandbox();
  // silent, and deaf to SIGTERM: only a kill it can't refuse ends it
  const url = fake(sb.dir, "silent2.ts", `const quiet = () => {}; if (typeof process.send === "function") { process.on("message", quiet); process.on("SIGTERM", quiet); } else self.onmessage = quiet;`);
  const logs: string[] = [];
  // restarts at once: a replaced worker's exit lands after its successor started
  const t = startTelemetry({ enabled: true, dbPath: sb.db, host: "x", sources: "", includeLocal: false, workerUrl: url, staleMs: 150, restartBaseMs: 1 }, (...a) => logs.push(a.join(" ")));
  let most = 0;
  try {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && t.stats().spawns < 6) { most = Math.max(most, children("silent2.ts").length); await Bun.sleep(5); }
    await Bun.sleep(300); // late exits land
    most = Math.max(most, children("silent2.ts").length);
  } finally { t.stop(); }
  expect(t.stats().spawns).toBeGreaterThanOrEqual(6);
  expect(most).toBeLessThanOrEqual(1);
  expect(logs.filter((l) => l.includes("exited")).length).toBe(0); // a replaced worker's exit is not news
  expect(await until(() => children("silent2.ts").length === 0, 10_000)).toBe(true);
  sb.done();
}, SLOW);

test("the real worker beats while a pass reads: its first word is a beat, before the pass is done", async () => {
  const sb = sandbox();
  const said: string[] = [];
  const w = Bun.spawn([process.execPath, join(import.meta.dir, "..", "..", "telemetry", "worker.ts")], {
    stdio: ["ignore", "ignore", "inherit"], serialization: "json", ipc(m: any) { said.push(m?.type); },
  });
  try {
    w.send({ dbPath: sb.db, roots: [resolveRoot("bella", sb.bella), resolveRoot("jade", sb.jade)], intervalMs: 600_000, releasesRepo: null });
    expect(await until(() => said.includes("pass"))).toBe(true);
    expect(said[0]).toBe("beat");
    expect(said.indexOf("beat")).toBeLessThan(said.indexOf("pass"));
  } finally {
    w.kill("SIGKILL");
    await w.exited;
    sb.done();
  }
}, SLOW);

test("a replaced worker that dies late: its words aren't heard, its exit starts nothing", async () => {
  const sb = sandbox();
  const n = join(sb.dir, "count");
  // the first worker is silent until replaced, then speaks (a pass with errors, an error); the
  // others stay silent. The watchdog's kill lands 800 ms late.
  const url = fake(sb.dir, "late.ts", `
    const fs = require("node:fs");
    const n = fs.existsSync(${JSON.stringify(n)}) ? Number(fs.readFileSync(${JSON.stringify(n)}, "utf8")) + 1 : 1;
    fs.writeFileSync(${JSON.stringify(n)}, String(n));
    process.on("message", () => {
      if (n === 1) setTimeout(() => { process.send({ type: "pass", stats: { ms: 9999, errors: 1 } }); process.send({ type: "error", error: "late word" }); }, 300);
    });`);
  const logs: string[] = [];
  const t = startTelemetry({ enabled: true, dbPath: sb.db, host: "x", sources: "", includeLocal: false, workerUrl: url, staleMs: 150, restartBaseMs: 10,
    kill: (w) => { setTimeout(() => w.kill("SIGKILL"), 800); } }, (...a) => logs.push(a.join(" ")));
  try {
    expect(await until(() => t.stats().spawns >= 2)).toBe(true);
    await Bun.sleep(1500); // the first worker spoke, then died, long after it was replaced
  } finally { t.stop(); }
  expect(logs.filter((l) => l.includes("late word") || l.includes("ingest {"))).toEqual([]);
  expect(logs.filter((l) => l.includes("exited"))).toEqual([]);
  // every restart a replacement: each one logged has started, or (stopped meanwhile) was still
  // waiting its delay; none started by the late exit
  const silent = logs.filter((l) => l.includes("silent for")).length, { spawns, restarts } = t.stats();
  expect(restarts).toBe(silent);
  expect([spawns - 1, spawns]).toContain(silent);
  expect(spawns).toBeGreaterThanOrEqual(4);
  await until(() => children("late.ts").length === 0, 10_000);
  sb.done();
}, SLOW);

test("at a low descriptor limit (256), more logs than it (2 roots, 100 rotated generations, 220 daily logs): all read; replacements keep the headroom; ingest works after them", () => {
  const sb = sandbox();
  const day = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
  const usage = (d: string, i: number) => `${d}T10:00:00.${String(i).padStart(6, "0")}Z DEBUG ThreadId(1) Token Usage: ${i} input | 2 output | 3 cache_read | 4 cache_create\n`;
  const api = (id: string) => JSON.stringify({ ts: 1793120000000, request_id: id, model: "claude-opus-5-5", attempt: 1, ttft_ms: 0, total_ms: 1000, stop_reason: "end_turn", usage: { input: 1, output: 2, cache_read: 0, cache_write: 0 } }) + "\n";
  for (const [host, days, gens] of [["a", 160, 100], ["b", 60, 0]] as const) {
    const base = join(sb.dir, host, ".synaps-cli"), cache = join(sb.dir, host, ".cache", "synaps");
    mkdirSync(base, { recursive: true });
    mkdirSync(cache, { recursive: true });
    for (let i = 0; i < days; i++) writeFileSync(join(base, `synaps.log.${day(i)}`), usage(day(i), i + 1));
    for (let g = 1; g <= gens; g++) writeFileSync(join(cache, `api-log.jsonl.${g}`), api(`req_${host}${g}`));
    writeFileSync(join(cache, "api-log.jsonl"), api(`req_${host}0`));
    if (host === "a") writeFileSync(join(cache, "request-trace.jsonl"), traceLine(101));
  }
  const want = { requests: 102, traces: 1, legacy: 220 };
  const child = join(sb.dir, "lowfd.ts");
  writeFileSync(child, `
    const fs = require("node:fs");
    const [tree, dir] = process.argv.slice(2);
    const { startTelemetry } = await import(tree + "/telemetry/extension.ts");
    const t = startTelemetry({ enabled: true, dbPath: dir + "/t.db", host: "a", sources: \`a=\${dir}/a,b=\${dir}/b\`, includeLocal: false, intervalMs: 600_000, staleMs: 1500, restartBaseMs: 20 }, () => {});
    const rows = () => { const r = t.query.health({}).ingest.rows; return { requests: r.requests, traces: r.traces, legacy: r.legacy }; };
    const until = async (ok, ms) => { const end = Date.now() + ms; while (Date.now() < end && !ok()) await Bun.sleep(25); return ok(); };
    const headroom = () => { const fds = []; try { for (;;) fds.push(fs.openSync("/dev/null", "r")); } catch {} for (const f of fds) fs.closeSync(f); return fds.length; };
    const want = ${JSON.stringify(want)};
    const out = {};
    out.all = await until(() => JSON.stringify(rows()) === JSON.stringify(want), 30_000);
    out.first = { rows: rows(), headroom: headroom(), spawns: t.stats().spawns };
    await until(() => t.stats().spawns >= out.first.spawns + 4, 30_000);
    fs.appendFileSync(dir + "/a/.cache/synaps/api-log.jsonl", ${JSON.stringify(api("req_after"))});
    out.more = await until(() => rows().requests === want.requests + 1, 30_000);
    const h = t.query.health({}).ingest;
    out.after = { rows: rows(), headroom: headroom(), spawns: t.stats().spawns, errors: h.errors, last_error: h.last_error, skipped: h.skipped_files };
    t.stop();
    await Bun.sleep(1500);
    out.stopped = headroom();
    console.log(JSON.stringify(out));
    process.exit(0);
  `);
  const r = Bun.spawnSync(["bash", "-c", `ulimit -n 256 && exec "$0" "$@"`, process.execPath, child, join(import.meta.dir, "..", ".."), sb.dir], { stdout: "pipe", stderr: "pipe" });
  const o = JSON.parse(r.stdout.toString().trim().split("\n").at(-1) || "{}");
  try {
    expect(o.first?.rows).toEqual(want);
    expect(o.all).toBe(true);
    expect(o.after.spawns).toBeGreaterThanOrEqual(o.first.spawns + 4);
    expect(o.more).toBe(true);
    expect([o.after.errors, o.after.skipped]).toEqual([0, 0]);
    expect(o.after.headroom).toBe(o.first.headroom); // replacements cost no descriptors
    expect(o.stopped).toBeGreaterThanOrEqual(o.first.headroom);
    expect(o.first.headroom).toBeGreaterThan(150); // an unrelated open has room
  } finally {
    sb.done();
  }
}, SLOW);

test("the extension killed outright (SIGKILL, nothing runs): its worker sees the channel close and exits", async () => {
  const sb = sandbox();
  const child = join(sb.dir, "host.ts");
  writeFileSync(child, `
    const fs = require("node:fs");
    const [tree, dir, bella] = process.argv.slice(2);
    const { startTelemetry } = await import(tree + "/telemetry/extension.ts");
    const t = startTelemetry({ enabled: true, dbPath: dir + "/t.db", host: "bella", sources: "bella=" + bella, includeLocal: false, intervalMs: 50 }, () => {});
    const mine = () => fs.readdirSync("/proc").filter((d) => /^\\d+$/.test(d)).filter((pid) => {
      try { const st = fs.readFileSync("/proc/" + pid + "/stat", "utf8"); return Number(st.slice(st.lastIndexOf(")") + 2).split(" ")[1]) === process.pid; } catch { return false; }
    });
    while (!(t.query.health({}).ingest.rows.requests > 0 && mine().length)) await Bun.sleep(20);
    console.log(JSON.stringify({ worker: Number(mine()[0]) }));
    await Bun.sleep(600_000);
  `);
  const p = Bun.spawn([process.execPath, child, join(import.meta.dir, "..", ".."), sb.dir, sb.bella], { stdout: "pipe", stderr: "inherit" });
  const reader = p.stdout.getReader();
  let text = "";
  while (!text.includes("\n")) { const { value, done } = await reader.read(); if (done) break; text += new TextDecoder().decode(value); }
  const { worker } = JSON.parse(text);
  const alive = () => { try { return !readFileSync(`/proc/${worker}/stat`, "utf8").split(") ")[1].startsWith("Z"); } catch { return false; } };
  try {
    expect(alive()).toBe(true);
    p.kill("SIGKILL");
    await p.exited;
    expect(await until(() => !alive(), 15_000)).toBe(true);
  } finally {
    try { if (alive()) process.kill(worker, "SIGKILL"); } catch {} // a failed test leaves no orphan behind
    sb.done();
  }
}, SLOW);
