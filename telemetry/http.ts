// /api/telemetry/* as Request → Response, over the shared router (route.ts). The extension
// serves no HTTP since 0.2.0 (its socket calls the router directly); the CLI's path queries
// (cli.ts `query`) and the endpoint tests still speak paths.

import type { TelemetryQuery } from "./query.ts";
import { routeTelemetry } from "./route.ts";

/** Returns a Response for /api/telemetry/* paths, or null if the path is not ours. */
export function handleTelemetry(req: Request, url: URL, q: TelemetryQuery | null, why?: string, onError?: (e: unknown) => void): Response | null {
  const p = url.pathname;
  if (p !== "/api/telemetry" && !p.startsWith("/api/telemetry/")) return null;
  if (req.method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
  const r = routeTelemetry(p, url.searchParams, q, why, onError);
  return Response.json(r.body, { status: r.status });
}
