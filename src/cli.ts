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

if (process.argv[2] === "guard" || process.argv[2] === "lock") {
  // one agent's guard or OS-level lock without the questions of setup, e.g. for an agent that sets keephouse up
  const [, , what, agent] = process.argv;
  const { AGENTS, installGuard, serverCommand } = await import("./setup.js");
  const bins = AGENTS.map((a) => a.bin);
  if (!bins.includes(agent)) {
    console.error(`usage: keephouse ${what} ${bins.join("|")}`);
    process.exit(1);
  }
  if (what === "guard") console.log(installGuard(agent, serverCommand()));
  else console.log((await import("./lock.js")).installLock(agent, serverCommand(), loadConfig().blocked_paths ?? []).join("\n"));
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
} else if (process.argv[2] !== undefined) {
  // a typo or --help must not start the server, which would sit and wait for MCP input
  console.error(`keephouse: unknown command '${process.argv[2]}'\n` +
    "usage: keephouse [setup | doctor | stats | serve [port] | run <program> [args] | guard <agent> | lock <agent> | uninstall | hook]\n" +
    "Without a command it is the MCP server over stdio, which the agents start.");
  process.exit(1);
} else {
  const config = loadConfig();
  await createServer(config).connect(new StdioServerTransport());
  console.error(`keephouse: ${modelList(config).length} model(s) from ${configPath()}`);
}
