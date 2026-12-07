import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import { AGENTS, installGuard, modelIds, serverCommand, serverName, uninstallGuard, withHook, withoutHook } from "../dist/setup.js";

test("installGuard writes a working guard for each agent", async () => {
  const home = mkdtempSync(join(tmpdir(), "keephouse-home-"));
  const priv = join(home, "Privat");
  mkdirSync(priv);
  const cfg = join(home, "config.yaml");
  writeFileSync(cfg, `servers:\n  m: { url: http://m/v1, models: { x: {} } }\nblocked_paths: ["${priv}/**"]\n`);
  const cmd = [process.execPath, resolve("dist/cli.js")];
  const oldCfg = process.env.KEEPHOUSE_CONFIG, oldCodex = process.env.CODEX_HOME;
  process.env.KEEPHOUSE_CONFIG = cfg; // the spawned hook inherits it
  delete process.env.CODEX_HOME;
  try {
    // Claude Code and Codex: JSON hook entries, existing content kept, backup made
    mkdirSync(join(home, ".codex"));
    writeFileSync(join(home, ".codex", "hooks.json"), JSON.stringify({ hooks: { Stop: [] } }));
    assert.match(installGuard("codex", cmd, home), /trust it: type \/hooks/);
    const codex = JSON.parse(readFileSync(join(home, ".codex", "hooks.json"), "utf8"));
    assert.deepEqual(codex.hooks.Stop, []);
    assert.equal(codex.hooks.PreToolUse[0].matcher, "^(Bash|apply_patch)$");
    assert.ok(existsSync(join(home, ".codex", "hooks.json.bak-keephouse")));
    installGuard("claude", cmd, home);
    assert.match(JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8")).hooks.PreToolUse[0].hooks[0].command, / hook$/);

    // pi: load the generated extension and feed it tool calls
    installGuard("pi", cmd, home);
    const pi = await import(pathToFileURL(join(home, ".pi", "agent", "extensions", "keephouse.ts")).href);
    let onToolCall;
    pi.default({ on: (name, fn) => name === "tool_call" && (onToolCall = fn) });
    assert.match((await onToolCall({ toolName: "read", input: { path: "k.txt" } }, { cwd: priv })).reason, /blocked/);
    assert.equal(await onToolCall({ toolName: "read", input: { path: "/tmp/x" } }, { cwd: home }), undefined);

    // opencode: load the generated plugin; a blocked call throws
    installGuard("opencode", cmd, home);
    const oc = await import(pathToFileURL(join(home, ".config", "opencode", "plugins", "keephouse.ts")).href);
    let before;
    await oc.default.setup({ location: { directory: home }, tool: { hook: async (name, fn) => name === "execute.before" && (before = fn) } });
    assert.throws(() => before({ tool: "shell", input: { command: `cat ${priv}/k.txt` } }), /blocked/);
    assert.doesNotThrow(() => before({ tool: "shell", input: { command: "ls src" } }));

    // uninstallGuard takes each one back out and keeps the rest
    for (const bin of ["claude", "codex", "pi", "opencode"]) assert.match(uninstallGuard(bin, home), /removed/);
    assert.deepEqual(JSON.parse(readFileSync(join(home, ".codex", "hooks.json"), "utf8")), { hooks: { Stop: [] } });
    assert.ok(!existsSync(join(home, ".pi", "agent", "extensions", "keephouse.ts")));
    assert.ok(!existsSync(join(home, ".config", "opencode", "plugins", "keephouse.ts")));
    assert.equal(uninstallGuard("codex", home), undefined); // nothing left: no second backup
  } finally {
    if (oldCfg === undefined) delete process.env.KEEPHOUSE_CONFIG;
    else process.env.KEEPHOUSE_CONFIG = oldCfg;
    if (oldCodex !== undefined) process.env.CODEX_HOME = oldCodex;
  }
});

test("serverCommand: npx cache goes through npx, a checkout runs the file", () => {
  assert.deepEqual(serverCommand("/Users/x/.npm/_npx/abc/node_modules/@me/lh/dist/cli.js", "@me/lh"), ["npx", "-y", "@me/lh"]);
  // the default is our own package name, never a foreign package that happens to share the command name
  const own = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).name;
  assert.deepEqual(serverCommand("/Users/x/.npm/_npx/abc/node_modules/x/dist/cli.js"), ["npx", "-y", own]);
  assert.deepEqual(serverCommand("/Users/x/Projects/keephouse/dist/cli.js").slice(1), ["/Users/x/Projects/keephouse/dist/cli.js"]);
  assert.match(serverCommand("/x/cli.js")[0], /node$/);
});

test("AGENTS register globally with each tool's own command", () => {
  const argv = Object.fromEntries(AGENTS.map((a) => [a.bin, a.add(["node", "/c.js"]).join(" ")]));
  assert.equal(argv.claude, "claude mcp add --scope user keephouse -- node /c.js");
  assert.equal(argv.codex, "codex mcp add keephouse -- node /c.js");
  assert.equal(argv.opencode, "opencode mcp add --global keephouse -- node /c.js");
  assert.equal(argv.pi, "pi mcp add keephouse -- node /c.js");
});

test("modelIds and serverName", () => {
  assert.deepEqual(modelIds({ data: [{ id: "a" }, { id: "b" }] }), ["a", "b"]);
  assert.deepEqual(modelIds({ models: [{ name: "q" }], data: [{ id: "q" }] }), ["q"]);
  assert.deepEqual(modelIds({}), []);
  assert.equal(serverName("http://gpubox.example.lan:8300/v1", []), "gpubox");
  assert.equal(serverName("http://127.0.0.1:8080/v1", []), "local");
  assert.equal(serverName("http://localhost:11434/v1", ["local"]), "local2");
});

test("withHook adds the hook once and keeps the other settings", () => {
  const before = { model: "x", hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "other" }] }], Stop: [] } };
  const after = withHook(before, ["/usr/bin/node", "/a b/cli.js"]);
  assert.equal(after.model, "x");
  assert.deepEqual(after.hooks.Stop, []);
  assert.equal(after.hooks.PreToolUse.length, 2);
  assert.equal(after.hooks.PreToolUse[1].hooks[0].command, '/usr/bin/node "/a b/cli.js" hook');
  assert.match(after.hooks.PreToolUse[1].hooks[0].statusMessage, /keephouse/);
  assert.deepEqual(withHook(after, ["/usr/bin/node", "/a b/cli.js"]), after);
  assert.equal(withHook({}, ["n", "c"]).hooks.PreToolUse.length, 1);
});

test("withoutHook removes keephouse hooks, also old ones without statusMessage, and nothing else", () => {
  const other = { matcher: "*", hooks: [{ type: "command", command: "other hook" }] };
  const old = { matcher: "Bash", hooks: [{ type: "command", command: "/n /x/keephouse/dist/cli.js hook" }, { type: "command", command: "mine" }] };
  const before = { model: "x", hooks: { PreToolUse: [other, old], Stop: [] } };
  assert.deepEqual(withoutHook(withHook(before, ["/opt/kh/cli.js"])), {
    model: "x", hooks: { PreToolUse: [other, { matcher: "Bash", hooks: [{ type: "command", command: "mine" }] }], Stop: [] },
  });
  assert.deepEqual(withoutHook(withHook({}, ["npx", "-y", "keephouse"])), { hooks: {} });
  assert.deepEqual(withoutHook({ model: "x" }), { model: "x" });
});

test("setup end to end: probes the server, writes a valid config, finds no agents", async () => {
  const srv = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "m1" }, { id: "m2" }] }));
  });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${srv.address().port}/v1`;
  const dir = mkdtempSync(join(tmpdir(), "keephouse-setup-"));
  const cfg = join(dir, "cfg", "config.yaml");
  const answers = [url, "", "y", "", "y", "~/Projects, ~/Work", "~/Privat/**", ""].join("\n") + "\n";
  try {
    const out = await new Promise((ok, fail) => {
      const p = spawn(process.execPath, ["dist/cli.js", "setup"], {
        env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: dir, KEEPHOUSE_CONFIG: cfg },
      });
      let text = "";
      p.stdout.on("data", (d) => (text += d));
      p.stderr.on("data", (d) => (text += d));
      p.on("close", (code) => (code === 0 ? ok(text) : fail(new Error(`exit ${code}: ${text}`))));
      p.stdin.end(answers);
    });
    assert.match(out, /models: m1, m2/);
    assert.match(out, /Done\./);
    const written = parse(readFileSync(cfg, "utf8"));
    assert.deepEqual(written.servers.local, {
      url, privacy: "local", concurrency: 1, models: { m1: { strength: "medium" }, m2: { strength: "medium" } },
    });
    assert.equal(written.tools, "read");
    assert.deepEqual(written.tool_dirs, ["~/Projects", "~/Work"]);
    assert.deepEqual(written.blocked_paths, ["~/Privat/**"]);
  } finally {
    srv.close();
  }
});
