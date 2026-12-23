---
name: commit-message
description: Write a clear Conventional Commits message for the current staged or unstaged changes
---

# Commit message

1. Run `git status --short` and `git diff --staged` (fall back to `git diff` if nothing is staged) with run_command.
2. Identify the single main intent of the change. If it mixes unrelated concerns, say so and suggest splitting.
3. Write the message in Conventional Commits form: `type(scope): summary` (imperative, max 72 chars), blank line, then a short body explaining WHY, wrapped at ~72 chars. Types: feat, fix, refactor, perf, docs, test, build, ci, chore.
4. Output the message in a fenced block. Do not run `git commit` unless the user explicitly asks.
