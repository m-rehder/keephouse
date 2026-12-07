// One test per finding of the code audit of 2026-12-07.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { checkToolCall, isBlocked } from "../dist/blocked.js";
import { parseConfig } from "../dist/config.js";
import { run } from "../dist/delegate.js";
import { addAlias, installLock } from "../dist/lock.js";
import { createServer } from "../dist/mcp.js";
import { seatbeltProfile } from "../dist/sandbox.js";
import { serveToken } from "../dist/serve.js";
import { installGuard } from "../dist/setup.js";

const dir = () => mkdtempSync(join(tmpdir(), "keephouse-reg-"));

test("a private file stays private through a symlink, another spelling and another case", () => {
  const t = dir(); // as written, e.g. /var/…, which is a link to /private/var/… on macOS
  mkdirSync(join(t, "Privat"));
  writeFileSync(join(t, "Privat", "k.txt"), "x");
  symlinkSync(join(t, "Privat", "k.txt"), join(t, "link.txt"));
  const pats = [`${t}/Privat/**`];
  assert.ok(isBlocked(join(t, "link.txt"), pats));
  assert.ok(isBlocked(join(realpathSync(t), "Privat", "k.txt"), pats)); // the resolved spelling of the same file
  assert.ok(isBlocked(join(t, "link.txt"), [`${realpathSync(t)}/Privat/**`])); // and the pattern written that way
  assert.ok(!isBlocked(join(t, "other.txt"), pats));
  assert.ok(checkToolCall({ tool_name: "Bash", tool_input: { command: `cat ${t}/link.txt` }, cwd: t }, pats));
  const lower = join(t, "privat", "k.txt");
  if (existsSync(lower)) assert.ok(isBlocked(lower, pats)); // file systems that ignore case (macOS)
});

test("here-documents: an unquoted body with $(…) is still checked", () => {
  const pats = ["/srv/secret/**"];
  const deny = (command) => checkToolCall({ tool_name: "Bash", tool_input: { command }, cwd: "/work" }, pats);
  assert.ok(deny("cat <<EOF\n$(cat /srv/secret/k.txt)\nEOF"));
  assert.ok(deny("cat <<EOF\n`cat /srv/secret/k.txt`\nEOF"));
  assert.ok(deny("cat <<EOF\n$(cat /srv/secret/k.txt)")); // no end marker
  assert.equal(deny("cat <<'EOF'\n$(cat /srv/secret/k.txt)\nEOF"), undefined); // quoted: plain text for the program
  assert.equal(deny("git commit -F - <<EOF\nguard: /srv/secret/** is blocked\nEOF"), undefined);
});

test("run: a failed model does not take down one whose name it starts with", async () => {
  const cfg = parseConfig("servers:\n  s: { url: http://s/v1, models: { mid2: { tasks: [x] }, mid: { tasks: [x] } } }\n");
  const call = async (_c, t) => {
    if (t.model === "mid2") throw new Error("boom");
    return { text: "ok", server: t.server, model: t.model, seconds: 0 };
  };
  assert.equal((await run(cfg, { kind: "x" }, [], call, async () => true)).model, "mid");
});

test("parseConfig rejects values that would hang or silently disable a model", () => {
  const cfg = (server, model = "{}") => `servers:\n  s: { url: http://s/v1, ${server}models: { m: ${model} } }\n`;
  assert.throws(() => parseConfig(cfg("concurrency: 0, ")), /concurrency of server 's'/);
  assert.throws(() => parseConfig(cfg("privacy: lokal, ")), /privacy of server 's' must be one of local, external/);
  assert.throws(() => parseConfig(cfg("", "{ strength: hi }")), /strength of model 's\/m'/);
  assert.throws(() => parseConfig(cfg("", "{ tools: write }")), /tools of model/);
  assert.ok(parseConfig(cfg("concurrency: 2, privacy: local, tools: read, ", "{ strength: high }")));
});

test("seatbeltProfile refuses patterns it cannot express", () => {
  assert.throws(() => seatbeltProfile(["/u/{Privat,Steuer}/**"]), /one pattern per folder/);
  assert.throws(() => seatbeltProfile(["/u/Priva[t]/**"]), /one pattern per folder/);
});

test("an unknown command prints the usage instead of starting the server", () => {
  const r = spawnSync(process.execPath, [resolve("dist/cli.js"), "docter"], { encoding: "utf8", input: "", timeout: 10_000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown command 'docter'\nusage: keephouse/);
});

test("the pi guard refuses tool calls when keephouse cannot be started", async () => {
  const home = dir();
  installGuard("pi", ["/nonexistent/keephouse"], home);
  const pi = await import(pathToFileURL(join(home, ".pi", "agent", "extensions", "keephouse.ts")).href);
  let onToolCall;
  pi.default({ on: (name, fn) => name === "tool_call" && (onToolCall = fn) });
  const r = await onToolCall({ toolName: "read", input: { path: "/tmp/x" } }, { cwd: home });
  assert.equal(r.block, true);
  assert.match(r.reason, /cannot start \(\/nonexistent\/keephouse\)/);
});

test("delegate refuses relative file paths", async () => {
  const t = dir();
  const old = process.env.KEEPHOUSE_CONFIG;
  process.env.KEEPHOUSE_CONFIG = join(t, "config.yaml"); // the call log goes next to it
  try {
    const server = createServer(parseConfig("servers:\n  s: { url: http://127.0.0.1:9/v1, models: { m: {} } }\n"));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const r = await client.callTool({ name: "delegate", arguments: { task: "x", files: ["notes/a.txt"] } });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /'notes\/a.txt' is a relative path/);
    await client.close();
  } finally {
    if (old === undefined) delete process.env.KEEPHOUSE_CONFIG;
    else process.env.KEEPHOUSE_CONFIG = old;
  }
});

test("serveToken replaces an emptied or cut-off token file", () => {
  const file = join(dir(), "token");
  writeFileSync(file, "\n");
  const token = serveToken(file);
  assert.match(token, /^[0-9a-f]{48}$/);
  assert.equal(readFileSync(file, "utf8").trim(), token);
  assert.equal(serveToken(file), token);
});

test("addAlias adds the alias once and never replaces one that is there", () => {
  const rc = join(dir(), ".zshrc");
  writeFileSync(rc, "export A=1\n");
  assert.match(addAlias(rc, "pi", ["keephouse"]), /alias in/);
  assert.match(readFileSync(rc, "utf8"), /^export A=1\n\n# keephouse: .*\nalias pi='keephouse run pi'\n$/);
  const before = readFileSync(rc, "utf8");
  assert.match(addAlias(rc, "pi", ["node", "/x/cli.js"]), /already has an alias for pi/);
  assert.equal(readFileSync(rc, "utf8"), before);
  assert.match(addAlias(rc, "opencode", ["keephouse"]), /alias in/); // another program still gets its own
});

test("the backup keeps the original when keephouse changes a file twice", () => {
  const home = dir();
  mkdirSync(join(home, ".claude"));
  const file = join(home, ".claude", "settings.json");
  writeFileSync(file, JSON.stringify({ model: "x" }));
  installGuard("claude", ["keephouse"], home);
  installLock("claude", ["keephouse"], ["/srv/secret/**"], home);
  assert.deepEqual(JSON.parse(readFileSync(`${file}.bak-keephouse`, "utf8")), { model: "x" });
  const now = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(now.hooks.PreToolUse.length === 1 && now.sandbox.enabled);
});
