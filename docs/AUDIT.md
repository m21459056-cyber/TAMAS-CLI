# TAMAS CLI — capability audit and design rationale

This document records the audit that drove the current feature set. It is deliberately concrete:
what other AI coding CLIs do well, where their architecture or business model gets in the way of
developers, and which of those gaps TAMAS closes — and which it does not attempt to close.

The comparison is based on public documentation and observable behaviour of the tools named below at
the time of writing. Products change quickly; treat claims about third-party tools as a snapshot, not
as a permanent verdict.

## 1. The tools studied

| Tool | Execution model | Extension surface | Notable strengths |
|---|---|---|---|
| Claude Code | terminal agent, tool loop | MCP, hooks, skills/commands, sub-agents | polished permissions UX, checkpoints, hooks, sub-agents, plan mode |
| OpenAI Codex CLI | terminal agent (`exec` + TUI) | MCP, AGENTS.md, sandboxed exec | sandboxed command execution, JSON/exec output, approval modes |
| Qwen Code | terminal agent (Gemini-CLI lineage) | MCP, GEMINI/QWEN markdown context | generous hosted model access, local model support via OpenAI-compatible APIs |
| Gemini CLI | terminal agent | MCP, extensions, GEMINI.md | free tier, large context, Google ecosystem |
| Kimi CLI | terminal agent | MCP, skills | long-context models, tool-calling flow |
| DeepSeek Harness | terminal + web agent runtime | skills, MCP, sub-agents, goals | provider-neutral runtime, plugin/skill system, workflow orchestration |

The common shape is the same: a model, a tool loop (read/edit/search/run), a permission layer, a
context strategy, hooks/extensions, and a way to persist sessions. The differences that matter to
users are mostly about **access** (which models you may use), **transparency** (what you can see and
script), and **extensibility** (what you are allowed to add).

## 2. Recurring limitations and artificial restrictions

These are the patterns TAMAS targets. Not every tool has every limitation; most exhibit several.

1. **Provider coupling.** Several CLIs are optimised for one vendor's models. Using a local model or
   a different vendor ranges from first-class to barely supported. The best "free" path is often a
   hosted free tier, which means quotas, account requirements and data leaving the machine.
2. **Opaque resource use.** Token and cost reporting is inconsistent between tools. Some show a
   context meter, few show per-request token counts, and almost none expose a machine-readable
   per-run usage record that can be aggregated in CI.
3. **Subscription/account gates around the CLI itself.** Some tools require signing in with a paid
   account even when you intend to point them at your own model endpoint.
4. **Limited headless integration.** One-shot modes exist, but stable structured output (JSON /
   streaming NDJSON), stdin prompts, tool allow-lists and explicit step budgets are not uniformly
   available — which keeps agents out of scripts, editors and CI.
5. **Closed extension systems.** Hooks, custom slash commands, custom tools and plugins are often
   vendor-specific or unavailable outside a hosted product. MCP covers remote tools but not "run my
   project's script as a tool" with a clean permission story.
6. **Weak change review.** "Undo" is frequently all-or-nothing or session-scoped inside the agent's
   memory, with no durable diff of what the agent actually changed and no way to revert a whole turn.
7. **Vendor-hosted context and memory.** Project memory, session history and checkpoints are
   sometimes stored server-side, with retention you cannot inspect or move.
8. **Imposed limits.** Step caps, message caps or feature gates that exist for commercial reasons
   rather than technical ones.
9. **Policy by prompt.** Some safety guidance lives only in the system prompt. A policy that lives in
   code (and can be tested) is stronger than a polite request to the model.

## 3. What TAMAS does differently

TAMAS is an independent implementation (Node.js/TypeScript) built around five commitments:

- **Provider neutrality.** Four wire protocols are implemented directly (OpenAI-compatible,
  Anthropic, Gemini, Ollama), plus a preset catalogue of 20+ endpoints. Anything OpenAI-compatible —
  LM Studio, llama.cpp, vLLM, OpenRouter, Groq, DeepSeek, Mistral, Kimi, … — works by pointing at a
  URL. Local models need no account and no key.
- **No imposed limits.** Step limits exist as *defaults you can raise or override* (`maxSteps`,
  `--max-steps`, per-agent config). There is no request counter, no seat, no usage cap enforced by
  TAMAS. If you use a paid API, the provider's limits apply — TAMAS never tries to bypass them.
- **Transparent accounting.** Every completed model request is counted; provider-reported token
  counts are accumulated per model and persisted in the session. `/usage` and `-p --json` expose
  them. Costs are only shown for models where *you* configured a price, so nothing is invented.
- **Open extensibility.** Skills (Markdown), MCP servers, config-defined custom shell tools and a
  documented JSON event stream. No plugin store, no approval process.
- **User-owned data.** Sessions, notes, checkpoints and backups live in local files you can read,
  copy and delete. API keys live in a `0600` secrets file (or environment variables) and are stripped
  from subprocess environments.

## 4. Gaps closed in this iteration

| Gap | Implementation |
|---|---|
| Opaque token/cost usage | `UsageTracker` records every completed request per model, persists counters in the session, prints a per-turn footer, `/usage [--json]`, and `usage` in JSON results. Optional `pricing` map converts tokens to USD; unpriced models are listed rather than guessed. |
| No change review/rewind | `FileHistory` journals every write/edit/delete with a content-addressed copy of the previous state. `/diff` shows unified diffs (`--stat` for a summary), `/undo` reverts one change, `/rewind [turns\|all]` reverts whole turns. |
| Weak automation story | `-p --json` returns one stable result object; `--output-format stream-json` emits NDJSON events as they happen; `-p -` reads the prompt from stdin; `--max-steps`, `--allowed-tools` and `--disallowed-tools` bound and constrain a run; exit codes are documented. |
| Provider onboarding friction | `/provider presets` catalogues local and hosted endpoints with their env-var names; `/provider add <preset>` configures one in a single command, without storing keys in config. |
| Closed tool extension | `tools.custom` defines shell tools with typed arguments, rendered into commands with platform-correct quoting, gated by the same safety policy and permission prompts as `run_command`. |
| Poor diagnosability | `tamas doctor [--json] [--offline]` and `/doctor` check runtime, config, workspace writability, secrets permissions, provider reachability, model presence, search, MCP, custom tools and git. |
| Conversation portability | `/export [md\|json] [path]` writes a transcript (Markdown with collapsible tool output, or the raw JSON session). |

Also added along the way: the current git branch is injected into the system prompt; custom tools are
reloaded with `/tools reload`; session usage survives `-c`/`--resume`.

## 5. What TAMAS deliberately does not do

- **It does not bundle or proxy inference.** Free local inference is free because it runs on your
  machine. Hosted APIs cost money and have their own terms, quotas and rate limits. TAMAS helps you
  use your own credentials; it does not bypass billing, authentication or provider policy.
- **It is not an OS sandbox.** The permission layer is enforced in code and is strong against a model
  that hallucinates or is manipulated, but an approved command runs with your user's privileges. For
  hard isolation, run TAMAS in a container or VM. (Codex CLI's OS-level sandbox is a genuinely
  different guarantee and is the right model for hostile input.)
- **It does not hide its limits.** When a provider omits token counts, TAMAS says so instead of
  estimating silently. When web search is unconfigured, the agent is told to say so rather than
  pretend it searched.
- **It does not phone home.** There is no telemetry, no account, no remote session store.

## 6. Security posture

Policy lives in code, independent of the model:

- workspace boundary resolved through symlinks (`realpath` of the nearest existing ancestor),
- protected patterns (`.env*`, keys, `.git/**`, `.ssh/**`, …) always prompt, even for reads,
- destructive commands blocked outright (recursive root/home deletes, `mkfs`, raw disk writes, fork
  bombs, piping downloads into a shell, privilege escalation),
- compound commands never auto-approved and never remembered,
- deletions always prompt and keep a backup,
- untrusted project configs cannot add providers, MCP servers, custom tools or relax permissions
  until the exact file content is trusted,
- fetched web content and file content are labelled as data in the prompt.

The new custom-tool surface is treated as `exec`: commands come only from trusted config, `${arg}`
placeholders are shell-quoted, the hard-block list is applied, and every invocation goes through the
permission layer (and `--allowed-tools`, when used).

## 7. From a CLI to a platform (v2)

The v2 expansion keeps the same core and adds two interfaces instead of forking behaviour:

- **TAMAS GUI** (`tamas gui`) is a local web application served over a token-protected HTTP/SSE API.
  It offers the project explorer, streaming chat with real approvals, provider/model/agent switches,
  sessions, memory, usage and diagnostics. The API is documented in [API.md](API.md); the GUI has no
  agent logic of its own.
- **TAMAS Flow** (`tamas flow`) is a node editor plus a real DAG engine: agent, tool, HTTP, script,
  condition, transform, merge, sub-workflow and loop nodes, retries, timeouts, error ports, manual,
  cron and webhook triggers, and persisted run history. It calls the same agents, tools and
  permission layer as the terminal. See [FLOW.md](FLOW.md).
- **One core**: `TamasCore` owns configuration, providers, the agent loop, tools, permissions,
  sessions, memory, usage and checkpoints. The terminal extends it; the server wraps it; each flow
  run gets an isolated instance with the server's MCP tools.

Deliberately not shipped in v2: a native desktop shell (the GUI is a local web app), arbitrary graph
cycles (repetition is Loop + Sub-workflow), per-node model overrides, collaborative editing and
durable run resumption. They are listed with the rest of the future work below.

## 8. Future work (not implemented here)

- Parallel sub-agent fan-out with serialized approval prompts.
- OS-level sandboxing options (bubblewrap/seatbelt/Windows Job Objects) for `trusted` mode.
- Image/multimodal input across providers.
- MCP resources/prompts (tools are supported; resources are not).
- Durable, resumable checkpoints that survive a process restart (the journal is per-run today).
- Optional local embeddings for retrieval (currently keyword scoring).
