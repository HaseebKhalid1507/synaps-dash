// Ingest loop, in a process of its own: the extension starts it (extension.ts) and talks to it
// over IPC. Its own process so the extension's event loop never waits on a backfill, and so a
// worker the watchdog kills takes everything it had open with it: the kernel closes a dead
// process's files and SQLite connection, but nothing closes a terminated thread's.
// Own DB connection (WAL: the extension reads while we write). Every pass is wrapped: an
// exception is counted in meta and the loop carries on. Sends "beat" while it reads (at most
// once a second) and "pass" after each pass, which is how the extension's watchdog knows it's
// alive. When the extension goes (the IPC channel closes), so does the worker.

import { openDb, metaGet, metaSet } from "./schema.ts";
import { ingestOnce, refreshReleases, type HostRoot } from "./ingest.ts";

type Init = { dbPath: string; roots: HostRoot[]; intervalMs: number; releasesRepo?: string | null };
const RELEASES_EVERY = 10 * 60_000;

const send = (m: unknown) => { try { process.send?.(m); } catch {} };
process.on("disconnect", () => process.exit(0));
let started = false;
process.on("message", (init: Init) => {
  if (started) return;
  started = true;
  void run(init);
});

async function run({ dbPath, roots, intervalMs, releasesRepo }: Init) {
  const db = openDb(dbPath);
  let last = 0;
  const beat = () => { const now = Date.now(); if (now - last >= 1000) { last = now; send({ type: "beat" }); } };
  for (;;) {
    try {
      const st = ingestOnce(db, roots, { budgetMs: 60_000, onProgress: beat });
      if (releasesRepo && Date.now() - Number(metaGet(db, "releases_at") ?? 0) > RELEASES_EVERY) await refreshReleases(db, releasesRepo);
      send({ type: "pass", stats: st });
    } catch (err) {
      try {
        metaSet(db, "errors", Number(metaGet(db, "errors") ?? 0) + 1);
        metaSet(db, "last_error", `${new Date().toISOString()} pass: ${String(err).slice(0, 300)}`);
      } catch {}
      send({ type: "error", error: String(err) });
    }
    await Bun.sleep(intervalMs);
  }
}
