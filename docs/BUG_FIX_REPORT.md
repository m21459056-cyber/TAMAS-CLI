# TAMAS CLI — Bug Fix Report

Date: 2026-12-13
Companion documents: `BUG_AUDIT_REPORT.md` (findings), `TEST_RESULTS.md` (evidence).

No dependencies were added, removed or changed. `package.json`, `tsconfig*.json` and the config
format are untouched; existing configuration files remain valid.

## 1. New modules

### `src/ui/command-menu.ts` (BUG-002)
- `CommandMenuItem`, `MenuKey`, `MenuAction`, `menuKeyAction()` key routing.
- `filterMenuItems()` ranks name-prefix, then name-substring, then (only when nothing matches)
  description/group.
- `CommandMenu` holds open/query/selection/window state, wraps navigation, provides
  `completion()` and width-aware coloured `render()`.
- Pure model: no terminal access, fully unit-tested.

### `src/ui/viewport.ts` (BUG-001)
- `wrapAnsi()` wraps to a visible width, keeps SGR sequences zero-width, re-applies the active
  colour after a wrap and closes it before the break.
- `TranscriptViewport` is a bounded window over rendered lines with explicit
  follow/pause semantics: appends only scroll when following, otherwise they are counted as
  "new"; manual scroll clamps; `resize()` recalculates; `maxLines` bounds memory while the
  session on disk keeps everything.

### `src/ui/pager.ts` (BUG-001)
- Alternate-screen history viewer with a header (following / paused / `+N new`), a footer of key
  hints, and synchronized-output frames to reduce flicker.
- Keys: arrows, PgUp/PgDn, Home/End, g/G, j/k, space/b, q/Esc/Ctrl+C.
- Reads the persistent session transcript through a source callback; new lines are appended to the
  viewport without moving the user's position. Resizes rewrap while keeping the offset.

### `src/util/http-body.ts`
- `readCappedText()` reads at most N bytes and cancels the rest; `discardBody()` releases unread
  response bodies. Shared by `web_fetch` and the Flow HTTP node.

## 2. Modified files

| File | What changed | Why | Bug IDs |
|---|---|---|---|
| `src/ui/input.ts` | Removed hidden answers from readline history; added menu key interception, menu rendering above the prompt, Esc/meta workaround, Ctrl+O pager mode, busy-state key suppression | Secret leak; BUG-001/002 | TAMAS-003, BUG-001, BUG-002, TAMAS-008 |
| `src/ui/terminal.ts` | Spinner label updates while already spinning | Stale label | TAMAS-006 |
| `src/ui/theme.ts` | `visibleWidth()`, `clipAnsi()` | Shared ANSI-aware measuring | BUG-001/002 |
| `src/app.ts` | Idempotent shutdown; `try/finally` around interactive/one-shot runs; history persisted only for interactive readers; menu items from the command registry + skills; Ctrl+O transcript source; hint text | Terminal restoration, data loss, BUG-001/002 | TAMAS-004, TAMAS-005, BUG-001, BUG-002 |
| `src/commands/parser.ts` | Lone `/` is a command (help), not a message; menu item type reuse | Dead branch/UX | TAMAS-007 |
| `src/core/core.ts` | Reset `lastResult`/`lastError` per run; `adoptSession` restores provider/model/agent; `syncFromConfig` drops a foreign provider's model | Stale state | TAMAS-024, TAMAS-025, TAMAS-026 |
| `src/security/commands.ts` | `% ^ !` are shell metacharacters; `git branch` restricted to listing flags | Windows expansion, mutation auto-approval | TAMAS-009, TAMAS-010 |
| `src/security/paths.ts` | `ResolvedPath.realRel` (symlink-resolved relative path) | Protected-file bypass | TAMAS-012 |
| `src/tools/fs.ts` | Protected check uses `rel` and `realRel`; `write_file` only treats ENOENT as "new" | Symlink bypass, misleading preview | TAMAS-012, TAMAS-049 |
| `src/tools/exec.ts` | Already-aborted signal returns `aborted` without spawning | Cancellation | TAMAS-011 |
| `src/tools/history.ts` | Revert first, pop the journal entry only on success; wrapped restore errors | Lost undo entries | TAMAS-036 |
| `src/tools/web.ts` | Host-scoped network grant keys; capped body reads; bodies discarded on redirect/error | Grant scope, memory/socket leaks | TAMAS-014, TAMAS-039 |
| `src/tools/custom.ts` | Reserved names derived from `BUILTIN_TOOLS` | Built-in shadowing | TAMAS-037 |
| `src/tools/meta.ts` | Delegation depth check matches the engine's one-level limit | Dead code | TAMAS-048 |
| `src/config/store.ts` | Trust file shape validation; `unsetGlobal` rollback | Crash, inconsistent state | TAMAS-042, TAMAS-043 |
| `src/commands/config-cmd.ts` | Mask single-string credential leaves on `config get` | Secret printing | TAMAS-041 |
| `src/main.ts` | `try/finally` around the `config key` prompt | Terminal restoration | TAMAS-044 |
| `src/providers/http.ts` | Abort listener cleanup in retry delays | Listener leak | TAMAS-035 |
| `src/providers/registry.ts` | Provider cache key includes a hash of the resolved key | Stale provider | TAMAS-034 |
| `src/mcp/manager.ts` | Exported `mcpToolName()` used for registration | Name consistency | TAMAS-031 |
| `src/agents/engine.ts` | Reuses `RETRIEVED_BLOCK` from session | Duplication | TAMAS-047 |
| `src/flow/engine.ts` | Cancelled status precedence; redirect header stripping + body release; signal forwarded to sub-flow/loop; MCP name helper; grant key host; delay listener cleanup | Correctness, leaks, security | TAMAS-028, TAMAS-029, TAMAS-030, TAMAS-031, TAMAS-014, TAMAS-035 |
| `src/server/server.ts` | Recursive config masking; monotonic seq; run pruning/event trimming; approvals denied on abort; IPv6 host parse; protected+journalled GUI writes; config path validation; session-switch guard; shutdown waits for runs; builtin detection from the registry | Secrets, memory, hangs, security | TAMAS-015…TAMAS-023, TAMAS-037 |

## 3. Tests added

| File | Tests | Covers |
|---|---|---|
| `test/command-menu.test.ts` | 7 | filtering/ranking, open/filter/close, wrapping navigation, windowing, empty results, width truncation, key routing |
| `test/viewport.test.ts` | 10 | ANSI-aware wrapping, follow/pause/new-line counting, paging, resize, memory bound, pager frames, alternate-screen enter/exit, pager scrolling, quit keys, streaming append |
| `test/line-reader.test.ts` | 5 | real readline path over a fake TTY: `/` opens menu, arrow + Tab completion, Enter selects, Esc then typing, secret answer not kept in history, Ctrl+O pager open/close |
| `test/security.test.ts` | assertions in 2 existing tests | `% ^ !` metacharacters, `git branch -D/-m` not read-only |
| `test/tools.test.ts` | +1 | already-aborted signal does not execute a command |
| `test/features.test.ts` | +1 | failed undo keeps the journal entry |
| `test/config.test.ts` | +2 | credential masking on `config get`; malformed trust file |
| `test/mcp.test.ts` | +1 | MCP tool-name sanitisation |
| `test/server.test.ts` | +2 | config API never exposes provider/MCP headers/env and rejects unknown/credential paths; GUI refuses protected-file writes |
| `test/ui.test.ts` | assertion in an existing test | lone `/` parses as the help command |

## 4. Verification

See `TEST_RESULTS.md`. In short: baseline **173 passed / 7 failed / 2 skipped** (all 7 failures
environmental: a malformed `PATH` entry prevented child `cmd.exe` from finding `node`), final
**209 passed / 2 skipped / 0 failed** across 16 files, TypeScript typecheck clean, production build
clean. There is no lint script in the project.

TUI caveat: this session has no real terminal, so the interactive menu and pager were verified with
an automated fake-TTY test that drives the actual readline code path, plus unit tests of the pure
models. Manual verification in Windows Terminal / PowerShell / Linux terminals remains advisable
before release.
