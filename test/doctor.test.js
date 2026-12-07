import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { areaDir, doctor, mcpEntry } from "../dist/doctor.js";
import { installGuard } from "../dist/setup.js";

test("areaDir: the folder of a pattern, none for file patterns", () => {
  assert.equal(areaDir("/u/Privat/**"), "/u/Privat");
  assert.equal(areaDir("/u/Privat"), "/u/Privat");
  assert.equal(areaDir("**/*.steuer.*"), undefined);
});

test("doctor finds missing, stale and mismatched parts", async () => {
  const home = mkdtempSync(join(tmpdir(), "keephouse-doc-"));
  const area = join(home, "Privat");
  const cfgDir = join(home, "cfg");
  mkdirSync(cfgDir);
  writeFileSync(join(cfgDir, "config.yaml"), `servers:\n  m: { url: http://127.0.0.1:9/v1, models: { x: {} } }\nblocked_paths: ["${area}/**"]\n`);
  writeFileSync(join(cfgDir, "token"), "tok123\n");
  const env = { KEEPHOUSE_CONFIG: process.env.KEEPHOUSE_CONFIG, KEEPHOUSE_PORT: process.env.KEEPHOUSE_PORT, CODEX_HOME: process.env.CODEX_HOME };
  process.env.KEEPHOUSE_CONFIG = join(cfgDir, "config.yaml");
  process.env.KEEPHOUSE_PORT = "9"; // nothing listens there
  delete process.env.CODEX_HOME;
  try {
    // Claude Code: stdio entry to a file that is gone, guard installed, sandbox without the area
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { keephouse: { command: "node", args: [join(home, "old", "cli.js")] } } }));
    installGuard("claude", ["node", "/usr/bin/true"], home);
    // Codex: entry and profile, but sandbox_mode switches the profile off
    mkdirSync(join(home, ".codex"));
    writeFileSync(join(home, ".codex", "config.toml"), `sandbox_mode = "workspace-write"\ndefault_permissions = "kh"\n\n[permissions.kh.filesystem]\n"${area}" = "deny"\n\n[mcp_servers.keephouse]\ncommand = "npx"\nargs = ["-y", "keephouse"]\n`);
    // pi: HTTP entry with an old token, no guard, no alias
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "mcp.json"), JSON.stringify({ mcpServers: { keephouse: { url: "http://127.0.0.1:8765/mcp/old" } } }));

    assert.deepEqual(mcpEntry("codex", home), { url: undefined, command: ["npx", "-y", "keephouse"], off: false });
    const lines = await doctor(home, ["claude", "codex", "pi", "opencode"]);
    const line = (re) => lines.find(([, t]) => re.test(t)) ?? assert.fail(`no line ${re}: ${JSON.stringify(lines)}`);
    assert.deepEqual(line(/^config/)[0], true);
    assert.deepEqual(line(/^server m/)[0], false);
    assert.match(line(/Claude Code: MCP/)[1], /file missing/);
    assert.equal(line(/Claude Code: guard/)[0], true);
    assert.match(line(/Claude Code: sandbox/)[1], /off/);
    assert.equal(line(/Codex: MCP/)[0], true);
    assert.match(line(/Codex: guard/)[1], /missing/);
    assert.match(line(/Codex: sandbox_mode/)[1], /ignored/);
    assert.match(line(/pi: MCP/)[1], /token does not match/);
    assert.match(line(/pi: no alias/)[1], /keephouse run/);
    assert.match(line(/opencode: no keephouse MCP entry/)[1], /setup/);
    assert.ok(!JSON.stringify(lines).includes("tok123"), "the token is never shown");
  } finally {
    for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});
