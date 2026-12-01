// The socket's protocol, version 1 (spec: README.md, "The socket"). One JSON request per line in,
// one JSON reply per line out, in request order. This module is transport-free: dispatch()
// turns one request line into one reply line; socket.ts moves the lines.
//
//   request  {"id": <string|integer>, "method": "<name>", "params": {…}}        (params optional)
//   reply    {"id": <id>, "result": <value>}
//         or {"id": <id|null>, "error": {"code": "<code>", "message": "<text>"}}

import type { TelemetryQuery } from "./telemetry/query.ts";
import { routeTelemetry } from "./telemetry/route.ts";

export const SERVICE = "synaps-telemetry";
/** Bumped only for a change an existing client could misread; additions keep it (README). */
export const PROTOCOL = 1;
/** One request line, without its newline. */
export const MAX_REQUEST_BYTES = 64 * 1024;
/** One reply line, without its newline. */
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export type ErrorCode =
  | "bad_request" | "too_large" | "unknown_method" | "bad_params" | "not_found"
  | "unavailable" | "config_set_off" | "conflict" | "internal" | "overloaded";

/** A refusal with its code; any other throw is `internal`. */
export class Fail extends Error {
  constructor(readonly code: ErrorCode, message: string) { super(message); }
}

export type Id = string | number;

/** What the methods answer from (main.ts wires the live ones; the tests their own). */
export type Deps = {
  info: () => unknown;
  telemetry: () => { q: TelemetryQuery | null; why: string | null };
  configGet: () => unknown;
  configSet: (key: string, value: string | null) => Promise<unknown>;
  /** The plugin config's `remote_config`: config.set refuses unless it is on (README). */
  configSetOn: () => boolean;
  /** A method's unexpected error, for the extension log (the client only gets `internal`). */
  onError: (e: unknown) => void;
};

export function errorLine(id: Id | null, code: ErrorCode, message: string): string {
  return JSON.stringify({ id, error: { code, message } });
}

// ── methods and their params ─────────────────────────────────────────────────────────────

/** `ms`: a unix-ms instant (an integer ≥ 0); `int`: an integer (the router clamps it);
 *  `str`: a string; `str|null`: a string or null, null meaning null (config.set's value). */
type Kind = "ms" | "int" | "str" | "str|null";
type Params = Record<string, Kind>;
type Method = { params: Params; required?: string[]; run: (p: Record<string, any>, d: Deps) => unknown };

const FILTER: Params = { from: "ms", to: "ms", host: "str" };

/** A telemetry query: the params as the router's query string, the router's answer as ours. */
const query = (name: string): Method["run"] => (p, d) => {
  const { q, why } = d.telemetry();
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(p)) if (k !== "id") sp.set(k, String(v));
  const path = name === "session" ? `/api/telemetry/session/${encodeURIComponent(p.id)}` : `/api/telemetry/${name}`;
  const r = routeTelemetry(path, sp, q, why ?? undefined, d.onError);
  if (r.status === 200) return r.body;
  const message = (r.body as { error: string }).error;
  throw new Fail(r.status === 400 ? "bad_params" : r.status === 404 ? "not_found" : r.status === 503 ? "unavailable" : "internal", message);
};

const METHODS: Record<string, Method> = {
  info: { params: {}, run: (_p, d) => d.info() },
  "telemetry.summary": { params: FILTER, run: query("summary") },
  "telemetry.spend": { params: { ...FILTER, group: "str", bucket: "str" }, run: query("spend") },
  "telemetry.agents": { params: FILTER, run: query("agents") },
  "telemetry.cache": { params: FILTER, run: query("cache") },
  "telemetry.latency": { params: { ...FILTER, model: "str" }, run: query("latency") },
  "telemetry.sessions": { params: { ...FILTER, sort: "str", limit: "int", offset: "int", q: "str" }, run: query("sessions") },
  "telemetry.heatmap": { params: FILTER, run: query("heatmap") },
  "telemetry.health": { params: FILTER, run: query("health") },
  "telemetry.session": { params: { id: "str" }, required: ["id"], run: query("session") },
  "config.get": { params: {}, run: (_p, d) => d.configGet() },
  "config.set": {
    params: { key: "str", value: "str|null" },
    required: ["key", "value"],
    run: (p, d) => {
      if (!d.configSetOn()) {
        throw new Fail("config_set_off", "config.set is off: this socket can't tell a caller on the daemon's machine from one forwarded over SSH, so it writes nothing unless the daemon's config sets extension.synaps-dash.remote_config = on");
      }
      return d.configSet(p.key, p.value);
    },
  },
};

export const METHOD_NAMES = Object.keys(METHODS);

function checkParams(m: Method, raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    const kind = Object.hasOwn(m.params, k) ? m.params[k] : null;
    if (!kind) throw new Fail("bad_params", `unknown param '${k}'`);
    if (v === null && kind !== "str|null") continue; // an optional param sent as null is absent
    const ok =
      kind === "ms" ? Number.isSafeInteger(v) && (v as number) >= 0 :
      kind === "int" ? Number.isSafeInteger(v) :
      kind === "str" ? typeof v === "string" :
      typeof v === "string" || v === null;
    if (!ok) throw new Fail("bad_params", `${k}: ${kind === "ms" ? "unix ms (an integer ≥ 0)" : kind === "int" ? "an integer" : kind === "str" ? "a string" : "a string or null"} expected`);
    out[k] = v;
  }
  for (const k of m.required ?? []) {
    if (!(k in out)) throw new Fail("bad_params", `${k} is required`);
    if (out[k] === "") throw new Fail("bad_params", `${k} must not be empty`);
  }
  return out;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const validId = (v: unknown): v is Id =>
  (typeof v === "string" && v.length >= 1 && v.length <= 128) || Number.isSafeInteger(v);

/** One request line (UTF-8 decoded, newline stripped) → one reply line (no newline). */
export async function dispatch(line: string, d: Deps, maxResponse = MAX_RESPONSE_BYTES): Promise<string> {
  let req: unknown;
  try { req = JSON.parse(line); } catch { return errorLine(null, "bad_request", "not JSON"); }
  if (!isObject(req)) return errorLine(null, "bad_request", "a request is a JSON object");
  if (!validId(req.id)) return errorLine(null, "bad_request", "id: a string of 1 to 128 characters or an integer is required");
  const id = req.id;
  for (const k of Object.keys(req)) {
    if (k !== "id" && k !== "method" && k !== "params") return errorLine(id, "bad_request", `unknown key '${k}'`);
  }
  if (typeof req.method !== "string") return errorLine(id, "bad_request", "method: a string is required");
  if (req.params !== undefined && req.params !== null && !isObject(req.params)) return errorLine(id, "bad_request", "params must be an object");
  const m = Object.hasOwn(METHODS, req.method) ? METHODS[req.method] : null;
  if (!m) return errorLine(id, "unknown_method", `unknown method '${req.method.slice(0, 64)}'`);
  let result: unknown;
  try {
    result = await m.run(checkParams(m, (req.params ?? {}) as Record<string, unknown>), d);
  } catch (e) {
    if (e instanceof Fail) return errorLine(id, e.code, e.message);
    try { d.onError(e); } catch {}
    return errorLine(id, "internal", "the request failed (the extension's log has the details)");
  }
  const out = JSON.stringify({ id, result });
  const n = Buffer.byteLength(out);
  if (n > maxResponse) return errorLine(id, "too_large", `the reply is ${n} bytes, over the ${maxResponse}-byte limit`);
  return out;
}
