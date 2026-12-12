# Brief: SolaX push-only support, battery window, idle hold, history graph (branch `solax-push-only`)

You are already on branch `solax-push-only`, made from `origin/master`; `git fetch origin` and rebase if master moved.
Read `CLAUDE.md`, `docs/solax-inverter.md`, `77 SolaX inverter.js`, `lib/solax/*.js`, `78 SolaX inverter page.html`.
If you are stuck, unsure, or need a decision, print `NEED-CLAUDE: <question>` on one line and wait. Answer status
requests in one line.

## Owner's goals (12 Dec)
1. The SolaX is **only a grid-support helper that pushes to the grid**. The GX never commands charging.
2. Keep the SolaX battery between **60 % and 80 %**. SOC from the emulated LEAF pack may be wrong, so also use the
   **pack voltage** as a guard.
3. When there is no support to give, keep the inverter **ready and consuming little**, and stop the battery cycling
   seen overnight in the SolaX app: the battery charged ~190 W in bursts, alternating with ~130 W of consumption,
   all night (control On, GX decision "no command", inverter in Self Use doing this by itself).
4. A **history graph** on the SolaX page with **day navigation** (previous / next day, today).

## Do
1. BACKLOG.md: add task `SX9` (this brief, one row), set in progress with this branch.
2. Push only (`lib/solax/control.js`): remove every path that returns a positive (charge) target. Keep the push logic
   (deadband hold, 250 W steps, −500 W clamp, unwind on export). Delete the now-dead charge constants / guards and
   update tests (a test must prove no positive target is ever produced).
3. Battery window guards for push, named constants in one place:
   - push allowed only while `soc > 60` **and** battery voltage (at the inverter, `batteryV`) `> SOLAX_MIN_PUSH_V`;
     start value 370.0 V (LEAF 96s ≈ 3.85 V/cell ≈ 60 %); stop pushing (unwind to 0) below either.
   - add hysteresis: once stopped by the floor, allow push again only above 62 % and 372 V.
   - log the reason (existing `solaxDecisionDetail` reasons, e.g. `low SOC`, `low battery voltage`).
4. Idle hold (stops the Self Use charge/discharge cycling, battery ready): when control is `On`, telemetry is fresh,
   use mode is Self Use and the decision is "no push", send the same lease command with **0 W** target every 10 s
   (mode 1, 30 s duration / timeout) instead of releasing. In remote power control with 0 W the inverter neither
   charges nor discharges. Release (13 zeros) only when control goes Off / Test, telemetry is stale / offline, or the
   use mode is not Self Use. Charge above 80 % is therefore never commanded; document that the owner keeps the
   inverter's own charging limited (Self Use charging only happens when the GX is not holding).
   Note in `docs/solax-inverter.md`: a true low-power "wait" state of the inverter is NOT implemented; it needs a
   supervised device test (Manual / stop mode switching writes EEPROM settings and blocks remote control, see SX6
   run 4). Add that as backlog item `SX10` (owner + Claude bench test), do not write any other register.
5. Write allow-list stays: FC16 at 0x7C, count 13, target in [−500, 0]. Update the protocol test: positive values
   are now denied too.
6. History graph:
   - In the node, append one sample per minute (the same values as the per-minute log line: grid V/A, inverter W,
     battery V/A/W, SOC, remote mode, target/real W, decision W, grid measured/budget W) to a daily JSONL file
     `/data/home/nodered/grid-control-config/solax-history/YYYY-MM-DD.jsonl` (local date). Keep 31 days, delete
     older files once a day. Use small async writes, never block; add the folder to `lib/storage-health.js` if that is
     the pattern, and follow how other nodes store history (look for existing history / chart nodes first and reuse
     their storage and chart approach, e.g. heat-pump history 36 / 38 / 57 / 58).
   - Page `78 SolaX inverter page.html`: a chart of battery W, inverter W, SOC and battery V (second axis) and the
     GX target W for one day, with buttons ◀ previous day, Today, next day ▶ and the date shown. The page asks the
     node for a day (`msg.topic = 'solax-history'`, `payload.date`), the node reads that file and returns the points.
     Use whatever chart library the other pages already use; no new CDN or npm dependency.
7. Tests: unit tests for push-only, SOC / voltage floor with hysteresis, idle 0 W hold vs release cases, allow-list,
   history sample format, day-file naming, 31-day retention, day request handling. Update the Test GX scenario
   `solax-inverter.yml` for: idle hold writes 0 W every 10 s; low SOC → no push; Off → release.
8. Docs: `docs/solax-inverter.md` (push only, window, idle hold, graph). `node tools/flows.js sync`, `check`, bump
   `d#`; `node tools/infra-version.js bump` if you touch tools / tests / workflows. All unit tests.

## Review and delivery
- Before opening the PR, ask Astra to review the final diff and act on real findings:
  `& "$HOME\.claude\skills\herdr-worker\astra-ask.ps1" -Question "Review this SolaX change for safety bugs (writes to the inverter, sign, guards, lease), correctness and missing tests." -Diff origin/master..HEAD`
  Put what Astra said and what you changed in the PR body.
- Push, open a PR into `master` titled "SolaX: push-only support, 60-80 % window, idle 0 W hold, history graph".
- Address review feedback, resolve threads, and when all checks are green enable auto-merge:
  `gh pr merge <N> --auto --merge`.
- Do not connect to the real inverter or the GX, do not deploy, no secrets / private IPs in files, no force-push
  except `--force-with-lease` after the rebase right before opening the PR, do not commit `.copilot-*` files.
- Report: files, tests, Astra findings, PR number, branch.
