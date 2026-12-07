// End-to-end: starts the MCP server over stdio and lets a real local model answer.
// Needs an OpenAI-compatible server; defaults to Ollama with qwen3:4b. Skipped when that model is not available.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const url = process.env.KEEPHOUSE_TEST_URL ?? "http://127.0.0.1:11434/v1";
const model = process.env.KEEPHOUSE_TEST_MODEL ?? "qwen3:4b";
const reachable = await fetch(`${url}/models`)
  .then((r) => r.json())
  .then((d) => (d.data ?? d.models ?? []).some((m) => (m.id ?? m.name) === model), () => false);

test("delegate reads a file locally and returns the model's answer", { skip: !reachable && `${model} not available at ${url}` }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "keephouse-"));
  writeFileSync(join(dir, "config.yaml"), `servers:\n  test:\n    url: ${url}\n    models:\n      "${model}": {}\n`);
  const secret = join(dir, "invoice.txt");
  writeFileSync(secret, "Rechnung 1: 120 EUR\nRechnung 2: 80 EUR\nRechnung 3: 300 EUR\n");

  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["dist/cli.js"],
    env: { ...process.env, KEEPHOUSE_CONFIG: join(dir, "config.yaml") },
  }));
  try {
    const { tools } = await client.listTools();
    assert.ok(tools.some((t) => t.name === "delegate"));
    const r = await client.callTool({
      name: "delegate",
      arguments: { task: "Add up all invoice amounts. Reply with the total only, as a number.", files: [secret] },
    });
    const text = r.content[0].text;
    assert.ok(!r.isError, text);
    assert.match(text, /500/);
    assert.match(text, /\[keephouse: test\//);
  } finally {
    await client.close();
  }
});
