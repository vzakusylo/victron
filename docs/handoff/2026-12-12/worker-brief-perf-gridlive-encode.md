# Goal

Reduce synchronous chart-publication work in node 01 “Battery + Grid Controller” by making `gridLiveHighResolution(model)` encode only newly appended seconds. The requested review window was 14 days; the GX retained only 6–12 Dec (7 days). Node 01 accounted for 34,678 s, or 69.6% of instrumented handler wall time (12.7 ms/call, roughly 6% of one core in wall-time terms). This is node-level evidence, not measured encoder attribution. The reason to target the encoder first is verifiable: a qualifying publication can format 7,200 rows for just 30 new samples before returning control output.

# Files

- `BACKLOG.md` — record the evidence, priority order, branch/PR state, benchmark findings and owner’s deployment acceptance criteria.
- `lib/grid/live-seconds.js` — change the chart encoder inside `gridLiveHighResolution`; leave the hourly file encoder alone.
- `tests/grid-live-record.test.js` — add legacy-output comparison, fixed-clock replay, work-count and cache-lifetime coverage using the existing harness.
- `tools/perf/bench-gx-cpu.js` — confirm fit, then add a small reproducible before/after publication benchmark following its existing pattern.
- `flows.json` — regenerate from source with `node tools/flows.js sync`; confirm the repository’s tracked `d#` bump location rather than hand-editing generated node code.

# Do

1. In your Herdr worktree (not `C:\learn\victron`), confirm a clean tree on `perf-gridlive-encode` based on `origin/master` (`d#312` after #297). Inspect the actual Priority 1 table, version procedure and test command; do not rely on the excerpt’s older deploy status.
2. Put `PERF-GRIDLIVE-ENCODE` first in Priority 1, marked **in progress** with the branch. Renumber existing rows without reordering them. Add separate later rows for `planGridHour` sample filtering and `advanceGridTracking` window copying. Record the 7-day limitation, node-level evidence and owner acceptance: **≥10% lower node 01 sync ms per wall-second** at matched call rate and comparable over-tier coverage, no worse control cadence p95, and no sustained RSS growth.
3. Preserve the old projection in a test-only reference encoder. Verify `gridLiveSecondsTick` appends rows without modifying an encoded prefix, and confirm where ephemeral node-instance state survives **separate** `01 Battery + Grid Controller.js` invocations. A local `new WeakMap()` recreated on each message will not work.
4. Keep the existing `segment?.over` and `[model.start, model.end)` filter ahead of cache access. Key a node-instance `WeakMap` by `rows` identity; store only the encoded count and plot string. Cold-encode a new array even at the same hour and length. For a hit, return the unchanged plot or encode indices from the saved count onward. Preserve the exact column selection, `Math.round` for non-null battery watts, empty fields and newline boundaries. Do not retain rows elsewhere or attach cache data to the published model.
5. Benchmark the reference and incremental versions on identical two-hour fixtures. Warm both paths, then time actual publications with 30 appended rows per measured case—not repeated unchanged cache hits. Report ms/publication for the helper and the publication path, consuming the resulting plot so full-string handling is represented. Keep setup outside the timer and check output equality before comparing timings.
6. Apply the documented `d#` bump; run `node tools/flows.js sync`, then `node tools/flows.js check`. Inspect the generated diff for scope. Confirm whether the benchmark or test paths require an `i#` bump under `CLAUDE.md`. Run the tests below and record measured results separately from post-deploy targets.

# Do not

No secrets, real GX backups, live GX access or deployment. No force-push, merging, auto-merge, push to `master`, unrelated refactors or edits to `.github/workflows/claude-code-review.yml`. Do not change decisions, sampling, `gridLivePublished !== latestAt`, output timing/order, persistence or payload format. Do not implement the two later candidates, add production instrumentation for tests, claim 14 days of samples, or present a local benchmark as a deployed saving.

# Tests

- Run `npm ci --prefix tests --ignore-scripts`, then `node --test tests/grid-live-record.test.js` and the **full repository test command** (confirm its exact invocation in the checkout; the focused test is not a substitute).
- In `tests/grid-live-record.test.js`, compare complete ordered `{ hour, plot }` outputs byte-for-byte against the old encoder across two over-tier hours, current-to-previous rollover, restore/replacement with a different array of the same length, missing seconds, null watts, fractional battery watts and budget rows with extra columns. Verify non-over and out-of-window segments are neither formatted nor cached. Compare commands on the same fixed-clock replay ticks.
- Count actual row projections using test-only instrumentation across separate harness calls: prime 3,600 previous + 3,570 current rows, append 30, then require **exactly 30**, not 7,200; an unchanged repeat must format zero. Verify weak ownership structurally: actual weak keys, count/string-only values and no strong side index after the hour drops. Do not make test success depend on GC running by a deadline.
- `node tools/flows.js check` must pass after sync; run `node tools/flows.js version` to report versions. Run the benchmark with its confirmed invocation and report fixture, iteration count and before/after ms per publication; do not gate CI on elapsed time.

# Finish

Commit on `perf-gridlive-encode`. Confirm the one-open-PR gate and base before pushing; if clear, push normally and open a PR into `master`. Put the actual PR number in `BACKLOG.md` in a follow-up commit on the same branch and push it. Report commit, PR, versions, test results, benchmark and the owner-only measurements still pending. Leave the PR open without auto-merge.

# Answers (orchestrator)

- Commands, version bump and bench: confirm from the checkout (package.json under tests/, CLAUDE.md, docs). If bench-gx-cpu.js cannot take the fixture, add the bench next to it under tools/perf/ and say so in the PR.
- BACKLOG: keep PERF-GRIDLIVE-ENCODE as row 1 of Priority 1 with state "PR #N open; live acceptance pending after deploy". Do not move it to Done in this PR.
- If the base differs, another PR is open, or a force-push would be needed: stop and print NEED-CLAUDE: with the reason.