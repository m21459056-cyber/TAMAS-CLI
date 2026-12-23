# TAMAS CLI — Bug Audit Report

Date: 2026-12-13
Scope: the complete project at `C:\Users\Monster\tamas\.tamas` (Node.js 22+, TypeScript, npm, Vitest).
Method: full source inspection, targeted sub-agent review of every backend module, execution of the
existing suite, and reproduction/verification of each confirmed finding where the environment allowed.

## 1. Architecture overview

```
src/cli.ts → src/main.ts (commander) → src/app.ts (App extends TamasCore, terminal interface)
                                                   │
                    ┌──────────────────────────────┴──────────────────────────────┐
                    │                          TamasCore                          │
                    │  config · providers · agent engine · tools · permissions     │
                    │  sessions · memory · usage · checkpoints · skills · MCP       │
                    └───────────────┬──────────────────────────┬──────────────────┘
                                    │                          │
                        src/ui (terminal)          src/server (HTTP/SSE API)
                        TerminalUi, LineReader,     GUI + Flow clients, flow engine
                        MarkdownStream, Pager       (src/flow), web/ static apps
```

- **Terminal UI** is line-oriented (scrollback based, not a full-screen alternate-buffer TUI on the
  main path): `TerminalUi` writes Markdown/stream events to stdout, `LineReader` wraps
  `node:readline`, and `AgentUi` is the interface the agent engine renders through.
- **Chat storage is already separate from rendering**: messages live in `SessionData`
  (`src/context/session.ts`) and are persisted to disk; the UI only receives deltas/events.
- **Providers** implement four wire protocols (OpenAI-compatible, Ollama, Anthropic, Gemini) behind
  one `Provider` interface, sharing retry/SSE helpers in `src/providers/http.ts`.
- **Agents**: five definitions, one loop (`src/agents/runner.ts`), native tool calls with a prompted
  protocol fallback, permissions enforced in code (`src/security`).
- **Tests**: 16 Vitest files covering providers, tools, security, config, context, flow, MCP,
  server API, agent loop, UI primitives and CLI end-to-end.

## 2. Findings

Severity scale: Critical (data loss / RCE / secrets), High, Medium, Low.
"Fixed" means the code was changed; the Test column says whether a dedicated automated test exists
(see `BUG_FIX_REPORT.md` for per-file details and `TEST_RESULTS.md` for execution evidence).

### Mandated TUI items

| ID | Severity | Finding | Status |
|---|---|---|---|
| BUG-001 | High | No viewport/scroll model: no way to browse persistent conversation history in-app, no follow/pause semantics while reading old output, no resize recalculation, no bounded rendering memory. Terminal scrollback alone covered some of this by accident. | **Fixed**: ANSI-aware wrapping, bounded `TranscriptViewport`, in-terminal history pager (Ctrl+O) with follow/pause, resize and streaming-append semantics. |
| BUG-002 | High | Slash commands only completed on Tab via readline; no live suggestion list, no arrow navigation, no Enter-select, no Esc-close, no empty-result feedback. | **Fixed**: `CommandMenu` (filter/rank/navigate/window/render) wired into readline's key path; Tab completes, Enter selects, Esc closes. |

### Audit findings

| ID | Severity | Area | Finding | Status |
|---|---|---|---|---|
| TAMAS-003 | High | Input/security | Hidden answers (API keys) are recorded by readline and later persisted to `input-history.json`; up-arrow exposes them. | **Fixed** (tested) |
| TAMAS-004 | High | Input/data loss | Every non-interactive run calls `shutdown()`, which wrote `[]` over the saved input history. | **Fixed** (verified by running `-p` against a seeded history file) |
| TAMAS-005 | Medium | Lifecycle | Startup errors bypassed shutdown, leaving the terminal in raw mode. | **Fixed** |
| TAMAS-006 | Low | Rendering | `Spinner.start()` ignored a new label while already spinning. | **Fixed** |
| TAMAS-007 | Low | Input | `/` was sent to the model as a message; the `name === ''` help branch was unreachable. | **Fixed** (tested) |
| TAMAS-008 | Low | Input | Esc followed by typing was parsed by readline as a meta-key while the menu was open, swallowing a character. | **Fixed** (tested) |
| TAMAS-009 | Medium | Security | `git branch` was classified read-only, so `git branch -D/-m` was auto-approved in restricted mode. | **Fixed** (tested) |
| TAMAS-010 | Medium | Security | `cmd.exe` expansion characters `% ^ !` were not shell metacharacters for the policy, allowing expansion after the check on Windows. | **Fixed** (tested) |
| TAMAS-011 | Medium | Tools | `runShell` ignored an already-aborted signal and could still start a command. | **Fixed** (tested) |
| TAMAS-012 | Medium | Security | Protected-file detection used the visible path only; a symlink inside the workspace could read `.env`. | **Fixed** (symlink test is skipped on this Windows host) |
| TAMAS-013 | Low | Security | `extraAllowedPaths` allows reads/commands outside the workspace but writes are rejected, while the error hint suggests adding the path. Policy inconsistency. | **Remaining** (documented) |
| TAMAS-014 | Low | Security | One "always" grant for any network action approved all later fetches; grant keys were not host-scoped. | **Fixed** |
| TAMAS-015 | Medium | Server/secrets | `/api/config` masked provider headers but returned MCP `headers`/`env` verbatim (often bearer tokens). | **Fixed** (tested) |
| TAMAS-016 | Medium | Server/memory | `runs` and their event buffers were never evicted; a long-lived server grew without bound. | **Fixed** |
| TAMAS-017 | Low | Server/SSE | Event `seq` was derived from the trimmed array length, so ids repeated after trimming. | **Fixed** |
| TAMAS-018 | Medium | Server | Aborting a run did not resolve a pending approval; the run could hang for five minutes. | **Fixed** |
| TAMAS-019 | Low | Server | Host parsing split on `:`, breaking IPv6 loopback (`[::1]:port`). | **Fixed** |
| TAMAS-020 | Low | Server/security | GUI file write bypassed protected-file checks and the checkpoint journal and was non-atomic. | **Fixed** (protected write tested) |
| TAMAS-021 | Low | Server/security | `POST /api/config` accepted arbitrary dotted paths, letting API keys be written into `config.json`. | **Fixed** (tested) |
| TAMAS-022 | Medium | Server/state | Loading/creating a session during a running turn swapped the session under the agent. | **Fixed** |
| TAMAS-023 | Low | Server/lifecycle | Shutdown closed flow cores without waiting for in-flight runs. | **Fixed** |
| TAMAS-024 | Medium | Core/state | `lastResult`/`lastError` were never reset, so a failed run could report the previous run's result. | **Fixed** |
| TAMAS-025 | Low | Core/session | `adoptSession` restored messages but not provider/model/agent. | **Fixed** |
| TAMAS-026 | Low | Core/config | `syncFromConfig` could keep the previous provider's model after switching providers. | **Fixed** |
| TAMAS-027 | Low | Providers | No inactivity timeout after response headers; a stalled stream hangs the turn. | **Remaining** (documented) |
| TAMAS-028 | Medium | Flow | A user-cancelled run was reported as `error` when a node was executing. | **Fixed** |
| TAMAS-029 | Medium | Flow/security | HTTP redirects forwarded `Authorization`/`Cookie` to other origins and abandoned redirect bodies. | **Fixed** |
| TAMAS-030 | Low | Flow | Sub-flow/loop nodes ignored the node-level timeout/abort signal. | **Fixed** |
| TAMAS-031 | Low | Flow/MCP | Flow built raw `mcp__server__tool` names while registration sanitises them, so dotted/spaced names never resolved. | **Fixed** (name helper tested) |
| TAMAS-032 | Low | Providers | OpenAI streaming usage is never requested (`stream_options.include_usage`), so token counts are absent. | **Remaining** (compatibility risk with third-party servers) |
| TAMAS-033 | Low | Providers | Gemini thought signatures on text parts are dropped on replay. | **Remaining** (documented) |
| TAMAS-034 | Low | Providers | Provider cache key ignored the resolved API key (stale provider after an external key change). | **Fixed** |
| TAMAS-035 | Low | Providers | Retry/delay abort listeners were never removed on the normal path. | **Fixed** |
| TAMAS-036 | Medium | Checkpoints | `/undo`/`/rewind` removed journal entries before the revert succeeded; a failed revert lost the change forever. | **Fixed** (tested) |
| TAMAS-037 | Low | Tools | Custom tools could shadow built-ins because the reserved-name list was incomplete. | **Fixed** (tested) |
| TAMAS-038 | Low | MCP | A connect timeout leaves the attempt running and `client.close()` is unbounded. | **Remaining** (documented) |
| TAMAS-039 | Low | Tools/web | `web_fetch` buffered the whole body before truncating and did not consume redirect/error bodies. | **Fixed** |
| TAMAS-040 | Low | Security | SSRF check has a DNS-rebinding TOCTOU window (resolve, then fetch resolves again). | **Remaining** (requires pinned-address transport) |
| TAMAS-041 | Low | Config | `config get` printed a raw string secret for a single credential leaf. | **Fixed** (tested) |
| TAMAS-042 | Low | Config | A malformed `trusted-workspaces.json` crashed `ConfigManager` with a TypeError. | **Fixed** (tested) |
| TAMAS-043 | Low | Config | `unsetGlobal` mutated state before validation and could leave memory/disk inconsistent. | **Fixed** |
| TAMAS-044 | Low | Lifecycle | `tamas config key` could leave the terminal in raw mode when the prompt threw. | **Fixed** |
| TAMAS-045 | Low | Context | Compaction summary requests are not accounted in token/cost usage. | **Remaining** (documented) |
| TAMAS-046 | Low | Duplication | Git HEAD parsing is duplicated three times and misses worktrees/subdirectories. | **Remaining** (documented) |
| TAMAS-047 | Low | Duplication | Retrieved-files block regex duplicated between engine and session. | **Fixed** |
| TAMAS-048 | Low | Dead code | The `delegate` tool's depth check could never fire (engine removes it earlier). | **Fixed** |
| TAMAS-049 | Low | Tools | `write_file` preview labelled an unreadable existing file as "New file" by swallowing non-ENOENT errors. | **Fixed** |

**Totals:** 49 findings (2 mandated TUI items + 47 audit findings). 41 fixed, 8 remaining.
No Critical issues were found.

## 3. Root-cause themes

1. **Two separate notions of "history" were conflated.** readline's edit history was also used as
   the persisted prompt history (including secrets), and it was written unconditionally. Fixed by
   scrubbing secret answers and only persisting history owned by an interactive reader.
2. **UI state lived in ad-hoc private fields instead of a model.** There was no viewport, no menu
   state and no follow flag. The fix introduces small pure models (`CommandMenu`,
   `TranscriptViewport`) that are unit-testable, with thin terminal adapters.
3. **Cleanup was on the happy path only.** Terminal shutdown and journal mutation happened before
   potentially throwing operations. Fixed with `finally`/revert-then-pop ordering.
4. **Security policy trusted the visible string.** Paths (symlinks), commands (`%VAR%`,
   `git branch -D`) and grants (all network actions) were broader than they looked. Each check now
   uses the real target or a narrower key.
5. **Long-lived server state was unbounded.** Run records/events are now pruned and sequence ids are
   independent of the buffer.

## 4. Remaining issues (not fixed in this pass)

- TAMAS-013: write tools reject `extraAllowedPaths` while read tools allow it.
- TAMAS-027: no post-header inactivity timeout for model streams.
- TAMAS-032: OpenAI streaming usage not requested (some compatible servers reject the option).
- TAMAS-033: Gemini text-part thought signatures are not replayed.
- TAMAS-038: MCP connect timeout does not cancel the underlying attempt.
- TAMAS-040: DNS-rebinding window in the SSRF guard.
- TAMAS-045: compaction requests are not included in usage accounting.
- TAMAS-046: duplicated git HEAD parsing.

These are low severity and need larger, riskier changes (transport pinning, stream timeouts,
provider-specific request options) than was safe for this pass.
