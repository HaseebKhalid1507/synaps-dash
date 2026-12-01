# synaps·dash (headless)

A [SynapsCLI](https://github.com/HaseebKhalid1507/SynapsCLI) extension that keeps a **telemetry
store** for its daemon and answers a **local socket**: line-JSON on a 0600 Unix socket in the
daemon's run directory. It's a **plain extension with zero changes to Synaps**: the daemon spawns
it like any other, and its clients (the desktop app, scripts) reach the socket as they reach the
daemon's own `daemon.sock`, locally or forwarded over SSH.

```
daemon ──spawns──▶ synaps-dash ── store: ~/.local/share/synaps-telemetry/telemetry.db
                        │
                        └─ ~/.synaps-cli/run/synaps-telemetry.sock (0600) ◀── clients: info,
                           telemetry.*, config.get / config.set (line-JSON, protocol 1)
```

No HTTP, no port, no token, no browser UI. Version 0.2.0 removed the browser client (`web/`,
the `/ws` session bridge, the MXC palette, `/api/models`, `/api/sessions`) and the HTTP server
that carried it. The last browser version is `a05325d`. An `extension.synaps-dash.port` line
left in a config is ignored.

No dependencies: Bun built-ins only.

## Install (on each daemon's machine)

```bash
git clone https://github.com/HaseebKhalid1507/synaps-dash ~/Projects/synaps-dash
ln -sfn ~/Projects/synaps-dash ~/.synaps-cli/plugins/synaps-dash
synaps daemon reload                       # extensions load at daemon start/reload
ls -l ~/.synaps-cli/run/synaps-telemetry.sock
```

- **Requirements:** [Bun](https://bun.sh) on `PATH`, Linux (the config lock is libc `flock`
  through `bun:ffi`, and the daemon is found through `/proc`), a Synaps daemon.
- **Profiles:** a profile daemon's socket is `synaps-telemetry-<profile>.sock`, in the same run
  dir. Its telemetry is off unless its own config turns it on (see Telemetry).
- **Updating:** changes need `synaps daemon reload` (or `synaps daemon reload-extension
  synaps-dash`).

## The socket (protocol 1)

### Where it is

- **Path:** `<run_dir>/synaps-telemetry.sock` for the default daemon, and
  `<run_dir>/synaps-telemetry-<profile>.sock` for a profile daemon. `<run_dir>` is the
  daemon's run directory (`~/.synaps-cli/run`, the one holding its `daemon*.json`).
- **Mode:** 0600, owned by the daemon's user. It's bound at a private temporary name under
  `umask 0177`, then moved into place, so it never exists with a wider mode.
- **Lifetime:** the socket is there while the extension runs under a **registered daemon**
  (a `daemon*.json` whose pid is the extension's parent), and it's removed when the
  extension stops.
- **Ownership:** an instance serves only while it holds an exclusive lock (`flock`) on
  `<socket path>.lock` beside it, from before it looks at the path until it stops. The kernel
  drops the lock when the process ends, so a crashed instance frees it. The lock file stays.
- **Startup:**
  - the run dir must be a real directory of the daemon's user with no group or other access
    (Synaps makes it 0700): only then is the socket's name its own. Otherwise this instance
    stays dormant;
  - if another instance holds the lock, this one stays dormant;
  - a stale socket left by a process that died is replaced, atomically, and only if the path
    still names that same socket (device and inode) after the check;
  - if another live process answers on the path, this instance stays dormant;
  - if the path is anything other than a socket (a file, a symlink, dangling or not), it's
    left alone and this instance stays dormant;
  - an in-process `synaps` that loads the plugin also stays dormant.

  Each of these cases is logged.
- **Stop:** the path is removed only if it still names this instance's socket. A listener that
  took the path since is left alone.
- **Remote:** forward the socket like the daemon's own, in the **same** `ssh`:

  ```bash
  ssh -N -o ExitOnForwardFailure=yes -o StreamLocalBindMask=0177 \
      -L "$XDG_RUNTIME_DIR/synaps-avante.sock:$RHOME/.synaps-cli/run/daemon.sock" \
      -L "$XDG_RUNTIME_DIR/synaps-telemetry-avante.sock:$RHOME/.synaps-cli/run/synaps-telemetry.sock" \
      avante
  ```

  A forward to a socket that isn't there fails per connection, so the client can say so.

### Framing

- **Encoding and lines:** one UTF-8 JSON object per line, ending in `\n`. A trailing `\r` is
  ignored, and so are blank lines.
- **Order:** a connection can carry any number of requests. They're answered one at a time,
  in order, one reply line per request line (blank lines get none). Requests can be sent
  without waiting for replies; the server stops reading when too many wait (see Limits).
- **Close:** either side can close at any time. A request whose reply wasn't read is simply
  dropped.

### Requests

```json
{"id": 1, "method": "telemetry.spend", "params": {"group": "host", "from": 1793000000000}}
```

| Key | |
|---|---|
| `id` | required: a string of 1 to 128 characters, or an integer. It's echoed in the reply. |
| `method` | required: one of the methods below |
| `params` | an object, or absent or `null` for none. Unknown params are refused. An optional param sent as `null` counts as absent. |

Any other top-level key is refused.

### Replies

```json
{"id": 1, "result": { … }}
{"id": 1, "error": {"code": "bad_params", "message": "group: model|role|host"}}
```

- Exactly one of `result` and `error` is present.
- `id` is `null` only when the request had no usable id: the line wasn't UTF-8 or JSON, wasn't
  an object, had no valid `id`, or was too large to read.
- Clients branch on `code`. The `message` is for people and may change.
- **The order of checks:**
  1. the line (`too_large`, `bad_request`);
  2. the envelope: `id`, `method`, `params` an object (`bad_request`);
  3. the method (`unknown_method`);
  4. its params: names, types, the required ones, and every value the method can refuse:
     `host`, `group`, `bucket`, `sort`, `model`, and `config.set`'s `key` and `value`
     (`bad_params`);
  5. the method's state: telemetry `unavailable`, `config_set_off`, `not_found`, `conflict`.

  So a request gets the same code for its own mistakes whatever the state: `bad_params` for
  `{"group": "nonsense"}` with telemetry on or off, and for an uneditable key with `config.set`
  on or off.

| `code` | When | Connection |
|---|---|---|
| `bad_request` | the line isn't UTF-8 or JSON, isn't an object, has no valid `id`, has no string `method`, has an unknown top-level key, or `params` isn't an object | stays open |
| `too_large` | a request line over the limit (`id` null): the requests before it are answered first, then this error, then the server closes the connection; **or** a reply over the limit (with the request's `id`) | closed, or stays open for a reply over the limit |
| `unknown_method` | no such method | stays open |
| `bad_params` | an unknown param, a param of the wrong type, a missing required param, or a value the method refuses (the message says which) | stays open |
| `not_found` | `telemetry.session`: no such session | stays open |
| `unavailable` | telemetry is off, starting, or its store can't be opened (the message says which) | stays open |
| `config_set_off` | `config.set` while `remote_config` is off (see below) | stays open |
| `conflict` | `config.set` couldn't write: a profile with no config of its own, the lock held by another writer for 3 s, or an I/O error | stays open |
| `internal` | a method failed unexpectedly. The details go to the extension's log only. | stays open |
| `overloaded` | (`id` null) a read would take what's read and not answered past `max_pending_bytes`: of it, the whole requests that fit are kept and answered first (in order), then this error (`too_large` instead if the first line not kept is over the request limit), then the server closes the connection; **or** a connection beyond `max_connections`, answered with only this | closed |

### Limits

| | Limit | `info.limits` |
|---|---|---|
| A request line, without its newline | 65,536 bytes (64 KiB) | `max_request_bytes` |
| A reply line, without its newline | 4,194,304 bytes (4 MiB) | `max_response_bytes` |
| Request lines read and not answered, per connection, at which reading pauses | 16 | `pause_requests` |
| Bytes read and not answered, per connection, at which reading pauses | 262,144 (256 KiB) | `pause_bytes` |
| Bytes read and not answered, per connection | 1,048,576 (1 MiB) | `max_pending_bytes` |
| Connections at once | 16 | `max_connections` |
| Work held with no progress | 30 s | `stall_ms` |

synaps-desk's dash client puts today's largest reply, `telemetry.latency` over all time, at
about 60 KB (its `dash.rs`). `telemetry.session` grows with a session's requests.

- **Read and not answered** counts the request being answered, the requests waiting their
  turn, and an unfinished line. A request is answered once its reply is handed to the socket.
- **Pipelining:** a client may send as much as it likes. From `pause_bytes` or
  `pause_requests` read and not answered, the server stops reading that connection until it
  has answered some, so the kernel's buffers fill and the client's writes wait. These are
  where reading pauses, not caps: one read can bring in more (a few KiB of small requests
  can be hundreds), and they're all answered in turn. A request is worked on only once the
  reply before it is out, so a client that doesn't read its replies stops its own requests.
  The cap is `max_pending_bytes`, and what a connection holds never passes it: of a read that
  would take it past (bytes already in flight when reading stopped), the whole requests that
  fit are kept, with those read before it, and all are answered in turn; the rest is refused
  with `overloaded` as above.
- **Stalls:** a connection holding work that makes no progress for `stall_ms` is closed,
  without a reply: a request line left unfinished while the server reads, a reply the client
  takes none of, or a request its method doesn't answer. An idle connection, with nothing sent
  and not answered, is kept as long as the client likes.
- **So** a connection's buffers hold at most `max_pending_bytes` of requests and one reply,
  and a server's at most `max_connections` times that: about 80 MiB of request and reply
  payload, whatever its clients do. That's a bound on what the protocol buffers, not on the
  process's memory: a request being decoded, a query and its result while the reply is
  built, Bun's and the kernel's socket buffers and the rest of the extension aren't in it.
  A connection's limits don't touch any other's.

### Versioning

`info.result.protocol` is an integer, `1` here. Additions keep it the same: new methods, new
optional params, new result fields, new error codes. A change that an existing client could
misread bumps it: a removed or renamed method or field, a changed type or meaning, a tighter
limit. Clients should call `info` first, check `protocol`, and ignore result fields they don't
know.

### Methods

| Method | Params | Result |
|---|---|---|
| `info` | none | the service, this daemon, telemetry state, `config_set`, the limits, the methods |
| `telemetry.summary` | filters | headline totals: now, all time |
| `telemetry.spend` | filters, `group`: `model` (default), `role` or `host`; `bucket`: `day` (the only one) | daily spend series |
| `telemetry.agents` | filters | per-agent runs, requests, spend |
| `telemetry.cache` | filters | hit rate per day, writes, savings, keep-warm, miss reasons |
| `telemetry.latency` | filters, `model` (a provider prefix is ignored: `anthropic/claude-x` = `claude-x`) | TTFT and total percentiles per day, the split, by context |
| `telemetry.sessions` | filters, `sort`: `cost` (default), `updated` or `requests`; `limit` (clamped to 1–500, default 50); `offset` (from 0, default 0); `q` (title or id contains it; first 200 characters) | `{ total, rows }` |
| `telemetry.heatmap` | filters | the 7 × 24 grid |
| `telemetry.health` | filters | stop reasons, ingest state per source |
| `telemetry.session` | `id` (required; no filters) | one session: its row, its request timeline, its workers |
| `config.get` | none | the config snapshot (below) |
| `config.set` | `key`, `value` (both required) | the config snapshot after the write |

**Filters:**
- `from` and `to`: unix milliseconds, integers ≥ 0. Either can be left out; without them it's
  all time.
- `host`: `[A-Za-z0-9_.-]{1,64}`. Leave it out for all hosts.

Days are local (America/New_York). A metric with no data is `null`, never 0. Money is USD at
API list price.

**Result shapes** for every `telemetry.*` method are in
[`docs/telemetry-api.md`](docs/telemetry-api.md). They're the same JSON the store's router
answers for the path in each section title. `telemetry.summary` is
`/api/telemetry/summary`, and so on; `telemetry.session` is `/api/telemetry/session/<id>`.

`info` example:

```json
{"id": 1, "result": {
  "service": "synaps-telemetry", "protocol": 1, "version": "0.2.0",
  "daemon": {"pid": 814, "profile": null, "daemon_version": "0.12.0", "protocol_version": 3},
  "telemetry": {"enabled": true, "why": null},
  "config_set": "off",
  "limits": {"max_request_bytes": 65536, "max_response_bytes": 4194304, "pause_requests": 16,
             "pause_bytes": 262144, "max_pending_bytes": 1048576, "max_connections": 16, "stall_ms": 30000},
  "methods": ["info", "telemetry.summary", "telemetry.spend", "telemetry.agents", "telemetry.cache",
              "telemetry.latency", "telemetry.sessions", "telemetry.heatmap", "telemetry.health",
              "telemetry.session", "config.get", "config.set"]}}
```

A client checks `daemon.pid` and `daemon.profile` against the daemon it's attached to (its
`Welcome`). Locally the socket sits in that daemon's run dir, but a forwarded path can point
anywhere. While telemetry is off, `telemetry` reads `{"enabled": false, "why": "…"}`, and
every `telemetry.*` method answers `unavailable` with the same reason.

### config.get

The daemon's config file as Synaps reads it:
- **Profile daemon:** `<base>/<profile>/config` if it exists, else `<base>/config`.
- **Default daemon:** `<base>/config`.

Only a **closed set of 25 keys** is shown: `model`, `thinking`, `context_window`,
`compaction_model`, `compaction_mode`, `favorite_models`, `api_retries`, `refusal_retries`,
`subagent_timeout`, `max_tool_output`, `bash_timeout`, `bash_max_timeout`,
`tools.activation_confirm`, `progressive_tool_disclosure`, `events.auto_turn`,
`events.auto_turn_cap`, `context_management.mode`, `cache_ttl`, `memory.backend`,
`daemon.idle_exit_secs`, `daemon.prompt_abandon_secs`, `daemon.parked_evict_secs`,
`startup.quick_start`, `startup.extensions_ready_timeout_secs`, `disabled_plugins`. Provider
keys, `server.*`, `auth.*`, `bridge.*` and `shell.*` are never shown.

| Field | |
|---|---|
| `profile` | the daemon's profile, or `null` |
| `path`, `writePath` | the file read and the file a write goes to (`~` for the home dir) |
| `writable` | the write file can be written (a profile with no config of its own can't be, because writing would hide the default config from it) and `flock` is available |
| `values` | each of the 25 keys → its raw value, or `null` when it's not set |
| `applies` | each key → `reload` (after `synaps daemon reload`), `live`, `start` (next daemon start) or `launch` |
| `pending` | `reload` keys changed since the daemon started, still waiting for a reload |
| `reloadCmd` | the command that reloads this daemon |
| `idleExitRunning` | the running daemon's `--idle-exit` seconds, or `null` |
| `plugins` | `[{name, scope: "global"\|"project", description, version, enabled, self}]` |
| `providers` | `[{name, kind, source: "config"\|"login", note?}]`: names and kinds only, never a key, token or URL |

### config.set

`{"key": "<one of the 25>", "value": "<string>" | null}` sets the key, or removes it when
`value` is `null`.
- **Validation:** each key has its validator. Lists (`favorite_models`, `disabled_plugins`)
  are trimmed and deduplicated, and `disabled_plugins` can't include `synaps-dash` itself.
- **The write:** it takes the same `flock` on `<dir>/config.lock` that Synaps takes, then
  writes a temp file and renames it over the config, 0600. Comments and every other line are
  kept byte for byte, and a later duplicate of the key is dropped (the parser is last-wins).
- **Result:** the snapshot after the write. The daemon reads its config at start, so `applies`
  and `pending` say when the change takes effect.

**Off unless `remote_config = on`.** `config.set` answers `config_set_off` and writes nothing
until the plugin config says otherwise:

```
extension.synaps-dash.remote_config = on        # in the daemon's config
```

The setting is read when the extension starts. `info.config_set` shows which way it's set, and
`config.get` works either way.

**Why it can't be finer.** The socket can't tell a caller on the daemon's machine from one
forwarded to it. The kernel names only the last hop (`SO_PEERCRED`). Measured with this
deployment's launcher shape (`ssh -L` from another machine to this socket), the forwarded
connection arrives from the user's own `sshd-session` process: the same uid as a local caller,
with an unreadable `/proc/<pid>/exe` (it's non-dumpable) and a `comm`/`cmdline` the process
sets for itself. Any other same-user relay (socat, an `ssh -R`, a proxy) hides where a request
came from in the same way. So until remote writes are decided, there is one switch, and it's
off.

## Security boundary

The socket is 0600 in the daemon's run dir (itself 0700; the extension won't serve in a run dir
that others can enter), so only the daemon's user, and root, can connect. The filesystem is the gate, as it is for `daemon.sock`, so there's no token.
Nothing on the socket starts a session, sends input, or reads messages, prompts, env or tool
output:

- **`telemetry.*`** is read-only aggregates and session headers: ids, titles, token counts,
  costs, timings. The store reads Synaps' logs read-only and keeps its own SQLite file.
  Nothing is sent anywhere.
- **`config.get`** shows the closed key set, and providers by name and kind.
- **`config.set`** is off by default (above). When it's on, it writes only the closed key set,
  each value through its validator, under Synaps' own lock with an atomic rename, and it
  refuses to write for a profile that has no config of its own.

## Telemetry

The extension keeps a local telemetry store: what you spent, per day, model, host and agent;
how well the prompt cache held; how fast the provider answered. It's built from the logs
Synaps already writes. Nothing new gets logged, and nothing leaves the machine.

**What it reads.** Every source is read-only: opened `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`, read and
closed, never written, moved, truncated or locked. Symlinks and FIFOs are skipped, not followed.

| Source | Gives |
|---|---|
| `~/.cache/synaps/api-log.jsonl` (+ `.1 … .N`) | one row per provider request: model, tokens, cache TTL split, timings, stop reason, worker/keep-warm flags, cache-miss reason; with SynapsCLI #322 also the session id, worker agent/handle and `cost_usd` |
| `~/.cache/synaps/request-trace.jsonl` (+ `.1 … .N`) | per-request timings (headers, first model event, stream end), retries, wire size. Joined on the provider request id |
| `sessions/*.json` | session headers: title, model, totals, `session_cost`. Only a bounded head is parsed (everything before `api_messages`); subagent `archive_path`s are found by a chunked scan (that's how workers link to their parent). Files that aren't sessions are skipped and counted |
| `~/.synaps-cli/subagent-history/*/sa_N.json` | worker runs: agent name, model, status (head of the file only) |
| `synaps.log.*` | legacy `Token Usage:` lines, for cache hit % where the api-log didn't exist yet |

**How it counts:**
- **Spend:** request-level spend comes from the api-log, priced with a port of SynapsCLI's
  `pricing.rs` (`telemetry/pricing.ts`, API list price).
- **Hosts:** each session is labelled with the machine it ran on. Copies between machines
  don't move it, and it's `unknown` when identical copies leave no way to tell.
- **No double counting:** a session's own `session_cost` is used only when its machine logged
  no api-log rows for it, so nothing is counted twice and the per-host numbers add up to the
  total.
- **Compaction:** compaction calls never reach the api-log, so request-level spend runs a
  little under `session_cost` (about 15% lately).
- **Days:** local (America/New_York).

**How it ingests:**
- **The loop:** ingest runs every 5 s in a worker process (`telemetry/worker.ts`, started by
  the extension, over IPC), so the extension never waits on it. A watchdog kills and replaces
  the worker if it goes quiet; whichever way a worker ends, the kernel closes everything it
  had open. If the extension goes, its worker sees the channel close and exits.
- **Logs:** each log is tailed from a saved byte offset per (file, inode). Synaps rotates by
  rename, so a rotated generation is finished from where it left off and the fresh file is
  read from 0. A file is open only while a pass reads it.
- **Generations:** an inode doesn't name a generation (ext4 gives a freed inode to the next
  file created, so the fresh log can sit on the dropped one's inode), and no sample of a file
  does either (two generations can share their first bytes, their size and their last
  records). So a saved offset is used only when it's proved to be this file's, by the first
  of these that applies:
  - **its birth time:** the same inode on the same device, born at the same nanosecond (statx
    btime: ext4, btrfs, xfs and tmpfs keep one). A reused inode is born when it's reused,
    after the pass that saw the old file, so a birth time is trusted only once it's older
    than 2 s (far past the clock's granularity) when it's saved. Born at another time: another
    file, read from 0.
  - **its status unchanged since the last pass** (device, size, mtime and ctime, the ctime
    older than 2 s when saved): nothing was written to it, so nothing needs reading.
  - **its content:** the store keeps the SHA-256 of every byte the offset covers, and the
    file's first that-many bytes must hash to it. Where there's no birth time, that rereads
    those bytes for each file changed since the last pass.

  Otherwise the file is read again from 0, and since every insert is idempotent, that costs
  time, never a record. What was seen but not read of a generation that is gone is counted
  (`lost_bytes`, a lower bound).

  **What this assumes:** logs are only appended to and rotated by rename, as Synaps does.
  Outside that, a proof can pass for a file that has changed:
  - a log rewritten in place on the same inode (truncated and written again, or overwritten by
    `cp`/`rsync` modes that write into an existing file) is caught only if it's then shorter
    than the offset, as with `tail -F`;
  - a wall clock stepped back past a birth time can, in principle, let a reused inode be born
    at the same nanosecond as the file it replaces;
  - a restore that brings back inodes with their old birth time or status (a snapshot or raw
    image, or a filesystem that sets them as it likes) can match an old offset.

  After such a restore, deleting the saved offsets (the rows of `ingest_state`, never the
  store) makes every log be read again from 0: that costs time, never a record.
- **Errors:** only `ENOENT` says a file or directory isn't there. Any other failure to look it
  up, list, open, stat or read it (`EACCES`, `ENOTDIR`, `EMFILE`, `EIO`…) is an error, not a
  skipped or a missing file: it's counted, `last_error` says why, no saved offset of that log
  ages out on that pass, and it's tried again on the next one. A source root's layout (a home
  dir or a snapshot dir) is looked at again on every pass, so a root that can't be looked into
  is an error, never taken for the other layout. Only symlinks, FIFOs, sockets and devices are
  skipped (`skipped_files`).
- **Rollups:** the worker keeps daily rollups, so queries read a row per day, not a row per
  request.
- **Errors:** they're counted in `telemetry.health` and never take the extension down.

**The store is not a cache you can rebuild.**
- **Why:** Synaps keeps one rotated generation of each log by default
  (`telemetry_log_generations`, up to 50 MB each), so everything older than the oldest
  generation exists only in this store. Back it up, and don't delete it.
- **Retention:** raising `telemetry_log_generations` in the Synaps config gives ingest more
  slack when the extension isn't running.
- **Access:** the store holds titles, costs and paths, so it's owner-only. The directory is
  `0700`, and the database (with its `-wal`/`-shm`) is `0600`.

### Plugin config

Set these as `extension.synaps-dash.<key> = …` in the Synaps config:

| Key | Default | |
|---|---|---|
| `telemetry` | unset: on for the default daemon, off for a profile daemon | `off` disables the store, the ingest and every `telemetry.*` method (`unavailable`). A profile daemon (`--profile webproto`, the sandbox) only runs telemetry with an explicit `telemetry = on`, see below |
| `telemetry_db` | `~/.local/share/synaps-telemetry/telemetry.db` (`telemetry-<profile>.db` for a profile) | SQLite (WAL). The only copy of rotated-away history: don't delete it |
| `telemetry_host` | short hostname | the label for this machine's rows (`host` in the filters). Changing it labels new rows only, so earlier rows keep the old label until they're relabelled in place. Never fix a label by deleting the store |
| `telemetry_sources` | (none) | extra read-only roots, `host=path,…`: a home dir, or a snapshot dir laid out as `cache/ sessions/ subagent-history/ logs/`. An entry named like `telemetry_host` replaces this daemon's own sources |
| `remote_config` | unset: off | `on` lets `config.set` write (see "config.set") |

These keys deliberately have no manifest default. Synaps hands a manifest default to the
extension as if you had configured it, so "unset" has to stay unset for the profile rule and
for `remote_config`.

Synaps resolves each key from, in order:
1. the daemon's env `SYNAPS_EXTENSION_SYNAPS_DASH_<KEY>`;
2. `~/.synaps-cli/plugins/synaps-dash/config` (**shared by every profile**);
3. `extension.synaps-dash.<key>` in the profile's config. A profile without its own config
   reads the default one.

**Opting a profile daemon in.** Put it in that profile's own config, not in the shared plugin
config, and don't set `telemetry = on` in the default config (unset already means on there):

```bash
# ~/.synaps-cli/webproto/config
extension.synaps-dash.telemetry = on
```

It then reads `~/.synaps-cli/webproto/sessions` and the profile's `synaps.log.*` into
`telemetry-webproto.db`. The api-log and request trace in `~/.cache/synaps` are shared by
every profile, so the sandbox sees the main daemon's requests too, under its own host label.
A profile daemon never writes the default daemon's DB, even if a shared config names it.

**Pointing a sandbox at the main data on purpose.** A `telemetry_sources` entry with the same
name as `telemetry_host` replaces the daemon's own sources:

```bash
# ~/.synaps-cli/webproto/config
extension.synaps-dash.telemetry = on
extension.synaps-dash.telemetry_host = bella
extension.synaps-dash.telemetry_sources = bella=/home/haseeb,jade=/home/haseeb/Jawz/workspace/synaps-telemetry/raw/jade
```

That reads exactly what the main daemon reads (main sessions, both hosts), still into
`telemetry-webproto.db`, and still read-only.

### The CLI

The CLI drives the same store and router, by path:

```bash
bun telemetry/cli.ts backfill --db /tmp/t.db --src bella=$HOME --src jade=/path/to/jade-snapshot
bun telemetry/cli.ts stats --db /tmp/t.db
bun telemetry/cli.ts query --db /tmp/t.db '/api/telemetry/summary?host=bella'
```

To ask a running extension instead:

```bash
python3 -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); s.sendall(b"{\"id\":1,\"method\":\"info\"}\n"); print(s.makefile().readline(), end="")' ~/.synaps-cli/run/synaps-telemetry.sock
```

## Development

```bash
bun test
```

- **`test/telemetry/`:** parsers, rotation and offsets, grain and additivity, DST, pricing (all
  of `pricing.rs`'s tests), the routes, a perf guard.
- **`test/headless/`:** the socket. `socket.test.ts` runs the real `main.ts` under a fake
  daemon (`fake-daemon.ts`, which registers its pid and speaks the extension JSON-RPC) and
  checks only what a client sees. `conn.test.ts` drives the connection and dispatch directly.

Every test lives in a `mkdtemp` home, and none touches a real store, config, socket or port.
`PERF=1` tightens the timing bounds on a quiet machine.

A separate sandbox profile keeps experiments away from your live daemon:

```bash
mkdir -p /tmp/synaps-sandbox/.synaps/plugins
ln -sfn "$PWD" /tmp/synaps-sandbox/.synaps/plugins/synaps-dash
cd /tmp/synaps-sandbox && SYNAPS_PROFILE=webproto synaps daemon --profile webproto --detach
ls -l ~/.synaps-cli/run/synaps-telemetry-webproto.sock
```
