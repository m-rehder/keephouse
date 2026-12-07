import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { expandHome } from "./config.js";
import { areaDir, codexDenied, covers } from "./doctor.js";
import { DEFAULT_PORT, serveToken, serveUrl } from "./serve.js";
import { backupOnce } from "./setup.js";

/** The folders of the blocked patterns, written with `~` as the agents' settings expect them. File patterns such as
 *  `**\/*.steuer.*` have no folder and are left out: only the guard can catch those. */
export function lockAreas(patterns: string[], home = homedir()): string[] {
  return patterns.map(areaDir).filter((a): a is string => !!a)
    .map((a) => (a.startsWith(home + sep) ? "~" + a.slice(home.length) : a));
}

/** Claude Code: switches its sandbox on and adds the areas to `denyRead`, keeping every other sandbox setting. */
export function withSandbox(settings: any, areas: string[]): any {
  const sb = settings.sandbox ?? {};
  const deny: string[] = sb.filesystem?.denyRead ?? [];
  const missing = areas.filter((a) => !covers(deny, expandHome(a)));
  return { ...settings, sandbox: { ...sb, enabled: true, filesystem: { ...sb.filesystem, denyRead: [...deny, ...missing] } } };
}

/** Codex: a permission profile `keephouse` that denies the areas and is the default. Codex ignores profiles while
 *  `sandbox_mode` is set, and another default profile is the user's own: both are reported, not changed. */
export function withCodexProfile(toml: string, areas: string[]): { toml: string; note?: string } {
  const c = codexDenied(toml);
  if (c.sandboxMode) return { toml, note: "sandbox_mode is set, which switches permission profiles off; remove it first" };
  if (c.profile && c.profile !== "keephouse")
    return { toml, note: `default_permissions is "${c.profile}"; add the private areas to [permissions.${c.profile}.filesystem] as "deny" yourself` };
  let out = c.profile ? toml : `default_permissions = "keephouse"\n${toml}`;
  const end = (t: string) => t.replace(/\n*$/, "\n");
  if (!/^\[permissions\.keephouse\]/m.test(out))
    out = end(out) + '\n[permissions.keephouse]\nextends = ":workspace"\n\n[permissions.keephouse.network]\nenabled = true\n';
  const missing = areas.filter((a) => !covers(codexDenied(out).denied, expandHome(a)));
  if (!missing.length) return { toml: out };
  const lines = missing.map((a) => `${JSON.stringify(a)} = "deny"`).join("\n");
  const header = "[permissions.keephouse.filesystem]";
  out = new RegExp(`^${header.replace(/[.[\]]/g, "\\$&")}\\s*$`, "m").test(out)
    ? out.replace(new RegExp(`^(${header.replace(/[.[\]]/g, "\\$&")})\\s*$`, "m"), `$1\n${lines}`)
    : end(out) + `\n${header}\n${lines}\n`;
  return { toml: out };
}

/** The shell alias that starts pi or opencode through `keephouse run`. */
export function aliasLine(bin: string, cmd: string[]): string {
  const run = [...cmd.map((p) => (/\s/.test(p) ? JSON.stringify(p) : p)), "run", bin, ...(bin === "opencode" ? ["--standalone"] : [])];
  return `alias ${bin}='${run.join(" ")}'`;
}

/** Adds the alias to a shell rc file, unless that already has one for the program. Returns what it did. */
export function addAlias(rc: string, bin: string, cmd: string[]): string {
  const line = aliasLine(bin, cmd);
  const text = existsSync(rc) ? readFileSync(rc, "utf8") : "";
  if (new RegExp(`^\\s*alias ${bin}=`, "m").test(text)) return `${bin}: ${rc} already has an alias for ${bin}; change it yourself to: ${line}`;
  writeFileSync(rc, `${text.replace(/\n*$/, text ? "\n" : "")}\n# keephouse: ${bin} in the sandbox, without access to the private areas\n${line}\n`);
  return `${bin}: alias in ${rc} (open a new terminal)`;
}

/** macOS: a LaunchAgent that keeps `keephouse serve` running, unless one already does. Returns what it did. */
function ensureService(cmd: string[], home: string): string {
  const dir = join(home, "Library", "LaunchAgents");
  const existing = existsSync(dir) &&
    readdirSync(dir).find((f) => f.endsWith(".plist") && /keephouse/.test(readFileSync(join(dir, f), "utf8")) &&
      readFileSync(join(dir, f), "utf8").includes("<string>serve</string>"));
  if (existing) return `service ${join(dir, existing)} is already there`;
  const file = join(dir, "keephouse.serve.plist");
  const log = join(home, "Library", "Logs", "keephouse", "serve.log");
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(home, "Library", "Logs", "keephouse"), { recursive: true });
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>keephouse.serve</string>
  <key>ProgramArguments</key>
  <array>
${[...cmd, "serve"].map((p) => `    <string>${esc(p)}</string>`).join("\n")}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${esc(log)}</string>
  <key>StandardErrorPath</key><string>${esc(log)}</string>
</dict>
</plist>
`);
  const r = spawnSync("launchctl", ["bootstrap", `gui/${process.getuid!()}`, file], { encoding: "utf8" });
  return r.status === 0 ? `service ${file} started` : `service ${file} written, but launchctl failed: ${(r.stderr || "").trim()}`;
}

/** Locks one agent out of the private areas at OS level and says what it did. `cmd` starts keephouse. */
export function installLock(bin: string, cmd: string[], patterns: string[], home = homedir()): string[] {
  const areas = lockAreas(patterns, home);
  if (!areas.length) return [`${bin}: no private folders to lock (file patterns are only caught by the guard)`];
  if (bin === "claude") {
    const file = join(home, ".claude", "settings.json");
    const old = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    backupOnce(file);
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(file, JSON.stringify(withSandbox(old, areas), null, 2) + "\n");
    return [`Claude Code: sandbox on, denyRead ${areas.join(", ")} in ${file}` +
      (old.sandbox?.allowUnsandboxedCommands === false ? "" : '. For no way around it, also set "allowUnsandboxedCommands": false')];
  }
  if (bin === "codex") {
    const file = join(process.env.CODEX_HOME ?? join(home, ".codex"), "config.toml");
    const old = existsSync(file) ? readFileSync(file, "utf8") : "";
    const { toml, note } = withCodexProfile(old, areas);
    if (note) return [`Codex: not changed: ${note}`];
    backupOnce(file);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, toml);
    return [`Codex: permission profile keephouse denies ${areas.join(", ")} in ${file}`];
  }
  // pi and opencode run under `keephouse run`; a keephouse they start there could not read the files either,
  // so they reach keephouse over HTTP
  if (process.platform !== "darwin" && process.platform !== "linux") return [`${bin}: keephouse run needs macOS or Linux`];
  const out: string[] = [];
  if (process.platform === "darwin") out.push(ensureService(cmd, home));
  else out.push("Linux: start `keephouse serve` as a user service yourself (e.g. systemd --user)");
  const url = serveUrl(Number(process.env.KEEPHOUSE_PORT ?? DEFAULT_PORT), serveToken());
  const add = bin === "pi" ? ["pi", "mcp", "add", "keephouse", "--url", url] : ["opencode", "mcp", "add", "--global", "keephouse", "--url", url];
  const r = spawnSync(add[0], add.slice(1), { encoding: "utf8" });
  out.push(r.status === 0 ? `${bin}: MCP entry now uses the HTTP service`
    : `${bin}: could not switch the MCP entry to HTTP; run: ${add.join(" ").replace(url, url.replace(/[^/]+$/, "<token>"))} (token in ~/.config/keephouse/token)`);
  out.push(addAlias(join(home, (process.env.SHELL ?? "").endsWith("bash") ? ".bashrc" : ".zshrc"), bin, cmd));
  return out;
}
