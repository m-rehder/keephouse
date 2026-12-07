import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { isBlocked } from "./blocked.js";
import { Config, expandHome } from "./config.js";
import { active, buildMessages, isUp, readFiles, run } from "./delegate.js";
import { logCall } from "./stats.js";

export const modelList = (config: Config) =>
  Object.entries(config.servers).flatMap(([s, c]) =>
    Object.entries(c.models).map(([m, i]) => `${s}/${m} (${i.strength ?? "medium"}; ${(i.tasks ?? []).join(", ") || "any task"})`),
  );

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version as string;

/** The keephouse MCP server with its tools; used over stdio and over HTTP. */
export function createServer(config: Config): McpServer {
  const server = new McpServer({ name: "keephouse", version: VERSION });

  server.registerTool(
    "delegate",
    {
      title: "Delegate to a local model",
      description:
        "Hand a self-contained task to a local model running on the user's own hardware. " +
        "Use it when the task needs to read a lot but return little (summarise, extract, search through, classify " +
        "files or logs), and for files that should stay private: pass their paths in `files`, do not read them " +
        "yourself, the server reads them locally. Do not use it for tasks that need the whole conversation, " +
        "or for hard design decisions. Check the result before you rely on it: local models are weaker. " +
        "Set `kind` and `difficulty` and the weakest model that fits is used; if its server is down or busy, " +
        "the next fitting one takes over. " +
        `Available models: ${modelList(config).join("; ")}.`,
      inputSchema: {
        task: z.string().describe("What the local model should do, stated completely; it sees nothing else of this conversation."),
        files: z.array(z.string()).optional().describe("Absolute paths of files the local model should read. Read locally, never sent through you."),
        context: z.string().optional().describe("Short extra context the task needs."),
        kind: z.string().optional().describe("Kind of task, one of the models' task names, e.g. summarize, extract, code."),
        difficulty: z.enum(["low", "medium", "high"]).optional().describe("How hard the task is. Default: medium."),
        model: z.string().optional().describe("Force a model from the list, as 'server/model' or 'model'. Overrides kind and difficulty."),
      },
    },
    async ({ task, files, context, kind, difficulty, model }) => {
      const localOnly = (files ?? []).some((f) => isBlocked(f, config.blocked_paths ?? []));
      try {
        // the server may run elsewhere (keephouse serve), so a relative path would name another file
        const relative = (files ?? []).find((f) => !isAbsolute(expandHome(f)));
        if (relative) throw new Error(`'${relative}' is a relative path; pass absolute paths in files`);
        const text = files?.length ? readFiles(files, config.max_bytes ?? 400_000) : "";
        const r = await run(config, { model, kind, difficulty, localOnly }, buildMessages(task, text, context));
        logCall({
          time: new Date().toISOString(), ok: true, server: r.server, model: r.model, tokens_in: r.tokens_in,
          tokens_out: r.tokens_out, seconds: r.seconds, tool_calls: r.tool_calls, blocked: localOnly,
        });
        const meta = `[keephouse: ${r.server}/${r.model}, ${r.tokens_in ?? "?"} tokens in, ${r.tokens_out ?? "?"} out, ${r.seconds} s` +
          `${r.tool_calls ? `, ${r.tool_calls} tool calls` : ""}${r.note ? `; ${r.note}` : ""}]`;
        return { content: [{ type: "text", text: `${r.text}\n\n${meta}` }] };
      } catch (e) {
        // only the first line (later lines quote server responses), and none at all for private files: it may name a path
        const error = localOnly ? "(hidden: private files)" : (e as Error).message.split("\n")[0].slice(0, 200);
        logCall({ time: new Date().toISOString(), ok: false, blocked: localOnly, error });
        return { content: [{ type: "text", text: `keephouse error: ${(e as Error).message}` }], isError: true };
      }
    },
  );

  server.registerTool(
    "servers",
    {
      title: "Local model servers",
      description: "Show which local model servers are reachable, their models and how many requests each is running.",
      inputSchema: {},
    },
    async () => {
      const lines = await Promise.all(
        Object.entries(config.servers).map(async ([name, s]) => {
          const state = (await isUp(config, name)) ? "up" : "DOWN";
          const load = `${active.get(name) ?? 0}/${s.concurrency ?? 1} busy`;
          const ms = Object.entries(s.models)
            .map(([m, i]) => `  - ${m}: ${i.strength ?? "medium"}; ${(i.tasks ?? []).join(", ") || "any task"}`)
            .join("\n");
          return `${name} (${s.privacy ?? "external"}): ${state}, ${load}\n${ms}`;
        }),
      );
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  return server;
}
