// A stand-in for `synaps daemon`, run as `bun fake-daemon.ts daemon '<json>'` (its argv holds
// `daemon`, which the extension checks in /proc/<ppid>/cmdline). It registers itself in the run
// dir as a daemon does (`daemon[-<profile>].json` with its own pid), spawns the extension the way
// the daemon spawns any extension (stdio, LSP-style Content-Length JSON-RPC), sends `initialize`
// with the plugin config, and when its own stdin closes (the test is done with it) asks the
// extension to `shutdown` and waits for it, as the daemon does when it stops.
//
// stdout, one line each: `CHILD <pid>`, then `RPC <json>` for every frame the extension sends,
// then `EXIT <code>`. The extension's stderr (its log) goes to `<run>/../extension-<pid>.log`.
import { writeFileSync, openSync } from "node:fs";
import { join, dirname } from "node:path";

// register_after_ms: register that long after spawning the extension (default 0: before it).
type Args = { run: string; profile: string | null; config: Record<string, string>; main: string; exe?: string; register_after_ms?: number };
const a: Args = JSON.parse(process.argv[3]);

const register = () => writeFileSync(
  join(a.run, a.profile ? `daemon-${a.profile}.json` : "daemon.json"),
  JSON.stringify({ socket: join(a.run, "daemon.sock"), protocol_version: 3, daemon_version: "0.12.0-fake", profile: a.profile, pid: process.pid, exe: a.exe ?? "/usr/local/bin/synaps" }),
);

if (!a.register_after_ms) register();

const logFd = openSync(join(dirname(a.run), `extension-${process.pid}.log`), "a");
const child = Bun.spawn(["bun", a.main], { stdin: "pipe", stdout: "pipe", stderr: logFd, cwd: process.cwd(), env: process.env });
process.stdout.write(`CHILD ${child.pid}\n`);

let nextId = 1;
function send(method: string, params: unknown) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params });
  child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  child.stdin.flush();
}

(async () => {
  let buf = Buffer.alloc(0);
  for await (const chunk of child.stdout as any) {
    buf = Buffer.concat([buf, Buffer.from(chunk)]);
    for (;;) {
      const sep = buf.indexOf("\r\n\r\n");
      if (sep < 0) break;
      const m = /Content-Length:\s*(\d+)/i.exec(buf.subarray(0, sep).toString());
      if (!m) { buf = Buffer.alloc(0); break; }
      const len = Number(m[1]);
      if (buf.length < sep + 4 + len) break;
      process.stdout.write(`RPC ${buf.subarray(sep + 4, sep + 4 + len).toString()}\n`);
      buf = buf.subarray(sep + 4 + len);
    }
  }
})();

send("initialize", { protocol_version: 1, config: a.config });
if (a.register_after_ms) setTimeout(register, a.register_after_ms);

let ending = false;
async function end() {
  if (ending) return;
  ending = true;
  try { send("shutdown", null); } catch {}
  const t = setTimeout(() => child.kill(9), 5000);
  const code = await child.exited;
  clearTimeout(t);
  process.stdout.write(`EXIT ${code}\n`);
  process.exit(0);
}
process.stdin.on("end", end);
process.stdin.on("close", end);
process.stdin.resume();
