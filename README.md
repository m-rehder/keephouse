# keephouse

An MCP server that lets your coding agent (Claude Code, Codex, opencode, pi) hand tasks to **local models**
on your own hardware:

- **Cost:** the local model reads a lot, your agent only gets the short result back.
- **Privacy:** files from private areas are read and processed locally; their content never goes through the cloud
  model. (What the local model *answers* does, see [Limits](#limits).)
- **Several model servers:** Ollama, LM Studio, llama.cpp, vLLM or anything else OpenAI-compatible, on this machine
  or on others in your network, used together with failover.

The agent decides on its own when to delegate; the tool description tells it when that is worth it (read a lot,
return little; private files) and when not (tasks that need the whole conversation, hard design decisions).

## Install

Needs Node.js 22.17 or newer and at least one OpenAI-compatible model server.

```sh
npm install -g keephouse
keephouse setup
```

From source instead: `git clone https://github.com/m-rehder/keephouse && cd keephouse && npm install && npm run build
&& npm link` (`npm link` puts the `keephouse` command on your PATH).

`setup` asks for your model servers and tests them, writes `~/.config/keephouse/config.yaml`, registers keephouse
with the agents it finds (`claude mcp add --scope user`, `codex mcp add`, `opencode mcp add --global`,
`pi mcp add`) and, if you name private areas, offers a guard for each agent (see below). Restart your agents
afterwards, and run `keephouse doctor` to see that everything is in place.

Run `setup` in a normal terminal, from any folder: it only writes your global settings (`~/.config/keephouse/` and
the agents' own configuration), nothing in the current project. It asks questions and waits for answers, so do not
start it from inside an agent (e.g. with `!` in Claude Code); a sandboxed agent could not write those files anyway.
From a checkout without `npm link`, start it as `node <path to keephouse>/dist/cli.js setup`.

Running `setup` again asks before it replaces the config, but registers keephouse with each agent anew as a stdio
command. If you have switched an agent to `keephouse serve` over HTTP (see [Private areas](#private-areas)), answer
`n` for that agent, or register the URL again afterwards; its OS-level lock (last question) does that too. A lock
that is already in place is left as it is.

To see what `setup` does without touching your config, point it at another file and answer `n` to every
"Add keephouse to …?" question:

```sh
KEEPHOUSE_CONFIG=/tmp/keephouse-test.yaml keephouse setup
```

### Let your agent set it up

Instead of answering `setup`'s questions you can hand the job to your coding agent. Paste something like this:

> Set up keephouse for me (installed with `npm install -g keephouse`). Read its README
> (https://github.com/m-rehder/keephouse).
> 1. Find my model servers: try `curl -s <url>/models` for http://127.0.0.1:11434/v1, http://127.0.0.1:1234/v1,
>    http://127.0.0.1:8080/v1 and any I name. Ask me which to use and whether each runs on my own hardware
>    (`privacy: local`).
> 2. Ask me for private areas (folders only local models may read) and whether local models may read files
>    themselves (`tools: read`, which folders).
> 3. Write `~/.config/keephouse/config.yaml` as in the Configuration section. Set `strength` and `tasks` per model
>    from what you know about it; when unsure, `medium` and no tasks. Show me the file.
> 4. Register keephouse with my agents: `claude mcp add --scope user keephouse -- keephouse`,
>    `codex mcp add keephouse -- keephouse`, `opencode mcp add --global keephouse -- keephouse`,
>    `pi mcp add keephouse -- keephouse` (only those installed).
> 5. If I named private areas: run `keephouse guard <agent>` for each of them. Then explain what
>    `keephouse lock <agent>` would change for each and run it only for those I agree to.
> 6. Run `keephouse doctor` and show me the result.

What the agent cannot do by itself:

- **A sandboxed agent** (e.g. Claude Code with its sandbox on) runs shell commands in that sandbox, which usually
  may not write `~/.claude.json`, `~/.codex/` or `~/.config/`. Its file tools may still work (with a prompt), but
  `mcp add`, `keephouse guard` and `keephouse lock` fail; the agent should then give you the commands to run yourself.
- **Changes to the agent's own settings** (a hook in `~/.claude/settings.json`, a sandbox) are asked for by the agent
  as a rule. Read them before you accept: a hook runs on every tool call.
- Restart the agents afterwards, Codex also needs `/hooks` to trust its new hook.

## Tools for the agent

- `delegate(task, files?, context?, kind?, difficulty?, model?)`: runs a self-contained task on a local model.
  `files` are paths: keephouse reads them itself, the agent never sees their content. The answer ends with a line
  naming server, model, tokens and seconds.
- `servers()`: which servers are up, their models and how busy they are.

Example of what an agent does on its own:

> delegate(task: "List every function in these files that writes to disk, one line each.",
> files: ["src/a.ts", "src/b.ts"], kind: "code", difficulty: "low")

## Configuration

`~/.config/keephouse/config.yaml` (another path via `KEEPHOUSE_CONFIG`):

```yaml
servers:
  workstation:
    url: http://127.0.0.1:8080/v1
    privacy: local            # local | external (default). Only local servers get private files
    concurrency: 1            # parallel requests the server takes; busy servers are skipped
    # api_key: ...            # sent as Bearer token, if the server needs one
    models:
      qwen-coder: { strength: high, context: 128k, tasks: [code, analysis] }
  nas:
    url: http://nas.lan:11434/v1
    privacy: local
    concurrency: 2
    models:
      small: { strength: low, tasks: [summarize, extract] }

blocked_paths:                # private areas, globs; ~ is your home
  - ~/Documents/Private/**
  - "**/*.tax.*"

tools: off                    # off (default) | read, also per server or per model
tool_dirs: [~/Projects]       # where a local model with `read` may look
max_bytes: 400000             # limit for files passed in one task
# cloud_price: { input: 4, output: 20 }   # USD per million tokens, for `keephouse stats`
```

**Model choice:** the weakest model whose `strength` fits `difficulty` and whose `tasks` contain `kind`. A `model`
given by the agent wins. If a server is down (checked with a 3 s request to `/models`), busy or returns an error,
the next fitting model takes over. If none fits, the agent gets a clear error: keephouse never falls back to the
cloud by itself.

**Tools for the local model:** with `tools: read` a model that supports tool calls may itself list folders, read
files and grep, only inside `tool_dirs`, at most 10 rounds per task, never in a blocked area unless its server is
`privacy: local`. It cannot write or run commands. Models without tool support get the text only.

## Private areas

Files matching `blocked_paths` go only to servers with `privacy: local`. That alone does not stop your agent from
reading them itself, so there are two more layers.

**1. A guard in each agent** (installed by `setup`): it checks every file, search and shell call of the agent and
refuses those that touch a private area, telling the agent to use `delegate` instead.

| Agent | Guard |
|---|---|
| Claude Code | `PreToolUse` hook in `~/.claude/settings.json` |
| Codex | `PreToolUse` hook in `~/.codex/hooks.json` (trust it once via `/hooks` in Codex) |
| opencode | plugin in `~/.config/opencode/plugins/` |
| pi | extension in `~/.pi/agent/extensions/` |

For shell commands the guard follows `cd`, `$VARIABLES` and globs, but a program that opens files by itself
(`python -c`, a script, `eval`) gets past any text check. It keeps an agent from reading by accident, not from
trying hard.

**2. An OS sandbox** stops that too, for every program the agent runs. `setup` offers it per agent as its last
question, and `keephouse lock <agent>` sets it up without questions (a backup of each changed file is kept). What
it does, and what you can also do by hand:

- **Claude Code** (macOS, Linux, WSL2; not native Windows): its built-in sandbox, in `~/.claude/settings.json`:
  ```json
  "sandbox": {
    "enabled": true,
    "allowUnsandboxedCommands": false,
    "filesystem": { "denyRead": ["~/Documents/Private"] },
    "network": { "allowLocalBinding": true }
  }
  ```
  MCP servers run outside it, so `delegate` can still read the files. The sandbox also limits writing (working
  directory and temp; add folders with `filesystem.allowWrite`) and network (hosts in `network.allowedDomains`);
  git over SSH does not work inside it on macOS (`excludedCommands` such as `"git push *"`). See the
  [Claude Code sandbox docs](https://code.claude.com/docs/en/sandboxing).
- **Codex** (macOS, Linux, Windows; profiles are beta): a permission profile in `~/.codex/config.toml` (remove `sandbox_mode` and `[sandbox_workspace_write]`
  first, profiles are ignored while they are set):
  ```toml
  default_permissions = "keephouse"
  [permissions.keephouse]
  extends = ":workspace"
  [permissions.keephouse.network]
  enabled = true
  [permissions.keephouse.filesystem]
  "~/Documents/Private" = "deny"
  ```
- **pi, opencode** (macOS, Linux): start them through `keephouse run`, which runs the program with your
  `blocked_paths` closed for reading and writing: in `sandbox-exec` on macOS, in bubblewrap (`bwrap`) on Linux.
  On Linux each blocked folder is covered by an empty read-only one, so only whole folders and files can be
  closed; patterns like `**/*.tax.*` are named in a warning and left to the guard. Ubuntu 24.04 and later block
  bubblewrap (`setting up uid map: Permission denied`) until AppArmor allows it user namespaces, e.g. with a
  profile for `/usr/bin/bwrap` or `sysctl kernel.apparmor_restrict_unprivileged_userns=0`; both are a choice
  for the machine's admin.
  ```sh
  alias pi="keephouse run pi"
  alias opencode="keephouse run opencode --standalone"   # else tools run in the background service, outside
  ```
  A keephouse started by the sandboxed agent would inherit the sandbox and could not read the files either, so
  these agents talk to keephouse over HTTP instead: run `keephouse serve` permanently (e.g. as a LaunchAgent) and
  register `http://127.0.0.1:8765/mcp/<token>` with the agent (`pi mcp add keephouse --url …`,
  `opencode mcp add keephouse --global --url …`). The token is created in `~/.config/keephouse/token`; without it
  the server answers 404, so web pages in your browser cannot use it.

  `sandbox-exec` is deprecated by Apple but works on current macOS. A sandbox inside it is refused, which is why
  Codex, which sandboxes its own commands, uses its permission profile instead.

## Keep a project away from local models

keephouse acts only when the agent calls `delegate`. For a project whose code or data should not go to a
local model either, say so in its instructions (`CLAUDE.md`, `AGENTS.md`):

> Do not use the keephouse tool `delegate` in this project.

Agents follow that, but it is no guarantee. To take the tools away in that project:

| Agent | Per project |
|---|---|
| Claude Code | `/mcp` → keephouse → disable (stored for this folder in `~/.claude.json`), or in `.claude/settings.json`: `{"permissions": {"deny": ["mcp__keephouse"]}}` |
| Codex | `.codex/config.toml`: `[mcp_servers.keephouse]` with `enabled = false` (no command needed); read only in trusted projects (`codex exec --trust` or the trust prompt) |
| opencode | `opencode.json`: `{"permissions": [{"action": "keephouse_*", "resource": "*", "effect": "deny"}]}`. A server entry with only `"disabled": true` is dropped, and repeating the full entry would copy the token into the project. |
| pi | `.pi/mcp.json`: `{"mcpServers": {"keephouse": {"enabled": false}}}`, or `/mcp` → "Disable in this project"; read only in trusted projects |

The guards and sandboxes are unaffected: they protect the private areas in every project.

## Commands

| Command | |
|---|---|
| `keephouse` | the MCP server over stdio (what the agents start) |
| `keephouse setup` | interactive setup |
| `keephouse doctor` | checks the setup without changing it: config, model servers, and per agent the MCP entry (also stale paths and old tokens), guard and sandbox; exits 1 if something is wrong |
| `keephouse stats` | calls, tokens and time per server, and a rough saving compared to cloud prices |
| `keephouse serve [port]` | the MCP server over HTTP on 127.0.0.1 (default 8765), config re-read per request |
| `keephouse run <program> [args]` | runs a program in a sandbox (macOS, Linux) without access to the private areas |
| `keephouse hook` | the guard, reads a tool call as JSON on stdin |
| `keephouse guard <agent>` | installs the guard for `claude`, `codex`, `pi` or `opencode`, without the questions of `setup` |
| `keephouse lock <agent>` | the OS sandbox for that agent, without the questions of `setup`: Claude Code sandbox, Codex permission profile, or for pi and opencode the HTTP service (LaunchAgent on macOS), the MCP entry by URL and a shell alias |
| `keephouse uninstall` | removes what `setup` and `guard` added (MCP entries, guards; JSON files keep a `.bak-keephouse` backup) and lists files that still mention keephouse, such as aliases or a service; the config stays |

The log `calls.jsonl` next to the config holds time, server, model, tokens, duration and whether a private area was
involved, never task text or file names.

## Limits

- **What the local model returns goes to the cloud model.** Ask for what you need ("does the contract have a notice
  period, and how long?"), not for the content.
- Local models are weaker. The agent is told to check results before relying on them.
- The guard is a text check, see above; only the sandbox is a hard boundary.
- `concurrency` is counted per keephouse process. Agents that start keephouse themselves (stdio) each have their
  own count; to share one limit, connect all agents to `keephouse serve` by URL.
- Files for `delegate` must be absolute paths. Patterns in `blocked_paths` with `[ ]` or `{ }` work for the guard but
  not for `keephouse run` on macOS, which refuses them: write one pattern per folder.
- Tested on macOS with llama.cpp. On Linux `keephouse run`, the guard, `doctor` and `lock` were tested as root in a
  container (Debian 12, bubblewrap 0.8.0); as an ordinary user bubblewrap needs unprivileged user namespaces, which
  Ubuntu 24.04 blocks by default (see above), and that path has not been tested. On Windows only the guard and Codex profiles remain; the guard has not been tested with
  Windows paths.

## Development

```sh
npm test    # compiles and runs the tests
KEEPHOUSE_TEST_URL=http://127.0.0.1:8080/v1 KEEPHOUSE_TEST_MODEL=<model> npm test   # also against a real model
```

## License

Apache-2.0
