import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { Config, expandHome } from "./config.js";
import { runTool, TOOL_DEFS, ToolScope } from "./tools.js";

const MAX_TOOL_ROUNDS = 10;

/** The model's `tools` setting wins over its server's, which wins over the global one. */
export function toolMode(config: Config, t: Target): "off" | "read" {
  const s = config.servers[t.server];
  return s.models[t.model]?.tools ?? s.tools ?? config.tools ?? "off";
}

export interface Target {
  server: string;
  model: string;
}

export type Strength = "low" | "medium" | "high";
const RANK: Record<Strength, number> = { low: 0, medium: 1, high: 2 };

export interface Want {
  model?: string;
  kind?: string;
  difficulty?: Strength;
  /** The task carries files from a blocked area: only servers marked `privacy: local` may take it. */
  localOnly?: boolean;
}

/** Models that may take the task, weakest first. An explicit model wins; otherwise kind must be in the
 *  model's `tasks` and its strength (default medium) must reach the difficulty (default medium). */
export function candidates(config: Config, want: Want = {}): Target[] {
  const all = Object.entries(config.servers).flatMap(([server, s]) =>
    Object.entries(s.models).map(([model, info]) => ({ server, model, info })),
  ).filter((t) => !want.localOnly || config.servers[t.server].privacy === "local");
  if (want.model) {
    const hit = all.filter((t) => want.model === t.model || want.model === `${t.server}/${t.model}`);
    if (!hit.length)
      throw new Error(`model '${want.model}' is not configured${want.localOnly ? " on a server with privacy: local" : ""}`);
    return hit.map(({ server, model }) => ({ server, model }));
  }
  const need = RANK[want.difficulty ?? "medium"];
  const fit = all
    .filter((t) => RANK[t.info.strength ?? "medium"] >= need)
    .filter((t) => !want.kind || (t.info.tasks ?? []).includes(want.kind))
    .sort((a, b) => RANK[a.info.strength ?? "medium"] - RANK[b.info.strength ?? "medium"]);
  if (!all.length) throw new Error("the files are in a blocked area, and no server is marked privacy: local");
  if (!fit.length) {
    const kinds = [...new Set(all.flatMap((t) => t.info.tasks ?? []))].join(", ");
    throw new Error(
      `no configured model fits kind '${want.kind ?? "any"}' at difficulty '${want.difficulty ?? "medium"}' ` +
        `(kinds: ${kinds || "none"})`,
    );
  }
  return fit.map(({ server, model }) => ({ server, model }));
}

/** Reads the files locally, so their content never passes through the calling (cloud) model. */
export function readFiles(paths: string[], maxBytes: number): string {
  let total = 0;
  const parts: string[] = [];
  for (const p of paths) {
    const full = resolve(expandHome(p));
    const size = statSync(full).size;
    total += size;
    if (total > maxBytes)
      throw new Error(`files are larger than max_bytes (${maxBytes}); pass fewer or smaller files`);
    parts.push(`<file path="${full}">\n${readFileSync(full, "utf8")}\n</file>`);
  }
  return parts.join("\n\n");
}

export function buildMessages(task: string, files: string, context?: string) {
  const system =
    "You are a careful assistant. Do exactly the task you are given, using only the material provided. " +
    "Answer concisely. If the material is not enough, say what is missing instead of guessing.";
  let user = `Task:\n${task}`;
  if (context) user += `\n\nContext:\n${context}`;
  if (files) user += `\n\nFiles:\n${files}`;
  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

/** Some local models put their reasoning into the answer; the caller only wants the result. */
export function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
}

export interface Result {
  text: string;
  server: string;
  model: string;
  tokens_in?: number;
  tokens_out?: number;
  seconds: number;
  tool_calls?: number;
  note?: string;
}

export async function callModel(
  config: Config,
  target: Target,
  messages: { role: string; content: string }[],
  timeoutMs = 600_000,
): Promise<Result> {
  const s = config.servers[target.server];
  const started = Date.now();
  const post = async (body: object) => {
    const res = await fetch(`${s.url.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(s.api_key ? { Authorization: `Bearer ${s.api_key}` } : {}) },
      body: JSON.stringify({ model: target.model, stream: false, ...body }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok ? { data: (await res.json()) as any } : { error: `HTTP ${res.status} ${await res.text()}` };
  };

  const chat: any[] = [...messages];
  const scope: ToolScope = {
    dirs: config.tool_dirs ?? [],
    blocked: config.blocked_paths ?? [],
    allowBlocked: s.privacy === "local",
    maxBytes: config.max_bytes ?? 400_000,
  };
  let useTools = toolMode(config, target) === "read" && scope.dirs.length > 0;
  let note: string | undefined;
  let tokensIn = 0, tokensOut = 0, calls = 0, rounds = 0;
  for (;;) {
    let r = await post({ messages: chat, ...(useTools ? { tools: TOOL_DEFS } : {}) });
    if (r.error && useTools && /^HTTP 4/.test(r.error)) {
      // the model or server cannot do tool calls: answer without them
      useTools = false;
      note = "tools unsupported by this model, answered without them";
      r = await post({ messages: chat });
    }
    if (r.error) throw new Error(r.error);
    tokensIn += r.data.usage?.prompt_tokens ?? 0;
    tokensOut += r.data.usage?.completion_tokens ?? 0;
    const msg = r.data.choices?.[0]?.message ?? {};
    if (useTools && msg.tool_calls?.length) {
      chat.push({ role: "assistant", content: msg.content ?? "", tool_calls: msg.tool_calls });
      for (const c of msg.tool_calls) {
        let args: any = {};
        try {
          args = JSON.parse(c.function?.arguments || "{}");
        } catch {}
        calls++;
        chat.push({ role: "tool", tool_call_id: c.id, content: runTool(c.function?.name, args, scope) });
      }
      // after the last allowed round the model has to answer with what it has
      if (++rounds >= MAX_TOOL_ROUNDS) useTools = false;
      continue;
    }
    const text = stripThinking(msg.content ?? "");
    // Ollama answers HTTP 200 with empty content when the GPU runs out of memory; that must count as a failure.
    if (!text) throw new Error(`empty answer (server overloaded or out of memory?)`);
    return {
      text,
      server: target.server,
      model: target.model,
      tokens_in: tokensIn,
      tokens_out: tokensOut,
      seconds: Math.round((Date.now() - started) / 100) / 10,
      ...(calls ? { tool_calls: calls } : {}),
      ...(note ? { note } : {}),
    };
  }
}

/** Quick reachability check, so a dead server costs seconds, not the full request timeout. */
export async function isUp(config: Config, server: string, timeoutMs = 3000): Promise<boolean> {
  const s = config.servers[server];
  try {
    const res = await fetch(`${s.url.replace(/\/$/, "")}/models`, {
      headers: s.api_key ? { Authorization: `Bearer ${s.api_key}` } : {},
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Requests running per server in this process, checked against `concurrency`. */
export const active = new Map<string, number>();
const waiting: (() => void)[] = [];
const free = (config: Config, server: string) =>
  (active.get(server) ?? 0) < (config.servers[server].concurrency ?? 1);

/** Tries the candidates in order: skips servers that are down or full, waits when every live one is full,
 *  and falls over to the next candidate when a call fails. Never leaves the configured servers. */
export async function run(
  config: Config,
  want: Want,
  messages: { role: string; content: string }[],
  call = callModel,
  up = isUp,
): Promise<Result> {
  const list = candidates(config, want);
  const errors: string[] = [];
  const failed = new Set<string>(); // not a search in `errors`: "s/mid2: …" also starts with "s/mid"
  const alive = new Map<string, boolean>();
  for (;;) {
    let tried = false;
    let liveButFull = false;
    for (const t of list) {
      const key = `${t.server}/${t.model}`;
      if (failed.has(key)) continue;
      if (!alive.has(t.server)) alive.set(t.server, await up(config, t.server));
      if (!alive.get(t.server)) {
        errors.push(`${key}: server not reachable`);
        failed.add(key);
        continue;
      }
      if (!free(config, t.server)) {
        liveButFull = true;
        continue;
      }
      tried = true;
      active.set(t.server, (active.get(t.server) ?? 0) + 1);
      try {
        return await call(config, t, messages);
      } catch (e) {
        errors.push(`${key}: ${(e as Error).message}`);
        failed.add(key);
      } finally {
        active.set(t.server, (active.get(t.server) ?? 1) - 1);
        waiting.splice(0).forEach((w) => w());
      }
    }
    if (!tried && !liveButFull) throw new Error(`no local model could take the task:\n${errors.join("\n")}`);
    if (!tried) await new Promise<void>((r) => waiting.push(r));
  }
}
