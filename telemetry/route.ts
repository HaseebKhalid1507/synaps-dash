// The telemetry queries by path, with their parameter checks: one router for every transport.
// The extension's socket (protocol.ts) calls it with a method's params; http.ts adapts it to
// Request/Response for the CLI's path queries (cli.ts `query`) and the endpoint tests.
// Paths and shapes: docs/telemetry-api.md.

import type { TelemetryQuery, Filter } from "./query.ts";

/** A routed answer: an HTTP-style status and the JSON body (`{ error }` unless 200). */
export type Routed = { status: number; body: unknown };

const intParam = (v: string | null, lo: number, hi: number, dflt: number) => {
  const n = Number(v);
  return v !== null && v !== "" && Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.floor(n))) : dflt;
};

function filter(sp: URLSearchParams): Filter | string {
  const f: Filter = {};
  for (const k of ["from", "to"] as const) {
    const v = sp.get(k);
    if (v === null || v === "") continue;
    if (!/^\d{1,16}$/.test(v)) return `bad ${k}: unix ms expected`;
    f[k] = Number(v);
  }
  const h = sp.get("host");
  if (h) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(h)) return "bad host";
    f.host = h;
  }
  return f;
}

const ok = (body: unknown): Routed => ({ status: 200, body });
const bad = (msg: string, status = 400): Routed => ({ status, body: { error: msg } });

/** `path` is one of /api/telemetry/{summary,spend,agents,cache,latency,sessions,heatmap,health}
 *  or /api/telemetry/session/<encoded id>; anything else is a 404. The request's own values are
 *  checked first (400), whatever the store's state; then `q` null: the store is off (503 with
 *  `why`). A query that throws is a 500; its details go to `onError` only. */
export function routeTelemetry(path: string, sp: URLSearchParams, q: TelemetryQuery | null, why?: string, onError?: (e: unknown) => void): Routed {
  const f = filter(sp);
  if (typeof f === "string") return bad(f);
  let run: (q: TelemetryQuery) => Routed;
  switch (path) {
    case "/api/telemetry/summary": run = (q) => ok(q.summary(f)); break;
    case "/api/telemetry/spend": {
      const bucket = sp.get("bucket") ?? "day";
      if (bucket !== "day") return bad("bucket: only 'day' is supported");
      const group = sp.get("group") ?? "model";
      if (!["model", "role", "host"].includes(group)) return bad("group: model|role|host");
      run = (q) => ok(q.spend(f, group));
      break;
    }
    case "/api/telemetry/agents": run = (q) => ok(q.agents(f)); break;
    case "/api/telemetry/cache": run = (q) => ok(q.cache(f)); break;
    case "/api/telemetry/latency": {
      const m = sp.get("model");
      if (m && !/^[\w.:@\/-]{1,128}$/.test(m)) return bad("bad model");
      run = (q) => ok(q.latency(f, m ? m.replace(/^[^/]+\//, "") : null));
      break;
    }
    case "/api/telemetry/sessions": {
      const sort = sp.get("sort") ?? "cost";
      if (!["cost", "updated", "requests"].includes(sort)) return bad("sort: cost|updated|requests");
      const qs = (sp.get("q") ?? "").slice(0, 200) || null;
      const limit = intParam(sp.get("limit"), 1, 500, 50), offset = intParam(sp.get("offset"), 0, 1e9, 0);
      run = (q) => ok(q.sessions(f, sort, limit, offset, qs));
      break;
    }
    case "/api/telemetry/heatmap": run = (q) => ok(q.heatmap(f)); break;
    case "/api/telemetry/health": run = (q) => ok(q.health(f)); break;
    default: {
      const m = /^\/api\/telemetry\/session\/([^/]{1,200})$/.exec(path);
      if (!m) return bad("not found", 404);
      let id: string;
      try { id = decodeURIComponent(m[1]); } catch { return bad("bad id"); }
      run = (q) => { const r = q.session(id); return r ? ok(r) : bad("no such session", 404); };
    }
  }
  if (!q) return bad(why ?? "telemetry is disabled", 503);
  try {
    return run(q);
  } catch (e) {
    // details go to the extension log, never to the client
    try { onError?.(e); } catch {}
    return bad("telemetry query failed", 500);
  }
}
