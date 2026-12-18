# Historical backlog

Follow the [coordination protocol](https://github.com/vzakusylo/victron-private/blob/main/planning/coordination/protocol.md). Before starting work here, the task owner must commit and push the ACTIVE assignment to the [private backlog](https://github.com/vzakusylo/victron-private/blob/main/BACKLOG.md) and verify it on remote main. Workers confirm the claim directly or through the owner. Report changes to that owner. Keep assignments and evidence private.

[Briefs](https://github.com/vzakusylo/victron-private/blob/main/planning/coordination/briefs.md) · [Plans](https://github.com/vzakusylo/victron-private/blob/main/planning/coordination/plans.md) · [Operations and checks](https://github.com/vzakusylo/victron-private/blob/main/planning/coordination/operations.md)

The material below is an archive. Its statuses and instructions are historical. Use the private board for current work.

## Historical workflow

- Claude plans, controls and reviews; Copilot implements (code, conflict fixes, pushes, PRs). See
  [docs/agent-workflow.md](docs/agent-workflow.md) and [.github/copilot-instructions.md](.github/copilot-instructions.md).
- One Copilot per branch / worktree, never two on the same folder.
- One open PR at a time, from a fresh `master`. Address review feedback and resolve threads before auto-merge.
  `master` requires `check`, `tests`, `secret-files`, `review` and `scenarios`.
- Production `flows.json` and `NN *.js` stay in sync (`node tools/flows.js sync`, `check`); every flow change bumps `d#`.
  When `master` moves, merge it into the branch, rebuild `flows.json` with `sync` and bump again.
- Unit tests for every decision; e2e cases go to section 7 of this file.
- Ship new behavior behind a default-OFF flag. Enable only after reviewing roughly 24 hours of live checks, not just elapsed time. Run heavy analysis on Omarchy; keep time-critical control and hardware safeguards on the GX.
- `master` also requires `scenarios` (Test GX). A green Test GX run on a master push deploys that commit to the live GX
  automatically (env `victron-gx-auto`); manual deploys go through **Actions → Deploy GX code** (dry run, then apply),
  each approved by the owner.

## 1. Open pull requests

| PR | Branch | Task | State / next step |
|---|---|---|---|
| [#328](https://github.com/vzakusylo/victron/pull/328) | `codex/grid-perf-bench` | P0-01, P0-02 and P0-04 | Review and CI. Keep grid-stage-timing OFF pending baseline checks. |

## 2. Deploy

| Item | State |
|---|---|
| GX version | [GitHub apply report 49797270503](https://github.com/vzakusylo/victron/actions/runs/49797270503) recorded success for `b4f0e9a9` (d#328 · i#184). The live revision and flags remain unverified. |
| master | `d#329 · i#186` (`a5fd5e6c`, #327). |
| Next | Collect matched live evidence for [P0-03](#p0--node-01-performance-and-control-timing). Verify applied revision and flags; stage MONITOR-24H on Omarchy; check PERF-BLOCK-TIMING and PERF-GRIDLIVE-ENCODE acceptance; design G2-SAFE freshness; extend TESTGX-HEAVY-LOAD; commission SX7 dead-man; extend HP/DHW scenarios; clean up TUYA-PRIVATE-IDS; prove INFLUX-BACKUP restore; then decide PERF-OUTPUT-STAGE enablement. |

## 3. Production backlog

### P0 — Node 01 performance and control timing

**Highest priority · 2026-12-16 · [Offline evidence](#node-01-baseline-evidence-2026-12-16).**
P0-01 and P0-02 passed locally. Collect sanitized exports for P0-03 alongside offline work. Keep one PR
open at a time. P0 applies to diagnosing and resolving the performance risk. It does not imply a proven
live regression. Do not change device subscriptions, write timing or control thresholds to improve a score.

| Order | Task | Status | Depends on |
|---|---|---|---|
| P0-01 | Repair the chart benchmark | Verified locally on `codex/grid-perf-bench` (#328) | None |
| P0-02 | Make the mixed-load replay repeatable | Verified locally on `codex/grid-perf-bench` (#328) | None |
| P0-03 | Verify the live baseline and #298 result | INCONCLUSIVE. 8/8 captures, 5/8 setpoint checks passed. Historical workloads differ | Live identity, flags and Omarchy evidence |
| P0-04 | Account for the unmeasured controller time | Default-OFF timers merged in #328 (d#330). Trial paused before OFF baseline and 24 h ON collection | P0-02 |
| P0-05 | Fix the largest confirmed source of avoidable work | Pending evidence | P0-01 through P0-04 |
| P0-06 | Prove control and dashboard parity | Pending candidate | P0-05 |
| P0-07 | Decide rollout and record the result | Pending verification | P0-06 |

**P0-01 · PERF-GRIDLIVE-BENCH.** In `tools/perf/bench-gx-cpu.js`, supply the isolated encoder with
its timing helpers from `lib/grid/perf-blocks.js` when needed. Keep tracing disabled on both sides and
leave the full-node path intact. Add a regression test covering encoders before and after #308.
**Done when** `node tools/perf/bench-gx-cpu.js c1eb268b --grid-live` runs without the in-memory workaround,
compares identical plot bytes for both hours and reports helper and publication timings. Keep timing
thresholds out of unit tests.

**Local verification on 2026-12-16** — `codex/grid-perf-bench` from `356e3716`, Windows, Node 24.11.1,
d#329 · i#186. The CLI and regression test reproduced the missing `gridBlockStart` before the fix.
The fixture supplies timing helpers to the instrumented encoder. Both hours matched byte for byte against
`c1eb268b`. Mean ms/publication over 200 iterations fell from 4.4833 to 0.7122 for the helper and from
8.6244 to 1.6640 for the full node. This historical comparison spans multiple changes.

**P0-02 · PERF-GRID-REPLAY.** Turn the five-run fixture below into a repeatable benchmark using
`tests/harness.js` and the built node. Retain the original fixed-input case. Add a separate case with
refreshed battery telemetry, 250 ms CT bursts, 2 s decisions, over-tier load steps, stale inputs and hour
rollover. Report input counts, block calls, sync ms per simulated second and residual time per run.
**Done when** the original case yields 3,900 measured calls per run, repeated runs produce identical
commands and state transitions, and a test fails if the rollover case misses its hour-close path.

**Local verification on 2026-12-16** — Run `node tools/perf/bench-grid-replay.js` from the source root.
Append `fixed` or `mixed` to select one workload. Each JSON line covers one 600 s measurement after
600 s of warm-up. The five runs per case matched on a SHA-256 trace of ordered output commands and
selected control state transitions, including feedback phases and budget flags. The timing columns below
are medians in ms per simulated second. Calculate residuals before taking the median.

| Case | Calls/run | Commands/run | State changes/run | Sync | Residual |
|---|---:|---:|---:|---:|---:|
| Fixed | 3,900 | 0 | 0 | 0.23071 | 0.16656 |
| Mixed | 2,560 | 101 | 163 | 0.27326 | 0.15056 |

The original fixed case has no simulated device replies after warm-up. Use mixed to exercise writes.
It starts at 18:45 Oslo time, refreshes battery inputs every 10 s and echoes each channel's last write on
read-back. Each run had 120 over-tier seconds, 15 stale seconds from a 20 s CT gap and one hour close.
The mixed sync range was 0.22980–0.48583 ms/s. These synthetic values cannot establish live savings.
The regression test rejects a missing hour close. Flow and infrastructure checks passed. Full local suite
(`node --test --test-concurrency=4 "tests/*.test.js"`) passed 1,486 with seven skipped and no failures.
See P0-04 for paired timing results. P0-03 remains open pending matched live exports.

**P0-03 · PERF-GRIDLIVE-ENCODE acceptance.** Link the existing live identity and MONITOR-24H work below.
Use sanitized exports to pair comparable windows before and after #298. Record revision, flags, duration,
viewer activity, hour-budget mode, calls/s and time over tier. Reject counter resets and restarts. Compare
node 01 sync ms per real second, control interval p95 and RSS trend. **Done when** the evidence supports
PASS or FAIL against the existing 10% target. If data is missing, list the gaps and keep this task open
as INCONCLUSIVE. Do not deploy an older version to manufacture a baseline.

**P0-03 evidence, 2026-12-16.** Seven live GX snapshots from 18:21:54 to 19:21:55 UTC shared one PID
and counter epoch. Across 3,600.845 s, node 01 handled 13,767 calls (3.823/s), with 60.922 sync ms/s
and 15.935 ms/call. Exclusive ms/s by block were output 8.631, tracking 8.409, hour planning 4.683,
append 1.415, encoding 0.105 and hour close below 0.001. P0-04 should investigate the residual
37.680 ms/s (61.8%). The Omarchy archive's last hour on 15 December (06:20–07:20 UTC) measured
60.47 ms/s at 3.79 calls/s. These windows are descriptive only. The latest inspected Omarchy quick
and daily reports failed at read-only capture. No matched d#312 baseline, verified flag history,
over-tier matching, cadence p95 or long-term RSS verdict was established. #298 remains INCONCLUSIVE.

**P0-03 update · 2026-12-17 · INCONCLUSIVE.** Omarchy verifier archive run 49463581271,
capture 1797319278347, file `perf-2026-12-12.jsonl`. Three snapshots per window, PID 767,
counter epoch 1797068361369, no observed reset. Rates use node 01 counter deltas divided by elapsed seconds.
The [GX deployment log](https://github.com/vzakusylo/victron/actions/runs/48961682140) shows
d#312 (c1eb268b) replaced directly by d#314 (0a7b38df) at 10:14:49 UTC. Excluded the crossing interval.

| UTC on Dec 12 | Calls | Calls/s | Sync ms/s | Sync ms/call | RSS change |
|---|---:|---:|---:|---:|---:|
| d#312 09:47:07–10:07:07 | 4,599 | 3.832 | 65.134 | 16.997 | +5.89 MiB |
| d#314 10:17:07–10:37:07 | 4,602 | 3.834 | 58.963 | 15.378 | +0.85 MiB |

The observed 9.47% reduction cannot decide the 10% target. d#314 includes #298 and #300.
See the workload verification below.
The archived flag journal starts after these windows. Historical cadence and matched RSS remain unavailable. Both Omarchy verifier reports (quick and daily) returned INCONCLUSIVE.

**Live GX · Dec 17, 12:02:40–13:02:41 UTC.** Flow label d#330 · i#187 · 79231026.
The journal records grid-stage-timing OFF. Seven snapshots in perf-2026-12-17.jsonl shared PID 767
and epoch 1797500362223. Across 3,600.334 s, 13,679 calls averaged 3.799/s, 58.316 sync ms/s
and 15.349 ms/call. Stall count held at 60. RSS fell 19.76 MiB. P0-04 remains paused.
The [earlier d#330 health report](https://github.com/vzakusylo/victron/actions/runs/49910276946)
for da2defa0 ended WARN. Of 13 samples, hp-meter warned in 11 and node-errors in 8.
The final node-errors check counted 0 owned errors and 15 classified warnings.

**P0-03 workload verification · Dec 17.** SHA-256 matched the GX and Omarchy copies of both
Dec 12 hourly grid CSVs (10+1 and 11+1). At a 5 kW tier, 313 of 766 and 866 of 1,183 recorded
whole seconds were over tier. Missing seconds prevent exact durations. Using the verifier definition
(maximum grid or load above tier), 30 of 40 vs 40 of 40 consecutive 30-second summaries exceeded
the tier. The workloads differ. Both hourly budget rows report a 4,950 Wh allowance and UNVERIFIED
due to estimated restart gaps. Neither establishes identical runtime modes.

**P0-03 cadence and memory · Dec 17, 00:02:00–09:32:08 UTC, d#330.** The 58 GX performance
snapshots share a PID and counter epoch. Using the quarter medians in `tools/gx/verify-ledger.js`,
RSS measured 270.09, 271.61, 275.43 and 275.56 MiB. The lower of the last two medians exceeded
the first by **5.33 MiB**. This exceeds the zero-growth criterion for this window. Investigate
on another uninterrupted window before attributing growth to code. Neither 20-minute Dec 12
window reaches the one-hour minimum for the RSS calculation.

Omarchy recorded decision interval p95 in 28 of 38 quick polls for 79231026. The nearest-rank
p95 of those readings was **2,127 ms**. Coverage fails the verifier because ten readings are
missing and the longest gap was 30.3 minutes (limit 20). Archived polls begin Dec 15. Neither
Dec 12 window has historical decision p95 or verified viewer activity in the inspected exports.
Do not infer either from grid sample spacing. The 9.47% observation cannot establish #298 acceptance.

**Next for P0-03.** Investigate read-only verifier capture failures, repeat RSS and cadence checks
with full coverage, and seek contemporaneous viewer, mode, flag and decision records for Dec 12.
If unavailable, retain INCONCLUSIVE. Keep P0-04 paused and avoid production rollbacks.

**P0-03 follow-up · Dec 17 · verified on `codex/p003-verifier`.** Codex owns transport
diagnostics, bounded recovery, fresh GX measurements and this PR. Omarchy had intermittent
read-only capture failures followed by successful reads. At 13:45 UTC the live stamp was
e3cff116 while the verifier still referenced 79231026. Keep the revision check strict.

**Claude brief · P0-03 RSS investigation.** Work offline in a separate branch. Inspect
`tools/gx/memory-trend.js` and `tools/gx/verify-ledger.js` against sanitized performance data.
Compare RSS, heap used, external and array buffer minima per process epoch. Separate deploy
and restart boundaries, exclude warm-up, and report which component tracks the 5.33 MiB rise.
Return a reproducible analysis, tests for resets and gaps, and a recommendation. Leave live GX,
Omarchy services, feature flags, verifier transport and this backlog to Codex. Wait for this PR
to merge before opening another.

**P0-03 verifier progress · Dec 17 · i#188.** The updated Omarchy quick and daily probes
both passed revision, flags, cadence and setpoint against e3cff116 after the successful
[apply artifact](https://github.com/vzakusylo/victron/actions/runs/50063861428) became available.
The earlier revision mismatch was real at poll time. Original capture failures retained no specific
SSH diagnostic. Compress SSH reads, allow one bounded retry for a transient disconnect, and retain
a sanitized failure category. A separate parser issue affected 16 rule-less defrost flags. The
updated daily replay accepts the producer's flag format and rejects unknown missing-rule rows.

**Replay · 04:00–06:00 UTC on Dec 17, 79231026.** All eight archived revision, flag and cadence
polls passed. The verifier measured 58.036 sync ms/s, 3.795 calls/s, 2,201 ms cadence p95
and zero sustained RSS growth. Six setpoints were pending, so feedback coverage is incomplete.
For the longer 00:02–09:32 UTC window, first-to-last quarter medians rose 3.76 MiB for heap used,
2.13 MiB for external memory and 2.19 MiB for array buffers (part of external). These measures
overlap and cannot establish a leak. The fresh Omarchy repeat started at 14:01 UTC with P0-04 OFF.

**Final P0-03 repeat · Dec 17, 14:01:10–15:11:18 UTC · e3cff116 · d#330 · i#187.**
The isolated i#188 verifier completed all eight polls without transport retries or missing
capture inputs. Revision, flags and cadence passed at each poll. Seven performance snapshots
covered 3,600.774 seconds of counter deltas. The ledger accepted timing, cadence and RSS
coverage and reported no malformed inputs.

| Measurement | Result |
|---|---:|
| Node 01 synchronous time | 61.460 ms/s |
| Node 01 calls | 3.778/s |
| Output stage | 5.713 ms/call |
| Decision interval p95 across polls | 2,987 ms |
| Over-tier summary fraction | 4.38% |
| Sustained RSS growth in this window | 0 MiB |

**Setpoint coverage remains incomplete.** Five checks passed. Warnings at 14:21, 15:01 and
15:11 UTC invalidate feedback coverage despite zero recorded failures. The repeat retained
levels only. This short window cannot rule out longer-term growth or establish #298 acceptance.

**Herdr review · Dec 17.** Worker commit bdcfd12f on `p003-rss-investigation` aligns RSS
quarter boundaries and median selection. All nine worker tests passed independently. Before
opening a separate PR, rebase after the verifier merge, preserve i#188, regenerate the next
infrastructure bump and show agreement on sanitized long and short windows.

**Claude next · setpoint evidence.** Reproduce the warnings using sanitized fixtures.
Capture safe reason codes for pending, superseded, unavailable, stale and mismatched reads.
Test changed writes, read failures and controller faults. Preserve WARN and FAIL semantics.
Require a continuous repeat with full feedback coverage before claiming success. Keep P0-04 OFF.

**P0-03 · Dec 17, 20:55 UTC · verifier i#191 on `codex/p003-feedback-window`.**
Updated Omarchy from e3cff116 to 7fdfb5d4 under the service lock. Both timers active.
Live ESS feedback was pending at 4.67 s, reading at 5.80 s and verified at 6.86 s.
The verifier waited only four seconds and stopped on reading. Follow the same command
for up to eight one-second rechecks. A changed write is superseded, never a confirmation.
Retain failed, missing and stale evidence. Use gzip for the SSH payload. Quick timeout
remains 90 s. A daily transfer needed 149 s, so allow 165 s within the 180 s clock check.

46 focused tests passed. Isolated quick and daily captures recorded superseded commands.
A separate quick check verified its command (2,088 ms cadence p95). Device connectivity
errors, incomplete log coverage, load warnings and feedback gaps still block readiness.
Keep grid-stage-timing OFF until a healthy daily ledger and fresh quick PASS. Historical
#298 remains INCONCLUSIVE. No baseline or trial credit for missing evidence.

**P0-03 · heat-pump local sensor warnings · implemented on `p0-hp-local-sensors` (2026-12-18; d#337 · i#195).**
Offline implementation, including Astra r3 review fixes; live effectiveness remains unverified. Confirmed sanitized evidence from 18 Dec: the short-rotation
Node-RED log contained one plate warning for `no data from <ip> (timeout)` in a 65-minute window; the live plate and accumulator readings were
about 55 and 33 minutes old, respectively, and both showed CONNECTED / not stale. Separately, the 12 Dec Omarchy deploy
window recorded two pairs of empty-error / connection-timeout messages from the `tuya-smart-device` reconnect wrappers.
Those are distinct observations from another source; the available evidence does not establish a shared cause.

| Sensor / path | Confirmed evidence and existing behavior | Implemented handling / scope |
|---|---|---|
| plate | One timeout warning is confirmed in the sanitized 18 Dec Node-RED capture during a 65-minute window. A read can collect no temperature DP before its collection deadline; failure must not invent a reading or advance the old temperature age. | Preserve the full six-second collection window; the three-second wake budget gates retries only. Accept only finite numeric temperature DPs (numbers or nonblank decimal strings), so null, blank, boolean and malformed values cannot publish or advance freshness. Genuine zero remains valid. No claim that a timeout is recovered. |
| acc | The 18 Dec capture showed an old (~33 min) reading and CONNECTED / not stale, but no accumulator timeout warning was in the described short log window. | Uses the same six-second reader and strict raw-temperature validation while retaining its previous reading-age and stale-data behavior. This is implementation coverage, not evidence of live improvement. |
| shared local reader / PIR | The tool also serves configured role `dev` battery devices, including PIR. Query/protocol errors may precede pushed DPs; battery-only packets must not be treated as a completed PIR read. Battery activity and temperature observation have separate timestamps so stale temperatures cannot suppress cloud fallback. | Recoverable errors keep the six-second collection window open, socket cleanup is awaited before retries, and wake-deadline checks occur before and after backoff. Room reads require a valid reported DP; malformed temperature/PIR updates cannot overwrite valid values or prematurely finish collection. Per-DP observation times persist across room wakes; cloud temperature uses its own DP timestamp, while Node 50 selects temperature independently from the newest battery reading and alert. Configured PIR reads wait for a valid `pir` / `none` state. Takeover gates carry PID/token ownership and recover dead-process orphans; listeners remain serialized. |
| local sensor warnings | A shared timestamp let unrelated errors suppress one another or healthy unrelated readings re-arm a failure; cached or merged historical DPs are not evidence of recovery. | Throttle by device/role. Clear known PIR warnings only from a fresh valid reported PIR state; clear other `dev` warnings only from a fresh noncached report with valid `reportedDps`. Heat-pump roles require a finite temperature. Cached and merged-only values do not re-arm warnings. |
| diagnostics | Arbitrary error text can contain addresses, hostnames, credentials, or keys; the prior heuristic redaction was not sufficient. | Emit allowlisted error codes or normalized categories, never the free-form error string. |

R2 verification passed: the full serial unit suite passed 1,625, skipped 9, failed 0; focused local-sensor/PIR regressions passed 32/32 and fixture integrity passed 23/23. Flow and infrastructure checks passed at d#335 / i#195. R3 adds regressions for cached raw-DP consistency, battery-only room freshness/cloud fallback, invalid-only room reads, and invalid room/PIR follow-up packets; its final verification is recorded below. `test-gx-refresh.ps1` remains out of scope because it removes/rebuilds Docker state and defaults to a real backup. No GX access, deployment, or real device data was used; live timeout recovery and warning reduction remain unverified. No controller safety change is in scope.

**Astra r4 changes · 2026-12-18 (findings 1, 2, 3, 4, 6).** Cloud shadows retain per-DP observation times and temperature-specific timestamps; missing temperature times are unavailable rather than inherited from device activity. Node 50 chooses temperature independently from battery/device activity, preserving the latest low-battery reading and alert. The local cache retains per-DP times across later room wakes, Node 50 validates legacy accumulator/plate caches against raw DP 1, and air-monitor history keeps a missing observation time at zero. Corrected the plate evidence above to one timeout in a 65-minute window. Regression coverage is in `sensor-history.test.js`, `test-gx-tuya-sensors.test.js`, and `tuya-cloud-sensors.test.js`. Final verification: full unit suite passed 1,635, skipped 9, failed 0 with concurrency 4; focused sensor suite passed 68/68; flow check passed at d#337; infrastructure check passed at i#195; `git diff --check` passed. Finding 5 remains on hold; no feature flags were changed.

**SA1 warning investigation, 2026-12-18 (code-only).** The sanitized 15:06–16:11 log excerpt contains six offline warnings in three pairs, 30–33 seconds apart. In `34`, a warning is emitted only when a meter transition leaves `CONNECTED` (or the initial state); each pair therefore implies the meter became `CONNECTED` again between the warnings, but the exact reconnect time is not in the excerpt. The flow has one SA1 `tuya-smart-device` node (Tuya 3.5, `event-both`, configured retry timeout 30 s) and one 30 s poll path; the poll sends GET only while the state model says `CONNECTED`. The generic reconnect node `76` does not include the meter. `34` does reset its retry delay to 30 s on every `CONNECTED`, including a short connection; subsequent `CONNECTING` transitions otherwise double the delay up to 300 s. This reset is confirmed retry-policy behavior and can prevent backoff from accumulating across short successful statuses, but it does not explain what closes the connection. The disconnect warning, `offlineSince` update, connected/fresh-data gate, and stale-meter presentation remain unchanged.

**Cause not established.** The flow export and tests do not include the Tuya palette's socket/heartbeat implementation or record the raw status, GET, and DP timestamps needed to attribute a close to idle timeout, polling, device, or Wi-Fi. The 30 s spacing is consistent with the configured poll/retry cadence but is not proof of causation; a genuine device/network drop remains plausible. There is no duplicate SA1 node/path in the exported flow. No runtime behavior was changed because the available evidence cannot distinguish those causes. Proposed live check: capture timestamped SA1 status transitions, outbound GETs, returned DP reports and normalized socket errors for one pair, correlated with the D-Link AP's device association/RSSI/reassociation events; compare timings without changing polling or control settings. No live check or GX access was performed.

Part-2 verification: SA1 state tests passed 4/4; `node tools/flows.js check` passed at d#335; `node tools/infra-version.js check` passed at i#195; `git diff --check` passed. The full suite reported 1,624 passed, 9 skipped and 1 failure: `tests/backup-tools.test.js`'s Windows/WSL BusyBox fallback test failed with `tr: missing operand`; WSL has no Linux `node`, so its adjacent Linux-fallback tests were skipped. This test is outside the SA1 change and its files were not modified.

**Astra r3 changes · 2026-12-18.** Cached accumulator/plate values are checked against raw DP 1 in both the reader and Node 46 before replay, preserving valid zero and the stored observation timestamp. Room temperature observation time advances only for a valid temperature report; Node 50 freshness, its cloud fallback, and the cloud poller's local-freshness gate use that timestamp instead of later battery activity. Invalid-only room packets keep collecting and end in the normal no-data diagnostic; invalid temperature/PIR follow-ups cancel an armed early completion without replacing the previous valid DP. Regression coverage is in `test-gx-tuya-sensors.test.js`, `sensor-history.test.js`, and `tuya-cloud-sensors.test.js`. Final verification: full unit suite passed 1,631, skipped 9, failed 0 with concurrency 4; focused sensor suite passed 64/64; flow sync/check passed at d#336; infrastructure check passed at i#195; `git diff --check` passed. An initial serial full run had time-sensitive failures in the unrelated backup-mail and Herdr-watcher tests; each passed individually and the full concurrency-4 rerun passed. `test-gx-refresh.ps1` was not run because it removes/rebuilds Docker state and defaults to a real backup. No GX access or deployment was performed.

**P0-04 · PERF-BLOCK-TIMING follow-up.** Use `lib/grid/perf-blocks.js` to measure admission and early
returns in `lib/grid/inputs.js` and the decision in `lib/grid/decision-stage.js`. Start in the replay.
Count each interval once, including nested tracking and hour planning. Test enabled and disabled tracing
in `tests/perf-nodes.test.js` and early returns in `tests/grid-input-coverage.test.js`. **Done when**
the report reconciles each run's total with exclusive blocks plus residual, shows instrumentation overhead
and ranks measured costs for steady and burst traffic. The current residual is not evidence against any
one function.

**P0-04 verification, 2026-12-16.** Run `node tools/perf/bench-grid-replay.js --attribute` on
`codex/grid-perf-bench` (base `356e3716`, Node 24.11.1, d#329 · i#186). Five pairs per workload alternated
the built node and a replay-only copy with extra timers. All ten pairs matched command and selected state
traces. Each JSON record ranks exclusive blocks and reports the total, residual and paired overhead.
Early returns include cached and rejected messages. Admission includes configuration for second ticks.
The second and decision timers subtract nested work. Output already excludes tracking.

| Median sync ms per simulated second | Fixed | Mixed |
|---|---:|---:|
| Original total | 0.25842 | 0.22778 |
| Timed total | 0.34261 | 0.21628 |
| Paired difference | +0.08419 | -0.00627 |
| Hour planning | 0.06462 | 0.03108 |
| Admission | 0.04023 | 0.02697 |
| Early returns | 0.03720 | 0.01836 |
| Output excluding tracking | 0.02152 | 0.03511 |
| Second tick excluding children | 0.02092 | 0.01837 |
| Decision stage excluding children | 0.01543 | 0.01246 |
| Remaining unmeasured time | 0.11630 | 0.05854 |

Selected medians do not add up to a run total. Each run reconciled all blocks before aggregation.
Paired differences ranged from -0.0133 to +0.1802 fixed and -0.0213 to +0.0316 mixed. Noise prevents
a reliable overhead estimate. The mixed negative median does not establish a speedup. Do not extrapolate
to the GX residual or select P0-05 from these results alone. Confirm on matched live evidence first.
All 22 focused tests passed. Full suite passed 1,489 with seven skipped and zero failures. Flow and
infrastructure checks passed. Production sources, flags and timing remain unchanged.

**P0-04 live cross-check, 2026-12-16 — INCONCLUSIVE for stage attribution.** Omarchy held 51 distinct
snapshots with all six existing counters, 14 Dec 23:00:15 to 15 Dec 07:20:27 UTC. Deduplicating by
timestamp and checking PID, epoch, gaps and monotonic deltas left 50 intervals (8.34 h). Node 01 ran
3.816 calls/s at 57.622 sync ms/s. Output excluding tracking used 8.173, tracking 7.907, planning 4.361,
append 1.318, encoding 0.158 and close 0.002 ms/s. The residual was 35.704 ms/s (62.0%), consistent
with 61.8% in the separate 16 Dec GX hour above. Neither window measures admission, early returns,
second-tick orchestration or decision time separately. The 19:30 UTC Omarchy quick check passed revision
(d#329), flags, cadence and perf-log, but supplied no newer block series. Fresh direct GX reads timed out.
No live changes made. A controlled instrumented capture is needed before attributing the residual or
choosing a P0-05 change. Keep offline timing results separate.

**Live collection · grid-stage-timing** — 2026-12-16, 21:32 UTC. All five required checks passed on #328 (`c58415b1`). Merged to master as da2defa0. GX scenarios passed. The [GX deployment](https://github.com/vzakusylo/victron/actions/runs/49910276946) apply step passed. Post-deploy health monitoring started. Trial paused before the OFF baseline. 0 verified ON hours.
Local build d#330 · i#187 after rebasing on #327 passed 1,492 tests with seven skips, zero failures, plus flow, flag and
infrastructure checks. The built node now supplies the replay timers directly. OFF and ON runs matched
command and state traces. The JSONL writer and interval reader passed an integration test. The collector
rejects counter resets, gaps over 15 minutes and intervals where admission plus early returns do not
match all calls. These are local results. No ON time can be inferred from historical samples.
Test GX image setup failed before scenarios on Docker Hub 429 and rejected hosted runner credentials.
#328 uses a job-local Docker configuration for public image builds and scenario pulls without changing test selection.

Use the existing 10-minute GX performance snapshots. After verified deployment, review approximately
24 hours OFF for revision/flag consistency, healthy logs, cadence, feedback and memory. Enable through
the standard flag gate only if these checks pass. Record the UTC change time and revision. Feed only
that verified trial's JSONL to `node tools/perf/grid-replay-timing.js` on the analysis host. Count 86,400
valid seconds, extending across excluded gaps and daily epoch resets. Stop on degraded cadence, feedback
failure or sustained memory growth. Record the final flag state, rejected intervals and ranked costs.

**P0-05 · Select one fix.** Use the ranking and live evidence to choose one branch below. Compare it with
its merge base using the same workloads. **Done when** whole-node improvement repeats across runs,
normal 2 s cadence does not regress and the before/after data is linked here. If no candidate qualifies,
record the reason, skip implementation and close the remaining rollout steps as inapplicable.

- **PERF-GRID-HOUR-SAMPLES** — Measure filtering separately from percentile sorting in
  `lib/grid/hour-budget.js`. Try indexed expiry only if filtering dominates. Preserve stale-sample handling,
  exact window boundaries, percentile values and hour resets in `tests/grid-hour-budget.test.js`.
- **PERF-GRID-TRACKING-WINDOW** — Append to the fresh filtered array and combine eligibility with the
  weighted scan in `lib/grid/tracking.js`. Test gaps, target changes, partial intervals and previous-state
  immutability in `tests/grid-tracking.test.js`. The prototype matched 4,200 simulated calls. Its 0.36 µs isolated saving alone is insufficient.
- **Publication or output** — Avoid repeated chart formatting only when inputs are unchanged. Verify
  new-viewer delivery, selection, rollover and command order in `tests/grid-live-record.test.js` and
  `tests/grid-output-coverage.test.js`. Keep `perf-output-stage-reuse` OFF pending its separate trial.

**P0-06 · Regression gate.** Add a failing regression test before changing the selected path. Compare old
and new commands, timing, urgency, alarms, tracking events and chart bytes on identical traces. Run flow
sync and checks, all unit tests, Test GX heavy-load scenarios and the B6 FORCE-CHARGE reaction check.
**Done when** both flag states preserve expected outputs and reaction timing, no new failures occur and
the PR, versions and test runs are linked here. Block rollout on any unexplained difference.

**P0-07 · Rollout decision.** Register behavior changes default OFF. Review about 24 hours of baseline
evidence before an authorized trial. Record the flag, revision, matched trial windows, acceptance metrics
and decision. Stop on command divergence, worse p95 or sustained RSS growth. Restore the prior path and
verify recovery. **Done when** the evidence and final flag state are recorded, including any rollback.
Move completed work to Done with PR and versions. Leave insufficient evidence open.

#### Node 01 baseline evidence, 2026-12-16

The [P0 table](#p0--node-01-performance-and-control-timing) tracks progress. The December capture
attributed 69.6% of measured handler time to node 01. The offline replay on `b4f0e9a9` ranks the
existing counters only. P0-04 measures additional stages offline. Live acceptance remains inconclusive.

- [Deploy run 49797270503](https://github.com/vzakusylo/victron/actions/runs/49797270503) reports successful
  apply of `b4f0e9a9` (d#328, i#184). Post-deploy health ended WARN. The ignored hp-meter warning is expected. See OMARCHY-NODE-ERRORS for node-errors. No causal
  link to node 01 established. The report does not verify current flags or provide matched performance windows.
- **Offline replay.** Windows, Node 24.11.1, built node 01 via `tests/harness.js`, process.hrtime and
  perf_hooks.performance, instrumentation on, default settings. Five fresh runs starting 2026-12-04 18:35
  Europe/Oslo. Seed battery-voltage 53 and battery-consumed-ah -105 once. Send grid-power 4600 every 250 ms,
  ac-load-power 3600 and grid-live-second every second, then grid-control-tick every 2 s, starting at t=0.
  Reset the performance epoch at 600 s and measure the next 600 s. Each run had 3,900 calls (6.5/s), no
  harness warnings and no hour boundary. Total sync ms per simulated second across runs was 0.3186, 0.2726,
  0.2393, 0.2479 and 0.2549 (median 0.2549). Simulated timestamps cannot measure actual scheduling latency.
- **Block medians** in ms per simulated second were planGridHour 0.0392, gridOutputStage 0.0233,
  advanceGridTracking 0.0059, gridLiveAppend 0.0057 and gridLiveHighResolution 0.0017. Subtracting these
  blocks within each run leaves a median 0.1776 outside them. Profile input and decision work before
  choosing a fix. Repeat with fresh battery readings, load steps, over-tier periods and an hour rollover.
- **Encoder comparison.** Pre-#298 `c1eb268b` versus `b4f0e9a9`, 50 warmups and 200 measured publications
  per path, 3,600 previous rows and 3,570 current plus 30 appended. Chart helper mean 4.3556 to 0.7216 ms,
  full node publication 6.6134 to 1.3395 ms. Plot equality and byte-count checks passed. This spans multiple
  changes. Stock `node tools/perf/bench-gx-cpu.js c1eb268b --grid-live` failed because the extracted helper lacked
  `gridBlockStart`. For that run we prepended `lib/grid/perf-blocks.js` to the isolated encoder in memory
  for both versions, with tracing disabled. P0-01 now fixes the fixture. The controller-only self-comparison
  and `node tools/flows.js check` passed.
- **Next evidence needed.** Compare sanitized pre/post #298 windows on Omarchy with persisted flags,
  viewer activity, over-tier coverage, calls/s, sync ms per real second, cadence p95 and RSS trend.
  No matched export was found in the tracked tree or recent GitHub artifact listing. Do not infer the
  10% live target from publication timings. No live access, trial or flag changes.

### Plan 2026-12-07

Speed up CI, Test GX and deploy feedback. Review the last 24 hours of logs daily; measure GX CPU, memory and slow
timers; cover real heavy loads and heat-pump faults before refactoring. Prioritize **grid control, then heat pump,
then the rest**. Keep the [test-first approach](docs/test-first-performance-plan.md) and measure changes before and after.

#### Priority 1 — one PR at a time, in order

| ID | State |
|---|---|
| OMARCHY-NODE-ERRORS | Open. Check the [post-deploy warning](https://github.com/vzakusylo/victron/actions/runs/49797270503) for `b4f0e9a9` against the [Omarchy verifier](docs/gx-omarchy-verification.md) `node-log` result for the same UTC window. Confirm coverage and record redacted counts for known, ignored and unexpected errors or fatals. The expected hp-meter warning does not explain node-errors by itself. Link a fix for each unexpected error and verify recovery. Close only with verified coverage and no unexplained errors. Missing coverage stays INCONCLUSIVE. |
| DEPLOY-VERIFY-24H | Implemented on `deploy-verify-24h` (`d#326 · i#174`, not merged): [Omarchy verification](docs/gx-omarchy-verification.md). The verifier retains aggregate health failures and warnings, validates post-apply evidence, and never enables flags. Live rollout is still pending. |
| FLAG-LIVE-LEDGER | Implemented with DEPLOY-VERIFY-24H: deployment/flag state, evidence paths, thresholds and acceptance results. The verifier recommends; the Omarchy monitor acts under the documented rollout rules. |
| DOC-OMARCHY-FLAG-AGENT | Done in this PR (`d#328`): documented the [Omarchy monitor's flag authority and guardrails](docs/gx-omarchy-verification.md#monitor-decisions). |
| VERIFY-24H-HARDENING | Follow-up: cover further evidence edge cases and install a fixed GX-side read-only collector with a command-restricted Omarchy SSH key. The current transport runs the Omarchy collector source via `node -`. |
| OMARCHY-HISTORY-PILOT | In progress on `omarchy-payback-history`: local golden, artifact fallback and fixture parity covered. Keep `omarchy-payback-history` OFF pending command-restricted GX helpers/keys (`VERIFY-24H-HARDENING`), a successful artifact open as the Node-RED service user, and 24 h live parity, GX CPU and control cadence evidence. |
| OMARCHY-PAYBACK-HARDENING | Pending: surface failed or indefinitely pending config writes when the saved write ID never appears on disk. Install the command-restricted GX helper and key (see `VERIFY-24H-HARDENING`). Keep `omarchy-payback-history` OFF until the Node-RED service-user artifact check and 24 h rollout checks pass. |
| SX-CLOSED-LOOP | In progress (`sx-closed-loop`): `solax-closed-loop.yml` compares the same ESS-limited load step with and without support, checks tier and shaving candidates, and verifies at least 30 real seconds of quiet after each Off/Test release plus natural expiry timed from the last accepted refresh. Tests only; Test GX CI pending. |

| Order | ID | Next work |
|---:|---|---|
| 1 | Live identity and flags | Verify applied SHA/versions and persisted flags. Git shows SX12 restart has dashboard confirmation but no independent registry flag; F3-VOKSEN-RULE likewise did not add an independent registry flag. Do not infer live enablement from either merge. |
| 2 | MONITOR-24H activation | Stage the read-only export on Omarchy and validate the private digest destination before enabling the timers. |
| 3 | PERF-BLOCK-TIMING / PERF-GRIDLIVE-ENCODE acceptance | Use #308 counters and matched live windows on Omarchy; report INCONCLUSIVE when unavailable. |
| 4 | G2-SAFE freshness design | See the canonical row under Node-RED refactoring. |
| 5 | TESTGX-HEAVY-LOAD additional replays | Obtain synchronized CT, load, heat-state and controller traces. Retain the B6 closed-loop FORCE-CHARGE reaction-time check. |
| 6 | SX7 commissioning | Witness the production 30-second dead-man on GX/LAN loss before unattended use. |
| 7 | HP-SCENARIOS / DHW-SCENARIOS | In progress (`hp-dhw-scenarios`): Test GX scenarios cover heating defrost, curve follow and restore, kick cooldown, defrost-to-DHW handoff, and Er03 abort and restore under high house load. |
| 8 | TUYA-PRIVATE-IDS | Stage private values and test missing config before tracked IDs are removed; history rewriting requires separate approval. |
| 9 | INFLUX-BACKUP | Prove one verified Omarchy backup and restore before enabling the daily timer. |
| 10 | PERF-OUTPUT-STAGE enable decision | Keep `perf-output-stage-reuse` OFF pending a clean OFF baseline and an owner-approved measured trial. Synthetic timing improved at 250 ms spacing but regressed at 2 s. |

#### Priority 1 questions

- **PERF-GRIDLIVE-ENCODE** — The requested window was 14 days; the GX retained only 6–12 Dec (7 days).
  Node 01 accounted for 34,678 s (69.6% of instrumented handler wall time, 12.7 ms/call, roughly 6% of one
  core in wall-time terms). This is node-level evidence, not encoder attribution. The encoder goes first because
  one qualifying publication can project 7,200 rows for just 30 new samples.
  Owner's post-deploy acceptance: **at least 10% lower node 01 sync ms per wall-second** at matched call rate
  and comparable over-tier coverage, no worse control cadence p95, and no sustained RSS growth.
  Local synthetic benchmark (`node tools/perf/bench-gx-cpu.js c1eb268 --grid-live`, Windows, Node 24.11.1):
  3,600 previous rows and 3,570 current rows primed, then 30 appended per publication; 50 warmups and
  200 measured cases per path/version with plot bytes consumed. Mean ms/publication: helper 2.0657 → 0.3356;
  node 01 publication 2.9773 → 0.6265. These are local timings, not deployed savings.

- **CI-FAST-2** — Should the recipe-keyed layer-cache fix (`1db34ce`) get a follow-up PR? #275 merged
  before the review-fix push updated its head; leave the fix on `health-d297` for separate review.
- **TIMER-AUDIT** — Can the owner provide a sanitized per-topic post-d#297 rate capture? The perf log
  only has aggregate calls and timings; keep D-Bus subscriptions unchanged and record exact per-input
  measured rates only when a capture is available.
- **NR1-CALL-RATE-VERIFY** — Can the owner run the [NR1 comparison](docs/perf/nr1-call-rate-verify.md)
  on the deployed GX and share the aggregates? Do the offline work now; do not connect to the GX or change
  cadence pending those measurements.
- **MONITOR-24H** — Can the owner provision the read-only export and
  private SMTP config on Omarchy, then enable the [verification timers](docs/gx-omarchy-verification.md)? Leave them disabled
  until the owner confirms the inputs and mail destination; test with synthetic staged files only.
- **TESTGX-HEAVY-LOAD** — Can the owner provide sanitized additional over-tier hours and synchronized space
  heating/high-load and B6 traces (load, CT, controller outputs and relevant heat state)? Replay the checked-in
  winter hour and keep the existing B6 closed-loop test; do not substitute invented readings for missing captures.
- **GX-CPU-URGENT** — Can the owner capture comparable pre/post host CPU and perf samples on the GX after
  #284 (`d#302`) deploys? Compare the same dashboard/Tuya conditions against the reported d#300 snapshot; do not
  infer live CPU improvement from fixture timings or access the live GX from this branch.
  Check Node-RED uptime, the isolated poll worker, and fresh Tuya readings after deploy.

#### Priority 2

- **DHW-SCENARIOS** — In progress (`hp-dhw-scenarios`): assert the defrost-to-DHW handoff and Er03 abort
  under high house load (valve, curve and DP 2 restore; legacy block with default flags). Valve offline at start and
  recovery after a safety stop remain follow-up coverage. Preserve the existing timing and tier assertions.
- **INFLUX-BACKUP** — Owner decision 7 Dec: follow the [GX backup setup](docs/gx-omarchy-backup.md) on Omarchy.
  As `user1`, run `influx backup` for bucket `gx` via a systemd user service and daily timer like `join-gx-parts`.
  Write `SHA256SUMS` and `MANIFEST`, publish atomically to `~/gx-backups/influx/influx-YYYY-MM-DD/`, and retain
  7 daily and 4 weekly copies. On failure, leave a `BACKUP-FAILED` marker and log to the journal. Monthly,
  restore into a temporary container and verify the last 24 hours of data. Read the token from a private file
  outside the repo; never commit it. Put scripts in `tools/omarchy/` and installation steps in
  `docs/gx-omarchy-backup.md`; the owner installs.
- **TUYA-PRIVATE-IDS** — Owner decision 8 Dec: move every real Tuya device ID and device MAC out of the public
  repo. The scanner `node tools/private-scan.js` (8 Dec: 82 hits, 8 real Tuya IDs and 7 real MACs, the rest
  test values) lists them. Steps: (1) nodes 44 / 46 read the sensor IDs from the environment, loaded by
  `tools/victron-secrets.js` from a private `grid-control-config/tuya-sensors.json`, like the Air monitor MAC
  (d#306), with unit tests; (2) placeholders in `flows.json` sources, `docs/heat-pump.md`, `docs/dashboard.md`,
  `docs/rpi-venus-pi4.md` and `docs/heat-pump-work-log.md`; (3) allow-list the test values in
  `config/private-scan-allow.json` and add the scanner to the `check` job; (4) rewrite history with the values
  (owner approval) and update the GX deploy record; (5) deploy and restart Node-RED once.
- **B3, B4, P-A1, P-H1, C1** — Priority 2; held until the open questions under Needs owner decision are resolved.

##### Tuya sensors (Priority 2, fix later)

- **TEMP-SENSOR-HEALTH** — Owner decision 7 Dec: temperature and room sensor errors (Tuya, Stua hun, air monitor,
  virtual temperatures) must not fail deploy health. Keep useful warnings; Stua is already WARN by node ID.
- **SA1-METER-HEALTH** — In progress on `sa1-meter-health-warning`. Owner decision 16 Dec: ignore SA1; every
  `hp-tuya-meter-01` error is a deploy-health warning (like `stua-tuya-01`), so an offline meter cannot fail a deploy.
  The `hp-meter` check still reports an offline meter as WARN. Background: review SA1 timeout, `EHOSTUNREACH` and reconnect-wrapper diagnostics so expected
  connectivity errors warn or are ignored. The `EHOSTUNREACH` neighbor rule is deferred from HEALTH-D297.
  On 15 Dec the Omarchy daily verifier counted 7 errors and 22 warnings in the Node-RED log on `d#328`,
  most likely connection timeouts from the SA1 heat-pump power meter; the log window coverage was not verified.
- **SA1-VERIFIER-CONNECT-WRAPPER** — In progress on `sa1-verifier-connect-wrapper` / #327. Following the
  owner decision in #325, the Omarchy verifier warns for an empty Tuya connect wrapper while preserving strict
  source matching and the non-empty socket-object allow-list. Unknown codes (including `ERR_OUT_OF_RANGE` and
  `EACCES`), extra keys, malformed JSON, mixed errors and the same wrapper on non-Tuya sources remain failures.
- Remaining open items below and under Needs owner decision. **PIN-REVIEW-ACTION** still needs an owner-admin
  merge for the pin-only review workflow change, because Claude requires that workflow to match the default branch.

| DHW fix | Priority 2 scope |
|---|---|
| B5-DHW-STUCK-STATE | On 3 Dec the UI showed HEATING after Er03 although DHW had no active run. In progress (`dhw-blocked-state`, d#322 · i#170): default-off run-aware dashboard status. Abort history survives restart independently of the start block and clears on the next run, even with the flag off. The replay compares all device commands through abort, restart, unblock and successful recovery. Before enabling, verify no write changes and UI/run agreement over 24 h. |
| DHW-STOP-DIAGNOSTICS | Merged in #313 (`d#325 · i#173`). H16(3)/#222 already logged first-tick device state/age and raw DP values; the same warning now includes run ID, phase and explicit missing DP IDs, with a 1 KiB line cap. The d#210 stop at 49 °C had an unknown trigger; regression coverage exercises the plausible unavailable/stale and invalid-reading paths plus valid fan-zero defrost. Logging only; no flag or command changes. |
| DHW-RESTORE-STATUS | Merged in #312 (`d#324 · i#172`): independent valve/curve/DP 2 read-back status behind default-OFF `dhw-restore-status`. Before enabling, verify unchanged writes and match restore states to device feedback over 24 h. |

| ID | Phase | Task | State |
|---|---|---|---|
| P-A1 | process | Owner approval page on the GX: a dashboard page (owner login) with expiring, per-action approvals Claude/CI can read but not set: e.g. "run NR1 baseline (read-only, 15 min)", "deploy d#N", "UTCP control writes". Each approval: one action, scope, expiry (default 1 h), audit log + mail; default off; no secrets on the page; never grants shell / key access. Design first (threat model), then build with tests | open |
| P-H1 | process | "Herdr server" scheduled task fails at start (0xC000013A, 21 + 22 Nov); Herdr now runs only in a Claude Code terminal tab. Make the task start the server reliably (hidden, no console to close), test after a logoff / reboot | open |

**NR8 inventory (d#251, synthetic Test GX).** Sizes are UTF-8 bytes of the last Dashboard wire
message's `msg` object, not heap sizes or live GX measurements. Dashboard 3.6.6 stores browser-produced
messages with `storeOutMessages` and replays backend messages with `resendOnRefresh`; it still keeps the
latest backend payload in `currentValues` with both flags off. NR4 already disabled both on the
Heat Pump page (historically ~65 KB), raw data and heat-pump history.

| Template previously storing messages | Fixture bytes | Replay |
|---|---:|---|
| Hourly loads table copy | 1896 | Off; grid trace or connect |
| Root files navigator | 1870 | Keep; connect-only refresh, omit unused selection fields |
| Selected root file contents | 139 | Keep; connect-only refresh and selected preview |
| Analytics KPI panel | 1279 | Off; grid trace |
| Analytics hourly table | 215 | Off; grid trace |
| High-voltage settings editor | 1271 | Keep; connect/save, omit unused diagnostic fields |
| Analytics diagnostics | 533 | Off; grid trace |
| Analytics pending metrics | 481 | Off; grid trace |
| Controller constants editor | 4654 | Keep; connect/save, field definitions are rendered |
| Backup manager | 1350 | Keep; on-demand results and archive list |
| Device status | 7851 | Off; requests on page open |
| Driver checks | 4209 | Off; requests on page open |
| MCP page | 1436 | Off; requests on page open |
| Automations page | 3473 | Off; requests on page open and ticks every 10 s |
| Automation log page | 1179 | Off; requests on page open and keeps its potentially large model out of `currentValues` |
| Payback page | 1286 | Off; requests on page open |
| Devices page | 3902 | Off; requests on page open |
| Air quality page | 9224 | Off; requests on page open (including historical days) |

| Former shell history reader | Size and new read scope |
|---|---|
| Selected energy day (18) | Legacy log: up to 25 hourly records (~1.2 KiB at the documented row size); monthly CSV: 672–745 hourly records (~29–33 KiB). Stream and keep only selected-day rows; keep raw preview and CSV precedence. |
| Month energy restore (63/68) | One monthly CSV plus matching legacy day logs. Stream in legacy-then-CSV order without touching controller node `01`. |
| Heat-pump history (37/38/62) | One 30 s sample per row, nominally 120/hour and 2880/day. Fixture: 1064 bytes compressed for the scenario hour; active partial file 1145 bytes plain. Summary used to concatenate up to 14 days; now processes one uncached day at a time. Optional motion JSONL size varies with event count; no motion fixture file in this run. |
| Automation log (42) | Fixture: 3215 bytes for the scenario day and 694 bytes for the startup day; no size cap per day. Stream selected day and cache archived line counts for up to 90 listed days. |
| Payback (48) | All retained monthly CSVs and legacy day logs (grows with retention); stream rows into the existing hourly model and read the two JSON settings/statistics files separately. |

The UTCP automation-log endpoint already requests a bounded `tail`; the Files explorer previews arbitrary
files (512 KiB for plain files) and is not a history builder. Neither was changed.

**NR8 RSS check (synthetic Test GX).** The same Heat Pump idle/recovery scenario passed on d#251
and d#252. For each run, 12 Node-RED `VmRSS` samples were taken one second apart, starting 10 seconds
after scenario container recreation. Baseline mean/peak: 180.55/184.94 MiB; candidate: 182.48/186.77 MiB.
This short run did not show lower steady RSS; it does not represent live retention or large archived
histories. Live measurement is deferred to the owner's NR1 sampler. Edge verified on-open data and
selective replay on the synthetic Dashboard; controller node `01` was unchanged.

| ID | Task | Size (days) | Notes |
|---|---|---|---|
| T1 | Unit-test coverage of the control logic | 1–2 | Grid slice covered in #188; seven remaining inventory gaps mutation-checked on `t1-test-gaps` (`d#326` unchanged · `i#177`, local only). See [grid decision coverage](docs/grid-decision-coverage.md#remaining-decision-coverage-from-the-188-inventory). Heating and boiler slices done in #191 (`d#247`); decision inventory and remaining gaps below. |

| T1 slice | Curve decisions and coverage |
|---|---|
| Heating: reference and holds | Validate and retain owner P23/P24; use the defrost-held DP 103 average, never DP 125, for the clamped point; hold on missing data, defrost and DHW, and restore only the owning writer's settings. See `heat-owner-curve`, `heat-sensor-curve`, `heat-defrost-outdoor`, and `heat-pump-arbiter` unit tests. |
| Heating: follow and restore | Compare supply against the asymmetric band; step Silent/Smart/Powerful (if allowed), then boost; respect step spacing, capacity/current limits and the combined curve cap. Suppress false off-curve alarms and kicks at capacity. Apply, persist, defer and unwind warm-up, band (including DP 121), standby and gentle-heating offsets. See `heat-curve-follow`, `heat-simplify`, `heat-sensor-curve`, `heat-warmup`, `heat-band`, and `heat-automation`. |
| Boiler: target and start | Base tank and supply targets on the outdoor curve, including the cold cap and frost cutoff. Gate starts on demand, hysteresis, interval, heating priority, defrost and fault/device readiness; force runs may bypass the interval but not safety. Stop the compressor via P23, then wait for the valve before applying the boiler curve. See `dhw-automation`, `dhw-force-run`, `heat-automation`, and Test GX `dhw-schedule` and `dhw-protection`. |
| Boiler: ramp and finish | Use the held outdoor average to choose P23/P24; increase slope only as needed and cap the ramp with the start/running gaps and rate limits. Cold operation stays Silent; frequency/current/discharge protection cuts the curve or ends the cycle. End or hold for defrost, wait for the fan and sensor on recovery, and restore the owner curve on completion, fault, timeout or cancellation. See `dhw-automation`, `heat-automation`, `heat-pump-arbiter`, and Test GX `dhw-defrost` and `dhw-protection`. |

Remaining gaps: software tests verify commanded limits, not the physical compressor stop/restart temperatures,
post-defrost water/tank response, or pump firmware's rounding and response to relay/DP timing. Synthetic protection
scenarios cover frequency/current separately; combined and actual field protection behavior are not proven.
| B4 | Automation log page: main system events + audit of page usage | 1–1.5 | |
| B3 | Data Analytics: train on history to predict solar generation | 2+ | |
| C1 | Move private hosts / IDs out of `flows.json` and `NN *.js` | 1 | GitHub reports the repository is public. Proceed with approved TUYA-PRIVATE-IDS staging; tracked flow changes need a `d#` deploy. |

### SolaX X1-Hybrid G4 inverter, integration (plan 2026-12-11)

See the [SolaX operating handoff](docs/solax-operations.md) for wiring, commissioning observations and procedures.

**Device facts (read 11 Dec over Modbus TCP, read functions only).** SolaX X1-Hybrid G4, serial on file
(holding registers 0x00–0x14: serial, "Solax", "X1-Hybrid G4"). WiFi+LAN 2.0 dongle at its private LAN address
, Modbus TCP port 502, unit id 1; the dongle HTTP local API is off ("Local Access").
Input registers 0x00–0x13 decoded as grid 221.2 V, 0.8 A, 50.02 Hz, 15 °C, run mode 2 (Normal), PV 0 (evening).
Battery: a Battery-Emulator (LilyGo T_2CAN, fw v12.4.0) presents a
Nissan LEAF AZE0 triple pack (17 kWh, SOH 81 %) to the inverter as "SolaX Triple Power LFP" over CAN. Both have DHCP
reservations on the router (owner to apply). Wiring: see SX0 (done). Not known yet: rated power (H450 suggests 5 kW, check the label), how it is
wired relative to the MultiPlus (grid side, AC-coupled on AC-out, or separate), and whether the dongle accepts a second
Modbus client.

**Goal (owner, 11 Dec).** The GX controls the SolaX: node 01 can ask it for grid support (discharge its battery to
cover house load, or charge / hold) so grid import stays within the capacity-tariff tier, next to the MultiPlus.
Delivered in two stages: read-only first (SX1–SX2: page + data, isolated from grid control, FC 03/04 only, a test
fails on any other function code), then control (SX5–SX7) behind an opt-in switch defaulting to Off, like AN-PV.

| ID | Task | Depends on | State | Notes |
|---|---|---|---|---|
| SX0 | Owner facts: model label (kW), single-line wiring vs MultiPlus / CT, battery-emulator MQTT on or off, other Modbus clients (Home Assistant, SolaX app local mode). **11 Dec: SolaX is on a separate circuit** (not on MultiPlus AC-out). Same utility grid / meter as the house. Victron CT on the house grid input; the SolaX has its own CT on its circuit input, so in Self Use it zeroes only its own circuit (no shared CT, no loop fight). Confirmed 11 Dec: the SolaX circuit branches off downstream of the Victron CT (the Victron CT sees its net flow), and nothing else writes to the SolaX. Implication: SolaX export beyond its own circuit shows at the Victron CT as lower import and ESS backs off; with a slow SolaX target that is the intended split. | – | done 11 Dec (rated kW still to read from the label) | **Hard gate for SX5.** If the SolaX is behind the same grid CT the MultiPlus ESS regulates, both loops chase one meter. Never on the MultiPlus AC-out unless frequency-shift power control is confirmed. |
| SX1 | Off-GX read-only 24-hour capture and G4 register map | – | evidence not verified | The shipped GX reader does not prove a separate day/night capture, sign cross-check or dongle latency/reply-rate study. |
| SX3 | Document how SolaX power appears at the Victron CT | SX0 | topology documented | SX0 establishes the separate circuit downstream of the Victron CT. This does not constitute formal SX5 design sign-off. |
| SX4 | Battery-emulator status (optional): SOC / SOH / cell delta / temperature from its MQTT (or web JSON) on the same page; warn below 0 °C charge | SX2 | not started | Pack was at −6 °C on 11 Dec; charge limited to 3 A manually. |

| SX5 | Formal control-design sign-off: topology, ESS interaction, inverter-side expiry and battery guards | SX0, SX1, SX3 | not verified | Shipped push-only implementation and the recorded wiring do not establish formal sign-off or unattended commissioning. MultiPlus retains fast ESS control. |
| SX6 | Owner-supervised bench tests of inverter-side expiry and read-back | SX5 | five runs recorded | A 60-second lease expired in Self Use on run 5; Manual did not honor the target. This does not verify production 30-second expiry. |
| SX7 | Commission the default-Off push-only `solax-control` after #291/#296 | SX6 | implementation shipped; commissioning pending | Owner-supervised loss-of-GX/LAN test must show remote power ends within 30 seconds. See [commissioning](docs/solax-inverter.md). |
| SX8 | Optional, later: read-only Venus D-Bus service so the SolaX shows as a device in VRM | SX2 | idea | Never for control; ESS cannot control a third-party inverter. |
| SX10 | Owner + Claude: supervised bench test for a true low-power inverter wait state, including remote-control recovery. | SX9 | not started | Manual/stop switching writes EEPROM settings and blocks remote control (SX6 run 4); no production writes for this feature. |

**SX6 preparation, 11 Dec (historical; runs below).** Register layout from `homeassistant-solax-modbus`
`plugin_solax.py` (Gen4 direct VPP, mode 1; the official SolaX PDF could not be fetched, so cross-check against it when
available). One FC16 write of 13 words at holding `0x7C`: mode `1` (Enabled Power Control), set type `1` (Set), active
power S32 low word first (negative = discharge / export), reactive 0, duration (s), target SOC 0, target energy 0,
charge/discharge power 0, safety timeout (s). Revert = 13 zeros. Read-back: input `0x100` mode, `0x101` finish flag,
`0x102` target, `0x106` real power, `0x10A` / `0x10C` upper / lower. Values: −150 W, 60 s, 60 s timeout; script caps
at −300…0 W and 120 s. State before the test (read 21:04): VPP mode 0, battery 378.7 V idle, SOC 77 %, feed-in 0 W,
**use mode 3 = Manual** (not Self Use: after the timeout the inverter returns to Manual, so the owner decides whether to
set Self Use in the SolaX app first). AP upper / lower read 0 while idle (may only fill once VPP is active). The
Battery-Emulator allows only 0.5 A discharge (≈190 W at 385 V) and the pack is at about −6 °C, hence −150 W.
**SX6 run 1, 11 Dec 21:07 (owner approved):** a script bug (S32 encoding of −150 failed, the script did not stop)
wrote mode 1 with **0 W** target, duration 60 s, timeout 60 s. The inverter accepted it (input `0x100` = 1) but
**did not leave mode 1 on its own** within 120 s; the script's revert (13 zeros) at 21:09:51 returned it to mode 0.
Battery stayed idle (0–77 W blips), feed-in 0 W, AP target / real / upper / lower all read 0 throughout. Findings:
the write path works; the inverter-side timeout fallback is **not** confirmed (0 W target may count as "finished", or
the timeout field / duration semantics differ); the GX must therefore never rely on it alone. Script fixed (error stop,
correct S32 encoding).
**Runs 2 and 3 (21:11, 21:13), −150 W / 60 s / 60 s:** accepted (`0x100` = 1, `0x102` target = −150) but real
power stayed 0 W; AP upper / lower stayed 0 (the inverter allows 0…0 W); again no self-fallback, script revert worked.
Likely blockers, read afterwards: BMS limits the SolaX receives (input `0x24` / `0x25`) = 1.5 A charge / **0.5 A
discharge**; the emulator page still shows "Max discharge current 0.5 A (Manual)" after the owner set 3 A (not saved /
applied); inverter holding `0x24` (battery charge max current setting) = 0, `0x25` = 10.0 A; use mode 3 = Manual;
export limit (`0xB6`) = 400 W; pack −6 °C. Owner saved 3 A; SolaX then saw 1.5 A / 1.5 A (half of the emulator setting).
**Run 4 (21:18), same values:** unchanged: target −150 accepted, real 0 W, AP upper / lower 0, blips ≤72 W, no
self-fallback, script revert worked. The BMS current limit was not the blocker. Next suspects: use mode Manual, cold
pack (−6 °C), and an inverter battery setting (holding `0x24` charge max = 0). Next: owner switches to Self Use in the
SolaX app (and checks the app for battery alarms), then retry.
**Settings changed 21:24 (owner approved):** unlock `0x00` = 2014, use mode `0x1F` = 0 (Self Use), battery charge /
discharge max `0x24` / `0x25` = 30 (3.0 A); read-back of the current limits is holding `0x90` / `0x91` (30 / 30), not
`0x24` / `0x25`. Undo: unlock, `0x1F` = 3, `0x24` = 0, `0x25` = 100. In Self Use the inverter at once charged the
−6 °C pack at ~190 W from the grid (owner wants battery heating before charging; heater control not found in the
emulator).
**Run 5 (21:29), −500 W / 60 s / 60 s: works.** AP upper / lower became ±5500 W, battery −1.1 A ≈ −445 W for the
60 s duration, then finish flag 1, target 0, and remote control returned to mode 0 **on its own** (timeout fallback
confirmed in Self Use). Feed-in register `0x46` stayed 0 (wrong register or the SolaX circuit absorbed it; check the
Victron CT next time). Conclusion: Manual use mode was the blocker; Self Use is required for remote control.
Watch during the test: script output (every 5 s), Victron grid / MultiPlus power on the GX, emulator page
(limits, temperature, events).

**SX7 current behavior:** GX control is push-only (0 to −500 W, at most 250 W per step), default Off; Test previews without claiming a lease. In On and Self Use, the FC16 lease uses a 30-second duration and refreshes on the 10-second cadence. Low SoC/voltage, stale grid inputs and non-Normal run modes block support; loss of valid inverter telemetry stops refreshing the lease. Production commissioning requires measuring power return to 0 within 30 seconds of command loss, not extrapolating from SX6's 60-second bench result.

### Node-RED refactoring, grid control first (plan: [docs/node-red-refactoring-plan.md](docs/node-red-refactoring-plan.md))

Use the order in the 7 Dec plan. Keep unit tests and Test GX green before each split and measure before and after.

| ID | Task | Depends on | State | Notes |
|---|---|---|---|---|
| G2-SAFE | Safe mode on stale critical inputs. [Freshness design](docs/g2-safe-freshness.md) and unwired replay prototype on `g2-safe-design`; cached five-second re-emits still cannot distinguish frozen from steady. | G2 design | blocked: owner decision on safe-mode reaction; acquisition evidence still needs read-only hardware verification | Phase A `expected_fail`s unchanged (`grid-stale-inputs.yml` ×3, `grid-edges-stale-ct.yml` midnight); future default-OFF flag `g2-safe-mode` |

### Remaining heat-pump history audit

| ID | Task | Notes |
|---|---|---|
| H9 | Review that all data is stored | In progress (`h9-history-audit`): [candidate inventory](docs/h9-history-audit.md); node 36 adds DHW blocked/restore columns behind `h9-history-gaps` (default OFF). Follow-ups: trace aliases, dynamic fields and controller inputs to their producers and existing archives; design bounded history for remaining cross-stream values and transient decisions rather than widening the temperature archive blindly. |

### Heat-pump follow-ups

| ID | Task | State / notes |
|---|---|---|
| H16 | Heat pump idle follow-ups (found by H0) | (1) Done in #165. (2) Done in #187. (3) Diagnostics added in #222 (d#263); waiting for the next incident. (4) Most idle time (484 of 685 min in Nov 14–21) followed the pump's 3-min restart protection after defrost and waiting for the restart level (set − DP 121). Lowering DP 121 or raising the point would shorten the wait; owner decision. |

**H16(3), forced boiler stop:** `lib/heat-pump/dhw-tick.js` latches on one tick with an unavailable/stale HP, valve or bypass, or an invalid tank, cycle DP or relay reading. It cancels old-run writes immediately and waits for devices to become available before restoring heating. `lib/heat-pump/kick.js` yields to pending or active DHW and writes only DP 2, which this guard does not validate. A reported fan speed of zero is valid and does not by itself cause this stop. The first warning per latch now records the reason and a compact snapshot in the existing Automation log: event timestamp, each device's state and `lastData` age in milliseconds, raw HP DPs 15, 101–104, 108, 112, 115–116, 132–134, and valve/bypass DP 1. Missing DPs are omitted. No stop behavior changed.

### Remaining and deferred production work

| ID | Task | State | Notes |
|---|---|---|---|

### F6-ENERGY storage inventory

Paths are relative to `grid-control-logs/`. Sizes are logical bytes, not filesystem
allocation. A synthetic 24-hour winter day uses varying load/import, zero overnight
PV, and the node 19 and 20 formatters. Daily-gzip estimates include one header for
CSV and one gzip member per stream; batching itself does not change bytes.

| Stream | Cadence and storage | Plain / current / daily gzip | Readers and lifecycle |
|---|---|---:|---|
| `energy-YYYY-MM.csv` | Node 19 appends each closed hour; one header per month, no local gzip | 1,168 / 1,105 / 407 B/day (current excludes the 63 B once-per-month header) | Energy and Energy Detail (14/18), shade forecast (08), tariff restore and month history (63/68), Payback (48), Files, dated and full backups, month offload. Monthly rotation; no age-based deletion. |
| `energy-YYYY-MM-DD.log`, `summary-YYYY-MM-DD.log` | Legacy output retired in 19 and 17; no new rows | 0 / 0 / 0 B/day growth | Dashboard fallbacks; energy logs also feed Payback, tariff restore and dated archive/offload. Midnight cleanup removes matching top-level files with `-mtime +45`. |
| `grid-control-YYYY-MM-DD.log` | Node 20, timestamp and notification text, event-driven; 24 notifications modeled | 2,056 / 2,056 / 257 B/day | Files, backups and month offload; same midnight cleanup. The former `/data/grid-control-logs` root is backup-only in the current flow. |
| `grid-hour-budget/YYYY-MM-DD.csv` | Node 01, hourly status and verification CSV, one header per day, no gzip or automatic pruning | 1,539 / 1,539 / 348 B/day | Test GX runner and generic Files/full backup; not selected by dated mail or month offload. `progress.json` and root `hour-progress.json` are replaced checkpoints, not append logs. |
| `grid-live/YYYY-MM-DD.jsonl` | Node 01, 30 s samples, already flushed in five-minute batches; 2 MiB/day cap | 598,266 / 598,266 / 47,325 B/day | Grid Live restart restores the current and previous hours. Plain Oslo-day files, 14 days by default; generic Files and full backup, not dated mail or month offload. |
| `grid-live-1s/YYYY-MM-DD-HH+offset.csv` | Node 01, one sample/sec in memory; one write only for a closed hour that exceeded tier, 1 MiB/hour cap | 124,984 / 124,984 / 20,207 B for one retained hour; zero on a day without one | Grid dashboard hour picker and replay tooling rely on hourly filenames and offset. Same retention as coarse history; generic Files and full backup only. |

Keep the billing, notification and hour-budget formats: their combined modeled
savings are about 3.7 KB/day, with no high-frequency disk appends. The existing
cleanup already bounds active legacy notification files by age. No GX access was
needed.

**Grid diagnostic compression:** see F6-GRID-LIVE-GZIP in Done. This change is
separate from billing history.

### F6-SNAPSHOTS storage inventory

Paths below are relative to `/data/home/nodered` unless absolute. Local Docker/Test GX measurements are unavailable on this PC; these are writer-derived bounds, not live measurements.

| Path | Writer | Growth / retention |
|---|---|---|
| `grid-control-config/{files-dashboard-state,high-voltage-settings,controller-constants,heat-pump-automations,compressor-resource,payback,anenji-pv-gate,solax-control}.json` | 04, 05/06, 25, 40, 45, 48, 69, 77 | One replacement per save, no accumulating copies; 69 and 77 each stage one temporary file |
| `grid-control-config/bms-watchdog-good.txt`, `grid-control-logs/temperatures/catalog.json`, `/tmp/hp-alert-mail.json` | 30, 58, 47 | One replacement per update |
| `post-deploy-health.json` | Post-deploy monitor | Replaced bounded deploy/sample history |
| `.node-red/context/<scope>/*.json` | Node-RED localfilesystem, when configured | Rewrites scope files; synthetic Test GX uses memory (0 disk bytes by configuration). Live keys and custom store locations not verified. Automation log `events` is capped at 2,000 recent entries by default (`AUTOMATION_LOG_CACHE_EVENTS=0` disables the cap); source day files are unchanged. |
| `grid-control-backups/*.tar.gz`, `.offload-parts/`, `.month-offload/` | 26/28 and offload helpers | One compressed payload per create/upload, plus offload staging. Full archive pruning remains blocked: uploading parts is not proof of successful remote reassembly. Month confirmation applies to log files only. |
| `grid-control-logs/perf/perf-YYYY-MM-DD.jsonl` | 66 Health | At most 144 appends per UTC day in continuous operation; existing 4,000,000-byte daily cap, 14 dates |

### Needs owner decision (skipped by the Herdr loop, follow up later)

- **VIRTUAL-DEVICES-HP-POWER** — Heat-pump power needs an owner-only GX palette upgrade from 1.6.31 to at least 1.6.65; defer the virtual meter until then.
- **INFLUX-BACKUP off-site copy** — Local Omarchy backups are decided; whether and where to keep an off-site copy remains open.
- **B3** — Confirm the scope of solar generation forecasting from historical data.
- **B4** — Confirm the event and page-usage audit scope for the automation log page.
- **P-A1** — Should the GX owner-approval page proceed to threat modeling, and which actions should it cover first?
- **P-H1** — Should Herdr start through a hidden scheduled task, and when can logoff or reboot validation be done?
- **GRID-IMPORT-POLICY** — After a comparable GRID-LIVE-RECORD event, review load, discharge headroom and ESS/DVCC tracking before choosing a stricter import target or a lower VE.Bus current limit.
- **H16 (4), DP 121** — Keep the current restart settings, lower DP 121, or raise the curve point to shorten the post-defrost wait?
- **`HOUR_BUDGET_ENABLED`** — After reviewing the hour logs, switch on hourly control or keep the fixed controller in log mode?

## 4. Review follow-ups (deferred Low / Nit)

| From | Item |
|---|---|
| #55 | 2f charging follow-ups: CHG-1 `MaxChargeCurrent` integer type check; restore race in `scenario-controller.js` `restore()`. Check whether #72 / #74 covered them. |
| #56 | 9f UI follow-ups: page inventory stores the deploy stamp; expected errors bound to `127.0.0.1:1881`. Check whether #72 covered them. |

## 5. Test GX plan

| # | Task | State |
|---|---|---|
| 1 / 4 | Scenario engine + heat-pump scenarios | Done (#47) |
| 8a | Repo-only fixture | Done (#49, #58) |
| 8 / 8g | Scenario CI job, green | Done (#54, #72); #74 / #75 timeout cleanup |
| 2 | Charging scenarios | Done (#55); follow-ups in section 4 |
| 9 | Dashboard UI checks (Playwright) | Done (#56); follow-ups in section 4 |
| GX-CPU-100 / PERF-HOTSPOT-1 | Live verification of CPU savings and unchanged reaction timing | Hotspot changes shipped in #258 and cache-only routing in #273. Synthetic results are not live measurements. |
| 3 | Boiler logic scenarios (DHW schedule, shower prep, forced-cycle stops, missing data, Tuya offline) | Done: #114 |
| 5 | Edges: midnight, DST, month change, tariff tier change, sensor failures | Partially covered by #111, #125 and #160 (rollover, tier and DST). Keep the G2-SAFE expected failures for unresolved freshness behavior. |
| 7 | Tuya cloud / local API stub where the logic reads it | Done: #115 |
| — | Compare the Test GX with the live GX over SSH | Pending (needs GX access) |

CI speed work now lives under **CI-FAST-2**. Keep reporting image-build, stack startup and scenario timings
separately, and keep the aggregate `scenarios` required check.

Rule for logic branches: inventory every decision per function node first; done = every decision has a scenario;
production code unchanged; a found bug is marked `expected_fail` and fixed in its own PR. Every Test GX branch adds its
scenarios to the CI job.

## 6. Done (for reference)

- **SOLARASSISTANT-CONFIG-EVIDENCE** — Done in #324 (d#329, i#185). Node 69 publishes non-secret effective host
  configuration evidence separately from telemetry. The Omarchy collector distinguishes configured,
  confirmed absent and unknown. This read-only diagnostic leaves control behavior unchanged and needs no feature flag.

- **OMARCHY-VERIFIER-FIXES** — Done in this PR (`omarchy-verifier-fixes`, `d#328` unchanged): verify log
  coverage before failing and warn on known Tuya connectivity errors; distinguish failed captures from GX
  findings, report precise ESS read-back reasons, align quick/daily performance health, and skip optional MQTT
  when not configured. Node 01 already publishes the ESS feedback stamp; no producer change is needed.
- **VERIFY-NODELOG-IGNORE** — #322 (`i#182`): optional private `nodeLogIgnore` regex list for site-specific
  Node-RED errors. Built-in known-error rules run first; private matches are counted separately and warn.

- FLAG-CONTRACT-CI merged in #311 (`d#323 · i#171`): CI validates structured default-OFF metadata and literal IDs, runs the legacy output/write replay, and checks missing and corrupt journals fail closed.

- SX12: supervised restart merged in #305 (`d#318`); [Test GX passed](https://github.com/vzakusylo/victron/actions/runs/49161002205).
- Setup-node 7.2.0 merged in #306 (`i#166`).
- F3-VOKSEN-RULE implementation merged in #307 (`d#319`); merge does not prove live enablement.
- PERF-BLOCK-TIMING instrumentation shipped in #308 (`d#320 · i#168`); live acceptance remains open.
- FEATURE-FLAGS and PERF-OUTPUT-STAGE implementation shipped in #309 (`d#321 · i#169`); matched live acceptance and the enable decision remain open.
- PERF-GRIDLIVE-ENCODE implementation shipped in #298 (`d#313 · i#160`); live acceptance remains open.
- SX2 and SX7 implementation: GX reader and initial opt-in control merged in #291. SX-DEADBAND merged in #292; SX-LOGGING merged in #293; SX9 push-only leases, battery guards and daily history merged in #296. Commissioning remains open.
- SX-SMART-SUPPORT merged in #301 (`d#315`): use the strongest support request, not the sum. SX-DELIVERED-POWER merged in #302 (`d#316`), with stale readings excluded in #303 (`d#317`). The #302 smart-support scenario is open loop; SX-CLOSED-LOOP remains open.
- R1–R5: repo/agent setup (#91), Herdr hand-off (#101/#102), review gate and skills (#92), and build-time node includes (#93). AUTO1 shipped the then-current dev loop in #193. P-R1 archived the after-the-fact review of #103.
- NR7 slices: grid output and HP rule view (#215); HP scenes/dashboard (#216); grid write planning and messages (#217); devices and HP history (#218); driver, root disk and tariff views (#219); HP UI and owner curve (#220).

- **SX11** — #300, `d#314 · i#161`. Recognize SolaX run mode 20 (Normal (R)), so push can resume from a
  0 W remote lease when the existing guards pass. The Test GX fixture reports mode 20 during the lease.

- **PERF-ATTRIBUTION** — #297, `d#312 · i#159`. Separate Function sync time from waits, log UTC stall candidates,
  and correlate sync time with process CPU/RSS offline. SolaX coalesces unchanged status and reports link latency
  and slow settings I/O while preserving #296 control and history. Synthetic node 01 profiling put dashboard
  formatting, output staging and live recording ahead of the decision function; no control change. Isolated
  median fixture timings were about 0.007–0.015 ms for repeated telemetry and 0.040 ms for scheduled decisions
  on Windows/Node 24. No live settings-I/O/stall correlation established.

- **DBUS-CRASH** — #295, `d#310`. On 9 Dec, an uncaught D-Bus `ERR_STREAM_WRITE_AFTER_END` exited Node-RED;
  supervision restored control after ~35 s. Nodes 01 and 30 now abort expired connections, ignore late replies,
  and handle the driver's asynchronous `Hello` and socket errors without exiting. Redeploy aborts outstanding
  connections without clearing a replacement poll, and a timed-out BMS check cannot carry its force request into
  the next tick. A child process reproduces the uncaught error through pinned driver 0.4.13 when the `Hello`
  callback is omitted and verifies recovery with it. The emulator cannot end the client socket.

- **DEVICE-BACKUPS** (branch `device-backups`, i#151): nightly archives of the GX, both Pis, camera-ai and the PC's uncommitted knowledge to Omarchy, encrypted to Google Drive by its restic job. Setup, findings and open owner steps (restic permission fix, PC scheduled task, F7 host over Tailscale) in `docs/device-backups.md`.

- **REVIEW-FIX-3** (#287, d#304, i#144): Grid current-limit input validation, stored high-voltage booleans, manual deploy scenario gate, and Claude comment verdict gate. DHW findings deferred to Priority 2.

- **GRID-FRESH-3** — #286, `d#303 · i#143`. Pause manual discharge on stale load, freeze export-guard updates on stale CT, and isolate live-chart failures from control outputs.
- **GX-CPU-URGENT** — #284, `d#302 · i#142`. Bounded and cached the Files scan, moved Tuya polling into
  one long-lived child isolated from Node-RED, capped heat-pump retries at 60 seconds (room/Stua and SA1
  at five minutes), and added a CPU-pressure warning with recent top processes. Live before/after
  measurements are pending in Priority 1 questions.
- **GX-STUA-DISABLE** — #283, `d#301 · i#141`. Disabled the unreachable Stua hun Tuya node and its manual,
  automatic and cold-weather controls without changing the relay or erasing saved settings.
- **TESTGX-HEAVY-LOAD (available capture)** — #281, `d#300 · i#140`. Replayed the checked-in winter hour second by
  second in the harness and replayed its excursion as plateaus in Test GX. The existing closed-loop B6
  scenario still bounds curtailment delay and over-tier duration. Additional source captures are owner-dependent.

- **MONITOR-24H (repo side)** — #280, `d#300 · i#139`. The read-only off-GX digest groups new Node-RED errors without
  sending raw log text, summarizes deploy health and stalls, and reports OS CPU, memory and node elapsed-time trends.
  Omarchy timer and [owner installation](docs/perf/gx-monitor-24h.md) provided; not enabled on any host.

- **PERF-HEAVY-CONTROLLERS** — #279, `d#300 · i#138`. Node 40 skips the control-side forecast when it cannot request preheat and clusters each seed minute once. The dashboard still reports the forecast, including with shower force off. Node 01 required no change. `node tools/perf/bench-gx-cpu.js 2bd9014 --controllers-only` (Windows/Node 24.11.1, synthetic median ms/call): node 01 repeated CT telemetry 0.0072 → 0.0071 and scheduled decisions 0.0300 → 0.0298; node 40 with 32 observations 0.4011 → 0.1371 with shower force off and 0.4153 → 0.2011 with it on. These are harness timings, not live GX CPU measurements.

- **NR1-CALL-RATE-VERIFY (repo side)** — #278, `d#299 · i#137`. Offline counter-delta comparison against
  the 5.2 h profile plus the [owner-run procedure](docs/perf/nr1-call-rate-verify.md). No live GX run.

- **TIMER-AUDIT** — #277, `d#299 · i#136`. The [audit](docs/perf/gx-timer-audit.md) inventories 33 injects,
  11 Victron subscriptions and embedded timers, distinguishing configured cadences from archived GX timings.
  The Health countdown wakes only at displayed minute changes and stops when complete. Control cadence and
  D-Bus routing are unchanged; exact per-input rates still need an owner capture.

- **DEPLOY-FAST-FEEDBACK** — #276, `d#298 · i#135`. Finish after 15 minutes of stable OK/WARN per check,
  without crossing a flow restart. Stop on FAIL immediately and keep the 60-minute cap. Reuse the deploy
  mail's per-check results and links; show the run links next to the saved checks on the Health page.

**HERDR-LOOP-HELP (#275, d#297 · i#134):** Prompt quiet working workers for status, surface new `NEED-CLAUDE:`
lines and blocked screen excerpts, and keep the Herdr loop as a fallback for worker-driven auto-merge.

- **CI-FAST-2** — #275, `d#297 · i#134`. Full Test GX passed in **9:46** with a Venus image cache miss, a
  Venus layer cache hit and a Node-RED image cache hit ([run 47808516005](https://github.com/vzakusylo/victron/actions/runs/47808516005)),
  **9:53** with both image cache archives missing but Venus build layers restored ([run 47812095156](https://github.com/vzakusylo/victron/actions/runs/47812095156)),
  and **9:02** with both image caches warm ([run 47810415466](https://github.com/vzakusylo/victron/actions/runs/47810415466)).
  Baseline: 20:03 in #273. Split long files by measured runtime, reuse
  isolated stacks with the existing reset, and omit unused UI/debug tools and the redundant FlashMQ bridge
  from the synthetic CI image. All 105 scenarios retain their clocks and assertions; shard timeouts are 60 min.

- **HEALTH-D297 / DEPLOY-HEALTH-D297** — #275, `d#297 · i#134`. Archived run 47780540374 had one WARN and
  twelve FAIL samples; `node-errors` was the only failing check. The boiler valve's `Device not connected`
  GET at 08:32:21.771 UTC now warns. Per the owner's 7 Dec correction, this message warns for any managed
  Tuya node, regardless of timing or repetition; other node types and Tuya errors keep their existing rules.
  The SA1 empty reconnect wrapper at 08:33:45.275 still fails beside `EHOSTUNREACH`; defer to SA1-METER-HEALTH.

  | Run | Version | Replay on master → candidate |
  |---|---|---|
  | 47780540374 | d#297 | 1 WARN / 12 FAIL → 1 WARN / 12 FAIL. The failing samples drop from two owned errors to one (SA1). |
  | 47713139156 | d#296 | 13 WARN → 13 WARN (Stua policy and isolated 4-433 pair unchanged). |
  | 47702053417 | d#294 | 13 WARN → 13 WARN using first/last timestamps of grouped SA1 diagnostics; intermediate times were not archived. |
  | 47678075585 | d#293 | 13 WARN → 13 WARN (two SA1 timeout bursts and room key errors). |
  | 47601661205 | d#289 | 13 FAIL → 13 FAIL (unrelated writer errors). |

- **RPI-VENUS-4GB** — #246, `i#114`: pre-partitioned 4 GB image and setup for the Venus OS test Pi, working
  5 Dec. See the [handover](docs/rpi-venus-pi4.md) and `tools/rpi-venus/`.
- **P1/P2 Test GX** — #89: heating step-up and off-curve monitor scenarios. **BMS watchdog Test GX**:
  synthetic `bms-watchdog.yml` is in the required `scenarios` matrix.
- **ARCHIVE-TIMEOUT-COMPAT** — Superseded by B3-ARCHIVE-TIMEOUT-APPLET (GX BusyBox has no `timeout`).
- **F3-ROOM-TEMPS / F3-TEMPS-CHART / F3-STUA-HUN** — #241, `d#282`: manual Voksen sover heater
  switches, room chart without Temp hp (Stair retained, readings joined up to 30 minutes apart), and opt-in
  Stua thermostat with confirmed state, freshness/offline guards and a ten-minute minimum on/off time.
- **B6-FC-TIER-SPIKE / B7-HOUR-LOST-RESTART** — #242, `d#283`: curtail FORCE-CHARGE on an above-tier
  load and resume same-hour energy/peak checkpoints without counting downtime. The original spike was ~6.7 kW
  for 2–3 minutes against a 5 kW tier, with ~105 Ah deficit and earlier DVCC read-back warning. The historical
  07:00 hour (GX 0.09 kWh vs utility 2.49 kWh after the 07:53 restart) cannot be recovered from GX data.
- **F6-AIR / F6-EVENTS** — #253, `d#289`: batch writes every 20 s and gzip closed days. Available GX examples
  shrank from 181,538 to 45,316 bytes (air), 351,610 to 30,654 (automation), and 124,387 to 12,800 (sensors).
  Keep 400 air days, preserve PIR transitions and the plain cloud backfill window, and leave notification and
  curve files unchanged.
- **F6-SNAPSHOTS** — #250, `d#288` at merge: sample allowlisted sizes every ten minutes and bound perf JSONL
  to 14 UTC dates and 2,000,000 bytes/day. Live sizes not measured; don't prune archives on upload success alone.
- **8p / T1 (CI speed)** — #214, #253 and #273: layer/exact-image caching, shared images, grouped short files,
  fixture-only faketime, bounded Docker calls and scoped PR scenario selection. #253 cold run took 23:53;
  #273 full run took 20:03. Remaining work moved to CI-FAST-2.
- **HERDR-LOOP** — #251, `i#118`: watcher tracks workers and PRs, persists seen events, and hands off green PRs
  with resolved threads. Follow-up: HERDR-LOOP-HELP.
- **GRID-D283-HEALTH** — #243, `d#283`: gated SA1 GETs on connection, backed off native reconnects and surfaced
  outage time and redacted diagnostics. Two original errors rotated out; no classification change in #243.
- **F2-LOAD-TELEMETRY / F8-INFRA-BADGE** — #239 (`d#280`) added node CPU/memory attribution; #241 (`d#282`)
  added the deployed `i#` badge. Live memory measurement remains PERF-MEMORY-2.

- **TEST-GX-UPLOAD-ARTIFACT** — #274, `d#297 · i#133`: pin both Test GX uploads to
  `actions/upload-artifact` v7.0.2. Default ZIP uploads retain the existing artifact names and remain compatible
  with `actions/download-artifact` v8.0.2; no workflow inputs changed.

**PERF-CI-EFFICIENCY** — #273, `d#297 · i#132`, follow-up to #272:

| Task | Change and verification |
|---|---|
| Rooms cleanup | Hide offline Smart Life entries without a temperature; keep real readings. |
| Herdr auto-merge | Workers enable auto-merge on green ready PRs after addressing review and resolving every thread. Claude's Herdr loop is the fallback. |
| T2 | Reuse a successful full Test GX run for the same master tree. |
| T3 | Split six slow files; all 34 scenario bodies are unchanged. CI wall time is pending. |
| T4 | Select affected scenario files on PRs; master still requires a full pass for its tree. |
| T5 | Read approved Git sources once and overlap independent runner tests: local suite 113.4 s to 64.9 s. |
| NR1-CALL-RATE | Route six cache-only inputs around node 01, leaving direct CT and AC-load paths intact. Live call-rate measurement is pending. |
| GX-STALL-LOG | Persist bounded event-loop stall measurements in the perf log and display the count on Health. |
| PERF-MEMORY-2 | #259 analyzed the 5–6 Dec 24-hour capture, spanning reported deployments. Label any new capture with the applied SHA/revision and the attribution question it is meant to answer. |
| F1-DEPLOY-HEALTH | Save the applied commit and show each deploy's saved checks in its Health history row. |

- **DEPLOY-HEALTH-FAIL** — #272, `d#296 · i#131`: report SA1 Wi-Fi timeouts and their adjacent reconnect errors, and the exact room Tuya key error, as WARN without weakening the remaining health checks.

  `node-errors` was the only FAIL in all 13 samples of each archived run. Both room sockets
  (`rooms-tuya-01`, `stua-tuya-01`) logged `Key is missing or incorrect` once per run. TuyAPI throws it at
  construction for a missing or wrong-length key, before networking. Per owner decision, keep it visible as
  WARN for these two nodes even when repeated; no room-key investigation or change in this PR. No private
  files or live GX were inspected.

  | Run | Version | Owned errors beyond the two room sockets | Replay |
  |---|---|---|---|
  | 47560748923 | d#286 | None | WARN |
  | 47597513478 | d#288 | None | WARN |
  | 47601661205 | d#289 | `hpa-logfile-01` and `dv-aq-file-01` writer TypeErrors, fixed in #254 | FAIL |
  | 47627859533 | d#290 | None | WARN |
  | 47633187236 | d#290 | None | WARN |
  | 47639899475 | d#291 | None | WARN |
  | 47644796150 | d#291 | None | WARN |
  | 47660318897 | d#293 | None | WARN |
  | 47678075585 | d#293 | Two SA1 timeout bursts | WARN |

- **D296-DEPLOY-HEALTH** — draft #273, `d#297 · i#132`. Run 47713139156 applied d#296 at `2aa9df3`.
  `node-errors` was the only FAIL in all 13 samples. Times below are UTC on 6 Dec; counts are cumulative.

  | Samples (UTC) | Observed owned errors | Replay |
  |---|---|---|
  | 22:59:33, 23:04:34, 23:09:33, 23:14:33, 23:19:33, 23:24:34, 23:29:33, 23:34:35 | Three Stua timeout lines from 22:58:29 | WARN: zero failures, six warnings (Stua and SA1) |
  | 23:39:34, 23:44:34, 23:49:33, 23:54:36, 23:59:34 | Same Stua timeout plus the two 4-433 short-frame lines from 23:38:20 | WARN: zero failures, eight warnings (including the 4-433 pair) |

  BMS watchdog, SerialBattery, curve confirmation and GX notification were OK throughout. Curve and curve-offset
  skipped four samples during DHW/defrost or recovery; the SA1 meter warned on 12 samples. No other check failed.
  Per the owner's 7 Dec decision, every error from `stua-tuya-01` is WARN by node ID, regardless of message or
  repetition. Diagnostics are still reported; no Stua control changes are part of this policy.
  The 4-433 signature is consistent with a short Tuya packet reaching a parser header read. Reviewed palette
  5.4.0 (depends on TuyAPI `~7.7.0`) and fixture-pinned TuyAPI 7.7.1; the incident has no parser stack or
  installed-version inventory. The palette drops bad data and reports ERROR; Rooms clears the displayed switch
  state and blocks manual writes until feedback returns. No failed Rooms command was logged. Only the exact
  isolated, adjacent pair on 4-433 becomes WARN; another pair, an unmatched error or a command error still fails.
  Replay of the nine #272 reports above was unchanged: eight WARN, d#289 still FAIL. An intervening d#294 report
  (47702053417) contained no 4-433 errors; its grouped SA1 diagnostics lack interior timestamps for exact replay.
  Run 47694417723 failed before health sampling. No live GX access or deployment.

- **GRAFANA-PALETTE-FOLLOWUP** — #271, `d#296 · i#130`: fixed air temperature freshness, added `gx-palette-inventory.ps1` for read-only version reporting, and flagged incompatible live palettes without tying tests to the recorded version. Firmware upgrade and live verification remain owner-run.
- **GRAFANA-FOLLOWUP** — #270, `d#295 · i#129`: owner-run Grafana env helper, Venus system battery telemetry, rate-limited Influx inputs, and WaterHeater boiler temperature.
- **VIRTUAL-DEVICES** — #268, `d#294 · i#128`: publish air-monitor room, outdoor and boiler temperatures on the GX.
- **VENUS-GRAFANA** — #268, `d#294 · i#128`: opt-in InfluxDB writer and provisioned read-only Grafana dashboard.
- **HOUR-BUDGET-LIVE-CHECK** — #268, `d#294 · i#128`: [read-only observations](docs/perf/hour-budget-live-2026-12-06.md); the owner ended monitoring before the 22:00 UTC check.

- PIN-ACTIONS-SHA (#260, d#293 · i#126; owner priority 1, 2026-12-06): Pinned external workflow actions to release commits except the unchanged Claude review workflow, and added weekly Dependabot updates and a regression test.

**MEMORY-ROOT-CAUSE** (#259, d#293 unchanged, i#125) — [24-hour capture](docs/perf/memory-2026-12-06.md):
no segment exceeded 2 MiB/h (max RSS fit +1.36 MiB/h; max 30-minute-minimum fit +1.68 MiB/h).
No production fix justified; recommend seven uninterrupted days to investigate historical high RSS.

### Combined performance, grid and Stua changes (#258, d#292 · i#124)

| Part | Completed work |
| --- | --- |
| 1 · TGX-FAKE-MONOTONIC | PR CI `47651284838` failed with HTTP fetch and admin preservation timeouts, not hour-budget assertions. Fall back to the master-proven rates (dinner x2, all other cases x1) while keeping Node-RED monotonic time real for these shards. Master CI `47638194581`: 19m 05s wall; main 8m 07s, compat 6m 43s, late 3m 00s. Confirmation pending. |
| 2 · PERF-HOTSPOT-1 | Skip redundant grid input work without delaying CT spike response; cache deploy-health parsing. |
| 3 · GRID-USAGE-MONITOR | Observe hourly imports, distinct daily peaks, allowance overruns and time above setpoint. Retain 62 days and distinguish repeated DST hours. |
| 4 · STUA-COLD | Add opt-in cold target and grid-risk switch-on guard, with a Test GX matrix scenario. |
| 5 · Herdr worker gate | Defer auto-merge while the matching worker is working or blocked, or its status cannot be established. |
| 6 · GX-CPU-100 | In progress (`gx-cpu-followup`, d#293): [live measurements and proposed fix](docs/perf/gx-cpu-after-d293.md). Node 01 still runs at 6.55 calls/s and 5.72% of one core in measured function time; split cache-only telemetry ingestion from controller ticks after verifying freshness and peak preservation. |
| 7 · DVCC-INTEGER-FEEDBACK | Write and verify whole amps without weakening true mismatch alarms; update three CHG-1 scenarios. |

- F9-HOUR-BUDGET-PEAK removed by owner 6 Dec; grid controller keeps its current tariff-derived allowances and caps.

- **F6-GRID-LIVE-GZIP** — #256, `d#291` / `i#123`: gzip closed Oslo days and hourly traces off the control tick, retaining per-hour access and mixed-format restore/replay. Level-one gzip on synthetic fixtures: 633,750 → 62,737 B per 2,880-row day (90% smaller), and 168,188 → 33,154 B per 3,600-row hour (80% smaller). Files preview and full backup already handle both formats. Live sizes were not measured.

- **F6-ENERGY** — #255: Keep the monthly billing CSV. The synthetic winter day adds 1,105 B of rows vs. 407 B with daily gzip, with one append per hour. Legacy energy/summary logs no longer grow; notification logs already age out. See the F6-ENERGY inventory for diagnostic streams and follow-up.

- **DAY-WRITER-ONSTOP** — #254, `d#290` / `i#122`: restore the automation and air-quality writers after #253 and report failed deploy health once per run. On deploy run `47601661205`, the two Tuya key errors repeated once each at startup; run `47597513478` already showed both on `d#288`, and neither node's configuration changed in #253. No Tuya change.
- **F6-HEATPUMP** — #254, `d#290` / `i#122`: 2,880 synthetic node 36 samples with 40 DPs (one changes) yielded 79,480 B/day plain, 15,824 B/day with existing hourly gzip and 1,599 B/day with hypothetical daily gzip. Daily packing would save another 14,225 B/day (~5.2 MB/year for this fixture) but remove per-hour access (up to 3,350 B inflated per hour now vs. 79,480 B for a whole day) and require changes to readers and archive tooling. Keep the hourly format; no live GX measurement.

- **LOAD-PROFILES-LEARN** — #252, `d#288` / `i#120`: owner-labelled oven, hob, microwave, kettle and coffee maker
  fixtures. The cadence-aware audit matched 9/14 annotated edges; eight fixtures remain synthetic
  ([results](docs/load-profiles.md)).

- **DEPLOY-FORCE** — merged in #248 (`d#287`, `i#116`). The manual `unit-and-review` gate can skip Test GX verification without bypassing owner approval, drift checks, or deploy safety checks.
- **DEPLOY-FORCE-REVIEW-RERUN** — implemented in #249 (`d#287`, `i#117`), awaiting review. Follow-up to the #248 review: accept successful Claude rerun checks attached to the exact merged PR head.

- **GRID-HOUR-BUDGET** — #245, `d#286 · i#113`. Added [hourly import planning and measured checks](docs/grid-hour-budget.md). First deploy keeps the fixed controller active while recording the hour log; the owner can opt in after reviewing it. Moved Grid control status and the 1 s recording to the Grid tab after Analytics, leaving Protection for HV settings, and repaired graph gaps, fill, axes, legend and empty summary. All ten plant cases and the recorded-hour replay passed; added budget-on Test GX companion cases.

- **GRID-LIVE-1S-GRAPH** — #243, d#284 / i#112. Select a saved Oslo hour or the current breached hour on Grid control status. Plot 1-second grid and AC load, tier, and recorded force-charge tier holds. Reads are capped at 1 MiB and 3,600 samples per hour; legacy files still display.

- **GRID-CURRENT-VOLTAGE** (#242, d#283 · i#111) — calculate the VE.Bus current limit from the five-minute grid-voltage median, with bounded readings, stale/nominal fallback and at most one changed target per minute. Show the voltage and its source on the status page.

- **GRID-LIVE-RECORD** (#242, d#283 · i#111) — fast FORCE-CHARGE curtailment on a fresh above-tier CT or AC-load reading; 30-second logging and dashboard, with one-second detail for breached hours. Checkpoint the open tariff hour so a same-hour restart does not discard its accumulated energy. Test GX scenarios added; local Docker engine did not answer.

**#240 AN-PV (`anenji-pv-charge-gate-b`, d#281 · i#109).** Added the opt-in Anenji PV gate,
defaulting to Test with no command target selected. Read-only SolarAssistant history had comparable
samples on Dec 1–3. In five-minute bins with AC load and absolute grid power at or below 5 W,
the lowest PV means with at least 10 W of battery charging were **140 / 138 / 137 W**. At 40–100 W PV,
discharging bins averaged **25–36 W**; on Dec 3 six discharging bins at zero PV averaged **35 W**.
This supports 140 W as a starting threshold, not a universal crossover.

Read-only MQTT discovery confirmed the four writable settings. Output priority may favor utility,
but there was no AC input in the capture; charger priority chooses charging sources, not whether the
inverter drains the battery. Power saving can cut light loads; the remote switch can cut AC output and
remove the readings needed to wake automatically. Zero Export to CT is unrelated and not offered.
No target is preselected; no live settings were changed. Verify both values, AC-load continuity and
recovery behavior on the inverter before enabling On.

- **PERF-NODE-LOAD** (#239, d#280): Health ranks Function handler load and shows bounded heap history and context-size estimates. The local wrapper benchmark measured 0.00020–0.00035 ms/call; GX hardware overhead is unverified.

#238 AN-READ (`anenji-inverter-read-side`, d#279 · i#107): corrected PV topics, battery direction and MQTT
availability; added read-only metrics and startup login from private settings. At zero PV and load, the
SolarAssistant capture showed -0.7 A / -37 W, confirming discharge. The charge gate is not part of this PR.

- **F7-CHUNKED-OFFLOAD** (#237, d#278 · i#106): Resume 1 MiB uploads for the oldest closed month and full backups. Omarchy verifies the parts and whole archive before publishing it; the owner checks the joined copy before confirming F7 deletion. Unit coverage includes chunk boundaries, retries, resume, disk reserve, and dashboard command validation.

**ANENJI-INVERTER (#236, d#275 · i#105):** Added a read-only SolarAssistant MQTT dashboard isolated from grid control and a synthetic Test GX scenario. Live topics, battery sign convention and energy reset period still require an authenticated broker capture.

**B4-PERF-LONG-RUN (#235, d#274 · i#104):** Fixed long-run timeouts with fixed sampling deadlines and proportional SSH slack. Streamed samples remain available on disconnect; detached runs can be fetched later.

**PERF-MEMORY-2 (#235, d#274 · i#104):** Added RSS slope, anonymous/file-backed RSS, swap and state-file sizes. #259 analyzed the [5–6 Dec capture](docs/perf/memory-2026-12-06.md); it did not reproduce or explain the earlier high RSS.

**T-RESTORE-GX (#234, d#274 · i#103):** Added the local full-archive restore drill and masked, read-only comparison. Synthetic archive extraction is covered by unit tests. Node-RED starts in network-disabled safe mode, without the Venus simulator or credential decryption. First real backup and live comparison remain owner-run.

**B2-WARMUP-BUTTON (#233, d#274 · i#102):** Node 37's UI allowlist dropped the Heat Pump page's `heatWarm` start and cancel commands before they could reach node 40. The router now forwards both; the dashboard shows the expiry and existing hold reasons, and the harness covers restoration on cancellation and expiry.

**B3-ARCHIVE-TIMEOUT-APPLET (#232, d#273 · i#101):** Backup page "Send by e-mail now" and the Monday 07:00 weekly run failed on the GX because BusyBox lacks `timeout` (owner report 3 Dec, live d#270). Dated mail and month offload now probe for a usable timeout applet and fall back to a Node process-group watchdog. Owner verifies the button after deploy.

### PERF-MEMORY (#231, d#271 · i#100)

NR1, 15 minutes on the GX:

| Metric | 22 Nov (d#207) | 2 Dec (d#269) |
|---|---|---|
| CPU | 20.5% | 18.5% |
| RSS mean / max | 352 / 364 MiB | 375 / 395 MiB |
| Spawns/h | ≥584 | 96 |

`node --expose-gc tools/perf/heap-nodes.js [ref]`, Node v24.11.1, 24-hour synthetic runs
(Payback loads 8,760 hours). Post-GC growth includes harness and JIT allocations; key release is
the marginal heap drop when clearing the key, not an RSS estimate.

| Node / key | Before, KiB | After, KiB |
|---|---:|---:|
| 42 Automation log, node growth | 313.2 | 282.5 |
| 42 `days`, key release | 5.0 | 0.9 |
| 46 Local sensors, node growth | 4080.7 | 4038.4 |
| 46 `buf`, key release | 44.5 | <0.1 |
| 48 Payback, node growth | 1275.2 | 981.3 |
| 48 `hours` → `hourSeries`, key release | 1205.3 | 916.8 |

The log retains at most 90 live day counts (the page shows 21); individual events and files are unchanged.
Local sensors copy the incomplete line rather than pinning the completed chunk. Payback keeps all its inputs
but discards the parsed row objects after packing them; read/save/reset outputs matched over 8,760 mixed hours.
Reviewed bounded tracking, receipt and curve caches and checked template flags: four editor/navigator
templates still have `storeOutMessages` enabled, with no NR4/NR8 replay regression found.
These fixtures do not explain the GX's 23 MiB RSS increase. The owner re-runs NR1 on the GX after deployment.

- **F7-MONTH-OFFLOAD** (#230, d#270): Pack the oldest closed month, mail and rsync the complete archive, and require a single-use seven-day owner confirmation before removing unchanged source files. [Target setup](docs/gx-omarchy-backup.md): `omarchy:/home/user1/gx-backups` over SSH with the owner-created key `/data/home/root/.ssh/id_ed25519_gxbackup`, restricted to that folder on Omarchy. The owner will provision and verify restricted key access for `nodered`.

### PERF-HOTPATH-2 (#229, d#269 · i#98)

Synthetic benchmark (Node 24.11.1 on Windows, 500 warmup and 1,000 measured ticks per path;
retained heap delta after GC, not total allocation). Direct dashboard payloads only; control and exec messages
are excluded. Single-run figures are indicative, not GX timings; unchanged nodes are useful noise references.
Node 01 receives steady inputs, so its unchanged dashboard snapshots are suppressed; zero bytes here does
not estimate its publication volume on a live GX.

| Path | ms/tick before → after | Bytes/tick before → after | Retained KiB before → after |
|---|---:|---:|---:|
| 01 grid control | 0.0575 → 0.0380 | 0 → 0 | 210.2 → 191.9 |
| 34 heat pump state | 0.0278 → 0.0274 | 0 → 0 | 59.3 → 40.8 |
| 40 heat pump tick | 0.1375 → 0.1274 | 3268 → 3268 | 58.2 → -65.8 |
| 29 device status sample result | 0.0440 → 0.0285 | 2096 → 2096 | 65.7 → 64.0 |
| 29 device status refresh | 0.0057 → 0.0048 | 2096 → 2096 | 30.5 → 48.0 |
| 14 hourly widgets | 0.0084 → 0.0089 | 2361 → 2361 | 24.7 → 9.9 |
| 02 analytics | 0.0445 → 0.0192 | 2066 → 2066 | 67.9 → 15.3 |
| 50 devices read result | 0.0353 → 0.0229 | 2429 → 2429 | 81.7 → 81.5 |
| 50 devices refresh | 0.0140 → 0.0102 | 0 → 0 | 96.6 → 96.8 |
| 57 temperature history request | 0.1674 → 0.0117 | 0 → 0 | 6.2 → 25.6 |
| 57 temperature history result | 0.0044 → 0.0021 | 79 → 79 | 2.2 → 1.6 |

Only 02, 29 and 57 changed. Kept publications intact: analytics refreshes templates without replay,
device status includes fresh timestamps and watchdog readings, and node 50 also feeds temperature recording.

- **PERF-HOTPATH** (#228, d#268 · i#97): reuse the Oslo dashboard date within each UTC hour and reuse the DHW page model for its status line, keeping the two dashboard outputs independent. Grid write decisions and pacing are unchanged.

Local benchmark (`node --expose-gc tools/perf/bench-nodes.js`, Windows, Node 24.11.1; 1,000 ticks after warm-up, one baseline run and median of three optimized runs). These are harness timings, not Cerbo GX measurements; retained heap deltas vary across runs.

| Node | Before (ms/tick) | After (ms/tick) |
| --- | ---: | ---: |
| 01 Grid control | 0.1159 | 0.0251 |
| 40 Heat pump automations | 0.0682 | 0.0570 |
| 29 Device status | 0.0186 | 0.0194 |
| 34 Heat pump state | 0.0163 | 0.0143 |
| 14 Hourly widgets | 0.0057 | 0.0046 |

- **F6-COMPACT-DATA** (#226, d#267): Inventoried stored files and compacted new room-temperature days without rewriting old files or reducing precision. Synthetic size: 100,224 to 74,304 B/day. Remaining sets are tracked separately.

- **F5-SEND-MAIL-BUTTON** (#225, d#266): The button suppressed clicks while busy and feedback appeared outside the mail card. Show start, busy, sent and errors inline, preserve the busy lock across refresh replies, and disable command replay.

- **F4-WEEKLY-ARCHIVE** (#224, d#265): Report the failing stage, exit status, and stderr tail; fall back to BusyBox when `timeout` is absent from `PATH`. The old error identified only status 125, 126 or 127, so the exact GX cause remains unconfirmed. Mon 2026-11-30 09:42 was completion, not start; overdue ticks wait until idle and failed attempts retry after an hour.

- **G3-TRACKING** — Log physical import divergence separately from G3 command read-back. The 2-minute average must remain outside max(350 W, 8%) for 5 minutes. Log-only with billed-hour projection; no notices or control changes (#223, d#264 · i#93).

- **HERDR-WATCH** — Add the five-minute Herdr watcher, document the owner rule, and cover the watcher contract (#221, d#262 unchanged, i#91).

- **NR7** — Done (#214–#220, d#262); node 40 still 956 lines; whole-section splits (tick, pump) left as optional future work.

- **NR7 heat-pump scene-step slice** — Extract node 40's pure command and delay descriptors to `lib/heat-pump/scene-steps.js`; leave dispatch and timers in place (#214, d#256 · i#84).
- **Test GX Venus build layer cache (8p / T1 step 3)** — Reuse pinned-revision layers when the full-image archive misses (#214, d#256 · i#84).
- **Battery round-trip efficiency (B8)** — Devices reports DC efficiency from driver counter deltas, correcting input by the SoC change times usable capacity and waiting for at least one full equivalent charge (#214, d#256 · i#84).
- **Document the `victron-gx` MCP connector (B5)** — Explain setup, discovery, and a read-only smoke check in `docs/agent-mcp.md` (#214, d#255 unchanged, i#84).
- **Temperatures page (B6)** — Room-sensor history, day paging, and toilet motion already exist. Distinguish missing archives and unidentified sensors from a real zero-report day (#213, d#255, i#83).
- **Keep backup mail results consistent on interruption** — #69 follow-ups (#212, d#254, i#82). Refresh the backup list on interruption and suppress automatic retries when the sender already confirmed success.
- **Explain DHW draw estimates** — #61 follow-up (#212, d#254). Explain when the dashboard can miss draws without changing the estimator.
- **Explain warm-up curve hold delays** — #65 follow-up (#212, d#254). Note beside the controls that a DHW cycle or pump-off hold can delay applying or removing the warm-up curve.
- **Document the DHW P23 hard pin** — #67 follow-up (#212, d#254). The `staleOutdoorCycle` alias is already absent; document why the regression test keeps `P23_START = 15`.
- **Match DHW input bounds to the controller** — #68 follow-up (#212, d#254). Add HTML minimums and maximums from the existing DHW validation without changing controller behavior.
- **Explain band ownership of DP 121** — #66 follow-up (#212, d#254). Show the hand-edit warning beside the band setting when enabled; the page has no direct DP 121 input.
- **Make the backup mail lock test deterministic** — #69 follow-up (#212, i#82). Acquire the competing lock synchronously and skip the contention test when `flock` is unavailable.

- **Dev loop UTCP manual** — Read-only status, progress, recent errors and logs using dashboard authentication (#211, d#253 unchanged, i#81).
- **HERDR-PROMPT-STALL** — Retry submitting stalled Herdr prompts without retyping them, and notify on initial prompt failure for an idle worker with no commits. Landed via #209 (`e747093`, d#253, i#80).
- **Bound dated archive mail repacks** — #69 follow-up (#209, d#253, i#79). Worst case: 2 initial packs + 3 × 5 repacks = 17 tar writes and validations. At an illustrative 40 s per pack, packing alone takes 680 s (not measured on GX). A 420 s packing deadline and 540 s total deadline, plus up to 5 s signal grace, leave room for cleanup before the 600 s exec timeout. Synthetic shell tests cover short estimates and interruption.
- **AUTO1-PICKER-TIER** — List the Herdr worker tiers in the picker prompt and record a `standard` fallback for invalid choices (#208, d#252 unchanged, i#78).
- **AUTO1-PICKER** — Use Claude Code Opus for the dev-loop picker; workers remain Copilot (#203, d#252 unchanged).
- **G3-DAILY** — Reset the feedback notice count at the Oslo day boundary (#195).

- **SA1 meter offline health warning** — Treat `Device not connected` as WARN only for the SA1 meter (#207, d#252 unchanged, i#77).

- **Windows dev loop token rotation** — Added the `loop-token` skill and token page helper (#206, d#252, i#76).

#205 AUTO1-HERDR-START (`auto1-herdr-start`, d#252 unchanged, i#75): capture PowerShell output and retry
the retained pick up to three times. A missing `-File` script reproduces exit 64; the original failure's
stderr was lost, so its exact cause remains unconfirmed.

#204 AUTO1-PICKER-JSON (`auto1-picker-json`, d#252 unchanged · i#74): recover fenced and prose-wrapped
picker JSON, surface bounded and redacted diagnostics, and only alert for pinned owner-go rows.

#202 NR8 (`nr8-memory`, d#252 · i#72): disable unnecessary Dashboard replay and stream five history
reads without changing grid control. Synthetic mean/peak RSS was 180.55/184.94 MiB before and
182.48/186.77 MiB after; lower steady RSS was not demonstrated. Live measurement is deferred.

#201 AUTO1-WIN (`auto1-windows-herdr`, d#251 unchanged · i#71): run AUTO1 in a Windows
terminal with the dashboard, Herdr workers, a peer guard, and scoped token rotation.
Windows and Linux unit tests passed; the Windows launcher and dashboard completed dry cycles.

#200 T1-GRID-LEAP (`t1-grid-leap`, d#251 · i#70): preview February 29 in leap years and March 1
in non-leap years without changing tariff season control.

#199 AUTO1-PATH (`auto1-loop-path`, d#250 unchanged · i#69): resolve the Copilot CLI
under Omarchy systemd and report a missing executable once.

#198 AUTO1-TIMER (`auto1-loop-timer`, d#250 unchanged · i#68): fix dashboard timer status
and bus diagnostics, add scoped token rotation and expiry warnings, and document Omarchy setup.

#197 AUTO1-FIX (`auto1-omarchy-setup`, d#250 unchanged · i#67): add the Omarchy installer,
fix loop status and backlog selection, allow configured MagicDNS hosts, and ship the dashboard
deploy workflow, control feedback, timer status, redacted logs, and readable status display.

#196 T1-GRID-FLAGS (`t1-grid-flags`, d#250 · i#66): report only selected fixed HV support and force-charge flags without changing control outputs.

#194 AUTO2 (`auto2-loop-control`, d#248 unchanged · i#64): add the Omarchy dev loop
control page and CLI controls, plan preview, worker status and logs.

#193 AUTO1 (`auto1-dev-loop`, d#248 unchanged · i#63): add a LangGraph-based autonomous dev loop under
`tools/dev-loop` with state locking, dry-run safety, backlog selection guardrails, worker orchestration,
blocker notifications, install/systemd assets, deploy workflow wiring, and dedicated pytest coverage.

#192 HP-F1 (`hp-f1-pause-followups`, d#248 / i#62): keep retrying safe pause restores and warn once;
add frost/tank hysteresis with a ten-minute recovery dwell, bound the curve log during I/O failures,
hold P23 raises after gentle reductions, and leave legacy DHW blocks non-retryable. Unit tests cover
those transitions and match the d#247 default-settings write trace.

#191 HP-L1 (`hp-l1-curve-change-log`, d#247 · i#61): persistent, rotating P23/P24 and owner curve change history,
with writer attribution and heating details. The Heat Pump page shows the latest 50 rows and 24-hour writer counts;
D-R14 and the deploy mail carry the latest five. AI1 remains open for off-GX explanations only.

#191 HP-P1 (d#247 · i#61): timed standby and Resume now, persisted across restart. Active DHW cycles finish normally.
Freezing or unknown outdoor temperatures and low or unknown tank temperatures override the pause. The tank floor is the
lowest configured tank target minus hysteresis.

#191 HP-R1 (d#247 · i#61): opt-in Er03 retry, default two attempts after a 30-minute delay and clear fault.
The attempt count survives restart; an exhausted block still uses the existing alert.

#191 review follow-up: local control can always switch Off. Off cancels standby and any pending restore;
an unconfirmed automatic restore also times out after two minutes and logs manual recovery instructions.

#191 HP-G1 (d#247 · i#61): opt-in compressor frequency, curve rise, P23 step and spacing limits and Silent preference.
Sustained high Hz lowers P23 after three minutes. The synthetic Test GX pause and gentle heating scenarios passed.

#190 Copilot worker model tiers (`d-r14-post-deploy-monitor`, d#246 · i#60): checked in the launcher and
tier definitions; documented low reasoning effort by default, overrides, and the status-bar model check.

#190 HP-B1 Heating curve cap (`d-r14-post-deploy-monitor`, d#246 · i#60): the old limit capped only the
power boost, not the combined warm-up and band offset. The DHW coefficient solver could round up P23 and
steepen P24 beyond P23 40. The old calculation used the owner baseline, so a restart did not directly add
on top of the pump curve, but it could lose track of an offset the pump retained. Heating now reconciles
the reported coefficients, caps the combined rise (4 °C by default), and never raises P24. D-R14 checks
the observed pump target against the owner target. Test mode or local control OFF is explained before
the curve limit. No live GX access.

#190 D-R15 GX notification output (`d-r14-post-deploy-monitor`, d#244 · i#60): restore the custom output's
missing string `pathObj`; palette v1.6.31 dereferenced `pathObj.disabled` on every incoming alert. The grid
feedback alarm is consistent with the 15-minute cadence but the log excerpt does not identify the sender.
D-R14 now reports new notification-output errors as their own check. No live GX access.

#190 D-R14 Post-deploy health (`d-r14-post-deploy-monitor`, d#243 · i#60): configurable checks every five
minutes for one hour after a Deploy GX code apply; saved health history and a read-only Health page. A final
failure turns the deploy job red and is included in its mail. Verified with fake GX readings and a simulated
clock; live GX and local dashboard rendering were not checked.

#189 G3-COOLDOWN (`g3-cooldown`, d#242 · i#59): use elapsed time for the 15-minute grid feedback notice cooldown. Forward and backward clock changes no longer alter it; legacy persisted notices start a conservative cooldown.

#188 T1 grid slice (`t1-grid-coverage`, d#241 unchanged · i#58): inventory node `01` decisions and add 49 mutation-checked unit tests. Findings are tracked separately; no production changes.

#187 H16(2) (`h16-owner-curve-boiler-stop`, d#241 · i#57): a partial DHW restore readback (P23/P24 27/5) can no longer overwrite the saved owner curve (33/5). Pump readings initialize a missing baseline; only a confirmed owner Apply replaces a saved one.

#186 HP-M2 stage 3 (`hp-m2-curve-owner`, d#240 · i#56): enforce a shared P22–P24 lease and an independent DP 121 lease. Keep automatic curve SETs paced and ordered under one generation, compose warm-up / band / boost against the owner's curve, and confirm both owner Apply coefficients under the same live lease before saving them. Automatic curve leases use elapsed time so a wall-clock jump cannot split a queued curve group.

#185 HP-M2 stage 2 (`hp-m2-mode-writer`, d#239 · i#55): enforce DP 2 writer priority (protection > DHW > recovery > kick > heat > owner) with bounded leases and generation checks at dequeue and verification. Rejected requests are not replayed; a kick that never sent Smart cannot restore Silent. Curve and hysteresis enforcement remain stage 3.

#184 HP-M3 Heat pump write attribution (`hp-m3-attribution`, d#238 · i#54). Tag dispatched DP 2, DP 121 and P22–P24 writes with HP-M2 writer labels. Log and digest unexplained read-back changes with old/new values and observation time; mismatch mail names the requester and last observed writer. No SET behavior change.

#183 D-R12 follow-up: heat-pump restart settle (`deploy-restart-settle`, d#237 · i#53). With fresh, clear telemetry and no recent defrost, seed DP 103 and settle for 2 minutes. Keep the 15-minute hold for defrost or unknown startup conditions. The D-Bus pin shipped separately in #180 and was corrected in #181.

#182 D-R13 Auto-deploy WAIT retries (`d-r13-deploy-wait-retry`, d#236 unchanged · i#52): retry eligibility, drift and the window every 15 minutes for up to two hours. Skip a stale run or one superseded by a newer automatic deploy; report window expiry separately from deploy errors. Manual dispatches do not supersede waiting runs. Verified with fake GX and a simulated clock; no live GX access.

#181 D-R12 pin correction (`deploy-pin-0413`, d#236 · i#51): pin both Function nodes and Test GX to `dbus-native-victron@0.4.13`. Deploy run 45482443134 stopped before writing because Node-RED loads 0.4.13 from its user directory, not the unused 0.4.6 copy in `externalModules`. Preflight stays strict.

#180 D-R12 Deploy restart side-effects (`deploy-pin-dbus-native`, d#235 · i#50): originally pinned `dbus-native-victron@0.4.6` in both Function nodes and Test GX; superseded by #181 because the GX loads 0.4.13 from `userDir/node_modules`. Preflight blocks any mismatch without posting the flow. **Recommendation: keep the 15-min restart quiet period.** On 24 Nov, apply 45447773391 started 16 min after the last defrost start, with ~20 min until the next predicted start, and restarted modified nodes. The reported 46-s control interruption during the module install does not measure heat-pump sensor recovery. Restart loses the recent defrost state, and H8 showed that missing readings can hide a defrost exit. Shorten only if a replay with fresh post-restart readings demonstrates reliable recovery. No heat-pump behavior change or live GX access.

#179 HP-C2 Curve slider back (queued) (`hp-curve-slider`, d#234 · i#49). Preview the P23 adjustment at the 10-minute outdoor average and queue it on release with the stored P24. Advanced Apply uses the same queue and two-readback confirmation. Unit regression covers preview, release, pending and DHW refusal, and forwarding without a direct pump write.

#178 HP-C1 Curve model: drop pump outdoor (`hp-curve-model`, d#233 · i#48). Use the defrost-held DP 103 average; report capacity instead of escalating lag at ≥ 85 Hz with non-falling supply. Replace the slider with one low-priority P23/P24 batch and save only on two fresh readbacks. The idle scenario now verifies a valid sensor average before inducing a stop: during startup the restart level is unknown, not inferred from DP 125. No live GX access.

#177 D-R11 Admin API keep-alive EPIPE (`deploy-no-keepalive`, d#232 unchanged · i#47): use fresh connections for all GX admin requests. On a pre-response reset, retry the whole-flow POST once only if the live revision is unchanged; otherwise verify without reposting. Fake-GX replay covers the 1 MiB POST, retry, and verification paths; no live GX access.

- #176 R6: consolidated live GX runner guidance and archived the three handoffs (i#46, d#232 unchanged).

#175 G6 follow-up (`grid-g6-split`, d#232 · i#45): move the remaining grid decision stage and bookkeeping tick assembly into node-local includes, leaving `01` as loop wiring without changing behavior.

#174 D-R10 Adopt live GX input settings (`adopt-gx-inputs`, d#231 · i#44): adopt the six input names and periodic reporting settings, and translate their emitted topics to the controller's existing topics. Both deploy gates accept drift already matching the target and ignore layout order. Offline replay of run 45406703938 accepts 12 fields and reports no changes for the six inputs; no live GX access.

#173 D-R9 Whole-flow deploy (`deploy-whole-flow`, d#230 unchanged · i#43): replace the per-node opt-ins (D1, D-R2–D-R6 and P-D1) with a recorded Git baseline drift gate and revision-guarded whole-flow deployment. Use deterministic Tuya file-secret references for both commits. Fake API tests and an isolated Node-RED replay cover d#217 → d#230; no live GX access.

#172 D-R8 Admin API read retries (`deploy-api-retry`, d#230 unchanged · i#42): retry transient Node-RED GET failures with a deadline and name the failed request. The fake GX replay verifies recovery and exhaustion, HTTP status handling, and that POST is attempted once with the existing rollback behavior.

#171 H8 (`hp-defrost-detect-review`, d#230 · i#41): fault injection into the 20 Nov defrost replay found false edges on missing/stale DP 116/115 and false recovery from bypassed supply. Keep the defrost active through telemetry gaps, restart the 15-minute quiet period when the exit was unobserved, and validate bypass release and supply recovery.

#170 H1/H6 (`hp-curve-chart-now-band`, d#229 · i#40): show the current curve target, reported DP 125 and supply at the heating curve marker; plot the configured lower and upper bands.

#169 H10 (`hp-history-week-nav`, d#228 · i#39): History by day opens on the newest week and pages through available weeks, with at most seven day chips visible.

#168 D-R7 Function libs in deploy (`deploy-function-libs`, d#227 unchanged · i#38): deploy module declarations with preflight. The historical dry run clears the module mismatch, then stops at `hp-page-template-01` because `storeOutMessages` and `resendOnRefresh` change from `true` to `false`; the settings guard is unchanged.

#167 H3/H4 (`hp-ux-rooms-hidden`, d#227 · i#37): share room temperature classification between Devices and Temperatures; persist hidden Devices cards and restore them from the dashboard without affecting telemetry or device control.

#166 D-R6 Reviewed rewires in deploy (`deploy-reviewed-wires`, d#226 unchanged · i#36): apply explicitly reviewed target wiring only when live wiring matches the recorded Git baseline; the full offline replay writes a plan with six reviewed sources.

#165 H16(1) (d#226 · i#35): back off routine near-target DHW Silent retries after three unconfirmed writes. Fresh DP 2 confirmation or a new decision cycle resets the retry streak; protection writes are unchanged.

#164 D-R5 Group-less dashboard nodes in deploy additions and reviewed new wires (`deploy-groupless-ui`, d#225 unchanged · i#34): allow group-less Dashboard-wide nodes and opt-in append-only wiring; the Git-only replay still stops at `hp-tuya-pump-01` because output 1 replaces `hp-topic-hp-01` with `hp-status-topic-hp-01`.

#163 D-R5 Preserve repository group order on additions (`deploy-group-additions`, d#225 unchanged · i#33): order affected layout group members as in Git while preserving live-only memberships; removal behavior is unchanged.

#162 G6 (`grid-g6-bookkeeping`, d#225 · i#32 unchanged): split grid input handling, D-Bus read-back, output publication and legacy bookkeeping handoff into node-local helpers without changing grid behavior.

#161 D-R4 Dropped output with removal (`deploy-drop-output`, d#224 unchanged · i#32): allow dropping trailing outputs wired only to approved removals. The d#217 to d#224 offline removal plan passes; additions stop at `hp-dashboard-viewers-01` (`ui_ui_control`, no `group` field).

#160 TGX5-DST (`grid-dst-scenarios`, d#224 unchanged · i#31): verified Oslo spring-forward and fall-back tariff accounting, stable night limits with no extra writes, and the midnight day/month reset. Local grid edges: three passes and the existing G2-SAFE expected failure.

#159 D-R3 Group order in deploy removals (`deploy-group-order`, d#224 unchanged · i#30): accept order-only drift and restore repository order for survivors. The full d#217 to d#224 offline replay still stops at the independent `dv-aq-fn-01` output-count change.

#158 NR5 (`nr5-tick-context`, d#224 · i#29): steady automations ticks went from 15 context writes / 8 JSON serializations to 1 / 0. Test GX uses memory context (no disk flush); live store and its interval were not checked. Settings and logs still write on events, not every tick.

#157 Claude review token skill (d#223 unchanged · i#28): document owner-run rotation of the Claude review secret without echoing its value or putting it on the command line.

#156 D-R2 Remove Victron input nodes in deploy (d#223 unchanged · i#27): allow reviewed read-only Victron input removals. The d#217 → d#222/d#223 Git replay still stops at the independent `dv-aq-fn-01` output-count change; the wiring guard is unchanged.

#155 NR4 (d#223 · i#26): separate Tuya connection events from data, keep the raw state immediate for controls, and build the derived model at most once per 5 s. Send changed live values and static curve parts only to viewers, with a full snapshot on entry. History remains on demand. Roll out the new nodes, wire changes and templates together.

#154 G5 (d#222 · i#25): read-only Grid control panel on Protection with decisions, write/read-back status, input ages, alarm counts, cadence and lag. Safe mode remains unimplemented pending G2-SAFE. Roll out the new widget and controller output wiring together.

#153 G4 (d#221 · i#24): route tariff history directly to bookkeeping, report grid cadence and event-loop lag, and alarm after 10 s of missed decisions through the existing Automation log and alert digest. Verified with `grid-isolation.yml`, `grid-heartbeat.yml`, and `charging-guards.yml`. Roll out the new monitor and history wiring together.

#152 TGX-R1 (d#220 · i#23): emulator MQTT connect retry (CI flake run 45119354024). Retry transient startup failures within a configurable 60 s budget, wait 30 s for subscription readiness, and print the Venus log tail if Compose cannot start the stack.

#151 G3 (d#220 · i#22): verify ESS, DVCC and VE.Bus writes over D-Bus; retry once through the existing Victron writers and rate limits, then report a rate-limited alarm through the Automation log and existing alert digest. Test GX covers the ignored VE.Bus write and the unchanged G2 reaction ceiling. Deploy node 01's code, Function imports and alert wiring together; not a code-only deploy.

#150 NR6 (d#219 · i#21): removed the unwired `/Dc/0/Current` input and added a check against unwired inputs and injects. G2 already removed the duplicate 06:00 / 22:00 injects and Tag nodes; the wired cadence inject remains. Test GX now verifies the synthetic SerialBattery has disappeared before clearing `BmsInstance`, avoiding a race reproduced on master where the watchdog reads a stale active service and remembers `-1`.

#149 NR3 (d#218 · i#20): estimated scheduled exec starts/h (not descendant processes): BMS 120 → 0 steady-state, air history up to 30 → 0, cloud 0 → 0 disabled (30 → 4 if enabled), Devices 30 → 30, local listener ~6 → ~6, Payback 1 → 1. Up to ~187 → ~37 with cloud off, excluding event-driven jobs; the <30/h target is not met. Devices still polls for temperature history and daily mail. GX apply needs the Function imports (`fs`, `dbus-native-victron`), cloud inject change and air-history topology change together; do not code-only deploy.

#148 HP-M2 stage 1 (d#217 · i#19): observe ownership and log disagreements for DP 2, the P22–P24 group and DP 121 without changing SETs. Stages 2 (mode) and 3 (curve and slider) remain open.

#146 HP-M1 (d#216 · i#17): confirm heat pump mode from fresh DP 2 observations, pause non-safety retries after three failures, and send one incident alert plus a six-hour reminder if unresolved. Includes the HP-P1 replay; superseded checks do not count as failures, and DHW and protection writes are never backed off.

#145 (d#215 unchanged, i#16): isolate the automatic deploy recheck checkout so the pinned checkout includes `scripts/gx-deploy.ps1`.

#144 NR9 (node 34, d#215 · i#15): split heat pump state into device decoding, heating curve, dashboard model, and DHW view includes (594 → 150 lines). Two characterization tests preserve current outputs and state. NR9 is complete.

#143 (d#214 unchanged · i#14): add owner tooling and documentation for checking, installing, testing, rotating, and revoking the restricted camera SSH public key. Checked offline; no live key changes.

#142 (d#214 unchanged · i#13): deploy the restricted GX SSH mail gate with bounded stdin JSON and a documented camera client protocol. The separate `camera-ai` repository owns the production client.

#141 P-D1 follow-up (d#214 unchanged, i#12): verified replacement ignores trailing-only differences, matching deploy readback. Run 45053215705 read the same d#210 revision already verified with no substantive code drift.

#139 (d#214 unchanged · i#10): manual allowlist for Git-verified GX node removals after G2.

#138 NR9 (node 26 only, d#214 · i#9): split the backup dashboard into mail scheduling, archive scripts, mail scripts, and view includes (775 → 341 lines); two characterization tests preserve current behavior.

#134 T1b (d#213 unchanged · i#8): share the Test GX images across shards. Typical shard setup fell from ~170–200 s to 31–53 s. The extra build job adds 3:32 cold (0:58 warm) to the critical path; the cold path is estimated within a minute of baseline, not demonstrably faster. The full warm PR run was green in 52:18 including queues vs. 15:04–18:13 before, while summed runner time fell from 203:00 median to 135:16 despite one extra job. See [CI timings](docs/test-gx.md#t1b-timings).

#132 NR9 (node 29 only, d#213 · i#7): split device status into sampler, parser, and view includes (523 → 116 lines), with two characterization tests and no runtime changes.

#136 G2 (d#212 · i#5): one 2 s decision tick plus immediate CT steps over 1 kW; removed the fixed input delays, kept the output rate limits, and tightened the synthetic write ceiling to 16 s. Owner manual topology apply required. [Candidate freshness signals](docs/grid-g2-design.md) await read-only verification; G2-SAFE remains blocked.

#131 G1 (d#211 · i#4): pure grid decisions in `lib/grid/control.js`, with budgets, tariffs, logs and status in `63 Grid bookkeeping.js`. Frozen replays pass unchanged. Owner manual dry-run and apply with `allow_new_nodes=true` required.

#131 G0 (d#210 baseline): six consecutive green master Test GX runs, `75ca6a1` through `5d98fc6`, satisfy the pre-refactor gate. Frozen replay, reaction and stale-input coverage shipped in #106; G2-SAFE expected failures remain.

#130 P-D2 (d#210 unchanged · i#3): manual GX runs verify replaced lines against the recorded deployment, blocked dry runs report the reason and next step, and automatic runs select the newest eligible green master ancestor.

#129 T-R1a..c (d#210 unchanged · i#2): observe the deploy quiet period for 40 fake seconds at 14 minutes, require all six fixture gates to forward ticks, and use a dedicated fixture deploy timestamp.

#128 I1 (`d#210` unchanged · `i#1`): infrastructure changes require one separate version bump, checked in CI and shown alongside the production version in the CLI, Test GX summary, and deploy mail and report.

#126 TGX7-CLOUD-LATE / TGX7-LOCAL-AGE / TGX7-LOCAL-NULL (d#210): disabled cloud ignores late replies, battery-only wakes no longer refresh temperature, and JSON `null` lines no longer discard subsequent readings. All three expected failures are now passing regression tests.

#125 TGX5-DST-FOLD (d#209): separate the two Oslo October 02:00 budgets and preserve both CSV rows and local tariff peaks. Unit and synthetic Test GX coverage also verifies the March gap.

#123 TH3 (d#208): stuck-supply Smart kicks are heating-only; pending and active DHW suppress kicks, and a running kick returns to Silent when DHW takes over.

#118 P-D1 (d#207 unchanged): automatic replacement of GX-only code lines requires an exact match to the recorded Git deployment; fake-GX tests cover matching, hand-edited, and missing records.

#117 NR1 (d#207 unchanged): read-only GX performance sampler with fake-SSH tests and an empty baseline table in the refactoring plan. The owner will collect the live measurements. Baseline (22 Nov, d#207): CPU 20.5 %, RSS 352 / 364 MiB, >= 584 spawns/h, admin TTFB p50 187 / p95 381 ms (plan section 5).

#116 Grid reaction timing (d#207 unchanged): `grid-reaction.yml` uses a documented 30 s ESS write ceiling and a 35 s real observation window; both scenarios passed on three consecutive local runs.

#115 TGX7 (d#207 unchanged): `tests/test-gx-tuya-sensors.test.js` feeds synthetic exec responses through nodes 44/46 and the heat-pump state node. Three checks passed in-process; three expected failures are tracked above as TGX7-CLOUD-LATE, TGX7-LOCAL-AGE, and TGX7-LOCAL-NULL. No Tuya network or credentials used.

#114 TGX3 (d#207 unchanged): `dhw-schedule.yml` covers cycle interval expiry, shower prep and opt-out, manual force start/stop, invalid inputs, and a safety stop after Tuya reconnects. Four local scenarios passed in 453.9 s total, no expected failures.

#113 TB2 (d#207 unchanged): `dhw-defrost.yml` covers defrost pause/resume during an active cycle, the minimum gap after completion, and disabling DHW start after defrost. Local scenarios: 133.7 s and 118.7 s, no expected failures.

#112 TB1 (d#207 unchanged): `dhw-protection.yml` covers Silent and the supply cap at the cold limit, and separate sustained frequency and current protection steps. Local scenario: 157.6 s, no expected failures.

#111 TGX5 (d#207 unchanged): grid day/month rollover, both Europe/Oslo DST boundaries, a tier increase, and stale CT at midnight. Expected failures: TGX5-DST-FOLD and the existing G2 stale-input issue.

#110 TGX6 (d#207 unchanged): offline serial BMS restart and `BmsInstance` recovery in `bms-watchdog.yml`; notification suppression covered in-process, with SMTP stubbed in the fixture. Local scenario: 47.3 s, no expected failures.

#109 TH1–TH4 (d#207, no bump): Test GX coverage for warm-up, band hysteresis, stuck-supply kick and defrost/recovery (test half of H8). Expected failures to fix separately: the Off view omits the warm-up note (TH1); the kick logic still runs during DHW (TH3).

#108 TH5 (d#207): Reject invalid saved heating curves, recapture valid pump values on heating, and refuse out-of-range DP 133/134 writes. Covered by the node 40 regression tests (inventory U5).

#107 D1: manual opt-in for reviewed GX node additions, with dry-run reporting and readback verification. Tested the six UTCP additions from d#205 to d#206 in isolated Node-RED; no d# bump.

#106 TG1–TG3: d#206 test-only grid coverage. The +3 kW import step moved the HV-limited ESS target from 1,000 W to
1,100 W in 21.55 s locally (14.11 s on return). The export guard raised and released the DVCC limit. Three G2 safe-mode
expected failures: stale CT held export charging at 25 A, stale battery voltage held force charging at 20 A, and
stale PV held the export-charge limit at 25 A. Unit coverage includes four replay baselines, hour rollover, billable
day and top-3 month peaks, the tier crossing and the night billing factor; Test GX crosses the 06:00 profile boundary.

#103 T1 step 2: faster synthetic Test GX clocks and balanced CI shards (no d# bump; based on d#206).

2026-11-20/21: #79 simpler heating and boiler (d#201) · #80 review fixes (d#203) · #81 / #83 auto-deploy after Test GX
(gate tests, visible skips) · #82 / #84 Test GX scenario fixes · #85 / #88 backlog · #86 P1 step up when the pump leaves
the mode + blocked-step log, P2 curve monitor (d#204) · #87 T1 step 1: parallel Test GX jobs · #65 P3 warm-up · #66 P6
band · #73 B1 SVG guard · #75 Test GX timeout cleanup · H2 + H7 hold the outdoor value in a defrost (d#205, #94) · H5 mail after every GX deploy (#95, no d# bump).

2026-11-21: H0 idle investigation + H11 idle / gap lane + H13 gaps + H14 UTCP + H15 idle tests (d#206, PR #97). Idle Nov 14-21 (101 periods, 685 min): defrost restart protection 83 / 484 min, below restart level 7 / 121, DHW end 10 / 48, hysteresis 1 / 32. Gaps of 21 Nov were compressor-off periods, not missing data; skipped gate runs never touch the GX. Review fixes (included in d#206): UTCP control needs its own switch (default OFF, Agent (MCP) page), audit IP from req.ip, `utcpLog` only with the UTCP marker, token comparison without an early exit, and network documentation in `docs/utcp.md`. Startup no longer reports a defrost that did not happen.

#59 deploy input `allow_live_only_lines` · #60 several open PRs · #61 P4 motion and hot-water stats · #62 DHW start from
the pump's live outdoor value · #63 P2 Force boiler run · #64 / #67 DHW start replay tests · #68 `startGap` on the
dashboard · #69 backup mail polish · #71 automations never save before load · #72 Test GX green in CI · #74 Test GX
timeout cleanup · #76 pump's own outdoor value for the curve · #77 Copilot no-permission rules. Earlier: P1 version in
the top-right corner (#51), P5 backup sensors (#53), P5f backup mail fixes (#57), #48 boiler emulation recovery.

## 7. End-to-end test cases (from the former docs/e2e-backlog.md)

Live or full-stack checks that no unit test or Test GX scenario covers yet. Mark `done` with the PR or run.

| Item | Scenario | Inputs | Expected write | Status |
| --- | --- | --- | --- | --- |
| P1 | Version badge appears in the top-right header on every page | Open every page after a stamped deployment and check a legacy deployment without `i#` | All pages show `d#<n> · i#<m> · <sha7>` in that order; legacy deployments show `d#<n> · <sha7>` | todo |
| P1 | Menu names stay plain | Open the dashboard menu after migrating from a legacy stamped deployment | None; names contain neither `d#<n>` nor a Git source suffix | todo |
| P1 | Open dashboard updates after a deploy that bumps `d#` | Leave a dashboard page open and deploy a build with the next flow version and a new dashboard commit | Deployment updates the version tab; the header shows the new `d#` and dashboard SHA without a manual page reload | todo |
| P5 | Dated archives include sensor logs | Send manual 7-day and 31-day archives and trigger a weekly send using synthetic logs spanning UTC/Oslo midnight | One e-mail per send; UTC dates for core and air, Oslo dates for temperatures and events, one catalogue, no config | todo |
| P5 | Dated archive trims optional logs to 18 MiB | Use synthetic incompressible files across all three optional sets | E-mail attachment fits; omissions are largest-first within events, then temperatures, then air; e-mail lists omitted paths and retains core | todo |
| P5 | Oversized core is refused; all-history and full backup keep their existing behavior | Try dated mail with core alone over 18 MiB, then exercise all-history mail and full backup against synthetic data | No e-mail for oversized core; all-history mail keeps whole log tree or refuses it, full backup retains its normal paths | todo |
| P5f | Dated archive near UTC midnight | Manually send at 23:30 UTC with synthetic sensor events at the UTC and Oslo day boundaries | Attachment includes the first UTC day's sensor-event file and excludes the next day's file | todo |
| P5f | Mail staging cleanup and bounded repacks | Seed stale mail files, exhaust the packing budget, then retry with oversized optional sets that fit after pruning | The first send reports `@@ERROR Data archive interrupted` and leaves no staging files; the retry sends at most 18 MiB and lists omitted paths | todo |
| P3 | Warm-up raises the house heating for a set time | Heating controller On, supply on the owner curve; press "Warm up" +2 °C for 1 h | Raised P23/P24 written within a minute (not after a 10-min step); followed point = curve + 2; after 1 h P23/P24 back to the owner curve; `heatCurve` unchanged | done — `heat-warmup.test.js` |
| P3 | Warm-up ends safely | Cancel mid-way; switch the heating controller Off; restart Node-RED during a warm-up; start a DHW cycle during it | Owner curve back after cancel / Off; warm-up resumes after restart until its end time; after the DHW cycle the raised curve is written again | done — `heat-warmup.test.js` |
| P6 | Heating follows the curve point with a band | Heating controller On; enable band down 0 / up 2; let the supply cycle | DP 121 = 2 (owner value saved), pump curve = point + 2; compressor stops near point + 2 and restarts below the point; no mode / boost step while the supply is inside the band | done — `heat-band.test.js` (commanded behavior; physical cycling unverified) |
| P6 | Band off restores the owner settings | Turn the band off; switch the controller Off; restart Node-RED with the band on | Owner DP 121 and P23/P24 written back; saved value survives the restart | done — `heat-band.test.js` |
| P2 | Forced boiler run waits for a defrost and then starts first | Press "Force boiler run" during a defrost, with the cycle interval not elapsed and heating lagging its curve | No DHW writes during the defrost; after quiet time and supply recovery the cycle starts (curve P23 0, then valve to the tank) before house heating | todo |
| P2 | Forced boiler run keeps safety gates | Request with Er fault / DHW block / tank within 1 °C of target; cancel queued and running requests; restart Node-RED while queued | No start while a gate holds; request expires after 3 h; cancel returns to heating; the queued request survives the restart | todo |
| P4 | Toilet visits are counted once per visit | Local PIR reports at t, t+30 s and t+7 min; restart Node-RED between reports | `dhwUsage.<day>.visits` = 2 in `heat-pump-automations.json`; no extra visit after the restart | todo |
| P2 | Heating uses the defrost-held sensor average, not fixed DP 125 | P23/P24 40/9, DP 125 at 36 °C, sensor average −9 °C; then inject a defrost spike in DP 103 | Target 60 °C; Heat Pump page says "sensor −9 °C (10-min average)"; average stays at −9 °C until recovery | done — `heat-sensor-curve.test.js`, `heat-defrost-outdoor.test.js` |
| P2 | Capacity-limited heating is not an off-curve fault | Hold supply at 40 °C against a 60 °C target with compressor at 89 Hz | Capacity-limited status, no off-curve warning, no demand increase from lag, warm-up, band or kick | done — `heat-sensor-curve.test.js` |
| P2 | DHW boiler ramp follows the held average | Start a boiler cycle and inject a defrost spike in DP 103 | Boiler curve uses the pre-defrost average through recovery; the cycle status cites the sensor average | done — `dhw-automation.test.js` |
| P4 | Hot-water draws are linked to motion | Local motion, then the tank falls 2.5 °C within 3 min; later a 2 °C drop with no motion in the last 15 min | One draw with motion and one without; `dropC` and the hourly bucket updated; Heat Pump page shows the 7-day summary | todo |
| P5g | Archive mail reports why it stopped | Start a second mail while one runs; stop Node-RED / let the exec time out mid-pack | Second send: "Another data archive mail is running"; interrupted send: "@@ERROR Data archive interrupted", no staging files left in /tmp | todo |
| B1 | Heat Pump + history pages render with no console errors (null curve point, no plan) | open pages with missing values | no `cy=""` / $parse errors | done — #191 (`d#247`), Edge regression in `dashboard.spec.js`; no expected errors |
| P7 | Silent follows the curve point | Heating On, Silent; supply stays below point − down for one step interval; then reaches the point | Silent → Smart written; back to Silent once supply ≥ point; no write inside the band | done — `heat-simplify.test.js` (return threshold is point + half the upper band) |
| P7 | Band sliders drive the limits | Set down 0.5 / up 2 and Save; supply above point + 2 | Step down (boost first, then mode); live values on the sliders survive a reload | todo |
| P7 | Boiler gap | A cycle ends at target; demand again 30 min later; then press Force boiler run | No start, log "waits: last cycle ended hh:mm, gap 1 h"; Force run starts at once | todo |
| P7 | Start DHW after defrost | Option On, tank below target, gap elapsed; a defrost ends | DHW starts at once (valve to the tank), log "start DHW after defrost"; option Off: no start | todo |
| P7 | Status line | Watch the Heat Pump page through heating, DHW, defrost, idle | One line at the top with the right text and since-time | todo |
| P7 | Temperatures page lists room sensors only | Open Temperatures | No pump, water, outdoor, tank, supply, return values; day paging and motion still work | todo |
