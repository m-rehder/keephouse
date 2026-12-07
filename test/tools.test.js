import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../dist/config.js";
import { callModel, toolMode } from "../dist/delegate.js";
import { runTool } from "../dist/tools.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "keephouse-tools-"))); // macOS: /var is a link to /private/var
const work = join(root, "work");
const outside = join(root, "outside");
mkdirSync(join(work, "sub"), { recursive: true });
mkdirSync(join(work, "private"));
mkdirSync(outside);
writeFileSync(join(work, "a.txt"), "alpha\nTODO: fix\n");
writeFileSync(join(work, "sub", "b.ts"), "const x = 1; // TODO later\n");
writeFileSync(join(work, "private", "p.txt"), "TODO secret\n");
writeFileSync(join(outside, "o.txt"), "TODO outside\n");
symlinkSync(outside, join(work, "escape"));

const scope = { dirs: [work], blocked: [`${work}/private/**`], allowBlocked: false, maxBytes: 1000 };

test("tools stay inside tool_dirs, also through symlinks, and skip blocked files", () => {
  assert.equal(runTool("read_file", { path: join(work, "a.txt") }, scope), "alpha\nTODO: fix\n");
  assert.match(runTool("read_file", { path: join(outside, "o.txt") }, scope), /access denied.*outside/);
  assert.match(runTool("read_file", { path: join(work, "escape", "o.txt") }, scope), /access denied.*outside/);
  assert.match(runTool("read_file", { path: join(work, "private", "p.txt") }, scope), /access denied.*private/);
  assert.equal(runTool("read_file", { path: join(work, "private", "p.txt") }, { ...scope, allowBlocked: true }), "TODO secret\n");
  assert.match(runTool("read_file", { path: join(work, "nope") }, scope), /no such file/);
});

test("list_dir and grep", () => {
  assert.deepEqual(runTool("list_dir", { path: work }, scope).split("\n").sort(), ["a.txt", "escape", "sub/"]);
  const hits = runTool("grep", { pattern: "TODO", path: work }, scope).split("\n").sort();
  assert.deepEqual(hits, ["a.txt:2: TODO: fix", "sub/b.ts:1: const x = 1; // TODO later"]);
  assert.equal(runTool("grep", { pattern: "nothing", path: work }, scope), "(no matches)");
  assert.match(runTool("grep", { pattern: "(", path: work }, scope), /^error:/);
  assert.match(runTool("rm", {}, scope), /unknown tool/);
});

test("toolMode: model over server over global, default off", () => {
  const cfg = parseConfig(`
tools: read
servers:
  a: { url: http://a/v1, tools: off, models: { m1: {}, m2: { tools: read } } }
  b: { url: http://b/v1, models: { m3: {} } }
`);
  assert.equal(toolMode(cfg, { server: "a", model: "m1" }), "off");
  assert.equal(toolMode(cfg, { server: "a", model: "m2" }), "read");
  assert.equal(toolMode(cfg, { server: "b", model: "m3" }), "read");
  assert.equal(toolMode(parseConfig("servers:\n  b: { url: http://b/v1, models: { m: {} } }\n"), { server: "b", model: "m" }), "off");
});

/** Fake OpenAI server: `reply(body, n)` returns the JSON answer for the n-th request (or a number = HTTP status). */
async function fakeServer(reply) {
  const bodies = [];
  const srv = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const body = JSON.parse(data);
      bodies.push(body);
      const r = reply(body, bodies.length);
      res.writeHead(typeof r === "number" ? r : 200, { "Content-Type": "application/json" });
      res.end(typeof r === "number" ? "{}" : JSON.stringify(r));
    });
  });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${srv.address().port}/v1`, bodies, close: () => srv.close() };
}
const answer = (content, tool_calls) => ({ choices: [{ message: { content, tool_calls } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
const call = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
const cfgFor = (url, extra = "") => parseConfig(`tools: read\ntool_dirs: ["${work}"]\n${extra}servers:\n  s: { url: "${url}", models: { m: {} } }\n`);

test("callModel runs the tool loop and sends the tool results back", async () => {
  const fake = await fakeServer((body, n) =>
    n === 1 ? answer(null, [call("c1", "read_file", { path: join(work, "a.txt") })]) : answer("found: TODO: fix"));
  try {
    const r = await callModel(cfgFor(fake.url), { server: "s", model: "m" }, [{ role: "user", content: "q" }]);
    assert.equal(r.text, "found: TODO: fix");
    assert.equal(r.tool_calls, 1);
    assert.equal(r.tokens_in, 20);
    assert.ok(fake.bodies[0].tools.length === 3);
    const toolMsg = fake.bodies[1].messages.find((m) => m.role === "tool");
    assert.deepEqual([toolMsg.tool_call_id, toolMsg.content], ["c1", "alpha\nTODO: fix\n"]);
  } finally {
    fake.close();
  }
});

test("callModel: no tools when off, retry without tools on HTTP 4xx, stop after 10 rounds", async () => {
  let fake = await fakeServer(() => answer("plain"));
  try {
    await callModel({ ...cfgFor(fake.url), tools: "off" }, { server: "s", model: "m" }, []);
    assert.equal(fake.bodies[0].tools, undefined);
  } finally {
    fake.close();
  }
  fake = await fakeServer((body) => (body.tools ? 400 : answer("without tools")));
  try {
    const r = await callModel(cfgFor(fake.url), { server: "s", model: "m" }, []);
    assert.equal(r.text, "without tools");
    assert.match(r.note, /tools unsupported/);
  } finally {
    fake.close();
  }
  // a model that never stops calling tools gets them taken away after 10 rounds
  fake = await fakeServer((body) => (body.tools ? answer(null, [call("c", "list_dir", { path: work })]) : answer("done")));
  try {
    const r = await callModel(cfgFor(fake.url), { server: "s", model: "m" }, []);
    assert.equal(r.text, "done");
    assert.equal(r.tool_calls, 10);
    assert.equal(fake.bodies.length, 11);
  } finally {
    fake.close();
  }
});
