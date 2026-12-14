# Function attribution on the GX

The Health table ranks the top 15 Function nodes by **sync ms**. This is monotonic
wall time in the handler and its explicitly measured continuations, excluding
waits and nested wrapped handlers. It can include synchronous native work, blocking
storage, and GC; it is not OS CPU time. **Sync share** divides by all measured node
sync time, not by process time. **Elapsed ms** (`totalMs` in the logs) includes waits
in the handler and can overlap other handlers. Work handed off to an uninstrumented
async helper, timer, socket callback or detached task is not measured past handoff.
The flow generator parses handler-scope awaits and inserts local suspension and
resumption around them without installing process-wide promise hooks. `for await`
times the loop body separately from the iterator protocol. Sync counters are
posted as segments end, so a snapshot
can include sync time before any call has completed. A call crossing a counter
reset contributes only its post-reset sync segments, not its completed-call or
elapsed sample. The daily JSONL keeps all tracked node rows (up to 100), capped at
4 MB per day.
Set `PERF_NODES_ENABLED=false` to turn off handler measurement and new snapshots.

The JSONL `gridBlocks` object adds up to six fixed node 01 counters, each with
`calls` and `syncMs` (rounded to 0.001 ms). Keys appear after the first completed
measurement in the current attribution epoch:

| Key | Measured work |
|---|---|
| `gridOutputStage` | Output staging, including dashboard formatting |
| `gridLiveAppend` | Building and appending a new second row, excluding duplicate ticks |
| `gridLiveHighResolution` | Encoding the chart at publication |
| `gridLiveHourClose` | Recorder rollover and synchronous persistence kickoff, not asynchronous continuations |
| `advanceGridTracking` | Tracking window and divergence calculation |
| `planGridHour` | Hourly planner calculation |

These are cumulative, non-overlapping synchronous timings, not CPU time. Subtract
consecutive snapshots with the same `pid` and `since` (an absent key means zero
within that epoch). Divide each block's `syncMs` delta by the Battery + Grid
Controller node's `syncMs` delta for its share, or by its own `calls` delta for
mean ms per call. Older snapshots lack the field. The ten-minute append cadence,
daily byte cap and 14-date retention are unchanged.

The Health sampler logs a stall when its one-second timer is **over one second late**.
Each event has a UTC ISO detection timestamp, the extra delay in `delayMs`, and
candidate names in `nodes` (`node` is the first name or `unknown`). Candidates are
measured sync segments that overlap the overdue part of the timer interval: at
least 50 ms for node 01, heat-pump automations, grid bookkeeping and SolaX, or at
least one second for any other Function. They are
clues, not proof: other nodes, runtime work or host scheduling can also delay the
timer. The last 50 events and cumulative count are recorded. An old file can have
epoch-millisecond stall timestamps and no sync counters.

## Match peaks offline

Collect with the updated [GX sampler](nr1-call-rate-verify.md) and copy the matching
`grid-control-logs/perf/perf-YYYY-MM-DD.jsonl` files. Keep the captures private.
Then run locally:

```powershell
node tools\perf\correlate.js "$env:TEMP\gx-nr1-cpu.jsonl" "$env:TEMP\perf-2026-12-12.jsonl"
```

Add daily perf files as needed. The output lines up sync-counter deltas between
consecutive snapshots with process CPU and RSS sampled inside each window. CPU is
percent of one core; the peak is the highest rate between consecutive sampler
readings. The RSS peak and change are in KiB. Check the printed process coverage:
the first or last perf window can only partially overlap the CPU/RSS capture. Missing
sync counters, different process IDs, clock changes, resets and large snapshot gaps
are not joined across. Use at least two overlapping perf snapshots and at least two
process samples in the interval. Snapshots are normally ten minutes apart; a busy
node in a peak window is a profiling lead, not proof of the cause or of memory
ownership. Use the UTC stall events to narrow the investigation.

## SolaX link and settings

The minute summary reports completed Modbus `exchanges`, `p95Ms` (nearest rank of up
to the most recent 128 exchanges), `maxMs`, `timeouts`, and socket `reconnects`
(new connection attempts after the first). Unsuccessful exchanges contribute elapsed
time as well. A dash means no exchange completed. The 4 s timeout is unchanged.
These are link timings, including any delays in processing the response, not CPU
measurements.

Synchronous settings reads and UI saves log a warning above 50 ms. Compare warning
times with SolaX stall candidates before moving that I/O off-thread; no live
coincidence has been established.
