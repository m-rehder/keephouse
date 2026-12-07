import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Config, configPath } from "./config.js";

/** One line of the call log. Deliberately without task text or file names, so the log holds nothing private. */
export interface LogEntry {
  time: string;
  ok: boolean;
  server?: string;
  model?: string;
  tokens_in?: number;
  tokens_out?: number;
  seconds?: number;
  tool_calls?: number;
  /** Files from a blocked area were involved. */
  blocked: boolean;
  error?: string;
}

export const logPath = () => join(dirname(configPath()), "calls.jsonl");

/** Appends to the log; a full disk or missing permission must not break the delegate call itself. */
export function logCall(entry: LogEntry, path = logPath()): void {
  try {
    appendFileSync(path, JSON.stringify(entry) + "\n");
  } catch (e) {
    console.error(`keephouse: could not write log ${path}: ${(e as Error).message}`);
  }
}

// Claude Opus 5.5 list price in USD per million tokens (2026-11); override with `cloud_price` in the config.
const DEFAULT_PRICE = { input: 4, output: 20 };

export function summarize(lines: string[], price = DEFAULT_PRICE): string {
  const rows = new Map<string, { calls: number; failed: number; tin: number; tout: number; secs: number; tools: number; blocked: number }>();
  let failedUnrouted = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let e: LogEntry;
    try {
      e = JSON.parse(line);
    } catch {
      continue; // a half-written line must not stop the report
    }
    if (!e.server) {
      failedUnrouted++;
      continue;
    }
    const key = `${e.server}/${e.model}`;
    const r = rows.get(key) ?? { calls: 0, failed: 0, tin: 0, tout: 0, secs: 0, tools: 0, blocked: 0 };
    r.calls++;
    if (!e.ok) r.failed++;
    r.tin += e.tokens_in ?? 0;
    r.tout += e.tokens_out ?? 0;
    r.secs += e.seconds ?? 0;
    r.tools += e.tool_calls ?? 0;
    if (e.blocked) r.blocked++;
    rows.set(key, r);
  }
  if (!rows.size && !failedUnrouted) return "No calls logged yet.";
  const out: string[] = [];
  let tin = 0, tout = 0;
  for (const [key, r] of rows) {
    tin += r.tin;
    tout += r.tout;
    out.push(
      `${key}: ${r.calls} calls${r.failed ? ` (${r.failed} failed)` : ""}, ` +
        `${r.tin.toLocaleString("en")} tokens in, ${r.tout.toLocaleString("en")} out, ` +
        `${Math.round(r.secs)} s, ${r.tools} tool calls, ${r.blocked} with private files`,
    );
  }
  if (failedUnrouted) out.push(`${failedUnrouted} calls failed before any model took them`);
  const usd = (tin * price.input + tout * price.output) / 1e6;
  out.push(
    `Rough saving: $${usd.toFixed(2)} (what a cloud model at $${price.input}/$${price.output} per million tokens ` +
      `in/out would have cost for the same tokens; the result still passes through the main model)`,
  );
  return out.join("\n");
}

export function stats(config?: Config): string {
  const path = logPath();
  if (!existsSync(path)) return `No calls logged yet (${path}).`;
  return summarize(readFileSync(path, "utf8").split("\n"), config?.cloud_price ?? DEFAULT_PRICE);
}
