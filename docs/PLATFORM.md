# TAMAS platform architecture

TAMAS is one product with three interfaces: a terminal agent (**TAMAS Terminal**), a graphical
workspace (**TAMAS GUI**) and a visual automation environment (**TAMAS Flow**). All three run on the
same local core — there is no second agent engine, no duplicated provider adapters and no separate
configuration format.

```
┌─────────────────────┐   ┌─────────────────────┐   ┌─────────────────────┐
│  TIER 1             │   │  TIER 2             │   │  TIER 3             │
│  TAMAS Terminal     │   │  TAMAS GUI          │   │  TAMAS Flow         │
│  `tamas`            │   │  `tamas gui`        │   │  `tamas flow`       │
└──────────┬──────────┘   └──────────┬──────────┘   └──────────┬──────────┘
           │ AgentUi + approval      │ HTTP/SSE (token)        │ HTTP/SSE + FlowEngine
           └───────────────┬─────────┴──────────────────────────┘
                           ▼
                 ┌───────────────────────┐
                 │      TAMAS CORE       │  src/core/core.ts
                 │  config · providers   │
                 │  agent engine · tools │
                 │  permissions · memory │
                 │  sessions · context   │
                 └───────────┬───────────┘
                             ▼
        ┌──────────────────────────────────────────────┐
        │ engine loop · wire protocols · tool registry │
        │ security policy · sessions · compaction      │
        │ skills · MCP · search · checkpoints · usage  │
        └──────────────────────────────────────────────┘
```

## One core, three faces

`TamasCore` (`src/core/core.ts`) owns everything that is product behaviour:

| Concern | Implementation |
|---|---|
| configuration (global, project, env, overrides) | `ConfigManager` |
| providers and model switching | `ProviderManager` + `src/providers/*` |
| tool registry, custom tools, MCP tools | `ToolRegistry`, `tools/custom.ts`, `McpManager` |
| agent loop, delegation, context compaction | `AgentEngine`, `compaction`, `retrieval` |
| permissions and approvals | `PermissionManager` + an interface-supplied prompt |
| sessions, memory, usage, checkpoints | `SessionStore`, `Preferences`, `UsageTracker`, `FileHistory` |
| skills and web search | `SkillRegistry`, `SearchService` |

Interfaces only supply:

1. an `AgentUi` implementation (terminal rendering, JSON events for the GUI, logs for Flow), and
2. an approval prompt (terminal line prompt, GUI modal, Flow run approval).

`App` (the terminal) **extends** `TamasCore`; the HTTP server creates one `TamasCore` and routes its
UI callbacks to the active run; every workflow run creates an isolated `TamasCore` (sessions not
persisted) and reuses the server's MCP connections. That is the whole integration contract.

## Launching

| Command | What it starts | Default URL |
|---|---|---|
| `tamas [path]` | terminal agent (Tier 1) | — |
| `tamas gui` | GUI + API server, opens the browser | `http://127.0.0.1:4780/gui/?token=…` |
| `tamas flow` | Flow editor + runner, opens the browser | `http://127.0.0.1:4780/flow/?token=…` |
| `tamas serve` | API server for both, no browser | `http://127.0.0.1:4780` |
| `tamas completion bash\|zsh\|fish\|powershell` | shell completion script | — |

`tamas gui` and `tamas flow` share one server process: one core, one session, one set of provider
settings. Both interfaces are always reachable on the same port.

### Global installation and PATH

```bash
npm install -g tamas-cli       # or: npm install -g .   /   npm link
tamas --version
```

The package exposes the `tamas` binary (`dist/cli.js`). On Windows the npm global prefix
(`%APPDATA%\npm`) must be on `PATH`; on macOS/Linux it is usually `/usr/local/bin` or
`~/.local/bin`. `scripts/tamas.cmd`, `scripts/tamas.ps1` and `scripts/tamas.sh` build and launch from
a checkout without a global install.

## Tier 1 — TAMAS Terminal

The existing terminal interface, now a thin layer over `TamasCore`: agent chat, streaming Markdown,
tool calls with permission prompts, provider/model/agent switching, sessions, `/plan` + `/execute`,
skills, MCP, web research, usage/cost, checkpoints (`/diff`, `/undo`, `/rewind`), JSON automation
(`-p --json`), doctor and shell completion. See the README for the full command list.

## Tier 2 — TAMAS GUI

`tamas gui` starts a local HTTP server (`src/server/server.ts`) that serves a self-contained web
application (`web/gui/`) and exposes the core over a token-protected JSON/SSE API
([API.md](API.md)).

Implemented in the GUI:

- project explorer with lazy directory loading, text file viewer/editor with save;
- streaming chat with Markdown, tool activity cards, live notices and an approval modal
  (allow once / always this session / deny with a reason);
- provider, model, agent and permission-mode selectors;
- session list with create/load/delete, memory notes, usage panel, tool list, session inspector and
  a diagnostics dialog;
- "Flow ↗" to the workflow editor; every action is performed through the documented API.

Not implemented: a native desktop shell (Electron/Tauri). The GUI is a local-first web application
served by TAMAS; a native wrapper can embed the same API later, and nothing in the UI is a mockup.
Also missing today: file diff viewer, git panel, drag-and-drop upload, image input, and routing the
agent's `ask_user` question to a GUI dialog (the tool reports that no interactive user is available
and the agent proceeds with a stated assumption).

## Tier 3 — TAMAS Flow

`tamas flow` serves the visual editor (`web/flow/`) and a real execution engine
(`src/flow/engine.ts`).

Implemented:

- drag-and-drop canvas with nodes, ports, edges, selection, duplication and deletion;
- 13 node types: trigger, AI agent, tool, MCP tool, HTTP, script, condition, set values, merge,
  sub-workflow, loop, wait, end;
- data passing through templates (`{{ $json.field }}`, `{{ $vars.x }}`, `{{ $nodes.id.json }}`),
  a safe expression evaluator (no `eval`), conditions with true/false ports, parallel branches with a
  concurrency limit, loops over arrays via sub-workflows, reusable sub-workflows;
- per-node retries, timeouts, error handling (`stop` or `continue` via an error port);
- manual, schedule (five-field cron) and webhook triggers;
- run history persisted as JSON (node states, outputs, logs), live run log over SSE, output inspector;
- workflow import/export, validation (duplicate ids, dangling edges, cycles, unreachable nodes);
- permission checks for tool/HTTP/script nodes through the same policy and approval system as the
  terminal, with per-workflow permission mode.

Not implemented: arbitrary cycles in the graph (use sub-workflows/loops), per-node provider/model
overrides (nodes use the session's active model), workflow versioning/undo, collaborative editing,
sub-second schedules, and durable resumption of a crashed run. See [FLOW.md](FLOW.md).

## Security model across tiers

- The API server binds `127.0.0.1` and rejects non-loopback `Host` headers (DNS-rebinding defence).
- Every `/api/*` request needs a random per-process token; static files contain no token. The token
  is printed by the launcher and carried in the URL.
- File API paths are resolved through the same workspace boundary as the agent's tools.
- GUI approvals are real approvals for the same `PermissionManager`: nothing is auto-approved by the
  GUI, and a pending run waits (with a timeout) for a decision.
- Flow runs use a fresh core and the run's own approval channel. Scheduled/webhook runs have no
  interactive approver, so operations that would ask are denied unless the project is configured as
  trusted/restricted; scripts are additionally subject to the hard-block policy.
- Webhook triggers require a per-workflow secret in the URL.
- Custom tools, MCP servers and project permissions still require trusted project config.

## Tests and build

```bash
npm run build      # tsc → dist/, then web/ → dist/web/
npm run typecheck  # src + tests
npm test           # build + vitest (core, flow, server, CLI)
```

The platform tests start a real server on an ephemeral port, drive the API with `fetch`, run a
workflow end-to-end (including a webhook), and exercise a chat turn against a mock model server.
