# Handoff: victron main point (main2 -> main3), 12 Dec 2026

## Rules (owner)
- Read CLAUDE.md + docs/claude-operating-guide.md. Never commit/push/open PRs unless the owner asks in that session; no Co-Authored-By trailer. English everywhere.
- Pattern: Herdr Copilot worker implements -> Astra reviews the PR -> worker fixes findings -> wait for ALL checks green -> `gh pr merge N --auto --merge`. No required checks: auto-merge merges at once, so enable only when green. One open PR at a time.
- Never let a PR change .github/workflows/claude-code-review.yml (the review job then skips and fails with "wrote no verdict").
- Live GX/Omarchy changes only on explicit owner request.

## Model roles (owner decision 12 Dec)
- Astra (gpt-6.2-astra, Foundry): plans + reviews, text only, via `~\.claude\skills\herdr-worker\astra-ask.ps1`. Keep input < 400k chars; for PR reviews diff without flows.json and tests/package-lock.json.
- Workers: Luna on Foundry (`herdr-task.ps1 new <b> -Foundry gpt-6-luna`, needs astra-proxy.py on 127.0.0.1:8787) or Sol via Copilot (`-Tier standard`, `-Tier hard` for live control). Foundry sol/astra cannot drive tools.
- Worker script: tools/herdr/herdr-task.ps1 (new/send/read/wait/close). If close leaves only .copilot-* files: `herdr worktree remove --workspace <id> --force`.

## In flight at handoff
1. PR #297 perf-attribution: DONE after handoff. Astra review (docs/perf/astra-review-pr297.md) posted, fixed in 39182cc + 602dd11 (parsed await boundaries pause tracing in every async node), all checks green, merged c1eb268, worker closed.
2. 24 h memory capture on the GX: perf-baseline.js run d06cea74d7854830bba5f4bdc52fb43c, started 2026-12-12 08:14 UTC, ends ~13 Dec 08:14 UTC. Then fetch (`node tools\gx\perf-baseline.js --fetch <id> --output gx-memory-24h.jsonl`, GX_SSH_HOST/GX_SSH_KEY_PATH set) and run tools\gx\memory-trend.js (docs/perf/memory-2026-12-06.md). Outputs stay out of the repo. Item PERF-MEMORY-2.
3. NR1-CALL-RATE-VERIFY + PERF-HEAVY-CONTROLLERS: thresholds < 6 calls/s, < 5 % core, report ms/call (docs/perf/nr1-call-rate-verify.md). First 10 min: Node-RED 26.1 % of one core, RSS 161 MiB mean, no swap, admin TTFB p50 217 / p95 356 ms; GX load 6.6, 74 MB free. SolaX node 61 % elapsed share (mostly awaited Modbus over bad Wi-Fi), node 01 30 % = real CPU candidate. Re-measure after #297 deploys.

## Done in main2's session
- Device backups: PRs #289, #290, #294 (docs/device-backups.md). Scripts installed on GX, Omarchy, Pi Zero 2; Venus Pi offline (old script). restic Google Drive run OK.
- GX upload root cause: GX Wi-Fi -82 dBm, bulk TCP stalls to any host. Fix is physical (repeater/cable). Same breaks F7 offload.
- DBUS-CRASH: PR #295 merged (d#310).
- Herdr cleanup done; public-scrub worktree kept on owner request.
- Antigravity CLI installed and signed in; Herdr test workspace agy-test waits on the first-run Terms screen (owner must answer).

## SolaX (session "Soalx inverter connection")
Merged #291, #292, #293, #296 (d#307-d#311). Not started: SX1 24 h capture, SX3 grid interaction doc, SX4 battery-emulator status, SX5 control design doc, SX6 supervised bench write (needs owner yes), SX8 optional D-Bus/VRM device.

## Open backlog / next
- Post-deploy health WARN since d#307 (not investigated).
- BACKLOG.md section 2 and Priority 1 rows 1-5 are stale.
- Owner-blocked: MONITOR-24H, TESTGX-HEAVY-LOAD captures; owner to-dos: PC nightly backup task, GX Wi-Fi/cable, manual GX backup, copy script to Venus Pi.
- PR #298 perf-gridlive-encode open (brief: worker-brief-perf-gridlive-encode.md).
