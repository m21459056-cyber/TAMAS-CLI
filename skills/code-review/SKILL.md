---
name: code-review
description: Review the current changes or a named file for bugs, security issues and style problems
---

# Code review

1. Determine the scope: if the user named files, read them; otherwise run `git diff` (and `git diff --staged`) with run_command to see pending changes.
2. Read the surrounding code for anything non-obvious so you judge changes in context.
3. Check, in order: correctness and edge cases; error handling; security (injection, path handling, secrets, unsafe deserialisation); concurrency/resource leaks; tests covering the change; readability and consistency with the project style.
4. Report findings grouped by severity (Blocker / Should fix / Nit). For each: file and line, what is wrong, why it matters, and a concrete fix.
5. Do NOT modify files unless the user asks you to apply fixes. End with a one-line verdict.
