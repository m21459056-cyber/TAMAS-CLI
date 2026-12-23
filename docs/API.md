# TAMAS internal HTTP API

The GUI and Flow editors are clients of this API. It is a documented, stable-enough integration
surface for editors, scripts and other UIs; TAMAS treats it as internal (the wire format may gain
fields in minor releases).

## Server

```bash
tamas serve --port 4780            # API only
tamas gui                          # API + GUI, opens the browser
tamas flow                         # API + Flow, opens the browser
```

- Binds `127.0.0.1` by default. Requests whose `Host` header is not localhost/loopback are rejected
  with `403` (DNS-rebinding protection).
- Every `/api/*` call needs the random token printed at startup, sent either as
  `x-tamas-token: <token>` or `?token=<token>` (SSE/EventSource cannot set headers).
- Requests are JSON (`content-type: application/json`); responses are JSON unless noted.
- The server has no CORS headers: browser pages from other origins cannot call it.

```bash
TOKEN=…   # printed by `tamas serve`
curl -s -H "x-tamas-token: $TOKEN" http://127.0.0.1:4780/api/status
```

Errors use `{ "error": "message" }` with `400` (bad input), `401` (token), `403` (host), `404`
(missing resource) or `409` (a run is already active / permission conflict).

## Status, config and capabilities

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/status` | version, workspace, provider, model, agent, permission mode, context, usage, tool/skill counts, MCP state, session count, recent runs |
| GET | `/api/config` | effective configuration (credential header values masked) |
| POST | `/api/config` | `{path, value}` — persist a global setting (`value` is JSON) |
| GET | `/api/agents` | agent definitions (name, label, description, tools) |
| POST | `/api/agents/active` | `{name}` — switch agent |
| GET | `/api/providers` | configured providers, key presence, presets and supported types |
| POST | `/api/providers` | `{preset}` or `{id, type, baseUrl?, apiKeyEnv?, defaultModel?}` — add a provider |
| POST | `/api/providers/key` | `{id, key}` — store a key in the secrets file (never echoed) |
| POST | `/api/providers/test` | `{id}` — connectivity check (returns models) |
| DELETE | `/api/providers/:id` | remove a non-active provider and its stored key |
| POST | `/api/providers/active` | `{id}` — check reachability, switch provider and pick its model |
| GET | `/api/models?provider=<id>` | models reported by a provider |
| POST | `/api/models/active` | `{model}` — switch model |
| GET | `/api/tools` | every registered tool (built-in, custom, MCP) |
| GET | `/api/skills` | loaded skills |
| GET | `/api/mcp` | MCP server status |
| POST | `/api/mcp/reload` | reconnect MCP servers |
| GET | `/api/permissions` | mode, session grants, trusted commands/tools |
| POST | `/api/permissions/mode` | `{mode: "ask"\|"restricted"\|"trusted"}` |
| POST | `/api/permissions/reset` | clear session grants |
| GET | `/api/usage` | token counters, context, optional cost |
| GET | `/api/doctor?offline=1` | diagnostic checks (structured + text) |

Provider/model/agent/permission changes made through the API are session overrides. Use
`POST /api/config` to persist them.

## Chat

```
POST /api/chat   { "message": "…", "agent": "coding"? }
→ 200 { "runId": "run_ab12cd34", "sessionId": "20261103-…" }
```

The turn starts immediately. Subscribe with SSE:

```
GET /api/runs/<runId>/events?token=<token>
```

Events are JSON objects with `runId`, `seq` and `at`:

| `type` | Fields |
|---|---|
| `start` | `kind`, `sessionId`, `agent` |
| `text` / `thinking` | `delta` |
| `tool_start` | `name`, `label`, `kind`, `agent` |
| `tool_end` | `name`, `ok`, `summary`, `denied?` |
| `notice` | `level`, `message` |
| `approval` | `id`, `canRemember`, `request {tool, kind, title, target, preview, warning, protected}` |
| `approval_resolved` | `id`, `choice` |
| `result` | `ok`, `text`, `provider`, `model`, `agent`, `steps`, `toolCalls`, `stopped`, `usage {requests, inputTokens, outputTokens, tokensReported, costUsd?}`, `error?` |
| `error` | `message` |
| `abort_requested` | — |
| `end` | `status` (`done`/`error`/`cancelled`) — the server then closes the stream |

Completed runs keep their events, so a late SSE subscriber gets a replay followed by `end`.

### Approvals

While a run waits for permission:

```
POST /api/runs/<runId>/approvals/<approvalId>
{ "choice": "yes" | "always" | "no", "feedback": "use the other file" }
```

`always` is only accepted when the event had `canRemember: true`; it lasts for the session. Denials
with `feedback` are passed to the model. Requests time out after five minutes and are denied.

### Control

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/runs` | recent chat and flow runs (id, kind, status, times, workflow, error) |
| GET | `/api/runs/:id` | status + last 200 events (for polling) |
| POST | `/api/runs/:id/abort` | request cancellation |

## Sessions, memory, files

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/sessions` | sessions for this workspace + current id |
| GET | `/api/sessions/:id` | full session (messages) |
| POST | `/api/sessions/new` | start a new session |
| POST | `/api/sessions/:id/load` | switch to a stored session |
| POST | `/api/sessions/:id/rename` | `{title}` |
| DELETE | `/api/sessions/:id` | delete a session |
| GET | `/api/memory` | notes (`scope` user/project) |
| POST | `/api/memory` | `{note, scope?}` |
| POST | `/api/memory/delete` | `{index}` (1-based, as listed) |
| GET | `/api/fs/tree?path=.&depth=2` | directory listing (workspace-relative) |
| GET | `/api/fs/file?path=…` | text file content (≤2 MB, binary refused) |
| POST | `/api/fs/file` | `{path, content}` — write inside the workspace |

File access goes through TAMAS's path resolver: paths outside the workspace (and `extraAllowedPaths`
boundaries) are rejected.

## Workflows (TAMAS Flow)

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/workflows` | summaries |
| POST | `/api/workflows` | `{name?}` → new workflow (trigger → end) |
| GET | `/api/workflows/:id` | `{workflow, issues}` |
| PUT | `/api/workflows/:id` | `{workflow}` → validate and save |
| DELETE | `/api/workflows/:id` | remove |
| POST | `/api/workflows/:id/run` | `{input?}` → `{runId}` |
| GET | `/api/workflows/:id/runs` | execution history |
| GET | `/api/flow/runs` | recent runs (optional `?workflowId=`) |
| GET | `/api/flow/runs/:id` | one run with node states and logs |
| GET | `/api/flow/meta` | node types, agents, tools, MCP servers, workflows, blank template |
| POST | `/api/flow/import` | `{workflow}` (import from a file) |
| GET | `/api/flow/export/:id` | `{workflow}` (export) |
| GET | `/api/flow/schedules` | schedule triggers and cron validity |

Flow runs use the same `/api/runs/:id/events` stream, emitting `run_start`, `node_start`,
`node_end`, `log`, agent/tool events, `result` and `run_end` in addition to the final `end`.

A run is valid without a configured model if it contains no agent nodes; agent nodes fail with a
clear "no model selected" error instead of guessing.

### Webhook trigger

```
POST /hooks/<workflowId>/<webhookToken>     (no API token; the per-workflow secret authenticates)
Body: any JSON → becomes the trigger input ($input / $json)
→ 202 { "accepted": true, "runId": "run_…" }
```

Enable it in the Flow inspector (Triggers → Webhook). Invalid ids/tokens return `401`/`404`.

## Bundled apps

| Path | App |
|---|---|
| `/gui/` | Tier 2 GUI |
| `/flow/` | Tier 3 workflow editor |
| `/shared/…` | shared CSS |

The HTML carries no token; the launcher URL includes `?token=…`, and the app keeps it in
`sessionStorage` for subsequent requests.
