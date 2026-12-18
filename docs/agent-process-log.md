# Agent process log

Historical process events follow. Use the [private backlog](https://github.com/vzakusylo/victron-private/blob/main/BACKLOG.md) for new decisions and operations.

| Date (UTC) | Event | Change / outcome |
|---|---|---|
| 2026-12-18 | Coordination v1 | Private assignments precede public work. The task owner records status. |
| 2026-12-07 | Herdr workers can request help and get status prompts | The loop reports new `NEED-CLAUDE:` lines and asks quiet workers for status. Workers enable auto-merge after the review gate; the loop is the fallback. |
| 2026-12-01 | The Herdr watch loop was run by hand for #216–#219, nudging idle workers until each PR merged | Recorded the owner rule and added `tools/herdr/watch-worker.ps1`. |
| 2026-11-25 | Copilot worker model and reasoning effort are selected by task tier | Checked in the Herdr launcher and tier definitions; documented low effort by default, overrides, and the startup model check in #190. |
| 2026-11-24 | D-R12 split into the D-Bus pin (#180) and heat-pump startup behavior | Check the module pin independently of the restart policy; only use the short settle when telemetry rules out defrost and the last readings do not show recovery. |
| 2026-11-24 | Two whole-flow applies (45437790670 and 45440186849) stopped before writing with `write EPIPE`. The likely cause was Node 20 reusing an admin socket after a gap longer than the 5-second keep-alive timeout. | Disabled socket reuse and added a live-revision guard before any POST retry. |
| 2026-11-24 | The first automatic whole-flow deploy (45406703938) stopped on drift hidden by the old per-node tool: six input `name`/`onlyChanges` settings and group/flow order | Adopted the GX values into Git, accepted drift already matching the target, and ignored layout order. |
| 2026-11-24 | The per-node GX deploy planner stopped on new field kinds four times | Replaced the planner with whole-flow deploy behind a drift gate. Replays use both fake and isolated real Node-RED APIs. |
| 2026-11-24 | Dry run 45352055641 stopped on an unnamed `socket hang up` | GX admin API reads now retry transient failures, and final failures name the request; writes are not retried |
| 2026-11-23 | Dry run 45265105379 passed planning but stopped in GX-side apply validation | Replay both `compare.js --plan` and the `deploy.js` dry run against a fake admin API before shipping deploy-tool fixes |
| 2026-11-23 | Successive wiring stops in the GX deploy planner | Replay the full offline plan until it is written before shipping a deploy-tool fix; if an unrelated guard blocks it, report the exact stop instead of widening that guard |
| 2026-11-23 | Dry run 45221077361 reached an addition blocker after removals passed | Run the full offline `compare.js --plan` path with both opt-ins, not just an individual planner stage |
| 2026-11-23 | Manual GX dry run 45184915777 rejected the air-quality function's trailing output removal | Allow dropping only trailing outputs wired exclusively to approved removals; keep the existing checks on surviving outputs |
| 2026-11-23 | Manual GX dry run 45160118243 rejected group membership that differed only in order | Compare affected layout group members as sets and restore target order for surviving members; add and link the [generic Herdr workflow guide](herdr-workflow.md) |
| 2026-11-23 | Added the Claude review token project skill | The owner can rotate the GitHub Actions secret from a private terminal without pasting the token into chat or a command line |
| 2026-11-23 | The GX dry-run planner rejected an explicitly approved Victron input removal (run 45146745099) | Allowed read-only Victron input removals without widening additions; checked layout membership cleanup offline |
| 2026-11-23 | Master Test GX flake (run 45119354024) blocked the d#220 auto-deploy | Added a bounded retry for the emulator's initial MQTT connection |
| 2026-11-22 | NR3 local Test GX startup used the default Compose project: `up.ps1` does not use `TEST_GX_COMPOSE_PROJECT` and ran its volume-removing startup | Updated the Test GX skill to use explicit `docker compose -p` with a unique project on shared hosts, and never remove volumes |
| 2026-11-22 | Owner rule: address every PR comment, regardless of severity or reviewer | Fix in separate commits, reply with the fix, and resolve the thread; explain disputed feedback and escalate to Claude. Auto-merge waits for all threads to be resolved. Documented in #148. |
| 2026-11-22 | Owner rule: one open PR at a time; rebase the branch on the latest `origin/master` right before opening its PR (re-sync d#, one i# bump on top), merge commits for merging | `CLAUDE.md`, `docs/claude-operating-guide.md` §2a and §4, `docs/agent-workflow.md`, `.github/copilot-instructions.md`; open PRs left unchanged |
| 2026-11-22 | Rule: every new task starts from the latest master (`git fetch origin` + new branch from `origin/master`), also in reused worker worktrees; briefs say it as step 1 | `docs/claude-operating-guide.md` §2a, `docs/agent-workflow.md` |
| 2026-11-22 | Investigation of repeated HP "mode NOT confirmed" mails (Herdr worker, read-only): weak cached read-back + no repeat cap; writers of mode / curve not coordinated | Owner chose option 1 then 2: HP-M1 (confirm + one mail per episode), HP-M2 (single writer with leases) in BACKLOG |
| 2026-11-22 | Rule: conflict check of every new task and push against all work in progress (open PRs, Herdr workers, queued briefs, BACKLOG) | `docs/claude-operating-guide.md` §2a, `docs/agent-workflow.md`; three workers in parallel (G1 / NR9 / T1b) checked by it |
| 2026-11-22 | Owner decision: infrastructure version `i#` for non-production functionality, next to the production `d#` | task I1, next in the plan and BACKLOG |
| 2026-11-22 | G2-SAFE deferred (decision): the grid worker found no source timestamps on the Victron inputs (cached values re-emitted every 5 s), so stale vs healthy-constant cannot be detected safely | Claude chose: no change to `01` now; G2-SAFE blocked in BACKLOG until a freshness design inside G2; expected_fails stay. Worker moved to the DST fold fix. |
| 2026-11-22 | P-R1 review of #103 done (Sonnet subagent): OK with Low findings | follow-ups T-R1a..c in BACKLOG |
| 2026-11-22 | Herdr server found not running; "Herdr server" scheduled task fails at start (0xC000013A) | Claude starts `herdr` in a Terminal-panel tab (`run_in_terminal`) and watches it with `read_terminal`; all six workers came back idle. Scheduled task still to fix. |
| 2026-11-21 | d#206 deploy dry run stopped on six new UTCP nodes | D1 adds a manual opt-in; automatic deploy still stops. Review caught a missing helper in committed-script extraction; the PowerShell runner test now covers extraction and upload. |
| 2026-11-21 | Claude operating guide written from Claude's memory notes; session-start checklist (incl. `herdr status`) and self-improvement rule | `docs/claude-operating-guide.md`, `CLAUDE.md` |
| 2026-11-21 | Herdr worker `w-testgx-faketime-2` blocked ~6 min on a Copilot permission prompt (`git fetch`) | `herdr-task.ps1` starts workers with `--allow-all`; worker restarted in its pane with `--resume`, progress kept (#102) |
| 2026-11-21 | Herdr adopted as the Claude ↔ Copilot transport (send / read / wait) | every new Copilot task is a Herdr worker (#101) |
| 2026-11-21 | Copilot model id was wrong (`gpt-sol-6.2` rejected; tabs ran on the default model) | exact id `gpt-6.2-sol` in docs, `~/.copilot/settings.json`, skill scripts (#100) |
| 2026-11-21 | Copilot "faketime" session ran ~550 AI credits without a push | stopped; work saved as a patch; restarted as a Herdr worker with a fuller brief |
| 2026-11-21 | PR #92 (review verdict gate) could not be reviewed by itself (`claude-code-action` refuses a PR that changes its own workflow) | owner admin merge; documented as a pitfall |
| 2026-11-21 | Grid control declared the top priority; refactoring plan with G0 test gate | `docs/node-red-refactoring-plan.md` (#96, #98, #99) |
| 2026-11-21 | Repo set up for Claude Code: `CLAUDE.md`, `AGENTS.md`, `.claude` settings + flows-check hook, skills, CODEOWNERS, review verdict gate, lib split | #91, #92, #93 |
| 2026-11-21 | One task file | `BACKLOG.md` single source, e2e cases merged in (#90) |
| 2026-11-20 | Auto-deploy after a green Test GX on master | #81, #83; `scenarios` required on master |
| 2026-11-20 | Roles: Claude plans and reviews, Copilot implements; auto-merge on every PR | owner rules |
