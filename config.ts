// The daemon's config file, as clients of the socket see it: a CLOSED set of keys they may read
// (config.get) and, when the plugin config allows it, write (config.set). Provider keys,
// server.*, auth.*, bridge.* and shell.* are never readable or writable from here.
// Semantics mirror agent-core/src/core/config.rs:
//   read  = <base>/<profile>/config if it exists, else <base>/config
//   write = <base>/<profile>/config (profile) or <base>/config
//   lock  = flock(LOCK_EX) on <write dir>/config.lock, then tmp + rename, 0600
// The daemon loads its config ONCE at start (host.reload_config has no callers), so most keys
// apply after `daemon reload`; `applies` says which.

import { readFileSync, readdirSync, writeFileSync, existsSync, openSync, closeSync, renameSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { Fail } from "./errors.ts";
import { libcFlock, LOCK_EX, LOCK_NB, LOCK_UN } from "./flock.ts";

/** Whose config: the host daemon's, as main.ts finds it. */
export type ConfigCtx = {
  /** The Synaps base dir (`~/.synaps-cli`). */
  base: string;
  /** The host daemon's profile (null: the default daemon). */
  profile: string | null;
  /** The daemon's working dir: a project's `.synaps/plugins` shadows a global plugin. */
  cwd: string;
  /** The daemon's pid, for `--idle-exit` in its argv. */
  daemonPid: number;
  /** The daemon's executable, for the reload command shown. */
  exe: string | null;
  /** Shown as `~` in paths. */
  home: string;
  /** The config when the extension started: what a reload-class change is still waiting on. */
  boot: Map<string, string> | null;
  log: (...a: unknown[]) => void;
};

type Applies = "reload" | "live" | "start" | "launch";
const MODEL_RE = /^[\w.-]+\/[\w.:-]+$/;
const oneOf = (...xs: string[]) => (v: string) => xs.includes(v);
const intIn = (lo: number, hi: number) => (v: string) => /^\d{1,9}$/.test(v) && +v >= lo && +v <= hi;
const listOf = (re: RegExp, max: number) => (v: string) => {
  const xs = v.split(",").map((x) => x.trim()).filter(Boolean);
  return xs.length <= max && xs.every((x) => re.test(x));
};
export const CONFIG_KEYS: Record<string, { ok: (v: string) => boolean; applies: Applies }> = {
  model: { ok: (v) => MODEL_RE.test(v), applies: "reload" },
  thinking: { ok: oneOf("off", "adaptive", "low", "medium", "high", "xhigh", "max"), applies: "reload" },
  context_window: { ok: oneOf("200k", "1m"), applies: "reload" },
  compaction_model: { ok: (v) => MODEL_RE.test(v), applies: "reload" },
  compaction_mode: { ok: oneOf("remote", "local"), applies: "reload" },
  favorite_models: { ok: listOf(MODEL_RE, 40), applies: "live" },
  api_retries: { ok: intIn(0, 20), applies: "reload" },
  refusal_retries: { ok: intIn(0, 10), applies: "reload" },
  subagent_timeout: { ok: intIn(10, 86400), applies: "reload" },
  max_tool_output: { ok: intIn(1024, 4 * 1024 * 1024), applies: "reload" },
  bash_timeout: { ok: intIn(1, 3600), applies: "reload" },
  bash_max_timeout: { ok: intIn(1, 86400), applies: "reload" },
  "tools.activation_confirm": { ok: oneOf("auto", "prompt", "deny"), applies: "reload" },
  progressive_tool_disclosure: { ok: oneOf("true", "false"), applies: "reload" },
  "events.auto_turn": { ok: oneOf("true", "false"), applies: "reload" },
  "events.auto_turn_cap": { ok: intIn(0, 1000), applies: "reload" },
  "context_management.mode": { ok: oneOf("off", "auto"), applies: "reload" },
  cache_ttl: { ok: oneOf("5m", "1h", "hybrid"), applies: "reload" },
  "memory.backend": { ok: oneOf("legacy", "axel"), applies: "reload" },
  "daemon.idle_exit_secs": { ok: intIn(0, 604800), applies: "start" },
  "daemon.prompt_abandon_secs": { ok: intIn(0, 604800), applies: "live" },
  "daemon.parked_evict_secs": { ok: intIn(0, 604800), applies: "live" },
  "startup.quick_start": { ok: oneOf("on", "off"), applies: "launch" },
  "startup.extensions_ready_timeout_secs": { ok: intIn(1, 600), applies: "reload" },
  disabled_plugins: { ok: listOf(/^[\w.@-]+$/, 64), applies: "reload" },
};
/** This plugin: it can't be disabled from its own socket (the next reload would stop the socket). */
export const SELF_PLUGIN = "synaps-dash";

export function configPaths(c: ConfigCtx) {
  const write = c.profile ? join(c.base, c.profile, "config") : join(c.base, "config");
  const read = c.profile && !existsSync(write) ? join(c.base, "config") : write;
  return { read, write };
}

/** key → raw value; LAST occurrence wins, like the Synaps parser. */
function parseConfig(text: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    m.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  return m;
}
export function readConfig(c: ConfigCtx): Map<string, string> {
  try { return parseConfig(readFileSync(configPaths(c).read, "utf8")); } catch { return new Map(); }
}
/** Only the allowlisted keys — never provider.*, server.*, auth.*, … */
function exposedValues(cfg: Map<string, string>): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const k of Object.keys(CONFIG_KEYS)) out[k] = cfg.has(k) ? cfg.get(k)! : null;
  return out;
}

// flock via libc (flock.ts): the same advisory lock Synaps takes (fs4 → flock on Linux), so a
// socket write and a TUI /settings write can't interleave their read-modify-write.
let flockWarned = false;
function flock(log: (...a: unknown[]) => void): ((fd: number, op: number) => number) | null {
  const f = libcFlock();
  if (!f && !flockWarned) {
    flockWarned = true;
    log("flock unavailable — config writes disabled");
  }
  return f;
}
async function withConfigLock<T>(c: ConfigCtx, dir: string, fn: () => T): Promise<T> {
  const f = flock(c.log);
  if (!f) throw new Error("cannot lock the config file on this system");
  const fd = openSync(join(dir, "config.lock"), "a", 0o600);
  try {
    const deadline = Date.now() + 3000;
    while (f(fd, LOCK_EX | LOCK_NB) !== 0) {
      if (Date.now() > deadline) throw new Error("the config file is locked by another writer — try again");
      await Bun.sleep(25);
    }
    try { return fn(); } finally { f(fd, LOCK_UN); }
  } finally {
    closeSync(fd);
  }
}
/**
 * Set (or with null, remove) one key. Replaces the first live occurrence and
 * drops later duplicates — the parser is last-wins, so a stale duplicate
 * further down would otherwise silently override the write. Comments and
 * every other line are preserved byte-for-byte.
 */
function rewriteKey(text: string, key: string, value: string | null): string {
  const lines = text.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const out: string[] = [];
  let done = false;
  for (const line of lines) {
    const t = line.trimStart();
    const eq = t.indexOf("=");
    const isKey = !t.startsWith("#") && eq > 0 && t.slice(0, eq).trim() === key;
    if (!isKey) { out.push(line); continue; }
    if (!done && value !== null) out.push(`${key} = ${value}`);
    done = true;
  }
  if (!done && value !== null) out.push(`${key} = ${value}`);
  return out.join("\n") + "\n";
}
async function writeConfigKey(c: ConfigCtx, key: string, value: string | null): Promise<void> {
  const { write } = configPaths(c);
  if (c.profile && !existsSync(write)) {
    // Synaps would create a one-line profile config, and from then on the
    // profile reads ONLY that file — every other setting would vanish.
    throw new Error(`profile '${c.profile}' has no config of its own (it reads ${join(c.base, "config")}). Create ${write} first so a write doesn't hide the rest.`);
  }
  const dir = write.slice(0, write.lastIndexOf("/"));
  await withConfigLock(c, dir, () => {
    const cur = existsSync(write) ? readFileSync(write, "utf8") : "";
    const next = rewriteKey(cur, key, value);
    if (next === cur) return;
    const tmp = join(dir, "config.tmp");
    writeFileSync(tmp, next, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, write);
  });
}

function pendingReload(c: ConfigCtx, cur: Map<string, string>): string[] {
  if (!c.boot) return [];
  return Object.entries(CONFIG_KEYS)
    .filter(([k, d]) => d.applies === "reload" && (c.boot!.get(k) ?? null) !== (cur.get(k) ?? null))
    .map(([k]) => k);
}

function listPlugins(c: ConfigCtx, disabled: string[]) {
  // Same roots + precedence as the extension manager: global, then the
  // daemon cwd's project dir (a project plugin shadows a global one).
  const roots: [string, string][] = [[join(c.base, "plugins"), "global"], [join(c.cwd, ".synaps", "plugins"), "project"]];
  const found = new Map<string, any>();
  for (const [dir, scope] of roots) {
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (/\.(backup|update-backup|bak|disabled|old|orig)$|\.backup\./i.test(name)) continue;
      let man: any = null;
      try { man = JSON.parse(readFileSync(join(dir, name, ".synaps-plugin", "plugin.json"), "utf8")); } catch { continue; }
      found.set(name, {
        name, scope,
        description: typeof man?.description === "string" ? man.description.slice(0, 200) : "",
        version: typeof man?.version === "string" ? man.version.slice(0, 32) : null,
        enabled: !disabled.includes(name),
        self: name === SELF_PLUGIN,
      });
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Provider STATUS only: names and kinds. No key, token or URL ever leaves. */
function listProviders(c: ConfigCtx, cfg: Map<string, string>) {
  const out: { name: string; kind: string; source: string; note?: string }[] = [];
  const seen = new Set<string>();
  for (const k of cfg.keys()) {
    const m = /^provider\.([\w-]+)(?:\.(\w+))?$/.exec(k);
    if (!m || seen.has(m[1])) continue;
    seen.add(m[1]);
    out.push({ name: m[1], kind: m[2] === "url" ? "endpoint" : "API key", source: "config" });
  }
  const authPath = c.profile && existsSync(join(c.base, c.profile, "auth.json")) ? join(c.base, c.profile, "auth.json") : join(c.base, "auth.json");
  try {
    const auth = JSON.parse(readFileSync(authPath, "utf8"));
    for (const [name, v] of Object.entries<any>(auth ?? {})) {
      if (!v || typeof v !== "object") continue;
      const oauth = v.type === "oauth";
      let note: string | undefined;
      if (oauth && typeof v.expires === "number") note = v.expires > Date.now() ? "token valid" : "token refreshes on next use";
      out.push({ name, kind: oauth ? "OAuth sign-in" : v.type === "api" || v.type === "api_key" ? "API key" : "credential", source: "login", note });
    }
  } catch {}
  return out;
}

function idleExitFlag(c: ConfigCtx): number | null {
  try {
    const argv = readFileSync(`/proc/${c.daemonPid}/cmdline`, "utf8").split("\0");
    const i = argv.indexOf("--idle-exit");
    return i >= 0 && /^\d+$/.test(argv[i + 1] ?? "") ? Number(argv[i + 1]) : null;
  } catch {
    return null;
  }
}

/** config.get: the snapshot a settings view draws. */
export function configSnapshot(c: ConfigCtx) {
  const { read, write } = configPaths(c);
  const cfg = readConfig(c);
  const disabled = (cfg.get("disabled_plugins") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const exe = c.exe ? c.exe.split("/").pop() : "synaps";
  const tilde = (p: string) => p.replace(c.home, "~");
  return {
    profile: c.profile,
    path: tilde(read),
    writePath: tilde(write),
    writable: !(c.profile && !existsSync(write)) && flock(c.log) !== null,
    values: exposedValues(cfg),
    applies: Object.fromEntries(Object.entries(CONFIG_KEYS).map(([k, v]) => [k, v.applies])),
    pending: pendingReload(c, cfg),
    reloadCmd: `${exe} daemon${c.profile ? ` --profile ${c.profile}` : ""} reload`,
    idleExitRunning: idleExitFlag(c),
    plugins: listPlugins(c, disabled),
    providers: listProviders(c, cfg),
  };
}

/** config.set's key and value, checked (Fail `bad_params`), as they would be written: trimmed,
 *  a list deduplicated (empty is null). Pure: config.set runs it before its gate. */
export function checkSet(key: string, raw: string | null): string | null {
  const def = Object.hasOwn(CONFIG_KEYS, key) ? CONFIG_KEYS[key] : null;
  if (!def) throw new Fail("bad_params", `'${key}' is not one of the editable keys`);
  let value = raw === null ? null : raw.trim();
  if (value !== null && !def.ok(value)) throw new Fail("bad_params", `invalid value for ${key}`);
  if (value !== null && (key === "disabled_plugins" || key === "favorite_models")) {
    const xs = [...new Set(value.split(",").map((x) => x.trim()).filter(Boolean))];
    if (key === "disabled_plugins" && xs.includes(SELF_PLUGIN)) {
      throw new Fail("bad_params", `${SELF_PLUGIN} can't disable itself from its own socket: the next reload would stop the socket. Use the TUI.`);
    }
    value = xs.length ? xs.join(", ") : null;
  }
  return value;
}

/** config.set: one key (`value` null removes it), checked (checkSet), written under the lock;
 *  then the new snapshot. Refusals throw Fail: `bad_params` for the key or value, `conflict` when
 *  the file can't be written (no config of the profile's own, the lock held, an I/O error). */
export async function setConfig(c: ConfigCtx, key: string, raw: string | null) {
  const value = checkSet(key, raw);
  try {
    await writeConfigKey(c, key, value);
  } catch (e: any) {
    throw new Fail("conflict", String(e?.message ?? e));
  }
  c.log(`config: ${key} ${value === null ? "unset" : `= ${value}`} (${configPaths(c).write})`);
  return configSnapshot(c);
}
