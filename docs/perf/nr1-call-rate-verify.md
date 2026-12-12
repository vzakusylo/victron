# Owner-run NR1 grid call-rate verification

The cache-only Victron input routing landed in #273, `d#297`. This procedure compares
node 01 after that change with the archived 5.2-hour profile: **6.8 calls/s,
7.9 ms/call, and approximately 5.4% of one core in instrumented elapsed time**.
That last number is not OS CPU. Do not compare it directly with `top` or NR1's
Node-RED process CPU percentage.

1. Confirm the GX is on `d#297` or newer and record its exact version, whether the
   hour budget is on, and major load changes. Pick a comparable operating window
   with no planned deploy, process restart, or perf-counter reset.
2. From the checkout, with the existing private GX SSH environment configured, run
   the sampler for at least 60 minutes. Keep all outputs outside the repository:

   ```powershell
   node tools\gx\perf-baseline.js --minutes 60 --output "$env:TEMP\gx-nr1-cpu.jsonl" > "$env:TEMP\gx-nr1-summary.json"
   ```

3. Use the actual start and end in UTC. Copy the overlapping
   `grid-control-logs/perf/perf-YYYY-MM-DD.jsonl` files from the GX without changing
   them, then run the offline comparison. Pass each daily file once if the run
   crosses UTC midnight:

   ```powershell
   $from = '2026-12-07T10:00:00Z' # Replace with the actual UTC start.
   $to = '2026-12-07T11:00:00Z'   # Replace with the actual UTC end.
   node tools\gx\nr1-call-rate.js $from $to "$env:TEMP\perf-2026-12-07.jsonl"
   ```

   Use ISO UTC seconds. The reported interval starts
   and ends at actual snapshots **inside** the requested range, normally about 50 minutes
   for a 60-minute run with ten-minute snapshots. A gap, absent node
   row, deploy, or counter reset warrants a repeat or a separately reported window.
   New snapshots also report a separate `sync` block. `measured` and `delta` still use
   elapsed time for comparison with the historical baseline. See [Function attribution](node-attribution.md)
   to correlate sync time with process samples and stalls.
4. Report only aggregate output, the deployed d#, relevant load conditions, and
   `summary.cpuPct` from the sampler (whole Node-RED process). Recheck the
   [d#293 thresholds](gx-cpu-after-d293.md): under 6 calls/s and under 5% of one
   core in instrumented node 01 time. Also record ms/call so a lower call rate
   cannot mask more work per call. Do not tune control timings from this result.
