# TAMAS Flow

TAMAS Flow is the visual automation tier. It is a node editor served by `tamas flow` and a real
execution engine (`src/flow/engine.ts`) that calls the same agents, tools, providers and permission
system as the terminal and the GUI.

```bash
tamas flow                 # opens http://127.0.0.1:4780/flow/?token=…
tamas flow --port 4790 --no-open
```

The editor stores workflows as JSON under the TAMAS data directory
(`…/flow/workflows/<id>.json`) and every run under `…/flow/runs/<runId>.json`.

## Concepts

- **Workflow** — a DAG of nodes with variables, triggers and settings, identified by `id`.
- **Node** — one operation (`start`, `agent`, `tool`, `mcp`, `http`, `script`, `condition`, `transform`,
  `merge`, `subflow`, `loop`, `delay`, `end`).
- **Edge** — a connection from a node's output port (`out`, `true`, `false`, `error`) to a node.
- **Port** — conditions emit `true`/`false`; failures of `onError: continue` nodes emit `error` when
  an error edge exists, otherwise `out`.
- **Run** — one execution with per-node state (`pending`, `running`, `done`, `error`, `skipped`),
  outputs, logs and a final status (`success`, `error`, `cancelled`).

Execution is a DAG: fan-out runs branches in parallel up to `settings.concurrency`, fan-in waits for
every active branch. Nodes whose incoming branches were all skipped are marked `skipped`.

## Node reference

| Node | Config | Output |
|---|---|---|
| **Trigger** (`start`) | — | the run input |
| **AI Agent** (`agent`) | `agent` (general/coding/debugging/planning/research), `prompt` (templates) | `{ text, steps, toolCalls, agent }` |
| **Tool** (`tool`) | `tool` (built-in, custom or MCP name), `args` (templates) | `{ content, tool }` |
| **MCP Tool** (`mcp`) | `server`, `tool` (remote name), `args` | `{ content, tool }` (resolved to `mcp__<server>__<tool>`) |
| **HTTP** (`http`) | `url`, `method`, `headers`, `body` | `{ status, ok, headers, body }` (JSON parsed when possible) |
| **Script** (`script`) | `command`, `timeoutSeconds` | `{ code, output, timedOut }`; non-zero exit fails the node |
| **Condition** (`condition`) | `expression` (template or bare expression) | `{ value, input }` and port `true`/`false` |
| **Set Values** (`transform`) | `set` (object of templates), optional `mergeInput: false` | input object merged with rendered values |
| **Merge** (`merge`) | `strategy`: `array` (default) or `object` | array of branch inputs, or `{input0, input1, …}` |
| **Sub-workflow** (`subflow`) | `workflowId`, `input` (templates) | the child run's output |
| **Loop** (`loop`) | `items` (array or expression), `workflowId` (optional), `concurrency` | `{ items, count }` — child outputs per item |
| **Wait** (`delay`) | `ms` (max 60 s) | its input |
| **End** (`end`) | — | its input becomes the run output |

Every node also supports `retry: { attempts, delayMs }`, `timeoutSeconds`, and
`onError: stop | continue`.

### Data and templates

Any string in a node config can contain `{{ expression }}` placeholders. A string that is exactly one
placeholder keeps the value's type (arrays/objects are not stringified). The context is:

```
$input        the trigger input (run input, webhook body, loop item wrapper)
$json         the input to this node (merged predecessor outputs)
$vars         workflow variables
$nodes        { <nodeId>: { json, ok } } for every completed node
$workflow     { id, name }
$run          { id, workflowId }
```

Expressions support paths (`$json.a[0].b`), literals, arrays/objects, `! - + * / %`, comparisons,
`&& ||`, parentheses and these pure functions: `len json string number bool lower upper trim keys
values sum min max includes startsWith endsWith coalesce now timestamp round`. There is no `eval`
and no access to JavaScript or the filesystem from expressions.

Examples:

```
{{ $json.items }}
{{ $json.count > 3 ? }}        (use a Condition node instead of ternaries)
hello {{ $json.user.name }}
{{ len($nodes.agent.json.text) }}
```

### Conditions

A Condition node evaluates `expression`. A bare expression (`$json.ok && $json.count > 0`) is
evaluated directly; a template (`{{ … }}`) is rendered first. The chosen port activates; the other
branch is skipped.

### Loops and reusable nodes

Nodes cannot form cycles, so repetition is expressed with a **Loop** node over an array plus a
**Sub-workflow** that runs once per item. The child sees `{ item, index }` as its input. The same
mechanism gives reusable custom nodes: build a workflow, select it in a Sub-workflow or Loop node.
Nesting is limited to five levels and cycles between workflows are rejected.

## Triggers

- **Manual** — the Run button or `POST /api/workflows/:id/run`.
- **Schedule** — five-field cron (`minute hour day month weekday`, server local time). The scheduler
  checks every 30 seconds while `tamas flow`/`serve` runs. Examples: `0 9 * * 1-5` (weekdays 09:00),
  `*/15 * * * *` (every 15 minutes).
- **Webhook** — `POST /hooks/<workflowId>/<token>` with any JSON body; the token is generated in the
  inspector and can be rotated. The body becomes `$input`.

Scheduled and webhook runs have no interactive approver: any operation that would prompt is denied
unless the workflow uses `restricted`/`trusted` mode or the relevant command/tool is trusted in
config.

## Permissions

- **Tool** nodes run through the tool's normal permission request (MCP and custom tools included).
- **HTTP** nodes ask as a network action; `web.allowPrivateHosts` governs private addresses and
  redirects are re-checked.
- **Script** nodes ask as an exec action and are subject to the hard-block policy (recursive deletes
  of roots, `mkfs`, raw disk writes, fork bombs, piping downloads into shells, `sudo`, power
  commands).
- Each workflow can pin `settings.permissionMode`; otherwise the config mode applies.
- Live approval requests appear in the Flow run log and can be answered from the GUI/API.

## History, import and export

- The run log streams over SSE; completed runs are listed in the History tab and stored on disk with
  node states, outputs and up to 500 log lines.
- **Export** downloads the workflow JSON (`version: 1`); **Import** accepts the same document (or a
  `{ workflow }` wrapper).
- Validation before saving/running reports duplicate ids, dangling edges, cycles, port mismatches,
  unreachable nodes and a missing End node.

## Example

```json
{
  "id": "wf_hello",
  "name": "Summarise changed files",
  "version": 1,
  "variables": { "root": "src" },
  "nodes": [
    { "id": "start", "type": "start", "name": "Start", "position": { "x": 80, "y": 200 }, "config": {} },
    { "id": "files", "type": "tool", "name": "List files", "position": { "x": 320, "y": 200 },
      "config": { "tool": "search_files", "args": { "pattern": "TODO", "path": "{{ $vars.root }}" } } },
    { "id": "summary", "type": "agent", "name": "Summarise", "position": { "x": 560, "y": 200 },
      "config": { "agent": "research", "prompt": "Summarise these TODOs:\n{{ $json.content }}" } },
    { "id": "end", "type": "end", "name": "End", "position": { "x": 800, "y": 200 }, "config": {} }
  ],
  "edges": [
    { "id": "e1", "from": "start", "to": "files", "fromPort": "out", "toPort": "in" },
    { "id": "e2", "from": "files", "to": "summary", "fromPort": "out", "toPort": "in" },
    { "id": "e3", "from": "summary", "to": "end", "fromPort": "out", "toPort": "in" }
  ],
  "triggers": [{ "type": "manual", "enabled": true }],
  "settings": { "concurrency": 3 }
}
```

## Known limits

- Graph cycles are rejected; use Loop + Sub-workflow for repetition.
- Loop concurrency is capped at 5; sub-workflow depth at 5; HTTP bodies at 1 MB.
- Agent nodes use the session's active provider/model (no per-node override yet) and are serialized
  because they share one conversation session.
- Runs are not resumable after a server restart (the state is persisted, execution is not).
- MCP tools are available through the server's MCP connections (the dedicated MCP Tool node and the
  generic Tool node); a standalone scheduled run uses those same tools while the server is alive.
