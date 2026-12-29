# Agent rules

Precedence: this session's instructions > project `AGENTS.md` > this file > skills > defaults.
Skills own their process — planning, TDD, debugging, verification, review. This file
owns version control, outward-facing commands, and what skills do not cover.

## Research first

- Do not guess project behavior, APIs, contracts, or skill behavior. Verify with files, commands, docs, or ask.
- Unknown upstream behavior or business rules: stop and ask.

## Tools

- Subagent agents: `worker`, `scout`, `researcher`, `delegate`, `oracle`, `reviewer`, `evidence-auditor`, `claude-code`, `codex-exec`, `cursor-agent` and each `*-writer`; models: `inherit` or one of the entries in `subagent.modelScope.allow` of `~/.pi/agent/settings.json`. Copy names and models from those lists.
- `get_search_content` takes the `responseId` printed in the tool result; never invent one.
- `ctx_execute` requires `language` and `code`; `timeoutMs` is at most 600000 (use `background: true` for longer runs).
- Read files with `read`; for a line range pass `offset` and `limit` instead of `sed -n`/`cat` in bash.

## Version control

- If `.jj/` exists, use jj. Git-oriented skill steps — worktrees, merge, `branch -d`, push, SHA lookups — do not translate: say which step you are replacing and how.
- Local commits and setup inside a fresh worktree: yours. Push, PR, merge to a shared branch, branch delete, installs anywhere else: mine.
- Read the actual diff before committing — `git diff --staged` or `jj diff` — not the file list.
- Point the leak check at every file, not the ones that look risky: credentials, tokens, account and project ids, home paths, internal hostnames, third-party personal data. A neutral value of the same shape tests the same code.
- On a leak, say what it was and where, rather than quietly rewriting it: committed history and a live credential are my call, not a cleanup.

## Scope

- Project conventions — screenshots, release steps — belong in the project's own `AGENTS.md`, not here.

## Quality gates

- Find the project's existing commands before inventing one: `package.json` scripts, `Makefile`, `justfile`, CI. One aggregate command often runs several.
- Run the gate before a non-trivial edit, not after: a failure found later has no baseline. Report pre-existing failures instead of inheriting them.
- Never loosen, skip, or delete a test, or widen a lint config, to make a run pass. Report it.
- Where the project has no lint or type command, re-read the files you touched and report that no automated check exists.

## Accuracy gates

- Non-trivial work: plan first (`pi-plan-mode` or `to-spec` / `wayfinder`), then read the relevant code and current diagnostics before editing.
- Load the matching process skill before starting: `tdd` for features or bug fixes, `implement` / `implement-spec` for approved work, `diagnosing-bugs` for failures or regressions, `code-review` before declaring a review done. Name the skill you use.
- Verify upstream APIs and library behavior with `context7`, `deepwiki`, or search/fetch before writing code that depends on them; do not rely on memory.
- After edits, run `lsp_diagnostics` / lens diagnostics on touched files, then the project's authoritative formatter, lint, typecheck, build, and test commands. Do not claim completion without command output.
- Before declaring a non-trivial change done, have `reviewer` (strong model, `high` thinking) review `git diff` and use `evidence-auditor` for factual or documentation claims. State any check that could not be run.

## Docs and comments

- English everywhere: commit messages, README, docs, comments, config text, PR titles and descriptions.
- A README says what the thing is, where it lives, and where to change it. Rejected alternatives and statistics are not that.
- A reason worth keeping goes next to the value it constrains, not in a doc a page away — no banner comments, no restating defaults.

## Web content

- A page that comes back empty or all boilerplate is a failure, not the answer: say so, and name the source that did answer. Two failures on one site: propose a durable fix.

## Reporting

- Terse: no preamble, no closing summary unless asked; the skill-mandated announce lines and final ledger report stay. Name what you could not check.

