import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bwrapArgs, globToRegex, seatbeltProfile } from "../dist/sandbox.js";
import { realpathSync } from "node:fs";

test("globToRegex: an area covers itself and everything below, file patterns match anywhere", () => {
  const area = new RegExp(globToRegex("/u/Privat/**"));
  for (const p of ["/u/Privat", "/u/Privat/a", "/u/Privat/a/b.txt"]) assert.ok(area.test(p), p);
  for (const p of ["/u/Privatx", "/u/Priv", "/u/Projects/Privat"]) assert.ok(!area.test(p), p);
  const tax = new RegExp(globToRegex("**/*.steuer.*"));
  assert.ok(tax.test("/u/docs/2025.steuer.pdf"));
  assert.ok(!tax.test("/u/docs/steuer.pdf"));
  const one = new RegExp(globToRegex("/u/a?.txt"));
  assert.ok(one.test("/u/ab.txt") && !one.test("/u/abc.txt") && !one.test("/u/a/.txt"));
});

test("seatbeltProfile denies read and write, also under the resolved spelling", () => {
  const p = seatbeltProfile(["/tmp/x/**"]);
  assert.match(p, /^\(version 1\)\n\(allow default\)\n/);
  assert.match(p, /\(deny file-read\* file-write\* \(regex #"\^\/tmp\/x/);
  if (process.platform === "darwin") assert.match(p, /#"\^\/private\/tmp\/x/); // there /tmp is a link to /private/tmp
  assert.throws(() => seatbeltProfile(['/a"b/**']), /quote/);
});

test("bwrapArgs: folders covered by an empty read-only one, files by /dev/null, inner globs skipped", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "keephouse-bw-")));
  mkdirSync(join(dir, "zu"));
  writeFileSync(join(dir, "a.txt"), "x");
  const { args, skipped } = bwrapArgs([`${dir}/zu/**`, `${dir}/a.txt`, `${dir}/missing/**`, "**/*.tax.*", `${dir}/x*/**`]);
  assert.deepEqual(args, ["--dev-bind", "/", "/", "--tmpfs", `${dir}/zu`, "--remount-ro", `${dir}/zu`,
    "--ro-bind", "/dev/null", `${dir}/a.txt`]);
  assert.deepEqual(skipped, ["**/*.tax.*", `${dir}/x*/**`]);
});

// the live test needs to create a sandbox: not possible inside another one (e.g. Claude Code's own sandbox)
function runSkip() {
  if (!["darwin", "linux"].includes(process.platform)) return "macOS and Linux only";
  const probe = process.platform === "darwin"
    ? spawnSync("sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"])
    : spawnSync("bwrap", ["--dev-bind", "/", "/", "true"]);
  return probe.status === 0 ? false : `cannot create a sandbox here: ${String(probe.stderr || probe.error).trim()}`;
}

test("keephouse run: the program cannot read or write the area, not even through python", { skip: runSkip() }, () => {
  const dir = mkdtempSync(join(tmpdir(), "keephouse-sb-"));
  mkdirSync(join(dir, "secret"));
  writeFileSync(join(dir, "secret", "pin.txt"), "4711");
  writeFileSync(join(dir, "open.txt"), "ok");
  writeFileSync(join(dir, "config.yaml"), `servers:\n  m: { url: http://m/v1, models: { x: {} } }\nblocked_paths: ["${dir}/secret/**"]\n`);
  const run = (...argv) => spawnSync(process.execPath, ["dist/cli.js", "run", ...argv], {
    encoding: "utf8", env: { ...process.env, KEEPHOUSE_CONFIG: join(dir, "config.yaml") },
  });
  const cat = run("/bin/cat", join(dir, "secret", "pin.txt"));
  assert.notEqual(cat.status, 0);
  assert.ok(!cat.stdout.includes("4711"));
  // macOS refuses the file, on Linux the folder is covered by an empty one
  assert.match(cat.stderr, /Operation not permitted|No such file/);
  const py = run("/usr/bin/python3", "-c", `print(open(${JSON.stringify(join(dir, "secret", "pin.txt"))}).read())`);
  assert.match(py.stderr, /PermissionError|FileNotFoundError/);
  const write = run("/bin/sh", "-c", `echo x > ${join(dir, "secret", "new.txt")}`);
  assert.notEqual(write.status, 0);
  const ok = run("/bin/cat", join(dir, "open.txt"));
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout, "ok");
});
