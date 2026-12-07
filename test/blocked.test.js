import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { checkToolCall, isBlocked, reachesBlocked } from "../dist/blocked.js";
import { parseConfig } from "../dist/config.js";
import { candidates } from "../dist/delegate.js";

const pats = ["~/Privat/**", "**/*.steuer.*"];
const home = homedir();

test("isBlocked: inside the area, the area itself, file patterns, relative paths", () => {
  assert.ok(isBlocked("~/Privat/a/b.txt", pats));
  assert.ok(isBlocked(`${home}/Privat`, pats));
  assert.ok(isBlocked("/tmp/2025.steuer.pdf", pats));
  assert.ok(isBlocked("b.txt", pats, `${home}/Privat/a`));
  assert.ok(!isBlocked("~/Privatx/a", pats));
  assert.ok(!isBlocked("~/Projects/x.ts", pats));
});

test("reachesBlocked: parents of an area, not siblings", () => {
  assert.ok(reachesBlocked("~", pats));
  assert.ok(reachesBlocked("/", pats));
  assert.ok(!reachesBlocked("~/Projects", pats));
  assert.ok(!reachesBlocked("~/Priv", pats));
});

test("Bash: cd, variables and globs are followed", () => {
  const deny = (command, cwd = `${home}/Projects/app`) => checkToolCall({ tool_name: "Bash", tool_input: { command }, cwd }, pats);
  // cd inside the command
  assert.ok(deny("cd ~/Privat && cat k.txt"));
  assert.ok(deny("cd ~ ; cd Privat; ls"));
  assert.ok(deny("cd ../../Privat && head a.txt"));
  assert.equal(deny("cd ~ && ls Projects"), undefined); // above the area, not into it
  assert.equal(deny("cd src && cat main.ts"), undefined);
  // variables from the environment and from the command
  assert.ok(deny("cat $HOME/Privat/k.txt"));
  assert.ok(deny("cat ${HOME}/Privat/k.txt"));
  assert.ok(deny("P=~/Privat; cat $P/k.txt"));
  assert.ok(deny("export D=$HOME/Privat && grep -r x $D"));
  assert.ok(deny("cat --file=$HOME/Privat/k.txt"));
  assert.equal(deny("ls $HOME/Projects"), undefined);
  assert.ok(deny("echo $HOME")); // strict on purpose: a bare home path is treated like `grep -r x ~`
  // globs
  assert.ok(deny("cat ~/Priv*/k.txt"));
  assert.ok(deny("cat ~/P?ivat/*"));
  assert.ok(deny("cat ~/**/k.txt"));
  assert.equal(deny("cat ~/Proj*/app/a.ts"), undefined);
  // here-documents are input for the program, not paths; unless the program is a shell
  assert.equal(deny("python3 - <<'EOF'\n/** a comment */\nprint('~/Privat')\nEOF"), undefined);
  assert.equal(deny("git commit -F - <<EOF\nguard: ~/Privat/** is blocked\nEOF\ngit log -1"), undefined);
  assert.ok(deny("python3 - <<'EOF'\nx = 1\nEOF\ncat ~/Privat/k.txt")); // after the end marker it is the shell again
  assert.ok(deny("cat <<-EOF > x\n\tdata\n\tEOF\nls ~/Privat"));
  assert.ok(deny("bash <<'EOF'\ncat ~/Privat/k.txt\nEOF"));
  assert.ok(deny("ssh box sh <<EOF\ncat ~/Privat/k.txt\nEOF"));
  assert.equal(deny("rm build/*.o"), undefined);
  // known limit: programs that open files themselves
  assert.equal(deny(`python3 -c "from pathlib import Path; print(Path.home().joinpath('Priv' + 'at', 'k.txt').read_text())"`), undefined);
});

test("checkToolCall: tool names of Codex, opencode and pi", () => {
  const deny = (tool_name, tool_input, cwd = `${home}/Projects`) => checkToolCall({ tool_name, tool_input, cwd }, pats);
  // opencode 2 (names and fields as logged from opencode 2.2.6)
  assert.ok(deny("read", { path: `${home}/Privat/k.txt` }));
  assert.ok(deny("read", { path: "k.txt" }, `${home}/Privat`));
  assert.ok(deny("edit", { path: `${home}/Privat/k.txt`, oldString: "a", newString: "b" }));
  assert.ok(deny("shell", { command: "cat ~/Privat/k.txt" }));
  assert.ok(deny("grep", { pattern: "x", path: home }));
  assert.equal(deny("glob", { pattern: "*.ts" }), undefined);
  // pi
  assert.ok(deny("ls", { path: `${home}/Privat` }));
  assert.ok(deny("find", { path: "~" }));
  assert.ok(deny("bash", { command: "head ~/Privat/k.txt" }));
  // Codex
  assert.ok(deny("Bash", { command: "cat ~/Privat/k.txt" }));
  assert.ok(deny("exec_command", { cmd: "cat ~/Privat/k.txt" }));
  const patch = (file) => `*** Begin Patch\n*** Update File: ${file}\n@@\n-a\n+b\n*** End Patch\n`;
  assert.ok(deny("apply_patch", { command: patch(`${home}/Privat/k.txt`) }));
  assert.equal(deny("apply_patch", { command: patch("src/a.ts") }), undefined);
  assert.equal(deny("update_plan", { plan: "~/Privat" }), undefined); // tools without paths are not checked
});

test("checkToolCall: file tools, searches and Bash", () => {
  const deny = (tool_name, tool_input, cwd = `${home}/Projects`) => checkToolCall({ tool_name, tool_input, cwd }, pats);
  assert.match(deny("Read", { file_path: `${home}/Privat/k.txt` }), /blocked.*delegate/);
  assert.ok(deny("Edit", { file_path: "/x/a.steuer.txt" }));
  assert.equal(deny("Read", { file_path: `${home}/Projects/a.ts` }), undefined);
  assert.ok(deny("Grep", { pattern: "x", path: home }));
  assert.ok(deny("Glob", { pattern: "*.txt" }, `${home}/Privat`));
  assert.equal(deny("Grep", { pattern: "x" }), undefined);
  assert.ok(deny("Bash", { command: "cat ~/Privat/k.txt | head" }));
  assert.ok(deny("Bash", { command: 'grep -r "x" ~' }));
  assert.ok(deny("Bash", { command: "less 'Q1.steuer.csv'" }));
  assert.equal(deny("Bash", { command: "npm test && git status" }), undefined);
  assert.equal(checkToolCall({ tool_name: "Read", tool_input: { file_path: `${home}/Privat/k` } }, []), undefined);
});

test("blocked files only go to servers with privacy: local", () => {
  const cfg = parseConfig(`
servers:
  cloud: { url: http://c/v1, privacy: external, models: { big: { strength: high } } }
  nas: { url: http://n/v1, models: { mid: {} } }
  mac: { url: http://m/v1, privacy: local, models: { small: { strength: low } } }
`);
  const names = (w) => candidates(cfg, w).map((t) => `${t.server}/${t.model}`);
  assert.deepEqual(names({ difficulty: "low" }), ["mac/small", "nas/mid", "cloud/big"]);
  assert.deepEqual(names({ difficulty: "low", localOnly: true }), ["mac/small"]);
  assert.throws(() => candidates(cfg, { model: "big", localOnly: true }), /privacy: local/);
  const none = parseConfig("servers:\n  c: { url: http://c/v1, models: { m: {} } }\n");
  assert.throws(() => candidates(none, { localOnly: true }), /no server is marked privacy: local/);
});

test("hook command: denies as JSON, passes silently, fails closed on a broken config", () => {
  const dir = mkdtempSync(join(tmpdir(), "keephouse-"));
  const cfgFile = join(dir, "config.yaml");
  const hook = (input) =>
    spawnSync(process.execPath, ["dist/cli.js", "hook"], {
      input: JSON.stringify(input), encoding: "utf8", env: { ...process.env, KEEPHOUSE_CONFIG: cfgFile },
    });
  const read = { tool_name: "Read", tool_input: { file_path: join(dir, "secret", "a.txt") }, cwd: dir };
  assert.equal(hook(read).stdout, ""); // no config: nothing is blocked
  writeFileSync(cfgFile, `servers:\n  m: { url: http://m/v1, models: { x: {} } }\nblocked_paths: ["${dir}/secret/**"]\n`);
  const out = JSON.parse(hook(read).stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "deny");
  assert.equal(hook({ ...read, tool_input: { file_path: join(dir, "ok.txt") } }).stdout, "");
  writeFileSync(cfgFile, "servers: {}\n");
  assert.match(JSON.parse(hook(read).stdout).hookSpecificOutput.permissionDecisionReason, /config .* is broken/);
});
