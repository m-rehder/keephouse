import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { Config, configPath, expandHome, loadConfig } from "./config.js";
import { isUp } from "./delegate.js";
import { DEFAULT_PORT, serveUrl } from "./serve.js";
import { AGENTS, bridgeFile, isOurHook, onPath } from "./setup.js";

type Line = [ok: boolean | undefined, text: string]; // undefined: only information

const readJson = (f: string) => {
  try {
    return JSON.parse(readFileSync(f, "utf8"));
  } catch {
    return undefined;
  }
};
const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : "");

/** The folder a blocked pattern stands for (`~/Privat/**` -> /home/u/Privat), or undefined for file patterns
 *  such as `**\/*.steuer.*`, which no sandbox setting can name. */
export function areaDir(pattern: string): string | undefined {
  const segs = expandHome(pattern).split(sep);
  const firstGlob = segs.findIndex((s) => /[*?[{]/.test(s));
  const fixed = (firstGlob < 0 ? segs : segs.slice(0, firstGlob)).join(sep);
  return fixed && fixed !== sep ? fixed : undefined;
}

export const covers = (denied: string[], area: string) =>
  denied.map(expandHome).some((d) => area === d || area.startsWith(d.endsWith(sep) ? d : d + sep));

/** The script a server or hook command runs, if it names one by path: it may be gone after a move or rename. */
const scriptOf = (parts: string[]) => parts.find((p) => /^\//.test(p) && /\.(js|mjs|ts)$/.test(p));

/** What an agent's MCP entry for keephouse says: a URL or a command, or nothing. */
export function mcpEntry(bin: string, home: string): { url?: string; command?: string[]; off?: boolean } | undefined {
  if (bin === "claude") {
    const e = readJson(join(home, ".claude.json"))?.mcpServers?.keephouse;
    return e && { url: e.url, command: e.command && [e.command, ...(e.args ?? [])] };
  }
  if (bin === "pi") {
    const e = readJson(join(home, ".pi", "agent", "mcp.json"))?.mcpServers?.keephouse;
    return e && { url: e.url, command: e.command && [e.command, ...(e.args ?? [])], off: e.enabled === false };
  }
  if (bin === "opencode") {
    const mcp = readJson(join(home, ".config", "opencode", "opencode.json"))?.mcp;
    const e = mcp?.servers?.keephouse ?? mcp?.keephouse;
    return e && { url: e.url, command: e.command, off: e.disabled === true || e.enabled === false };
  }
  // Codex: TOML, read only as far as this table goes
  const toml = read(join(process.env.CODEX_HOME ?? join(home, ".codex"), "config.toml"));
  const table = /^\[mcp_servers\.keephouse\]\s*\n([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(toml)?.[1];
  if (table === undefined) return;
  const str = (k: string) => new RegExp(`^${k}\\s*=\\s*"(.*)"`, "m").exec(table)?.[1];
  const args = /^args\s*=\s*\[(.*)\]/m.exec(table)?.[1];
  const command = str("command");
  return {
    url: str("url"),
    command: command ? [command, ...(args ? [...args.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]) : [])] : undefined,
    off: /^enabled\s*=\s*false/m.test(table),
  };
}

/** Codex: the deny entries of the permission profile in effect, and whether sandbox_mode switches profiles off. */
export function codexDenied(toml: string): { profile?: string; denied: string[]; sandboxMode: boolean } {
  const top = toml.split(/^\[/m)[0];
  const profile = /^default_permissions\s*=\s*"(.*)"/m.exec(top)?.[1];
  const denied: string[] = [];
  if (profile) {
    let inProfile = false;
    for (const line of toml.split("\n")) {
      const head = /^\[(.*)\]\s*$/.exec(line);
      if (head) inProfile = head[1] === `permissions.${profile}` || head[1].startsWith(`permissions.${profile}.`);
      const m = inProfile && /^\s*["']?([^"'=]+?)["']?\s*=\s*"deny"/.exec(line);
      if (m) denied.push(m[1]);
    }
  }
  return { profile, denied, sandboxMode: /^sandbox_mode\s*=/m.test(top) };
}

/** Checks the whole setup and returns one line per finding, without changing anything. */
export async function doctor(home = homedir(), bins = AGENTS.filter((a) => onPath(a.bin)).map((a) => a.bin)): Promise<Line[]> {
  const out: Line[] = [];
  let config: Config | undefined;
  try {
    config = loadConfig();
    out.push([true, `config ${configPath()}: ${Object.keys(config.servers).length} server(s), ${config.blocked_paths?.length ?? 0} private area(s)`]);
  } catch (e) {
    out.push([false, `config ${configPath()}: ${(e as Error).message}`]);
  }
  for (const s of Object.keys(config?.servers ?? {}))
    out.push([await isUp(config!, s), `server ${s} (${config!.servers[s].privacy ?? "external"}) ${config!.servers[s].url}`]);

  // the HTTP service, which sandboxed agents use instead of starting keephouse themselves
  const tokenFile = join(dirname(configPath()), "token");
  const token = read(tokenFile).trim();
  const port = Number(process.env.KEEPHOUSE_PORT ?? DEFAULT_PORT);
  let serving = false;
  if (token) {
    try {
      const r = await fetch(serveUrl(port, token), { signal: AbortSignal.timeout(2000) });
      serving = r.status !== 404;
    } catch {}
  }

  const areas = (config?.blocked_paths ?? []).map(areaDir).filter((a): a is string => !!a);
  const settings = readJson(join(home, ".claude", "settings.json")) ?? {};
  for (const bin of bins) {
    const name = AGENTS.find((a) => a.bin === bin)?.name ?? bin;
    const e = mcpEntry(bin, home);
    if (!e) out.push([false, `${name}: no keephouse MCP entry (keephouse setup)`]);
    else if (e.off) out.push([undefined, `${name}: keephouse entry is switched off`]);
    else if (e.url) {
      const own = !!token && e.url.endsWith(`/mcp/${token}`);
      out.push([own && serving, `${name}: MCP over HTTP, ${!own ? "token does not match " + tokenFile
        : serving ? "service answers" : `service not running on port ${port} (keephouse serve)`}`]);
    } else {
      const script = scriptOf(e.command ?? []);
      out.push([!script || existsSync(script), `${name}: MCP over stdio, ${(e.command ?? []).join(" ")}${script && !existsSync(script) ? " (file missing)" : ""}`]);
    }

    if (!config?.blocked_paths?.length) continue;
    // the guard: a hook, an extension or a plugin, each with the command it runs
    let guard: string[] | undefined;
    if (bin === "claude" || bin === "codex") {
      const file = bin === "claude" ? join(home, ".claude", "settings.json") : join(process.env.CODEX_HOME ?? join(home, ".codex"), "hooks.json");
      const hook = (readJson(file)?.hooks?.PreToolUse ?? []).flatMap((x: any) => x.hooks ?? []).find(isOurHook);
      guard = hook && String(hook.command).match(/"[^"]*"|\S+/g)!.map((p) => p.replace(/^"|"$/g, ""));
    } else {
      const src = read(bridgeFile(bin, home));
      guard = src ? JSON.parse(/const CMD = (\[.*\]);/.exec(src)?.[1] ?? "[]") : undefined;
    }
    const gScript = guard && scriptOf(guard);
    out.push([!!guard && (!gScript || existsSync(gScript)), `${name}: guard ${!guard ? `missing (keephouse guard ${bin})`
      : gScript && !existsSync(gScript) ? `runs ${gScript}, which is missing` : "installed"}${bin === "codex" && guard ? " (trusted in /hooks?)" : ""}`]);

    // the hard lock: the OS sandbox each agent gets
    if (!areas.length) continue;
    if (bin === "claude") {
      const sb = settings.sandbox ?? {};
      const missing = areas.filter((a) => !covers(sb.filesystem?.denyRead ?? [], a));
      out.push([!!sb.enabled && !missing.length, `${name}: sandbox ${!sb.enabled ? "off" : missing.length ? `does not deny reading ${missing.join(", ")}` : "denies reading the private areas"}`]);
    } else if (bin === "codex") {
      const c = codexDenied(read(join(process.env.CODEX_HOME ?? join(home, ".codex"), "config.toml")));
      const missing = areas.filter((a) => !covers(c.denied, a));
      out.push([!!c.profile && !c.sandboxMode && !missing.length, `${name}: ${!c.profile ? "no default_permissions profile"
        : c.sandboxMode ? "sandbox_mode is set, so the permission profile is ignored"
        : missing.length ? `profile ${c.profile} does not deny ${missing.join(", ")}` : `profile ${c.profile} denies the private areas`}`]);
    } else {
      const rc = [".zshrc", ".bashrc"].map((f) => read(join(home, f))).join("\n");
      const alias = new RegExp(`^\\s*alias ${bin}=.*keephouse.*\\brun ${bin}\\b`, "m").test(rc);
      out.push([alias, `${name}: ${alias ? "alias runs it in keephouse run" : `no alias running it in keephouse run (see README, Private areas)`}`]);
    }
  }
  return out;
}

export const formatDoctor = (lines: Line[]) =>
  lines.map(([ok, t]) => `${ok === undefined ? "·" : ok ? "✓" : "✗"} ${t}`).join("\n");
