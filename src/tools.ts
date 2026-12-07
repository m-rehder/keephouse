import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { isBlocked } from "./blocked.js";
import { expandHome } from "./config.js";

/** What the local model may touch when `tools: read` is on. */
export interface ToolScope {
  dirs: string[];
  blocked: string[];
  /** Server is `privacy: local`, so blocked files may be read too. */
  allowBlocked: boolean;
  maxBytes: number;
}

export const TOOL_DEFS = [
  {
    type: "function",
    function: {
      name: "list_dir",
      description: "List the entries of a directory. Directories end with '/'.",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a text file.",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  },
  {
    type: "function",
    function: {
      name: "grep",
      description: "Search files below a directory for a regular expression. Returns 'file:line: text' lines.",
      parameters: {
        type: "object",
        properties: { pattern: { type: "string" }, path: { type: "string" } },
        required: ["pattern", "path"],
      },
    },
  },
];

const MAX_HITS = 200;
const SKIP = new Set(["node_modules", ".git"]);

/** Resolves a path the model asked for and refuses anything outside the allowed directories or blocked. */
export function allowed(path: string, scope: ToolScope): string {
  let real: string;
  try {
    real = realpathSync(expandHome(path)); // follows symlinks, so a link cannot lead out of the directories
  } catch {
    throw new Error(`no such file or directory: ${path}`);
  }
  const roots = scope.dirs.map((d) => {
    try {
      return realpathSync(expandHome(d));
    } catch {
      return undefined;
    }
  });
  if (!roots.some((r) => r && (real === r || real.startsWith(r + sep))))
    throw new Error(`access denied: ${path} is outside the allowed directories (${scope.dirs.join(", ")})`);
  // check the path as written and as resolved: a pattern may name either spelling
  if (!scope.allowBlocked && (isBlocked(real, scope.blocked) || isBlocked(expandHome(path), scope.blocked))) throw new Error(`access denied: ${path} is private`);
  return real;
}

function walk(dir: string, scope: ToolScope, out: string[]): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (out.length >= 5000) return;
    if (e.name.startsWith(".") || SKIP.has(e.name)) continue;
    const p = join(dir, e.name);
    if (!scope.allowBlocked && isBlocked(p, scope.blocked)) continue;
    if (e.isDirectory()) walk(p, scope, out);
    else if (e.isFile()) out.push(p);
  }
}

/** Runs one tool call of the local model; errors come back as text so the model can react to them. */
export function runTool(name: string, args: any, scope: ToolScope): string {
  try {
    if (name === "list_dir") {
      const dir = allowed(args.path, scope);
      return readdirSync(dir, { withFileTypes: true })
        .filter((e) => scope.allowBlocked || !isBlocked(join(dir, e.name), scope.blocked))
        .map((e) => (e.isDirectory() ? e.name + "/" : e.name))
        .join("\n") || "(empty)";
    }
    if (name === "read_file") {
      const file = allowed(args.path, scope);
      if (statSync(file).size > scope.maxBytes) return `error: file is larger than ${scope.maxBytes} bytes`;
      return readFileSync(file, "utf8");
    }
    if (name === "grep") {
      const root = allowed(args.path, scope);
      const re = new RegExp(args.pattern);
      const files: string[] = [];
      if (statSync(root).isDirectory()) walk(root, scope, files);
      else files.push(root);
      const hits: string[] = [];
      for (const f of files) {
        if (statSync(f).size > scope.maxBytes) continue;
        const lines = readFileSync(f, "utf8").split("\n");
        lines.forEach((l, i) => {
          if (hits.length < MAX_HITS && re.test(l)) hits.push(`${relative(root, f) || f}:${i + 1}: ${l.slice(0, 300)}`);
        });
        if (hits.length >= MAX_HITS) return hits.join("\n") + `\n(stopped after ${MAX_HITS} hits)`;
      }
      return hits.join("\n") || "(no matches)";
    }
    return `error: unknown tool ${name}`;
  } catch (e) {
    return `error: ${(e as Error).message}`;
  }
}
