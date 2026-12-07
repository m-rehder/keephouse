import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../dist/config.js";
import { candidates, readFiles, run, stripThinking } from "../dist/delegate.js";

const cfg = parseConfig(`
servers:
  gpu: { url: http://gpu/v1, models: { big: { strength: high, tasks: [code, summarize] }, mid: { tasks: [summarize] } } }
  mini: { url: http://mini/v1, concurrency: 1, models: { tiny: { strength: low, tasks: [summarize] } } }
`);
const names = (ts) => ts.map((t) => `${t.server}/${t.model}`);
const ok = (t) => ({ text: "ok", server: t.server, model: t.model, seconds: 0 });

test("parseConfig rejects a config without servers or models", () => {
  assert.throws(() => parseConfig("servers: {}"), /at least one server/);
  assert.throws(() => parseConfig("servers: { a: { url: x } }"), /no models/);
  assert.throws(() => parseConfig("servers: { a: { models: { m: {} } } }"), /no url/);
});

test("candidates: weakest fitting first, explicit model wins, clear error", () => {
  assert.deepEqual(names(candidates(cfg, { kind: "summarize", difficulty: "low" })), ["mini/tiny", "gpu/mid", "gpu/big"]);
  assert.deepEqual(names(candidates(cfg, { kind: "summarize" })), ["gpu/mid", "gpu/big"]); // default medium
  assert.deepEqual(names(candidates(cfg, { kind: "code", difficulty: "low" })), ["gpu/big"]);
  assert.deepEqual(names(candidates(cfg, { model: "tiny", difficulty: "high" })), ["mini/tiny"]);
  assert.deepEqual(names(candidates(cfg, { model: "gpu/mid" })), ["gpu/mid"]);
  assert.throws(() => candidates(cfg, { model: "nope" }), /not configured/);
  assert.throws(() => candidates(cfg, { kind: "images" }), /no configured model fits.*kinds: code, summarize/);
});

test("run: skips a dead server, falls over after a failed call, reports every failure", async () => {
  const w = { kind: "summarize", difficulty: "low" };
  let r = await run(cfg, w, [], async (_c, t) => ok(t), async (_c, s) => s !== "mini");
  assert.equal(r.model, "mid");
  r = await run(cfg, w, [], async (_c, t) => { if (t.model === "tiny") throw new Error("HTTP 500"); return ok(t); }, async () => true);
  assert.equal(r.model, "mid");
  await assert.rejects(
    run(cfg, w, [], async () => { throw new Error("boom"); }, async () => true),
    /mini\/tiny: boom\ngpu\/mid: boom\ngpu\/big: boom/,
  );
});

test("run: a full server is skipped, and an explicit model waits for its slot", async () => {
  let release;
  const slow = new Promise((r) => (release = r));
  const order = [];
  const call = async (_c, t) => { order.push(t.model); if (order.length === 1) await slow; return ok(t); };
  const first = run(cfg, { model: "tiny" }, [], call, async () => true);
  const second = await run(cfg, { kind: "summarize", difficulty: "low" }, [], call, async () => true);
  assert.equal(second.model, "mid"); // mini (concurrency 1) is busy, so gpu takes it
  const third = run(cfg, { model: "tiny" }, [], call, async () => true);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(order, ["tiny", "mid"]); // third is still waiting for mini
  release();
  assert.equal((await first).model, "tiny");
  assert.equal((await third).model, "tiny");
});

test("readFiles wraps files and enforces max_bytes", () => {
  const dir = mkdtempSync(join(tmpdir(), "keephouse-"));
  const f = join(dir, "a.txt");
  writeFileSync(f, "hello");
  assert.match(readFiles([f], 100), /<file path=".*a\.txt">\nhello\n<\/file>/);
  assert.throws(() => readFiles([f, f], 8), /max_bytes/);
});

test("stripThinking removes reasoning blocks", () => {
  assert.equal(stripThinking("<think>\nhmm\n</think>\n\nAnswer"), "Answer");
});
