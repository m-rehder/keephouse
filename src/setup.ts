import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { Config, configPath, parseConfig } from "./config.js";

/** Our package name, as published. Not hard-coded: if it is ever published under a scope, a plain `npx -y keephouse`
 *  could start somebody else's package in every agent (this project was renamed from "localhand" for that reason). */
const PACKAGE = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).name as string;

/** How the agents should start this server: from the npx cache it must go through npx again, since that cache
 *  can be cleaned; from a checkout or a global install the file itself is stable. */
export function serverCommand(cliFile = fileURLToPath(new URL("./cli.js", import.meta.url)), pkg = PACKAGE): string[] {
  return cliFile.includes("/_npx/") ? ["npx", "-y", pkg] : [nodeOnPath(), cliFile];
}

/** The `node` the user's PATH finds: often a link that survives updates, unlike process.execPath, which is the
 *  link's resolved target. */
function nodeOnPath(): string {
  const r = spawnSync("which", ["node"], { encoding: "utf8" });
  return (r.status === 0 && r.stdout.trim()) || process.execPath;
}

/** The agents this machine has, and how each registers and removes an MCP server for all projects
 *  (opencode has no remove command: uninstall edits its opencode.json). */
export const AGENTS: { name: string; bin: string; add: (cmd: string[]) => string[]; remove?: string[] }[] = [
  { name: "Claude Code", bin: "claude", add: (cmd) => ["claude", "mcp", "add", "--scope", "user", "keephouse", "--", ...cmd],
    remove: ["claude", "mcp", "remove", "--scope", "user", "keephouse"] },
  { name: "Codex", bin: "codex", add: (cmd) => ["codex", "mcp", "add", "keephouse", "--", ...cmd], remove: ["codex", "mcp", "remove", "keephouse"] },
  { name: "opencode", bin: "opencode", add: (cmd) => ["opencode", "mcp", "add", "--global", "keephouse", "--", ...cmd] },
  { name: "pi", bin: "pi", add: (cmd) => ["pi", "mcp", "add", "keephouse", "--", ...cmd], remove: ["pi", "mcp", "remove", "keephouse"] },
];

export const onPath = (bin: string) => spawnSync("which", [bin], { encoding: "utf8" }).status === 0;

/** Model ids from an OpenAI-compatible `/models` answer; llama.cpp also sends a `models` list. */
export function modelIds(body: any): string[] {
  const ids = (body?.data ?? body?.models ?? []).map((m: any) => m.id ?? m.name ?? m.model).filter(Boolean);
  return [...new Set<string>(ids)];
}

/** A short server name from its URL: gpu.example.lan -> gpu, 127.0.0.1 or localhost -> local. */
export function serverName(url: string, taken: string[]): string {
  const host = new URL(url).hostname;
  let base = /^(127\.|localhost$|\[?::1\]?$)/.test(host) ? "local" : host.split(".")[0].replace(/[^a-z0-9-]/gi, "") || "server";
  let name = base;
  for (let i = 2; taken.includes(name); i++) name = `${base}${i}`;
  return name;
}

const CLAUDE_MATCHER = "Read|Edit|Write|MultiEdit|NotebookEdit|Grep|Glob|Bash";
const CODEX_MATCHER = "^(Bash|apply_patch)$";

/** Source of the pi extension or opencode plugin that asks `keephouse hook` before each tool call. */
export function bridgeSource(cmd: string[], agent: "pi" | "opencode"): string {
  const check = `import { spawnSync } from "node:child_process";

// Written by \`keephouse setup\`: asks keephouse whether a tool call touches a private area.
const CMD = ${JSON.stringify(cmd)};

function check(tool_name: string, tool_input: unknown, cwd: string): string | undefined {
  const r = spawnSync(CMD[0], [...CMD.slice(1), "hook"], {
    input: JSON.stringify({ tool_name, tool_input, cwd }),
    encoding: "utf8",
  });
  // keephouse gone (moved, uninstalled): refuse, or the guard would switch itself off unnoticed
  if (r.error) return "keephouse guard cannot start (" + CMD.join(" ") + "); reinstall keephouse or remove this guard file";
  // keephouse failing: as with Claude Code hooks, the call goes on
  if (r.status !== 0 || !r.stdout.trim()) return;
  try {
    return JSON.parse(r.stdout).hookSpecificOutput?.permissionDecisionReason;
  } catch {
    return;
  }
}
`;
  if (agent === "pi")
    return check + `
export default function (pi: any) {
  pi.on("tool_call", async (event: any, ctx: any) => {
    const reason = check(event.toolName, event.input, ctx.cwd);
    if (reason) return { block: true, reason };
  });
}
`;
  return check + `
export default {
  id: "keephouse",
  async setup(ctx: any) {
    // throwing here stops the tool call; the model sees the message
    await ctx.tool.hook("execute.before", (event: any) => {
      const reason = check(event.tool, event.input, ctx.location.directory);
      if (reason) throw new Error(reason);
    });
  },
};
`;
}

/** Adds the keephouse PreToolUse hook to Claude Code settings or Codex hooks.json, leaving everything else. */
export function withHook(settings: any, cmd: string[], matcher = CLAUDE_MATCHER): any {
  const command = [...cmd, "hook"].map((p) => (/\s/.test(p) ? JSON.stringify(p) : p)).join(" ");
  const pre = settings.hooks?.PreToolUse ?? [];
  if (pre.some((e: any) => e.hooks?.some((h: any) => h.command === command))) return settings;
  return {
    ...settings,
    hooks: {
      ...settings.hooks,
      PreToolUse: [
        ...pre,
        // statusMessage: shown while it runs (Claude Code, Codex); also the only label Codex hooks can carry
        { matcher, hooks: [{ type: "command", command, statusMessage: "keephouse: checking private areas" }] },
      ],
    },
  };
}

/** True for a hook entry that withHook wrote, also an older one without statusMessage. */
export const isOurHook = (h: any): boolean => h.statusMessage?.startsWith("keephouse:") || /keephouse.* hook$/.test(h.command ?? "");

/** Removes keephouse's PreToolUse hooks, from whatever path they were installed, leaving everything else. */
export function withoutHook(settings: any): any {
  const pre = settings.hooks?.PreToolUse;
  if (!pre) return settings;
  const kept = pre
    .map((e: any) => (e.hooks?.some(isOurHook) ? { ...e, hooks: e.hooks.filter((h: any) => !isOurHook(h)) } : e))
    .filter((e: any) => !e.hooks || e.hooks.length);
  const { PreToolUse, ...other } = settings.hooks;
  return { ...settings, hooks: kept.length ? { ...other, PreToolUse: kept } : other };
}

/** Copies a file to `<file>.bak-keephouse` once: a second change must not replace the original with a changed one. */
export function backupOnce(file: string): void {
  if (existsSync(file) && !existsSync(`${file}.bak-keephouse`)) copyFileSync(file, `${file}.bak-keephouse`);
}

/** Updates a JSON file through `change`, keeping a backup of the old one. Returns where the backup went. */
function updateJson(file: string, change: (old: any) => any): string {
  const had = existsSync(file);
  backupOnce(file);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(change(had ? JSON.parse(readFileSync(file, "utf8")) : {}), null, 2) + "\n");
  return had ? ` (backup ${file}.bak-keephouse)` : "";
}

/** Installs the private-area guard for one agent and says what it did. */
export function installGuard(bin: string, cmd: string[], home = homedir()): string {
  if (bin === "claude") {
    const file = join(home, ".claude", "settings.json");
    return `Claude Code: hook in ${file}${updateJson(file, (s) => withHook(s, cmd))}`;
  }
  if (bin === "codex") {
    const file = join(process.env.CODEX_HOME ?? join(home, ".codex"), "hooks.json");
    return `Codex: hook in ${file}${updateJson(file, (s) => withHook(s, cmd, CODEX_MATCHER))}. ` +
      "Codex runs it only after you trust it: type /hooks in Codex.";
  }
  const file = bridgeFile(bin, home);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bridgeSource(cmd, bin === "pi" ? "pi" : "opencode"));
  return `${bin === "pi" ? "pi: extension" : "opencode: plugin"} ${file}`;
}

/** Where installGuard puts the pi extension and the opencode plugin. */
export const bridgeFile = (bin: string, home: string) => bin === "pi"
  ? join(home, ".pi", "agent", "extensions", "keephouse.ts")
  : join(home, ".config", "opencode", "plugins", "keephouse.ts");

/** Undoes installGuard for one agent; says what it did, or nothing when there was no guard. */
export function uninstallGuard(bin: string, home = homedir()): string | undefined {
  if (bin === "claude" || bin === "codex") {
    const file = bin === "claude"
      ? join(home, ".claude", "settings.json")
      : join(process.env.CODEX_HOME ?? join(home, ".codex"), "hooks.json");
    if (!existsSync(file)) return;
    const old = JSON.parse(readFileSync(file, "utf8"));
    if (JSON.stringify(withoutHook(old)) === JSON.stringify(old)) return;
    return `${bin === "claude" ? "Claude Code" : "Codex"}: hook removed from ${file}${updateJson(file, withoutHook)}`;
  }
  const file = bridgeFile(bin, home);
  if (!existsSync(file)) return;
  rmSync(file);
  return `${bin === "pi" ? "pi: extension" : "opencode: plugin"} ${file} removed`;
}

/** Removes what setup and guard added: the MCP entries and the guards. The config with its token and statistics
 *  stays, and so do aliases, sandbox settings and the service, which keephouse does not write: it only lists them. */
export function uninstall(home = homedir()): string[] {
  const out: string[] = [];
  for (const a of AGENTS.filter((a) => a.remove && onPath(a.bin))) {
    const [bin, ...args] = a.remove!;
    const r = spawnSync(bin, args, { encoding: "utf8" });
    out.push(r.status === 0 ? `${a.name}: MCP entry removed`
      : `${a.name}: no MCP entry removed (${(r.stderr || r.stdout || "").trim().split("\n")[0]})`);
  }
  const oc = join(home, ".config", "opencode", "opencode.json");
  if (existsSync(oc)) {
    let c: any;
    try {
      c = JSON.parse(readFileSync(oc, "utf8"));
    } catch {
      // opencode also accepts comments in this file, JSON.parse does not
      if (readFileSync(oc, "utf8").includes("keephouse")) out.push(`opencode: cannot read ${oc} as plain JSON; remove the keephouse entry by hand`);
    }
    if (c?.mcp?.servers?.keephouse || c?.mcp?.keephouse)
      out.push(`opencode: MCP entry removed from ${oc}${updateJson(oc, (c) => {
        delete c.mcp.servers?.keephouse;
        delete c.mcp.keephouse;
        return c;
      })}`);
  }
  for (const { bin } of AGENTS) {
    const done = uninstallGuard(bin, home);
    if (done) out.push(done);
  }

  const launchAgents = join(home, "Library", "LaunchAgents");
  const mentions = [
    ...[".zshrc", ".bashrc", ".bash_profile", join(".codex", "config.toml")].map((f) => join(home, f)),
    ...(existsSync(launchAgents) ? readdirSync(launchAgents).map((f) => join(launchAgents, f)) : []),
  ].filter((f) => existsSync(f) && readFileSync(f, "utf8").includes("keephouse"));
  if (mentions.length)
    out.push("", "Still mention keephouse (aliases, Codex permission profile, service), not written by setup; edit by hand:",
      ...mentions.map((f) => `  ${f}`));
  out.push("", `Kept: ${dirname(configPath())} (config, token, statistics). Restart your agents.`);
  return out;
}

export async function setup(): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  // read lines through the iterator: rl.question loses lines that arrive early when the answers are piped in
  const lines = rl[Symbol.asyncIterator]();
  let ended = false;
  const ask = async (q: string, def = "") => {
    process.stdout.write(def ? `${q} [${def}] ` : `${q} `);
    const next = await lines.next();
    if (next.done) process.stdout.write("\n");
    ended ||= !!next.done;
    return (next.done ? "" : String(next.value)).trim() || def;
  };
  const yes = async (q: string, def = true) => /^(y|yes|j|ja)$/i.test(await ask(`${q} (y/n)`, def ? "y" : "n"));
  try {
    console.log("keephouse setup: lets your coding agent hand tasks to local models.\n");
    const config: Config = { servers: {} };

    // 1. endpoints
    for (;;) {
      const url = await ask("URL of an OpenAI-compatible server (e.g. http://127.0.0.1:11434/v1), empty when done:");
      if (!url) {
        if (Object.keys(config.servers).length) break;
        if (ended) throw new Error("input ended before a server was given");
        console.log("At least one server is needed.");
        continue;
      }
      let ids: string[] = [];
      try {
        const res = await fetch(`${url.replace(/\/$/, "")}/models`, { signal: AbortSignal.timeout(5000) });
        ids = res.ok ? modelIds(await res.json()) : [];
        if (!res.ok) console.log(`  HTTP ${res.status} from ${url}/models`);
      } catch (e) {
        console.log(`  not reachable: ${(e as Error).message}`);
      }
      if (!ids.length) {
        if (!(await yes("  No models found. Add this server anyway?", false))) continue;
        ids = (await ask("  Model names, comma-separated:")).split(",").map((s) => s.trim()).filter(Boolean);
        if (!ids.length) continue;
      }
      console.log(`  models: ${ids.join(", ")}`);
      const name = await ask("  Name for this server:", serverName(url, Object.keys(config.servers)));
      const local = await yes("  Does it run on your own hardware (may get private files)?");
      config.servers[name] = {
        url,
        privacy: local ? "local" : "external",
        concurrency: 1,
        models: Object.fromEntries(ids.map((id) => [id, { strength: "medium" as const }])),
      };
    }

    // 2. tools and private areas
    if (await yes("May the local model list, read and grep files itself (read only, in folders you name)?", false)) {
      config.tools = "read";
      config.tool_dirs = (await ask("  Folders, comma-separated:", "~/Projects")).split(",").map((s) => s.trim()).filter(Boolean);
    }
    const blocked = await ask("Private areas only local models may read, comma-separated globs (empty for none):");
    if (blocked) config.blocked_paths = blocked.split(",").map((s) => s.trim()).filter(Boolean);
    parseConfig(stringify(config)); // same check as at startup, before anything is written

    // 3. write the config
    const path = configPath();
    if (existsSync(path)) {
      if (!(await yes(`${path} exists. Replace it (a backup is kept)?`, false))) {
        console.log("Config left as it was.");
      } else {
        copyFileSync(path, `${path}.bak`);
        writeFileSync(path, stringify(config));
        console.log(`Written ${path} (backup ${path}.bak)`);
      }
    } else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, stringify(config));
      console.log(`Written ${path}`);
    }
    console.log("Strength (low/medium/high) and tasks per model can be set there; all start as medium.\n");

    // 4. register with the agents found
    const cmd = serverCommand();
    for (const a of AGENTS.filter((a) => onPath(a.bin))) {
      if (!(await yes(`Add keephouse to ${a.name}?`))) continue;
      const [bin, ...args] = a.add(cmd);
      const r = spawnSync(bin, args, { stdio: "inherit" });
      if (r.status !== 0) console.log(`  ${a.name}: failed (exit ${r.status}). Command: ${a.add(cmd).join(" ")}`);
    }

    // 5. guards that keep the agents themselves out of private areas
    if (config.blocked_paths?.length) {
      for (const a of AGENTS.filter((a) => onPath(a.bin))) {
        if (await yes(`Block ${a.name}'s own file and shell tools on the private areas?`))
          console.log(`  ${installGuard(a.bin, cmd)}`);
      }
      // 6. the hard lock: the guard only sees tool calls, an OS sandbox also stops programs the agent starts
      const { installLock, lockAreas } = await import("./lock.js"); // lock.js imports this module
      if (lockAreas(config.blocked_paths).length) {
        console.log("\nThe guards see the agents' tool calls; a sandbox also stops programs they start (python, node ...).");
        const what: Record<string, string> = {
          claude: "switch its sandbox on and deny reading the private folders",
          codex: "a permission profile in ~/.codex/config.toml",
          pi: "run it through keephouse run: HTTP service, MCP entry by URL, alias in your shell's rc file",
          opencode: "run it through keephouse run: HTTP service, MCP entry by URL, alias in your shell's rc file",
        };
        for (const a of AGENTS.filter((a) => onPath(a.bin))) {
          if (await yes(`Lock ${a.name} out at OS level too (${what[a.bin]})?`, false))
            for (const line of installLock(a.bin, cmd, config.blocked_paths)) console.log(`  ${line}`);
        }
      }
    }
    console.log("\nDone. Restart your agents so they load keephouse, then check with keephouse doctor.");
  } finally {
    rl.close();
  }
}
