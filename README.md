# TAMAS

```
  ████████╗ █████╗ ███╗   ███╗ █████╗ ███████╗
  ╚══██╔══╝██╔══██╗████╗ ████║██╔══██╗██╔════╝
     ██║   ███████║██╔████╔██║███████║███████╗
     ██║   ██╔══██║██║╚██╔╝██║██╔══██║╚════██║
     ██║   ██║  ██║██║ ╚═╝ ██║██║  ██║███████║
     ╚═╝   ╚═╝  ╚═╝╚═╝     ╚═╝╚═╝  ╚═╝╚══════╝
  Your AI. Your Tools. Your Control.
```

One local-first AI agent platform with **three interfaces**: a terminal agent, a graphical desktop
workspace, and a visual workflow automation editor. All three run on the same TAMAS Core — the same
agent engine, providers, tools, permissions, memory and configuration.

TAMAS connects to local models (Ollama, LM Studio, llama.cpp, vLLM, any OpenAI-compatible server) or
hosted APIs (OpenAI, Anthropic, Gemini, DeepSeek, OpenRouter, Groq, Mistral, Kimi, …), and lets
specialist agents work on your project with **real tools**: read, create, edit and delete files,
search code, run commands and tests, fetch web pages, and call MCP servers. Every risky action goes
through a permission system you control.

- Node.js 22+, TypeScript, modular monolith. Windows, Linux and macOS.
- **Tier 1 — Terminal:** `tamas` (chat, tools, permissions, sessions, usage, checkpoints, automation).
- **Tier 2 — GUI:** `tamas gui` (project explorer, chat, approvals, providers, models, sessions, memory).
- **Tier 3 — Flow:** `tamas flow` (drag-and-drop workflow editor with agent/tool/HTTP/script nodes, conditions, loops, schedules, webhooks and run history).
- Switch between local and hosted models at any time with `/provider` and `/model`; no restart.
- Five agents: **General Assistant**, **Coding**, **Debugging**, **Planning** (read-only), **Research** (web, with sources). Agents delegate to each other.
- Skills (Markdown instructions, global or per project), MCP servers (stdio and HTTP), and **custom shell tools** defined in your config.
- **Transparent accounting**: every completed request is counted, provider-reported tokens are shown per turn and per model (`/usage`), and cost is computed only when you configure prices.
- **Reviewable changes**: `/diff`, `/undo` and `/rewind` work off a checkpoint journal, not agent memory.
- **Scriptable**: `-p --json` returns one stable result object; `--output-format stream-json` emits NDJSON; `-p -` reads the prompt from stdin.
- Sessions persist; long conversations are compacted automatically; relevant files are retrieved for each request.

Architecture: [`docs/PLATFORM.md`](docs/PLATFORM.md) · API: [`docs/API.md`](docs/API.md) ·
Flow reference: [`docs/FLOW.md`](docs/FLOW.md) · Audit and limits: [`docs/AUDIT.md`](docs/AUDIT.md).

## Install

Requires **Node.js 22 or newer** (`node -v`).

**From a packed tarball or the registry (global):**

```bash
npm install -g tamas-cli          # once published to the npm registry
# or, from a tarball built with `npm pack`:
npm install -g ./tamas-cli-2.0.0.tgz
tamas --version
```

**From source:**

```bash
git clone <this repo> tamas-cli && cd tamas-cli
npm install
npm run build
npm install -g .                  # or: npm link
tamas --version
```

Without installing globally you can also use the launch scripts, which build on first run:
`scripts/tamas.sh` (Linux/macOS), `scripts\tamas.cmd` (Windows cmd), `scripts\tamas.ps1` (PowerShell).

## Quick start

```bash
tamas                      # terminal agent in the current directory (first run: guided setup)
tamas .                    # same, explicit
tamas ~/code/app           # work in another directory
tamas --model qwen3:4b     # choose a model for this run
tamas init                 # create .tamas/config.json and TAMAS.md for this project
tamas doctor               # check config, credentials, provider, workspace
tamas config               # guided setup (or: show | get | set | unset | path | reset | key <provider>)
tamas --help
tamas -p "explain src/index.ts" --permission-mode restricted    # one-shot, non-interactive
tamas -c                   # continue the last session for this directory

tamas gui                  # graphical workspace (local web app, opens your browser)
tamas flow                 # visual workflow editor and runner
tamas serve                # the same local API server without opening a browser
tamas completion bash      # shell completion (bash | zsh | fish | powershell)
```

**With Ollama (recommended local setup):**

```bash
ollama pull qwen3:4b       # any model that supports tool calling works best
tamas --model qwen3:4b
```

Then just talk to it:

```
tamas › add input validation to src/api/users.ts and run the tests
```

You will see streamed Markdown answers, each tool call (`✎ edit_file src/api/users.ts`), a one-line
usage footer after the turn, and a permission prompt before anything is changed:

```
  ┌ Permission required — Edit file
  │ src/api/users.ts
  │ - if (!name) return;
  │ + if (!name?.trim()) throw new ValidationError('name');
  └ [y] allow once   [a] always this session   [N] deny   or type a reason
```

Typing a reason instead of `y/n` denies the action and tells the model why, so it can adapt.

## Three interfaces, one core

| Tier | Launch | What it is |
|---|---|---|
| **TAMAS Terminal** | `tamas` | the full agent experience in your terminal |
| **TAMAS GUI** | `tamas gui` | a graphical workspace served locally, opened in your browser |
| **TAMAS Flow** | `tamas flow` | a visual, node-based workflow automation environment |

All three share `TamasCore` (`src/core/core.ts`): configuration, providers, agent engine, tool
registry, permissions, sessions, memory, usage and checkpoints. The GUI and Flow are clients of a
documented local HTTP/SSE API; they contain no agent logic of their own. See
[`docs/PLATFORM.md`](docs/PLATFORM.md) for the architecture and [`docs/API.md`](docs/API.md) for the
API reference.

### TAMAS GUI

```bash
tamas gui                  # http://127.0.0.1:4780/gui/?token=…  (opens automatically)
tamas gui --port 4790 --no-open
```

- project explorer with lazy directories and a text editor (open/save inside the workspace);
- streaming chat with Markdown, live tool cards, notices and a real permission modal
  (allow once / always this session / deny with a reason);
- provider, model, agent and permission-mode selectors; session list (create/load/delete), memory
  notes, usage and context panel, tool list, session inspector and a diagnostics dialog;
- a **Flow ↗** link; both apps are served by the same server and share one session.

The GUI is a local-first web application (`web/gui/`) rather than an Electron/Tauri bundle: it needs
no extra runtime, works offline, and a native shell can wrap the same API later. It is fully
functional, not a mockup. See [`docs/PLATFORM.md`](docs/PLATFORM.md#tier-2--tamas-gui) for what is and
is not implemented.

### TAMAS Flow

```bash
tamas flow                 # http://127.0.0.1:4780/flow/?token=…
```

Drag nodes onto the canvas, connect output dots to nodes, edit them in the inspector, then **Run**.

- **Nodes**: trigger, AI agent, tool (built-in/custom), MCP tool, HTTP request, script, condition, set
  values, merge, sub-workflow, loop, wait, end.
- **Control flow**: true/false branches, parallel fan-out with a concurrency limit, merge/fan-in,
  loops over arrays via sub-workflows, reusable sub-workflows, per-node retries, timeouts and error
  ports (`onError: continue`).
- **Data passing**: `{{ $json.field }}`, `{{ $vars.x }}`, `{{ $nodes.agent.json.text }}` with a safe
  expression language (no `eval`), documented in [`docs/FLOW.md`](docs/FLOW.md).
- **Triggers**: manual, five-field cron schedules, and per-workflow webhook URLs with secret tokens.
- **History**: every run is persisted with node states, outputs and logs; live run log over SSE.
- **Permissions**: tool/HTTP/script nodes go through the same policy and approval system as the
  terminal; scheduled/webhook runs deny anything that would need an interactive approval unless the
  workflow or config trusts it.

Flow workflows are plain JSON and can be imported/exported from the editor. The full node reference
and limits are in [`docs/FLOW.md`](docs/FLOW.md).

## Automation and CI

One-shot mode is designed to be scripted, not scraped.

```bash
tamas -p "fix the failing test" --json --permission-mode restricted
```

```json
{"type":"result","ok":true,"exitCode":0,"text":"…","sessionId":"20261103-…","provider":"ollama",
 "model":"qwen3:4b","agent":"coding","workspace":"…","steps":4,"stopped":"done","toolCalls":3,
 "tools":[{"name":"read_file","ok":true,"summary":"42 lines"}],
 "usage":{"requests":5,"inputTokens":8123,"outputTokens":642,"tokensReported":true},
 "durationMs":9231}
```

| Flag | Meaning |
|---|---|
| `-p, --prompt [text]` | run one prompt and exit. Omit the value or use `-` to read the prompt from stdin |
| `--output-format text\|json\|stream-json` | human output (default), one result object, or NDJSON events |
| `--json` | shorthand for `--output-format json` |
| `--max-steps <n>` | hard cap on agent steps for this run (overrides agent/config limits) |
| `--allowed-tools a,b` | exact allow-list; every other tool is hidden from the model |
| `--disallowed-tools c` | hide specific tools |
| `--permission-mode ask\|restricted\|trusted` | how much runs without asking (non-interactive runs cannot answer prompts) |
| `-c`, `-r <id>` | continue the latest session, or resume a specific one |

Exit codes: `0` success, `1` the turn failed/interrupted, `2` the provider was unreachable. In
`json`/`stream-json` mode stdout carries only the machine payload; diagnostics go to stderr.

```bash
echo "review this diff for security issues" | tamas -p - --json
tamas -p "run the tests and fix failures" --allowed-tools read_file,edit_file,run_command,search_files
```

`stream-json` emits `{"type":"text",…}`, `{"type":"thinking",…}`, `{"type":"tool_start",…}`,
`{"type":"tool_end",…}`, `{"type":"notice",…}` and a final `{"type":"result",…}` — one JSON object per line.

## Providers and models

| Type | Examples | Notes |
|---|---|---|
| `ollama` | local Ollama | streaming, native tool calling, `num_ctx` is set from `context.maxTokens` |
| `openai-compatible` | LM Studio, llama.cpp, vLLM, OpenAI, DeepSeek, OpenRouter, Groq, gateways | `/chat/completions` streaming + tool calls |
| `anthropic` | Anthropic API, Anthropic-compatible gateways | `authStyle: "bearer"` for gateways that need it |
| `gemini` | Google Gemini API | function calling incl. `thoughtSignature` handling |

`/provider presets` lists known endpoints (local and hosted) with the environment variable each one
reads. Add one in a single command — no JSON editing and no key stored in config:

```
/provider presets
/provider add groq             # uses https://api.groq.com/openai/v1 + GROQ_API_KEY
/provider key groq             # hidden prompt; stored in the secrets file
/provider groq                 # switch (checks the connection first)
/models                        # list models from the active provider
/model qwen3:8b                # switch model now (add --save to make it the default)
```

Defaults ship for `ollama`, `local` (LM Studio port), `openai`, `anthropic` and `gemini`. Any
OpenAI-compatible endpoint can be added manually:

```
/provider add mygw openai-compatible https://llm.example.com/v1
```

Models without native tool calling (e.g. some small local models) are detected automatically and TAMAS switches to a prompted `<tool_call>` protocol for them.

### API keys

Resolution order: environment variable (`apiKeyEnv` of the provider, `TAMAS_<ID>_API_KEY`, then `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` / `GOOGLE_API_KEY`) → secrets file. The secrets file (`secrets.json` in the config directory) is written with mode `0600` and is never part of the project; config files never contain keys, `tamas config show` masks credentials, and keys are stripped from the environment of commands the agent runs and from logs. On Windows the file lives under your user profile (`%APPDATA%\tamas`) and relies on its default per-user ACL.

**Free software is not free inference.** Local models are free because they run on your hardware.
Hosted APIs cost money and have their own terms, quotas and rate limits; TAMAS helps you use your own
account and key, and never bypasses provider billing or authentication.

## Transparent usage and cost

Every completed model request is counted. Token counts are exactly what the provider reported (or
`tokensReported: false` when a local server does not report them — TAMAS does not invent numbers).

```
/usage              # requests, input/output tokens, context budget, per-model breakdown
/usage --json       # the same, machine readable
```

After each turn a dim footer shows the delta, e.g. `⤷ 8.1k in · 642 out · ~21k ctx`. Counters are
stored in the session, so `tamas -c` and `/session load` keep them.

Cost is optional and explicit. Add USD prices per 1M tokens; keys may be `provider/model`, `model` or
`*`:

```bash
tamas config set pricing.openai/gpt-4.1 '{"input":2.0,"output":8.0}'
tamas config set pricing.deepseek-chat '{"input":0.28,"output":0.42}'
```

With no price configured, `/usage` shows tokens and lists unpriced models instead of guessing.
Disable the footer with `tamas config set ui.showUsage false`.

## Reviewing and reverting changes

TAMAS journals every file it writes, edits or deletes (a content-addressed copy of the previous
state lives under the data directory, never inside your project).

```
/diff                # unified diff of every file changed in this run
/diff --stat         # just the file list with +added/-removed counts
/undo                # revert the most recent change
/rewind              # revert all changes of the last turn
/rewind 3            # revert the last three turns
/rewind all          # revert everything from this run
```

The journal is per run, so `/diff` after a restart shows nothing until the agent changes files again.
`/export [md|json] [path]` writes the conversation (Markdown with collapsible tool output, or the raw
session JSON) to `.tamas/exports/` by default.

## Commands

**CLI:**

| Command | Purpose |
|---|---|
| `tamas [path]` | terminal agent (Tier 1) |
| `tamas gui` | GUI + local API server (Tier 2), opens the browser |
| `tamas flow` | Flow editor + runner (Tier 3), opens the browser |
| `tamas serve` | local API server for GUI and Flow, no browser |
| `tamas init [path]` | create `.tamas/config.json` and `TAMAS.md` |
| `tamas doctor [--json] [--offline]` | diagnostics |
| `tamas config …` | show/get/set/unset/path/reset/key/setup |
| `tamas completion <shell>` | shell completion script |
| `tamas -p …` | one-shot run (`--json`, `--output-format stream-json`) |

**In the terminal session:**

`/help /status /usage /doctor /config /exit` · `/model /models /provider` · `/agent /agents` · `/plan /execute /diff /undo /rewind /compact` · `/tools /skills /mcp /init /remember /memory /forget` · `/permissions` · `/session /history /export /clear`

Anything not starting with `/` is a natural-language request for the active agent. Mention files with `@path/to/file`. End a line with `\` for multi-line input. Tab completes commands. Ctrl+C interrupts the agent (or cancels a permission prompt); press it twice at an idle prompt to quit.

`/plan <task>` runs the read-only Planning Agent and stores the plan; `/execute` hands it to the Coding Agent. `/doctor` runs the same diagnostics as `tamas doctor`.

## Agents

| Agent | Tools | Purpose |
|---|---|---|
| `general` | all (+ `delegate`) | questions, mixed tasks; delegates when useful |
| `coding` | files, commands, web, MCP | implement and modify code, run builds/tests |
| `debugging` | read, edit, commands, web | reproduce → root-cause → minimal verified fix |
| `planning` | read-only, web | step-by-step implementation plans |
| `research` | read, `web_search`, `web_fetch` | sourced research; distinguishes retrieved facts from assumptions |

Override model/provider/step limits per agent under `agents` in the config (e.g. a cheaper cloud model for research).

## Custom tools

Extend the tool set with your own commands, defined in config:

```json
{
  "tools": {
    "custom": {
      "changed_files": {
        "description": "List files changed relative to HEAD",
        "command": "git status --porcelain"
      },
      "find_todo": {
        "description": "Find TODO/FIXME comments mentioning a term",
        "command": "grep -rn --exclude-dir=node_modules -i ${term} .",
        "args": { "term": { "type": "string", "required": true } }
      }
    }
  }
}
```

`${arg}` placeholders are shell-quoted before substitution, the command safety policy applies, and
every call goes through the permission system (or `--allowed-tools` in headless runs). Use
`/tools reload` after editing the config. Full reference: [`docs/CUSTOM-TOOLS.md`](docs/CUSTOM-TOOLS.md).

## Security model

TAMAS enforces policy in code, independent of what a model says.

- **Workspace boundary.** All file tools resolve paths (including symlinks and not-yet-existing files) and refuse anything outside the project; `permissions.extraAllowedPaths` opens specific extra directories.
- **Permission modes** (`/permissions`, `permissions.mode`):
  - `ask` – every write, command, network call and MCP call asks. Reads inside the project are free.
  - `restricted` – project edits and *read-only* commands (`git status`, `ls`, `node --version`, …) run automatically; everything else asks.
  - `trusted` – like `restricted`, plus operations *you* list: `permissions.trustedCommands` (prefix match, simple commands only) and `permissions.trustedTools` (tool or `mcp__server` names).
- **Always asks, in every mode:** deleting files, and reading or modifying *protected files* (`.env*`, private keys, `.git/**`, `.ssh/**`, tokens, plus your `protectedPatterns`). Deletions keep a backup so `/undo` can restore single files.
- **Blocked outright:** recursive deletes of `/`, `~` or wildcards, `mkfs`/raw disk writes, fork bombs, `sudo`, piping downloads into a shell, power commands.
- **Commands** run non-interactively (no stdin), time out, are killed as a process tree on Ctrl+C, and never receive API keys from your environment. Compound commands (`&&`, pipes, `$()`) are never auto-approved or remembered.
- **Untrusted projects.** A project's `.tamas/config.json` cannot add providers, MCP servers, custom tools, search settings or permissions until you explicitly trust that exact file (re-asked whenever it changes). Skills only add instructions; nothing is executed from them.
- **Web content is data.** Fetched pages are marked untrusted in the prompt, private/loopback addresses are refused by default (`web.allowPrivateHosts`), and redirects are re-checked.
- **Local server (GUI/Flow).** `tamas gui`/`serve` bind `127.0.0.1`, reject non-loopback `Host` headers, and protect every API call with a random per-process token printed at startup. Webhook triggers require a per-workflow secret. GUI approvals are genuine permission decisions; nothing is auto-approved by the GUI.

This is a policy layer, not an OS sandbox: an approved command runs with your user's privileges. Review what you approve, and prefer `ask` mode for unfamiliar repositories. For hostile code, run TAMAS in a container or VM.

## Skills

A skill is a Markdown file with optional frontmatter:

```markdown
---
name: release-notes
description: Draft release notes from the git log since the last tag
---
1. Run `git describe --tags --abbrev=0` ...
```

Locations (later overrides earlier): built-in → global `~/.config/tamas/skills/` → project `.tamas/skills/` (either `name.md` or `name/SKILL.md`). Skill names and descriptions are advertised to the agents, which load full instructions with `use_skill` when relevant (automatic discovery). Invoke explicitly with `/release-notes [task]` or `/skills run release-notes`. `/skills new <name>` scaffolds one. Built-ins: `code-review`, `write-tests`, `commit-message`, `explain-codebase`.

## MCP

```bash
tamas config set mcp.servers.filesystem '{"command":"npx","args":["-y","@modelcontextprotocol/server-filesystem","."]}'
```

HTTP servers use `{"url": "https://…/mcp", "headers": {...}}`. Tools appear as `mcp__<server>__<tool>`, follow the permission mode (they ask by default; trust a whole server with `trustedTools: ["mcp__<server>"]`), and connection failures are reported per server by `/mcp` without affecting the rest. `/mcp reload` reconnects, `tamas doctor` lists configured servers.

## Web research

Configure a search provider (`tamas config` → search, or `search.provider`): `tavily` (`TAVILY_API_KEY`), `brave` (`BRAVE_API_KEY`), `searxng` (`search.baseUrl`), or `duckduckgo` (keyless, best-effort HTML parsing). With none configured, `web_search` says so honestly and agents are told not to invent results; `web_fetch` can still read specific URLs. The Research Agent cites sources `[n]` with a Sources list.

## Context, sessions and memory

- Sessions are saved automatically under the data directory (`/session list|load|new|rename|delete|info`, `tamas -c`, `tamas -r <id>`). Usage counters travel with the session.
- `context.maxTokens` is the budget; at `compactThreshold` old tool output is pruned, then older turns are summarised by the model (`/compact` forces it).
- Per request, `@file` mentions and the top keyword-relevant files are attached as excerpts (`context.autoRetrieve`, `retrieveTopK`).
- `TAMAS.md` / `AGENTS.md` in the project, and `~/.config/tamas/TAMAS.md` globally, are added to every system prompt. `/remember [project] <note>` stores persistent preferences.

## Configuration

| File | Purpose |
|---|---|
| `~/.config/tamas/config.json` (`%APPDATA%\tamas`) | global settings, provider presets you added, custom tools, prices |
| `<project>/.tamas/config.json` | project overrides (sensitive keys need trust) |
| `~/.config/tamas/secrets.json` | API keys (mode 0600) |
| data dir `sessions/`, `backups/` | sessions, checkpoint backups |
| state dir `tamas.log` | structured JSON logs (secrets redacted); `--debug` / `TAMAS_LOG_LEVEL=debug` |

Environment: `TAMAS_PROVIDER`, `TAMAS_MODEL`, `TAMAS_AGENT`, `TAMAS_PERMISSION_MODE`, `TAMAS_CONFIG_DIR`, `TAMAS_DATA_DIR`, `TAMAS_STATE_DIR`, `TAMAS_LOG_LEVEL`. Precedence: defaults < global < project < environment < command-line flags. See [`tamas.config.example.json`](tamas.config.example.json).

## Diagnostics

```bash
tamas doctor            # human-readable checks with hints
tamas doctor --json     # structured checks (same shape as /doctor)
tamas doctor --offline  # skip provider reachability
```

Checks cover: Node.js version, configuration files, active selection, workspace writability, secrets
file permissions, API key presence, provider connectivity and model availability, web search, MCP
servers, custom tools and git. Failures exit non-zero; warnings do not.

## Troubleshooting

- *`ollama not reachable`* – start Ollama (`ollama serve`) or `/provider <other>`.
- *`Model … is not installed`* – `ollama pull <model>`.
- *Tools never called by a small model* – use a tool-capable model (e.g. `qwen3`, `llama3.1`+), or rely on the automatic prompted-tool fallback.
- *`401`/`403`* – set the key with `/provider key <id>` or the provider's environment variable.
- *A command is denied in `-p` mode* – non-interactive runs cannot ask; pass `--permission-mode restricted` (project edits + read-only commands) or `trusted` with `trustedCommands`.
- *Custom tool missing* – `/tools reload`, then `tamas doctor` to see validation errors.
- *`tamas gui` shows an empty page or 401* – use the URL printed by the launcher (it carries the
  token); the token is per process and changes when the server restarts.
- *Port already in use* – `tamas gui --port 4790` (or `tamas flow --port 4791`).
- *A Flow run is denied on a scheduled/webhook trigger* – unattended runs cannot answer permission
  prompts; set `settings.permissionMode` on the workflow or trust the operation in config.
- Logs: `tamas config path` shows locations; the log is in the state directory.

## Development

```bash
npm install
npm run build        # tsc → dist/, then web/ → dist/web/ (GUI + Flow assets)
npm run typecheck    # src + tests
npm test             # build, then vitest (core, flows, server, protocols, CLI)
```

The test-suite uses local mock servers that speak the OpenAI, Ollama, Anthropic and Gemini wire protocols, a real stdio MCP server, real temp-directory file operations, the built `tamas` binary, a real HTTP server on an ephemeral port (GUI/Flow API), and a real workflow engine execution including a webhook trigger. Some tests spawn child processes, so run them in a normal terminal/CI environment (not inside a restrictive sandbox). **Connectivity to the real hosted APIs (and to a running Ollama) depends on your credentials and installation and is not exercised by the automated tests.**

Layout: `src/core` (shared TamasCore), `src/providers` (adapters, registry, presets), `src/agents` (definitions, loop, delegation), `src/tools` (fs, exec, web, meta, custom, checkpoints), `src/security` (paths, commands, permissions), `src/context` (sessions, compaction, retrieval, preferences, usage), `src/flow` (schema, store, expression language, engine, cron), `src/server` (HTTP/SSE API, run registry), `src/skills`, `src/mcp`, `src/search`, `src/commands` (parser, handlers, setup, doctor, completion), `src/ui` (logo, Markdown, syntax highlighting, input, JSON output), `src/util` (diff, fs, errors, logging), and `web/` (the GUI and Flow applications copied to `dist/web` on build).

## License

MIT
