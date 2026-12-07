import { existsSync, realpathSync } from "node:fs";
import { dirname, matchesGlob, resolve, sep } from "node:path";
import { expandHome } from "./config.js";

const full = (p: string, cwd = process.cwd()) => resolve(cwd, expandHome(p));

/** The fixed directory part of a glob, before its first wildcard: `~/Privat/**` -> /home/u/Privat. Empty for
 *  patterns such as `**\/*.steuer.*`. */
export function fixedPart(pattern: string): string {
  const segs = expandHome(pattern).split(sep);
  const firstGlob = segs.findIndex((s) => /[*?[{]/.test(s));
  return (firstGlob < 0 ? segs : segs.slice(0, firstGlob)).join(sep);
}

/** The spelling the system itself uses for a path: symlinks resolved, and on macOS the stored upper and lower
 *  case. The part that does not exist yet is kept as written. */
export function canonical(p: string): string {
  if (!p.startsWith(sep)) return p;
  let d = p;
  while (!existsSync(d)) d = dirname(d);
  try {
    return realpathSync.native(d).replace(/\/$/, "") + p.slice(d === sep ? 0 : d.length);
  } catch {
    return p;
  }
}

const both = (p: string) => [...new Set([p, canonical(p)])];
/** A pattern as written and with its fixed part in the system's spelling (/tmp/x/** and /private/tmp/x/**). */
const spellings = (g: string) => {
  const pat = expandHome(g), fixed = fixedPart(g);
  return both(fixed).map((f) => f + pat.slice(fixed.length));
};

/** True if the file lies in a blocked area, also when reached through a symlink or another spelling. */
export function isBlocked(path: string, patterns: string[], cwd?: string): boolean {
  const ps = both(full(path, cwd));
  // "dir/**" should also cover "dir" itself
  return patterns.flatMap(spellings).some((pat) => ps.some((p) => matchesGlob(p, pat) || matchesGlob(p + sep + "x", pat)));
}

/** True if searching below this directory would reach a blocked area (e.g. `grep -r` over ~). Only patterns
 *  with a fixed directory part count; a pattern like `**\/*.steuer.*` can only be caught file by file. */
export function reachesBlocked(dir: string, patterns: string[], cwd?: string): boolean {
  const ds = both(full(dir, cwd));
  return patterns.map(fixedPart).filter(Boolean).flatMap(both).some((fixed) =>
    ds.some((d) => fixed === d || fixed.startsWith(d.endsWith(sep) ? d : d + sep)));
}

interface ShellWord {
  text: string;
  /** Working directory in effect for this word, after any `cd` before it. */
  cwd: string;
  pathLike: boolean;
  isCwd?: boolean;
}

/** Drops here-document bodies (`<<'EOF' … EOF`): they are input for the program, such as a script or a commit
 *  message, not paths for the shell. Kept when the program is itself a shell, since then they are commands, and
 *  when an unquoted body holds `$(…)` or backticks, which the shell runs before the program gets the text. */
export function withoutHeredocs(command: string): string {
  const out: string[] = [];
  let end: string | undefined, quoted = false, body: string[] = [];
  const close = () => {
    if (!quoted && body.some((l) => /\$\(|`/.test(l))) out.push(...body);
    end = undefined;
    body = [];
  };
  for (const line of command.split("\n")) {
    if (end !== undefined) {
      if (line.replace(/^\t+/, "") === end) close();
      else body.push(line);
      continue;
    }
    out.push(line);
    // shortcut: one here-document per line; a second on the same line is checked as shell text
    const m = /(?:^|[^<])<<-?\s*(['"]?)([\w.-]+)\1/.exec(line);
    if (m && !/(?:^|[\s;&|(])(?:ba|z|da|k)?sh\b/.test(line.slice(0, m.index + 1))) [end, quoted] = [m[2], !!m[1]];
  }
  close(); // a here-document without its end marker
  return out.join("\n");
}

/** Splits a shell command into the words to check, following `cd` and expanding $VAR / ${VAR} from the
 *  environment and from assignments in the command itself (`P=...; cat $P`, `export P=...`). */
export function shellWords(command: string, cwd: string, env: Record<string, string | undefined> = process.env): ShellWord[] {
  const vars: Record<string, string | undefined> = { ...env };
  const out: ShellWord[] = [{ text: cwd, cwd, pathLike: true, isCwd: true }];
  let dir = cwd;
  for (const segment of withoutHeredocs(command).split(/;|&&|\|\||\||\n/)) {
    const expanded = segment.replace(/\$\{(\w+)\}|\$(\w+)/g, (m, a, b) => vars[a ?? b] ?? m);
    const tokens = expanded.split(/[\s'"`<>()]+/).filter(Boolean);
    let i = tokens[0] === "export" ? 1 : 0;
    for (; i < tokens.length; i++) {
      const assign = /^(\w+)=(.*)$/.exec(tokens[i]);
      if (!assign) break;
      vars[assign[1]] = assign[2];
    }
    if (tokens[i] === "cd") {
      const target = tokens[i + 1];
      if (target !== "-") {
        dir = resolve(dir, expandHome(target ?? "~"));
        out.push({ text: dir, cwd: dir, pathLike: true, isCwd: true });
      }
      continue;
    }
    for (const t of tokens.flatMap((t) => t.split("="))) {
      // bare "/" or "//" is mostly regex or comment syntax, not a search of the whole disk
      if (t && !/^\/+$/.test(t)) out.push({ text: t, cwd: dir, pathLike: /^[~/.]|\//.test(t) });
    }
  }
  return out;
}

/** True if a glob word (`~/Doc*\/Pri*\/x`) could match a path inside a blocked area: compared segment by segment
 *  with the fixed directory part of each pattern. */
export function globReaches(word: string, patterns: string[], cwd?: string): boolean {
  if (!/[*?[]/.test(word)) return false;
  const segs = full(word, cwd).split(sep);
  return patterns.some((g) => {
    const fixed = fixedPart(g).split(sep);
    for (let i = 0; i < Math.min(fixed.length, segs.length); i++) {
      if (segs[i] === "**") return true;
      if (segs[i] !== fixed[i] && !matchesGlob(fixed[i], segs[i])) return false;
    }
    return fixed.length > 1;
  });
}

// Tool names of Claude Code (Read, Bash, ...), Codex (Bash, apply_patch), opencode 2 (read, shell, ...) and pi
// (read, bash, find, ls, ...), compared in lower case.
const FILE_TOOLS = new Set(["read", "edit", "write", "multiedit", "notebookedit"]);
const SEARCH_TOOLS = new Set(["grep", "glob", "find", "ls", "list"]);
const SHELL_TOOLS = new Set(["bash", "shell", "powershell", "exec_command"]);

/** Decides a tool call of a coding agent. Returns the reason to deny it, or undefined to let it pass. */
export function checkToolCall(
  input: { tool_name: string; tool_input: Record<string, any>; cwd?: string },
  patterns: string[],
): string | undefined {
  if (!patterns.length) return;
  const { tool_input: args = {}, cwd } = input;
  const tool = String(input.tool_name).toLowerCase();
  const hit = (paths: string[], dirs: boolean) =>
    paths.find((p) => isBlocked(p, patterns, cwd) || (dirs && reachesBlocked(p, patterns, cwd)));
  const path = args.file_path ?? args.path ?? args.filePath ?? args.notebook_path;
  let found: string | undefined;
  if (FILE_TOOLS.has(tool)) found = hit([path].filter(Boolean), false);
  else if (SEARCH_TOOLS.has(tool)) found = hit([path ?? cwd ?? "."], true);
  else if (tool === "apply_patch") {
    // Codex sends the patch text; the files it touches stand in its header lines
    const files = [...String(args.command ?? args.input ?? "").matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)];
    found = hit(files.map((m) => m[1].trim()), false);
  } else if (SHELL_TOOLS.has(tool)) {
    // shortcut: follows `cd`, $VARS and globs, but not `eval`, scripts or programs that open files themselves
    // (python -c, node -e). Enough against reading by accident, not against intent; that needs an OS sandbox.
    for (const w of shellWords(String(args.command ?? args.cmd ?? ""), cwd ?? process.cwd())) {
      // a working directory above a private area is fine (`ls src` in ~); inside one it is not
      if (isBlocked(w.text, patterns, w.cwd) || (w.pathLike && !w.isCwd && reachesBlocked(w.text, patterns, w.cwd)) ||
          (w.pathLike && globReaches(w.text, patterns, w.cwd))) {
        found = w.text;
        break;
      }
    }
  }
  if (found === undefined) return;
  return (
    `keephouse: '${found}' is in a blocked (private) area. Do not read it yourself. ` +
    "Use the keephouse `delegate` tool and pass the file paths in `files`; a local model reads them."
  );
}
