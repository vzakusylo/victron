# Large-task kickoff

At the start of a new large or cross-cutting task in this repository, tell the user that work is starting, briefly state the plan. Skip this kickoff for routine, small tasks; this is an in-conversation notice, not a proactive alert.

# Access

- Do not ask the owner for permission before tool calls, repository inspection, local commands, Docker, the local Test GX, Playwright/Edge on the local dashboard, GitHub reads, pushing your branch, opening a PR or enabling auto-merge after the review gate below. The owner pre-approves these when starting Copilot CLI; just do the task.
- Still never, without an explicit owner request in the task text: push to `master`, access or deploy to the live GX, read the real GX backup or secrets, remove a Docker data volume, delete a remote branch.
- Real backups, substitution maps and keys stay outside the repository and the Docker image.

# Private coordination

Follow the [coordination protocol](https://github.com/vzakusylo/victron-private/blob/main/planning/coordination/protocol.md). Before starting work here, the task owner must commit and push the ACTIVE assignment to the [private backlog](https://github.com/vzakusylo/victron-private/blob/main/BACKLOG.md) and verify it on remote main. Workers confirm the claim directly or through the owner. Report changes to that owner. Keep assignments and evidence private.

# Workflow with the reviewer

Claude (in a separate chat) plans and reviews; you implement. The owner relays messages. Full model: `docs/agent-workflow.md`.

- Work only on the branch named in the instructions. Never push to `master`; everything goes through a PR, including docs and these rules.
- Pin external GitHub Actions and reusable workflows to full 40-character commit SHAs with exact release-version comments; leave local `./` references unchanged.
- **One open PR at a time.** Create each branch from a fresh `master` and keep it to its own files.
  - Don't open your PR while another PR is open: build and test locally, then wait until Claude releases it.
  - The next task waits in its branch (local commits only, no PR); after the active PR merges it is rebased on the latest origin/master and only then opened.
  - Right before opening it: `git fetch origin; git rebase origin/master`, run `sync` again (`d#`), bump `i#` once on top of master, run check and all tests.
  - Push with `--force-with-lease` if the branch was pushed before, then open the PR. Once it is ready and green, review feedback is addressed, and all threads are resolved, run `gh pr merge <N> --auto --merge`. Never enable it on a draft; the Herdr loop is a fallback.
  - After the PR is open, merge `origin/master` in (no further rebase) if `master` moves. Merges use merge commits.
- Every infrastructure change bumps `i#` once per PR: `node tools/infra-version.js bump "Short description"` then `node tools/infra-version.js check`. See `CLAUDE.md` for the covered paths. Production-only and pure docs changes do not bump `i#`; report both versions from `node tools/flows.js version`.
- Do not change production `flows.json` or numbered `NN *.js` files in Test GX work. If a scenario exposes a production bug, mark it `expected_fail` with a reference; the fix goes in its own PR.
- **Fix every PR comment before merge:** Claude review findings of every severity, Copilot reviewer
  comments, and owner comments. Give each fix its own commit, reply on the thread with that commit,
  and resolve it. If a comment is wrong, reply with the reason and ask Claude; never silently resolve
  it. Keep auto-merge paused while any review thread remains unresolved.
- Keep real backups, substitution maps and keys outside the repository and the Docker image.
- Repository code, docs and commit messages are in English.
- End every task with a short report in this format:

```
Branch: <name>
Commit: <SHA>, pushed: yes/no
PR: #<n> (open/draft) or none
Done:
- <item>
Checked:
- tests: <passed>/<total>
- test-gx-refresh.ps1: DIFF <n>, status <OK/WARN/FAIL>, reason
- manual: <what, result>
Not checked / deferred:
- <item, reason>
Outside the branch:
- <anything pushed elsewhere; should be "none">
```

# Model

Claude picks a [worker tier](../docs/agent-workflow.md#copilot-worker-tiers) per task with
`herdr-task.ps1 new <branch> -Tier <tier>` using the [repo launcher](../tools/herdr/herdr-task.ps1) and
[tier definitions](../tools/herdr/models.json). Reasoning effort is low unless the tier specifies otherwise;
`-Model` and `-Effort` override the tier. Check the new worker's status bar for the intended model:
an unknown model ID falls back to Copilot's default. If the session runs on a different model than intended,
say so in the first line of the report. Standard-tier terminal fallback:
`copilot --allow-all --model gpt-6.2-sol --reasoning-effort low -i 'Read <brief> and do it'`.

# Herdr workers

New tasks are started as Herdr workers (one worktree under `~\.herdr\worktrees\victron\<branch>`). Answer status
requests in one line. If stuck, unsure, or waiting for a decision, print `NEED-CLAUDE: <question>` on one line
and wait, unless the brief explicitly allows continuing unrelated work.

## Feature flags

Ship new features and behavior changes behind a registered flag, default off. State the flag ID and checks in the PR.
Enable only after those checks pass on about 24 hours of live data, via the Feature flags page or `set_feature_flag`,
with a reason. The owner or Claude may toggle flags without further approval; other GX writes still require the owner.
Only the owner dashboard can override the 24-hour gate, via its explicit checkbox and a reason; MCP cannot.
Remove the flag and old path in a later cleanup PR once stable.
