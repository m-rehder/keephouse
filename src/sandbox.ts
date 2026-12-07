import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { canonical, fixedPart } from "./blocked.js";
import { expandHome } from "./config.js";

/** A blocked_paths glob as a Seatbelt regex that also covers everything below a match ("dir/**" covers "dir"). */
export function globToRegex(glob: string): string {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      const slash = glob[i + 2] === "/";
      re += slash ? "(.*/)?" : ".*";
      i += slash ? 2 : 1;
      // "dir/**" ends here: "(.*)?" after "dir/" would demand the slash, so let "dir" itself match too
      if (!slash && re.endsWith("/.*")) re = re.slice(0, -3) + "(/.*)?";
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += /[.+^${}()|[\]\\]/.test(c) ? "\\" + c : c;
  }
  return `^${glob.startsWith("/") ? "" : "(.*/)?"}${re}(/.*)?$`;
}

/** The spelling the kernel sees: a fixed directory part that exists is resolved (/tmp -> /private/tmp). */
function resolvedSpellings(glob: string): string[] {
  const g = expandHome(glob), fixed = fixedPart(glob);
  if (!fixed.startsWith("/")) return [g];
  // canonical resolves the longest part that exists, so an area not created yet still gets the kernel's spelling
  const real = canonical(fixed);
  return real === fixed ? [g] : [g, real + g.slice(fixed.length)];
}

/** Seatbelt profile: everything allowed, except reading or writing the blocked areas. */
export function seatbeltProfile(patterns: string[]): string {
  const rules = patterns.flatMap(resolvedSpellings).map((g) => {
    if (g.includes('"')) throw new Error(`blocked path with a quote cannot go into a sandbox profile: ${g}`);
    // the profile knows * and ? only; taken literally these would leave the area open without a word
    if (/[[{]/.test(g)) throw new Error(`blocked path with [ ] or { } cannot go into a sandbox profile, write one pattern per folder: ${g}`);
    return `(deny file-read* file-write* (regex #"${globToRegex(g)}"))`;
  });
  return ["(version 1)", "(allow default)", ...rules, ""].join("\n");
}

/** bubblewrap arguments (Linux): the whole system as it is, with each blocked folder covered by an empty read-only
 *  one and each blocked file by /dev/null. Mounts only work on whole paths, so patterns with a glob before the end
 *  (`**\/*.tax.*`) are returned as `skipped`; the guard still checks them. */
export function bwrapArgs(patterns: string[]): { args: string[]; skipped: string[] } {
  const args = ["--dev-bind", "/", "/"];
  const skipped: string[] = [];
  for (const p of patterns) {
    const path = expandHome(p).replace(/\/\*\*$/, "");
    if (/[*?[{]/.test(path) || !path.startsWith("/")) {
      skipped.push(p);
      continue;
    }
    // shortcut: a blocked path that does not exist yet stays open if the program creates it; restart run after
    if (!existsSync(path)) continue;
    const real = realpathSync(path);
    if (statSync(real).isDirectory()) args.push("--tmpfs", real, "--remount-ro", real);
    else args.push("--ro-bind", "/dev/null", real);
  }
  return { args, skipped };
}

/** Runs a program (an agent) with the blocked areas closed to it and everything it starts. */
export function runSandboxed(patterns: string[], argv: string[]): number {
  if (!argv.length) throw new Error("usage: keephouse run <program> [args...]");
  if (!patterns.length) throw new Error("no blocked_paths in the config, so there is nothing to keep the program out of");
  let r;
  if (process.platform === "darwin") {
    r = spawnSync("sandbox-exec", ["-p", seatbeltProfile(patterns), ...argv], { stdio: "inherit" });
  } else if (process.platform === "linux") {
    const { args, skipped } = bwrapArgs(patterns);
    if (skipped.length)
      console.error(`keephouse run: cannot close these patterns on Linux, only the guard checks them: ${skipped.join(", ")}`);
    r = spawnSync("bwrap", [...args, "--", ...argv], { stdio: "inherit" });
    if ((r.error as NodeJS.ErrnoException)?.code === "ENOENT")
      throw new Error("bwrap not found; install bubblewrap (e.g. apt install bubblewrap)");
  } else {
    throw new Error("keephouse run works on macOS (sandbox-exec) and Linux (bubblewrap) only");
  }
  if (r.error) throw r.error;
  return r.status ?? 1;
}
