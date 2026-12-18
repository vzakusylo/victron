# Claude operating guide (victron)

See [Development and rollout](dev-process.md) for the end-to-end process.

How Claude works in this repository: the owner's standing rules, collected from Claude's memory notes and the
sessions of 2026-11-08 … 2026-11-21, so every new session (and the other Claude account on this PC) starts from the
same rules. `CLAUDE.md` is the short version; this file is the full one. Private data (hosts, IPs, keys, device IDs)
stays out of the repository: it lives in the owner's local notes and in `.secrets/`.

## 1. Session start checklist (every session, before any work)

Confirm your private ACTIVE assignment before implementation. Read-only discovery is allowed.

1. `git fetch origin` and check `master`: `git log -1 origin/master`, `node tools/flows.js version` (`d#` and `i#`).
2. What runs on the GX: the last **Deploy GX code** run (`gh run list --workflow deploy-gx-code.yml -L 3`); an apply
   log ends with `GX runs d#N … live code equals <sha>`. Never work on a stale base: a branch older than master gets
   `git merge origin/master` first.
3. Open PRs and their checks: `gh pr list --state open`, `gh pr checks <N>`.
4. **Herdr** (only for assigned work in a managed session): `herdr status` must say `server: status: running`. If not, start `herdr` in its own terminal tab (it is
   the transport to every Copilot worker). Never restart a running server without the owner: it kills all workers.
   Check only assigned workers. Read a short excerpt on a blocker or review request.
   **Start it from Claude Code so Claude can watch it:** open a Terminal-panel tab by running `herdr` with the terminal tool `run_in_terminal` (title `herdr`, cwd = the session's working directory); Claude reads that tab with
   `read_terminal` and workers with `herdr pane read <pane>`. Check `herdr status` → `running` a few seconds later;
   the workers come back idle (sessions are kept). Keep that tab open: closing it or the app stops all workers.
   The "Herdr server" scheduled task currently fails at start (`0xC000013A`, 22 Nov); until fixed, use the tab.
   Owner commands (live GX, long runs) also go in a Terminal-panel tab or the owner's primary tab, which Claude can
   read with `read_terminal` instead of asking for pasted output.
5. Check your assigned row in the [private backlog](https://github.com/vzakusylo/victron-private/blob/main/BACKLOG.md) and confirm the committed claim.
6. Tell the owner in a few lines what is running before starting new work.

## 2. Roles and hand-off

| Who | Does |
|---|---|
| Owner | Sets priorities, approves GX deploys in GitHub Actions, approves anything destructive or outward-facing |
| Claude (one chat) | Plans, writes briefs, reviews PRs and reports, keeps assigned private rows and these docs current; implements itself only when the owner asks ("claude implement…", "claude only now") |
| Copilot (Herdr workers) | Implements on its own branch / worktree, tests, commits, pushes, opens the PR, enables auto-merge after all review threads are resolved, reports |

- **Copilot model**: Claude picks a [worker tier](agent-workflow.md#copilot-worker-tiers) per task. Reasoning effort
  is low unless the tier specifies otherwise; `-Model` and `-Effort` override the tier. Check the new worker's
  status bar shows the intended model; an unknown model ID falls back to Copilot's default.
- **Transport**: every new Copilot task is a Herdr worker started by
  [`tools/herdr/herdr-task.ps1`](../tools/herdr/herdr-task.ps1) with
  `new <branch> -Repo (Get-Location).Path -Base origin/master -Tier <tier>` from the main checkout
  (Copilot with `--allow-all`). [`tools/herdr/models.json`](../tools/herdr/models.json) defines the model options;
  the owner's skill copy is kept in sync.
  Brief file in the worktree, `send` it, `send` corrections or
  "progress?", `read` without interrupting, `wait`, `close` after the merge. After the first `send`, `read`: a
  "Do you want to run this command?" box means the worker lacks `--allow-all` (restart it with `--resume=<session>`).
- `copilot --allow-all --model gpt-6.2-sol --reasoning-effort low -i '…'` in a terminal tab is the standard-tier
  fallback; nobody but the owner can type into it. Never two agents on the same branch / folder.
- Herdr transport: the CLI talks JSON over a local socket to the Herdr server; the server types into the worker's
  terminal and reads its screen; status is inferred (a prompt can report "stalled" for a few seconds after a restart
  although the text arrived).
- Watch loop (owner rule, 1 Dec): right after `send`, start `pwsh -NoProfile -File tools/herdr/watch-worker.ps1 -Branch <branch>`
  as a background shell command. It lives only as long as that Claude session and checks every five minutes, nudging
  idle, done, or blocked workers. On merge it exits and wakes Claude in the same chat to report the result and brief
  the next task to a new Herdr worker. Stop and ask the owner when the next task is a judgment call.


### 2a. Conflict check before every new task (and before pushing)
**Start from the latest master, always.** Every new task (worker, session or my own PR) begins with `git fetch origin`
and a new branch from it: `git switch -c <branch> origin/master` (or start the Herdr worker as above).
A reused worker worktree also switches to a fresh branch from `origin/master`; never start a task on a stale local
`master` or on the previous task's branch. Every brief and every `send` of a new task says this as its first step.

**One open PR at a time; rebase right before opening it** (owner rule, 2026-11-22).
- Don't open a new PR (mine or a worker's) while the previous PR is unmerged.
- The next task waits in its branch (local commits only, no PR); after the active PR merges it is rebased on the latest origin/master and only then opened.
- Workers may build in parallel locally but hold their PR. Claude releases the next one when
  `gh pr list --state open` is empty.
- Right before opening:
  1. `git fetch origin; git rebase origin/master`.
  2. Run `sync` again (`d#`) and bump `i#` once on top of master.
  3. Run `check` and all tests.
  4. Push, with `--force-with-lease` if the branch was pushed before.
  5. Open the PR; enable auto-merge after review feedback is addressed and all threads are resolved.
- PRs that are already open are not changed.

**Every comment on a PR is fixed before it merges:** Claude review findings of every severity,
Copilot reviewer comments, and owner comments. Give each fix its own commit, reply on the thread
with that commit, and resolve it. If a comment is wrong, reply with the reason and ask Claude;
never silently resolve it. Keep auto-merge paused while any review thread remains unresolved.

Before starting a new task (a worker, a session or my own PR) and again before pushing, check it against **all work
in progress**: open PRs (`gh pr list --state open` + `gh pr view <N> --json files`), every Herdr worker's branch and
brief (`herdr agent list`, `git -C <worktree> diff --name-only origin/master...`), queued briefs and the private backlog
"in progress" rows.
1. **Files:** list the files the new task will touch; no overlap with any in-progress task. Generated files count
   through their sources (`flows.json` ← every `NN` / `lib/` source).
2. **Areas:** no two tasks change the same node, lib area, scenario file, workflow or deploy tool, even in different
   files (e.g. grid: `01`, `63`, `lib/grid`, `grid-*.yml`).
3. **Shared counters / lists** (`d#`, `i#` in `tools/infra-version.json`, private status excluded):
   allowed in parallel, but the later PR must `git merge origin/master` and re-run `sync` / the `i#` bump before it
   merges; say so in the brief.
4. **Dependencies:** the task must not need an unmerged result (e.g. G2 after G1) and must not change something
   another task relies on (deploy tool, test harness, required check names).
5. **Live GX:** at most one task that deploys or needs a manual apply in flight at a time.
If any check fails: queue the task after the conflicting one (write the brief, send "Queued: after #N …"), or narrow
its scope; never start it in parallel. State the result in one line when starting: "Conflict check: none (files …)"
or "Queued after #N (overlap: …)". The rule applies to docs PRs too: a PR whose files overlap an open PR waits.

## 3. Owner's rules (standing)

- Pin external GitHub Actions and reusable workflows to full 40-character commit SHAs with exact release-version comments; leave local `./` references unchanged.

1. **English everywhere**: chat, code, comments, docs, commits, PRs, reviews.
2. **Every answer that gives next steps names the branch**: last line `Branch: <name> (…)`.
3. Follow the [coordination protocol](https://github.com/vzakusylo/victron-private/blob/main/planning/coordination/protocol.md). Before starting work here, the task owner must commit and push the ACTIVE assignment to the [private backlog](https://github.com/vzakusylo/victron-private/blob/main/BACKLOG.md) and verify it on remote main. Workers confirm the claim directly or through the owner. Report changes to that owner. Keep assignments and evidence private.
4. **Branches and PRs**: each change on its own branch from fresh `origin/master`, PR into `master`, then
   `gh pr merge <N> --auto --merge` only after review feedback is addressed and every thread is resolved.
   PRs merge with a merge commit. A branch is rebased on `origin/master` right
   before its PR opens (§2a); after that, merge `origin/master` in if master moved. Only one PR is open at a time
   (§2a). `master` is protected: required checks `check`, `tests`,
   `secret-files`, `review` (Claude review with a verdict gate), `scenarios` (Test GX).
5. **Commits and pushes by Claude only when the owner asks in that session** (owner's global rule); no
   `Co-Authored-By: Claude` trailer. The permission system enforces this: a refused push is a question for the owner.
6. **Flow changes**: edit the `NN` source or its `lib/` file, `node tools/flows.js sync` (bumps `d#`), `check`, unit
   tests; never hand-edit `flows.json`. A unit test for every changed decision, failing without the change.
   **Infrastructure changes** (including the agent docs listed in `CLAUDE.md`) instead bump `i#` once per PR with
   `node tools/infra-version.js bump "Short description"`; verify with `node tools/infra-version.js check`. A PR that
   changes both scopes bumps both counters. Pure docs and backlog changes need neither bump.
7. **Test GX**: production sources are not changed in Test GX work; a found bug is `expected_fail` with a reference and
   gets its own PR. New scenario files go into the `files` matrix of `test-gx.yml`.
8. **Deploys**: a green Test GX on a master push deploys automatically (env `victron-gx-auto`), including a verified full pass reused for the identical Git tree. Manual: dry run, then
   apply, each approved by the owner in Actions (a chat "approve" is not a GitHub approval). A dry run that stops on
   Live drift from the recorded Git deployment is a safety stop. Review the `node-id field` report,
   keep wanted differences in Git, and use manual `overwrite_drift` only if replacement is approved.
   Apply outside a DHW cycle (a redeploy can clear the controllers' in-memory state).
9. **Live GX, secrets, real backups**: no access without an explicit owner request in that session; read-only access
   when the task says so. Real backups and keys never enter the repo or the Docker image.
10. **Reviews**: first line the verdict (safe to merge / needs changes / nothing to check); what was checked
    (CI, review verdict, tests, diff); findings by severity (all fixed before merge);
    numbered steps with done criteria; last line `Branch:`. Review comments for Copilot are posted on the PR
    (`gh pr comment`), then the worker is told to read them.
11. **Grid control first**: the energy controller (grid setpoint, DVCC, VE.Bus limit, HV protection, export guard,
    tariff budget) is the most important part; nothing else may delay or break it. Grid refactoring waits for its
    Test GX gate (G0 in `docs/node-red-refactoring-plan.md`).
12. Destructive or outward-facing actions (deleting branches / data, posting, deploying, admin merges) need the owner's
    explicit yes in chat for that action.

## Feature flags

Ship new features and behavior changes behind a registered flag, default off. State the flag ID and checks in the PR.
Enable only after those checks pass on about 24 hours of live data, via the Feature flags page or `set_feature_flag`,
with a reason. The owner or Claude may toggle flags without further approval; the Omarchy monitor follows the
[monitor rules](gx-omarchy-verification.md#monitor-decisions). Other GX writes still require the owner.
Only the owner dashboard can override the 24-hour gate, via its explicit checkbox and a reason; MCP cannot.
Remove the flag and old path in a later cleanup PR once stable.

### Feature flag contract in CI

Register each flag in `lib/feature-flags.js` with `id`, `title`, `description`, `default: false`, `createdAt`,
and a nonempty `checks` array of `{ metric, criterion }` entries. Call `featureEnabled` directly with a registered
string literal or a template literal without substitutions. `node tools/flags-check.js` rejects indirect references,
nonliteral IDs, and unregistered IDs in flow function sources and their libraries. Outside the registry source, it
also rejects literals equal to `featureEnabled`, including when stored in a variable. This lint catches accidental
misuse; it is not a security boundary.
For each gated behavior, use `assertFlagOffMatchesMaster` from `tests/flag-contract.js` with a deterministic replay
and a checked-in golden from a named master commit before the gated change. Compare observable outputs and writes,
not internal state alone. The journal tests preload flags ON and verify that missing or invalid journal data leaves them OFF.

## 4. Self-improvement rule

When something in the process costs time or goes wrong (a blocked agent, a wrong model id, a stuck deploy, a manual
relay, a repeated question, a review finding that a rule would have prevented):
1. Fix the immediate problem.
2. In the same session, update the rule where it belongs: `CLAUDE.md` (short), this guide (full),
   `docs/agent-workflow.md` (Claude ↔ Copilot loop), `.github/copilot-instructions.md` (Copilot side), a skill script,
   or Claude's memory; use a small docs PR after the owner's go for the push and enable auto-merge after review.
3. Send material process changes to the task owner for the [private operations log](https://github.com/vzakusylo/victron-private/blob/main/planning/coordination/operations.md).
4. Remove rules that turned out wrong instead of stacking exceptions.

## 5. Documenting what is going on

- The task owner records material decisions once in the [private operations log](https://github.com/vzakusylo/victron-private/blob/main/planning/coordination/operations.md).
- [private backlog](https://github.com/vzakusylo/victron-private/blob/main/BACKLOG.md) for task status and operational evidence.
- Each PR description says what changed, what was tested, what is not verified.

## 6. Known pitfalls

- A function node redeploy clears its context; an inject with "once" does not re-fire.
- `flows.json` is ~1 MB: grep the `NN` sources and `lib/` instead.
- The fixture test compares new dotted strings with committed `HEAD`: it fails until the change is committed.
- Test GX runs ~67 min (slowest file); scenarios run at their faketime rate; T1 is shortening this.
- `claude-code-action` does not run on a PR that changes `claude-code-review.yml` itself: such a PR needs an owner
  (admin) merge.
- PowerShell adds CR to piped scripts; on the GX pipe with `tr -d '\r'`. BusyBox lacks some options (`head -c`).
- Large file transfers PC → GX stall: let the GX compute and return summaries, or fetch from GitHub by commit.
