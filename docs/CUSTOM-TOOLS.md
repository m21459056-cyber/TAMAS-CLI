# Custom tools

TAMAS ships with general tools (read/write/edit/search/run/web/MCP). Projects often have one more
step — "run our snapshot script", "call the internal API", "build the docs" — that is easier to
describe than to teach a model through a shell command every time.

`tools.custom` exposes your own commands to the agents as first-class tools. They are executed
locally, with the same permission and safety machinery as `run_command`, and they are defined
entirely in your config (no plugin packaging, no marketplace).

## Configuration

```json
{
  "tools": {
    "custom": {
      "changed_files": {
        "description": "List files changed relative to HEAD",
        "command": "git status --porcelain",
        "timeoutSeconds": 30
      },
      "find_todo": {
        "description": "Find TODO/FIXME comments mentioning a term",
        "command": "grep -rn --exclude-dir=node_modules --exclude-dir=.git -i ${term} . | head -n 50",
        "args": {
          "term": { "type": "string", "description": "word to look for", "required": true }
        },
        "timeoutSeconds": 60
      }
    }
  }
}
```

Put global tools in `~/.config/tamas/config.json` (or `%APPDATA%\tamas\config.json`), project tools
in `<project>/.tamas/config.json`.

- **Name** (the object key): lowercase letters, digits and `_`, 2–32 characters, starting with a
  letter. Built-in tool names are reserved.
- **description**: shown to the model and in `/tools`; write it like a tool description ("Use this
  when …"), not like a commit message.
- **command**: the shell command. It is parsed by the platform shell (`sh`/`bash`, `cmd.exe` on
  Windows), with the workspace as the working directory.
- **args**: typed arguments the model must supply. `type` is `string` (default), `number` or
  `boolean`; `required: true` makes the argument mandatory; `description` helps the model use it.
- **timeoutSeconds**: 1–900, default 120.

## Argument substitution

Use `${name}` placeholders in `command`. Every value is **shell-quoted for the current platform**
before substitution, so an argument such as `"; rm -rf ~"` stays a literal string instead of becoming
a second command:

```json
{ "command": "rg -n ${pattern} src/", "args": { "pattern": { "type": "string", "required": true } } }
```

On POSIX systems values are wrapped in single quotes (`'…'`), on Windows in double quotes. Do not add
your own quotes around a placeholder (`"${x}"` would be double-quoted); write `${x}` and let TAMAS
quote it.

Windows note: `cmd.exe` expands `%VAR%` even inside quotes and has no way to include a literal `%` or
`"` in a quoted argument. TAMAS therefore rejects string arguments containing `%`, `"` or control
characters on Windows (instead of silently producing a different command than the one you approved)
and points you at `TAMAS_TOOL_ARGS`, which is always safe.

Every placeholder must have a matching entry in `args`, and a placeholder used by the command counts
as required even if `required` is omitted: if the model leaves it out, the call fails with a clear
message instead of sending a literal `${name}` to the shell. Definitions that reference an undeclared
placeholder are rejected by `tamas doctor` and `/tools reload`.

Arguments are also exported to the process environment, which is useful when the command is a script
that prefers structured input:

- `TAMAS_TOOL_ARGS` — JSON object of the arguments, e.g. `{"term":"TODO"}`
- `TAMAS_TOOL_NAME` — the tool name

The environment is sanitised first: variables whose names look like secrets (`*API_KEY*`, `*TOKEN*`,
`*SECRET*`, `*PASSWORD*`, …) and all `TAMAS_*` variables except the two above are removed, so a custom
tool cannot read your provider keys.

## Permissions and safety

Custom tools are `exec` tools. That means:

- They follow `permissions.mode`: they ask in `ask` mode; in `restricted` mode a command that is
  provably read-only may run automatically; in `trusted` mode your `trustedCommands` prefixes and
  `trustedTools` entries apply.
- The hard-block policy applies to the *rendered* command (recursive deletes of roots/home,
  filesystem formatting, raw disk writes, fork bombs, piping downloads into a shell, `sudo`, power
  commands). Such definitions throw and the model gets a clear error.
- "Always allow this session" remembers the specific custom tool (`exec:custom:<name>`).
- In headless runs, `--allowed-tools <names>` is an exact allow-list: any custom tool not named is
  invisible to the model.
- A **project** `.tamas/config.json` contributes `tools` only after you trust that exact file
  content; before that it is ignored with a warning. A global config is trusted by definition.

## Managing tools

```
/tools                                # list tools and their permission class
/tools reload                         # re-read config and re-register custom tools
tamas doctor                          # checks that every definition is valid
```

Definitions that fail validation (bad name, reserved name, missing command) never break the session:
they are skipped and reported by `/tools reload` and `tamas doctor`.

## Examples

**Run the test suite exactly the way the team does**

```json
{ "project_tests": {
  "description": "Run the focused test suite and return failures",
  "command": "npm test -- --runInBand",
  "timeoutSeconds": 300
} }
```

**Check formatting without changing files**

```json
{ "check_format": {
  "description": "Verify formatting; exits non-zero when files need formatting",
  "command": "npx prettier --check ${path}",
  "args": { "path": { "type": "string", "required": true, "description": "file or glob" } }
} }
```

**Inspect the local container environment**

```json
{ "docker_ps": {
  "description": "List running containers and their status",
  "command": "docker ps --format \"{{.Names}}\\t{{.Status}}\"",
  "timeoutSeconds": 30
} }
```

Custom tools cannot see your provider API keys: the child environment is sanitised before the command
runs (see above). If a tool needs its own credential, let that tool read its own config file (for
example `~/.config/gh/hosts.yml` or a Docker credential helper) rather than passing it through
TAMAS.
