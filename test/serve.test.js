import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { serve, serveToken, serveUrl } from "../dist/serve.js";

test("serveToken is created once, private to the user", () => {
  const f = join(mkdtempSync(join(tmpdir(), "keephouse-")), "token");
  const t = serveToken(f);
  assert.match(t, /^[0-9a-f]{48}$/);
  assert.equal(serveToken(f), t);
  assert.equal(statSync(f).mode & 0o777, 0o600);
  assert.equal(readFileSync(f, "utf8").trim(), t);
});

test("serve: MCP over HTTP with the token, 404 without, config read per request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keephouse-"));
  const cfg = join(dir, "config.yaml");
  writeFileSync(cfg, "servers:\n  a: { url: http://127.0.0.1:9/v1, models: { one: {} } }\n");
  const old = process.env.KEEPHOUSE_CONFIG;
  process.env.KEEPHOUSE_CONFIG = cfg;
  const srv = await serve(0, "secret123");
  const port = srv.address().port;
  try {
    assert.equal((await fetch(`http://127.0.0.1:${port}/mcp/wrong`, { method: "POST" })).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 404);

    const call = async () => {
      const client = new Client({ name: "t", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(serveUrl(port, "secret123"))));
      try {
        const { tools } = await client.listTools();
        assert.deepEqual(tools.map((t) => t.name).sort(), ["delegate", "servers"]);
        const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
        assert.equal(client.getServerVersion().version, pkg.version);
        return (await client.callTool({ name: "servers", arguments: {} })).content[0].text;
      } finally {
        await client.close();
      }
    };
    assert.match(await call(), /^a \(external\): DOWN.*\n  - one/);
    writeFileSync(cfg, "servers:\n  b: { url: http://127.0.0.1:9/v1, privacy: local, models: { two: {} } }\n");
    assert.match(await call(), /^b \(local\): DOWN.*\n  - two/); // no restart needed
  } finally {
    srv.close();
    if (old === undefined) delete process.env.KEEPHOUSE_CONFIG;
    else process.env.KEEPHOUSE_CONFIG = old;
  }
});
