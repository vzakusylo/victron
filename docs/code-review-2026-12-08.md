# Astra review, 8 Dec 2026

Model: gpt-6.2-astra over control logic and CI / deploy / Herdr tooling at origin/master. Tests, scenarios,
`flows.json`, secrets and `camera-ai/` were not sent. 105 calls, 0 failed or filtered, 241,438 input and 56,662 output
tokens (cost unpriced).

Raw output: 98 High, 335 Medium, 60 Low. Astra saw one chunk at a time. Only the rows below were checked against the
code; **everything in the appendix is unverified**, and Medium / Low rows are not listed. Not yet matched to `BACKLOG.md`.

## Checked High findings

| # | Where | Finding | Result | Status |
|---|---|---|---|---|
| 1 | `lib/grid/control.js:99` | Manual discharge load limit uses the stored AC load without checking `freshLoad` | Confirmed | Fixed in #286 (d#303) |
| 2 | `lib/grid/control.js:253` | Export guard acts on a stored CT reading without checking `freshGrid` | Confirmed | Fixed in #286 (d#303) |
| 3 | `01 Battery + Grid Controller.js:111-119` | Live-chart work runs before the return; if it throws, the tick sends no control commands | Confirmed (needs a throw) | Fixed in #286 (d#303) |
| 4 | `lib/heat-pump/dhw-tick.js:134` | A stale device returns before the shower safety stop at line 185 | Confirmed (DHW, Priority 2) | Deferred (DHW, Priority 2) |
| 5 | `lib/heat-pump/dhw-tick.js:330` | After 90 s the valve switches to the tank even if the compressor still runs | Confirmed, may be intended (DHW) | Deferred (DHW, Priority 2) |
| 6 | `.github/workflows/deploy-gx-code.yml:79` | Manual non-force deploy skips the gate script | Confirmed in the gate step; owner approval still applies | Fixed in this PR |
| 7 | `.github/workflows/claude-code-review.yml:125` | Verdict gate runs only for `pull_request`, so a comment re-run can end green on "needs changes" | Confirmed | Fixed in this PR |
| 8 | `lib/heat-pump/curves.js:98` | A NaN outdoor value would pass the frost check | Low: no caller shown to pass NaN | Deferred (DHW, Priority 2) |
| 9 | `lib/grid/helpers.js`, `lib/grid/hour-budget.js` | Invalid voltage or power can make the current limit permissive or non-finite | Use nominal voltage below 80% of nominal or for non-finite voltage; use the minimum 1 A for non-finite power | Fixed in this PR |
| 10 | `lib/grid/helpers.js` | Stored strings `"false"` and `"0"` enable high-voltage options | Decode recognized boolean forms and use the field default for anything else | Fixed in this PR |

## Appendix: all raw High findings (unverified)

### `.github/workflows/claude-code-review.yml`

- line 96: The reviewer executes PR-controlled JavaScript in the same job that has write permissions and produces the merge verdict. A changed tools/flows.js or test file runs with the runner process's access, not just the reviewer's tool permissions. Fix: Run both checks in a separate read-only job with no secrets, no OIDC permission and no persisted checkout credentials. Require that job directly and give the reviewer its results rather than permission to execute PR code.
- line 125: An owner-triggered comment review skips the verdict gate. It can finish green after writing 'needs changes', and it does not replace the failed pull_request check that line 129 tells the owner to retry by commenting. Fix: Have the owner command rerun the required PR check for the current commit, or make comment reviews explicitly advisory and direct owners to rerun the failed PR workflow.
- line 56: The Claude action receives the OAuth secret via a mutable v1 tag. Moving that tag changes the code entrusted with the secret without any workflow diff. Fix: Pin the action to a reviewed full commit SHA and update the pin through reviewed dependency PRs.

### `.github/workflows/deploy-gx-code.yml`

- line 79: The manual `scenarios` path sets `run=true` without checking whether `Test GX scenarios` passed for `$GITHUB_SHA`. A manual apply can therefore reach the deploy script without the advertised scenario gate. Fix: Require a successful scenario run for the exact dispatch SHA before emitting `run=true`. Reserve the scenario bypass for `unit-and-review`.

### `.github/workflows/victron-langchain-dev-dashboard.yml`

- line 38: Installation and any service restart happen before the dry-run check. A revision that fails the check can remain installed and running even though CI reports failure. Fix: Validate the checkout in a staging directory before invoking install.sh or restarting the service.
- line 59: For `python -m`, the current directory normally precedes PYTHONPATH on the import path. A victron_loop package in the installation directory can therefore shadow the checkout, letting the dry run pass against the wrong revision. Fix: Run from `$GITHUB_WORKSPACE/tools/dev-loop` and invoke the intended interpreter by absolute path.

### `01 Battery + Grid Controller.js`

- line 117: The control commands and alarm are ready at line 112, but the live-data work at lines 113–117 runs before they are returned. If that work throws, the tick emits none of its outputs, including any urgent DVCC or ESS reduction. Line 116 also marks the live point as published before its payload is built. Fix: Isolate the live-data work in a guarded block so a telemetry failure is reported without suppressing control outputs. Update gridLivePublished only after the dashboard payload has been built successfully.

### `40 Heat pump automations.js`

- line 353: The pump sets `pumping` and removes the item before validation and logging. If either throws, the `finally` at line 208 still commits the busy flag and shortened queue. Subsequent calls return at line 334 without processing another write. Fix: Make the busy flag exception-safe: clear it if processing fails before the normal release is scheduled. Record the failed item and revalidate it before any retry.
- line 486: A delay after a live write starts when the write is queued, not when it is dispatched. If the queue backlog outlasts the delay, both writes can be queued together and reach the device only WRITE_GAP_MS apart. Fix: Start the inter-step delay from dispatch of the preceding write, or from confirmation if the next step requires the device to have changed state.
- line 940: The watchdog ignores sequences without nextAt. Line 970 creates exactly that state and line 971 persists it before runStep. If execution stops in that window and the state survives restart, line 957 blocks the rule indefinitely. Fix: Use startedAt as the watchdog deadline base when nextAt is absent, and reconcile abandoned sequences with actual device state before allowing another run.

### `lib/grid/control.js`

- line 79: With the force-charge limiter disabled, forceChargeGridW / referenceVoltage can exceed C.MAX_CHARGE_CURRENT. Line 111 uses that value as the charge-current request without a ceiling. Fix: Clamp the request to an explicit safe battery charge-current limit, including in force-charge mode.
- line 85: A non-finite Ah deficit is treated as zero. This suppresses restoration and makes line 188 count the entire configured battery capacity as remaining, so adaptive support can request discharge when the actual charge level is unknown. Fix: Track deficit validity separately. Do not credit stored Ah or authorize battery-backed adaptive support until a valid deficit is available.
- line 99: Manual discharge can pass its load safety check with freshLoad false. If load has risen since the stored sample, line 171 also calculates the import target from the old low load, asking the battery to supply more than the intended discharge current. Fix: Require a fresh, finite load reading both to enable and to continue manual discharge; suspend it when the reading expires.
- line 152: The non-force-charge taper uses total measured grid import as its floor. If import is tracking the requested setpoint because the battery is charging, the floor equals the request. Even at full voltage, the limiter then makes no reduction. Fix: Base the floor on fresh non-charging demand rather than total grid import, with a conservative fallback when that demand cannot be measured.
- line 253: The export guard checks for a grid reading but not `freshGrid`. A retained negative CT reading can therefore activate the guard and be integrated repeatedly, raising the charge limit toward its maximum after telemetry stops. Fix: Require a fresh CT sample for activation and adjustment. Track the last processed sample and define a bounded fallback when telemetry expires.
- line 301: An active export guard bypasses the tier guard entirely, not just for surplus absorption. If import rises above the tier while the boost is unwinding, scheduled force charging remains eligible and any existing tier hold is dropped. Fix: Maintain the tier hold independently of export-guard activity. Suppress the grid-funded charging component during overload while allowing only verified surplus absorption.

### `lib/grid/feedback.js`

- line 21: If a read reply is lost, every subsequent call returns here, even when a different setpoint is requested. Restoring a persisted 'reading' state after restart can cause the same lockout because no read is outstanding. Fix: Set a reply deadline whenever out.read is emitted. On expiry or restoration of an in-flight read, leave 'reading' and schedule bounded recovery.

### `lib/grid/health.js`

- line 2: An undefined or NaN pulse makes the subtraction yield NaN, so `silent` is false. A future-dated pulse also tests as healthy. Both cases suppress the alert and clear the notification latch without evidence of a recent heartbeat. Fix: Require finite timestamps and accept a pulse as healthy only when its age is nonnegative and below 10000 ms. Treat invalid timing as stale or explicitly unknown.

### `lib/grid/helpers.js`

- line 109: A stored string `"false"` or `"0"` evaluates to true, enabling a high-voltage option that the setting specifies as disabled. Fix: Parse supported boolean representations explicitly and reject unrecognized values instead of using truthiness.
- line 268: With empty state at 10:45, `lastTs` is initialized to 10:00. Line 275 immediately books 45 minutes at the first observed power, even though `startTs` records that coverage began at 10:45. Fix: On a cold start, initialize `lastTs` and `startTs` to `nowTs`, leave `usedWh` at zero and mark the preceding interval uncovered. Handle continuous hour rollover separately.
- line 315: For a positive setpoint, an explicit zero or null voltage yields Infinity and selects the maximum VE.Bus input current. A NaN voltage instead propagates a NaN limit. The default argument covers neither case. Fix: Validate that voltage is finite and within the supported grid range before division. On invalid input, retain a known-safe current limit or skip the update.
- line 395: A conflicting command such as {"active":true,"command":"stop"} starts manual discharge. The start branch returns before the explicit stop is checked. Fix: Give explicit stop or disable signals precedence over all start signals, and report conflicting fields.

### `lib/grid/hour-budget-stage.js`

- line 150: If callbacks skip from second 100 to 110, only one second of import is added before the cursor advances to 110. The gap estimate at line 122 runs only on checkpoint restore. Normal scheduling gaps therefore leave unbilled seconds and can make the planner spend an allowance that has already been consumed. Fix: Account for skipped seconds before billing the current sample. Prefer a meter energy delta when available; otherwise apply an explicit gap estimate and record the estimated duration separately.
- line 118: A valid current-hour checkpoint is discarded if recovery occurs in the same second it was saved. With no accounting in context, line 146 then resets usedWh to zero, losing the entire accumulated hour rather than just avoiding a duplicate sample. Fix: Accept an equal-second checkpoint, retain its totals in context, and produce or restore a usable plan without billing that second again.

### `lib/grid/hour-budget.js`

- line 18: If previous is retained across an hour rollover, second moves backwards but projectedAt does not. Projection updates can stop for the entire new hour, and the filters on lines 14–15 retain samples whose timestamps are now in the future. Fix: Key previous state by hour as well as second. Discard it before the line 10 cache check when the hour changes or elapsed time moves backwards.
- line 20: Only measuredW gets stale-input handling. A missing volts or inverterMaxW makes floorW and targetW NaN, even on the stale-meter fallback path. A negative voltage can produce a negative import target. Fix: Require positive finite voltage, nonnegative finite inverter capacity, and finite budget inputs before computing a plan. Return an explicit invalid-plan state that inhibits setpoint writes on failure.
- line 52: With positive watts and zero volts, the division produces Infinity and the clamp returns GRID_CURRENT_MAX_A. A failed voltage reading therefore selects the most permissive current limit. A non-finite writtenW can instead propagate NaN to the output. Fix: Validate volts and writtenW in this function before division. On invalid input, signal that no new limit should be written rather than relying on the clamp.

### `lib/grid/inputs.js`

- line 70: Grid power and AC load (line 75) are read directly from context without checking their arrival timestamps. If the CT or load feed stops, later ticks can keep using the last wattage for control and energy accounting, including after a restart with persistent context. Fix: Check each reading against its gridInputArrivals timestamp before use. Mark expired readings unavailable, skip accounting for unknown intervals, and use a safe control fallback.
- line 87: The restored manual-discharge cutoff does not get the 50–60 V range check applied to new settings. A stored null or empty string becomes 0 V, and a finite out-of-range value also overrides the default. Fix: Restore the cutoff only if it is a valid numeric setting in the inclusive 50–60 V range; otherwise use C.MANUAL_DISCHARGE_STOP_VOLTAGE.

### `lib/grid/output-stage.js`

- line 49: When a budget notice and a feedback fault notice are ready on the same tick, only the budget notice is published. Line 46 has already committed the feedback notice state, so a setpoint failure can go unreported. Fix: Publish both notices independently, or keep the feedback notice pending until it is emitted.
- line 73: The optional chain handles an absent live model but not an existing model with missing or null `points`. In that case `.at(-1)` throws during dashboard construction, preventing the function from returning the control commands it already planned. Fix: Check `Array.isArray(model?.points)` before accessing the last point; omit the optional dashboard field if the check fails.
- line 65: A null entry in `gridSensorCache` throws at `entry.at`. This dashboard-only failure occurs after feedback state is committed but before any planned commands are returned. Fix: Skip null entries and entries without a valid arrival timestamp when constructing dashboard data.

### `lib/grid/telemetry-cache.js`

- line 15: Any topic ending in the battery voltage or current suffix can overwrite the shared reading. A sample from an auxiliary battery can therefore be recorded as a fresh sample for the controlled battery. Fix: Match the full configured topic for each controlled sensor, or include the source identity in the cache key.

### `lib/grid/usage-monitor.js`

- line 6: The formatter does not guarantee YYYY-MM-DD, but filenames, month slicing, restoration and rotation all require that exact format. On an ICU version that renders en-CA with slashes, the slashes become directory separators and daily writes fail. Fix: Use formatToParts with the Oslo time zone and Latin digits, then assemble year, month and day explicitly with hyphens.
- line 26: A read error is treated as an empty day and cached. If today's file is temporarily unreadable at startup, the first sample marks that empty day dirty and can replace the existing history as soon as a write succeeds. Fix: Treat only ENOENT as an empty day. On other failures, preserve the file, buffer new observations separately and retry restoration with back-off before replacing it.
- line 117: Only watts is checked before integration. A missing factor makes billedWh NaN, and a missing allowanceWh makes overWh NaN on line 118. JSON serializes those values as null, so the restore validator rejects the entire daily file. Fix: Validate factor and allowanceWh as finite, nonnegative numbers before use, including on the new-hour branch. Keep valid raw import observations without persisting invalid derived totals.

### `lib/grid/write-plan.js`

- line 4: Every urgent call emits a write and resets `due` and `retried`, even for an identical command already pending. If urgent remains set and calls arrive less than four seconds apart, the controller keeps writing and the feedback deadline never arrives. Fix: Send the first urgent command or a changed urgent target immediately. For the same pending urgent target, preserve the deadline and retry state and run the feedback logic.

### `lib/heat-pump/curves.js`

- line 98: An undefined or NaN outdoor reading bypasses the frost check. All comparisons in curveAt then fail, so it returns the warm-end target; with defaults, wantedSupply requests 54 °C instead of inhibiting DHW. Fix: Return null before evaluating the curve if !Number.isFinite(x) or x < c.frostLimit.

### `lib/heat-pump/dhw-helpers.js`

- line 303: The write guard blocks only an explicit false. If settingsLoaded is unset on a fresh context, the guard allows default settings to overwrite the saved configuration before it is read. Fix: Block writes unless settingsLoaded is exactly true. Reset it to false on every node start and set it to true only after the settings file has been successfully loaded.

### `lib/heat-pump/dhw-tick.js`

- line 127: When a live cycle is switched off, liveNow is false. Even with master control enabled, write() and writeCurve() reject the forced cleanup. The controller then clears the run and can log that the valve, bypass and curve were restored although no restore was queued. Fix: Provide a shutdown-only restore path when master control permits it. If writes are not permitted, retain a pending restore and report that the hardware state is unresolved.
- line 134: One stale device makes this return before the shower safety-stop handler at line 185. For example, losing bypass telemetry indefinitely prevents the controller from commanding a still-reachable HP or valve back to heating. Fix: Handle pending safety stops before the all-devices-ready gate. Restore reachable devices where safe and retain pending actions for unavailable devices.
- line 155: endCycle ignores a false return from heatBack(), then reports that the heating curve is back and clears the run. A rejected restore can leave the boiler coefficients active after the valve returns to space heating. Fix: Preserve the restore target in a pending state if enqueue fails. Retry with back-off and verify the coefficients by readback before reporting restoration.
- line 284: A reported heat-pump fault blocks only forced starts. An ordinary scheduled or after-defrost start can pass this check with a nonzero fault code and enter the curve and valve switching sequence. Fix: Require a valid, clear heat-pump fault reading for every live start, regardless of the demand source.
- line 294: The retry path clears and saves the abort block before initializing the run or issuing its first command. A restart in that gap leaves the block cleared even though the retry never started; subsequent starts need not pass the fault-clear retry decision. Fix: Persist a retry-in-progress marker while retaining the abort block. On restart, reconcile that marker and recheck the fault before allowing another start.
- line 330: At 90 seconds the STOP state switches the valve to the tank even if compressor speed is still positive or unknown. The timeout bypasses the very stop confirmation intended to protect flow during valve travel. Fix: Switch only on fresh, confirmed zero compressor speed. On timeout, abort without moving the valve and report that the compressor did not confirm a stop.
- line 345: On the first tick with defNow true, execution falls through. If valve travel has just completed, the code can apply the boiler curve during defrost and reset defTicks to zero instead of reaching the two-tick defrost response. Fix: Hold the zero-demand curve and exit the tick on the first defrost indication. Run the existing reroute on confirmation, and resume normal progression only if defrost clears.
- line 361: If curveTo() keeps returning false with the valve on the tank, each tick exits without leaving VALVE. Unlike STOP, VALVE has no hard-duration check here, so it can repeatedly attempt the curve change while space heating remains diverted. Fix: Bound and rate-limit curve-apply attempts in VALVE. On deadline, invoke safe cycle recovery and confirm the return to heating before permitting another start.
- line 390: A missing or non-finite tank reading does not stop DHW heating. The target comparison can remain false, and line 425 can continue controlling the curve from return temperature alone until a time limit or another stop condition fires. Fix: Require finite tank and target temperatures before continuing DHW. On loss of valid feedback, stop heating safely and require valid readings before retrying.
- line 456: DEFROST_DHW does not check the Er03 water-flow fault. Unlike DHW at line 370, it can wait until the hard timeout or transition to STOP to resume the tank cycle while the fault is active. Fix: Apply the Er03 fault exit before defrost recovery checks, using the same fault handling as line 370.

### `lib/heat-pump/heat-curve.js`

- line 14: A truthy but nonnumeric hp.lastData produces a NaN age, and a future timestamp produces a negative age. Neither exceeds the stale threshold, so the guard can permit a write without fresh telemetry. An invalid at also bypasses the age comparison. Fix: Require finite timestamps in the expected units and permit writes only when the age is between zero and five minutes inclusive.
- line 15: When state and valveOn are both missing, the condition is false. A connected pump with P22 enabled can therefore pass the write guard before either DHW status input is known. Fix: Block writes until telemetry explicitly confirms HEATING and the valve is known to be off.

### `lib/heat-pump/heating-decide.js`

- line 64: A null lag returns 'collecting data' before the current check. While the temperature average is unavailable, the controller holds Smart or an active boost even if measured current exceeds the configured threshold. Fix: Evaluate the high-current step-down before the missing-lag return. Reducing an active mode or boost on measured current does not require temperature data.
- line 65: A null, undefined, or NaN current reading bypasses the current guard. If supply lags and atCapacity is false, line 75 then requests more power without knowing whether current is already above the threshold. Fix: Require a valid finite current reading before returning step: 1. Report a blocked increase when current is unavailable, while still permitting temperature-driven step-downs.

### `lib/heat-pump/heating-tick.js`

- line 141: A stale valve or bypass puts the tick on hold at line 103, but that branch still calls ownerCurveBack(). The restore checks only heat-pump readiness. If the stale devices last reported false, curveHeld can be false and a curve write can be queued without confirming the heating circuit is safe. Fix: Require fresh valve and bypass readings as well as fresh heat-pump data before queuing a restore. Retain the restore bookkeeping while any reading is stale.
- line 214: At maximum compressor frequency, a missing supply reading makes atCapacity false. Lines 245–255 then permit an offset increase even though there is no evidence that supply temperature is falling. Fix: At or above the frequency limit, block increases by default. Release the block only when two valid, recent supply readings establish a fall; continue to allow reductions.

### `lib/heat-pump/kick.js`

- line 60: If the Smart write is still waiting in `context.queue` at expiry, this path calls `cancelModeWrite` but omits the queue removal used at lines 31–33. The queued Smart command can run after the kick has ended, with no Silent return scheduled. Fix: Remove unsent writes for the expired run from `context.queue` as well as cancelling pending dispatch. Have the dispatcher discard expired kicks before sending.
- line 63: The phase is cleared before requesting Silent, and the return value from `kickMode` is ignored. Even an immediately rejected Silent write ends the kick state machine while the pump can remain in Smart. Fix: Persist a return-pending phase until Silent is confirmed or another controller takes ownership. Retry rejected returns with bounded back-off while live writes remain authorized.
- line 72: Missing bypass or valve telemetry is treated as an inactive interlock: `B['1'] !== true` passes for an absent bypass, and line 47 only inhibits for an explicitly true valve. Only the heat pump has a readiness check before starting Smart. Fix: Require fresh, valid bypass and valve readings that explicitly indicate the safe heating state before starting a kick.

### `lib/heat-pump/operator-controls.js`

- line 70: Any valid nonzero P23 clears the persisted restore state, even if P23 or P24 differs from the owner curve. An unexpected nonzero reading therefore ends restore tracking without confirming the requested settings. Fix: Clear restore state only after fresh readback matches both owner values. Treat an unexpected curve as a conflict rather than a successful restore.
- line 87: If P24 changes while standby P23 is zero, the P24 mismatch prevents every restore attempt, including when frost or tank protection ends the hold. The pump can remain on the standby curve indefinitely; the warning says it will retry when safe, but safety is not the blocker. Fix: Handle a P24 conflict explicitly. If automatic restoration is not safe, alert the operator that P23 is still zero and that the curve needs reconciliation.

### `lib/heat-pump/scene-rules.js`

- line 26: The Er03 recovery sequence commands power on after a fixed delay without confirming that the valve moved or that the water-flow fault is resolved. Sending the valve command twice does not verify its position. Fix: Require confirmed valve position and the manufacturer's safe restart conditions before powering on. If confirmation is unavailable or times out, leave the pump off and raise an alert.

### `lib/heat-pump/state-dhw-view.js`

- line 68: The tick loop allocates one object per 5 °C across an unchecked range. An extreme tank reading or curve value can exhaust memory; at sufficiently large magnitudes, adding 5 may not change val, so the loop never terminates. Fix: Reject non-finite or implausible axis bounds before rendering, and generate ticks with a hard maximum count.

### `lib/heat-pump/state-heating-curve.js`

- line 48: The number of y-axis ticks is unbounded. A corrupt but finite supply or reported temperature can make the loop allocate millions of objects, blocking Node-RED or exhausting the Cerbo's memory. Fix: Reject out-of-range readings before scaling the axis, verify the axis bounds are finite, and generate ticks with a fixed maximum iteration count.

### `lib/heat-pump/write-dispatcher.js`

- line 33: An automatic curve lease stores `until: null`, which line 4 treats as live indefinitely. If context survives a redeploy or restart, the lease can survive without its expiry timer and keep rejecting lower-priority writers. Fix: Invalidate timer-bound leases on node startup, or persist a finite recovery deadline and re-establish expiry on startup.

### `tools/gx/admin-api.js`

- line 5: A nonnumeric VICTRON_API_PORT silently selects port 1880. If an admin API is listening there, a deploy can modify the wrong instance instead of failing configuration validation. Fix: Default to 1880 only when the variable is unset. Reject configured values that are not integers from 1 through 65535 before sending any request.

### `tools/gx/camera-key.js`

- line 8: The root SSH key delegates execution to camera-mail-gate.js without checking who can modify or replace that script. The deployment can report success even if the command is missing or writable by a non-root account. Fix: Before adding the key or passing a check, verify that the command is executable and that the script and its resolved parent directories are root-controlled and not writable by untrusted users.
- line 108: The content check and rename are separate operations. An SSH key added or revoked by another writer between them is silently overwritten, potentially restoring revoked access. Fix: Manage the camera key in a dedicated authorized-keys file with a single writer, or require every writer of the shared file to hold the same lock throughout the update.

### `tools/gx/compare.js`

- line 91: Drift checks use prepareFlows and stampDeployment from the work tree, but the plan records hashes of those helpers from the target commit. If either helper differs, the check can approve an overwrite based on fingerprints that do not describe the planned deployment. Fix: Prepare the base and target with their respective versioned helpers, or fail closed unless the loaded helpers match the required Git blobs.
- line 110: A trailing --plan with no filename is treated as absent. The command can exit successfully after an ordinary comparison without writing a plan, leaving a previous plan available to the next CI step. Fix: Validate required option values before selecting the execution mode. Exit nonzero if --plan lacks a filename.

### `tools/gx/dashboard-assets.js`

- line 24: The regular-file check only covers the final path component. If dist or dist/js is a symlink, apply can replace assets outside the selected package. Fix: Resolve the package root and validate each destination's parent directory against that root before reading or writing, including when loading.html does not yet exist.
- line 82: The hash check does not protect the subsequent rename. Another writer can change the destination while the temporary file is being written, and the rename will silently overwrite that change. Rollback has the same check-then-write gap. Fix: Use a package-level deployment lock honored by all asset writers and hold it from preparation through verification or rollback.

### `tools/gx/deploy-gate.js`

- line 91: The force gate accepts a review check based on the run named in its details URL. It verifies that run's workflow and event, but not that the referenced job passed or that the run reviewed this PR and head SHA. The URL alone does not establish that link. Fix: Require trusted review evidence that binds the successful review job to the exact PR and head SHA. If that binding cannot be verified for an issue-comment run, do not count it.
- line 126: Only workflow_run deployments can supersede a waiting automatic deployment. After a manual force deploy of the current tip, the waiting run can still select its older pinned green SHA if flows.json has not changed, rolling back the manual deployment. Fix: Under the deployment lock, check the last successfully deployed SHA for both manual and automatic deployments. Skip an automatic deployment that would move production back to an ancestor.

### `tools/gx/deploy-local.js`

- line 40: `mode: 0o600` only applies when creating the output. Reusing a group- or world-readable plan file preserves its permissions and exposes the embedded contents of `.secrets/elvenett-statistics.json`; base64 provides no confidentiality. Fix: Create a fresh temporary file with exclusive creation and mode 0600 in a trusted output directory, then atomically rename it over the requested output.
- line 56: The deployer executes JavaScript supplied by the plan before the revision, safety-window, and dry-run checks. The fingerprint at line 46 is an unkeyed hash stored in the same plan, so it does not authenticate that code. Even a dry run can execute an altered module. Fix: Use trusted, locally installed modules for preflight and deployment. Authenticate the complete plan with a pinned verification key before using its contents.
- line 104: There is no lock around revision checking, file replacement, and flow submission. Two deploys can pass the same revision check and install different files. If one POST succeeds and the other conflicts, line 122 can leave the losing deploy's files paired with the winning flows. Fix: Acquire an exclusive per-installation deploy lock before reading the live revision and hold it through file installation, flow submission, verification, and any recovery.

### `tools/gx/deploy.js`

- line 126: For every non-executable tool, modeOk is always true. A world-writable JavaScript tool with matching content is left writable and can be modified after verification. Fix: Check the installed mode against the declared mode for every tool, and repair or replace files with incorrect permissions.
- line 198: A second-attempt error without a cause is rethrown without retried=true. If it is an HTTP 409, apply treats it as a first-attempt conflict and restores old tools even though the first POST may have installed the new flow. Fix: Mark every second-attempt failure as retried regardless of whether it has a cause, preserving its HTTP status so apply checks the live state before restoring tools.
- line 305: The deploy process executes downloaded JavaScript here and on line 306, even during a dry run. The checksum verifies that the code matches the plan, not that it is trusted: a compromised plan can select both the code and its expected hash. Fix: Load helpers from a trusted local release, or verify the plan against an independently trusted signing key before loading either module.
- line 333: Removal of credential-capable nodes only emits a warning. An unattended deploy can proceed even though automatic rollback cannot restore those nodes' credentials, leaving the restored flow unable to authenticate. Fix: Block a live deploy that removes credential-capable nodes unless the plan explicitly approves the affected IDs and a recoverable credential backup has been verified.

### `tools/gx/live-snapshot.js`

- line 42: Even without --raw, the snapshot exports function bodies and command strings verbatim. A token embedded in a command or function leaves the GX in the default live.b64 artifact; omitting the credentials property does not protect it. Fix: Export per-field hashes by default and compare them with hashes computed on the PC. Require explicit opt-in to export source text.
- line 49: --raw exports every remaining node setting, not just the IDs and addresses needed for mapping. This includes the Tuya settings described as hash-only on line 15, and any secrets stored in custom or nested settings outside the top-level credentials property. Fix: Keep the full settings hash on the GX and export only an allowlist of mapping fields in raw mode.

### `tools/gx/post-deploy-health.js`

- line 39: Filtering out pre-deploy events loses the flow state at the start of the window. If flows stopped just before deployment and never restarted, the stop line establishes coverage but is not processed. The downtime check can report OK with zero downtime. Fix: Use lifecycle events before the window to establish the initial flow state. If flows were already stopped, count downtime from the window start until a start event or the end of the window.
- line 113: Raw error text is retained for unrecognized credential formats. For example, a short password following the common `--passwd` option and a space is not matched by the option redactor or the long-value filters and can appear in diagnostics. Fix: Emit allowlisted diagnostic messages or error codes rather than arbitrary log text. Add a regression test for short credentials passed as separate option arguments.
- line 257: A missing D-Bus service produces JSON null, but line 233 recognizes only undefined as unavailable. An equals check with expected: null can therefore pass when the service is absent. Fix: Exit the helper with a nonzero status when no service matches. The existing catch will leave the source unset, distinguishing an absent service from a service that returned null.
- line 361: Atomic rename prevents a partial file, not a lost update. Two samplers can read the same history at line 338, collect independently, and replace the file in succession, erasing a sample or even another deployment's completed record. Fix: Serialize updates with a cross-process lock on the history file. Re-read history and recheck completion under the lock before merging and committing the sample.

### `tools/gx/whole-flow.js`

- line 115: The credential check runs only on the input. If `prepareFlows` or `stampDeployment` adds a `credentials` property, the resulting payload is returned despite the explicit no-credentials guard. Fix: Keep the input check and apply the same check to the final stamped payload immediately before returning it.

### `tools/gx/window.js`

- line 78: A malformed context reply becomes null. Lines 92–94 then treat unreadable sequence, queue and flag state as no running sequences, no pending writes and no active flag. The gate can exit 0 when it could not read a safety check. Fix: Propagate decode errors and validate the expected context types. Return exit code 3 for unreadable state rather than substituting idle values.
- line 46: If the fan or compressor reading is missing, Number(undefined) is NaN and the defrost test returns false. With a valid zero fault code and the other checks clear, the gate can report SAFE without knowing whether defrost is running. Fix: Require present, nonblank, finite numeric readings for fan, compressor frequency and fault code before evaluating pump state. Block the operation if any reading is invalid.
- line 57: With exactly one recorded defrost start, interval and nextIn are null. The stop check is skipped even though defrost activity is known and the requested free margin cannot be estimated. Fix: For stop requests, return WAIT when defrost activity is recorded but there are insufficient valid intervals to estimate the next start.
- line 108: A mistyped purpose skips the stop-only check, and a missing or nonnumeric --margin becomes NaN, making the margin comparison false. Either mistake can produce exit code 0 instead of rejecting the invocation. Fix: Validate arguments before collection. Accept only deploy or stop, require a finite nonnegative margin, and exit nonzero for unknown options or missing values.

### `tools/herdr/herdr-loop.ps1`

- line 226: The merge command identifies only the PR number. If a commit is pushed after the checks are read, the command can merge or enable auto-merge for a head the loop never evaluated. Fix: Fetch headRefOid alongside statusCheckRollup and pass it to gh pr merge with --match-head-commit. Re-evaluate the PR if the head changed.

### `tools/herdr/herdr-task.ps1`

- line 85: Every Copilot worker starts with --allow-all. A worktree separates files, not permissions: worker commands can use the runner's credentials and modify resources outside the worktree without approval. Fix: Grant only the tools needed for the task. If unattended execution is required, run the worker in an isolated environment without deployment credentials or writable host paths.
- line 42: The exception includes every Herdr argument and the full command output. When the prompt call on line 96 fails, this copies the complete prompt into the error that CI can log. Fix: Report the operation, exit status, and a sanitized error code. Omit prompt text and raw command output from the exception.
- line 50: Normalization and truncation give distinct tasks the same agent name. For example, feature/a and feature-a both map to w-feature-a, so send or read can address the wrong worker. Fix: Reserve space in the name for a stable hash of the full task identifier and verify the worker's workspace before sending or reading.
- line 72: Workspace lookup silently takes the first worktree with a matching label, without checking the repository. If two repositories use the same task label, close can remove the wrong worktree. Fix: Close by the workspace ID recorded at creation, or scope lookup to the repository and refuse removal unless exactly one workspace matches.

### `tools/herdr/watch-worker.ps1`

- line 29: Any merged PR matching the head branch ends the watch, even if the branch was reused and its current PR is open. An old closed PR can likewise end the watch before the worker opens its new PR. Fix: Pin the watch to a PR number for this worker run. If no PR exists yet, wait for the intended PR rather than treating historical matches as terminal.
- line 80: On timeout, the last 20 lines of the worker pane are copied verbatim to watcher output. Credentials or other sensitive command output visible in the pane can therefore reach the calling chat or its logs. Fix: Emit only structured timeout details by default, such as PR number and worker status. Keep raw pane contents out of watcher output.
