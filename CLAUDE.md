# CLAUDE.md: working in this repository

Node-RED control for a Victron Cerbo GX (Venus OS): battery / grid control under Norwegian capacity tariffs, a Tuya
heat pump with boiler (DHW), room sensors and the dashboards. The live GX runs `flows.json`; everything else is source,
tools, tests and docs. `camera-ai/` is a separate project with its own README and PLAN.

## Start of every session (before any work)

Follow the [coordination protocol](https://github.com/vzakusylo/victron-private/blob/main/planning/coordination/protocol.md). Before starting work here, the task owner must commit and push the ACTIVE assignment to the [private backlog](https://github.com/vzakusylo/victron-private/blob/main/BACKLOG.md) and verify it on remote main. Workers confirm the claim directly or through the owner. Report changes to that owner. Keep assignments and evidence private.

See [Development and rollout](docs/dev-process.md) for the end-to-end process.

1. `git fetch origin`; master tip and `d#` / `i#` (`node tools/flows.js version`); what the GX runs (last Deploy GX code run).
2. Open PRs and checks: `gh pr list --state open`, `gh pr checks <N>`.
3. From a managed Herdr session, check assigned workers only. Otherwise ask the assigned task owner for a brief update.
4. Report blockers and changed decisions. Avoid repeated logs and duplicate polling.

Full rules (from Claude's memory and the owner's decisions): **[docs/claude-operating-guide.md](docs/claude-operating-guide.md)**.
**Self-improvement:** when the process costs time or fails, fix it, then update the rule (this file, the guide,
`docs/agent-workflow.md`, `.github/copilot-instructions.md`, a skill or memory) in the same session and add a line to
the [private operations log](https://github.com/vzakusylo/victron-private/blob/main/planning/coordination/operations.md) through the assigned owner.

## Where things are

| Path | What |
|---|---|
| `NN Name.js` / `NN Name.html` (root) | Source of every function node / dashboard template. **Edit these, never `flows.json` by hand.** |
| `NN Name.init.js` | The node's "On Start" code |
| `NN Name.stop.js` | The node's "On Stop" code |
| `lib/heat-pump/*.js`, `lib/grid/*.js` | Pulled in by `// #include lib/…js` at build time (`tools/includes.js`): same scope as the node, not modules. A library may serve multiple sources only with `//! @shared` in its header. `//!` header lines are not embedded. |
| `flows.json` | Built from the `NN` sources by `tools/flows.js sync`; the tab label carries the version `d#<n>` |
| `tests/*.test.js` | Unit tests (`node:test`); `tests/harness.js` loads a node with fake `flow` / `context` |
| `tools/flows.js` | `sync`, `check`, `bump` |
| `tools/test-gx/` | Test GX: Venus simulator + Node-RED in Docker, scenario runner, `scenarios/*.yml` |
| `tools/gx/`, `scripts/gx-*.ps1` | Deploy tooling (compare, gate, deploy) |
| [`docs/gx-access-paths.md`](docs/gx-access-paths.md) | GX access paths and VPN troubleshooting |
| `tools/rpi-venus/` | Venus OS test Pi 4 (not the live GX): 4 GB card image build and setup scripts; see [`docs/rpi-venus-pi4.md`](docs/rpi-venus-pi4.md) |
| `.github/workflows/` | `check`, `pr-tests`, `test-gx` (scenarios), `claude-code-review`, `deploy-gx-code`, `deploy-victron` |
| `config/` | Device configs and install notes (serialbattery, MultiPlus) |
| `docs/` | How things work (design, deploy, Test GX). `docs/archive/` = old handoffs, read only |
| [private backlog](https://github.com/vzakusylo/victron-private/blob/main/BACKLOG.md) | Active assignments, status and links to briefs, plans and checks |

Big nodes: `40 Heat pump automations.js` (header, state, load, ui, tick; the parts are in `lib/heat-pump/`: `curves`,
`heating-decide`, `dhw-helpers`, `dhw-tick`, `heating-tick`, `kick`) and `01 Battery + Grid Controller.js` (main flow;
`lib/grid/constants`, `lib/grid/helpers`). Read the header comment of the node first: it lists every `d#` change.
A lib edit is a change of that node: `sync` bumps `d#` and it deploys like any flow change.

## Commands

```powershell
node tools/flows.js sync          # after editing NN sources: rebuild flows.json, bump d# once
node tools/flows.js check         # sources and flows.json in sync (CI runs this)
node tools/flows.js version       # d#N · i#M
node tools/infra-version.js bump "Short description"  # once per infrastructure branch; optional PR number after description
node tools/infra-version.js check # compare against the merge base with origin/master
npm ci --prefix tests --ignore-scripts # install the pinned D-Bus driver for the transport regression
node --test "tests/*.test.js"     # all unit tests
node --test tests/heat-curve-follow.test.js   # one file
.\tools\test-gx\up.ps1 -Sim emu   # local Test GX stack (Docker); .\up.ps1 -Down to stop
node tools/test-gx/run-scenarios.js --file heating-review.yml   # scenarios of one file against the local stack
```

## Rules

1. **Every flow change:** edit the `NN` source, `node tools/flows.js sync` (bumps `d#`), `check`, unit tests. Never
   hand-edit `flows.json`. If `master` moved, merge it, `sync` again.
2. **A unit test for every new or changed decision.** Pure decisions (e.g. `heatDecide`) are tested directly; behaviour
   through `tests/harness.js` with ticks. A test must fail without the change.
3. **Branches and PRs:** every change on its own branch from a fresh `origin/master`, in its own worktree, PR into
   `master`. Workers address all review feedback, resolve every thread, and enable auto-merge on the green,
   ready PR with `gh pr merge <N> --auto --merge`. Claude's Herdr loop is a fallback; never merge manually.
   `master` requires `check`, `tests`, `secret-files`, `review`,
   `scenarios`. Never push to `master` directly; merge commits. **One open PR at a time:**
   rebase the branch on `origin/master` right before opening its PR (force-with-lease only for that); see the
   operating guide §2a.
4. Only the task owner writes private status. Record acceptance and required live checks before DONE.
5. **Deploys:** a green Test GX run on a master push deploys that commit to the live GX automatically
   (`deploy-gx-code.yml`, env `victron-gx-auto`). Manual: Actions → Deploy GX code, dry run then apply, owner approval.
   The whole-flow deploy stops on drift from the recorded common Git baseline. Review field names with
   `tools/gx/compare.js`; use the manual-only `overwrite_drift` only after the owner approves replacing the drift.
6. **Live GX, secrets, real backups:** never touch without an explicit owner request. Real backups and keys stay outside
   the repo and the Docker image. `secret-files` CI blocks private hosts / keys.
7. **Test GX work does not change production sources.** A bug found by a scenario is marked `expected_fail`; the fix gets
   its own PR. New scenario file → add it to the `files` matrix in `test-gx.yml` (a unit test checks this).
8. English in code, docs, commits and PRs.
9. Owner's own rules (in the owner's global CLAUDE.md) win: e.g. commits / pushes only when asked in that session.
10. **Every infrastructure change bumps `i#` once per PR:** `tools/`, `scripts/`, `.github/workflows/`, `tests/`,
    `.claude/skills/`, `CLAUDE.md`, `docs/claude-operating-guide.md`, `docs/agent-workflow.md` and
    `.github/copilot-instructions.md`. Production-only and other docs-only changes (including the historical `BACKLOG.md`) do not
    bump `i#`. `sync` still changes only `d#`. If a concurrent bump lands, merge master, keep its ledger history,
    and regenerate your single bump.

## Record every action

For hands-on work on the GX, its network or connected devices, record each action in the private task log in the same
session: what was connected to what, why, the exact terminal commands, measurements (including failed ones), the result
and how to undo it. Save reusable commands as scripts next to the log and update the task status. This repository is
public: never put addresses, network names, passwords, tokens or raw captures here. Addresses and secrets that the
work needs may be recorded in the private repository only.

## Agents

Claude plans, reviews and may implement when the owner asks; GitHub Copilot CLI implements from a brief file.
Claude picks a [Copilot worker tier](docs/agent-workflow.md#copilot-worker-tiers) per task with
[`tools/herdr/herdr-task.ps1`](tools/herdr/herdr-task.ps1) and `new <branch> -Tier <tier>`. The repo's
[`tools/herdr/models.json`](tools/herdr/models.json) defines the tiers; the owner's skill copy is kept in sync.
New workers use low reasoning effort unless the tier specifies otherwise;
`-Model` and `-Effort` override the tier. One agent per worktree. Copilot's rules: `.github/copilot-instructions.md`.
Every report ends with the branch name.

**Every new Copilot task runs as a Herdr worker** (since 2026-11-21), so Claude can send corrections and ask for
progress instead of the owner relaying text:
1. `herdr status` must say `running` (else start `herdr` in its own terminal; never restart a running server without
   the owner: it kills all workers).
2. From the main checkout, run `.\tools\herdr\herdr-task.ps1 new <branch> -Repo (Get-Location).Path -Base origin/master -Tier <tier>`
   → worktree `~\.herdr\worktrees\victron\<branch>`,
   Copilot **with `--allow-all`** as agent `w-<branch>`. Check the status bar shows the intended model; an unknown
   model ID falls back to Copilot's default. Without `--allow-all` the worker stops at a
   permission prompt for every command and nobody can answer it through the harness (21 Nov: a worker waited 6 min on
   `git fetch`). Check the first `read` after `send`: a "Do you want to run this command?" box means it was started
   without it; close and start it again with the current script.
3. Write `.copilot-brief-<branch>.md` in that worktree (goal, context, steps, tests, delivery: PR, review fixes
   and auto-merge). Include: "If you are stuck, unsure, or need a decision, print `NEED-CLAUDE: <question>`
   on one line and wait. Answer status requests in one line."
4. `herdr-task.ps1 send <branch> "Read .copilot-brief-<branch>.md and do all of it."`; later `send` for corrections /
   "progress?", `read <branch>` to look without interrupting, `wait <branch>` until idle / blocked.
5. Right after `send`, Claude starts `pwsh -NoProfile -File tools/herdr/herdr-loop.ps1 -Workers <branch>` in the
   background, without `-NoAutoMerge`. It asks quiet working workers for status and exits on `HELP` and other
   actionable events. Claude answers via `herdr-task.ps1 send` or asks the owner, then restarts the watcher
   while work remains. The loop enables auto-merge as a fallback for green ready PRs with no unresolved
   threads and an idle, done, or absent worker.
6. After the PR merges: `herdr-task.ps1 close <branch>`.
The owner's `herdr-worker` skill (`~\.claude\skills\herdr-worker\`) also provides the launcher. A plain
`copilot --allow-all --model gpt-6.2-sol --reasoning-effort low -i 'Read <brief> and do it'` in a terminal is the
standard-tier fallback when Herdr is not available; then nobody can type into it except the owner.

Project skills (`.claude/skills/`): `ship-pr` (sync, test, backlog, PR, review before auto-merge), `test-gx-local` (Docker
scenarios), `deploy-gx` (dry run, GX-only lines, apply, confirm), `victron-status` (live status via MCP), `gx-reach`
(GX reachable + NR1 baseline command), `claude-review-token` (owner-run rotation of the Claude review secret), `loop-token` (rotate the Windows dev loop's GitHub token: Claude prepares the page, the owner generates and pastes it into `tools/dev-loop/rotate-token.ps1`; loop cycles failing with "error connecting to api.github.com" can mean a bad token). Only the Windows loop runs, never the Omarchy one.

The `review` check fails when the Claude review finds a failing test or a High / Critical problem (verdict gate in
`claude-code-review.yml`); fix it and push, or comment `@claude review` to re-run. `.github/CODEOWNERS` requests the
owner's review on live-control, CI and deploy files.

## Gotchas

- `flows.json` is ~1 MB: search it with `node tools/flows.js` or grep the `NN` sources instead.
- The fixture test compares new dotted strings with committed `HEAD`; it fails until a change is committed.
- Test GX takes ~70 min (slowest file); scenarios run at their `faketime` rate (`@… x60`).
- Files in `docs/archive/` and the `*-handoff*.md` docs are history, not current instructions.
