// remote_config as Synaps delivers it: only keys the manifest declares reach the extension
// (agent-engine extensions/manager.rs resolve_config_with_env; see test/telemetry/manifest.test.ts),
// so the switch for config.set must be declared, and declared WITHOUT a default: a manifest
// default is handed over as if configured, and unset must stay off.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const manifest = JSON.parse(readFileSync(join(import.meta.dir, "../../.synaps-plugin/plugin.json"), "utf8"));
const entries = manifest.extension.config as { key: string; default?: unknown }[];

test("the manifest declares remote_config with no default, and no port (no HTTP)", () => {
  const rc = entries.find((e) => e.key === "remote_config");
  expect(rc).toBeDefined();
  expect("default" in rc!).toBe(false);
  expect(entries.map((e) => e.key)).not.toContain("port");
  expect(manifest.extension.args).toEqual(["main.ts"]);
});
