// synaps-dash: a headless SynapsCLI extension. Zero changes to Synaps: the daemon spawns this
// process like any extension and we answer the extension JSON-RPC on stdio. Under a registered
// daemon we keep the telemetry store (telemetry/) and serve one Unix socket in that daemon's run
// dir, `synaps-telemetry[-<profile>].sock` (0600), speaking line-JSON: info, the telemetry
// queries, and the daemon config's closed key set (config.get, and config.set when the plugin
// config's remote_config is on). No HTTP, no browser bridge, no token. Spec: README.md.
//
// stdout is reserved for framed JSON-RPC. Log to stderr only. Never console.log.

import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { startTelemetry, telemetryConfig, type Telemetry } from "./telemetry/extension.ts";
import { configSnapshot, readConfig, setConfig, type ConfigCtx } from "./config.ts";
import { dispatch, METHOD_NAMES, PROTOCOL, SERVICE, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, type Deps } from "./protocol.ts";
import { claim, serve, LIMITS, type Owner, type Served } from "./socket.ts";

const VERSION = "0.2.0";
const log = (...a: unknown[]) => process.stderr.write(`[synaps-dash] ${a.map(String).join(" ")}\n`);

// ── extension JSON-RPC over stdio (Content-Length framing, LSP-style) ─────────

let rpcBuf = Buffer.alloc(0);
let started = false;
let pluginConfig: Record<string, unknown> = {};
let telemetry: Telemetry | null = null;
let served: Served | null = null;

function rpcSend(msg: unknown) {
  const body = JSON.stringify(msg);
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}

function rpcHandle(msg: any) {
  const { id, method } = msg ?? {};
  switch (method) {
    case "initialize": {
      pluginConfig = msg.params?.config ?? {};
      // Answer IMMEDIATELY: the daemon runs extension discovery before it
      // accepts connections, so nothing here may wait on the daemon.
      rpcSend({ jsonrpc: "2.0", id, result: { protocol_version: 1, capabilities: {} } });
      if (!started) {
        started = true;
        setTimeout(() => void start(), 0);
      }
      return;
    }
    case "hook.handle":
      rpcSend({ jsonrpc: "2.0", id, result: { action: "continue" } });
      return;
    case "shutdown":
      if (id !== undefined) rpcSend({ jsonrpc: "2.0", id, result: null });
      log("shutdown requested");
      shutdown(0);
      return;
    default:
      if (id !== undefined) {
        rpcSend({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
      }
  }
}

process.stdin.on("data", (chunk: Buffer) => {
  rpcBuf = Buffer.concat([rpcBuf, chunk]);
  for (;;) {
    const sep = rpcBuf.indexOf("\r\n\r\n");
    if (sep < 0) return;
    const header = rpcBuf.subarray(0, sep).toString("utf8");
    const m = /Content-Length:\s*(\d+)/i.exec(header);
    if (!m) {
      log("bad rpc header; dropping buffer");
      rpcBuf = Buffer.alloc(0);
      return;
    }
    const len = Number(m[1]);
    if (rpcBuf.length < sep + 4 + len) return;
    const body = rpcBuf.subarray(sep + 4, sep + 4 + len).toString("utf8");
    rpcBuf = rpcBuf.subarray(sep + 4 + len);
    try {
      rpcHandle(JSON.parse(body));
    } catch (e) {
      log("bad rpc body:", e);
    }
  }
});
// Parent gone (daemon exited / killed us) → never outlive it holding the socket.
process.stdin.on("end", () => shutdown(0));
process.stdin.on("close", () => shutdown(0));

// ── the host daemon ───────────────────────────────────────────────────────────

type DaemonInfo = { protocol_version: number; daemon_version: string; profile: string | null; pid: number; exe?: string };

// The daemon scrubs SYNAPS_* from extension env, so these are ~/.synaps-cli and its run dir in
// practice: the same base the daemon resolved. The variables are for the tests' throwaway homes.
function synapsBase(): string {
  return process.env.SYNAPS_BASE_DIR || join(homedir(), ".synaps-cli");
}
function runDir(): string {
  return process.env.SYNAPS_RUNTIME_DIR || join(synapsBase(), "run");
}

/**
 * The daemon that spawned us: the `daemon*.json` whose pid == our ppid. NO
 * fallback — an in-process `synaps` also loads global plugins, and silently
 * serving for the default daemon.json would answer for the WRONG host
 * (S335 bug). Non-daemon hosts stay dormant instead.
 */
function hostDaemon(): DaemonInfo | null {
  let files: string[] = [];
  try {
    files = readdirSync(runDir()).filter((f) => /^daemon(-.+)?\.json$/.test(f));
  } catch {
    return null;
  }
  for (const f of files) {
    try {
      const d = JSON.parse(readFileSync(join(runDir(), f), "utf8"));
      if (d.pid === process.ppid) return d;
    } catch {}
  }
  return null;
}

/** Fast pre-check: a daemon's argv contains the `daemon` subcommand. */
function hostLooksLikeDaemon(): boolean {
  try {
    return readFileSync(`/proc/${process.ppid}/cmdline`, "utf8").split("\0").includes("daemon");
  } catch {
    return false;
  }
}

/** The daemon's working dir (a project's plugins live under it). */
function daemonCwd(): string {
  try {
    return readlinkSync(`/proc/${process.ppid}/cwd`);
  } catch {
    return homedir();
  }
}

/** The socket for a daemon of `profile`, named like the run dir's other per-profile files. */
function socketPath(profile: string | null): string {
  return join(runDir(), profile ? `synaps-telemetry-${profile}.sock` : "synaps-telemetry.sock");
}

const flagOn = (v: unknown) => typeof v === "string" && ["on", "true", "1", "yes", "enabled"].includes(v.trim().toLowerCase());

// ── serving ───────────────────────────────────────────────────────────────────

async function start() {
  if (!hostLooksLikeDaemon()) {
    log(`host pid ${process.ppid} is not a synaps daemon (in-process session?) — staying dormant`);
    return;
  }
  let host: DaemonInfo | null = null;
  for (let i = 0; i < 40 && !host; i++) {
    host = hostDaemon();
    if (!host) await Bun.sleep(250);
  }
  if (!host) {
    log(`no daemon*.json for host pid ${process.ppid} after 10s — staying dormant`);
    return;
  }
  const profile = host.profile ?? null;
  const path = socketPath(profile);
  let owner: Owner;
  try {
    owner = await claim(path);
  } catch (e) {
    // another instance owns it, a live server is on it, it isn't a socket, or the run dir isn't
    // private: leave it all alone, stay dormant
    log(e instanceof Error ? e.message : String(e));
    return;
  }

  const cfg: ConfigCtx = { base: synapsBase(), profile, cwd: daemonCwd(), daemonPid: process.ppid, exe: host.exe ?? null, home: homedir(), boot: null, log };
  try {
    cfg.boot = readConfig(cfg); // we're spawned right after the daemon loads its config
  } catch (e) {
    owner.release();
    throw e;
  }
  // The socket can't tell a caller on this machine from one forwarded to it (README, "config.set"),
  // so writes wait for the user's explicit say-so in the plugin config.
  const configSetOn = flagOn(pluginConfig.remote_config);
  const d = host;
  const deps: Deps = {
    info: () => ({
      service: SERVICE,
      protocol: PROTOCOL,
      version: VERSION,
      daemon: { pid: d.pid, profile, daemon_version: d.daemon_version, protocol_version: d.protocol_version },
      telemetry: telemetry?.query ? { enabled: true, why: null } : { enabled: false, why: telemetry?.why ?? "telemetry is starting" },
      config_set: configSetOn ? "on" : "off",
      limits: {
        max_request_bytes: MAX_REQUEST_BYTES, max_response_bytes: MAX_RESPONSE_BYTES,
        pause_requests: LIMITS.pauseRequests, pause_bytes: LIMITS.pauseBytes, max_pending_bytes: LIMITS.maxPendingBytes,
        max_connections: LIMITS.maxConnections, stall_ms: LIMITS.stallMs,
      },
      methods: METHOD_NAMES,
    }),
    telemetry: () => ({ q: telemetry?.query ?? null, why: telemetry?.why ?? "telemetry is starting" }),
    configGet: () => configSnapshot(cfg),
    configSet: (key, value) => setConfig(cfg, key, value),
    configSetOn: () => configSetOn,
    onError: (e) => log(`request failed: ${e instanceof Error ? e.stack ?? e.message : e}`),
  };
  try {
    served = serve(owner, (line) => dispatch(line, deps), log); // on a throw, the ownership is let go
  } catch (e) {
    log(`cannot serve ${path}: ${e instanceof Error ? e.message : e} — staying dormant`);
    return;
  }
  log(`serving ${path} for daemon pid ${d.pid} (profile ${profile ?? "default"}); config.set ${configSetOn ? "on" : "off"}`);
  try {
    // On by default only for the default daemon; a profile daemon gets its own DB, opt-in.
    telemetry = startTelemetry(telemetryConfig(pluginConfig, profile), log);
  } catch (e) {
    log(`telemetry: ${e} — telemetry off`);
  }
}

function shutdown(code: number) {
  try { served?.stop(); } catch {}
  try { telemetry?.stop(); } catch {}
  process.exit(code);
}
process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));
