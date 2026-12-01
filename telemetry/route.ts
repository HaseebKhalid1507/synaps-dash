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
 *  or /api/telemetry/session/<encoded id>; anything else is a 404. `q` null: the store is off
 *  (503 with `why`). A query that throws is a 500; its details go to `onError` only. */
export function routeTelemetry(path: string, sp: URLSearchParams, q: TelemetryQuery | null, why?: string, onError?: (e: unknown) => void): Routed {
  if (!q) return bad(why ?? "telemetry is disabled", 503);
  const f = filter(sp);
  if (typeof f === "string") return bad(f);
  try {
    switch (path) {
      case "/api/telemetry/summary": return ok(q.summary(f));
      case "/api/telemetry/spend": {
        const bucket = sp.get("bucket") ?? "day";
        if (bucket !== "day") return bad("bucket: only 'day' is supported");
        const group = sp.get("group") ?? "model";
        if (!["model", "role", "host"].includes(group)) return bad("group: model|role|host");
        return ok(q.spend(f, group));
      }
      case "/api/telemetry/agents": return ok(q.agents(f));
      case "/api/telemetry/cache": return ok(q.cache(f));
      case "/api/telemetry/latency": {
        const m = sp.get("model");
        if (m && !/^[\w.:@\/-]{1,128}$/.test(m)) return bad("bad model");
        return ok(q.latency(f, m ? m.replace(/^[^/]+\//, "") : null));
      }
      case "/api/telemetry/sessions": {
        const sort = sp.get("sort") ?? "cost";
        if (!["cost", "updated", "requests"].includes(sort)) return bad("sort: cost|updated|requests");
        const qs = (sp.get("q") ?? "").slice(0, 200) || null;
        return ok(q.sessions(f, sort, intParam(sp.get("limit"), 1, 500, 50), intParam(sp.get("offset"), 0, 1e9, 0), qs));
      }
      case "/api/telemetry/heatmap": return ok(q.heatmap(f));
      case "/api/telemetry/health": return ok(q.health(f));
    }
    const m = /^\/api\/telemetry\/session\/([^/]{1,200})$/.exec(path);
    if (m) {
      let id: string;
      try { id = decodeURIComponent(m[1]); } catch { return bad("bad id"); }
      const r = q.session(id);
      return r ? ok(r) : bad("no such session", 404);
    }
    return bad("not found", 404);
  } catch (e) {
    // details go to the extension log, never to the client
    try { onError?.(e); } catch {}
    return bad("telemetry query failed", 500);
  }
}
