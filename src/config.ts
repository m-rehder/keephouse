import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

export interface ModelInfo {
  strength?: "low" | "medium" | "high";
  context?: string;
  tasks?: string[];
  tools?: "off" | "read";
}

export interface ServerConfig {
  url: string;
  api_key?: string;
  privacy?: "local" | "external";
  concurrency?: number;
  tools?: "off" | "read";
  models: Record<string, ModelInfo>;
}

export interface Config {
  servers: Record<string, ServerConfig>;
  /** Globs of private files: only servers with `privacy: local` get them, and the hook keeps the agent out. */
  blocked_paths?: string[];
  /** `read` lets the local model list, read and grep files inside `tool_dirs` itself. Default off. */
  tools?: "off" | "read";
  tool_dirs?: string[];
  /** Cloud price in USD per million tokens, for the rough saving in `keephouse stats`. */
  cloud_price?: { input: number; output: number };
  /** Upper limit for all files of one delegate call together, in bytes. */
  max_bytes?: number;
}

export function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
}

export function configPath(): string {
  return expandHome(process.env.KEEPHOUSE_CONFIG ?? "~/.config/keephouse/config.yaml");
}

export function parseConfig(text: string): Config {
  const c = parse(text) as Config;
  if (!c || typeof c.servers !== "object" || Object.keys(c.servers).length === 0)
    throw new Error("config: 'servers' with at least one server is required");
  // a typo here would otherwise show as a model that is never chosen, or a call that waits forever
  const oneOf = (what: string, v: unknown, allowed: string[]) => {
    if (v !== undefined && !allowed.includes(v as string))
      throw new Error(`config: ${what} must be one of ${allowed.join(", ")}, not '${v}'`);
  };
  oneOf("tools", c.tools, ["off", "read"]);
  for (const [name, s] of Object.entries(c.servers)) {
    if (!s?.url) throw new Error(`config: server '${name}' has no url`);
    if (!s.models || Object.keys(s.models).length === 0)
      throw new Error(`config: server '${name}' has no models`);
    oneOf(`privacy of server '${name}'`, s.privacy, ["local", "external"]);
    oneOf(`tools of server '${name}'`, s.tools, ["off", "read"]);
    if (s.concurrency !== undefined && !(Number.isInteger(s.concurrency) && s.concurrency >= 1))
      throw new Error(`config: concurrency of server '${name}' must be a whole number from 1, not '${s.concurrency}'`);
    for (const [model, info] of Object.entries(s.models)) {
      oneOf(`strength of model '${name}/${model}'`, info?.strength, ["low", "medium", "high"]);
      oneOf(`tools of model '${name}/${model}'`, info?.tools, ["off", "read"]);
    }
  }
  return c;
}

export function loadConfig(path = configPath()): Config {
  return parseConfig(readFileSync(path, "utf8"));
}
