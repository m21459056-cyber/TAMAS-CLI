# TAMAS CLI — Test Results

Date: 2026-12-13
Host: Windows (`win32`), PowerShell, Node.js v26.13.0 (project requires >= 22), npm 11.x.
Project: `C:\Users\Monster\tamas\.tamas`.
There is no lint script or linter configuration in the project, so linting could not be run.

## 1. Environment notes (important for reproducing)

Two host-level issues were worked around; neither is a TAMAS defect and neither was changed on the
machine:

1. **PowerShell blocks `npm.ps1`** (`running scripts is disabled`). `npm.cmd` was used instead.
   The project's `test` script is `npm run build && vitest run`; the nested `npm` is not resolvable
   from this shell, so the build and test binaries were invoked directly:
   `node node_modules\typescript\bin\tsc -p tsconfig.build.json`,
   `node scripts/postbuild.mjs`, `node node_modules\vitest\vitest.mjs run`.
2. **The machine's `PATH` contains a malformed entry** (`C:\Program Files\nodejs"` with a stray
   quote). Child `cmd.exe` processes then cannot resolve `node`, which made the 7 baseline tests
   that spawn `node` fail. For test runs the variable was repaired *in the shell process only*:
   `$env:PATH = ($env:PATH -replace '"','')`. The system setting was not modified.

## 2. Baseline (before any source change)

Command: `node node_modules\vitest\vitest.mjs run` (with the malformed PATH).

```
Test Files  2 failed | 11 passed (13)
     Tests  7 failed | 173 passed | 2 skipped (182)
```

All 7 failures were child-process tests (`run_command`, agent multi-step coding task) failing with
`'node' is not recognized...` — the PATH issue above, reproduced identically before changes. No
pre-existing source-level test failures were found once PATH was repaired.

## 3. Final results (after all changes)

Command: `$env:PATH = ($env:PATH -replace '"',''); node node_modules\vitest\vitest.mjs run`

```
Test Files  16 passed (16)
     Tests  209 passed | 2 skipped (211)
  Duration  29.55s
```

- **0 failed.** The 7 baseline failures pass with a valid PATH.
- **2 skipped**: symlink-creation tests (`it.skipIf(!canCreateSymlinks())`) because this Windows
  host cannot create symlinks without developer mode/privileges. This is the same as the baseline.
- 29 additional test cases versus baseline: 7 command-menu, 10 viewport/pager, 5 line-reader
  fake-TTY, 1 aborted-signal, 1 checkpoint failure, 2 config, 1 MCP name, 2 server API.

## 4. Type checking

```
node node_modules\typescript\bin\tsc -p tsconfig.json --noEmit
```
Result: **exit 0, no errors** (strict mode, includes `src/` and `test/`).

## 5. Production build

```
node node_modules\typescript\bin\tsc -p tsconfig.build.json
node scripts/postbuild.mjs
```
Result: **exit 0**, `dist/` regenerated. The CLI end-to-end tests run against this fresh build.

## 6. CLI startup / shutdown smoke tests

Isolated data dirs were used (`TAMAS_CONFIG_DIR`, `TAMAS_DATA_DIR`, `TAMAS_STATE_DIR` under
`%TEMP%`), so the user's real configuration and sessions were untouched.

1. `node dist\cli.js --version` → `2.0.0`.
2. `node dist\cli.js --help` → full help, exit 0.
3. Piped interactive session:
   `@('/help','/exit') | node dist\cli.js`
   → logo, provider warning (no Ollama running), agent/permission/workspace line, full `/help`
   output including 4 project skills, `/exit` printed "Session saved. Goodbye." and the process
   exited cleanly.
4. One-shot machine mode:
   `'hi' | node dist\cli.js -p - --json`
   → a single `result` JSON object (`ok:false`, `exitCode:2`, `error:"The selected provider is not
   reachable."`, no invented cost) and exit code 2.
5. **History preservation** (TAMAS-004): seeded `input-history.json` with `["keep-me"]`, ran the
   one-shot command above, then read it back: still `["keep-me"]`.

## 7. Regression testing

- The entire pre-existing suite was run before and after: no test was deleted, skipped or relaxed.
- All existing CLI end-to-end tests (built binary), provider wire tests against mock servers, MCP
  stdio fixture, Flow engine, server API, security, config and agent-loop tests pass.
- Behavioural changes are covered by the tests listed in `BUG_FIX_REPORT.md` §3.

## 8. Known limitations of this verification

- **No real terminal was available** in this session. BUG-001/BUG-002 were verified through:
  pure-model unit tests; a fake-TTY test driving the real `readline` `_ttyWrite` path (menu open,
  arrow navigation, Tab, Enter, Esc, secret history, Ctrl+O pager); and the CLI smoke tests above.
  Visual/flicker/cross-terminal behaviour (Windows Terminal, conhost, PowerShell, Linux, macOS)
  still needs manual release verification.
- Symlink-based tests are skipped on this host (see above), so TAMAS-012 (symlink protected-file
  bypass) is fixed in code but not exercised here.
- Several low-severity fixes (server run eviction, abort of approvals, IPv6 host, session-switch
  guard, flow cancellation, redirect headers, etc.) have no dedicated automated test; they are
  covered by typecheck/build/existing suite but not by a targeted regression test.
- The 8 remaining findings in `BUG_AUDIT_REPORT.md` §4 are known and not fixed in this pass.
