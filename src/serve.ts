import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as httpServer, Server } from "node:http";
import { dirname, join } from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { configPath, loadConfig } from "./config.js";
import { createServer } from "./mcp.js";

export const DEFAULT_PORT = 8765;

/** The secret in the URL path. Without it any web page could reach the local port (e.g. via DNS rebinding) and
 *  hand tasks to keephouse. Kept next to the config, readable only by the user. */
export function serveToken(file = join(dirname(configPath()), "token")): string {
  const old = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  if (old.length >= 32) return old; // an emptied or cut-off file must not open the service: make a new token
  const token = randomBytes(24).toString("hex");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, token + "\n", { mode: 0o600 });
  return token;
}

export const serveUrl = (port: number, token: string) => `http://127.0.0.1:${port}/mcp/${token}`;

/** MCP over streamable HTTP on 127.0.0.1, stateless: each request gets a fresh server with the current config.
 *  Runs outside any sandbox, so it can read private files for `delegate` while the agents cannot. */
export function serve(port: number, token: string): Promise<Server> {
  const path = `/mcp/${token}`;
  const srv = httpServer(async (req, res) => {
    if (req.url !== path) {
      res.writeHead(404).end();
      return;
    }
    try {
      const server = createServer(loadConfig());
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        transport.close();
        server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (e) {
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(`keephouse: ${(e as Error).message}`);
    }
  });
  return new Promise((ok, fail) => {
    srv.once("error", fail);
    srv.listen(port, "127.0.0.1", () => ok(srv));
  });
}
