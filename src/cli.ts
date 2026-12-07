#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { checkToolCall } from "./blocked.js";
import { configPath, loadConfig } from "./config.js";
import { createServer, modelList } from "./mcp.js";
import { runSandboxed } from "./sandbox.js";
import { DEFAULT_PORT, serve, serveToken, serveUrl } from "./serve.js";
import { stats } from "./stats.js";

if (process.argv[2] === "setup") {
  try {
    await (await import("./setup.js")).setup();
  } catch (e) {
    console.error(`keephouse setup: ${(e as Error).message}`);
    process.exit(1);
  }
  process.exit(0);
}

if (process.argv[2] === "guard") {
  // installs one agent's guard without the questions of setup, e.g. for an agent that sets keephouse up for its user
  const agent = process.argv[3];
  if (!["claude", "codex", "pi", "opencode"].includes(agent)) {
    console.error("usage: keephouse guard claude|codex|pi|opencode");
    process.exit(1);
  }
  const { installGuard, serverCommand } = await import("./setup.js");
  console.log(installGuard(agent, serverCommand()));
  process.exit(0);
}

if (process.argv[2] === "doctor") {
  const { doctor, formatDoctor } = await import("./doctor.js");
  const lines = await doctor();
  console.log(formatDoctor(lines));
  process.exit(lines.some(([ok]) => ok === false) ? 1 : 0);
}

if (process.argv[2] === "uninstall") {
  console.log((await import("./setup.js")).uninstall().join("\n"));
  process.exit(0);
}

if (process.argv[2] === "lock") {
  // the OS-level lock of setup, without its questions
  const agent = process.argv[3];
  if (!["claude", "codex", "pi", "opencode"].includes(agent)) {
    console.error("usage: keephouse lock claude|codex|pi|opencode");
    process.exit(1);
  }
  const { serverCommand } = await import("./setup.js");
  const { installLock } = await import("./lock.js");
  console.log(installLock(agent, serverCommand(), loadConfig().blocked_paths ?? []).join("\n"));
  process.exit(0);
}

if (process.argv[2] === "stats") {
  console.log(stats(existsSync(configPath()) ? loadConfig() : undefined));
  process.exit(0);
}

if (process.argv[2] === "hook") {
  // Claude Code PreToolUse hook: keeps the agent itself out of blocked areas.
  const input = JSON.parse(readFileSync(0, "utf8"));
  let reason: string | undefined;
  if (existsSync(configPath())) {
    try {
      reason = checkToolCall(input, loadConfig().blocked_paths ?? []);
    } catch (e) {
      reason = `keephouse: config ${configPath()} is broken, so private areas cannot be checked: ${(e as Error).message}`;
    }
  }
  if (reason)
    console.log(JSON.stringify({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
    }));
  process.exit(0);
}

if (process.argv[2] === "serve") {
  const port = Number(process.argv[3] ?? process.env.KEEPHOUSE_PORT ?? DEFAULT_PORT);
  const token = serveToken();
  loadConfig(); // fail at start, not at the first request, when the config is broken
  await serve(port, token);
  console.error(`keephouse: serving MCP on ${serveUrl(port, token).replace(token, "<token>")} (token in ${dirname(configPath())}/token)`);
} else if (process.argv[2] === "run") {
  try {
    process.exit(runSandboxed(loadConfig().blocked_paths ?? [], process.argv.slice(3)));
  } catch (e) {
    console.error(`keephouse run: ${(e as Error).message}`);
    process.exit(1);
  }
} else {
  const config = loadConfig();
  await createServer(config).connect(new StdioServerTransport());
  console.error(`keephouse: ${modelList(config).length} model(s) from ${configPath()}`);
}
