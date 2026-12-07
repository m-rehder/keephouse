import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logCall, summarize } from "../dist/stats.js";

const line = (e) => JSON.stringify({ time: "t", blocked: false, ok: true, ...e });

test("summarize: sums per model, counts failures and private calls, prices the tokens", () => {
  const out = summarize([
    line({ server: "q", model: "m", tokens_in: 1_000_000, tokens_out: 100_000, seconds: 10, tool_calls: 2 }),
    line({ server: "q", model: "m", tokens_in: 500_000, tokens_out: 0, seconds: 5.4, blocked: true }),
    line({ server: "q", model: "m", ok: false, tokens_in: 0, tokens_out: 0, seconds: 1 }),
    line({ ok: false, error: "no local model could take the task:" }),
    "{half a line",
    "",
  ], { input: 4, output: 20 });
  assert.match(out, /^q\/m: 3 calls \(1 failed\), 1,500,000 tokens in, 100,000 out, 16 s, 2 tool calls, 1 with private files$/m);
  assert.match(out, /^1 calls failed before any model took them$/m);
  assert.match(out, /Rough saving: \$8\.00 /); // 1.5M * 4 + 0.1M * 20 = 6 + 2
  assert.equal(summarize([]), "No calls logged yet.");
});

test("logCall appends one JSON line per call and survives an unwritable path", () => {
  const dir = mkdtempSync(join(tmpdir(), "keephouse-"));
  const f = join(dir, "calls.jsonl");
  logCall({ time: "a", ok: true, blocked: false }, f);
  logCall({ time: "b", ok: false, blocked: true }, f);
  assert.deepEqual(readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l).time), ["a", "b"]);
  assert.doesNotThrow(() => logCall({ time: "c", ok: true, blocked: false }, join(dir, "missing", "x.jsonl")));
});

test("stats command reads the log next to the config", () => {
  const dir = mkdtempSync(join(tmpdir(), "keephouse-"));
  writeFileSync(join(dir, "config.yaml"), "servers:\n  q: { url: http://q/v1, models: { m: {} } }\ncloud_price: { input: 2, output: 10 }\n");
  const run = () => spawnSync(process.execPath, ["dist/cli.js", "stats"], {
    encoding: "utf8", env: { ...process.env, KEEPHOUSE_CONFIG: join(dir, "config.yaml") },
  }).stdout;
  assert.match(run(), /No calls logged yet/);
  writeFileSync(join(dir, "calls.jsonl"), line({ server: "q", model: "m", tokens_in: 1_000_000, tokens_out: 0 }) + "\n");
  assert.match(run(), /q\/m: 1 calls.*\n.*Rough saving: \$2\.00 .*\$2\/\$10/);
});
