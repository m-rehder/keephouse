import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexDenied } from "../dist/doctor.js";
import { aliasLine, installLock, lockAreas, withCodexProfile, withSandbox } from "../dist/lock.js";

test("lockAreas: folders in ~ form, file patterns left out", () => {
  assert.deepEqual(lockAreas(["~/Privat/**", "**/*.steuer.*", "/srv/secret/**"]), ["~/Privat", "/srv/secret"]);
});

test("withSandbox switches the sandbox on and adds only missing areas", () => {
  const before = { model: "x", sandbox: { network: { allowLocalBinding: true }, filesystem: { allowWrite: ["~/p"], denyRead: ["~/Privat"] } } };
  const after = withSandbox(before, ["~/Privat/sub", "~/Tax"]);
  assert.equal(after.model, "x");
  assert.equal(after.sandbox.enabled, true);
  assert.deepEqual(after.sandbox.network, { allowLocalBinding: true });
  assert.deepEqual(after.sandbox.filesystem, { allowWrite: ["~/p"], denyRead: ["~/Privat", "~/Tax"] }); // ~/Privat/sub is covered
  assert.deepEqual(withSandbox(after, ["~/Tax"]), after);
});

test("withCodexProfile: creates the profile, extends it, leaves foreign settings alone", () => {
  const fresh = withCodexProfile('model = "gpt"\n\n[mcp_servers.x]\ncommand = "y"\n', ["~/Privat"]);
  assert.match(fresh.toml, /^default_permissions = "keephouse"\nmodel = "gpt"/);
  assert.deepEqual(codexDenied(fresh.toml), { profile: "keephouse", denied: ["~/Privat"], sandboxMode: false });
  assert.match(fresh.toml, /\[mcp_servers\.x\]\ncommand = "y"/);

  const more = withCodexProfile(fresh.toml, ["~/Privat", "~/Tax"]).toml;
  assert.deepEqual(codexDenied(more).denied.sort(), ["~/Privat", "~/Tax"]);
  assert.equal(withCodexProfile(more, ["~/Tax"]).toml, more); // nothing to add

  assert.match(withCodexProfile('sandbox_mode = "workspace-write"\n', ["~/P"]).note, /sandbox_mode/);
  assert.match(withCodexProfile('default_permissions = "mine"\n', ["~/P"]).note, /permissions\.mine\.filesystem/);
});

test("aliasLine quotes paths with spaces; opencode gets --standalone", () => {
  assert.equal(aliasLine("pi", ["node", "/a b/cli.js"]), `alias pi='node "/a b/cli.js" run pi'`);
  assert.equal(aliasLine("opencode", ["keephouse"]), "alias opencode='keephouse run opencode --standalone'");
});

test("installLock writes Claude Code and Codex settings with a backup", () => {
  const home = mkdtempSync(join(tmpdir(), "keephouse-lock-"));
  const old = process.env.CODEX_HOME;
  delete process.env.CODEX_HOME;
  try {
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ hooks: {} }));
    assert.match(installLock("claude", ["keephouse"], ["/srv/secret/**"], home)[0], /sandbox on, denyRead \/srv\/secret/);
    const s = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"));
    assert.deepEqual([s.hooks, s.sandbox.enabled, s.sandbox.filesystem.denyRead], [{}, true, ["/srv/secret"]]);
    assert.ok(existsSync(join(home, ".claude", "settings.json.bak-keephouse")));

    assert.match(installLock("codex", ["keephouse"], ["/srv/secret/**"], home)[0], /profile keephouse denies/);
    assert.deepEqual(codexDenied(readFileSync(join(home, ".codex", "config.toml"), "utf8")).denied, ["/srv/secret"]);
    assert.match(installLock("pi", ["keephouse"], ["**/*.tax"], home)[0], /no private folders/);
  } finally {
    if (old !== undefined) process.env.CODEX_HOME = old;
  }
});
